import { createHash, timingSafeEqual } from "node:crypto";
import { chmod, lstat, mkdir, unlink } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { isIPv4, isIPv6, type AddressInfo } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { computeReadyTaskIds, resumePausedRun, validateAcyclic } from "@baton/core";
import {
  buildErrorPayload,
  type AgentRef,
  type OrchEvent,
  type RunState,
} from "@baton/protocol";
import { processMergeQueueForRun } from "../engine-dispatch.js";
import {
  pruneStalePauseOutboxNotices,
  type OrchestratorEngine,
} from "../engine.js";
import { assertSafeBindHost } from "./mcp-auth.js";

export interface ResolvedIpcSocketPaths {
  primary: string;
  legacy: string;
}

export function resolveIpcSocketPaths(
  options: { homeDir?: string } = {},
): ResolvedIpcSocketPaths {
  const home = options.homeDir ?? homedir();
  return {
    primary: path.join(home, ".local/share/baton/baton.sock"),
    legacy: path.join(home, ".local/share/orchestrator/orch.sock"),
  };
}

export const DEFAULT_IPC_SOCKET = resolveIpcSocketPaths().primary;
export const LEGACY_IPC_SOCKET = resolveIpcSocketPaths().legacy;
export const IPC_TOKEN_ENV = "ORCH_IPC_TOKEN";
const MAX_BODY_BYTES = 64 * 1024;

export interface HttpIpcStartOptions {
  socketPath?: string;
  host?: string;
  port?: number;
  allowPublicBind?: boolean;
  heartbeatMs?: number;
  /**
   * Shared secret required for any non-loopback TCP bind (RFC1918 / 100.64).
   * If omitted, `ORCH_IPC_TOKEN` is used; when neither is configured a
   * non-loopback TCP bind refuses to start.
   */
  ipcToken?: string;
}
export interface HttpIpcHandle {
  transport: "unix" | "http";
  endpoint: string;
  socketPath?: string;
  url?: string;
  close: () => Promise<void>;
}
type Json = Record<string, unknown>;
interface BodyResult { ok: boolean; value: Json; message?: string; }
interface Reply { status: number; body: Json; }

const expandHome = (input: string): string =>
  input === "~" ? homedir() : input.startsWith("~/") ? path.join(homedir(), input.slice(2)) : input;
const stringField = (body: Json, key: string): string | undefined => {
  const value = body[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
};
const sendJson = (res: ServerResponse, status: number, body: unknown, allow?: string): void => {
  if (res.writableEnded) return;
  const headers: Record<string, string> = { "content-type": "application/json; charset=utf-8" };
  if (allow) headers.allow = allow;
  res.writeHead(status, headers);
  res.end(JSON.stringify(body));
};
const sendError = (
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
  details?: Record<string, unknown>,
  remediation?: { hint?: unknown; nextSteps?: unknown },
  allow?: string,
): void => {
  sendJson(
    res,
    status,
    buildErrorPayload({
      code,
      message,
      details,
      hint: remediation?.hint,
      nextSteps: remediation?.nextSteps,
    }),
    allow,
  );
};
const methodNotAllowed = (res: ServerResponse, allow: string): void => {
  sendError(res, 405, "ERR_METHOD_NOT_ALLOWED", "method not allowed", { allow }, {
    hint: "HTTP method not allowed for this route; use the advertised Allow methods.",
    nextSteps: [
      `Retry with the allowed method (${allow}) for this path.`,
      "Do not resend the same unsupported method unchanged.",
    ],
  }, allow);
};
const readJsonBody = async (req: IncomingMessage): Promise<BodyResult> => {
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buf.length;
      if (bytes > MAX_BODY_BYTES) {
        return { ok: false, value: {}, message: `request body exceeds ${MAX_BODY_BYTES} bytes` };
      }
      chunks.push(buf);
    }
  } catch {
    return { ok: false, value: {}, message: "failed to read request body" };
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return { ok: true, value: {} };
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, value: {}, message: "request body must be a JSON object" };
    }
    return { ok: true, value: parsed as Json };
  } catch {
    return { ok: false, value: {}, message: "invalid JSON request body" };
  }
};
const withRun = (run: RunState): Json => ({ ok: true, run, ...run });

const normalizeBindHost = (raw: string): string => {
  let host = raw.trim().toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (host.startsWith("::ffff:")) {
    const mapped = host.slice("::ffff:".length);
    if (isIPv4(mapped)) return mapped;
  }
  return host;
};

const isLoopbackBindHost = (host: string): boolean => {
  const normalized = normalizeBindHost(host);
  if (normalized === "localhost" || normalized.endsWith(".localhost")) return true;
  if (isIPv4(normalized)) return normalized.startsWith("127.");
  if (isIPv6(normalized)) return normalized === "::1" || normalized === "0:0:0:0:0:0:0:1";
  return false;
};

const firstHeader = (value: string | string[] | undefined): string | undefined =>
  Array.isArray(value) ? value[0] : value;

/** Extracts the shared IPC token from `Authorization: Bearer` or `x-ipc-token`. */
const requestIpcToken = (req: IncomingMessage): string | undefined => {
  const authorization = firstHeader(req.headers.authorization);
  if (typeof authorization === "string" && authorization.trim().length > 0) {
    const match = /^Bearer\s+([^\s]+)$/i.exec(authorization.trim());
    return match?.[1];
  }
  const rawToken = firstHeader(req.headers["x-ipc-token"]);
  if (typeof rawToken === "string" && rawToken.trim().length > 0) return rawToken.trim();
  return undefined;
};

const digestIpcToken = (token: string): Buffer =>
  createHash("sha256").update(token, "utf8").digest();

/** Constant-time comparison over fixed-size digests (timingSafeEqual). */
const ipcTokenMatches = (provided: string | undefined, expectedDigest: Buffer): boolean => {
  if (provided === undefined || provided.length === 0) return false;
  const providedDigest = digestIpcToken(provided);
  return timingSafeEqual(providedDigest, expectedDigest);
};

export class HttpIpcServer {
  constructor(public readonly engine: OrchestratorEngine) {}

  async start(opts: HttpIpcStartOptions = {}): Promise<HttpIpcHandle> {
    const useHttp = opts.host !== undefined || opts.port !== undefined;
    if (useHttp && opts.socketPath !== undefined) throw new Error("http-ipc: cannot combine socketPath with host/port");
    let requireIpcAuth = false;
    let expectedIpcTokenDigest: Buffer | undefined;
    const server = createServer((req, res) => {
      if (requireIpcAuth) {
        if (!expectedIpcTokenDigest || !ipcTokenMatches(requestIpcToken(req), expectedIpcTokenDigest)) {
          sendError(
            res,
            401,
            "ERR_PERMISSION_DENIED",
            "missing or invalid IPC token",
            undefined,
            {
              hint: "HTTP IPC requires a valid shared token for non-loopback binds; missing or mismatched tokens are rejected.",
              nextSteps: [
                "Send the configured shared IPC token as `Authorization: Bearer <token>` or `x-ipc-token`.",
                "Confirm the server's ipcToken / ORCH_IPC_TOKEN matches the token you send.",
                "Report a blocker if the configured token is unavailable.",
              ],
            },
          );
          return;
        }
      }
      void this.handle(req, res, opts.heartbeatMs ?? 15_000).catch(() => {
        if (!res.headersSent) {
          sendError(res, 500, "ERR_INTERNAL", "internal error", undefined, {
            hint: "Unexpected server failure; identical retry is unlikely to help.",
            nextSteps: [
              "Report a blocker with the HTTP route and runId.",
              "Inspect server logs for the stack trace (stacks are kept out of payloads).",
              "Retry only after fixing the underlying condition.",
            ],
          });
        }
        else if (!res.writableEnded) res.end();
      });
    });
    server.on("clientError", (_error, socket) => socket.destroy());
    const transport: "unix" | "http" = useHttp ? "http" : "unix";
    let endpoint: string;
    let socketPath: string | undefined;
    try {
      if (useHttp) {
        const host = opts.host ?? "127.0.0.1";
        const port = opts.port ?? 0;
        if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`http-ipc: invalid port ${String(opts.port)}`);
        const safe = assertSafeBindHost(host, opts.allowPublicBind === true);
        if (!safe.ok) throw new Error(`http-ipc: refusing bind to ${host}: ${safe.error.code}`);
        // AUD-31: TCP binds are loopback-only by default. Any non-loopback bind
        // (RFC1918 / 100.64 / ULA, or explicit public bind) requires a shared
        // token that every request must present.
        if (!isLoopbackBindHost(host)) {
          const configuredToken = (opts.ipcToken ?? process.env[IPC_TOKEN_ENV])?.trim();
          if (!configuredToken) {
            throw new Error(
              `http-ipc: refusing non-loopback bind to ${host}: ERR_PERMISSION_DENIED (shared ipcToken required)`,
            );
          }
          requireIpcAuth = true;
          expectedIpcTokenDigest = digestIpcToken(configuredToken);
        }
        await this.listen(server, port, host);
        const address = server.address() as AddressInfo | null;
        const actualPort = address && typeof address === "object" ? address.port : port;
        endpoint = `http://${host.includes(":") ? `[${host}]` : host}:${actualPort}`;
      } else {
        const raw = opts.socketPath ?? DEFAULT_IPC_SOCKET;
        if (raw.trim().length === 0) throw new Error("http-ipc: socketPath must not be empty");
        socketPath = path.resolve(expandHome(raw));
        const parentDir = path.dirname(socketPath);
        await mkdir(parentDir, { recursive: true, mode: 0o700 });
        const parentStat = await lstat(parentDir);
        if (!parentStat.isDirectory()) {
          throw new Error(`http-ipc: socket parent directory is invalid: ${parentDir}`);
        }
        try {
          const existing = await lstat(socketPath);
          if (!existing.isSocket()) throw new Error(`http-ipc: refusing to replace non-socket path ${socketPath}`);
          await unlink(socketPath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        await this.listen(server, socketPath);
        await chmod(socketPath, 0o600);
        endpoint = socketPath;
      }
    } catch (error) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (socketPath) await unlink(socketPath).catch(() => undefined);
      throw error;
    }
    let closed = false;
    const close = async (): Promise<void> => {
      if (closed) return;
      closed = true;
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (socketPath) await unlink(socketPath).catch(() => undefined);
    };
    return transport === "unix"
      ? { transport, endpoint, socketPath, close }
      : { transport, endpoint, url: endpoint, close };
  }

  private async listen(server: ReturnType<typeof createServer>, port: number, host: string): Promise<void>;
  private async listen(server: ReturnType<typeof createServer>, socketPath: string): Promise<void>;
  private async listen(server: ReturnType<typeof createServer>, portOrPath: number | string, host?: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        server.off("listening", onListening);
        reject(error);
      };
      const onListening = (): void => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      if (typeof portOrPath === "string") server.listen(portOrPath);
      else server.listen(portOrPath, host);
    });
  }

  private async handle(req: IncomingMessage, res: ServerResponse, heartbeatMs: number): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    let segments: string[];
    try {
      segments = url.pathname.split("/").filter((part) => part.length > 0).map(decodeURIComponent);
    } catch {
      sendError(res, 400, "ERR_INVALID_ARGUMENT", "invalid URL path", { path: url.pathname }, {
        hint: "URL path is malformed; fix percent-encoding and use a valid route.",
        nextSteps: [
          "Use a valid route such as /runs, /runs/<runId>, or /runs/<runId>/<action>.",
          "Fix malformed percent-encoding before retrying.",
          "Do not resend the identical invalid path.",
        ],
      });
      return;
    }
    const method = req.method ?? "GET";
    if (segments.length === 1 && segments[0] === "health") {
      if (method !== "GET") return methodNotAllowed(res, "GET");
      sendJson(res, 200, { ok: true });
      return;
    }
    if (segments[0] !== "runs" || segments.length > 3) {
      sendError(res, 404, "ERR_NOT_FOUND", "route not found", { path: url.pathname }, {
        hint: "Route not found; check the API path before retrying.",
        nextSteps: [
          "Use a supported route: /health, /runs, /runs/<runId>, or /runs/<runId>/{dag,events,pause,resume,merge}.",
          "Retry with the corrected path.",
        ],
      });
      return;
    }
    if (segments.length === 1) {
      if (method !== "GET") return methodNotAllowed(res, "GET");
      const runs = await this.engine.listRuns();
      sendJson(res, 200, { ok: true, runs, count: runs.length });
      return;
    }
    const runId = segments[1]!;
    if (segments.length === 2) {
      if (method !== "GET") return methodNotAllowed(res, "GET");
      const run = await this.engine.getRun(runId);
      if (!run) {
        return sendError(res, 404, "ERR_NOT_FOUND", `run not found: ${runId}`, { runId }, {
          hint: `Run "${runId}" not found; verify runId.`,
          nextSteps: [
            "List existing runs with GET /runs and use an exact runId.",
            "Retry with the corrected runId.",
            "Do not resend the same unknown runId.",
          ],
        });
      }
      sendJson(res, 200, withRun(run));
      return;
    }
    const action = segments[2]!;
    if (method === "GET" && action === "dag") return await this.handleDag(runId, res);
    if (method === "GET" && action === "events") return await this.handleEvents(req, res, runId, url, heartbeatMs);
    if (method === "POST" && action === "pause") return await this.handlePause(req, res, runId);
    if (method === "POST" && action === "resume") return await this.handleResume(req, res, runId);
    if (method === "POST" && action === "merge") return await this.handleMerge(req, res, runId);
    if (action === "dag" || action === "events") return methodNotAllowed(res, "GET");
    if (action === "pause" || action === "resume" || action === "merge") return methodNotAllowed(res, "POST");
    sendError(res, 404, "ERR_NOT_FOUND", "route not found", { path: url.pathname }, {
      hint: "Route not found; check the API path before retrying.",
      nextSteps: [
        "Use a supported route: /health, /runs, /runs/<runId>, or /runs/<runId>/{dag,events,pause,resume,merge}.",
        "Retry with the corrected path.",
      ],
    });
  }

  private async handleDag(runId: string, res: ServerResponse): Promise<void> {
    const state = await this.engine.getRun(runId);
    if (!state) {
      return sendError(res, 404, "ERR_NOT_FOUND", `run not found: ${runId}`, { runId }, {
        hint: `Run "${runId}" not found; verify runId.`,
        nextSteps: [
          "List existing runs with GET /runs and use an exact runId.",
          "Retry with the corrected runId.",
        ],
      });
    }
    const checked = validateAcyclic(state.tasks);
    const nodes = Object.values(state.tasks).map((task) => ({
      id: task.id, role: task.role, status: task.status, kind: task.kind, difficulty: task.difficulty, after: task.after,
    }));
    const edges = Object.values(state.tasks).flatMap((task) => task.after.map((dependency) => ({ from: dependency, to: task.id })));
    sendJson(res, 200, {
      ok: true, runId, status: state.status, tasks: state.tasks, nodes, edges,
      order: checked.ok ? checked.value : [], readyTaskIds: computeReadyTaskIds(state),
    });
  }

  private async handleEvents(
    req: IncomingMessage, res: ServerResponse, runId: string, url: URL, heartbeatMs: number,
  ): Promise<void> {
    const run = await this.engine.getRun(runId);
    if (!run) {
      return sendError(res, 404, "ERR_NOT_FOUND", `run not found: ${runId}`, { runId }, {
        hint: `Run "${runId}" not found; verify runId.`,
        nextSteps: [
          "List existing runs with GET /runs and use an exact runId.",
          "Retry with the corrected runId.",
        ],
      });
    }
    const rawAfter = url.searchParams.get("afterSeq") ?? req.headers["last-event-id"];
    const parsedAfter = typeof rawAfter === "string" ? Number.parseInt(rawAfter, 10) : 0;
    let lastSeq = Number.isFinite(parsedAfter) && parsedAfter > 0 ? parsedAfter : 0;
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.write(`: connected ${runId}\n\n`);
    let closed = false;
    let streaming = false;
    const buffered: OrchEvent[] = [];
    let unsubscribe: (() => void) | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    const cleanup = (): void => {
      if (closed) return;
      closed = true;
      if (heartbeat) clearInterval(heartbeat);
      if (unsubscribe) unsubscribe();
      if (!res.writableEnded) {
        try { res.end(); } catch { /* socket already gone */ }
      }
    };
    res.on("close", cleanup);
    res.on("error", cleanup);
    const writeEvent = (event: OrchEvent): void => {
      if (closed || res.writableEnded || event.seq <= lastSeq) return;
      lastSeq = event.seq;
      try {
        res.write(`id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      } catch {
        cleanup();
      }
    };
    unsubscribe = this.engine.subscribe(runId, (event) => {
      if (closed) return;
      if (!streaming) buffered.push(event);
      else writeEvent(event);
    });
    if (closed) {
      unsubscribe();
      return;
    }
    if (lastSeq > 0) {
      try {
        const history = await this.engine.deps.store.readWalEvents(runId, lastSeq);
        for (const event of history) writeEvent(event);
      } catch {
        // history replay is best-effort; live events still stream
      }
    }
    if (closed) return;
    streaming = true;
    for (const event of buffered.sort((a, b) => a.seq - b.seq)) writeEvent(event);
    buffered.length = 0;
    heartbeat = setInterval(() => {
      if (closed || res.writableEnded) return;
      try { res.write(": keepalive\n\n"); } catch { cleanup(); }
    }, heartbeatMs);
    heartbeat.unref?.();
  }

  private async handlePause(req: IncomingMessage, res: ServerResponse, runId: string): Promise<void> {
    const body = await readJsonBody(req);
    if (!body.ok) {
      return sendError(res, 400, "ERR_INVALID_ARGUMENT", body.message ?? "invalid body", { runId }, {
        hint: "Request body is invalid; fix the JSON body before retrying.",
        nextSteps: [
          "Send a JSON object body (optional { reason, action, targetBranch, requireClean }).",
          "Keep the body within the 64KiB limit and retry once.",
        ],
      });
    }
    const reason = stringField(body.value, "reason") ?? "paused via http-ipc";
    // REV-04: delegate directly to unified engine.pauseRun semantics.
    const paused = await this.engine.pauseRun(runId, reason);
    if (!paused.ok) {
      const status = paused.code === "ERR_NOT_FOUND" ? 404 : 409;
      return sendError(
        res,
        status,
        paused.code ?? "ERR_INVALID_STATE",
        paused.message ?? `cannot pause run ${runId}`,
        { runId },
      );
    }
    sendJson(res, 200, withRun(paused.state!));
  }

  private async handleResume(req: IncomingMessage, res: ServerResponse, runId: string): Promise<void> {
    const body = await readJsonBody(req);
    if (!body.ok) {
      return sendError(res, 400, "ERR_INVALID_ARGUMENT", body.message ?? "invalid body", { runId }, {
        hint: "Request body is invalid; fix the JSON body before retrying.",
        nextSteps: [
          "Send an empty or JSON object body and keep it within 64KiB.",
          "Retry once with the corrected body.",
        ],
      });
    }
    const result: Reply = await this.engine.deps.store.withRunLock(runId, async (): Promise<Reply> => {
      const state = await this.engine.deps.store.loadSnapshot(runId);
      if (!state) {
        return {
          status: 404,
          body: buildErrorPayload({
            code: "ERR_NOT_FOUND",
            message: `run not found: ${runId}`,
            details: { runId },
            hint: `Run "${runId}" not found; verify runId.`,
            nextSteps: [
              "List existing runs with GET /runs and use an exact runId.",
              "Retry with the corrected runId.",
            ],
          }) as unknown as Json,
        };
      }
      const now = this.engine.now();
      const resumed = resumePausedRun(state, this.engine.bootId, now);
      if (!resumed.ok) {
        return {
          status: 409,
          body: buildErrorPayload({
            code: resumed.error.code,
            message: resumed.error.message,
            details: resumed.error.details,
          }) as unknown as Json,
        };
      }
      const pruned = pruneStalePauseOutboxNotices(resumed.value.state, now);
      await this.engine.persistAndEmit(pruned.state, resumed.value.events);
      return { status: 200, body: withRun(pruned.state) };
    });
    if (result.status === 200) {
      try { await this.engine.advanceRun(runId); } catch { /* persisted; next sweep retries dispatch */ }
      const latest = await this.engine.getRun(runId);
      if (latest) result.body = withRun(latest);
    }
    sendJson(res, result.status, result.body);
  }

  private async handleMerge(req: IncomingMessage, res: ServerResponse, runId: string): Promise<void> {
    const body = await readJsonBody(req);
    if (!body.ok) {
      return sendError(res, 400, "ERR_INVALID_ARGUMENT", body.message ?? "invalid body", { runId }, {
        hint: "Request body is invalid; fix the JSON body before retrying.",
        nextSteps: [
          "Send a JSON object body with a supported action (process, status, or deliver).",
          "Keep the body within 64KiB and retry once.",
        ],
      });
    }
    const action = stringField(body.value, "action") ?? "process";
    const run = await this.engine.getRun(runId);
    if (!run) {
      return sendError(res, 404, "ERR_NOT_FOUND", `run not found: ${runId}`, { runId }, {
        hint: `Run "${runId}" not found; verify runId.`,
        nextSteps: [
          "List existing runs with GET /runs and use an exact runId.",
          "Retry with the corrected runId.",
        ],
      });
    }
    if (action === "status") return sendJson(res, 200, { ok: true, run, mergeQueue: run.mergeQueue });
    if (action === "deliver") {
      // AUD-24 shared merge guard: delivery is a mutating merge action and
      // must not run while the run is paused/closed or has unresolved entries.
      if (run.status !== "active") {
        return sendError(res, 409, "ERR_INVALID_STATE", `cannot deliver run in status ${run.status}`, {
          runId,
          status: run.status,
        }, {
          hint: `Run "${runId}" is "${run.status}"; deliver is blocked until it is active.`,
          nextSteps: [
            "Resume the run (POST /runs/<runId>/resume) and wait for it to become active.",
            "Retry deliver only after the run is active.",
            "If closed, create a new run instead of reopening.",
          ],
        });
      }
      const pending = run.mergeQueue.filter((entry) =>
        entry.status === "queued" || entry.status === "merging" || entry.status === "conflict" || entry.status === "smoke_failed" || entry.status === "failed",
      );
      if (pending.length > 0) {
        return sendError(
          res,
          409,
          "ERR_INVALID_STATE",
          `cannot deliver with unresolved merge queue entries: ${pending.map((entry) => `${entry.id}:${entry.status}`).join(", ")}`,
          { runId, entries: pending.map((entry) => `${entry.id}:${entry.status}`) },
          {
            hint: "Merge queue has unresolved entries; deliver cannot proceed until they are resolved.",
            nextSteps: [
              "Inspect merge status with POST /runs/<runId>/merge { action: \"status\" }.",
              "Resolve conflict/smoke_failed/failed entries and re-process the queue.",
              "Retry deliver only after the pending queue is empty.",
            ],
          },
        );
      }
      const targetBranch = stringField(body.value, "targetBranch") ?? run.baseBranch;
      const requireClean = body.value.requireClean !== false;
      const delivered = await this.engine.mergeQueueFor(run.repoRoot).deliverToBranch({
        integrationBranch: run.integrationBranch, targetBranch, requireClean,
      });
      if (!delivered.ok) {
        return sendError(res, 409, "ERR_INVALID_STATE", delivered.error ?? "delivery failed", { runId }, {
          hint: "Delivery failed; fix the reported worktree/branch condition before retrying.",
          nextSteps: [
            "Read the delivery error and inspect target branch/worktree cleanliness.",
            "Resolve the conflict or dirty-state issue, then retry deliver.",
            "Do not resend deliver unchanged.",
          ],
        });
      }
      let updated = run;
      if (delivered.commit) {
        const commit = delivered.commit;
        await this.engine.deps.store.withRunLock(runId, async () => {
          const state = await this.engine.deps.store.loadSnapshot(runId);
          if (!state) return;
          const now = this.engine.now();
          const event: OrchEvent = { seq: state.eventSeq + 1, runId, at: now, type: "merge.delivered", targetBranch, commit };
          updated = { ...state, eventSeq: event.seq, updatedAt: now };
          await this.engine.persistAndEmit(updated, [event]);
        });
      }
      sendJson(res, 200, { ok: true, targetBranch, commit: delivered.commit, run: updated });
      return;
    }
    if (action !== "process") {
      return sendError(res, 400, "ERR_INVALID_ARGUMENT", `unknown merge action: ${action}`, { action }, {
        hint: `Unknown merge action "${action}"; use process, status, or deliver.`,
        nextSteps: [
          "Retry with action \"process\", \"status\", or \"deliver\".",
          "Do not resend the unknown action unchanged.",
        ],
      });
    }
    let processed = 0;
    let previousQueued = "";
    for (let i = 0; i < 32; i++) {
      const current = await this.engine.getRun(runId);
      if (!current) {
        return sendError(res, 404, "ERR_NOT_FOUND", `run not found: ${runId}`, { runId }, {
          hint: `Run "${runId}" not found; verify runId.`,
          nextSteps: [
            "List existing runs with GET /runs and use an exact runId.",
            "Retry with the corrected runId.",
          ],
        });
      }
      if (current.status !== "active") {
        return sendError(res, 409, "ERR_INVALID_STATE", `cannot process merge queue in run status ${current.status}`, {
          runId,
          status: current.status,
        }, {
          hint: `Run "${runId}" is "${current.status}"; processing merge is blocked until active.`,
          nextSteps: [
            "Resume the run and wait for active status.",
            "Retry merge processing only when active.",
          ],
        });
      }
      const queued = current.mergeQueue.filter((entry) => entry.status === "queued");
      if (queued.length === 0) break;
      const signature = queued.map((entry) => entry.id).join(",");
      if (signature === previousQueued) break;
      previousQueued = signature;
      await processMergeQueueForRun(this.engine, runId);
      processed += 1;
    }
    const latest = await this.engine.getRun(runId);
    if (!latest) {
      return sendError(res, 404, "ERR_NOT_FOUND", `run not found: ${runId}`, { runId }, {
        hint: `Run "${runId}" not found; verify runId.`,
        nextSteps: [
          "List existing runs with GET /runs and use an exact runId.",
          "Retry with the corrected runId.",
        ],
      });
    }
    sendJson(res, 200, { ok: true, processed, run: latest, mergeQueue: latest.mergeQueue });
  }
}
