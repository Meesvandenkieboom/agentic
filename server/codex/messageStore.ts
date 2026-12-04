import type { SessionDatabase, SessionMessage } from '../database';
import type { CodexBlock } from '../providers/codex';
import type { SubagentMetadata } from '../orchestrator/progressTracker';

export type StoredCodexBlock =
  | Exclude<CodexBlock, { type: 'tool_use' }>
  | (Extract<CodexBlock, { type: 'tool_use' }> & Partial<SubagentMetadata>);

interface Group { message: SessionMessage; blocks: Map<string, StoredCodexBlock> }

/** Persist stable message identities and coalesce small deltas before publishing snapshots. */
export class CodexMessageStore {
  private current: Group | null = null;
  private owners = new Map<string, Group>();
  private dirty = new Set<Group>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pendingSubagentMeta = new Map<string, SubagentMetadata>();

  constructor(
    private readonly sessionId: string,
    private readonly db: Pick<SessionDatabase, 'addMessage' | 'updateMessage'>,
    private readonly publish: (message: SessionMessage) => void,
    private readonly onError: (error: unknown) => void,
  ) {}

  update(block: CodexBlock, flushImmediately = false): void {
    let group = this.owners.get(block.id);
    if (!group) {
      // Bound each saved snapshot during long turns with many tool calls.
      if (this.current && this.current.blocks.size >= 32) this.current = null;
      if (!this.current) this.current = { message: this.db.addMessage(this.sessionId, 'assistant', '[]'), blocks: new Map() };
      group = this.current;
      this.owners.set(block.id, group);
    }

    let merged: StoredCodexBlock = block;
    if (block.type === 'tool_use') {
      const existing = group.blocks.get(block.id);
      const pendingMeta = this.pendingSubagentMeta.get(block.id);
      if (pendingMeta) {
        merged = { ...block, ...pendingMeta };
      } else if (existing && existing.type === 'tool_use' && (existing.subagentModel || existing.nestedTools)) {
        merged = {
          ...block,
          ...(existing.subagentModel ? { subagentModel: existing.subagentModel } : {}),
          ...(existing.subagentEffort ? { subagentEffort: existing.subagentEffort } : {}),
          ...(existing.subagentStatus ? { subagentStatus: existing.subagentStatus } : {}),
          ...(existing.nestedTools ? { nestedTools: existing.nestedTools } : {}),
        };
      }
    }

    group.blocks.set(block.id, merged);
    this.dirty.add(group);
    if (flushImmediately) {
      try { this.flush(); } catch (error) { this.onError(error); }
      return;
    }
    if (!this.timer) this.timer = setTimeout(() => {
      this.timer = null;
      try { this.flush(); } catch (error) { this.onError(error); }
    }, 120);
  }

  /** Merge live cross-provider subagent progress directly into the persisted parent `tool_use` block. */
  updateSubagentMetadata(toolUseId: string, meta: SubagentMetadata, flushImmediately = false): void {
    this.pendingSubagentMeta.set(toolUseId, meta);
    const group = this.owners.get(toolUseId);
    if (!group) return;
    const existing = group.blocks.get(toolUseId);
    if (!existing || existing.type !== 'tool_use') return;

    group.blocks.set(toolUseId, { ...existing, ...meta });
    this.dirty.add(group);
    if (flushImmediately) {
      try { this.flush(); } catch (error) { this.onError(error); }
      return;
    }
    if (!this.timer) this.timer = setTimeout(() => {
      this.timer = null;
      try { this.flush(); } catch (error) { this.onError(error); }
    }, 120);
  }

  inputBoundary(): void { this.flush(); this.current = null; }

  flush(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    for (const group of this.dirty) {
      group.message.content = JSON.stringify([...group.blocks.values()]);
      this.db.updateMessage(group.message.id, group.message.content);
      this.publish(group.message);
      this.dirty.delete(group);
    }
  }
}
