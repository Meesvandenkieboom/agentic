import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { getModelConfig, normalizeModelId } from '../client/config/models';
import { decodeStoredMessage } from '../shared/storedMessage';
import { sessionDb, type Session, type SessionMessage } from './database';
import { codexSessions } from './providers/codex';
import { geminiSessions } from './providers/gemini';
import { sessionStreamManager } from './sessionStreamManager';
import { getRuntimeSessionPaths } from './sessionWorkspace';
import { MODEL_MAP } from './websocket/types';

export const IDLE_WAKE_LIMIT_MS = 60 * 60_000;
const RATE_LIMIT_MAX = 6;
const RATE_LIMIT_WINDOW_MS = 5 * 60_000;
const MAX_MESSAGE_CHARS = 4000;
const CHAT_BRIDGE_TOKEN = randomBytes(24).toString('hex');

const MCP_TOOLS = [
  {
    name: 'list_chats',
    description:
      'List other Agentic chats so you can see who is working on what before contacting them. '
      + 'Returns your own identity under `self` and peer chats under `chats`. Each entry includes an immutable `id`, '
      + 'current `title`, `repo`, live `gitBranch`, `model`, `status` ("running" | "idle"), `idleMinutes`, `canMessage` '
      + '(true if running or idle <60 min), and truncated `lastUser` / `lastAssistant` context (including active tool calls). '
      + 'ALWAYS refer to peers by their immutable `id` (titles duplicate across branches and can be renamed). '
      + 'NEVER broadcast "are you working on X?" to multiple chats — inspect `list_chats` and `read_chat` first to pick the exact peer.',
    inputSchema: {
      type: 'object',
      properties: {
        activeOnly: { type: 'boolean', description: 'When true, only include running chats and chats idle <60 minutes.' },
        repo: { type: 'string', description: 'Optional case-insensitive substring filter on GitHub repo name.' },
        limit: { type: 'integer', description: 'Maximum peer chats to return (default 20, max 50).' },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'read_chat',
    description:
      'Read the most recent messages of another Agentic chat (read-only, never interrupts or wakes it). '
      + 'Use this after `list_chats` when you need slightly more context to be sure you have the right peer before messaging.',
    inputSchema: {
      type: 'object',
      required: ['chatId'],
      properties: {
        chatId: { type: 'string', description: 'Immutable chat ID returned by `list_chats`.' },
        lastN: { type: 'integer', description: 'Number of most recent messages to read (default 6, max 20).' },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'message_chat',
    description:
      'Send a coordination message to one specific peer chat identified by its immutable `chatId`. '
      + 'If the target chat is running (Claude, Codex, or Gemini), delivers via native mid-turn steering without killing running tools or subagents. '
      + 'If the target chat is idle, wakes it up ONLY if it was active less than 60 minutes ago (unless wakeIfIdle is false). '
      + 'Do NOT broadcast to multiple chats to ask who owns a resource; inspect `list_chats` / `read_chat` first. '
      + 'Do NOT send pure acknowledgements ("thanks", "got it") that create reply loops.',
    inputSchema: {
      type: 'object',
      required: ['chatId', 'message'],
      properties: {
        chatId: { type: 'string', description: 'Immutable target chat ID from `list_chats`.' },
        message: { type: 'string', description: 'Concise coordination message (max 4000 chars).' },
        wakeIfIdle: { type: 'boolean', description: 'Allow waking an idle chat active within the last 60 minutes (default true).' },
      },
    },
  },
] as const;

export interface ChatBridgeMcpConfig {
  type: 'http';
  url: string;
  headers: Record<string, string>;
}

export function getChatBridgeMcpConfig(sessionId: string, port = 3001): ChatBridgeMcpConfig {
  return {
    type: 'http',
    url: `http://127.0.0.1:${port}/api/mcp/chats`,
    headers: {
      Authorization: `Bearer ${CHAT_BRIDGE_TOKEN}`,
      'X-Agentic-Session-Id': sessionId,
    },
  };
}

/** Fast, subprocess-free read of the current git branch for a workspace (supports worktrees). */
export function readGitBranch(dir: string | undefined): string | null {
  if (!dir) return null;
  try {
    const dotGit = join(dir, '.git');
    const st = statSync(dotGit);
    let headPath: string;
    if (st.isDirectory()) {
      headPath = join(dotGit, 'HEAD');
    } else if (st.isFile()) {
      const pointer = readFileSync(dotGit, 'utf8').trim();
      const match = pointer.match(/^gitdir:\s*(.+)$/);
      if (!match) return null;
      headPath = join(resolve(dir, match[1].trim()), 'HEAD');
    } else {
      return null;
    }
    const head = readFileSync(headPath, 'utf8').trim();
    if (head.startsWith('ref: refs/heads/')) return head.slice('ref: refs/heads/'.length);
    if (head.startsWith('ref: ')) return head.slice('ref: '.length);
    return /^[0-9a-f]{7,40}$/i.test(head) ? `detached:${head.slice(0, 7)}` : null;
  } catch {
    return null;
  }
}

const truncate = (text: string, max: number) => {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, Math.max(0, max - 1))}…` : clean;
};

function summarizeToolBlock(block: Record<string, unknown>): string {
  const name = typeof block.name === 'string' ? block.name : 'tool';
  const input = (block.input && typeof block.input === 'object' ? block.input : {}) as Record<string, unknown>;
  const detail = typeof input.command === 'string'
    ? input.command
    : typeof input.CommandLine === 'string'
      ? input.CommandLine
      : typeof input.file_path === 'string'
        ? input.file_path
        : typeof input.path === 'string'
          ? input.path
          : typeof input.pattern === 'string'
            ? input.pattern
            : '';
  const status = typeof input.status === 'string' && input.status ? `:${input.status}` : '';
  return detail ? `[tool ${name}${status}: ${truncate(detail, 100)}]` : `[tool ${name}${status}]`;
}

/** Extract compact human-readable text + tool summaries from a stored message (never raw base64). */
export function summarizeMessageContent(role: 'user' | 'assistant', content: string, maxChars: number): string {
  if (role === 'user') {
    const decoded = decodeStoredMessage(content);
    const parts: string[] = [];
    if (decoded.text.trim()) parts.push(decoded.text.trim());
    if (decoded.attachments.length) parts.push(`[${decoded.attachments.length} attachment(s)]`);
    return truncate(parts.join(' '), maxChars);
  }
  const trimmed = content.trim();
  if (trimmed.startsWith('[')) {
    try {
      const blocks = JSON.parse(trimmed) as unknown;
      if (Array.isArray(blocks)) {
        const texts: string[] = [];
        const tools: string[] = [];
        for (const raw of blocks) {
          if (!raw || typeof raw !== 'object') continue;
          const b = raw as Record<string, unknown>;
          if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) texts.push(b.text.trim());
          else if (b.type === 'tool_use') tools.push(summarizeToolBlock(b));
        }
        // Keep latest text + latest 2 tool actions so running commands/files are immediately visible.
        const latestText = texts.slice(-2).join(' ');
        const latestTools = tools.slice(-2).join(' ');
        const combined = [latestText, latestTools].filter(Boolean).join(' ');
        return truncate(combined || '(no visible text)', maxChars);
      }
    } catch { /* fall through to plain text */ }
  }
  return truncate(content, maxChars);
}

function parseIsoMs(ts: string | undefined): number {
  if (!ts) return 0;
  const parsed = Date.parse(ts);
  return Number.isFinite(parsed) ? parsed : 0;
}

function lastActivityMs(session: Session, recentMessages: SessionMessage[]): number {
  let latest = parseIsoMs(session.updated_at);
  for (const m of recentMessages) {
    const t = parseIsoMs(m.timestamp);
    if (t > latest) latest = t;
  }
  return latest;
}

function workspaceOf(session: Session): string {
  try {
    return getRuntimeSessionPaths(session).workspace;
  } catch {
    return session.working_directory;
  }
}

export interface ChatBridgeDeps {
  token: string;
  now?: () => number;
  getSession: (id: string) => Session | null;
  getRecentSessions: (limit: number) => Session[];
  getRecentMessages: (id: string, limit: number) => SessionMessage[];
  getRunningSessionIds: () => string[];
  isRunning: (id: string) => boolean;
  readBranch?: (dir: string | undefined) => string | null;
  steerRunning: (session: Session, formattedMessage: string) => Promise<void>;
  wakeIdle: (session: Session, formattedMessage: string) => Promise<void>;
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

export function createChatBridgeHandler(deps: ChatBridgeDeps) {
  const now = deps.now ?? Date.now;
  const readBranch = deps.readBranch ?? readGitBranch;
  const pairHistory = new Map<string, number[]>();

  const checkRateLimit = (senderId: string, targetId: string, record = true): string | null => {
    const key = `${senderId}->${targetId}`;
    const cutoff = now() - RATE_LIMIT_WINDOW_MS;
    const recent = (pairHistory.get(key) ?? []).filter(t => t > cutoff);
    if (recent.length >= RATE_LIMIT_MAX) {
      return `Rate limit reached: at most ${RATE_LIMIT_MAX} messages per 5 minutes to chat ${targetId}. Wait before messaging again.`;
    }
    if (record) {
      recent.push(now());
      pairHistory.set(key, recent);
    }
    return null;
  };

  const describeSession = (s: Session) => {
    const recent = deps.getRecentMessages(s.id, 6);
    const running = deps.isRunning(s.id);
    const activeAt = lastActivityMs(s, recent);
    const idleMs = running ? 0 : Math.max(0, now() - activeAt);
    const idleMinutes = running ? 0 : Math.floor(idleMs / 60_000);
    const lastUserMsg = [...recent].reverse().find(m => m.type === 'user');
    const lastAssistantMsg = [...recent].reverse().find(m => m.type === 'assistant');
    const modelId = normalizeModelId(s.model);
    return {
      id: s.id,
      title: s.title,
      repo: s.github_repo ?? null,
      gitBranch: readBranch(workspaceOf(s)),
      model: getModelConfig(modelId)?.name ?? modelId,
      status: running ? 'running' as const : 'idle' as const,
      idleMinutes,
      canMessage: running || idleMs < IDLE_WAKE_LIMIT_MS,
      lastUser: lastUserMsg ? summarizeMessageContent('user', lastUserMsg.content, 220) : '',
      lastAssistant: lastAssistantMsg ? summarizeMessageContent('assistant', lastAssistantMsg.content, 320) : '',
    };
  };

  const callTool = async (
    callerId: string,
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ text: string; isError?: boolean }> => {
    if (name === 'list_chats') {
      const activeOnly = args.activeOnly === true;
      const repoFilter = typeof args.repo === 'string' && args.repo.trim() ? args.repo.trim().toLowerCase() : null;
      const limit = Math.min(50, Math.max(1, Number(args.limit) || 20));

      const byId = new Map<string, Session>();
      for (const sid of deps.getRunningSessionIds()) {
        const s = deps.getSession(sid);
        if (s && !s.deleted_at) byId.set(s.id, s);
      }
      for (const s of deps.getRecentSessions(Math.max(limit + 10, 40))) {
        if (!s.deleted_at && !byId.has(s.id)) byId.set(s.id, s);
      }

      const selfSession = deps.getSession(callerId);
      const self = selfSession
        ? {
            id: selfSession.id,
            title: selfSession.title,
            repo: selfSession.github_repo ?? null,
            gitBranch: readBranch(workspaceOf(selfSession)),
          }
        : { id: callerId, title: 'Unknown', repo: null, gitBranch: null };

      const peers = [...byId.values()]
        .filter(s => s.id !== callerId)
        .filter(s => !repoFilter || (s.github_repo ?? '').toLowerCase().includes(repoFilter))
        .map(describeSession)
        .filter(item => !activeOnly || item.canMessage)
        .sort((a, b) => Number(b.status === 'running') - Number(a.status === 'running') || a.idleMinutes - b.idleMinutes)
        .slice(0, limit);

      return { text: JSON.stringify({ self, chats: peers }, null, 2) };
    }

    if (name === 'read_chat') {
      const chatId = typeof args.chatId === 'string' ? args.chatId.trim() : '';
      if (!chatId) return { text: 'chatId is required.', isError: true };
      const target = deps.getSession(chatId);
      if (!target || target.deleted_at) return { text: `Chat ${chatId} not found.`, isError: true };
      const lastN = Math.min(20, Math.max(1, Number(args.lastN) || 6));
      const recent = deps.getRecentMessages(target.id, lastN);
      const info = describeSession(target);
      const messages = recent.map(m => ({
        role: m.type,
        at: m.timestamp,
        text: summarizeMessageContent(m.type, m.content, 1200),
      }));
      return {
        text: JSON.stringify({
          id: info.id,
          title: info.title,
          repo: info.repo,
          gitBranch: info.gitBranch,
          model: info.model,
          status: info.status,
          idleMinutes: info.idleMinutes,
          canMessage: info.canMessage,
          messages,
        }, null, 2),
      };
    }

    if (name === 'message_chat') {
      const chatId = typeof args.chatId === 'string' ? args.chatId.trim() : '';
      const message = typeof args.message === 'string' ? args.message.trim() : '';
      const wakeIfIdle = args.wakeIfIdle !== false;

      if (!chatId) return { text: 'chatId is required.', isError: true };
      if (!message) return { text: 'message is required.', isError: true };
      if (message.length > MAX_MESSAGE_CHARS) {
        return { text: `message must be at most ${MAX_MESSAGE_CHARS} characters.`, isError: true };
      }
      if (chatId === callerId) return { text: 'Cannot message your own chat.', isError: true };

      const target = deps.getSession(chatId);
      if (!target || target.deleted_at) return { text: `Chat ${chatId} not found.`, isError: true };

      const sender = deps.getSession(callerId);
      const senderTitle = sender?.title ?? 'Peer Chat';
      const senderRepo = sender?.github_repo ?? 'none';
      const senderBranch = readBranch(sender ? workspaceOf(sender) : undefined) ?? 'unknown';
      const targetBranch = readBranch(workspaceOf(target));

      const formatted = [
        `[Message from peer chat ${callerId} | title: "${senderTitle}" | repo: ${senderRepo} | branch: ${senderBranch}]`,
        message,
        '',
        `(To reply, use agentic_chats.message_chat with chatId="${callerId}". Reply only if coordination requires a response; do not send pure acknowledgements.)`,
      ].join('\n');

      const running = deps.isRunning(target.id);
      if (running) {
        const limited = checkRateLimit(callerId, target.id, false);
        if (limited) return { text: limited, isError: true };
        try {
          await deps.steerRunning(target, formatted);
          checkRateLimit(callerId, target.id, true);
          return {
            text: JSON.stringify({
              delivered: true,
              mode: 'steered_mid_turn',
              targetId: target.id,
              targetTitle: target.title,
              targetGitBranch: targetBranch,
            }),
          };
        } catch (error) {
          return { text: error instanceof Error ? error.message : 'Failed to steer running chat.', isError: true };
        }
      }

      if (!wakeIfIdle) {
        return {
          text: `Chat ${target.id} ("${target.title}") is currently idle and wakeIfIdle is false.`,
          isError: true,
        };
      }

      const recent = deps.getRecentMessages(target.id, 4);
      const idleMs = Math.max(0, now() - lastActivityMs(target, recent));
      const idleMinutes = Math.floor(idleMs / 60_000);
      if (idleMs >= IDLE_WAKE_LIMIT_MS) {
        return {
          text: `Chat ${target.id} ("${target.title}") has been idle for ${idleMinutes} minutes (limit is 60 minutes); refusing to wake stale chats.`,
          isError: true,
        };
      }

      const limited = checkRateLimit(callerId, target.id);
      if (limited) return { text: limited, isError: true };

      try {
        await deps.wakeIdle(target, formatted);
        return {
          text: JSON.stringify({
            delivered: true,
            mode: 'woke_idle_chat',
            idleMinutes,
            targetId: target.id,
            targetTitle: target.title,
            targetGitBranch: targetBranch,
          }),
        };
      } catch (error) {
        return { text: error instanceof Error ? error.message : 'Failed to wake idle chat.', isError: true };
      }
    }

    return { text: `Unknown tool: ${name}`, isError: true };
  };

  return async function handleMcpRequest(req: Request): Promise<Response> {
    const auth = req.headers.get('authorization') ?? '';
    const expected = `Bearer ${deps.token}`;
    if (!constantTimeEquals(auth, expected)) {
      return Response.json({ error: 'Unauthorized' }, { status: 401 });
    }
    if (req.method !== 'POST') {
      return new Response(null, { status: 405, headers: { Allow: 'POST' } });
    }

    const callerId = req.headers.get('x-agentic-session-id')?.trim() ?? '';
    let body: { id?: string | number; method?: string; params?: Record<string, unknown> };
    try {
      body = await req.json();
    } catch {
      return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, { status: 400 });
    }

    // Notifications (no id) get 202 Accepted per MCP Streamable HTTP spec.
    if (body.id === undefined) return new Response(null, { status: 202 });

    switch (body.method) {
      case 'initialize':
        return Response.json({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            protocolVersion: typeof body.params?.protocolVersion === 'string' ? body.params.protocolVersion : '2025-03-26',
            capabilities: { tools: {} },
            serverInfo: { name: 'agentic_chats', version: '1.0.0' },
          },
        });
      case 'tools/list':
        return Response.json({ jsonrpc: '2.0', id: body.id, result: { tools: MCP_TOOLS } });
      case 'tools/call': {
        const toolName = typeof body.params?.name === 'string' ? body.params.name : '';
        const toolArgs = (body.params?.arguments && typeof body.params.arguments === 'object' ? body.params.arguments : {}) as Record<string, unknown>;
        const result = await callTool(callerId, toolName, toolArgs);
        return Response.json({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            content: [{ type: 'text', text: result.text }],
            ...(result.isError ? { isError: true } : {}),
          },
        });
      }
      case 'resources/list':
        return Response.json({ jsonrpc: '2.0', id: body.id, result: { resources: [] } });
      case 'resources/templates/list':
        return Response.json({ jsonrpc: '2.0', id: body.id, result: { resourceTemplates: [] } });
      case 'prompts/list':
        return Response.json({ jsonrpc: '2.0', id: body.id, result: { prompts: [] } });
      case 'ping':
        return Response.json({ jsonrpc: '2.0', id: body.id, result: {} });
      default:
        return Response.json({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'Method not found' } });
    }
  };
}

let cachedHandler: ((req: Request) => Promise<Response>) | null = null;
let cachedQueries: Map<string, unknown> | null = null;

/** Handle POST /api/mcp/chats for Agentic's built-in inter-chat coordination MCP server. */
export async function handleChatBridgeMcpRoute(
  req: Request,
  url: URL,
  activeQueries: Map<string, unknown>,
  runtime: {
    isChatSubmitting: (id: string) => boolean;
    triggerInternalChatTurn: (sessionId: string, content: string, queries: Map<string, unknown>) => Promise<void>;
  },
): Promise<Response | undefined> {
  if (url.pathname !== '/api/mcp/chats') return;
  if (!cachedHandler || cachedQueries !== activeQueries) {
    cachedQueries = activeQueries;
    cachedHandler = createChatBridgeHandler({
      token: CHAT_BRIDGE_TOKEN,
      getSession: id => sessionDb.getSession(id),
      getRecentSessions: limit => sessionDb.getRecentSessions(limit),
      getRecentMessages: (id, limit) => sessionDb.getRecentSessionMessages(id, limit),
      getRunningSessionIds: () => {
        const ids = new Set<string>(sessionStreamManager.getActiveSessionIds());
        for (const s of sessionDb.getRecentSessions(50)) {
          if (codexSessions.isActive(s.id) || geminiSessions.isActive(s.id) || runtime.isChatSubmitting(s.id)) {
            ids.add(s.id);
          }
        }
        return [...ids];
      },
      isRunning: id =>
        sessionStreamManager.isGenerating(id)
        || codexSessions.isActive(id)
        || geminiSessions.isActive(id)
        || runtime.isChatSubmitting(id),
      steerRunning: async (target, formattedMessage) => {
        const provider = MODEL_MAP[normalizeModelId(target.model)]?.provider;
        const persistAndBroadcast = () => {
          const message = sessionDb.addMessage(target.id, 'user', formattedMessage);
          sessionStreamManager.safeSend(target.id, JSON.stringify({ type: 'session_message', sessionId: target.id, message }));
        };
        if (provider === 'gemini') {
          if (!geminiSessions.isActive(target.id) || !geminiSessions.activeTurnId(target.id)) {
            throw new Error('Target Gemini chat is still starting its turn; retry message_chat shortly.');
          }
          geminiSessions.steer(target.id, formattedMessage, [], { onDelivered: persistAndBroadcast });
          return;
        }
        if (provider === 'codex') {
          if (!codexSessions.isActive(target.id) || !codexSessions.activeTurnId(target.id)) {
            throw new Error('Target Codex chat is still starting its turn; retry message_chat shortly.');
          }
          await codexSessions.steer(target.id, formattedMessage, [], persistAndBroadcast);
          return;
        }
        if (sessionStreamManager.isGenerating(target.id)) {
          const signal = sessionStreamManager.getAbortController(target.id)?.signal;
          if (!signal || signal.aborted) throw new Error('Target chat is stopping.');
          sessionStreamManager.queueInput(target.id, formattedMessage, randomUUID(), { stored: formattedMessage });
          return;
        }
        throw new Error('Target chat is no longer mid-turn; retry message_chat.');
      },
      wakeIdle: async (target, formattedMessage) => {
        // Fire in background so the sender's MCP tool call returns immediately instead of blocking.
        void runtime.triggerInternalChatTurn(target.id, formattedMessage, activeQueries).catch(err => {
          console.error(`❌ Failed to wake idle chat ${target.id.substring(0, 8)}:`, err);
        });
      },
    });
  }
  return cachedHandler(req);
}
