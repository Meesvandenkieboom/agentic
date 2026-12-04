import type { ProviderType } from '../client/config/models';

export const ORCHESTRATOR_MCP_SERVER_NAME = 'agentic_orchestrator';
export const ORCHESTRATOR_TOOL_NAME = 'run_subagent';
export const DEFAULT_ORCHESTRATOR_EFFORT = 'high';

export type SubagentStatus = 'running' | 'completed' | 'failed' | 'cancelled';

const PROVIDER_EFFORTS: Record<ProviderType, readonly string[]> = {
  anthropic: ['low', 'medium', 'high', 'xhigh', 'max'],
  codex: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  gemini: ['low', 'medium', 'high', 'xhigh'],
};

/** Clamp a reasoning/thinking effort string to the valid ladder for the given provider. */
export function normalizeEffortForProvider(effort: string | null | undefined, provider: ProviderType): string {
  const valid = PROVIDER_EFFORTS[provider] ?? PROVIDER_EFFORTS.anthropic;
  const trimmed = effort?.trim().toLowerCase();
  if (trimmed && valid.includes(trimmed)) return trimmed;
  if (trimmed === 'ultra' || trimmed === 'max') return valid[valid.length - 1];
  return DEFAULT_ORCHESTRATOR_EFFORT;
}

/**
 * Detect whether a tool_use block represents an Agentic cross-provider orchestrator
 * subagent call across Claude (`mcp__agentic_orchestrator__run_subagent`),
 * Codex (`agentic_orchestrator.run_subagent`), and Gemini (`run_subagent` / prefixed).
 */
export function isOrchestratorSubagentTool(toolName?: string | null): boolean {
  if (!toolName) return false;
  if (toolName === ORCHESTRATOR_TOOL_NAME) return true;
  if (toolName === `mcp__${ORCHESTRATOR_MCP_SERVER_NAME}__${ORCHESTRATOR_TOOL_NAME}`) return true;
  if (toolName === `${ORCHESTRATOR_MCP_SERVER_NAME}.${ORCHESTRATOR_TOOL_NAME}`) return true;
  if (toolName === `${ORCHESTRATOR_MCP_SERVER_NAME}__${ORCHESTRATOR_TOOL_NAME}`) return true;
  if (toolName.endsWith(`__${ORCHESTRATOR_TOOL_NAME}`) || toolName.endsWith(`.${ORCHESTRATOR_TOOL_NAME}`)) {
    return toolName.includes(ORCHESTRATOR_MCP_SERVER_NAME);
  }
  return false;
}

export interface SubagentToolArgs {
  role: string;
  description: string;
  prompt: string;
}

/**
 * Extract `{ role, description, prompt }` from a `run_subagent` tool_use input
 * across Claude (flat), Codex (nested under `input.arguments`, object or JSON string),
 * and Gemini (flat `rawInput`).
 */
export function extractSubagentToolArgs(input?: Record<string, unknown> | null): SubagentToolArgs {
  if (!input || typeof input !== 'object') {
    return { role: 'Subagent', description: '', prompt: '' };
  }

  let source: Record<string, unknown> = input;
  if (input.arguments !== undefined) {
    if (typeof input.arguments === 'string') {
      try {
        const parsed = JSON.parse(input.arguments);
        if (parsed && typeof parsed === 'object') source = parsed as Record<string, unknown>;
      } catch {
        // Keep top-level input if arguments isn't valid JSON
      }
    } else if (input.arguments && typeof input.arguments === 'object') {
      source = input.arguments as Record<string, unknown>;
    }
  }

  const role =
    (typeof source.role === 'string' && source.role.trim()) ||
    (typeof source.subagent_type === 'string' && source.subagent_type.trim()) ||
    'Subagent';
  const description = typeof source.description === 'string' ? source.description : '';
  const prompt = typeof source.prompt === 'string' ? source.prompt : '';

  return { role, description, prompt };
}
