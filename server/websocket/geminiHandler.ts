import { getModelConfig, normalizeModelId } from '../../client/config/models';
import {
  extractSubagentToolArgs,
  isOrchestratorSubagentTool,
  normalizeEffortForProvider,
  ORCHESTRATOR_MCP_SERVER_NAME,
} from '../../shared/orchestrator';
import { turnNotifications } from '../notifications';
import { sessionDb } from '../database';
import { sessionStreamManager } from '../sessionStreamManager';
import { buildGithubContext, buildOrchestratorContext } from '../systemPrompt';
import { CodexMessageStore } from '../codex/messageStore';
import { geminiSessions, toAcpMcpServers } from '../providers/gemini';
import { orchestratorMcpServer } from '../orchestrator/mcpServer';
import { orchestratorProgress } from '../orchestrator/progressTracker';
import { formatBranchHistory } from './branchContext';

/** Same persistence and event flow as the Codex path; Gemini events use the Codex shapes. */
export async function handleGeminiProvider(
  session: NonNullable<ReturnType<typeof sessionDb.getSession>>,
  sessionId: string,
  promptText: string,
  workingDir: string,
  effort: string | undefined,
  model: string,
  mcpServers: Record<string, unknown>,
  imagePaths: string[],
): Promise<void> {
  const signal = sessionStreamManager.getAbortController(sessionId)?.signal;
  const send = (payload: Record<string, unknown>) => sessionStreamManager.safeSend(sessionId, JSON.stringify({ ...payload, sessionId }));
  const store = new CodexMessageStore(sessionId, sessionDb, message => send({ type: 'session_message', message }), error => {
    console.error('Could not save Gemini output:', error);
    turnNotifications.finish(sessionId, 'error');
    send({ type: 'error', message: 'Could not save Gemini output. Generation was stopped.' });
    sessionStreamManager.abortSession(sessionId);
  });

  const isOrchestrator = !!session.subagent_model;
  const effectiveMcpServers: Record<string, unknown> = { ...mcpServers };
  let developerInstructions = session.github_repo ? buildGithubContext(session.github_repo, workingDir) : undefined;

  if (isOrchestrator && session.subagent_model) {
    effectiveMcpServers[ORCHESTRATOR_MCP_SERVER_NAME] = await orchestratorMcpServer.getMcpServerConfig(sessionId, 'gemini');
    const orchModelName = getModelConfig(normalizeModelId(session.model))?.name || model;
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

  try {
    await geminiSessions.run(promptText, workingDir, event => {
      if (event.type === 'block') {
        const isSubTool = isOrchestrator && event.block.type === 'tool_use' && isOrchestratorSubagentTool(event.block.name);
        if (isSubTool && event.block.type === 'tool_use') {
          const { role, description, prompt } = extractSubagentToolArgs(event.block.input);
          orchestratorProgress.registerProviderToolCall(sessionId, event.block.id, role, description, prompt);
        }
        store.update(event.block, isSubTool);
      } else if (event.type === 'input_boundary') {
        store.inputBoundary();
      } else {
        if (event.type === 'result') {
          store.flush();
          if (event.success && !signal?.aborted) turnNotifications.finish(sessionId, 'finished');
          else turnNotifications.cancel(sessionId);
        }
        send({ ...event });
      }
    }, {
      sessionId,
      resumeSessionId: session.sdk_session_id ?? null,
      signal,
      model,
      effort,
      mcpServers: toAcpMcpServers(effectiveMcpServers),
      developerInstructions,
      fallbackHistory: () => {
        const prior = sessionDb.getSessionMessages(sessionId).slice(0, -1);
        return prior.length > 0 ? formatBranchHistory(prior) : '';
      },
      imagePaths,
      onSessionId: id => sessionDb.updateSdkSessionId(sessionId, id),
    });
    store.flush();
  } catch (error) {
    turnNotifications.finish(sessionId, 'error');
    console.error('❌ Gemini provider error:', error);
    const message = error instanceof Error ? error.message : 'Gemini provider error';
    let persisted = false;
    try {
      store.inputBoundary();
      store.update({ type: 'text', id: `error-${Date.now()}`, text: `Gemini stopped: ${message}` });
      store.flush();
      persisted = true;
    } catch (saveError) { console.error('Could not save partial Gemini output:', saveError); }
    send({ type: 'error', message, persisted });
  } finally {
    if (isOrchestrator) orchestratorProgress.clearSession(sessionId);
  }
}
