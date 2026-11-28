import { afterAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createChatBridgeHandler,
  IDLE_WAKE_LIMIT_MS,
  readGitBranch,
  summarizeMessageContent,
} from './chatBridge';
import type { Session, SessionMessage } from './database';

const tmp = mkdtempSync(join(tmpdir(), 'agentic-chat-bridge-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const makeSession = (over: Partial<Session> & { id: string }): Session => ({
  title: 'Chat',
  created_at: '2026-11-28T20:00:00.000Z',
  updated_at: '2026-11-28T22:00:00.000Z',
  message_count: 2,
  working_directory: '/tmp/ws',
  permission_mode: 'bypassPermissions',
  mode: 'general',
  model: 'gemini-4-neon',
  ...over,
});

const makeMsg = (sessionId: string, type: 'user' | 'assistant', content: string, timestamp: string): SessionMessage => ({
  id: `${sessionId}-${type}-${timestamp}`,
  session_id: sessionId,
  type,
  content,
  timestamp,
});

describe('readGitBranch', () => {
  it('reads normal branch, detached HEAD, worktree gitdir pointer, and returns null outside git', () => {
    const repo = join(tmp, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    writeFileSync(join(repo, '.git', 'HEAD'), 'ref: refs/heads/feat/s5-withhold-kill\n');
    expect(readGitBranch(repo)).toBe('feat/s5-withhold-kill');

    writeFileSync(join(repo, '.git', 'HEAD'), '59b113b7abcdef1234567890abcdef1234567890\n');
    expect(readGitBranch(repo)).toBe('detached:59b113b');

    const gitdir = join(tmp, 'wt-gitdir');
    const wt = join(tmp, 'wt');
    mkdirSync(gitdir, { recursive: true });
    mkdirSync(wt, { recursive: true });
    writeFileSync(join(gitdir, 'HEAD'), 'ref: refs/heads/pr-1161-canary\n');
    writeFileSync(join(wt, '.git'), `gitdir: ${gitdir}\n`);
    expect(readGitBranch(wt)).toBe('pr-1161-canary');

    const plain = join(tmp, 'plain');
    mkdirSync(plain, { recursive: true });
    expect(readGitBranch(plain)).toBeNull();
  });
});

describe('summarizeMessageContent', () => {
  it('extracts assistant text and latest tool actions while skipping thinking blocks', () => {
    const content = JSON.stringify([
      { type: 'thinking', id: 't1', thinking: 'secret internal thought' },
      { type: 'text', id: 'm1', text: 'Starting canary on dev VM.' },
      { type: 'tool_use', id: 'c1', name: 'Bash', input: { command: 'ssh bota-fra-dev ./canary.sh', status: 'in_progress' } },
    ]);
    const summary = summarizeMessageContent('assistant', content, 300);
    expect(summary).toContain('Starting canary on dev VM.');
    expect(summary).toContain('[tool Bash:in_progress: ssh bota-fra-dev ./canary.sh]');
    expect(summary).not.toContain('secret internal thought');
  });
});

describe('agentic_chats MCP bridge', () => {
  const NOW = Date.parse('2026-11-28T22:00:00.000Z');
  const isoAgo = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

  function setup() {
    let clock = NOW;
    const sessions = new Map<string, Session>([
      ['chat-self', makeSession({ id: 'chat-self', title: 'Canary deploy', github_repo: 'mees/bota', working_directory: '/ws/canary', updated_at: isoAgo(0) })],
      ['chat-b1', makeSession({ id: 'chat-b1', title: 'Bota branch branch', github_repo: 'mees/bota', working_directory: '/ws/s5', updated_at: isoAgo(1), model: 'gemini-4-neon' })],
      ['chat-b2', makeSession({ id: 'chat-b2', title: 'Bota branch branch', github_repo: 'mees/bota', working_directory: '/ws/parser', updated_at: isoAgo(25), model: 'opus-5-5' })],
      ['chat-stale', makeSession({ id: 'chat-stale', title: 'Old task', github_repo: 'mees/bota', working_directory: '/ws/old', updated_at: isoAgo(95), model: 'codex-6-sol' })],
    ]);
    const messages = new Map<string, SessionMessage[]>([
      ['chat-b1', [
        makeMsg('chat-b1', 'user', 'Run s5-withhold-kill on bota-fra-dev', isoAgo(2)),
        makeMsg('chat-b1', 'assistant', JSON.stringify([
          { type: 'text', text: 'Running withhold test now.' },
          { type: 'tool_use', name: 'Bash', input: { command: 'ssh bota-fra-dev ./s5-withhold-kill.sh', status: 'in_progress' } },
        ]), isoAgo(1)),
      ]],
      ['chat-b2', [
        makeMsg('chat-b2', 'user', 'Wait for CI on PR #1161 then merge', isoAgo(30)),
        makeMsg('chat-b2', 'assistant', JSON.stringify([{ type: 'text', text: 'Waiting for CI checks to go green.' }]), isoAgo(25)),
      ]],
      ['chat-stale', [
        makeMsg('chat-stale', 'user', 'Old question from earlier', isoAgo(95)),
      ]],
    ]);
    const branches: Record<string, string> = {
      '/ws/canary': 'pr-1161-canary',
      '/ws/s5': 'feat/s5-withhold-kill',
      '/ws/parser': 'fix/parser-ci',
      '/ws/old': 'old-branch',
    };
    const running = new Set<string>(['chat-self', 'chat-b1']);
    const steered: { targetId: string; text: string }[] = [];
    const woken: { targetId: string; text: string }[] = [];

    const handler = createChatBridgeHandler({
      token: 'tok-test',
      now: () => clock,
      getSession: id => sessions.get(id) ?? null,
      getRecentSessions: () => [...sessions.values()],
      getRecentMessages: (id, limit) => (messages.get(id) ?? []).slice(-limit),
      getRunningSessionIds: () => [...running],
      isRunning: id => running.has(id),
      readBranch: dir => (dir ? branches[dir] ?? null : null),
      steerRunning: async (s, text) => { steered.push({ targetId: s.id, text }); },
      wakeIdle: async (s, text) => { woken.push({ targetId: s.id, text }); },
    });

    const rpc = async (method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}) => {
      const res = await handler(new Request('http://127.0.0.1:3001/api/mcp/chats', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer tok-test',
          'X-Agentic-Session-Id': 'chat-self',
          'Content-Type': 'application/json',
          ...headers,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      }));
      return { status: res.status, body: res.status === 202 ? null : await res.json() };
    };

    const callTool = async (name: string, args: Record<string, unknown> = {}) => {
      const { body } = await rpc('tools/call', { name, arguments: args });
      return {
        isError: !!body.result?.isError,
        text: String(body.result?.content?.[0]?.text ?? ''),
      };
    };

    return { rpc, callTool, steered, woken, advanceClock: (ms: number) => { clock += ms; } };
  }

  it('enforces bearer auth and speaks MCP handshake + server/discover cleanly', async () => {
    const { rpc } = setup();
    expect((await rpc('tools/list', {}, { Authorization: 'Bearer wrong' })).status).toBe(401);
    expect((await rpc('server/discover')).body.error.code).toBe(-32601);
    expect((await rpc('initialize')).body.result.serverInfo.name).toBe('agentic_chats');
    const tools = (await rpc('tools/list')).body.result.tools.map((t: { name: string }) => t.name);
    expect(tools).toEqual(['list_chats', 'read_chat', 'message_chat']);
  });

  it('disambiguates duplicate branched chat titles using immutable id, gitBranch, and live tool context', async () => {
    const { callTool } = setup();
    const res = await callTool('list_chats');
    expect(res.isError).toBe(false);
    const data = JSON.parse(res.text);
    expect(data.self).toEqual({ id: 'chat-self', title: 'Canary deploy', repo: 'mees/bota', gitBranch: 'pr-1161-canary' });
    expect(data.chats.map((c: { id: string }) => c.id)).toEqual(['chat-b1', 'chat-b2', 'chat-stale']);
    // Both branched chats share the exact title "Bota branch branch", yet are unambiguously distinguishable:
    expect(data.chats[0]).toMatchObject({
      id: 'chat-b1',
      title: 'Bota branch branch',
      gitBranch: 'feat/s5-withhold-kill',
      status: 'running',
      canMessage: true,
    });
    expect(data.chats[0].lastAssistant).toContain('s5-withhold-kill.sh');
    expect(data.chats[1]).toMatchObject({
      id: 'chat-b2',
      gitBranch: 'fix/parser-ci',
      status: 'idle',
      idleMinutes: 25,
      canMessage: true,
    });
    expect(data.chats[2]).toMatchObject({
      id: 'chat-stale',
      status: 'idle',
      idleMinutes: 95,
      canMessage: false,
    });

    const activeOnly = JSON.parse((await callTool('list_chats', { activeOnly: true })).text);
    expect(activeOnly.chats.map((c: { id: string }) => c.id)).toEqual(['chat-b1', 'chat-b2']);
  });

  it('reads recent peer context without interrupting or waking it', async () => {
    const { callTool, steered, woken } = setup();
    const res = await callTool('read_chat', { chatId: 'chat-b1', lastN: 5 });
    expect(res.isError).toBe(false);
    const data = JSON.parse(res.text);
    expect(data.id).toBe('chat-b1');
    expect(data.gitBranch).toBe('feat/s5-withhold-kill');
    expect(data.messages).toHaveLength(2);
    expect(steered).toHaveLength(0);
    expect(woken).toHaveLength(0);
  });

  it('steers running chats, wakes idle chats under 60m, refuses stale chats >= 60m, and enforces rate limits', async () => {
    const { callTool, steered, woken, advanceClock } = setup();

    // Self-message blocked
    expect((await callTool('message_chat', { chatId: 'chat-self', message: 'hi' })).isError).toBe(true);

    // Running chat -> steered mid-turn with consistent sender identity header
    const r1 = await callTool('message_chat', { chatId: 'chat-b1', message: 'Are you done with bota-fra-dev soon?' });
    expect(r1.isError).toBe(false);
    expect(JSON.parse(r1.text)).toMatchObject({ delivered: true, mode: 'steered_mid_turn', targetId: 'chat-b1' });
    expect(steered).toHaveLength(1);
    expect(steered[0].text).toContain('chat-self');
    expect(steered[0].text).toContain('pr-1161-canary');
    expect(steered[0].text).toContain('Are you done with bota-fra-dev soon?');

    // Idle < 60m -> woken when wakeIfIdle is true, refused when wakeIfIdle is false
    expect((await callTool('message_chat', { chatId: 'chat-b2', message: 'VM free', wakeIfIdle: false })).isError).toBe(true);
    const r2 = await callTool('message_chat', { chatId: 'chat-b2', message: 'VM is free now, go ahead!' });
    expect(r2.isError).toBe(false);
    expect(JSON.parse(r2.text)).toMatchObject({ delivered: true, mode: 'woke_idle_chat', idleMinutes: 25, targetId: 'chat-b2' });
    expect(woken).toHaveLength(1);

    // Idle >= 60m -> refused
    const stale = await callTool('message_chat', { chatId: 'chat-stale', message: 'wake up' });
    expect(stale.isError).toBe(true);
    expect(stale.text).toContain('60 minutes');

    // Boundary check: once chat-b2 hits 60m idle, it's refused too
    advanceClock(IDLE_WAKE_LIMIT_MS - 25 * 60_000);
    const nowStale = await callTool('message_chat', { chatId: 'chat-b2', message: 'too late' });
    expect(nowStale.isError).toBe(true);
    expect(nowStale.text).toContain('60 minutes');

    // Rate limit (6 per 5 min per pair)
    for (let i = 0; i < 6; i++) {
      expect((await callTool('message_chat', { chatId: 'chat-b1', message: `ping ${i}` })).isError).toBe(false);
    }
    const throttled = await callTool('message_chat', { chatId: 'chat-b1', message: 'one too many' });
    expect(throttled.isError).toBe(true);
    expect(throttled.text).toContain('Rate limit');
  });
});
