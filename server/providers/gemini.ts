import { randomUUID } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { createPatch } from 'diff';
import { AcpConnection, AcpRpcError, type AcpNotification, type AcpRequest } from '../gemini/acp';
import { noteAgentCommand } from '../review';
import type { CodexBlock, CodexEventCallback } from './codex';

// Gemini emits the same events as Codex so both share the chat persistence and UI paths.
export interface RunGeminiOptions {
  sessionId: string;
  resumeSessionId?: string | null;
  signal?: AbortSignal;
  model: string;
  effort?: string;
  mcpServers?: unknown[];
  developerInstructions?: string;
  /** Optional portable history injected if `session/resume` fails and falls back to `session/new`. */
  fallbackHistory?: () => string;
  imagePaths?: string[];
  onSessionId?: (id: string) => void;
  /** Ephemeral subagent run: uses a dedicated `agy acp` process torn down immediately when done. */
  ephemeral?: boolean;
}

export interface SteerGeminiOptions {
  turnId?: string;
  clientMessageId?: string;
  onDelivered: () => void;
  onDropped?: () => void;
}

export interface GeminiSessionsOptions {
  stopTimeoutMs?: number;
  maxIdleConnections?: number;
  idleTtlMs?: number;
}

type AcpFactory = (cwd: string) => AcpConnection;
type Raw = Record<string, unknown>;
type ToolBlock = Extract<CodexBlock, { type: 'tool_use' }>;
type PromptResult = { stopReason: string; usage?: { outputTokens?: number } };

interface PendingSteer {
  clientMessageId?: string;
  onDelivered: () => void;
  onDropped?: () => void;
}

interface SessionConnection {
  acp: AcpConnection;
  cwd: string;
  live: Set<string>;
  lastUsedAt: number;
}

interface ActiveRun {
  acp: AcpConnection;
  acpSessionId: string | null;
  turnId: string | null;
  cancelling: boolean;
  abortedLocally: boolean;
  closed: boolean;
  settled: boolean;
  emit: CodexEventCallback;
  tools: Map<string, Raw>;
  textId: string | null;
  thoughtId: string | null;
  texts: Map<string, string>;
  seq: number;
  promptGen: number;
  activePrompt: Promise<PromptResult> | null;
  pendingSteers: PendingSteer[];
}

const DEFAULT_MAX_IDLE_CONNECTIONS = 6;
const DEFAULT_IDLE_TTL_MS = 15 * 60_000;
const SWEEP_INTERVAL_MS = 5 * 60_000;
const MIME: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
const str = (value: unknown) => typeof value === 'string' ? value : '';
const buildPromptBlocks = (text: string, imagePaths?: string[]) => [
  ...(text.trim() ? [{ type: 'text', text }] : []),
  ...(imagePaths ?? []).map(p => ({ type: 'image', mimeType: MIME[extname(p).toLowerCase()] ?? 'image/png', data: readFileSync(p).toString('base64') })),
];

function canonicalizeCwd(cwd: string): string {
  const trimmed = cwd.trim();
  if (!trimmed) throw new Error('Working directory is required for Gemini.');
  try { return realpathSync(trimmed); } catch { return resolve(trimmed); }
}

/** Agentic's MCP map → ACP's mcpServers list (stdio and http). */
export function toAcpMcpServers(servers: Record<string, unknown>): unknown[] {
  const pairs = (record: unknown) => Object.entries((record ?? {}) as Record<string, string>).map(([name, value]) => ({ name, value }));
  return Object.entries(servers).flatMap(([name, raw]): unknown[] => {
    const cfg = raw as Raw;
    if ((cfg?.type === 'http' || cfg?.type === 'sse') && typeof cfg.url === 'string') return [{ type: cfg.type, name, url: cfg.url, headers: pairs(cfg.headers) }];
    if (cfg?.type === 'stdio' && typeof cfg.command === 'string') return [{ name, command: cfg.command, args: (cfg.args as string[]) ?? [], env: pairs(cfg.env) }];
    return [];
  });
}

/** Merged ACP tool_call snapshot → the tool block shapes the chat UI already renders. */
export function toToolBlock(t: Raw): ToolBlock {
  const id = String(t.toolCallId), status = str(t.status);
  const input = (t.rawInput ?? t.args ?? {}) as Raw;
  const content = Array.isArray(t.content) ? t.content as Raw[] : [];
  const output = content.flatMap(c => c.type === 'content' && (c.content as Raw)?.type === 'text' ? [str((c.content as Raw).text)] : []).join('\n');
  const diffs = content.filter(c => c.type === 'diff');
  const path = str((t.locations as Raw[] | undefined)?.[0]?.path);
  if (t.kind === 'execute') return { type: 'tool_use', id, name: 'Bash', input: { command: str(input.CommandLine) || str(t.title), output, status } };
  if (diffs.length === 1) {
    const d = diffs[0];
    return d.oldText == null
      ? { type: 'tool_use', id, name: 'Write', input: { file_path: str(d.path), content: str(d.newText), status } }
      : { type: 'tool_use', id, name: 'Edit', input: { file_path: str(d.path), old_string: str(d.oldText), new_string: str(d.newText), status } };
  }
  if (diffs.length > 1) return { type: 'tool_use', id, name: 'Edit', input: { status, changes: diffs.map(d => ({
    path: str(d.path), kind: d.oldText == null ? 'add' : 'update', diff: createPatch(str(d.path), str(d.oldText), str(d.newText)),
  })) } };
  if (t.kind === 'read' && path) return { type: 'tool_use', id, name: 'Read', input: { file_path: path, status } };
  return { type: 'tool_use', id, name: str(t.name) || str(t.title) || str(t.kind) || 'tool', input: { ...input, ...(output ? { output } : {}), status } };
}

/**
 * Owns per-chat isolated `agy acp` processes (one `AcpConnection` spawned in that chat's exact
 * `cwd`, so `agy acp` never accumulates sibling `chat-*` workspaces, stale `AGENTS.md` files,
 * or alphabetical `SKILL.md` collisions across chats).
 */
export class GeminiSessions {
  private runs = new Map<string, ActiveRun>();
  private connections = new Map<string, SessionConnection>();
  private sharedAcp: AcpConnection | null = null;
  private sharedLive = new Set<string>();
  private readonly createAcp: AcpFactory;
  private readonly stopTimeoutMs: number;
  private readonly maxIdleConnections: number;
  private readonly idleTtlMs: number;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    acpOrFactory: AcpConnection | AcpFactory = cwd => new AcpConnection(undefined, undefined, cwd),
    stopTimeoutOrOpts: number | GeminiSessionsOptions = 30_000,
  ) {
    const opts = typeof stopTimeoutOrOpts === 'number' ? { stopTimeoutMs: stopTimeoutOrOpts } : stopTimeoutOrOpts;
    this.stopTimeoutMs = opts.stopTimeoutMs ?? 30_000;
    this.maxIdleConnections = opts.maxIdleConnections ?? DEFAULT_MAX_IDLE_CONNECTIONS;
    this.idleTtlMs = opts.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;

    if (typeof acpOrFactory === 'function') {
      this.createAcp = acpOrFactory;
    } else {
      // Single-connection mode kept for legacy unit tests that inject one shared fake AcpConnection.
      this.sharedAcp = acpOrFactory;
      this.attachListeners(acpOrFactory, () => this.sharedLive.clear());
      this.createAcp = () => acpOrFactory;
    }
  }

  isActive(sessionId: string) { return this.runs.has(sessionId); }
  activeTurnId(sessionId: string): string | null { return this.runs.get(sessionId)?.turnId ?? null; }
  /** Exposed for diagnostics and tests: number of warm per-chat `agy acp` connections currently held. */
  warmConnectionCount(): number { return this.connections.size; }

  closeSession(sessionId: string): void {
    const active = this.runs.get(sessionId);
    if (active) active.closed = true;
    const entry = this.connections.get(sessionId);
    if (entry) {
      this.connections.delete(sessionId);
      entry.acp.stop();
    }
    if (active && (!entry || active.acp !== entry.acp)) {
      active.acp.stop();
    }
    this.updateSweepTimer();
  }

  stopAll(): void {
    if (this.sweepTimer) { clearInterval(this.sweepTimer); this.sweepTimer = null; }
    for (const run of this.runs.values()) {
      run.closed = true;
      run.acp.stop();
    }
    for (const entry of this.connections.values()) entry.acp.stop();
    this.connections.clear();
    this.sharedAcp?.stop();
  }

  private attachListeners(acp: AcpConnection, onDisconnect: () => void): void {
    acp.onNotification(event => this.notification(acp, event));
    acp.onRequest(request => this.serverRequest(acp, request));
    acp.onDisconnect(onDisconnect);
  }

  private acquireConnection(sessionId: string, cwd: string, ephemeral: boolean): { acp: AcpConnection; live: Set<string>; owned: boolean } {
    if (this.sharedAcp) {
      return { acp: this.sharedAcp, live: this.sharedLive, owned: false };
    }
    if (ephemeral) {
      const acp = this.createAcp(cwd);
      this.attachListeners(acp, () => {});
      return { acp, live: new Set<string>(), owned: true };
    }
    const existing = this.connections.get(sessionId);
    if (existing) {
      if (existing.cwd === cwd) {
        existing.lastUsedAt = Date.now();
        return { acp: existing.acp, live: existing.live, owned: false };
      }
      // Chat workspace changed: tear down the old process so the old cwd never stays attached.
      this.connections.delete(sessionId);
      existing.acp.stop();
    }
    const acp = this.createAcp(cwd);
    const entry: SessionConnection = { acp, cwd, live: new Set<string>(), lastUsedAt: Date.now() };
    this.attachListeners(acp, () => {
      entry.live.clear();
      if (this.connections.get(sessionId) === entry) {
        this.connections.delete(sessionId);
        this.updateSweepTimer();
      }
    });
    this.connections.set(sessionId, entry);
    this.evictIdleConnections(sessionId);
    this.updateSweepTimer();
    return { acp, live: entry.live, owned: false };
  }

  private updateSweepTimer(): void {
    if (this.connections.size === 0 && this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    } else if (this.connections.size > 0 && !this.sweepTimer) {
      const interval = Math.min(SWEEP_INTERVAL_MS, Math.max(1_000, Math.floor(this.idleTtlMs / 3)));
      this.sweepTimer = setInterval(() => this.evictIdleConnections(), interval);
      this.sweepTimer.unref();
    }
  }

  private evictIdleConnections(keepSessionId?: string): void {
    const now = Date.now();
    const idle: Array<[string, SessionConnection]> = [];
    for (const [sid, entry] of this.connections) {
      if (sid === keepSessionId || this.runs.has(sid)) continue;
      if (now - entry.lastUsedAt >= this.idleTtlMs) {
        this.connections.delete(sid);
        entry.acp.stop();
      } else {
        idle.push([sid, entry]);
      }
    }
    if (idle.length > this.maxIdleConnections) {
      idle.sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt);
      const excess = idle.length - this.maxIdleConnections;
      for (let i = 0; i < excess; i++) {
        const [sid, entry] = idle[i];
        this.connections.delete(sid);
        entry.acp.stop();
      }
    }
    this.updateSweepTimer();
  }

  async run(prompt: string, rawCwd: string, emit: CodexEventCallback, opts: RunGeminiOptions): Promise<void> {
    if (this.runs.has(opts.sessionId)) throw new Error('This chat already has an active Gemini turn.');
    if (opts.signal?.aborted) { emit({ type: 'result', success: false }); return; }
    const cwd = canonicalizeCwd(rawCwd);
    const ephemeral = opts.ephemeral === true;
    const { acp, live, owned } = this.acquireConnection(opts.sessionId, cwd, ephemeral);
    const run: ActiveRun = {
      acp, acpSessionId: null, turnId: null, cancelling: false, abortedLocally: false, closed: false, settled: false, emit,
      tools: new Map(), textId: null, thoughtId: null, texts: new Map(), seq: 0,
      promptGen: 0, activePrompt: null, pendingSteers: [],
    };
    this.runs.set(opts.sessionId, run);
    let stopTimer: ReturnType<typeof setTimeout> | undefined;
    let success: boolean | undefined;
    const cancel = () => {
      run.cancelling = true;
      if (ephemeral && owned) {
        // Ephemeral subagent runs are abandoned immediately on cancel/timeout: terminate the dedicated worker now.
        run.abortedLocally = true;
        acp.stop(new Error('Gemini subagent cancelled.'));
        return;
      }
      if (!run.acpSessionId) {
        // Cancelled during initialize / session/resume / session/new before a prompt started.
        if (!this.sharedAcp) {
          run.abortedLocally = true;
          acp.stop(new Error('Gemini turn cancelled during startup.'));
        }
        return;
      }
      if (stopTimer) return;
      try { acp.notify('session/cancel', { sessionId: run.acpSessionId }); } catch { /* already disconnected */ }
      stopTimer = setTimeout(() => {
        acp.stop(new Error('Gemini did not finish stopping. It was restarted; send a new message to resume the conversation.'));
      }, this.stopTimeoutMs);
      stopTimer.unref();
    };
    opts.signal?.addEventListener('abort', cancel);
    try {
      if (opts.signal?.aborted) { run.settled = true; success = false; return; }
      const mcpServers = opts.mcpServers ?? [];
      let id = opts.resumeSessionId ?? null, fresh = false, resumeFallback = false;
      if (id && !live.has(id)) {
        try { await acp.request('session/resume', { sessionId: id, cwd, mcpServers }); }
        catch (error) {
          if (!(error instanceof AcpRpcError)) throw error;
          console.warn(`Gemini session ${id} could not be resumed (${error.message}); starting a new one.`);
          id = null;
          resumeFallback = true;
        }
      }
      if (opts.signal?.aborted || run.closed) { run.settled = true; if (!run.closed) success = false; return; }
      if (!id) {
        const created = await acp.request<{ sessionId: string }>('session/new', { cwd, mcpServers });
        if (opts.signal?.aborted || run.closed) { run.settled = true; if (!run.closed) success = false; return; }
        id = created.sessionId;
        fresh = true;
        opts.onSessionId?.(id);
      }
      if (!ephemeral) live.add(id);
      run.acpSessionId = id;
      await acp.request('session/set_config_option', { sessionId: id, configId: 'model', value: opts.model });
      // Not every model offers every level; ignore RPC invalid-value errors, but rethrow disconnects.
      if (opts.effort) {
        await acp.request('session/set_config_option', { sessionId: id, configId: 'thought_level', value: opts.effort })
          .catch(error => { if (!(error instanceof AcpRpcError)) throw error; });
      }
      if (opts.signal?.aborted || run.closed) { run.settled = true; if (!run.closed) success = false; return; }

      run.turnId = randomUUID();
      emit({ type: 'turn_started', turnId: run.turnId });
      const historyPrefix = resumeFallback ? (opts.fallbackHistory?.().trim() || '') : '';
      const parts = [
        fresh && opts.developerInstructions ? opts.developerInstructions : '',
        historyPrefix,
        prompt,
      ].filter(Boolean);
      const blocks = buildPromptBlocks(parts.join('\n\n'), opts.imagePaths);
      let currentGen = ++run.promptGen;
      let currentPromise = acp.request<PromptResult>('session/prompt', { sessionId: id, prompt: blocks }, null);
      if (ephemeral) void currentPromise.catch(() => {});
      run.activePrompt = currentPromise;

      let result!: PromptResult;
      for (;;) {
        try {
          result = await currentPromise;
        } catch (error) {
          if (run.promptGen !== currentGen && run.activePrompt) {
            currentGen = run.promptGen;
            currentPromise = run.activePrompt;
            continue;
          }
          throw error;
        }
        // A mid-turn follow-up causes `agy acp` to resolve the older `session/prompt`
        // immediately while continuing the active stream under the newer request.
        if (run.promptGen !== currentGen && run.activePrompt) {
          currentGen = run.promptGen;
          currentPromise = run.activePrompt;
          continue;
        }
        break;
      }
      run.settled = true;
      if (result.stopReason === 'end_turn') this.flushPendingSteers(run);
      if (typeof result.usage?.outputTokens === 'number') emit({ type: 'token_update', outputTokens: result.usage.outputTokens });
      if (result.stopReason !== 'end_turn' && result.stopReason !== 'cancelled') {
        this.block(run, { type: 'text', id: `${run.turnId}-stop`, text: `Gemini stopped: ${result.stopReason.replace(/_/g, ' ')}.` });
      }
      success = result.stopReason === 'end_turn';
    } catch (error) {
      run.settled = true;
      if (run.closed) return;
      if (run.abortedLocally && opts.signal?.aborted) {
        success = false;
        return;
      }
      if (error instanceof AcpRpcError && /auth/i.test(error.message)) {
        throw new Error('Gemini is not logged in. Run `agy acp --login` in a terminal once, then send your message again.');
      }
      throw error;
    } finally {
      run.settled = true;
      clearTimeout(stopTimer);
      opts.signal?.removeEventListener('abort', cancel);
      if (run.pendingSteers.length) {
        for (const item of run.pendingSteers.splice(0)) item.onDropped?.();
      }
      this.runs.delete(opts.sessionId);
      if (owned) {
        acp.stop();
      } else if (!this.sharedAcp) {
        const entry = this.connections.get(opts.sessionId);
        if (entry?.acp === acp) {
          if (!acp.connected) this.connections.delete(opts.sessionId);
          else entry.lastUsedAt = Date.now();
        } else {
          // Detached connection (e.g., evicted/closed mid-turn): guarantee no orphaned child survives.
          acp.stop();
        }
        this.evictIdleConnections();
      }
      if (success !== undefined && !run.closed) emit({ type: 'result', success });
    }
  }

  /**
   * Queue a mid-turn follow-up into the active `agy acp` session without cancelling
   * in-flight tools or subagents. `agy acp` resolves the previous `session/prompt`
   * and continues streaming under this new request.
   */
  steer(sessionId: string, text: string, imagePaths: string[], opts: SteerGeminiOptions): void {
    const run = this.runs.get(sessionId);
    if (!run || !run.acpSessionId || !run.turnId || run.cancelling || run.closed || run.settled) {
      throw new Error('This turn is no longer accepting input. Your draft has been kept.');
    }
    if (opts.turnId !== undefined && opts.turnId !== run.turnId) {
      throw new Error('The active turn changed. Your draft has been kept.');
    }
    if (!run.acp.connected) {
      throw new Error('Gemini (agy) is disconnected. Your draft has been kept.');
    }
    const blocks = buildPromptBlocks(text, imagePaths);
    if (!blocks.length) throw new Error('Message is empty.');

    run.pendingSteers.push({ clientMessageId: opts.clientMessageId, onDelivered: opts.onDelivered, onDropped: opts.onDropped });
    run.promptGen += 1;
    const nextPrompt = run.acp.request<PromptResult>('session/prompt', { sessionId: run.acpSessionId, prompt: blocks }, null);
    // The active `run()` loop adopts and awaits `run.activePrompt`; prevent unhandled rejections before handoff.
    nextPrompt.catch(() => {});
    run.activePrompt = nextPrompt;
  }

  private flushPendingSteers(run: ActiveRun): void {
    if (!run.pendingSteers.length) return;
    const queued = run.pendingSteers.splice(0);
    run.textId = null;
    run.thoughtId = null;
    run.emit({ type: 'input_boundary' });
    for (const item of queued) item.onDelivered();
  }

  /** Runs unattended like Codex: tool permission requests are approved. */
  private serverRequest(acp: AcpConnection, request: AcpRequest): void {
    if (request.method !== 'session/request_permission') { acp.respondError(request.id, 'Not supported by Agentic.'); return; }
    const options = (request.params.options ?? []) as { optionId: string; kind?: string }[];
    const allow = options.find(o => o.kind === 'allow_once') ?? options.find(o => o.kind?.startsWith('allow'));
    acp.respond(request.id, allow ? { outcome: { outcome: 'selected', optionId: allow.optionId } } : { outcome: { outcome: 'cancelled' } });
  }

  private notification(acp: AcpConnection, { method, params }: AcpNotification): void {
    if (method !== 'session/update') return;
    const run = [...this.runs.values()].find(r => r.acp === acp && r.acpSessionId === params.sessionId);
    const u = params.update as Raw | undefined;
    if (!run?.turnId || !u) return;
    switch (u.sessionUpdate) {
      case 'usage_update': {
        // Marks the end of a model response step so a queued follow-up lands cleanly before the next step.
        run.textId = null;
        run.thoughtId = null;
        return;
      }
      case 'agent_message_chunk': case 'agent_thought_chunk': {
        const content = u.content as Raw | undefined;
        if (content?.type !== 'text') return;
        const thought = u.sessionUpdate === 'agent_thought_chunk';
        const startingNewBlock = thought ? run.thoughtId === null : run.textId === null;
        if (startingNewBlock && run.pendingSteers.length) this.flushPendingSteers(run);
        if (thought) { run.textId = null; run.thoughtId ??= `${run.turnId}-${run.seq++}`; }
        else { run.thoughtId = null; run.textId ??= `${run.turnId}-${run.seq++}`; }
        const id = (thought ? run.thoughtId : run.textId)!;
        const next = (run.texts.get(id) ?? '') + str(content.text);
        run.texts.set(id, next);
        this.block(run, thought ? { type: 'thinking', id, thinking: next } : { type: 'text', id, text: next });
        return;
      }
      case 'tool_call': case 'tool_call_update': {
        run.textId = run.thoughtId = null;
        const id = String(u.toolCallId);
        // Existing tools keep updating their pre-follow-up cards; a brand-new tool starts after the follow-up.
        if (u.sessionUpdate === 'tool_call' && !run.tools.has(id) && run.pendingSteers.length) {
          this.flushPendingSteers(run);
        }
        const merged = { ...run.tools.get(id), ...Object.fromEntries(Object.entries(u).filter(([, v]) => v !== undefined && v !== null)) };
        run.tools.set(id, merged);
        const block = toToolBlock(merged);
        if (u.sessionUpdate === 'tool_call' && block.name === 'Bash') noteAgentCommand(block.input.command);
        this.block(run, block);
        return;
      }
      case 'plan': {
        const entries = (u.entries ?? []) as { content: string; status: string }[];
        this.block(run, { type: 'tool_use', id: `plan-${run.turnId}`, name: 'TodoWrite', input: { todos: entries.map(e => ({ content: e.content, activeForm: e.content, status: e.status })) } });
      }
    }
  }

  private block(run: ActiveRun, block: CodexBlock): void { run.emit({ type: 'block', block }); }
}

export const geminiSessions = new GeminiSessions();
process.once('exit', () => geminiSessions.stopAll());
