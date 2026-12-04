import { randomUUID } from 'node:crypto';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { getModelConfig, type ProviderType } from '../../client/config/models';
import {
  normalizeEffortForProvider,
  ORCHESTRATOR_MCP_SERVER_NAME,
} from '../../shared/orchestrator';
import { buildClaudeSubprocessEnv, resolveAnthropicAuthEnv } from '../providers';
import { getClaudeThinkingOptions } from '../websocket/claudeThinking';
import { getMcpServers, toCodexMcpServers } from '../mcpServers';
import { mcpClientManager } from '../mcpClientManager';
import { codexSessions } from '../providers/codex';
import { GeminiSessions, geminiSessions, toAcpMcpServers } from '../providers/gemini';
import { AcpConnection } from '../gemini/acp';
import type { NestedSubagentTool } from './progressTracker';

const MAX_RESULT_CHARS = 32_000;

export interface RunSubagentRequest {
  parentSessionId: string;
  parentProvider: ProviderType;
  subagentModelId: string;
  subagentEffort?: string | null;
  workingDir: string;
  role: string;
  description: string;
  prompt: string;
  signal: AbortSignal;
  onNestedTool?: (tool: NestedSubagentTool) => void;
}

export interface RunSubagentResult {
  text: string;
  modelName: string;
  effort: string;
  provider: ProviderType;
}

function truncateResult(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= MAX_RESULT_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_RESULT_CHARS)}\n\n[Subagent output truncated to ${MAX_RESULT_CHARS.toLocaleString()} characters]`;
}

function buildSubagentInstructions(role: string, workingDir: string): string {
  return [
    `You are a focused subagent (${role}) delegated a scoped task by an orchestrator.`,
    `WORKING DIRECTORY: ${workingDir}`,
    'Rules:',
    '- Complete the delegated task directly and thoroughly, then return a concise, concrete report (file paths, line numbers, diffs/findings, and any test results).',
    '- Do NOT spawn nested subagents or ask the user interactive questions. If something is ambiguous or blocked, note it clearly in your final response for the orchestrator.',
    '- Stay within the working directory above.',
  ].join('\n');
}

async function loadSubagentMcpServers(provider: ProviderType, apiModelId: string): Promise<Record<string, unknown>> {
  const base = await getMcpServers(provider, apiModelId);
  const connected = mcpClientManager.getMcpServersForSDK();
  const merged: Record<string, unknown> = { ...base, ...connected };
  // Never expose the orchestrator MCP server to subagents (prevents infinite recursion).
  delete merged[ORCHESTRATOR_MCP_SERVER_NAME];
  return merged;
}

async function runAnthropicSubagent(
  req: RunSubagentRequest,
  apiModelId: string,
  effort: string,
  instructions: string
): Promise<string> {
  const authEnv = await resolveAnthropicAuthEnv();
  const mcpServers = await loadSubagentMcpServers('anthropic', apiModelId);
  const thinkingOptions = getClaudeThinkingOptions(apiModelId, effort);
  const abortController = new AbortController();

  const onAbort = () => abortController.abort();
  if (req.signal.aborted) abortController.abort();
  else req.signal.addEventListener('abort', onAbort, { once: true });

  const env = buildClaudeSubprocessEnv(authEnv);
  const textParts: string[] = [];

  try {
    const q = query({
      prompt: req.prompt,
      options: {
        model: apiModelId,
        cwd: req.workingDir,
        systemPrompt: instructions,
        abortController,
        persistSession: false,
        settingSources: ['project'],
        disallowedTools: [
          'AskUserQuestion',
          'Task',
          'Agent',
          `mcp__${ORCHESTRATOR_MCP_SERVER_NAME}__*`,
        ],
        canUseTool: async (toolName, input) => {
          if (toolName === 'AskUserQuestion') {
            return {
              behavior: 'deny' as const,
              message: 'User input is unavailable in subagent mode; proceed autonomously or report blockers to the orchestrator.',
            };
          }
          return { behavior: 'allow' as const, updatedInput: input };
        },
        env,
        ...(Object.keys(mcpServers).length > 0 ? { mcpServers: mcpServers as Record<string, never> } : {}),
        ...thinkingOptions,
      },
    });

    for await (const message of q) {
      if (req.signal.aborted) break;
      const msg = message as Record<string, unknown>;
      if (msg.type === 'assistant') {
        const inner = msg.message as { content?: Array<Record<string, unknown>> } | undefined;
        if (Array.isArray(inner?.content)) {
          for (const block of inner.content) {
            if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
              textParts.push(block.text);
            } else if (block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string') {
              req.onNestedTool?.({
                type: 'tool_use',
                id: block.id,
                name: block.name,
                input: (block.input && typeof block.input === 'object' ? block.input : {}) as Record<string, unknown>,
              });
            }
          }
        }
      } else if (msg.type === 'result') {
        if (typeof msg.result === 'string' && msg.result.trim() && textParts.length === 0) {
          textParts.push(msg.result);
        }
      }
    }
  } finally {
    req.signal.removeEventListener('abort', onAbort);
  }

  return textParts.join('\n\n') || '(Subagent completed without text output.)';
}

async function runCodexSubagent(
  req: RunSubagentRequest,
  apiModelId: string,
  effort: string,
  instructions: string
): Promise<string> {
  const mcpServers = toCodexMcpServers(await loadSubagentMcpServers('codex', apiModelId));
  const subSessionId = `subagent-${req.parentSessionId.slice(0, 8)}-${randomUUID().slice(0, 8)}`;
  const textBlocks = new Map<string, string>();
  const textOrder: string[] = [];

  await codexSessions.run(
    req.prompt,
    req.workingDir,
    (event) => {
      if (req.signal.aborted) return;
      if (event.type === 'block') {
        if (event.block.type === 'text') {
          if (!textBlocks.has(event.block.id)) textOrder.push(event.block.id);
          textBlocks.set(event.block.id, event.block.text);
        } else if (event.block.type === 'tool_use') {
          req.onNestedTool?.({
            type: 'tool_use',
            id: event.block.id,
            name: event.block.name,
            input: event.block.input,
          });
        }
      }
    },
    {
      sessionId: subSessionId,
      model: apiModelId,
      effort,
      mcpServers,
      developerInstructions: instructions,
      signal: req.signal,
      ephemeral: true,
      allowUserInput: false,
    }
  );

  const combined = textOrder.map(id => textBlocks.get(id) || '').filter(Boolean).join('\n\n');
  return combined || '(Subagent completed without text output.)';
}

async function runGeminiSubagent(
  req: RunSubagentRequest,
  apiModelId: string,
  effort: string,
  instructions: string
): Promise<string> {
  const mcpServers = toAcpMcpServers(await loadSubagentMcpServers('gemini', apiModelId));
  const subSessionId = `subagent-${req.parentSessionId.slice(0, 8)}-${randomUUID().slice(0, 8)}`;
  const textBlocks = new Map<string, string>();
  const textOrder: string[] = [];

  // If the parent orchestrator is also Gemini, run the subagent on a dedicated ACP
  // connection so `agy acp` can never deadlock by serializing prompts on one process.
  const isolatedAcp = req.parentProvider === 'gemini' ? new AcpConnection() : null;
  const runner = isolatedAcp ? new GeminiSessions(isolatedAcp) : geminiSessions;

  try {
    await runner.run(
      req.prompt,
      req.workingDir,
      (event) => {
        if (req.signal.aborted) return;
        if (event.type === 'block') {
          if (event.block.type === 'text') {
            if (!textBlocks.has(event.block.id)) textOrder.push(event.block.id);
            textBlocks.set(event.block.id, event.block.text);
          } else if (event.block.type === 'tool_use') {
            req.onNestedTool?.({
              type: 'tool_use',
              id: event.block.id,
              name: event.block.name,
              input: event.block.input,
            });
          }
        }
      },
      {
        sessionId: subSessionId,
        model: apiModelId,
        effort,
        mcpServers,
        developerInstructions: instructions,
        signal: req.signal,
        ephemeral: true,
      }
    );
  } finally {
    if (isolatedAcp) {
      isolatedAcp.stop();
    }
  }

  const combined = textOrder.map(id => textBlocks.get(id) || '').filter(Boolean).join('\n\n');
  return combined || '(Subagent completed without text output.)';
}

/** Execute one delegated subagent task on any configured provider (Anthropic, Codex, or Gemini). */
export async function runCrossProviderSubagent(req: RunSubagentRequest): Promise<RunSubagentResult> {
  const modelCfg = getModelConfig(req.subagentModelId);
  if (!modelCfg || modelCfg.id === 'hive') {
    throw new Error(`Invalid subagent model: ${req.subagentModelId}`);
  }

  const effort = normalizeEffortForProvider(req.subagentEffort, modelCfg.provider);
  const instructions = buildSubagentInstructions(req.role, req.workingDir);

  let rawText: string;
  if (modelCfg.provider === 'codex') {
    rawText = await runCodexSubagent(req, modelCfg.apiModelId, effort, instructions);
  } else if (modelCfg.provider === 'gemini') {
    rawText = await runGeminiSubagent(req, modelCfg.apiModelId, effort, instructions);
  } else {
    rawText = await runAnthropicSubagent(req, modelCfg.apiModelId, effort, instructions);
  }

  return {
    text: truncateResult(rawText),
    modelName: modelCfg.name,
    effort,
    provider: modelCfg.provider,
  };
}
