import type { SubagentStatus } from '../../shared/orchestrator';

export interface NestedSubagentTool {
  type: 'tool_use';
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface SubagentMetadata {
  subagentModel: string;
  subagentEffort: string;
  subagentStatus: SubagentStatus;
  nestedTools: NestedSubagentTool[];
}

export type SubagentProgressSink = (toolUseId: string, meta: SubagentMetadata, flushImmediately?: boolean) => void;

interface RegisteredToolCall {
  toolUseId: string;
  fingerprint: string;
  claimed: boolean;
}

interface PendingRunBinding {
  fingerprint: string;
  meta: SubagentMetadata;
  toolUseId: string | null;
}

function makeFingerprint(role: string, description: string, prompt: string): string {
  return `${role.trim().toLowerCase()}|${description.trim().slice(0, 120)}|${prompt.trim().slice(0, 120)}`;
}

/**
 * Correlates orchestrator `run_subagent` tool_use blocks (whose IDs are generated
 * inside Claude/Codex/Gemini) with the server-side MCP `tools/call` executions,
 * and delivers persisted-friendly progress snapshots (`subagentModel`, `subagentEffort`,
 * `subagentStatus`, `nestedTools`) back to the active session's store/UI sink.
 */
class OrchestratorProgressTracker {
  private sinks = new Map<string, SubagentProgressSink>();
  private registeredCalls = new Map<string, RegisteredToolCall[]>();
  private activeBindings = new Map<string, PendingRunBinding[]>();
  private snapshots = new Map<string, Map<string, SubagentMetadata>>();

  setSink(sessionId: string, sink: SubagentProgressSink): void {
    this.sinks.set(sessionId, sink);
  }

  clearSession(sessionId: string): void {
    this.sinks.delete(sessionId);
    this.registeredCalls.delete(sessionId);
    this.activeBindings.delete(sessionId);
    this.snapshots.delete(sessionId);
  }

  /** Get the latest tracked metadata for a specific tool_use block, if any. */
  getMetadata(sessionId: string, toolUseId: string): SubagentMetadata | undefined {
    return this.snapshots.get(sessionId)?.get(toolUseId);
  }

  /**
   * Called by the provider layer (Claude `canUseTool`, Codex `item/started`, Gemini `tool_call`)
   * when the orchestrator emits a `run_subagent` tool call with its native `toolUseId`.
   */
  registerProviderToolCall(sessionId: string, toolUseId: string, role: string, description: string, prompt: string): void {
    const fingerprint = makeFingerprint(role, description, prompt);

    // Check if an MCP call already started slightly before the provider notification arrived
    const bindings = this.activeBindings.get(sessionId);
    if (bindings) {
      const unclaimed =
        bindings.find(b => b.toolUseId === null && b.fingerprint === fingerprint) ||
        bindings.find(b => b.toolUseId === null);
      if (unclaimed) {
        unclaimed.toolUseId = toolUseId;
        this.saveAndEmit(sessionId, toolUseId, unclaimed.meta, true);
        return;
      }
    }

    let list = this.registeredCalls.get(sessionId);
    if (!list) {
      list = [];
      this.registeredCalls.set(sessionId, list);
    }
    if (!list.some(item => item.toolUseId === toolUseId)) {
      list.push({ toolUseId, fingerprint, claimed: false });
    }
  }

  /**
   * Called by the MCP server when `run_subagent` begins executing.
   * Returns a handle to push nested tool updates and status transitions.
   */
  beginRun(
    sessionId: string,
    role: string,
    description: string,
    prompt: string,
    subagentModel: string,
    subagentEffort: string
  ): {
    addNestedTool: (tool: NestedSubagentTool) => void;
    setStatus: (status: SubagentStatus) => void;
    getToolUseId: () => string | null;
    cleanup: () => void;
  } {
    const fingerprint = makeFingerprint(role, description, prompt);
    const meta: SubagentMetadata = {
      subagentModel,
      subagentEffort,
      subagentStatus: 'running',
      nestedTools: [],
    };

    let toolUseId: string | null = null;
    const registered = this.registeredCalls.get(sessionId);
    if (registered) {
      const match =
        registered.find(item => !item.claimed && item.fingerprint === fingerprint) ||
        registered.find(item => !item.claimed);
      if (match) {
        match.claimed = true;
        toolUseId = match.toolUseId;
      }
    }

    const binding: PendingRunBinding = { fingerprint, meta, toolUseId };
    let bindings = this.activeBindings.get(sessionId);
    if (!bindings) {
      bindings = [];
      this.activeBindings.set(sessionId, bindings);
    }
    bindings.push(binding);

    if (binding.toolUseId) {
      this.saveAndEmit(sessionId, binding.toolUseId, meta, true);
    }

    const MAX_NESTED_TOOLS = 60;

    return {
      addNestedTool: (tool: NestedSubagentTool) => {
        const existingIdx = meta.nestedTools.findIndex(t => t.id === tool.id);
        if (existingIdx >= 0) {
          meta.nestedTools[existingIdx] = tool;
        } else if (meta.nestedTools.length < MAX_NESTED_TOOLS) {
          meta.nestedTools.push(tool);
        }
        if (binding.toolUseId) {
          this.saveAndEmit(sessionId, binding.toolUseId, meta, false);
        }
      },
      setStatus: (status: SubagentStatus) => {
        meta.subagentStatus = status;
        if (binding.toolUseId) {
          this.saveAndEmit(sessionId, binding.toolUseId, meta, true);
        }
      },
      getToolUseId: () => binding.toolUseId,
      cleanup: () => {
        const list = this.activeBindings.get(sessionId);
        if (list) {
          const idx = list.indexOf(binding);
          if (idx >= 0) list.splice(idx, 1);
        }
      },
    };
  }

  private saveAndEmit(sessionId: string, toolUseId: string, meta: SubagentMetadata, flushImmediately: boolean): void {
    let sessionSnaps = this.snapshots.get(sessionId);
    if (!sessionSnaps) {
      sessionSnaps = new Map();
      this.snapshots.set(sessionId, sessionSnaps);
    }
    const copy: SubagentMetadata = {
      ...meta,
      nestedTools: meta.nestedTools.map(t => ({ ...t })),
    };
    sessionSnaps.set(toolUseId, copy);
    this.sinks.get(sessionId)?.(toolUseId, copy, flushImmediately);
  }
}

export const orchestratorProgress = new OrchestratorProgressTracker();
