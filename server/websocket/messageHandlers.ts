/**
 * WebSocket Message Handlers — Router
 *
 * Dispatches incoming WebSocket messages to focused handler modules.
 * The core chat flow is handled in handleChatMessage (this file),
 * with sub-responsibilities delegated to:
 *   - controlHandlers.ts  — plan approval, permission mode, stop, kill, answer
 *   - responseLoop.ts     — background response streaming from SDK
 *   - branchContext.ts    — branch history formatting
 *   - contextUsageHandler.ts — token usage tracking
 */

import { turnNotifications } from '../notifications';
import { query } from "@anthropic-ai/claude-agent-sdk";
import { sessionDb } from "../database";
import { buildGithubContext, buildOrchestratorContext, getSystemPrompt, injectWorkingDirIntoAgents } from "../systemPrompt";
import { buildClaudeSubprocessEnv, configureProvider, resolveAnthropicAuthEnv } from "../providers";
import { getMcpServers, toCodexMcpServers } from "../mcpServers";
import { getChatBridgeMcpConfig } from "../chatBridge";
import { orchestratorMcpServer } from "../orchestrator/mcpServer";
import { orchestratorProgress } from "../orchestrator/progressTracker";
import {
  extractSubagentToolArgs,
  isOrchestratorSubagentTool,
  normalizeEffortForProvider,
  ORCHESTRATOR_MCP_SERVER_NAME,
} from "../../shared/orchestrator";
import { getModelConfig, normalizeOptionalModelId } from "../../client/config/models";
import { getPortOwnerPid } from "../mcpCleanup";
import { getOrCreateMcpBridge, isMcpBridgeRegistered } from "../mcpSingletonBridge";
import { mcpClientManager } from "../mcpClientManager";
import { AGENT_REGISTRY } from "../agents";
import { validateDirectory } from "../directoryUtils";
import { getRuntimeSessionPaths } from '../sessionWorkspace';
import { processAttachments } from '../attachments';
import { codexSessions } from '../providers/codex';
import { geminiSessions } from '../providers/gemini';
import { handleGeminiProvider } from './geminiHandler';
import { loadUserConfig } from "../userConfig";
import { parseApiError, getUserFriendlyMessage } from "../utils/apiErrors";
import { sessionStreamManager, type ContentBlock, type MessageContent } from "../sessionStreamManager";
import { expandSlashCommand } from "../slashCommandExpander";
import { generateChatTitle } from "../utils/chatTitles";
import { buildCodexSkillConfig, discoverUserSkills, normalizeSkillPolicy } from '../skills';

import type { ChatWebSocket } from "./types";
import { MODEL_MAP, pendingQuestions } from "./types";
import { formatBranchHistory } from "./branchContext";
import { startResponseLoop } from "./responseLoop";
import {
  handleAnswerQuestion,
  handleApprovePlan,
  handleSetPermissionMode,
  handleKillBackgroundProcess,
  handleStopGeneration,
} from "./controlHandlers";
import { normalizeModelId, type ProviderType } from "../../client/config/models";
import { getClaudeThinkingOptions } from "./claudeThinking";

// ───────────────────────────────────────────────
// Main message router
// ───────────────────────────────────────────────

const chatSubmissions = new Set<string>();
// Providers that run their own agent runtime and persist turns as session_message snapshots.
const isNativeProvider = (provider?: string) => provider === 'codex' || provider === 'gemini';

export function isChatSubmitting(sessionId: string): boolean {
  return chatSubmissions.has(sessionId);
}

/** Wake an idle chat from an internal caller (e.g., inter-chat coordination MCP) without requiring an open tab. */
export async function triggerInternalChatTurn(
  sessionId: string,
  content: string,
  activeQueries: Map<string, unknown>,
): Promise<void> {
  if (chatSubmissions.has(sessionId) || codexSessions.isActive(sessionId) || geminiSessions.isActive(sessionId)) {
    throw new Error('This chat already has an active turn.');
  }
  chatSubmissions.add(sessionId);
  const headlessWs = {
    readyState: 0,
    data: { type: 'chat' as const, sessionId },
    send(payload: string) { sessionStreamManager.safeSend(sessionId, payload); },
  } as unknown as ChatWebSocket;
  try {
    await handleChatMessage(headlessWs, { type: 'chat', sessionId, content, internal: true }, activeQueries);
  } catch (error) {
    turnNotifications.finish(sessionId, 'error');
    throw error;
  } finally {
    chatSubmissions.delete(sessionId);
    if (sessionStreamManager.waitsForStopCompletion(sessionId)) {
      sessionStreamManager.cleanupSession(sessionId, 'codex_done');
    }
  }
}

export async function handleWebSocketMessage(
  ws: ChatWebSocket,
  message: string,
  activeQueries: Map<string, unknown>
): Promise<void> {
  if (ws.data?.type === 'hot-reload') return;

  try {
    const data = JSON.parse(message);

    switch (data.type) {
      case 'ping':
        ws.send(JSON.stringify({ type: 'pong' }));
        break;
      case 'chat': {
        if (typeof data.sessionId !== 'string') throw new Error('Missing sessionId');
        if (chatSubmissions.has(data.sessionId) || codexSessions.isActive(data.sessionId) || geminiSessions.isActive(data.sessionId)) {
          ws.send(JSON.stringify({ type: 'input_rejected', sessionId: data.sessionId, message: 'This chat already has an active turn. Send a follow-up instead.' }));
          break;
        }
        chatSubmissions.add(data.sessionId);
        try { await handleChatMessage(ws, data, activeQueries); }
        catch (error) { turnNotifications.finish(data.sessionId, 'error'); throw error; }
        finally {
          chatSubmissions.delete(data.sessionId);
          if (sessionStreamManager.waitsForStopCompletion(data.sessionId)) {
            sessionStreamManager.cleanupSession(data.sessionId, 'codex_done');
          }
        }
        break;
      }
      case 'approve_plan':
        await handleApprovePlan(ws, data, activeQueries);
        break;
      case 'set_permission_mode':
        await handleSetPermissionMode(ws, data, activeQueries);
        break;
      case 'answer_question':
        handleAnswerQuestion(data);
        break;
      case 'kill_background_process':
        await handleKillBackgroundProcess(ws, data);
        break;
      case 'stop_generation':
        await handleStopGeneration(ws, data);
        break;
      case 'reconnect':
        handleReconnect(ws, data);
        break;
    }
  } catch (error) {
    console.error('WebSocket message error:', error);
    ws.send(JSON.stringify({
      type: 'error',
      error: error instanceof Error ? error.message : 'Invalid message format',
      sessionId: ws.data?.sessionId
    }));
  }
}

// ───────────────────────────────────────────────
// Reconnect handler
// ───────────────────────────────────────────────

function handleReconnect(ws: ChatWebSocket, data: Record<string, unknown>): void {
  const { sessionId } = data;
  if (!sessionId || typeof sessionId !== 'string') return;

  const session = sessionDb.getSession(sessionId);
  if (!session) {
    console.warn(`⚠️ Reconnect for non-existent session: ${sessionId.substring(0, 8)}`);
    ws.send(JSON.stringify({ type: 'reconnect_ack', sessionId, isGenerating: false }));
    return;
  }

  ws.data = { type: 'chat', sessionId };
  sessionStreamManager.updateWebSocket(sessionId, ws);
  const generating = sessionStreamManager.isGenerating(sessionId);
  console.log(`🔄 Client reconnected for session ${sessionId.substring(0, 8)} (${generating ? '⚡ generating' : '💤 idle'})`);
  if (isNativeProvider(MODEL_MAP[normalizeModelId(session.model)]?.provider)) {
    ws.send(JSON.stringify({ type: 'session_history', sessionId, messages: sessionDb.getSessionMessages(sessionId) }));
    const question = codexSessions.pendingQuestion(sessionId);
    ws.send(JSON.stringify({ type: 'question_state', sessionId, question }));
  }
  const turnId = codexSessions.activeTurnId(sessionId) ?? geminiSessions.activeTurnId(sessionId);
  ws.send(JSON.stringify({ type: 'reconnect_ack', sessionId, isGenerating: generating, turnId }));
}

// ───────────────────────────────────────────────
// Chat message handler
// ───────────────────────────────────────────────

// Track the effort last applied to each live Claude SDK subprocess so mid-chat
// thinking adjustments update the running query seamlessly.
const lastClaudeEffort = new Map<string, string>();

async function handleChatMessage(
  ws: ChatWebSocket,
  data: Record<string, unknown>,
  activeQueries: Map<string, unknown>
): Promise<void> {
  const { content, sessionId, model, timezone, effort, subagentModel, subagentEffort } = data;

  if (!content || !sessionId) {
    ws.send(JSON.stringify({ type: 'error', error: 'Missing content or sessionId', sessionId }));
    return;
  }

  const session = sessionDb.getSession(sessionId as string);
  if (!session) {
    console.error('❌ Session not found:', sessionId);
    ws.send(JSON.stringify({ type: 'error', message: 'Session not found', sessionId }));
    return;
  }

  turnNotifications.begin(session.id, session.title);

  const requestedModelId = typeof model === 'string' ? normalizeModelId(model) : undefined;
  const storedModelId = session.model ? normalizeModelId(session.model) : undefined;
  const hasPriorMessages = session.message_count > 0;
  const effectiveModelId = hasPriorMessages
    ? (storedModelId || normalizeModelId())
    : (requestedModelId || storedModelId || normalizeModelId());

  if (session.model !== effectiveModelId) {
    sessionDb.updateSessionModel(sessionId as string, effectiveModelId);

    if (session.sdk_session_id && storedModelId && storedModelId !== effectiveModelId) {
      sessionDb.updateSdkSessionId(sessionId as string, null);
      session.sdk_session_id = undefined;
      console.log(`🔄 Cleared SDK session ID after model changed from ${storedModelId} to ${effectiveModelId}`);
    }

    session.model = effectiveModelId;
  }

  if (session.workspace_status === 'preparing') {
    turnNotifications.finish(session.id, 'error');
    ws.send(JSON.stringify({ type: 'error', message: 'Branch workspace is still being prepared.', sessionId }));
    return;
  }
  if (session.workspace_status === 'failed') {
    turnNotifications.finish(session.id, 'error');
    ws.send(JSON.stringify({
      type: 'error',
      message: `Branch workspace preparation failed: ${session.workspace_error || 'unknown error'}`,
      sessionId,
    }));
    return;
  }

  const runtimePaths = getRuntimeSessionPaths(session);
  const workingDir = runtimePaths.workspace;

  // Process attachments
  const { imageBlocks, imagePaths, filePaths } = processAttachments(
    content, sessionId as string, runtimePaths.metadata,
  );

  // Extract text content for prompt
  let promptText = typeof content === 'string' ? content : '';
  if (Array.isArray(content)) {
    const textBlocks = (content as Array<Record<string, unknown>>)
      .filter(b => b.type === 'text')
      .map(b => b.text as string);
    promptText = textBlocks.join('\n');
  }

  // Handle special commands
  if (!promptText.trim() && imageBlocks.length > 0) {
    promptText = 'Please inspect the attached image.';
  } else if (!promptText.trim() && filePaths.length > 0) {
    promptText = 'Please inspect the attached file.';
  }

  const trimmedPrompt = promptText.trim();
  if (handleSpecialCommands(ws, trimmedPrompt, sessionId as string)) { turnNotifications.cancel(sessionId as string); return; }

  // Check before saving input or reserving a stream. A removed workspace must
  // not leave a Codex session permanently marked as generating.
  const validation = validateDirectory(workingDir);
  if (!validation.valid) {
    turnNotifications.finish(session.id, 'error');
    ws.send(JSON.stringify({ type: 'error', message: `Working directory error: ${validation.error}. Select an existing working directory to continue this chat.`, sessionId }));
    return;
  }

  // Save user message to database
  const contentForDb = typeof content === 'string' ? content : JSON.stringify(content);
  const savedUserMessage = sessionDb.addMessage(sessionId as string, 'user', contentForDb);
  if (isNativeProvider(MODEL_MAP[effectiveModelId]?.provider) || data.internal === true) {
    ws.send(JSON.stringify({ type: 'session_message', sessionId, message: savedUserMessage, clientMessageId: data.clientMessageId }));
  }

  // Expand slash commands
  if (trimmedPrompt.startsWith('/')) {
    const expandedPrompt = expandSlashCommand(trimmedPrompt, workingDir, runtimePaths.metadata);
    if (expandedPrompt) {
      promptText = expandedPrompt;
    } else {
      console.warn(`⚠️  Slash command not found: ${promptText}`);
    }
  }

  // Build multimodal content
  let messageContent: MessageContent = promptText;
  if (imageBlocks.length > 0 || filePaths.length > 0) {
    const contentParts: ContentBlock[] = [];
    contentParts.push(...imageBlocks);

    if (filePaths.length > 0) {
      const fileRefs = filePaths.map(p => `[File attached: ${p}]`).join('\n');
      promptText = fileRefs + '\n\n' + promptText;
    }
    if (promptText.trim()) {
      contentParts.push({ type: 'text', text: promptText });
    }
    messageContent = contentParts;
    console.log(`📷 Built multimodal message: ${imageBlocks.length} image(s), ${contentParts.filter(b => b.type === 'text').length} text block(s)`);
  }

  // Check if continuing existing stream or starting new
  const isNewStream = !sessionStreamManager.hasStream(sessionId as string);

  // Configure model and provider
  const modelConfig = MODEL_MAP[effectiveModelId] || MODEL_MAP[normalizeModelId()];
  const { apiModelId, provider } = modelConfig;
  const providerType = provider as ProviderType;

  // Sync orchestration settings if supplied on the message (turn 1 allows setting
  // subagentModel; subsequent turns can update effort / subagentEffort / swap subagent).
  const requestedEffort = typeof effort === 'string' && effort.trim() ? effort.trim() : undefined;
  const requestedSubEffort = typeof subagentEffort === 'string' && subagentEffort.trim() ? subagentEffort.trim() : undefined;
  if (!hasPriorMessages && subagentModel !== undefined) {
    const normalizedSub = normalizeOptionalModelId(typeof subagentModel === 'string' ? subagentModel : null);
    if (normalizedSub !== (session.subagent_model ?? null) || requestedEffort || requestedSubEffort) {
      const updated = sessionDb.updateSessionOrchestration(sessionId as string, {
        subagentModel: normalizedSub,
        ...(requestedEffort ? { effort: requestedEffort } : {}),
        ...(normalizedSub && requestedSubEffort ? { subagentEffort: requestedSubEffort } : {}),
      });
      if (updated) {
        session.subagent_model = updated.subagent_model;
        session.orchestrator_effort = updated.orchestrator_effort;
        session.subagent_effort = updated.subagent_effort;
      }
    }
  } else if (requestedEffort && requestedEffort !== session.orchestrator_effort) {
    sessionDb.updateSessionOrchestration(sessionId as string, { effort: requestedEffort });
    session.orchestrator_effort = requestedEffort;
  }

  const effectiveEffort = normalizeEffortForProvider(
    requestedEffort ?? session.orchestrator_effort,
    providerType,
  );
  if (isNativeProvider(providerType)) {
    // Reserve cancellation and reconnect state before asynchronous setup begins.
    sessionStreamManager.getOrCreateStream(sessionId as string);
    sessionStreamManager.updateWebSocket(sessionId as string, ws);
    sessionStreamManager.keepAliveOnDisconnect(sessionId as string);
    sessionStreamManager.setGenerating(sessionId as string, true);
    sessionStreamManager.safeSend(sessionId as string, JSON.stringify({ type: 'generation_started', sessionId }));
  }

  try {
    await configureProvider(providerType);
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    turnNotifications.finish(session.id, 'error');
    console.error('❌ Provider configuration error:', errorMessage);
    ws.send(JSON.stringify({ type: 'error', message: errorMessage, sessionId }));
    return;
  }

  // Auto-generate title
  if (session.title === 'New Chat') {
    const userText = typeof content === 'string' ? content : promptText;
    generateChatTitle(userText).then(title => {
      sessionDb.renameSession(sessionId as string, title);
      turnNotifications.rename(sessionId as string, title);
      sessionStreamManager.safeSend(sessionId as string, JSON.stringify({
        type: 'session_title_updated', sessionId, title,
      }));
    }).catch(err => console.warn('Title generation failed:', err));
  }

  // Get MCP servers (+ built-in inter-chat coordination MCP for Claude, Codex, and Gemini)
  const mcpServers = await getMcpServers(providerType, apiModelId);
  mcpServers.agentic_chats = getChatBridgeMcpConfig(sessionId as string);

  console.log(`📨 [${apiModelId} @ ${provider}] Session: ${sessionId?.toString().substring(0, 8)} (${session.mode} mode) ${isNewStream ? '🆕 NEW SUBPROCESS' : '♻️ CONTINUE SUBPROCESS'}`);

  if (process.platform === 'linux' && workingDir.startsWith('/mnt/')) {
    console.warn('⚠️  WARNING: Working directory is on Windows filesystem (WSL) — 10-20x slower I/O');
  }

  // For existing streams: update WebSocket, enqueue message, return.
  // Re-check: a stopped stream can be cleaned up during the awaits above.
  if (!isNewStream && !isNativeProvider(providerType) && sessionStreamManager.hasStream(sessionId as string)) {
    const abortCtrl = sessionStreamManager.getAbortController(sessionId as string);
    if (abortCtrl?.signal.aborted) {
      console.log(`🔄 Session ${(sessionId as string).substring(0, 8)} was aborted, cleaning up`);
      sessionStreamManager.cleanupSession(sessionId as string, 'pre_send_cleanup');
      activeQueries.delete(sessionId as string);
      // Fall through to create new stream
    } else {
      // Apply mid-chat orchestrator thinking changes to a live Claude subprocess.
      if (providerType === 'anthropic' && lastClaudeEffort.get(sessionId as string) !== effectiveEffort) {
        const liveQuery = activeQueries.get(sessionId as string) as {
          applyFlagSettings?: (settings: Record<string, unknown>) => Promise<void>;
          setMaxThinkingTokens?: (maxThinkingTokens: number | null) => Promise<void>;
        } | undefined;
        const nextThinking = getClaudeThinkingOptions(apiModelId, effectiveEffort);
        try {
          if (nextThinking.effort && liveQuery?.applyFlagSettings) {
            await liveQuery.applyFlagSettings({ effortLevel: nextThinking.effort });
            lastClaudeEffort.set(sessionId as string, effectiveEffort);
            console.log(`🧠 Updated live Claude thinking effort → ${nextThinking.effort}`);
          } else if (nextThinking.thinking && 'budgetTokens' in nextThinking.thinking && typeof nextThinking.thinking.budgetTokens === 'number' && liveQuery?.setMaxThinkingTokens) {
            await liveQuery.setMaxThinkingTokens(nextThinking.thinking.budgetTokens);
            lastClaudeEffort.set(sessionId as string, effectiveEffort);
            console.log(`🧠 Updated live Claude thinking budget → ${nextThinking.thinking.budgetTokens}`);
          }
        } catch (err) {
          console.warn('⚠️ Failed to update live Claude thinking effort:', err);
        }
      }
      sessionStreamManager.updateWebSocket(sessionId as string, ws);
      sessionStreamManager.sendMessage(sessionId as string, messageContent);
      return;
    }
  }

  // Resolve branch/import history before provider dispatch so every adapter
  // receives the same portable handoff instead of only the Claude path.
  if (session.handoff_pending && !session.sdk_session_id) {
    const sessionMessages = sessionDb.getSessionMessages(sessionId as string);
    const priorMessages = sessionMessages.slice(0, -1);
    if (priorMessages.length > 0) {
      const historyContext = formatBranchHistory(priorMessages);
      promptText = `${historyContext}\n\n${promptText}`;
      if (typeof messageContent === 'string') {
        messageContent = promptText;
      } else {
        messageContent = [{ type: 'text' as const, text: historyContext }, ...messageContent];
      }
      console.log(`🌿 Portable handoff: injected ${priorMessages.length} prior messages`);
    }
  }

  // Codex App Server
  if (providerType === 'codex') {
    await handleCodexProvider(
      ws, session, sessionId as string, promptText, workingDir,
      effectiveEffort,
      apiModelId,
      mcpServers,
      imagePaths,
    );
    return;
  }

  if (providerType === 'gemini') {
    const allMcpServers: Record<string, unknown> = { ...mcpServers, ...mcpClientManager.getMcpServersForSDK() };
    await bridgeOrExcludePortBoundMcps(allMcpServers);
    await handleGeminiProvider(session, sessionId as string, promptText, workingDir, effectiveEffort, apiModelId, allMcpServers, imagePaths);
    return;
  }

  // Claude SDK — spawn new stream
  await spawnClaudeStream(
    ws, session, sessionId as string, workingDir, messageContent,
    apiModelId, providerType, timezone as string | undefined,
    mcpServers, activeQueries, effectiveEffort,
  );
}

// ───────────────────────────────────────────────
// Helpers
// ───────────────────────────────────────────────

/** Handle /compact and /clear commands. Returns true if the command was handled. */
function handleSpecialCommands(ws: ChatWebSocket, trimmedPrompt: string, sessionId: string): boolean {
  if (trimmedPrompt === '/compact') {
    console.log('🗜️ /compact command detected');
    ws.send(JSON.stringify({ type: 'compact_loading', sessionId }));
    return false; // Continue to SDK
  }

  if (trimmedPrompt === '/clear') {
    console.log('🧹 /clear command detected — clearing AI context');
    sessionDb.addMessage(sessionId, 'user', '/clear');
    sessionDb.addMessage(sessionId, 'assistant', JSON.stringify([{
      type: 'text',
      text: '--- Context cleared. The AI will not remember previous messages ---'
    }]));
    sessionDb.updateSdkSessionId(sessionId, null);

    const wasAborted = sessionStreamManager.abortSession(sessionId);
    if (wasAborted) {
      console.log('🛑 Aborted existing SDK subprocess for clean start');
      sessionStreamManager.cleanupSession(sessionId, 'clear_command');
    }
    geminiSessions.closeSession(sessionId);

    ws.send(JSON.stringify({
      type: 'assistant_message',
      content: '--- Context cleared. The AI will not remember previous messages ---',
      sessionId,
    }));
    ws.send(JSON.stringify({ type: 'result', success: true, sessionId }));
    return true;
  }

  return false;
}

async function handleCodexProvider(
  ws: ChatWebSocket,
  session: ReturnType<typeof sessionDb.getSession> & object,
  sessionId: string,
  promptText: string,
  workingDir: string,
  effort: string | undefined,
  model: string | undefined,
  mcpServers: Record<string, unknown>,
  imagePaths: string[],
): Promise<void> {
  // The chat router owns stream lifetime, including cancellation during setup.
  const signal = sessionStreamManager.getAbortController(sessionId)?.signal;

  const { CodexMessageStore } = await import('../codex/messageStore');
  const store = new CodexMessageStore(sessionId, sessionDb, message => {
    sessionStreamManager.safeSend(sessionId, JSON.stringify({ type: 'session_message', sessionId, message }));
  }, error => {
    console.error('Could not save Codex output:', error);
    turnNotifications.finish(sessionId, 'error');
    sessionStreamManager.safeSend(sessionId, JSON.stringify({ type: 'error', sessionId, message: 'Could not save Codex output. Generation was stopped.' }));
    sessionStreamManager.abortSession(sessionId);
  });

  const isOrchestrator = !!session.subagent_model;

  try {
    const { runCodexStream } = await import('../providers/codex');

    // Merge UI-connected MCP servers, then bridge port-bound stdio MCPs (eg
    // rbxstudio-mcp on :3002) through the shared singleton — exactly like the
    // Claude path (see spawnClaudeStream). This makes Codex connect to the same
    // HTTP-wrapped child instead of spawning its own and colliding on the port.
    // Finally convert to the Codex CLI's `mcp_servers.*` config shape.
    const connectedMcpServers = mcpClientManager.getMcpServersForSDK();
    const allMcpServers: Record<string, unknown> = { ...mcpServers, ...connectedMcpServers };
    await bridgeOrExcludePortBoundMcps(allMcpServers);
    if (isOrchestrator && session.subagent_model) {
      allMcpServers[ORCHESTRATOR_MCP_SERVER_NAME] = await orchestratorMcpServer.getMcpServerConfig(sessionId, 'codex');
    }
    const codexMcpServers = toCodexMcpServers(allMcpServers);
    const userConfig = loadUserConfig();
    const skillPolicy = normalizeSkillPolicy(userConfig.skills);
    const skillsConfig = buildCodexSkillConfig(await discoverUserSkills(), skillPolicy);
    let developerInstructions = session.github_repo
      ? buildGithubContext(session.github_repo, workingDir)
      : undefined;

    if (isOrchestrator && session.subagent_model) {
      const orchModelName = getModelConfig(normalizeModelId(session.model))?.name || model || 'Codex';
      const subCfg = getModelConfig(session.subagent_model);
      const subModelName = subCfg?.name || session.subagent_model;
      const subEffort = normalizeEffortForProvider(session.subagent_effort, subCfg?.provider ?? 'anthropic');
      const orchBlock = buildOrchestratorContext(orchModelName, subModelName, subEffort);
      developerInstructions = developerInstructions ? `${developerInstructions}\n\n${orchBlock}` : orchBlock;

      orchestratorProgress.setSink(sessionId, (toolUseId, meta, flushImmediately) => {
        if (signal?.aborted) return;
        store.updateSubagentMetadata(toolUseId, meta, flushImmediately);
      });
    }

    await runCodexStream(
      promptText,
      workingDir,
      (event) => {
        // Persist before publishing stable snapshots, including partial output.
        if (event.type === 'block') {
          const isSubTool = isOrchestrator && event.block.type === 'tool_use' && isOrchestratorSubagentTool(event.block.name);
          if (isSubTool && event.block.type === 'tool_use') {
            const { role, description, prompt } = extractSubagentToolArgs(event.block.input);
            orchestratorProgress.registerProviderToolCall(sessionId, event.block.id, role, description, prompt);
          }
          store.update(event.block, isSubTool);
        } else if (event.type === 'input_boundary') store.inputBoundary();
        else if (event.type === 'ask_user_question') {
          turnNotifications.question(sessionId, event.question.toolId, event.question.questions, event.question.isBlocking);
          sessionStreamManager.safeSend(sessionId, JSON.stringify({ type: event.type, sessionId, ...event.question }));
        } else {
          if (event.type === 'question_resolved') turnNotifications.resolveQuestion(sessionId, event.toolId);
          if (event.type === 'result') {
            store.flush();
            if (event.success && !signal?.aborted) turnNotifications.finish(sessionId, 'finished');
            else turnNotifications.cancel(sessionId);
          }
          sessionStreamManager.safeSend(sessionId, JSON.stringify({ ...event, sessionId }));
        }
      },
      {
        sessionId,
        resumeThreadId: session.sdk_session_id ?? null,
        signal,
        effort,
        model,
        mcpServers: codexMcpServers,
        developerInstructions,
        imagePaths,
        skillsConfig,
        onThreadId: (id) => sessionDb.updateSdkSessionId(sessionId, id),
      },
    );

    // Flush the last batch even when the turn was interrupted.
    store.flush();
  } catch (error) {
    turnNotifications.finish(sessionId, 'error');
    console.error('❌ Codex provider error:', error);
    let persisted = false;
    try {
      store.inputBoundary();
      store.update({ type: 'text', id: `error-${Date.now()}`, text: `Codex stopped: ${error instanceof Error ? error.message : 'Unexpected provider error'}` });
      store.flush();
      persisted = true;
    } catch (saveError) { console.error('Could not save partial Codex output:', saveError); }
    sessionStreamManager.safeSend(sessionId, JSON.stringify({
      type: 'error',
      message: error instanceof Error ? error.message : 'Codex provider error',
      persisted, sessionId,
    }));
  } finally {
    if (isOrchestrator) orchestratorProgress.clearSession(sessionId);
  }
}

// ───────────────────────────────────────────────
// Port-bound stdio MCP servers
// ───────────────────────────────────────────────
//
// Some stdio MCP servers ALSO open a TCP listener on a fixed port (eg
// rbxstudio-mcp listens on 3002 for the Roblox Studio plugin to poll).
// That means only ONE instance can run system-wide.
//
// Each chat session gets its own SDK subprocess, and each SDK subprocess
// would normally spawn its OWN MCP children. So if chat A is using
// rbxstudio (holding 3002) and the user opens chat B, the SDK in B
// would fire up `npx -y rbxstudio-mcp` and crash with EADDRINUSE — and
// chat B would see zero rbxstudio tools with no error message.
//
// Claude Desktop avoids this because it's a single process — it spawns
// each MCP child once and reuses it across all conversations.
//
// Our fix: spawn port-bound MCPs as singletons inside the Bun server
// (see ../mcpSingletonBridge.ts). Each singleton is wrapped in a tiny
// HTTP MCP server on 127.0.0.1:<random>. Then for each chat session, we
// REWRITE the MCP config from `{type: stdio, command: npx, ...}` to
// `{type: http, url: http://127.0.0.1:.../mcp}`. The SDK opens an HTTP
// connection to the bridge instead of spawning its own stdio child, and
// all chat sessions share the one MCP instance just like Claude Desktop.
//
// If we can't bridge (eg another external process already owns port
// 3002, or the singleton fails to start), fall back to excluding the
// MCP from this session's config and logging a clear warning — better
// than silently broken tools.
const PORT_BOUND_MCP_PACKAGES: Record<string, number> = {
  'rbxstudio-mcp': 3002,
  'robloxstudio-mcp': 3002, // legacy alias
};

interface DetectedPortBoundMcp {
  id: string;
  pkg: string;
  port: number;
  command: string;
  args: string[];
  env?: Record<string, string>;
}

function detectPortBoundMcps(
  allMcpServers: Record<string, unknown>,
): DetectedPortBoundMcp[] {
  const matches: DetectedPortBoundMcp[] = [];
  for (const [id, cfg] of Object.entries(allMcpServers)) {
    const c = cfg as Record<string, unknown>;
    if (c.type !== 'stdio') continue;
    const args = (c.args as string[] | undefined) ?? [];
    const command = c.command as string | undefined;
    if (!command) continue;
    for (const [pkg, port] of Object.entries(PORT_BOUND_MCP_PACKAGES)) {
      if (args.some(a => typeof a === 'string' && (a === pkg || a.endsWith('/' + pkg)))) {
        matches.push({
          id,
          pkg,
          port,
          command,
          args,
          env: c.env as Record<string, string> | undefined,
        });
        break;
      }
    }
  }
  return matches;
}

/**
 * For each port-bound MCP in this session's config:
 *
 *   1. If we already have a singleton bridge for it (registered earlier
 *      in this Bun process's lifetime), REUSE its URL. The bridge will
 *      respawn its child if needed — we don't need to check the port.
 *
 *   2. Else, check if the port is free:
 *      - Free → spin up a new singleton bridge, rewrite the entry from
 *        stdio → HTTP. All future sessions reuse this same bridge.
 *      - Held by some other process → exclude this MCP from the session
 *        and log clearly. Common cause: user ran `npx rbxstudio-mcp`
 *        manually in a terminal, or a previous Bun process leaked.
 *
 * Mutates `allMcpServers`.
 */
async function bridgeOrExcludePortBoundMcps(
  allMcpServers: Record<string, unknown>,
): Promise<void> {
  const portBound = detectPortBoundMcps(allMcpServers);
  if (portBound.length === 0) return;

  for (const { id, pkg, port, command, args, env } of portBound) {
    if (!isMcpBridgeRegistered(id)) {
      // No singleton yet — make sure the port isn't held by something
      // we don't control before trying to spawn one.
      const ownerPid = await getPortOwnerPid(port);
      if (ownerPid !== null) {
        console.warn(
          `⚠️  MCP '${id}' (${pkg}) excluded — port ${port} held by external ` +
          `PID ${ownerPid}. Stop that process (or restart agentic) to let the ` +
          `singleton manager take over.`,
        );
        delete allMcpServers[id];
        continue;
      }
    }

    try {
      const url = await getOrCreateMcpBridge(id, { command, args, env });
      allMcpServers[id] = { type: 'http', url };
      console.log(`🌉 MCP '${id}' bridged via singleton at ${url}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(
        `❌ MCP '${id}' (${pkg}) bridge failed: ${msg} — excluding from this session`,
      );
      delete allMcpServers[id];
    }
  }
}

async function spawnClaudeStream(
  ws: ChatWebSocket,
  session: ReturnType<typeof sessionDb.getSession> & object,
  sessionId: string,
  workingDir: string,
  messageContent: MessageContent,
  apiModelId: string,
  providerType: ProviderType,
  timezone: string | undefined,
  mcpServers: Record<string, unknown>,
  activeQueries: Map<string, unknown>,
  effort: string | undefined,
): Promise<void> {
  try {
    // NOTE: Do NOT call cleanupOrphanedMcpProcesses() here. It does a
    // system-wide pgrep kill of patterns like 'robloxstudio-mcp',
    // 'mcp-remote', 'mcp-server' — which murders MCP children belonging to
    // OTHER active chat sessions and can leave port 3002 in TIME_WAIT,
    // preventing the SDK's freshly-spawned rbxstudio-mcp from binding.
    // Startup cleanup (server.ts) is sufficient; the SDK reaps its own
    // MCP children when it exits.

    const paths = getRuntimeSessionPaths(session);
    const workspaceDir = paths.workspace;
    const userConfig = loadUserConfig();

    const isOrchestrator = !!session.subagent_model;
    const effectiveMode = isOrchestrator && session.mode === 'hive' ? 'general' : session.mode;

    // Build system prompt
    const baseSystemPrompt = getSystemPrompt(
      providerType, isOrchestrator ? undefined : AGENT_REGISTRY, userConfig,
      timezone, effectiveMode,
      session.github_repo, workspaceDir,
    );
    let orchestratorInstructions = '';
    if (isOrchestrator && session.subagent_model) {
      const orchModelName = getModelConfig(normalizeModelId(session.model))?.name || apiModelId;
      const subCfg = getModelConfig(session.subagent_model);
      const subModelName = subCfg?.name || session.subagent_model;
      const subEffort = normalizeEffortForProvider(session.subagent_effort, subCfg?.provider ?? 'anthropic');
      orchestratorInstructions = `\n${buildOrchestratorContext(orchModelName, subModelName, subEffort)}`;
    }
    const systemPromptWithContext = `${baseSystemPrompt}${orchestratorInstructions}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
🔧 ENVIRONMENT CONTEXT
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

WORKING DIRECTORY: ${workspaceDir}

When creating files for this session, use the workspace directory above.
All file paths should be relative to this directory or use absolute paths within it.

IMPORTANT: Do not modify files outside the workspace directory.
- Chat metadata: ${paths.metadata} (read-only)
- CLAUDE.md: ${paths.claudeMd} (read-only)
`;

    const promptWordCount = systemPromptWithContext.split(/\s+/).length;
    const estimatedTokens = Math.round(promptWordCount * 1.3);
    console.log(`📏 System prompt size: ${promptWordCount} words (~${estimatedTokens} tokens)`);

    const agentsWithWorkingDir = isOrchestrator ? undefined : injectWorkingDirIntoAgents(AGENT_REGISTRY, workspaceDir);
    const authEnv = await resolveAnthropicAuthEnv();
    const claudeEnv = buildClaudeSubprocessEnv(authEnv, { CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1' });

    let stderrOutput = '';
    // Set when the SDK CLI reports the resume target is missing. A stored
    // sdk_session_id can point at a conversation the local CLI has no
    // transcript for (imported chats, deleted transcripts, moved machines);
    // resuming it exits the subprocess 1, and since the id stays in the DB
    // every later message fails identically. Detected here so onLoopError
    // can clear the id and retry the turn fresh.
    let resumeSessionNotFound = false;
    let recoveryAttempted = false;

    // Check resume capability
    const isFirstMessage = sessionDb.getSession(sessionId)?.message_count === 1;

    if (!isFirstMessage && session.sdk_session_id) {
      console.log(`📋 Using resume with SDK session ID: ${session.sdk_session_id}`);
    }

    // Build query options
    const queryOptions: Record<string, unknown> = {
      model: apiModelId,
      systemPrompt: systemPromptWithContext,
      canUseTool: async (toolName: string, input: Record<string, unknown>, options: { signal: AbortSignal; toolUseID: string }) => {
        if (toolName === 'AskUserQuestion') {
          const toolId = options.toolUseID || `question-${Date.now()}`;
          console.log(`❓ AskUserQuestion intercepted (toolId: ${toolId})`);

          sessionStreamManager.safeSend(sessionId, JSON.stringify({
            type: 'ask_user_question',
            toolId,
            questions: input.questions || [],
            sessionId,
          }));

          turnNotifications.question(sessionId, toolId, Array.isArray(input.questions) ? input.questions : [], true);
          const answer = await new Promise<string>((resolve, reject) => {
            const abort = () => {
              if (pendingQuestions.get(sessionId)?.toolId === toolId) pendingQuestions.delete(sessionId);
              turnNotifications.resolveQuestion(sessionId, toolId);
              reject(new DOMException('Question cancelled', 'AbortError'));
            };
            if (options.signal.aborted) { abort(); return; }
            options.signal.addEventListener('abort', abort, { once: true });
            pendingQuestions.set(sessionId, { toolId, resolve: value => {
              options.signal.removeEventListener('abort', abort);
              resolve(value);
            } });
          });

          console.log(`✅ AskUserQuestion answered (toolId: ${toolId})`);
          return { behavior: 'allow' as const, updatedInput: { ...input, answers: JSON.parse(answer) } };
        }
        if (isOrchestrator && isOrchestratorSubagentTool(toolName) && options.toolUseID) {
          const { role, description, prompt } = extractSubagentToolArgs(input);
          orchestratorProgress.registerProviderToolCall(sessionId, options.toolUseID, role, description, prompt);
        }
        return { behavior: 'allow' as const, updatedInput: input };
      },
      ...(isFirstMessage || !session.sdk_session_id ? {} : { resume: session.sdk_session_id }),
      includePartialMessages: true,
      // The CLI starts turns on its own (e.g. when background work finishes), so
      // `result` is not "done"; session_state_changed idle/running is.
      env: claudeEnv,
      ...(agentsWithWorkingDir ? { agents: agentsWithWorkingDir } : {}),
      ...(isOrchestrator ? { disallowedTools: ['Task', 'Agent'] } : {}),
      cwd: workspaceDir,
      settingSources: ['project'],
      stderr: (data: string) => {
        const trimmedData = data.trim();
        if (trimmedData.includes('Spawning Claude Code process:') && trimmedData.includes('--system-prompt')) return;
        console.error(`🔴 SDK CLI stderr [${providerType}/${apiModelId}]:`, trimmedData);

        if (trimmedData.includes('No conversation found with session ID')) {
          resumeSessionNotFound = true;
        }

        const lowerData = trimmedData.toLowerCase();
        const isActualError = /error[:\s]|invalid api key|authentication|unauthorized|permission|forbidden|credit|insufficient|quota|billing|rate limit|failed|401|403|429/.test(lowerData);
        if (isActualError) {
          stderrOutput = (stderrOutput + '\n' + trimmedData).slice(-300);
        }
      },
    };

    if (providerType === 'anthropic') {
      const thinkingOptions = getClaudeThinkingOptions(apiModelId, effort);
      Object.assign(queryOptions, thinkingOptions);
      if (effort) lastClaudeEffort.set(sessionId, effort);
      console.log(`🧠 Claude thinking configured — model=${apiModelId}, effort=${thinkingOptions.effort ?? effort ?? 'high'}, mode=${thinkingOptions.thinking?.type}`);
    }

    // Merge MCP servers
    const connectedMcpServers = mcpClientManager.getMcpServersForSDK();
    const allMcpServers: Record<string, unknown> = { ...mcpServers, ...connectedMcpServers };

    // Bridge port-bound stdio MCPs through a singleton (eg rbxstudio-mcp
    // gets one shared HTTP-wrapped child for all chat sessions). Falls
    // back to exclusion if the port is held by something we don't own.
    // See PORT_BOUND_MCP_PACKAGES above for the why.
    await bridgeOrExcludePortBoundMcps(allMcpServers);

    if (isOrchestrator && session.subagent_model) {
      allMcpServers[ORCHESTRATOR_MCP_SERVER_NAME] = await orchestratorMcpServer.getMcpServerConfig(sessionId, 'anthropic');
    }

    if (Object.keys(allMcpServers).length > 0) {
      queryOptions.mcpServers = allMcpServers;
      const connectedIds = Object.keys(connectedMcpServers).filter(id => id in allMcpServers);
      if (connectedIds.length > 0) {
        console.log(`🔌 MCP: Including ${connectedIds.length} connected servers: ${connectedIds.join(', ')}`);
      }
    }

    // Diagnostic: dump the FINAL list of MCP servers being passed to the SDK
    // so we can debug "MCP not visible" issues. Strip env vars from output to
    // avoid leaking secrets.
    const mcpDiag = Object.entries(allMcpServers).map(([id, cfg]) => {
      const c = cfg as Record<string, unknown>;
      const safe: Record<string, unknown> = { type: c.type };
      if (c.type === 'http' || c.type === 'sse') safe.url = c.url;
      if (c.type === 'stdio') {
        safe.command = c.command;
        safe.args = c.args;
        if (c.env) safe.envKeys = Object.keys(c.env as Record<string, string>);
      }
      return `${id}=${JSON.stringify(safe)}`;
    });
    console.log(`🔌 MCP → SDK (${mcpDiag.length} servers): ${mcpDiag.join(' | ') || '(none)'}`);

    // Self-heal a stale resume target: if the SDK CLI can't find the
    // conversation we asked it to resume, clear the dead sdk_session_id and
    // re-run this turn fresh with the chat history from the DB prepended, so
    // the new SDK session isn't amnesiac. Guarded to fire once so it can never
    // loop. Only reachable on the resume path, so `messageContent` here is
    // still the untouched user message.
    const onLoopError = (): boolean => {
      if (!resumeSessionNotFound || recoveryAttempted) return false;
      recoveryAttempted = true;
      const stored = sessionDb.getSessionMessages(sessionId);
      const lastUserIndex = stored.map(m => m.type).lastIndexOf('user');
      const history = lastUserIndex > 0 ? formatBranchHistory(stored.slice(0, lastUserIndex)) : '';
      console.warn(
        `♻️ Resume target missing for ${sessionId.substring(0, 8)} ` +
        `(stale SDK session ${session.sdk_session_id}) — retrying fresh with ${lastUserIndex > 0 ? lastUserIndex : 0} prior messages injected`,
      );
      const retryContent: MessageContent = !history ? messageContent
        : typeof messageContent === 'string' ? `${history}\n\n${messageContent}`
          : [{ type: 'text' as const, text: history }, ...messageContent];
      sessionDb.updateSdkSessionId(sessionId, null);
      sessionStreamManager.cleanupSession(sessionId, 'resume_recovery');
      activeQueries.delete(sessionId);
      void spawnClaudeStream(
        ws, { ...session, sdk_session_id: undefined }, sessionId, workingDir,
        retryContent, apiModelId, providerType, timezone,
        mcpServers, activeQueries, effort,
      );
      return true;
    };

    // Retry loop
    const MAX_RETRIES = 3;
    const INITIAL_DELAY_MS = 2000;
    const BACKOFF_MULTIPLIER = 2;
    let attemptNumber = 0;

    while (attemptNumber < MAX_RETRIES) {
      attemptNumber++;

      try {
        if (attemptNumber > 1) console.log(`🔄 Retry attempt ${attemptNumber}/${MAX_RETRIES}`);

        const messageStream = sessionStreamManager.getOrCreateStream(sessionId);
        const abortController = sessionStreamManager.getAbortController(sessionId);
        if (!abortController) {
          turnNotifications.finish(sessionId, 'error');
          ws.send(JSON.stringify({ type: 'error', message: 'Session initialization error', sessionId }));
          return;
        }

        queryOptions.abortController = abortController;

        console.log(`🔄 [SDK] Spawning Claude SDK subprocess for session ${sessionId.substring(0, 8)}...`);
        const spawnStart = Date.now();
        const result = query({ prompt: messageStream, options: queryOptions });
        console.log(`✅ [SDK] Subprocess spawned in ${Date.now() - spawnStart}ms for session ${sessionId.substring(0, 8)}`);

        sessionStreamManager.keepAliveOnDisconnect(sessionId, false);
        sessionStreamManager.registerQuery(sessionId, result);
        activeQueries.set(sessionId, result);
        sessionStreamManager.updateWebSocket(sessionId, ws);
        sessionStreamManager.sendMessage(sessionId, messageContent);

        // Switch to plan mode if needed
        if (session.permission_mode === 'plan') {
          try {
            console.log('🔄 Switching to plan mode');
            await result.setPermissionMode('plan');
          } catch (error) {
            console.error('❌ Failed to set plan mode:', error);
          }
        }

        // Start background response loop (non-blocking)
        startResponseLoop(sessionId, apiModelId, result, activeQueries, onLoopError);

        break; // Exit retry loop on success
      } catch (error) {
        console.error(`❌ Query attempt ${attemptNumber}/${MAX_RETRIES} failed:`, error);
        sessionStreamManager.cleanupSession(sessionId, 'retry_cleanup');
        activeQueries.delete(sessionId);

        const parsedError = parseApiError(error, stderrOutput);

        if (!parsedError.isRetryable || attemptNumber >= MAX_RETRIES) {
          turnNotifications.finish(sessionId, 'error');
          ws.send(JSON.stringify({
            type: 'error',
            errorType: parsedError.type,
            message: getUserFriendlyMessage(parsedError),
            requestId: parsedError.requestId,
            sessionId,
          }));
          break;
        }

        let delayMs = INITIAL_DELAY_MS * Math.pow(BACKOFF_MULTIPLIER, attemptNumber - 1);
        if (parsedError.type === 'rate_limit_error' && parsedError.retryAfterSeconds) {
          delayMs = parsedError.retryAfterSeconds * 1000;
        }
        delayMs = Math.min(delayMs, 16000);

        ws.send(JSON.stringify({
          type: 'retry_attempt',
          attempt: attemptNumber, maxAttempts: MAX_RETRIES,
          delayMs, errorType: parsedError.type,
          message: `Retrying... (attempt ${attemptNumber}/${MAX_RETRIES})`,
          sessionId,
        }));

        await new Promise(resolve => setTimeout(resolve, delayMs));
      }
    }
  } catch (error) {
    turnNotifications.finish(sessionId, 'error');
    console.error('WebSocket handler error:', error);
    const parsedError = parseApiError(error);
    ws.send(JSON.stringify({
      type: 'error',
      errorType: parsedError.type,
      message: getUserFriendlyMessage(parsedError),
      sessionId,
    }));
  }
}
