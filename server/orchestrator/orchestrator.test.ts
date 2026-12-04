import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { normalizeOptionalModelId } from '../../client/config/models';
import {
  extractSubagentToolArgs,
  isOrchestratorSubagentTool,
  normalizeEffortForProvider,
  ORCHESTRATOR_MCP_SERVER_NAME,
  ORCHESTRATOR_TOOL_NAME,
} from '../../shared/orchestrator';
import { SessionDatabase } from '../database';
import { toCodexMcpServers } from '../mcpServers';
import { CodexMessageStore } from '../codex/messageStore';
import { formatBranchHistory } from '../websocket/branchContext';
import { OrchestratorMcpServer } from './mcpServer';
import { orchestratorProgress } from './progressTracker';

describe('Orchestrator shared helpers', () => {
  it('normalizeOptionalModelId keeps single-model chats null and rejects hive', () => {
    expect(normalizeOptionalModelId(null)).toBeNull();
    expect(normalizeOptionalModelId(undefined)).toBeNull();
    expect(normalizeOptionalModelId('')).toBeNull();
    expect(normalizeOptionalModelId('   ')).toBeNull();
    expect(normalizeOptionalModelId('hive')).toBeNull();
    expect(normalizeOptionalModelId('nonexistent-model')).toBeNull();
    expect(normalizeOptionalModelId('gemini-4-neon')).toBe('gemini-4-neon');
    expect(normalizeOptionalModelId('opus-5-5')).toBe('opus-5-5');
  });

  it('clamps reasoning effort per provider ladder', () => {
    expect(normalizeEffortForProvider('ultra', 'codex')).toBe('ultra');
    expect(normalizeEffortForProvider('ultra', 'anthropic')).toBe('max');
    expect(normalizeEffortForProvider('ultra', 'gemini')).toBe('xhigh');
    expect(normalizeEffortForProvider('max', 'gemini')).toBe('xhigh');
    expect(normalizeEffortForProvider('medium', 'gemini')).toBe('medium');
    expect(normalizeEffortForProvider(null, 'anthropic')).toBe('high');
  });

  it('detects run_subagent tool names across Claude, Codex, and Gemini', () => {
    expect(isOrchestratorSubagentTool('mcp__agentic_orchestrator__run_subagent')).toBe(true);
    expect(isOrchestratorSubagentTool('agentic_orchestrator.run_subagent')).toBe(true);
    expect(isOrchestratorSubagentTool('run_subagent')).toBe(true);
    expect(isOrchestratorSubagentTool('agentic_orchestrator__run_subagent')).toBe(true);
    expect(isOrchestratorSubagentTool('Task')).toBe(false);
    expect(isOrchestratorSubagentTool('mcp__grep__searchGitHub')).toBe(false);
  });

  it('extracts role/description/prompt from flat and Codex-nested arguments', () => {
    expect(extractSubagentToolArgs({ role: 'code-explorer', description: 'Find auth', prompt: 'Inspect oauth.ts' })).toEqual({
      role: 'code-explorer',
      description: 'Find auth',
      prompt: 'Inspect oauth.ts',
    });

    expect(
      extractSubagentToolArgs({
        arguments: { role: 'test-writer', description: 'Add tests', prompt: 'Cover edge cases' },
        status: 'completed',
      })
    ).toEqual({
      role: 'test-writer',
      description: 'Add tests',
      prompt: 'Cover edge cases',
    });

    expect(
      extractSubagentToolArgs({
        arguments: JSON.stringify({ role: 'debugger', description: 'Fix race', prompt: 'Trace lock' }),
      })
    ).toEqual({
      role: 'debugger',
      description: 'Fix race',
      prompt: 'Trace lock',
    });
  });

  it('passes Codex MCP timeout and parallel flags through toCodexMcpServers', () => {
    const codexCfg = toCodexMcpServers({
      [ORCHESTRATOR_MCP_SERVER_NAME]: {
        type: 'http',
        url: 'http://127.0.0.1:12345/mcp/s1',
        headers: { Authorization: 'Bearer tok' },
        tool_timeout_sec: 930,
        startup_timeout_sec: 30,
        supports_parallel_tool_calls: true,
      },
    });
    expect(codexCfg[ORCHESTRATOR_MCP_SERVER_NAME]).toEqual({
      url: 'http://127.0.0.1:12345/mcp/s1',
      http_headers: { Authorization: 'Bearer tok' },
      tool_timeout_sec: 930,
      startup_timeout_sec: 30,
      supports_parallel_tool_calls: true,
    });
  });
});

describe('OrchestratorMcpServer HTTP MCP protocol & cancellation', () => {
  let mcpServer: OrchestratorMcpServer;

  afterEach(async () => {
    await mcpServer?.shutdown();
    orchestratorProgress.clearSession('sess-1');
  });

  it('enforces auth, implements Streamable HTTP MCP, runs subagents with live config, and propagates abort', async () => {
    const parentAbort = new AbortController();
    let currentSubModel = 'gemini-4-neon';
    let currentSubEffort = 'xhigh';
    const seenCalls: Array<{ model: string; effort?: string | null; role: string }> = [];

    mcpServer = new OrchestratorMcpServer({
      getSession: (id) =>
        id === 'sess-1'
          ? {
              id,
              model: 'opus-5-5',
              subagent_model: currentSubModel,
              subagent_effort: currentSubEffort,
              working_directory: '/tmp/ws',
              workspace_path: '/tmp/ws',
              metadata_directory: '/tmp/meta',
            }
          : null,
      getParentAbortSignal: () => parentAbort.signal,
      runSubagent: async (req) => {
        seenCalls.push({ model: req.subagentModelId, effort: req.subagentEffort, role: req.role });
        req.onNestedTool?.({ type: 'tool_use', id: 'n1', name: 'Read', input: { file_path: 'a.ts' } });
        return { text: `Done by ${req.subagentModelId}`, modelName: 'Gemini 4 Neon', effort: req.subagentEffort || 'high', provider: 'gemini' };
      },
    });

    const claudeCfg = await mcpServer.getMcpServerConfig('sess-1', 'anthropic');
    expect(claudeCfg.alwaysLoad).toBe(true);
    expect(Number(claudeCfg.timeout)).toBeGreaterThan(300_000);
    const url = String(claudeCfg.url);
    const authHeader = (claudeCfg.headers as Record<string, string>).Authorization;

    // 1. Unauthorized rejected
    const unauth = await fetch(url, { method: 'POST', body: '{}' });
    expect(unauth.status).toBe(401);

    // 2. GET -> 405, DELETE -> 204
    const getRes = await fetch(url, { method: 'GET', headers: { Authorization: authHeader } });
    expect(getRes.status).toBe(405);
    const delRes = await fetch(url, { method: 'DELETE', headers: { Authorization: authHeader } });
    expect(delRes.status).toBe(204);

    // 3. initialize & tools/list
    const initRes = await fetch(url, {
      method: 'POST',
      headers: { Authorization: authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }),
    });
    expect(initRes.status).toBe(200);
    const initJson = (await initRes.json()) as { result: { protocolVersion: string } };
    expect(initJson.result.protocolVersion).toBe('2025-03-26');

    const listRes = await fetch(url, {
      method: 'POST',
      headers: { Authorization: authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    });
    const listJson = (await listRes.json()) as {
      result: {
        tools: Array<{
          name: string;
          annotations?: { readOnlyHint?: boolean; openWorldHint?: boolean };
          _meta?: Record<string, unknown>;
        }>;
      };
    };
    expect(listJson.result.tools.map(t => t.name)).toEqual([ORCHESTRATOR_TOOL_NAME]);
    // Claude Code CLI requires readOnlyHint: true on MCP tools for parallel execution.
    expect(listJson.result.tools[0].annotations?.readOnlyHint).toBe(true);
    expect(listJson.result.tools[0]._meta?.['anthropic/alwaysLoad']).toBe(true);

    // 4. tools/call runs subagent with current model + effort and records progress
    const updates: Array<{ id: string; status: string; nested: number }> = [];
    orchestratorProgress.setSink('sess-1', (toolUseId, meta) => {
      updates.push({ id: toolUseId, status: meta.subagentStatus, nested: meta.nestedTools.length });
    });
    orchestratorProgress.registerProviderToolCall('sess-1', 'toolu_1', 'code-explorer', 'Map repo', 'Read files');

    const callRes = await fetch(url, {
      method: 'POST',
      headers: { Authorization: authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: ORCHESTRATOR_TOOL_NAME,
          arguments: { role: 'code-explorer', description: 'Map repo', prompt: 'Read files' },
        },
      }),
    });
    const callJson = (await callRes.json()) as { result: { content: Array<{ text: string }>; isError?: boolean } };
    expect(callJson.result.isError).toBeUndefined();
    expect(callJson.result.content[0].text).toContain('Done by gemini-4-neon');
    expect(seenCalls[0]).toEqual({ model: 'gemini-4-neon', effort: 'xhigh', role: 'code-explorer' });
    expect(updates.some(u => u.id === 'toolu_1' && u.nested === 1)).toBe(true);
    expect(updates[updates.length - 1]).toEqual({ id: 'toolu_1', status: 'completed', nested: 1 });

    // 5. Dynamic mid-chat subagent change takes effect on next call
    currentSubModel = 'codex-6-astra';
    currentSubEffort = 'ultra';
    await fetch(url, {
      method: 'POST',
      headers: { Authorization: authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: ORCHESTRATOR_TOOL_NAME,
          arguments: { role: 'code-reviewer', description: 'Review diff', prompt: 'Check bugs' },
        },
      }),
    });
    expect(seenCalls[1]).toEqual({ model: 'codex-6-astra', effort: 'ultra', role: 'code-reviewer' });

    // 6. Parent abort rejects fast
    parentAbort.abort();
    const abortedRes = await fetch(url, {
      method: 'POST',
      headers: { Authorization: authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: ORCHESTRATOR_TOOL_NAME,
          arguments: { role: 'debugger', description: 'Debug', prompt: 'Fix' },
        },
      }),
    });
    const abortedJson = (await abortedRes.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(abortedJson.result.isError).toBe(true);
    expect(abortedJson.result.content[0].text).toContain('cancelled');
  });

  it('streams SSE progress notifications and starts per-subagent timeout only after acquiring a concurrency slot', async () => {
    const parentAbort = new AbortController();
    const starts: Record<string, number> = {};
    const ends: Record<string, number> = {};

    mcpServer = new OrchestratorMcpServer({
      maxConcurrentPerSession: 1,
      timeoutMs: 220,
      getSession: (id) =>
        id === 'sess-1'
          ? {
              id,
              model: 'opus-5-5',
              subagent_model: 'gemini-4-neon',
              subagent_effort: 'high',
              working_directory: '/tmp/ws',
              workspace_path: '/tmp/ws',
              metadata_directory: '/tmp/meta',
            }
          : null,
      getParentAbortSignal: () => parentAbort.signal,
      runSubagent: async (req) => {
        starts[req.role] = Date.now();
        req.onNestedTool?.({ type: 'tool_use', id: `t-${req.role}`, name: 'Bash', input: { command: 'echo ok' } });
        const delayMs = req.role === 'first' ? 140 : 120;
        await new Promise(resolve => setTimeout(resolve, delayMs));
        ends[req.role] = Date.now();
        return { text: `ok:${req.role}`, modelName: 'Gemini 4 Neon', effort: 'high', provider: 'gemini' };
      },
    });

    const cfg = await mcpServer.getMcpServerConfig('sess-1', 'anthropic');
    const url = String(cfg.url);
    const authHeader = (cfg.headers as Record<string, string>).Authorization;

    const invokeSse = async (id: number, role: string, progressToken: string) => {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: authHeader,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: {
            name: ORCHESTRATOR_TOOL_NAME,
            arguments: { role, description: role, prompt: `run ${role}` },
            _meta: { progressToken },
          },
        }),
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('text/event-stream');
      return res.text();
    };

    // Total wall time (~260ms) exceeds timeoutMs (220ms), yet both succeed because
    // the second call's timeout only starts once it acquires the semaphore slot.
    const [sse1, sse2] = await Promise.all([
      invokeSse(10, 'first', 'tok-1'),
      invokeSse(11, 'second', 'tok-2'),
    ]);

    const parseSsePayloads = (raw: string) =>
      raw
        .split('\n\n')
        .map(chunk => chunk.split('\n').find(line => line.startsWith('data: '))?.slice(6))
        .filter((line): line is string => Boolean(line))
        .map(line => JSON.parse(line) as Record<string, unknown>);

    const events1 = parseSsePayloads(sse1);
    const events2 = parseSsePayloads(sse2);

    // Both streams emit notifications/progress before the final JSON-RPC result
    expect(events1.some(e => e.method === 'notifications/progress')).toBe(true);
    expect(events2.some(e => e.method === 'notifications/progress')).toBe(true);

    const final1 = events1.find(e => e.id === 10) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    const final2 = events2.find(e => e.id === 11) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(final1.result.isError).toBeUndefined();
    expect(final1.result.content[0].text).toContain('ok:first');
    expect(final2.result.isError).toBeUndefined();
    expect(final2.result.content[0].text).toContain('ok:second');
    expect(starts.second).toBeGreaterThanOrEqual(ends.first - 5);
  });
});

describe('CodexMessageStore subagent metadata persistence & branchContext formatting', () => {
  it('preserves subagentModel, subagentEffort, subagentStatus, and nestedTools across block updates', () => {
    const saved: Array<{ id: string; content: string }> = [];
    const fakeDb = {
      addMessage: (_sid: string, _type: 'user' | 'assistant', content: string) => {
        const msg = { id: 'm1', session_id: 's1', type: 'assistant' as const, content, timestamp: new Date().toISOString() };
        saved.push({ id: msg.id, content });
        return msg;
      },
      updateMessage: (id: string, content: string) => {
        saved.push({ id, content });
      },
    };
    const published: string[] = [];
    const store = new CodexMessageStore('s1', fakeDb, (msg) => published.push(msg.content), () => {});

    store.update({ type: 'tool_use', id: 'item_1', name: 'agentic_orchestrator.run_subagent', input: { arguments: { role: 'explorer', description: 'Map', prompt: 'Read' }, status: 'in_progress' } }, true);
    store.updateSubagentMetadata('item_1', {
      subagentModel: 'Gemini 4 Neon',
      subagentEffort: 'xhigh',
      subagentStatus: 'running',
      nestedTools: [{ type: 'tool_use', id: 'nt1', name: 'Read', input: { file_path: 'a.ts' } }],
    }, true);
    // Subsequent Codex completion snapshot must NOT wipe nestedTools or subagentModel
    store.update({ type: 'tool_use', id: 'item_1', name: 'agentic_orchestrator.run_subagent', input: { arguments: { role: 'explorer', description: 'Map', prompt: 'Read' }, status: 'completed', output: 'All clear' } }, true);

    const lastBlocks = JSON.parse(published[published.length - 1]) as Array<Record<string, unknown>>;
    expect(lastBlocks[0].subagentModel).toBe('Gemini 4 Neon');
    expect(lastBlocks[0].subagentEffort).toBe('xhigh');
    expect((lastBlocks[0].nestedTools as unknown[]).length).toBe(1);

    // Branch context renders cleanly without exposing raw MCP tool name
    const history = formatBranchHistory([
      { type: 'assistant', content: published[published.length - 1], timestamp: new Date().toISOString() },
    ]);
    expect(history).toContain('Subagent delegation (explorer via Gemini 4 Neon)');
    expect(history).toContain('Subagent output: All clear');
    expect(history).not.toContain('agentic_orchestrator.run_subagent');
  });
});

describe('Database orchestration persistence & branching semantics', () => {
  let tempDir: string;
  let db: SessionDatabase;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentic-orch-db-'));
    db = new SessionDatabase(path.join(tempDir, 'sessions.db'), {
      appDataDirectory: path.join(tempDir, 'app'),
      managedBaseDirectory: path.join(tempDir, 'workspaces'),
    });
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('keeps standard sessions single-model, persists orchestrator pairs, and respects 3-state branching + hive cleanup', () => {
    const extDir = path.join(tempDir, 'ext-project');
    fs.mkdirSync(extDir, { recursive: true });

    // Standard single-model chat
    const single = db.createSession('Normal chat', extDir, 'general', undefined, 'opus-5-5');
    expect(single.subagent_model).toBeNull();
    expect(single.orchestrator_effort).toBeNull();
    expect(single.subagent_effort).toBeNull();

    // Orchestrator chat (Opus + Neon)
    const orch = db.createSession('Orch chat', extDir, 'general', undefined, 'opus-5-5', {
      subagentModel: 'gemini-4-neon',
      effort: 'max',
      subagentEffort: 'xhigh',
    });
    expect(orch.model).toBe('opus-5-5');
    expect(orch.subagent_model).toBe('gemini-4-neon');
    expect(orch.orchestrator_effort).toBe('max');
    expect(orch.subagent_effort).toBe('xhigh');

    const msg = db.addMessage(orch.id, 'user', 'Refactor auth');

    // 1. Branch inheriting orchestration (undefined)
    const inherited = db.createBranchedSession(orch.id, msg.id);
    expect(inherited?.subagent_model).toBe('gemini-4-neon');
    expect(inherited?.orchestrator_effort).toBe('max');
    expect(inherited?.subagent_effort).toBe('xhigh');

    // 2. Branch explicitly switching Orchestrator -> Single (subagentModel: null)
    const toSingle = db.createBranchedSession(orch.id, msg.id, 'gemini-4-carbon', undefined, {
      subagentModel: null,
      effort: 'high',
    });
    expect(toSingle?.model).toBe('gemini-4-carbon');
    expect(toSingle?.subagent_model).toBeNull();
    expect(toSingle?.orchestrator_effort).toBe('high');
    expect(toSingle?.subagent_effort).toBeNull();

    // 3. Branch switching both models and efforts
    const swapped = db.createBranchedSession(orch.id, msg.id, 'gemini-4-carbon', undefined, {
      subagentModel: 'codex-6-astra',
      effort: 'high',
      subagentEffort: 'ultra',
    });
    expect(swapped?.model).toBe('gemini-4-carbon');
    expect(swapped?.subagent_model).toBe('codex-6-astra');
    expect(swapped?.orchestrator_effort).toBe('high');
    expect(swapped?.subagent_effort).toBe('ultra');

    // 4. Branching a HIVE chat into Orchestrator resets mode from 'hive' -> 'general'
    const hive = db.createSession('Hive chat', extDir, 'hive', undefined, 'hive');
    const hiveMsg = db.addMessage(hive.id, 'user', 'Build feature');
    const hiveToOrch = db.createBranchedSession(hive.id, hiveMsg.id, 'opus-5-5', undefined, {
      subagentModel: 'gemini-4-neon',
      effort: 'high',
      subagentEffort: 'high',
    });
    expect(hiveToOrch?.mode).toBe('general');
    expect(hiveToOrch?.model).toBe('opus-5-5');
    expect(hiveToOrch?.subagent_model).toBe('gemini-4-neon');

    // 5. updateSessionOrchestration updates cleanly without COALESCE bugs
    const updated = db.updateSessionOrchestration(orch.id, {
      subagentModel: 'codex-6-sol',
      subagentEffort: 'high',
    });
    expect(updated?.subagent_model).toBe('codex-6-sol');
    expect(updated?.subagent_effort).toBe('high');
    expect(updated?.orchestrator_effort).toBe('max');
  });

  it('migrates a legacy pre-orchestrator database without altering any existing chats or messages', () => {
    const legacyDbPath = path.join(tempDir, 'legacy.db');
    const legacyWorkspace = path.join(tempDir, 'legacy-ws');
    fs.mkdirSync(legacyWorkspace, { recursive: true });

    // Create a pre-migration database with NO subagent_model / orchestrator_effort / subagent_effort columns
    const raw = new Database(legacyDbPath);
    raw.run(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        pinned_at TEXT,
        working_directory TEXT,
        permission_mode TEXT DEFAULT 'default',
        mode TEXT DEFAULT 'general',
        sdk_session_id TEXT,
        context_input_tokens INTEGER,
        context_window INTEGER,
        context_percentage REAL,
        output_tokens INTEGER,
        github_repo TEXT,
        parent_session_id TEXT,
        branch_point_message_id TEXT,
        model TEXT,
        workspace_id TEXT,
        metadata_directory TEXT,
        deleted_at TEXT,
        branch_history_mode TEXT NOT NULL DEFAULT 'copied',
        inherited_message_count INTEGER NOT NULL DEFAULT 0,
        handoff_pending INTEGER NOT NULL DEFAULT 0,
        context_fidelity TEXT NOT NULL DEFAULT 'native'
      );
      CREATE TABLE workspaces (
        id TEXT PRIMARY KEY,
        path TEXT NOT NULL,
        origin TEXT NOT NULL,
        deletion_policy TEXT NOT NULL,
        managed_root TEXT,
        ownership_token TEXT,
        status TEXT NOT NULL DEFAULT 'ready',
        error TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        type TEXT NOT NULL,
        content TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        ordinal INTEGER
      );
    `);
    const ts = '2026-11-01T10:00:00.000Z';
    raw.run(
      `INSERT INTO workspaces (id, path, origin, deletion_policy, status, created_at) VALUES ('ws-1', ?, 'external', 'never', 'ready', ?)`,
      [legacyWorkspace, ts],
    );
    raw.run(
      `INSERT INTO sessions (id, title, created_at, updated_at, working_directory, permission_mode, mode, sdk_session_id, model, workspace_id, metadata_directory)
       VALUES
       ('old-claude', 'Old Opus Chat', ?, ?, ?, 'bypassPermissions', 'general', 'sdk-123', 'opus-5-5', 'ws-1', ?),
       ('old-hive', 'Old HIVE Chat', ?, ?, ?, 'bypassPermissions', 'hive', 'sdk-456', 'hive', 'ws-1', ?),
       ('old-codex', 'Old Codex Chat', ?, ?, ?, 'default', 'coder', 'thr-789', 'codex-6-astra', 'ws-1', ?)`,
      [ts, ts, legacyWorkspace, tempDir, ts, ts, legacyWorkspace, tempDir, ts, ts, legacyWorkspace, tempDir],
    );
    raw.run(
      `INSERT INTO messages (id, session_id, type, content, timestamp, ordinal) VALUES
       ('m1', 'old-claude', 'user', 'Hello old chat', ?, 0),
       ('m2', 'old-claude', 'assistant', '[{"type":"text","text":"Still here"}]', ?, 1)`,
      [ts, ts],
    );
    raw.close();

    // Open with migrated SessionDatabase
    const migrated = new SessionDatabase(legacyDbPath, {
      appDataDirectory: path.join(tempDir, 'legacy-app'),
      managedBaseDirectory: path.join(tempDir, 'legacy-managed'),
    });
    try {
      const { sessions } = migrated.getSessions();
      expect(sessions.length).toBe(3);

      const oldClaude = migrated.getSession('old-claude');
      expect(oldClaude?.title).toBe('Old Opus Chat');
      expect(oldClaude?.sdk_session_id).toBe('sdk-123');
      expect(oldClaude?.model).toBe('opus-5-5');
      expect(oldClaude?.mode).toBe('general');
      expect(oldClaude?.subagent_model).toBeNull();
      expect(oldClaude?.orchestrator_effort).toBeNull();
      expect(oldClaude?.subagent_effort).toBeNull();
      expect(migrated.getSessionMessages('old-claude').map(m => m.id)).toEqual(['m1', 'm2']);

      const oldHive = migrated.getSession('old-hive');
      expect(oldHive?.model).toBe('hive');
      expect(oldHive?.mode).toBe('hive');
      expect(oldHive?.subagent_model).toBeNull();

      const oldCodex = migrated.getSession('old-codex');
      expect(oldCodex?.model).toBe('codex-6-astra');
      expect(oldCodex?.sdk_session_id).toBe('thr-789');
      expect(oldCodex?.subagent_model).toBeNull();

      // Legacy export import without orchestration fields also stays single-model
      const imported = migrated.importSession({
        session: { title: 'Legacy Export', mode: 'general', permission_mode: 'default', model: 'sonnet' },
        messages: [{ type: 'user', content: 'Hi', timestamp: ts }],
      });
      expect(imported?.model).toBe('sonnet');
      expect(imported?.subagent_model).toBeNull();
    } finally {
      migrated.close();
    }
  });
});
