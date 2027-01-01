#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { lstat } from "node:fs/promises";
import http from "node:http";
import { homedir } from "node:os";
import path from "node:path";
import { isTerminalRunStatus } from "@baton/protocol";
import { fileURLToPath } from "node:url";
import { FsStore, loadTeamsConfig, migrateLegacyOrchestratorDirs, resumePausedRun } from "@baton/core";
import { teamKey, type RunState, type TeamTopology } from "@baton/protocol";
import { GitExec, KernelVerifier, MergeQueue, WorktreeManager } from "@baton/isolation";
import { AcpHostDriver } from "./drivers/acp-driver.js";
import { MockHostDriver } from "./drivers/mock-driver.js";
import { OrchestratorEngine } from "./engine.js";
import { normalizeMcpHostSettings, type McpHostSettings } from "./mcp-settings.js";
import { ToolRouter } from "./tool-router.js";
import { HttpIpcServer, resolveIpcSocketPaths, type HttpIpcHandle } from "./transport/http-ipc.js";
import { McpServerTransport } from "./transport/mcp-server.js";

const USAGE = `Usage: baton <command> [options] (alias: orch)

Commands:
  serve [--mcp stdio|http] [--host <ip>] [--port <p>] [--ipc <sock|url>]
        [--repo <path>] [--driver mock|acp] [--allow-public-bind]
  status [--ipc <sock|url>] [--repo <path>]
  runs [--ipc <sock|url>] [--repo <path>]
  inspect <runId> [--ipc <sock|url>] [--repo <path>]
  resume <runId> [--ipc <sock|url>] [--repo <path>]
  gc-worktrees [--repo <path>]

Options:
  --ipc <sock|url>   Unix socket path or loopback HTTP URL (default: ~/.local/share/baton/baton.sock; fallback: ~/.local/share/orchestrator/orch.sock)
  --repo <path>      Repository root (default: current directory)
`;
interface CliOptions {
  positionals: string[];
  mcp?: "stdio" | "http";
  host?: string;
  port?: number;
  ipc?: string;
  repo?: string;
  driver?: "mock" | "acp";
  allowPublicBind?: boolean;
  help?: boolean;
}
type IpcTarget = { kind: "unix" | "http"; endpoint: string };
const expandHome = (input: string): string =>
  input === "~" ? homedir() : input.startsWith("~/") ? path.join(homedir(), input.slice(2)) : input;
const resolveRepoRoot = (repo?: string): string => path.resolve(expandHome(repo ?? process.cwd()));
export const resolveRunsDir = (repoRoot: string): string => {
  const batonRuns = path.join(repoRoot, ".baton", "runs");
  if (existsSync(batonRuns)) return batonRuns;
  const legacyRuns = path.join(repoRoot, ".orchestrator", "runs");
  if (existsSync(legacyRuns)) return legacyRuns;
  return batonRuns;
};
const targetFrom = (raw?: string, homeDir?: string): IpcTarget => {
  const value =
    raw && raw.trim().length > 0
      ? raw.trim()
      : resolveIpcSocketPaths({ homeDir }).primary;
  return /^https?:\/\//i.test(value)
    ? { kind: "http", endpoint: value }
    : { kind: "unix", endpoint: path.resolve(expandHome(value)) };
};
export const candidateTargets = (raw?: string, homeDir?: string): IpcTarget[] => {
  if (raw && raw.trim().length > 0) return [targetFrom(raw, homeDir)];
  const sockets = resolveIpcSocketPaths({ homeDir });
  return [
    { kind: "unix", endpoint: sockets.primary },
    { kind: "unix", endpoint: sockets.legacy },
  ];
};
const summarizeRun = (run: RunState): Record<string, unknown> => ({
  runId: run.runId, teamName: run.teamName, status: run.status, mode: run.mode, gate: run.gate, updatedAt: run.updatedAt,
  tasks: Object.keys(run.tasks).length,
  activeTasks: Object.values(run.tasks).filter((task) => task.status === "doing").length,
  leases: Object.keys(run.leases).length, mergeQueue: run.mergeQueue.length,
});
const countStatuses = (runs: readonly RunState[]): Record<string, number> => {
  const counts: Record<string, number> = { draft: 0, awaiting_brief: 0, active: 0, paused: 0, closed: 0 };
  for (const run of runs) counts[run.status] = (counts[run.status] ?? 0) + 1;
  return counts;
};
const printJson = (value: unknown): void => { process.stdout.write(`${JSON.stringify(value, null, 2)}\n`); };
const writeErr = (message: string): void => { process.stderr.write(`baton: ${message}\n`); };

const parseArgv = (argv: readonly string[]): { ok: true; value: CliOptions } | { ok: false; message: string } => {
  const opts: CliOptions = { positionals: [] };
  const fail = (message: string): { ok: false; message: string } => ({ ok: false, message });
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") { opts.help = true; continue; }
    if (!arg.startsWith("--")) { opts.positionals.push(arg); continue; }
    const eq = arg.indexOf("=");
    const name = eq >= 0 ? arg.slice(0, eq) : arg;
    const inline = eq >= 0 ? arg.slice(eq + 1) : undefined;
    const take = (): string | undefined => {
      if (inline !== undefined) return inline.trim().length > 0 ? inline : undefined;
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) return undefined;
      i += 1;
      return next;
    };
    if (name === "--allow-public-bind") { opts.allowPublicBind = true; continue; }
    if (name === "--mcp") {
      const value = take();
      if (value !== "stdio" && value !== "http") return fail("--mcp requires stdio or http");
      opts.mcp = value; continue;
    }
    if (name === "--host") {
      const value = take();
      if (!value) return fail("--host requires a value");
      opts.host = value; continue;
    }
    if (name === "--port") {
      const value = take();
      const port = value ? Number(value) : NaN;
      if (!value || !Number.isInteger(port) || port < 0 || port > 65535) return fail(`invalid port: ${value ?? ""}`);
      opts.port = port; continue;
    }
    if (name === "--ipc") {
      const value = take();
      if (!value) return fail("--ipc requires a value");
      opts.ipc = value; continue;
    }
    if (name === "--repo") {
      const value = take();
      if (!value) return fail("--repo requires a value");
      opts.repo = value; continue;
    }
    if (name === "--driver") {
      const value = take();
      if (value !== "mock" && value !== "acp") return fail("--driver requires mock or acp");
      opts.driver = value; continue;
    }
    return fail(`unknown option: ${name}`);
  }
  return { ok: true, value: opts };
};

const readAllRuns = async (store: FsStore): Promise<RunState[]> => {
  const runs: RunState[] = [];
  for (const id of await store.listRunIds()) {
    const run = await store.loadSnapshot(id);
    if (run) runs.push(run);
  }
  return runs;
};

const ipcRequest = async (target: IpcTarget, method: string, route: string, body?: unknown): Promise<{ status: number; data: unknown }> => {
  return await new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const headers: Record<string, string> = { accept: "application/json" };
    if (payload !== undefined) {
      headers["content-type"] = "application/json";
      headers["content-length"] = String(Buffer.byteLength(payload));
    }
    const options: http.RequestOptions = { method, path: route, headers, timeout: 15_000 };
    if (target.kind === "unix") options.socketPath = target.endpoint;
    else {
      const url = new URL(target.endpoint);
      options.hostname = url.hostname;
      options.port = url.port ? Number(url.port) : undefined;
    }
    const req = http.request(options, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let data: unknown = text;
        try { data = text.trim().length > 0 ? JSON.parse(text) : {}; } catch { /* keep raw text */ }
        resolve({ status: res.statusCode ?? 0, data });
      });
    });
    req.on("timeout", () => req.destroy(new Error("IPC request timed out")));
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
};

const tryIpc = async (target: IpcTarget, method: string, route: string, body?: unknown): Promise<{ status: number; data: unknown } | null> => {
  if (target.kind === "unix") {
    try { if (!(await lstat(target.endpoint)).isSocket()) return null; } catch { return null; }
  }
  try { return await ipcRequest(target, method, route, body); } catch { return null; }
};

const tryIpcAny = async (
  targets: readonly IpcTarget[],
  method: string,
  route: string,
  body?: unknown,
): Promise<{ target: IpcTarget; response: { status: number; data: unknown } | null }> => {
  for (const target of targets) {
    const response = await tryIpc(target, method, route, body);
    if (response !== null) return { target, response };
  }
  return { target: targets[0]!, response: null };
};
const errorFromResponse = (data: unknown, fallback: string): string => {
  if (data && typeof data === "object" && "message" in data) {
    const message = (data as { message?: unknown }).message;
    if (typeof message === "string" && message.length > 0) return message;
  }
  return typeof data === "string" && data.trim().length > 0 ? data.trim() : fallback;
};
const responseRun = (data: unknown): unknown =>
  data && typeof data === "object" && "run" in data ? (data as { run?: unknown }).run : data;

const resumeOffline = async (store: FsStore, runId: string): Promise<{ ok: true; run: RunState } | { ok: false; message: string }> => {
  return await store.withRunLock(runId, async () => {
    const state = await store.loadSnapshot(runId);
    if (!state) return { ok: false as const, message: `run not found: ${runId}` };
    const resumed = resumePausedRun(state, `cli-${randomUUID()}`, Date.now());
    if (!resumed.ok) return { ok: false as const, message: `${resumed.error.code}: ${resumed.error.message}` };
    await store.saveSnapshotAtomic(resumed.value.state);
    await store.appendWalEvents(runId, resumed.value.events);
    return { ok: true as const, run: resumed.value.state };
  });
};

const activeWorktreeLeaseStatuses = new Set([
  "active",
  "waiting_dependency",
  "stalled",
  "host_offline",
]);

/**
 * Best-effort legacy `.orchestrator` -> `.baton` migration on CLI startup.
 * Fault-isolated: any migration error (or snapshot read failure) is swallowed
 * so CLI startup never blocks.
 */
const migrateLegacyDirsOnCliStartup = async (repoRoot: string): Promise<void> => {
  const cliMigrationLogger = {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };
  try {
    const activeWorktreePaths = new Set<string>();
    for (const runsDir of [
      path.join(repoRoot, ".baton", "runs"),
      path.join(repoRoot, ".orchestrator", "runs"),
    ]) {
      if (!existsSync(runsDir)) continue;
      try {
        const existingStore = new FsStore(runsDir);
        for (const id of await existingStore.listRunIds()) {
          const run = await existingStore.loadSnapshot(id);
          if (!run || (run.status !== "active" && run.status !== "paused")) continue;
          for (const lease of Object.values(run.leases)) {
            if (
              lease.worktreePath &&
              activeWorktreeLeaseStatuses.has(lease.status)
            ) {
              activeWorktreePaths.add(lease.worktreePath);
            }
          }
        }
      } catch {
        // A malformed/unreadable legacy store must never block migration or CLI startup.
      }
    }
    await migrateLegacyOrchestratorDirs({
      repoRoot,
      logger: cliMigrationLogger,
      activeWorktreePaths,
    });
  } catch {
    // Legacy directory migration is best-effort; never block CLI startup.
  }
};

const serveCommand = async (opts: CliOptions, repoRoot: string): Promise<number> => {
  const store = new FsStore(resolveRunsDir(repoRoot));
  const git = new GitExec();
  const worktrees = new WorktreeManager(git, repoRoot);
  const verifier = new KernelVerifier(git);
  const mergeQueue = new MergeQueue(git, worktrees, repoRoot);
  const driver = opts.driver === "acp" ? new AcpHostDriver() : new MockHostDriver();
  const mcpHttp = opts.mcp === "http";
  let mcpHandle: { url: string; close: () => Promise<void> } | undefined;
  const readPluginMcpSettings = async (): Promise<McpHostSettings> => {
    const dataHome = process.env.XDG_DATA_HOME?.trim()
      ? path.resolve(expandHome(process.env.XDG_DATA_HOME.trim()))
      : path.join(homedir(), ".local", "share");
    const filePath = path.join(dataHome, "paseo", "plugin-settings", "baton", "mcp.json");
    try {
      const raw = await readFile(filePath, "utf8");
      const parsed = JSON.parse(raw) as { values?: unknown };
      return normalizeMcpHostSettings(parsed.values);
    } catch {
      return normalizeMcpHostSettings({});
    }
  };
  const resolveMcpSettings = async (): Promise<McpHostSettings> => {
    const base = await readPluginMcpSettings();
    const wildcard = (value: string): boolean =>
      value === "0.0.0.0" || value === "::" || value === "[::]";
    let advertiseHost = opts.host === undefined || wildcard(opts.host)
      ? base.mcpAdvertiseHost
      : opts.host;
    let advertisedPort = opts.port ?? base.mcpPort;
    if (opts.port === 0 && mcpHandle) {
      try {
        const parsed = new URL(mcpHandle.url);
        if (parsed.port) advertisedPort = Number(parsed.port);
      } catch {
        // keep requested/default port when URL cannot be parsed
      }
    }
    return normalizeMcpHostSettings({
      mcpAdvertiseHost: advertiseHost,
      mcpPort: advertisedPort,
      sharedNoteMaxBytes: base.sharedNoteMaxBytes,
      captainKeepaliveIntervalSec: base.captainKeepaliveIntervalSec,
    });
  };
  const loadTeams = async (root: string): Promise<Record<string, TeamTopology>> => {
    const loaded = await loadTeamsConfig();
    for (const error of loaded.errors) writeErr(`teams config: ${error}`);
    const indexed: Record<string, TeamTopology> = {};
    for (const team of loaded.teams) {
      indexed[teamKey(team)] = team;
      if (!(team.name in indexed)) indexed[team.name] = team;
    }
    return indexed;
  };
  const engine = new OrchestratorEngine({
    store,
    driver,
    worktrees,
    verifier,
    mergeQueue,
    loadTeams,
    getMcpSettings: resolveMcpSettings,
  });
  const mcp = new McpServerTransport(
    new ToolRouter(engine),
    engine.mcpAuth,
    store,
    (claims) => engine.validateActiveLease(claims),
  );
  const ipc = new HttpIpcServer(engine);
  let ipcHandle: HttpIpcHandle | undefined;
  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (mcpHandle) await mcpHandle.close().catch(() => undefined);
    if (ipcHandle) await ipcHandle.close().catch(() => undefined);
    await engine.stop().catch(() => undefined);
    const disposable = driver as unknown as { dispose?: () => Promise<void> | void };
    if (typeof disposable.dispose === "function") await Promise.resolve(disposable.dispose()).catch(() => undefined);
  };
  try {
    await engine.start();
    const ipcTarget = targetFrom(opts.ipc);
    if (ipcTarget.kind === "http") {
      const url = new URL(ipcTarget.endpoint);
      ipcHandle = await ipc.start({ host: url.hostname.replace(/^\[|\]$/g, ""), port: url.port ? Number(url.port) : 80 });
    } else ipcHandle = await ipc.start({ socketPath: ipcTarget.endpoint });
    process.stderr.write(`ipc: ${ipcHandle.endpoint}\n`);
    if (opts.mcp === "stdio") {
      await mcp.startStdio();
      process.stderr.write("mcp: stdio\n");
    } else if (opts.mcp === "http") {
      const settings = await resolveMcpSettings();
      const listenHost = opts.host ?? settings.mcpAdvertiseHost;
      const listenPort = opts.port ?? settings.mcpPort;
      mcpHandle = await mcp.startHttp({ host: listenHost, port: listenPort, allowPublicBind: opts.allowPublicBind === true });
      process.stderr.write(`mcp: ${mcpHandle.url}\n`);
    }
  } catch (error) {
    await shutdown();
    throw error;
  }
  await new Promise<void>((resolve) => {
    let finishing = false;
    const onSignal = (): void => {
      if (finishing) return;
      finishing = true;
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      if (opts.mcp === "stdio") { process.stdin.off("end", onSignal); process.stdin.off("close", onSignal); }
      void shutdown().finally(resolve);
    };
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    if (opts.mcp === "stdio") { process.stdin.on("end", onSignal); process.stdin.on("close", onSignal); }
  });
  if (opts.mcp === "stdio") { process.stdin.pause(); process.stdin.unref?.(); }
  return 0;
};

export async function runCli(argv: readonly string[]): Promise<number> {
  const parsed = parseArgv(argv);
  if (!parsed.ok) { writeErr(parsed.message); process.stderr.write(USAGE); return 2; }
  const opts = parsed.value;
  if (opts.help) { process.stdout.write(USAGE); return 0; }
  const command = opts.positionals[0];
  const args = opts.positionals.slice(1);
  if (!command) { process.stderr.write(USAGE); return 2; }
  const noArgs = command === "status" || command === "runs" || command === "gc-worktrees" || command === "serve";
  if (noArgs && args.length > 0) { writeErr(`${command} does not accept positional arguments`); return 2; }
  if ((command === "inspect" || command === "resume") && args.length !== 1) {
    writeErr(`${command} requires exactly one runId`); return 2;
  }
  if (!noArgs && command !== "inspect" && command !== "resume") {
    writeErr(`unknown command: ${command}`); process.stderr.write(USAGE); return 2;
  }
  const repoRoot = resolveRepoRoot(opts.repo);
  await migrateLegacyDirsOnCliStartup(repoRoot);
  const store = new FsStore(resolveRunsDir(repoRoot));
  const targets = candidateTargets(opts.ipc);
  try {
    if (command === "serve") return await serveCommand(opts, repoRoot);
    if (command === "gc-worktrees") {
      const runs = await readAllRuns(store);
      const activeRunIds = new Set(runs.filter((run) => !isTerminalRunStatus(run.status)).map((run) => run.runId));
      const removed = await new WorktreeManager(new GitExec(), repoRoot).gcStaleWorktrees(activeRunIds);
      printJson({ ok: true, activeRunIds: [...activeRunIds].sort(), ...removed });
      return 0;
    }
    if (command === "status" || command === "runs") {
      const { target, response } = await tryIpcAny(targets, "GET", "/runs");
      const ipcOk = response !== null && response.status === 200;
      const runs = ipcOk
        ? ((response!.data as { runs?: RunState[] }).runs ?? [])
        : await readAllRuns(store);
      if (command === "status") {
        printJson({
          connected: ipcOk, endpoint: target.endpoint, transport: target.kind,
          counts: countStatuses(runs), total: runs.length, runs: runs.map(summarizeRun),
        });
      } else printJson({ connected: ipcOk, endpoint: target.endpoint, runs: runs.map(summarizeRun) });
      return 0;
    }
    const runId = args[0]!;
    if (command === "inspect") {
      const { response } = await tryIpcAny(targets, "GET", `/runs/${encodeURIComponent(runId)}`);
      if (response !== null) {
        if (response.status !== 200) {
          writeErr(errorFromResponse(response.data, `inspect failed (HTTP ${response.status})`)); return 1;
        }
        printJson({ ok: true, run: responseRun(response.data) });
        return 0;
      }
      const run = await store.loadSnapshot(runId);
      if (!run) { writeErr(`run not found: ${runId}`); return 1; }
      printJson({ ok: true, run });
      return 0;
    }
    const { response } = await tryIpcAny(targets, "POST", `/runs/${encodeURIComponent(runId)}/resume`, {});
    if (response !== null) {
      if (response.status !== 200) {
        writeErr(errorFromResponse(response.data, `resume failed (HTTP ${response.status})`)); return 1;
      }
      printJson({ ok: true, run: responseRun(response.data) });
      return 0;
    }
    const resumed = await resumeOffline(store, runId);
    if (!resumed.ok) { writeErr(resumed.message); return 1; }
    printJson({ ok: true, run: resumed.run });
    return 0;
  } catch (error) {
    writeErr(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

const invoked = process.argv[1];
if (invoked) {
  try {
    const self = fileURLToPath(import.meta.url);
    let isMain = false;
    try { isMain = realpathSync(invoked) === realpathSync(self); }
    catch { isMain = path.resolve(invoked) === path.resolve(self); }
    if (isMain) {
      runCli(process.argv.slice(2)).then(
        (code) => { process.exitCode = code; },
        (error: unknown) => { writeErr(error instanceof Error ? error.message : String(error)); process.exitCode = 1; },
      );
    }
  } catch {
    // import.meta.url unavailable in unusual CJS wrappers; leave programmatic use only
  }
}
