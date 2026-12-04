/**
 * Background response processing loop
 *
 * Continuously processes streamed responses from the Claude SDK.
 * Handles text deltas, tool use, thinking, compact boundaries,
 * turn completion, and error recovery.
 */

import type { SDKCompactBoundaryMessage } from "@anthropic-ai/claude-agent-sdk";
import { turnNotifications } from '../notifications';
import { noteAgentCommand } from '../review';
import { sessionDb } from "../database";
import { sessionStreamManager } from "../sessionStreamManager";
import { processContextUsage } from "./contextUsageHandler";
import { ArtifactStreamParser } from "../artifacts/streamParser";
import type { ArtifactMeta } from "../artifacts/types";
import { isOrchestratorSubagentTool } from "../../shared/orchestrator";
import { orchestratorProgress } from "../orchestrator/progressTracker";

/**
 * Type guard to check if a message is a compact boundary message
 */
function isCompactBoundaryMessage(message: unknown): message is SDKCompactBoundaryMessage {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message.type === 'system' &&
    'subtype' in message &&
    message.subtype === 'compact_boundary'
  );
}

/** Mutable shape of an artifact block stored in currentMessageContent */
interface MutableArtifactBlock {
  type: 'artifact';
  artifactId: string;
  artifactType: ArtifactMeta['artifactType'];
  title?: string;
  language?: string;
  content: string;
  status: 'streaming' | 'complete';
}

interface MutableTextBlock {
  type: 'text';
  text: string;
}

/**
 * Merge a text chunk into the structured content list, coalescing with the
 * trailing text block if one exists.
 */
function appendTextToContent(content: unknown[], text: string): void {
  const last = content[content.length - 1] as { type?: string } | undefined;
  if (last && last.type === 'text') {
    (last as MutableTextBlock).text += text;
    return;
  }
  content.push({ type: 'text', text });
}

/** Find the artifact block with a given id (if any). */
function findArtifactBlock(
  content: unknown[],
  artifactId: string,
): MutableArtifactBlock | null {
  for (let i = content.length - 1; i >= 0; i--) {
    const b = content[i] as { type?: string; artifactId?: string } | undefined;
    if (b && b.type === 'artifact' && b.artifactId === artifactId) {
      return b as unknown as MutableArtifactBlock;
    }
  }
  return null;
}

/**
 * Start the background response processing loop for a session.
 * This is a fire-and-forget async IIFE that runs until the SDK
 * stream ends or is aborted.
 *
 * `onLoopError` lets the turn launcher self-heal fatal errors (eg a stale
 * resume target). It's invoked on a non-abort loop error; returning true
 * means recovery was initiated and this loop should stay silent (the
 * launcher owns cleanup + any client-facing signal).
 */
export function startResponseLoop(
  sessionId: string,
  apiModelId: string,
  result: AsyncIterable<unknown>,
  activeQueries: Map<string, unknown>,
  onLoopError?: () => boolean,
): void {
  (async () => {
    // Keep the source identity: after Stop a replacement stream may already
    // exist under the same chat ID when the old iterator finishes unwinding.
    const streamSignal = sessionStreamManager.getAbortController(sessionId)?.signal;
    // Per-turn state (resets after each completion)
    let currentMessageContent: unknown[] = [];
    let currentTextResponse = '';
    let totalCharCount = 0;
    // Artifact-aware stream parser; re-created at the start of every turn.
    let artifactParser = new ArtifactStreamParser();

    // Load previous cumulative output tokens from DB
    const sessionData = sessionDb.getSession(sessionId);
    const baseOutputTokens = sessionData?.output_tokens || 0;
    let currentMessageId: string | null = null;
    let exitPlanModeSentThisTurn = false;
    let toolUseCount = 0;
    // Tracks the last model the API reported serving, so we log model
    // verification once per change instead of on every assistant message.
    let lastServedModel: string | null = null;
    // Tracks whether stream_event messages have been received for the current
    // model response. The SDK falls back to non-streaming on transient API
    // errors (e.g. max_tokens > 128000), in which case text/thinking blocks
    // arrive only via the final `assistant` message and must be processed
    // there. Reset on every `message_start` so each model response within a
    // multi-turn (tool-use loop) is evaluated independently.
    let receivedStreamEvent = false;
    let lastTurnSuccess = true;
    // A follow-up read after a `result` starts its own CLI turn (and result).
    let betweenTurns = false;
    // Input side of the latest main-loop API call = current context size.
    // Result usage is summed over every call in a turn/session, so it can't be used.
    let contextTokens: number | undefined;

    const sessionStartTime = Date.now();

    // Forward cross-provider orchestrator subagent progress directly into persisted
    // message blocks and live WebSocket updates when this session uses an orchestrator pair.
    if (sessionData?.subagent_model) {
      orchestratorProgress.setSink(sessionId, (toolUseId, meta) => {
        if (streamSignal?.aborted) return;
        for (const item of currentMessageContent) {
          if (item && typeof item === 'object' && (item as Record<string, unknown>).type === 'tool_use' && (item as Record<string, unknown>).id === toolUseId) {
            Object.assign(item as Record<string, unknown>, meta);
            if (currentMessageId) {
              try { sessionDb.updateMessage(currentMessageId, JSON.stringify(currentMessageContent)); } catch { /* ignore */ }
            }
            break;
          }
        }
        sessionStreamManager.safeSend(sessionId, JSON.stringify({
          type: 'tool_use',
          toolId: toolUseId,
          subagentModel: meta.subagentModel,
          subagentEffort: meta.subagentEffort,
          subagentStatus: meta.subagentStatus,
          nestedTools: meta.nestedTools,
          sessionId,
        }));
      });
    }

    // Heartbeat every 30 seconds to prevent WebSocket idle timeout
    const heartbeatInterval = setInterval(() => {
      const elapsed = Math.floor((Date.now() - sessionStartTime) / 1000);
      sessionStreamManager.safeSend(sessionId, JSON.stringify({
        type: 'keepalive',
        elapsedSeconds: elapsed,
        sessionId,
      }));
    }, 30000);

    try {
      for await (const message of result as AsyncIterable<Record<string, unknown>>) {
        if (streamSignal?.aborted) throw new DOMException('Generation aborted by user', 'AbortError');

        // Authoritative turn state. The CLI also starts turns without user input
        // (background agents/tasks finishing), and may emit several results per send.
        if (message.type === 'system' && message.subtype === 'session_state_changed') {
          if (message.state === 'running') {
            sessionStreamManager.setGenerating(sessionId, true);
            sessionStreamManager.safeSend(sessionId, JSON.stringify({ type: 'generation_started', sessionId }));
          } else if (message.state === 'idle') {
            sessionStreamManager.setIdle(sessionId);
            sessionStreamManager.safeSend(sessionId, JSON.stringify({ type: 'result', success: lastTurnSuccess, sessionId }));
          }
          continue;
        }
        if (message.type === 'system' && message.subtype === 'background_tasks_changed') {
          const tasks = (message.tasks ?? []) as Array<{ ambient?: boolean }>;
          sessionStreamManager.setBackgroundTaskCount(sessionId, tasks.filter(t => !t.ambient).length);
          continue;
        }
        // "started" marks where Claude reads a mid-turn follow-up (between tool
        // rounds, or as the next turn). Split the reply there so history order matches.
        if (message.type === 'command_lifecycle') {
          const input = message.state === 'started'
            ? sessionStreamManager.takeQueuedInput(sessionId, message.command_uuid as string)
            : undefined;
          if (input) {
            for (const ev of artifactParser.flush()) applyParserEvent(ev, sessionId, currentMessageContent);
            if (currentMessageContent.length > 0) {
              if (currentMessageId) sessionDb.updateMessage(currentMessageId, JSON.stringify(currentMessageContent));
              else sessionDb.addMessage(sessionId, 'assistant', JSON.stringify(currentMessageContent));
            }
            currentMessageContent = [];
            currentTextResponse = '';
            currentMessageId = null;
            artifactParser = new ArtifactStreamParser();
            const saved = sessionDb.addMessage(sessionId, 'user', input.stored);
            sessionStreamManager.safeSend(sessionId, JSON.stringify({
              type: 'session_message', sessionId, message: saved, clientMessageId: input.clientMessageId,
            }));
            if (betweenTurns) {
              betweenTurns = false;
              turnNotifications.begin(sessionId, sessionDb.getSession(sessionId)?.title ?? 'Chat');
            }
          }
          continue;
        }

        // Capture SDK's internal session ID from init message
        if (message.type === 'system' && (message as { subtype?: string }).subtype === 'init') {
          const sdkSessionId = (message as { session_id?: string }).session_id;
          if (sdkSessionId && sdkSessionId !== sessionId) {
            sessionDb.updateSdkSessionId(sessionId, sdkSessionId as string);
          }
          continue;
        }

        // Detect compact boundary
        if (isCompactBoundaryMessage(message)) {
          handleCompactBoundary(message, sessionId);
          continue;
        }

        // Handle turn completion
        if (message.type === 'result') {
          // Flush any pending buffered text/artifact bytes before completing.
          const flushEvents = artifactParser.flush();
          for (const ev of flushEvents) {
            applyParserEvent(ev, sessionId, currentMessageContent);
          }

          lastTurnSuccess = handleTurnCompletion(
            message, sessionId, apiModelId,
            currentMessageContent, currentTextResponse,
            currentMessageId, baseOutputTokens, totalCharCount, contextTokens,
          );

          // Reset state for next turn
          betweenTurns = true;
          currentMessageContent = [];
          currentTextResponse = '';
          currentMessageId = null;
          exitPlanModeSentThisTurn = false;
          toolUseCount = 0;
          receivedStreamEvent = false;
          artifactParser = new ArtifactStreamParser();
          continue;
        }

        // Handle stream events (text deltas, thinking, etc.)
        if (message.type === 'stream_event') {
          if (message.parent_tool_use_id) continue; // sub-agent output never belongs in the main reply
          betweenTurns = false;
          const event = message.event as Record<string, unknown>;
          // A `message_start` event signals a new model response within
          // the same turn (e.g. after a tool call). Reset the flag so
          // each model response is evaluated independently — if the SDK
          // streams the first response but falls back to non-streaming
          // for the second, we still recover its text/thinking content.
          if (event.type === 'message_start') {
            receivedStreamEvent = false;
          } else {
            receivedStreamEvent = true;
          }
          const result = handleStreamEvent(
            event, sessionId,
            artifactParser,
            currentTextResponse, currentMessageContent,
            currentMessageId, totalCharCount, baseOutputTokens,
          );
          currentTextResponse = result.currentTextResponse;
          currentMessageId = result.currentMessageId;
          totalCharCount = result.totalCharCount;

          // Memory safeguard: abort if output exceeds 50MB
          const MAX_OUTPUT_CHARS = 50_000_000;
          if (totalCharCount > MAX_OUTPUT_CHARS) {
            turnNotifications.finish(sessionId, 'error');
            console.warn(`⚠️ Session ${sessionId.substring(0, 8)} exceeded ${MAX_OUTPUT_CHARS / 1_000_000}MB output limit, aborting`);
            sessionStreamManager.abortSession(sessionId);
          }
          continue;
        }

        // Persist portable tool outcomes. The SDK represents them as user
        // messages, but they belong with the assistant's tool call for our
        // stored turn and cross-provider handoff.
        if (message.type === 'user') {
          if (message.parent_tool_use_id) continue;
          const toolResults = extractPortableToolResults(message);
          if (toolResults.length > 0) {
            currentMessageContent.push(...toolResults);
            if (!currentMessageId) {
              currentMessageId = sessionDb.addMessage(
                sessionId, 'assistant', JSON.stringify(currentMessageContent),
              ).id;
            } else {
              sessionDb.updateMessage(currentMessageId, JSON.stringify(currentMessageContent));
            }
          }
          continue;
        }

        // Handle assistant messages (tool use blocks, content)
        if (message.type === 'assistant') {
          // Model verification: the API stamps every assistant message with
          // the model that actually generated it. Log it so the served model
          // is never silent — and warn loudly if it differs from what we
          // requested. Sub-agent messages are skipped (they legitimately run
          // on different models, e.g. sonnet workers).
          const isSubagentMessage = Boolean(
            (message as { parent_tool_use_id?: string | null }).parent_tool_use_id
          );
          const servedModel = (message.message as { model?: string } | undefined)?.model;
          if (!isSubagentMessage && servedModel && servedModel !== lastServedModel) {
            lastServedModel = servedModel;
            if (servedModel === apiModelId) {
              console.log(`🤖 Model verified: API served ${servedModel} (as requested)`);
            } else {
              console.warn(`⚠️ MODEL MISMATCH: requested ${apiModelId}, API served ${servedModel}`);
            }
          }

          // Sub-agent tool calls are shown nested under their Agent block, not
          // merged into (and persisted with) the main reply.
          if (isSubagentMessage) {
            emitSubagentToolUses(message, sessionId);
            continue;
          }
          betweenTurns = false;

          const usage = (message.message as { usage?: Record<string, number | undefined> } | undefined)?.usage;
          if (usage) {
            contextTokens = (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);
          }

          const assistantResult = handleAssistantMessage(
            message, sessionId, artifactParser, receivedStreamEvent,
            currentMessageContent, currentMessageId,
            currentTextResponse, totalCharCount, baseOutputTokens,
            exitPlanModeSentThisTurn, toolUseCount,
          );
          currentMessageContent = assistantResult.currentMessageContent;
          currentMessageId = assistantResult.currentMessageId;
          currentTextResponse = assistantResult.currentTextResponse;
          totalCharCount = assistantResult.totalCharCount;
          exitPlanModeSentThisTurn = assistantResult.exitPlanModeSentThisTurn;
          toolUseCount = assistantResult.toolUseCount;
        }
      }
      if (sessionStreamManager.isGenerating(sessionId) && !streamSignal?.aborted) {
        throw new Error('The agent stream ended before completing the turn.');
      }
    } catch (error) {
      await handleLoopError(error, sessionId, activeQueries, currentMessageContent, currentTextResponse, currentMessageId, onLoopError, streamSignal);
    } finally {
      clearInterval(heartbeatInterval);
      if (sessionData?.subagent_model) orchestratorProgress.clearSession(sessionId);
      // Idle cleanup aborts the iterator too. Release its query reference even
      // when the iterator finishes normally instead of throwing AbortError.
      if (activeQueries.get(sessionId) === result) activeQueries.delete(sessionId);
    }
  })();
}

function extractPortableToolResults(message: Record<string, unknown>): Record<string, unknown>[] {
  const sdkMessage = message.message as Record<string, unknown> | undefined;
  if (!Array.isArray(sdkMessage?.content)) return [];

  return (sdkMessage.content as Array<Record<string, unknown>>)
    .filter(block => block.type === 'tool_result')
    .map(block => {
      const raw = block.content ?? '';
      const rendered = typeof raw === 'string' ? raw : JSON.stringify(raw);
      const maxChars = 20_000;
      return {
        type: 'tool_result',
        tool_use_id: block.tool_use_id,
        is_error: block.is_error === true,
        content: rendered.length > maxChars
          ? `${rendered.slice(0, maxChars)}\n... [tool result truncated for storage]`
          : rendered,
      };
    });
}

function handleCompactBoundary(message: SDKCompactBoundaryMessage, sessionId: string): void {
  const trigger = message.compact_metadata.trigger;
  const preTokens = message.compact_metadata.pre_tokens;

  if (trigger === 'auto') {
    console.log(`🗜️ Auto-compact: ${preTokens.toLocaleString()} tokens → summarized`);
    sessionDb.addMessage(sessionId, 'assistant', JSON.stringify([{
      type: 'text',
      text: `--- Auto-compact: Context reached limit (${preTokens.toLocaleString()} tokens). History was automatically summarized ---`
    }]));
    sessionStreamManager.safeSend(sessionId, JSON.stringify({
      type: 'compact_start', trigger: 'auto', preTokens, sessionId,
    }));
  } else {
    console.log(`🗜️ Manual compact: ${preTokens.toLocaleString()} tokens → summarized`);
    sessionDb.addMessage(sessionId, 'assistant', JSON.stringify([{
      type: 'text',
      text: `--- History compacted. Previous messages were summarized to reduce token usage (${preTokens.toLocaleString()} tokens before compact) ---`
    }]));
    sessionStreamManager.safeSend(sessionId, JSON.stringify({
      type: 'compact_complete', preTokens, sessionId,
    }));
  }
}

function emitSubagentToolUses(message: Record<string, unknown>, sessionId: string): void {
  const content = (message.message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return;
  for (const block of content as Array<Record<string, unknown>>) {
    if (block.type !== 'tool_use') continue;
    console.log(`🔧 [${new Date().toISOString()}] Sub-agent tool: ${block.name}`);
    sessionStreamManager.safeSend(sessionId, JSON.stringify({
      type: 'tool_use',
      toolId: block.id,
      toolName: block.name,
      toolInput: block.input,
      parentToolUseId: message.parent_tool_use_id,
      sessionId,
    }));
  }
}

/** Persists the finished turn and returns whether it succeeded. Idle state is driven by session_state_changed. */
function handleTurnCompletion(
  message: Record<string, unknown>,
  sessionId: string,
  apiModelId: string,
  currentMessageContent: unknown[],
  currentTextResponse: string,
  currentMessageId: string | null,
  baseOutputTokens: number,
  totalCharCount: number,
  contextTokens: number | undefined,
): boolean {
  console.log(`✅ Turn completed: ${message.subtype}`);

  // Final save (if no content was saved incrementally)
  if (!currentMessageId) {
    if (currentMessageContent.length > 0) {
      sessionDb.addMessage(sessionId, 'assistant', JSON.stringify(currentMessageContent));
    } else if (currentTextResponse) {
      sessionDb.addMessage(sessionId, 'assistant', JSON.stringify([{ type: 'text', text: currentTextResponse }]));
    }
  } else {
    // Persist the final structured state (flush() may have added delta content
    // or closed artifacts after the last incremental save).
    if (currentMessageContent.length > 0) {
      sessionDb.updateMessage(currentMessageId, JSON.stringify(currentMessageContent));
    }
  }

  // Process context usage
  processContextUsage(message, sessionId, apiModelId, baseOutputTokens, totalCharCount, contextTokens);

  const success = message.is_error !== true && message.subtype === 'success';
  if (sessionStreamManager.getAbortController(sessionId)?.signal.aborted) turnNotifications.cancel(sessionId);
  else turnNotifications.finish(sessionId, success ? 'finished' : 'error');
  return success;
}

interface StreamEventResult {
  currentTextResponse: string;
  currentMessageId: string | null;
  totalCharCount: number;
}

/**
 * Apply a single parser event: emits the appropriate WebSocket event and
 * mutates the structured content blocks so the DB save picks up changes.
 */
function applyParserEvent(
  ev: ReturnType<ArtifactStreamParser['feed']>[number],
  sessionId: string,
  currentMessageContent: unknown[],
): string /* stripped text contributed by this event, for token counting */ {
  if (ev.kind === 'text') {
    sessionStreamManager.safeSend(sessionId, JSON.stringify({
      type: 'assistant_message', content: ev.text, sessionId,
    }));
    appendTextToContent(currentMessageContent, ev.text);
    return ev.text;
  }
  if (ev.kind === 'artifactStart') {
    sessionStreamManager.safeSend(sessionId, JSON.stringify({
      type: 'artifact_start',
      artifact: ev.meta,
      sessionId,
    }));
    currentMessageContent.push({
      type: 'artifact',
      artifactId: ev.meta.id,
      artifactType: ev.meta.artifactType,
      title: ev.meta.title,
      language: ev.meta.language,
      content: '',
      status: 'streaming',
    });
    return '';
  }
  if (ev.kind === 'artifactDelta') {
    sessionStreamManager.safeSend(sessionId, JSON.stringify({
      type: 'artifact_delta',
      artifactId: ev.id,
      content: ev.text,
      sessionId,
    }));
    const block = findArtifactBlock(currentMessageContent, ev.id);
    if (block) block.content += ev.text;
    return '';
  }
  if (ev.kind === 'artifactEnd') {
    sessionStreamManager.safeSend(sessionId, JSON.stringify({
      type: 'artifact_end',
      artifactId: ev.id,
      sessionId,
    }));
    const block = findArtifactBlock(currentMessageContent, ev.id);
    if (block) block.status = 'complete';
    return '';
  }
  return '';
}

function handleStreamEvent(
  event: Record<string, unknown>,
  sessionId: string,
  artifactParser: ArtifactStreamParser,
  currentTextResponse: string,
  currentMessageContent: unknown[],
  currentMessageId: string | null,
  totalCharCount: number,
  baseOutputTokens: number,
): StreamEventResult {
  if (event.type === 'content_block_start') {
    const contentBlock = event.content_block as Record<string, unknown> | undefined;
    if (contentBlock?.type === 'thinking') {
      sessionStreamManager.safeSend(sessionId, JSON.stringify({
        type: 'thinking_start', sessionId,
      }));
    }
  } else if (event.type === 'content_block_delta') {
    const delta = event.delta as Record<string, unknown> | undefined;
    let deltaChars = 0;

    if (delta?.type === 'text_delta') {
      const text = delta.text as string;
      deltaChars = text.length;

      // Route the incoming chunk through the artifact parser and emit events.
      const parserEvents = artifactParser.feed(text);
      let strippedTextThisDelta = '';
      for (const ev of parserEvents) {
        strippedTextThisDelta += applyParserEvent(ev, sessionId, currentMessageContent);
      }
      currentTextResponse += strippedTextThisDelta;

      // Incremental save every ~500 chars (approximated by raw delta volume)
      if ((currentTextResponse.length + strippedTextThisDelta.length) % 500 < text.length) {
        if (currentMessageContent.length > 0) {
          if (!currentMessageId) {
            const msg = sessionDb.addMessage(sessionId, 'assistant',
              JSON.stringify(currentMessageContent));
            currentMessageId = msg.id;
          } else {
            sessionDb.updateMessage(currentMessageId, JSON.stringify(currentMessageContent));
          }
        }
      }
    } else if (delta?.type === 'input_json_delta') {
      const jsonDelta = (delta.partial_json || '') as string;
      deltaChars = jsonDelta.length;
    } else if (delta?.type === 'thinking_delta') {
      const thinkingText = (delta.thinking || '') as string;
      deltaChars = thinkingText.length;
      sessionStreamManager.safeSend(sessionId, JSON.stringify({
        type: 'thinking_delta', content: thinkingText, sessionId,
      }));
    } else if (delta?.type === 'signature_delta') {
      // Silently ignore signature deltas
      deltaChars = 0;
    } else if (delta?.type) {
      console.log('⚠️ Unknown delta type:', delta.type);
    }

    totalCharCount += deltaChars;

    // Send token count update
    const estimatedTokens = Math.floor(totalCharCount / 4);
    const cumulativeTokens = baseOutputTokens + estimatedTokens;
    if (deltaChars > 0) {
      sessionStreamManager.safeSend(sessionId, JSON.stringify({
        type: 'token_update', outputTokens: cumulativeTokens, sessionId,
      }));
    }
  }

  return { currentTextResponse, currentMessageId, totalCharCount };
}

interface AssistantMessageResult {
  currentMessageContent: unknown[];
  currentMessageId: string | null;
  currentTextResponse: string;
  totalCharCount: number;
  exitPlanModeSentThisTurn: boolean;
  toolUseCount: number;
}

function handleAssistantMessage(
  message: Record<string, unknown>,
  sessionId: string,
  artifactParser: ArtifactStreamParser,
  receivedStreamEvent: boolean,
  currentMessageContent: unknown[],
  currentMessageId: string | null,
  currentTextResponse: string,
  totalCharCount: number,
  baseOutputTokens: number,
  exitPlanModeSentThisTurn: boolean,
  toolUseCount: number,
): AssistantMessageResult {
  const msgObj = message.message as Record<string, unknown>;
  const content = msgObj?.content;

  if (!Array.isArray(content)) {
    return {
      currentMessageContent, currentMessageId,
      currentTextResponse, totalCharCount,
      exitPlanModeSentThisTurn, toolUseCount,
    };
  }

  // When the SDK streams normally, text and thinking blocks were already
  // emitted via `text_delta` / `thinking_delta` events and shouldn't be
  // re-processed here. When streaming fails and the SDK falls back to a
  // non-streaming response, this `assistant` message is the *only* place
  // text/thinking content arrives — process them here so the UI doesn't
  // silently lose them.
  if (!receivedStreamEvent) {
    for (const block of content as Array<Record<string, unknown>>) {
      if (block.type === 'text' && typeof block.text === 'string') {
        const text = block.text as string;
        if (!text) continue;
        // Feed the full text through the artifact parser so artifacts in
        // non-streamed responses are still extracted. The parser handles
        // emission of `assistant_message` / `artifact_*` events and
        // appending the right blocks to currentMessageContent.
        const parserEvents = artifactParser.feed(text);
        let strippedText = '';
        for (const ev of parserEvents) {
          strippedText += applyParserEvent(ev, sessionId, currentMessageContent);
        }
        // Also flush any trailing buffered bytes — there are no more
        // deltas coming for this block.
        const flushEvents = artifactParser.flush();
        for (const ev of flushEvents) {
          strippedText += applyParserEvent(ev, sessionId, currentMessageContent);
        }
        currentTextResponse += strippedText;
        totalCharCount += text.length;

        const cumulativeTokens = baseOutputTokens + Math.floor(totalCharCount / 4);
        sessionStreamManager.safeSend(sessionId, JSON.stringify({
          type: 'token_update', outputTokens: cumulativeTokens, sessionId,
        }));
      } else if (block.type === 'thinking') {
        const thinkingText = (block.thinking || '') as string;
        if (!thinkingText) continue;
        sessionStreamManager.safeSend(sessionId, JSON.stringify({
          type: 'thinking_start', sessionId,
        }));
        sessionStreamManager.safeSend(sessionId, JSON.stringify({
          type: 'thinking_delta', content: thinkingText, sessionId,
        }));
        totalCharCount += thinkingText.length;
      }
    }
  }

  // Append non-text blocks. Text blocks are already in currentMessageContent
  // either via the streaming parser path or the non-streaming recovery
  // above. Thinking and tool_use blocks are persisted as-is so refreshes
  // see the same shape the API returned.
  const blocksToAppend: unknown[] = [];
  for (const block of content as Array<Record<string, unknown>>) {
    if (block.type === 'text') continue;
    if (block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string' && isOrchestratorSubagentTool(block.name)) {
      const meta = orchestratorProgress.getMetadata(sessionId, block.id);
      if (meta) Object.assign(block, meta);
    }
    blocksToAppend.push(block);
  }
  if (blocksToAppend.length > 0) {
    currentMessageContent.push(...blocksToAppend);
  }

  // Incremental save
  if (currentMessageContent.length > 0) {
    if (!currentMessageId) {
      const msg = sessionDb.addMessage(sessionId, 'assistant', JSON.stringify(currentMessageContent));
      currentMessageId = msg.id;
    } else {
      sessionDb.updateMessage(currentMessageId, JSON.stringify(currentMessageContent));
    }
  }

  // Process tool use blocks
  for (const block of content as Array<Record<string, unknown>>) {
    if (block.type !== 'tool_use') continue;

    toolUseCount++;
    if (block.name === 'Bash') noteAgentCommand((block.input as Record<string, unknown> | undefined)?.command);
    const toolTimestamp = new Date().toISOString();
    console.log(`🔧 [${toolTimestamp}] Tool #${toolUseCount}: ${block.name}`);

    // Handle ExitPlanMode (deduplicate)
    if (block.name === 'ExitPlanMode') {
      if (!exitPlanModeSentThisTurn) {
        exitPlanModeSentThisTurn = true;
        sessionStreamManager.safeSend(sessionId, JSON.stringify({
          type: 'exit_plan_mode',
          plan: (block.input as Record<string, unknown>)?.plan || 'No plan provided',
          sessionId,
        }));
      }
      continue;
    }

    // Regular tool use
    const subMeta = typeof block.id === 'string' && typeof block.name === 'string' && isOrchestratorSubagentTool(block.name)
      ? orchestratorProgress.getMetadata(sessionId, block.id)
      : undefined;
    sessionStreamManager.safeSend(sessionId, JSON.stringify({
      type: 'tool_use',
      toolId: block.id,
      toolName: block.name,
      toolInput: block.input,
      ...(subMeta ? {
        subagentModel: subMeta.subagentModel,
        subagentEffort: subMeta.subagentEffort,
        subagentStatus: subMeta.subagentStatus,
        nestedTools: subMeta.nestedTools,
      } : {}),
      sessionId,
    }));
  }

  return {
    currentMessageContent, currentMessageId,
    currentTextResponse, totalCharCount,
    exitPlanModeSentThisTurn, toolUseCount,
  };
}

async function handleLoopError(
  error: unknown,
  sessionId: string,
  activeQueries: Map<string, unknown>,
  currentMessageContent: unknown[],
  currentTextResponse: string,
  currentMessageId: string | null,
  onLoopError?: () => boolean,
  streamSignal?: AbortSignal,
): Promise<void> {
  const ownsStream = !streamSignal || sessionStreamManager.getAbortController(sessionId)?.signal === streamSignal;
  const errorMessage = error instanceof Error ? error.message : String(error);

  // User-triggered abort (expected)
  if (streamSignal?.aborted || errorMessage.includes('aborted by user') || errorMessage.includes('AbortError')) {
    console.log(`✅ Generation stopped by user: ${sessionId.substring(0, 8)}`);

    // Preserve this source's partial output even if a newer stream now owns the
    // chat. Only lifecycle cleanup and notifications require current ownership.
    if (!currentMessageId && sessionDb.getSession(sessionId)) {
      if (currentMessageContent.length > 0) {
        sessionDb.addMessage(sessionId, 'assistant', JSON.stringify(currentMessageContent));
        console.log(`💾 Saved ${currentMessageContent.length} content blocks from aborted response`);
      } else if (currentTextResponse) {
        sessionDb.addMessage(sessionId, 'assistant', JSON.stringify([{ type: 'text', text: currentTextResponse }]));
        console.log(`💾 Saved ${currentTextResponse.length} chars from aborted response`);
      }
    }

    if (!ownsStream) return;
    turnNotifications.cancel(sessionId);
    sessionStreamManager.safeSend(sessionId, JSON.stringify({
      type: 'result', success: true, sessionId,
    }));

    // Wait for SDK to flush transcript
    await new Promise(resolve => setTimeout(resolve, 500));

    if (streamSignal && sessionStreamManager.getAbortController(sessionId)?.signal !== streamSignal) return;
    sessionStreamManager.cleanupSession(sessionId, 'user_aborted');
    activeQueries.delete(sessionId);
    return;
  }

  if (!ownsStream) return;
  // Actual error
  // Log the stack string, not the Error object: Bun prints source excerpts for
  // thrown errors, which for the minified SDK bundle is pages of noise.
  console.error(`❌ Background response loop error for session ${sessionId}:`,
    error instanceof Error ? error.stack ?? errorMessage : errorMessage);

  // Give the turn launcher a chance to self-heal (eg a stale resume target).
  // If it handles recovery it owns cleanup + respawn, so stay silent here.
  if (onLoopError && onLoopError()) {
    return;
  }

  turnNotifications.finish(sessionId, 'error');
  sessionStreamManager.cleanupSession(sessionId, 'loop_error');
  activeQueries.delete(sessionId);

  sessionStreamManager.safeSend(sessionId, JSON.stringify({
    type: 'error',
    message: errorMessage || 'Response processing error',
    sessionId,
  }));
}
