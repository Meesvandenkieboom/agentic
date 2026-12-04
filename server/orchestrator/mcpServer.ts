import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { getModelConfig, normalizeModelId, type ProviderType } from '../../client/config/models';
import {
  normalizeEffortForProvider,
  ORCHESTRATOR_MCP_SERVER_NAME,
  ORCHESTRATOR_TOOL_NAME,
} from '../../shared/orchestrator';
import { sessionDb } from '../database';
import { getRuntimeSessionPaths } from '../sessionWorkspace';
import { sessionStreamManager } from '../sessionStreamManager';
import { orchestratorProgress } from './progressTracker';
import { runCrossProviderSubagent, type RunSubagentRequest, type RunSubagentResult } from './subagentRunner';

export const SUBAGENT_TIMEOUT_MS = 15 * 60_000; // 15 minutes
const MAX_CONCURRENT_SUBAGENTS_PER_SESSION = 4;

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

export interface OrchestratorMcpDependencies {
  getSession: (sessionId: string) => {
    id: string;
    model?: string;
    subagent_model?: string | null;
    subagent_effort?: string | null;
    working_directory: string;
    workspace_path?: string;
    metadata_directory?: string;
  } | null;
  getParentAbortSignal: (sessionId: string) => AbortSignal | undefined;
  runSubagent: (req: RunSubagentRequest) => Promise<RunSubagentResult>;
  timeoutMs?: number;
  maxConcurrentPerSession?: number;
}

class SessionSemaphore {
  private active = new Map<string, number>();
  private queues = new Map<string, Array<() => void>>();

  constructor(private readonly maxPerSession: number) {}

  async acquire(sessionId: string, signal: AbortSignal): Promise<() => void> {
    if (signal.aborted) throw new Error('Subagent cancelled before starting.');
    const count = this.active.get(sessionId) ?? 0;
    if (count < this.maxPerSession) {
      this.active.set(sessionId, count + 1);
      return () => this.release(sessionId);
    }

    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const q = this.queues.get(sessionId);
        if (q) {
          const idx = q.indexOf(grant);
          if (idx >= 0) q.splice(idx, 1);
        }
        reject(new Error('Subagent cancelled while waiting for a concurrency slot.'));
      };
      const grant = () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      };
      signal.addEventListener('abort', onAbort, { once: true });
      let q = this.queues.get(sessionId);
      if (!q) {
        q = [];
        this.queues.set(sessionId, q);
      }
      q.push(grant);
    });

    this.active.set(sessionId, (this.active.get(sessionId) ?? 0) + 1);
    return () => this.release(sessionId);
  }

  private release(sessionId: string): void {
    const count = (this.active.get(sessionId) ?? 1) - 1;
    if (count <= 0) this.active.delete(sessionId);
    else this.active.set(sessionId, count);

    const q = this.queues.get(sessionId);
    const next = q?.shift();
    if (q && q.length === 0) this.queues.delete(sessionId);
    if (next) next();
  }
}

function safeBearerEquals(headerValue: string | undefined, expectedToken: string): boolean {
  if (!headerValue) return false;
  const expected = `Bearer ${expectedToken}`;
  const a = Buffer.from(headerValue);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Localhost-only Streamable HTTP MCP server exposing `run_subagent` to any
 * orchestrator provider (Claude, Codex, Gemini).
 *
 * Uses a dedicated Node `http.Server` on `127.0.0.1:0` with `requestTimeout = 0`
 * so long subagent runs never hit Bun's 255s idle timeout or expose anything on
 * non-loopback interfaces.
 */
export class OrchestratorMcpServer {
  private server: http.Server | null = null;
  private startPromise: Promise<string> | null = null;
  private baseUrl: string | null = null;
  private readonly authToken = randomBytes(32).toString('hex');
  private readonly semaphore: SessionSemaphore;
  private readonly activeRpcControllers = new Map<string, AbortController>();
  private readonly deps: OrchestratorMcpDependencies;

  constructor(deps?: Partial<OrchestratorMcpDependencies>) {
    this.deps = {
      getSession: (id) => sessionDb.getSession(id),
      getParentAbortSignal: (id) => sessionStreamManager.getAbortController(id)?.signal,
      runSubagent: runCrossProviderSubagent,
      timeoutMs: SUBAGENT_TIMEOUT_MS,
      maxConcurrentPerSession: MAX_CONCURRENT_SUBAGENTS_PER_SESSION,
      ...deps,
    };
    this.semaphore = new SessionSemaphore(this.deps.maxConcurrentPerSession ?? MAX_CONCURRENT_SUBAGENTS_PER_SESSION);
  }

  get token(): string {
    return this.authToken;
  }

  async ensureStarted(): Promise<string> {
    if (this.baseUrl) return this.baseUrl;
    if (this.startPromise) return this.startPromise;

    this.startPromise = new Promise<string>((resolve, reject) => {
      const server = http.createServer((req, res) => {
        // Long-running subagents must never hit Bun's default 300s node:http requestTimeout
        req.setTimeout(0);
        res.setTimeout(0);
        void this.handleHttpRequest(req, res);
      });
      server.requestTimeout = 0;
      server.headersTimeout = 60_000;
      server.keepAliveTimeout = 60_000;

      server.once('error', (err) => {
        this.startPromise = null;
        reject(err);
      });
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address() as AddressInfo;
        this.server = server;
        this.baseUrl = `http://127.0.0.1:${addr.port}`;
        console.log(`🧩 Orchestrator MCP server listening on ${this.baseUrl}`);
        resolve(this.baseUrl);
      });
    });

    return this.startPromise;
  }

  async getMcpServerConfig(sessionId: string, orchestratorProvider: ProviderType): Promise<Record<string, unknown>> {
    const base = await this.ensureStarted();
    const url = `${base}/mcp/${encodeURIComponent(sessionId)}`;
    const timeoutMs = (this.deps.timeoutMs ?? SUBAGENT_TIMEOUT_MS) + 30_000;
    const timeoutSec = Math.ceil(timeoutMs / 1000);

    const config: Record<string, unknown> = {
      type: 'http',
      url,
      headers: {
        Authorization: `Bearer ${this.authToken}`,
      },
    };

    if (orchestratorProvider === 'anthropic') {
      // Disable Claude SDK's 60s default / 300s Bun fetch timeout and load tool on turn 1.
      config.timeout = timeoutMs;
      config.alwaysLoad = true;
    } else if (orchestratorProvider === 'codex') {
      config.tool_timeout_sec = timeoutSec;
      config.startup_timeout_sec = 30;
      config.supports_parallel_tool_calls = true;
    }

    return config;
  }

  async shutdown(): Promise<void> {
    for (const controller of this.activeRpcControllers.values()) {
      controller.abort();
    }
    this.activeRpcControllers.clear();

    if (this.server) {
      const srv = this.server;
      this.server = null;
      this.baseUrl = null;
      this.startPromise = null;
      await new Promise<void>(resolve => srv.close(() => resolve()));
    }
  }

  private async handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (!safeBearerEquals(req.headers.authorization, this.authToken)) {
      res.statusCode = 401;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }

    const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const match = parsedUrl.pathname.match(/^\/mcp\/([^/]+)$/);
    if (!match) {
      res.statusCode = 404;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: 'Not found' }));
      return;
    }
    const sessionId = decodeURIComponent(match[1]);

    if (req.method === 'DELETE') {
      res.statusCode = 204;
      res.end();
      return;
    }

    if (req.method !== 'POST') {
      res.statusCode = 405;
      res.setHeader('Allow', 'POST, DELETE');
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: 'Method not allowed' }));
      return;
    }

    let rawBody = '';
    try {
      for await (const chunk of req) rawBody += chunk;
    } catch {
      res.statusCode = 400;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: 'Failed to read body' }));
      return;
    }

    let msg: JsonRpcRequest;
    try {
      msg = JSON.parse(rawBody) as JsonRpcRequest;
    } catch {
      res.statusCode = 400;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }));
      return;
    }

    const sendJson = (payload: Record<string, unknown>, status = 200) => {
      if (res.writableEnded) return;
      res.statusCode = status;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(payload));
    };

    try {
      switch (msg.method) {
        case 'initialize': {
          const protocolVersion =
            typeof msg.params?.protocolVersion === 'string' ? msg.params.protocolVersion : '2025-03-26';
          sendJson({
            jsonrpc: '2.0',
            id: msg.id ?? null,
            result: {
              protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: ORCHESTRATOR_MCP_SERVER_NAME, version: '1.0.0' },
            },
          });
          return;
        }

        case 'notifications/initialized': {
          res.statusCode = 202;
          res.end();
          return;
        }

        case 'notifications/cancelled': {
          const cancelledId = msg.params?.requestId;
          if (cancelledId !== undefined && cancelledId !== null) {
            const key = `${sessionId}:${String(cancelledId)}`;
            this.activeRpcControllers.get(key)?.abort();
          }
          res.statusCode = 202;
          res.end();
          return;
        }

        case 'ping': {
          sendJson({ jsonrpc: '2.0', id: msg.id ?? null, result: {} });
          return;
        }

        case 'resources/list': {
          sendJson({ jsonrpc: '2.0', id: msg.id ?? null, result: { resources: [] } });
          return;
        }

        case 'resources/templates/list': {
          sendJson({ jsonrpc: '2.0', id: msg.id ?? null, result: { resourceTemplates: [] } });
          return;
        }

        case 'prompts/list': {
          sendJson({ jsonrpc: '2.0', id: msg.id ?? null, result: { prompts: [] } });
          return;
        }

        case 'tools/list': {
          sendJson({
            jsonrpc: '2.0',
            id: msg.id ?? null,
            result: {
              tools: [
                {
                  name: ORCHESTRATOR_TOOL_NAME,
                  description:
                    'Delegate a scoped task to the configured subagent model (which may run on a different AI provider with its own thinking level). Call multiple times in one message to run independent subtasks in parallel.',
                  inputSchema: {
                    type: 'object',
                    properties: {
                      role: {
                        type: 'string',
                        description: 'Short role label (e.g. "code-explorer", "code-implementer", "code-reviewer", "test-writer", "debugger").',
                      },
                      description: {
                        type: 'string',
                        description: 'One-line summary of the subtask.',
                      },
                      prompt: {
                        type: 'string',
                        description: 'Complete self-contained instructions, relevant file paths, constraints, and what output to return.',
                      },
                    },
                    required: ['role', 'description', 'prompt'],
                  },
                },
              ],
            },
          });
          return;
        }

        case 'tools/call': {
          const toolName = typeof msg.params?.name === 'string' ? msg.params.name : '';
          if (toolName !== ORCHESTRATOR_TOOL_NAME) {
            sendJson({
              jsonrpc: '2.0',
              id: msg.id ?? null,
              error: { code: -32602, message: `Unknown tool: ${toolName}` },
            });
            return;
          }

          const result = await this.handleRunSubagent(sessionId, msg.id ?? null, msg.params?.arguments, req);
          sendJson({
            jsonrpc: '2.0',
            id: msg.id ?? null,
            result,
          });
          return;
        }

        default: {
          if (msg.id === undefined || msg.id === null) {
            res.statusCode = 202;
            res.end();
            return;
          }
          sendJson({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32601, message: `Method not found: ${msg.method ?? 'unknown'}` },
          });
        }
      }
    } catch (error) {
      sendJson({
        jsonrpc: '2.0',
        id: msg.id ?? null,
        error: {
          code: -32000,
          message: error instanceof Error ? error.message : 'Internal orchestrator error',
        },
      });
    }
  }

  private async handleRunSubagent(
    sessionId: string,
    rpcId: string | number | null,
    rawArgs: unknown,
    req: http.IncomingMessage
  ): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
    const args = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as Record<string, unknown>;
    const role = typeof args.role === 'string' && args.role.trim() ? args.role.trim() : 'Subagent';
    const description = typeof args.description === 'string' ? args.description.trim() : '';
    const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';

    if (!prompt) {
      return {
        content: [{ type: 'text', text: 'Error: `prompt` is required when calling run_subagent.' }],
        isError: true,
      };
    }

    const session = this.deps.getSession(sessionId);
    if (!session) {
      return {
        content: [{ type: 'text', text: 'Error: Parent session no longer exists.' }],
        isError: true,
      };
    }

    if (!session.subagent_model) {
      return {
        content: [{ type: 'text', text: 'Error: No subagent model is configured for this session.' }],
        isError: true,
      };
    }

    const parentSignal = this.deps.getParentAbortSignal(sessionId);
    if (!parentSignal || parentSignal.aborted) {
      return {
        content: [{ type: 'text', text: 'Subagent cancelled: parent turn is no longer active.' }],
        isError: true,
      };
    }

    const subModelCfg = getModelConfig(session.subagent_model);
    if (!subModelCfg) {
      return {
        content: [{ type: 'text', text: `Error: Unknown subagent model "${session.subagent_model}".` }],
        isError: true,
      };
    }

    const parentModelCfg = getModelConfig(normalizeModelId(session.model));
    const parentProvider: ProviderType = parentModelCfg?.provider ?? 'anthropic';
    const effectiveSubEffort = normalizeEffortForProvider(session.subagent_effort, subModelCfg.provider);
    const workingDir = getRuntimeSessionPaths(session).workspace;

    // Combine parent abort, RPC cancel, HTTP socket close, and per-subagent timeout
    const runController = new AbortController();
    const rpcKey = rpcId !== null ? `${sessionId}:${String(rpcId)}` : null;
    if (rpcKey) this.activeRpcControllers.set(rpcKey, runController);

    const onParentAbort = () => runController.abort();
    const onSocketClose = () => {
      if (!req.complete) runController.abort();
    };
    parentSignal.addEventListener('abort', onParentAbort, { once: true });
    req.on('close', onSocketClose);

    const timeoutMs = this.deps.timeoutMs ?? SUBAGENT_TIMEOUT_MS;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      runController.abort();
    }, timeoutMs);

    const progress = orchestratorProgress.beginRun(
      sessionId,
      role,
      description,
      prompt,
      subModelCfg.name,
      effectiveSubEffort
    );

    let release: (() => void) | null = null;
    try {
      release = await this.semaphore.acquire(sessionId, runController.signal);
      if (runController.signal.aborted) {
        progress.setStatus('cancelled');
        return {
          content: [{ type: 'text', text: timedOut ? 'Subagent timed out before starting.' : 'Subagent cancelled.' }],
          isError: true,
        };
      }

      console.log(`🤖 [Orchestrator] Spawning subagent (${role}) on ${subModelCfg.name} [${effectiveSubEffort}] for session ${sessionId.slice(0, 8)}`);

      // Race subagent completion against immediate abort so Codex/Gemini orchestrators
      // finish cancellation rapidly rather than hanging on slow subagent teardown.
      const abortFastPromise = new Promise<never>((_resolve, reject) => {
        const failFast = () => reject(new Error(timedOut ? `Subagent timed out after ${Math.round(timeoutMs / 60000)}m.` : 'Subagent cancelled.'));
        if (runController.signal.aborted) failFast();
        else runController.signal.addEventListener('abort', failFast, { once: true });
      });
      void abortFastPromise.catch(() => {});

      const subagentPromise = this.deps.runSubagent({
        parentSessionId: sessionId,
        parentProvider,
        subagentModelId: subModelCfg.id,
        subagentEffort: effectiveSubEffort,
        workingDir,
        role,
        description,
        prompt,
        signal: runController.signal,
        onNestedTool: (tool) => {
          if (!runController.signal.aborted) {
            progress.addNestedTool(tool);
          }
        },
      });
      void subagentPromise.catch(() => {});

      const result = await Promise.race([subagentPromise, abortFastPromise]);
      progress.setStatus('completed');

      return {
        content: [
          {
            type: 'text',
            text: `[Subagent: ${role} | Model: ${result.modelName} | Thinking: ${result.effort}]\n\n${result.text}`,
          },
        ],
      };
    } catch (error) {
      const cancelled = runController.signal.aborted && !timedOut;
      progress.setStatus(cancelled ? 'cancelled' : 'failed');
      const errMsg = error instanceof Error ? error.message : 'Subagent execution failed';
      console.error(`❌ [Orchestrator] Subagent (${role}) failed for session ${sessionId.slice(0, 8)}:`, errMsg);
      return {
        content: [{ type: 'text', text: `Subagent (${role}) failed: ${errMsg}` }],
        isError: true,
      };
    } finally {
      clearTimeout(timer);
      parentSignal.removeEventListener('abort', onParentAbort);
      req.off('close', onSocketClose);
      if (rpcKey) this.activeRpcControllers.delete(rpcKey);
      release?.();
      progress.cleanup();
    }
  }
}

export const orchestratorMcpServer = new OrchestratorMcpServer();
export const shutdownOrchestratorMcpServer = () => orchestratorMcpServer.shutdown();
