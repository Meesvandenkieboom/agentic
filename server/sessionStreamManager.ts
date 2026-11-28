/**
 * SessionStreamManager - Manages per-session SDK streams for multi-turn conversations
 * Based on Microsoft VSCode and chatcode patterns
 */

import type { SDKUserMessage, Query } from "@anthropic-ai/claude-agent-sdk";
import type { ServerWebSocket } from "bun";
import { AsyncQueue } from "./utils/AsyncQueue";

// Content block types for multimodal messages (text + images)
export type TextBlock = { type: 'text'; text: string };
export type ImageBlock = {
  type: 'image';
  source: {
    type: 'base64';
    media_type: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
    data: string;
  };
};
export type ContentBlock = TextBlock | ImageBlock;
export type MessageContent = string | ContentBlock[];

/** A follow-up sent mid-turn, saved to history only once the CLI folds it in. */
export interface QueuedInput { stored: string; clientMessageId?: string }

interface SessionStream {
  messageQueue: AsyncQueue<{ content: MessageContent; uuid?: string }>;
  queuedInputs: Map<string, QueuedInput>;
  sdkQuery: Query | null;
  abortController: AbortController;
  sessionId: string;
  createdAt: number;
  lastActivityAt: number;
  activeWebSockets: Set<ServerWebSocket<unknown>>;
  keepAliveOnDisconnect: boolean;
  waitForStopCompletion: boolean;
  isGenerating: boolean; // true when actively processing a response, false when idle between turns
  backgroundTaskCount: number; // CLI-owned background work that will start a new turn when it finishes
}

export class SessionStreamManager {
  private streams = new Map<string, SessionStream>();
  private disconnectGraceTimers = new Map<string, Timer>();
  // Completed chats can resume from persisted provider history. Active turns,
  // including slow startup and tool calls, are excluded from idle cleanup.
  private readonly SESSION_TIMEOUT_MS = 5 * 60 * 1000;
  private readonly MAX_CONCURRENT_SESSIONS = 100;
  private cleanupInterval: Timer | null = null;

  constructor() {
    // Start cleanup interval for idle sessions
    this.startCleanupInterval();
  }

  /**
   * Get or create AsyncIterable stream for a session
   */
  getOrCreateStream(sessionId: string): AsyncIterable<SDKUserMessage> {
    if (!this.streams.has(sessionId)) {
      // Check session limit
      if (this.streams.size >= this.MAX_CONCURRENT_SESSIONS) {
        console.warn(`⚠️ Max sessions (${this.MAX_CONCURRENT_SESSIONS}) reached, checking for an idle session`);
        this.cleanupOldestSession();
        if (this.streams.size >= this.MAX_CONCURRENT_SESSIONS) throw new Error('All available sessions are busy. Stop or finish a turn before starting another.');
      }

      const messageQueue = new AsyncQueue<{ content: MessageContent; uuid?: string }>();
      const abortController = new AbortController();

      this.streams.set(sessionId, {
        messageQueue,
        queuedInputs: new Map(),
        sdkQuery: null,
        abortController,
        sessionId,
        createdAt: Date.now(),
        lastActivityAt: Date.now(),
        activeWebSockets: new Set(),
        isGenerating: false,
        backgroundTaskCount: 0,
        keepAliveOnDisconnect: false,
        waitForStopCompletion: false,
      });

    }

    return this.createMessageIterator(sessionId);
  }

  /**
   * Send message to session stream (supports text or multimodal content with images)
   */
  sendMessage(sessionId: string, content: MessageContent): void {
    const stream = this.streams.get(sessionId);
    if (!stream) {
      throw new Error(`Session stream not found: ${sessionId}`);
    }

    stream.lastActivityAt = Date.now();
    stream.isGenerating = true;
    stream.messageQueue.enqueue({ content });
  }

  /**
   * Queue a follow-up into the running turn without interrupting it. The CLI
   * reports a `command_lifecycle` "started" frame for `uuid` when Claude reads it.
   */
  queueInput(sessionId: string, content: MessageContent, uuid: string, input: QueuedInput): void {
    const stream = this.streams.get(sessionId);
    if (!stream) throw new Error(`Session stream not found: ${sessionId}`);
    stream.lastActivityAt = Date.now();
    stream.queuedInputs.set(uuid, input);
    stream.messageQueue.enqueue({ content, uuid });
  }

  takeQueuedInput(sessionId: string, uuid: string): QueuedInput | undefined {
    const queued = this.streams.get(sessionId)?.queuedInputs;
    const input = queued?.get(uuid);
    queued?.delete(uuid);
    return input;
  }

  /** Follow-ups Claude never read die with the CLI process; let clients return them to the draft. */
  private dropQueuedInputs(stream: SessionStream): void {
    if (stream.queuedInputs.size === 0) return;
    const clientMessageIds = Array.from(stream.queuedInputs.values(), input => input.clientMessageId).filter(Boolean);
    stream.queuedInputs.clear();
    this.safeSend(stream.sessionId, JSON.stringify({ type: 'queued_inputs_dropped', sessionId: stream.sessionId, clientMessageIds }));
  }

  /**
   * Keep native turns independent of browser lifetime and await their Stop completion.
   */
  keepAliveOnDisconnect(sessionId: string, waitForStopCompletion = true): void {
    const stream = this.streams.get(sessionId);
    if (stream) { stream.keepAliveOnDisconnect = true; stream.waitForStopCompletion = waitForStopCompletion; }
  }

  waitsForStopCompletion(sessionId: string): boolean { return this.streams.get(sessionId)?.waitForStopCompletion ?? false; }

  setIdle(sessionId: string): void {
    this.setGenerating(sessionId, false);
  }

  /**
   * Mark whether a session is actively producing a response.
   * Used by Codex turns, which do not consume the Anthropic message queue.
   */
  setGenerating(sessionId: string, generating: boolean): void {
    const stream = this.streams.get(sessionId);
    if (stream) {
      stream.isGenerating = generating;
      stream.lastActivityAt = Date.now();
    }
  }

  setBackgroundTaskCount(sessionId: string, count: number): void {
    const stream = this.streams.get(sessionId);
    if (stream) stream.backgroundTaskCount = count;
  }

  /**
   * Check if session is actively generating a response
   */
  isGenerating(sessionId: string): boolean {
    return this.streams.get(sessionId)?.isGenerating ?? false;
  }

  /**
   * Register SDK query for session
   */
  registerQuery(sessionId: string, query: Query): void {
    const stream = this.streams.get(sessionId);
    if (stream) {
      stream.sdkQuery = query;
    }
  }

  getQueries(): Query[] {
    return Array.from(this.streams.values(), s => s.sdkQuery).filter((q): q is Query => q !== null);
  }

  /**
   * Attach a WebSocket for session updates (on reconnection or first connect).
   * Multiple tabs can watch the same session without stealing the stream.
   */
  updateWebSocket(sessionId: string, ws: ServerWebSocket<unknown>): void {
    const stream = this.streams.get(sessionId);
    if (stream) {
      if (ws.readyState === 1) stream.activeWebSockets.add(ws);
      // Client reconnected — cancel any pending disconnect abort
      this.cancelDisconnectGracePeriod(sessionId);
    }
  }

  /**
   * Get one active WebSocket for session.
   */
  getWebSocket(sessionId: string): ServerWebSocket<unknown> | null {
    const stream = this.streams.get(sessionId);
    if (!stream) return null;
    return stream.activeWebSockets.values().next().value ?? null;
  }

  /**
   * Detach a WebSocket from a session. Returns the remaining attached sockets.
   */
  detachWebSocket(sessionId: string, ws: ServerWebSocket<unknown>): number {
    const stream = this.streams.get(sessionId);
    if (!stream) return 0;
    stream.activeWebSockets.delete(ws);
    return stream.activeWebSockets.size;
  }

  /**
   * Get AbortController for session (for manual abort/stop generation)
   */
  getAbortController(sessionId: string): AbortController | null {
    // No warning on a miss: response loops routinely check ownership after idle
    // cleanup has removed the stream, and callers already handle null.
    return this.streams.get(sessionId)?.abortController ?? null;
  }

  /**
   * Abort/stop generation for session (user-triggered stop)
   */
  abortSession(sessionId: string): boolean {
    const stream = this.streams.get(sessionId);
    if (!stream) {
      console.warn(`⚠️ Abort requested for non-existent session: ${sessionId.substring(0, 8)}`);
      return false;
    }

    // Prevent double-abort
    if (stream.abortController.signal.aborted) {
      console.log(`⚠️ Session already aborted: ${sessionId.substring(0, 8)}`);
      return true;
    }

    console.log(`🛑 Generation stopped: ${sessionId.substring(0, 8)}`);
    stream.abortController.abort();
    this.dropQueuedInputs(stream);

    // Send abort signal to client
    if (!stream.waitForStopCompletion) this.safeSend(sessionId, JSON.stringify({
      type: 'generation_stopped',
      sessionId: sessionId,
    }));

    return true;
  }

  /**
   * Safe send to every WebSocket attached to the session (checks readyState)
   */
  safeSend(sessionId: string, data: string): boolean {
    const stream = this.streams.get(sessionId);
    if (!stream || stream.activeWebSockets.size === 0) {
      return false;
    }

    let sent = false;
    for (const ws of Array.from(stream.activeWebSockets)) {
      try {
        // Check if WebSocket is open
        if (ws.readyState === 1) { // 1 = OPEN
          ws.send(data);
          sent = true;
        } else {
          stream.activeWebSockets.delete(ws);
        }
      } catch (error) {
        stream.activeWebSockets.delete(ws);
        console.error(`❌ WebSocket send error: ${sessionId.substring(0, 8)}`, error);
      }
    }
    return sent;
  }

  /**
   * Start a grace period before aborting a disconnected session.
   * If any client reconnects (via updateWebSocket), the timer is cancelled.
   */
  startDisconnectGracePeriod(sessionId: string, onExpire: () => void, delayMs: number = 10000): void {
    if (this.streams.get(sessionId)?.keepAliveOnDisconnect) return;
    // Cancel any existing timer first
    this.cancelDisconnectGracePeriod(sessionId);

    const timer = setTimeout(() => {
      this.disconnectGraceTimers.delete(sessionId);
      onExpire();
    }, delayMs);

    this.disconnectGraceTimers.set(sessionId, timer);
    console.log(`⏳ Disconnect grace period started for session ${sessionId.substring(0, 8)} (${delayMs / 1000}s)`);
  }

  /**
   * Cancel a pending disconnect grace period (client reconnected)
   */
  cancelDisconnectGracePeriod(sessionId: string): void {
    const timer = this.disconnectGraceTimers.get(sessionId);
    if (timer) {
      clearTimeout(timer);
      this.disconnectGraceTimers.delete(sessionId);
      console.log(`✅ Disconnect grace period cancelled for session ${sessionId.substring(0, 8)} (client reconnected)`);
    }
  }

  /**
   * Clean up session stream
   */
  cleanupSession(sessionId: string, _reason: string = 'manual'): void {
    const stream = this.streams.get(sessionId);
    if (!stream) return;

    // Cancel any pending disconnect grace period
    this.cancelDisconnectGracePeriod(sessionId);

    this.dropQueuedInputs(stream);
    stream.activeWebSockets.clear();

    // Abort SDK subprocess (safe to call even if already aborted)
    if (!stream.abortController.signal.aborted) {
      stream.abortController.abort();
    }

    // Complete message queue (stops iteration)
    stream.messageQueue.complete();

    // Remove from registry
    this.streams.delete(sessionId);
  }

  /**
   * Find all session IDs whose attached WebSockets include the given ws.
   * Used by the close handler to start grace periods for ALL sessions
   * on a disconnecting WebSocket (not just the last one set in ws.data).
   */
  getSessionsByWebSocket(ws: ServerWebSocket<unknown>): string[] {
    const sessionIds: string[] = [];
    for (const [sessionId, stream] of this.streams.entries()) {
      if (stream.activeWebSockets.has(ws)) {
        sessionIds.push(sessionId);
      }
    }
    return sessionIds;
  }

  /**
   * Check if session has active stream
   */
  hasStream(sessionId: string): boolean {
    return this.streams.has(sessionId);
  }

  /**
   * Get session IDs that are actively generating responses (not idle between turns)
   */
  getActiveSessionIds(): string[] {
    return Array.from(this.streams.entries())
      .filter(([, stream]) => stream.isGenerating)
      .map(([id]) => id);
  }

  /**
   * Get session count
   */
  get sessionCount(): number {
    return this.streams.size;
  }

  /**
   * Create async iterator for session messages
   * Supports both text-only and multimodal (text + images) content
   */
  private async *createMessageIterator(sessionId: string): AsyncIterable<SDKUserMessage> {
    const stream = this.streams.get(sessionId);
    if (!stream) {
      throw new Error(`Session stream not found: ${sessionId}`);
    }

    try {
      for await (const { content, uuid } of stream.messageQueue) {
        stream.lastActivityAt = Date.now();

        // Log if multimodal content is being sent
        if (Array.isArray(content)) {
          const imageCount = content.filter(b => b.type === 'image').length;
          const textCount = content.filter(b => b.type === 'text').length;
          console.log(`📷 Sending multimodal message: ${textCount} text block(s), ${imageCount} image(s)`);
        }

        yield {
          type: 'user',
          message: {
            role: 'user',
            content: content,
          },
          session_id: sessionId,
          parent_tool_use_id: null,
          ...(uuid ? { uuid: uuid as SDKUserMessage['uuid'] } : {}),
        };
      }
    } catch (error) {
      console.error(`❌ Stream error for session ${sessionId.substring(0, 8)}:`, error);
      this.cleanupSession(sessionId, 'error');
    }
  }

  /**
   * Start cleanup interval for idle sessions
   */
  private startCleanupInterval(): void {
    this.cleanupInterval = setInterval(() => this.cleanupIdleSessions(), 60_000);
    this.cleanupInterval.unref();
  }

  cleanupIdleSessions(now = Date.now()): void {
    for (const [sessionId, stream] of this.streams) {
      if (!stream.isGenerating && stream.backgroundTaskCount === 0 && now - stream.lastActivityAt > this.SESSION_TIMEOUT_MS) {
        this.cleanupSession(sessionId, 'timeout');
      }
    }
  }

  /**
   * Clean up oldest session by creation time
   */
  private cleanupOldestSession(): void {
    let oldestSessionId: string | null = null;
    let oldestTime = Infinity;

    for (const [sessionId, stream] of Array.from(this.streams.entries())) {
      if (!stream.isGenerating && stream.backgroundTaskCount === 0 && stream.lastActivityAt < oldestTime) {
        oldestTime = stream.lastActivityAt;
        oldestSessionId = sessionId;
      }
    }

    if (oldestSessionId) {
      this.cleanupSession(oldestSessionId, 'max_sessions_reached');
    }
  }

  /**
   * Shutdown all sessions (for graceful server shutdown)
   */
  shutdown(): void {
    console.log(`🛑 Shutting down ${this.streams.size} session streams`);

    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
      this.cleanupInterval = null;
    }

    // Clear all disconnect grace timers
    for (const timer of this.disconnectGraceTimers.values()) {
      clearTimeout(timer);
    }
    this.disconnectGraceTimers.clear();

    for (const sessionId of Array.from(this.streams.keys())) {
      this.cleanupSession(sessionId, 'server_shutdown');
    }
  }
}

// Singleton instance
export const sessionStreamManager = new SessionStreamManager();
