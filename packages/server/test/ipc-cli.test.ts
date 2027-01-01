import { execFile as execFileCb } from "node:child_process";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { FsStore, addTasksToRun } from "@baton/core";
import { GitExec, KernelVerifier, MergeQueue, WorktreeManager } from "@baton/isolation";
import type { AgentRef, OrchEvent } from "@baton/protocol";
import {
  HttpIpcServer,
  MockHostDriver,
  OrchestratorEngine,
  candidateTargets,
  resolveIpcSocketPaths,
  resolveRunsDir,
  runCli,
} from "@baton/server";
import { makeTaskInput, makeTopology } from "../../core/test/fixtures.js";

const execFile = promisify(execFileCb);

async function createTempRepo(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const runGit = async (args: string[]) => {
    await execFile("git", args, {
      cwd: dir,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
    });
  };
  await runGit(["init", "-b", "main"]);
  await runGit(["config", "user.name", "Test"]);
  await runGit(["config", "user.email", "test@orchestrator.local"]);
  await runGit(["config", "commit.gpgsign", "false"]);
  await fs.writeFile(path.join(dir, "README.md"), "# test\n", "utf8");
  await runGit(["add", "-A"]);
  await runGit(["commit", "-m", "init"]);
  return dir;
}

const CAPTAIN_REF: AgentRef = {
  hostId: "local",
  workspaceId: "ws-ipc",
  agentId: "captain-1",
};

function unixGet(socketPath: string, route: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, path: route, method: "GET" }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      res.on("end", () =>
        resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
      );
    });
    req.on("error", reject);
    req.end();
  });
}

async function captureCli(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stderr.write;
  try {
    const code = await runCli(argv);
    return { code, stdout, stderr };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
}

describe("HTTP IPC + SSE + CLI", () => {
  const tempDirs: string[] = [];
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      await closers.pop()!().catch(() => undefined);
    }
    while (tempDirs.length > 0) {
      await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  async function setupEngine() {
    const repoRoot = await createTempRepo("dpo-v3-ipc-");
    tempDirs.push(repoRoot);
    const store = new FsStore(path.join(repoRoot, ".baton", "runs"));
    const git = new GitExec();
    const worktrees = new WorktreeManager(git, repoRoot);
    const verifier = new KernelVerifier(git);
    const mergeQueue = new MergeQueue(git, worktrees, repoRoot);
    const driver = new MockHostDriver();
    const engine = new OrchestratorEngine({
      store,
      driver,
      worktrees,
      verifier,
      mergeQueue,
      sweepIntervalMs: 0,
      loadTeams: async () => ({ "default-dev": makeTopology() }),
    });
    await engine.start();
    closers.push(async () => {
      await engine.stop();
    });
    const run = await engine.createRun({
      runId: "run-ipc-1",
      repoRoot,
      teamName: "default-dev",
      mode: "contract",
      testAuthorExempt: true,
      gate: "risk-gate",
      captainRef: CAPTAIN_REF,
    });
    // Move run to active and add a 2-node DAG (t1 -> t2)
    await store.withRunLock(run.runId, async () => {
      const current = await store.loadSnapshot(run.runId);
      if (!current) return;
      const added = addTasksToRun(
        { ...current, status: "active" },
        [
          makeTaskInput({ id: "t1", title: "Base slice", role: "engineer-1", reviewQuorum: 1 }),
          makeTaskInput({ id: "t2", title: "Dependent slice", role: "engineer-2", after: ["t1"], reviewQuorum: 1 }),
        ],
        engine.now(),
      );
      if (!added.ok) throw new Error(added.error.message);
      await engine.persistAndEmit(added.value.state, added.value.events);
    });
    const ipc = new HttpIpcServer(engine);
    return { repoRoot, store, engine, ipc, runId: run.runId };
  }

  it("serves /health, /runs, /runs/:id/dag, /pause, /resume, /merge over HTTP and refuses public bind", async () => {
    const { ipc, runId } = await setupEngine();

    await expect(ipc.start({ host: "0.0.0.0", port: 0 })).rejects.toThrow(/ERR_PERMISSION_DENIED/);

    const handle = await ipc.start({ host: "127.0.0.1", port: 0, heartbeatMs: 60_000 });
    closers.push(handle.close);
    expect(handle.transport).toBe("http");

    const health = await fetch(`${handle.endpoint}/health`);
    expect(health.status).toBe(200);

    const list = await fetch(`${handle.endpoint}/runs`);
    expect(list.status).toBe(200);
    const listJson = (await list.json()) as { ok: boolean; count: number; runs: Array<{ runId: string }> };
    expect(listJson.ok).toBe(true);
    expect(listJson.count).toBe(1);
    expect(listJson.runs[0]?.runId).toBe(runId);

    const missing = await fetch(`${handle.endpoint}/runs/nope`);
    expect(missing.status).toBe(404);

    // 405 checks
    expect((await fetch(`${handle.endpoint}/runs`, { method: "POST" })).status).toBe(405);
    expect((await fetch(`${handle.endpoint}/runs/${runId}/dag`, { method: "POST" })).status).toBe(405);
    expect((await fetch(`${handle.endpoint}/runs/${runId}/pause`, { method: "GET" })).status).toBe(405);

    // DAG endpoint
    const dagRes = await fetch(`${handle.endpoint}/runs/${runId}/dag`);
    expect(dagRes.status).toBe(200);
    const dagJson = (await dagRes.json()) as {
      ok: boolean;
      nodes: Array<{ id: string }>;
      edges: Array<{ from: string; to: string }>;
      order: string[];
      readyTaskIds: string[];
    };
    expect(dagJson.ok).toBe(true);
    expect(dagJson.nodes.map((n) => n.id).sort()).toEqual(["t1", "t2"]);
    expect(dagJson.edges).toEqual([{ from: "t1", to: "t2" }]);
    expect(dagJson.order).toEqual(["t1", "t2"]);
    expect(dagJson.readyTaskIds).toEqual(["t1"]);

    // Pause active run -> 200; second pause -> 409
    const pause1 = await fetch(`${handle.endpoint}/runs/${runId}/pause`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reason: "operator test" }),
    });
    expect(pause1.status).toBe(200);
    expect(((await pause1.json()) as { status: string }).status).toBe("paused");

    const pause2 = await fetch(`${handle.endpoint}/runs/${runId}/pause`, { method: "POST" });
    expect(pause2.status).toBe(409);

    // Resume paused run -> 200; second resume -> 409
    const resume1 = await fetch(`${handle.endpoint}/runs/${runId}/resume`, { method: "POST" });
    expect(resume1.status).toBe(200);
    expect(((await resume1.json()) as { status: string }).status).toBe("active");

    const resume2 = await fetch(`${handle.endpoint}/runs/${runId}/resume`, { method: "POST" });
    expect(resume2.status).toBe(409);

    // Merge status & unknown action
    const mergeStatus = await fetch(`${handle.endpoint}/runs/${runId}/merge`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "status" }),
    });
    expect(mergeStatus.status).toBe(200);
    expect(((await mergeStatus.json()) as { ok: boolean; mergeQueue: unknown[] }).mergeQueue).toEqual([]);

    const badMerge = await fetch(`${handle.endpoint}/runs/${runId}/merge`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "bogus" }),
    });
    expect(badMerge.status).toBe(400);
  });

  it("streams /runs/:id/events SSE live events, replays afterSeq, and cleans up on disconnect", async () => {
    const { engine, ipc, runId, store } = await setupEngine();
    const handle = await ipc.start({ host: "127.0.0.1", port: 0, heartbeatMs: 60_000 });
    closers.push(handle.close);

    // Open SSE stream
    const ac = new AbortController();
    const res = await fetch(`${handle.endpoint}/runs/${runId}/events`, {
      signal: ac.signal,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();

    const firstChunk = await reader.read();
    expect(decoder.decode(firstChunk.value)).toContain(`: connected ${runId}`);

    // Emit a live event through engine
    let emittedSeq = 0;
    await store.withRunLock(runId, async () => {
      const state = await store.loadSnapshot(runId);
      if (!state) return;
      emittedSeq = state.eventSeq + 1;
      const ev: OrchEvent = {
        seq: emittedSeq,
        runId,
        at: engine.now(),
        type: "run.mode_changed",
        from: "contract",
        to: "team",
      };
      await engine.persistAndEmit({ ...state, mode: "team", eventSeq: emittedSeq }, [ev]);
    });

    const eventChunk = await reader.read();
    const text = decoder.decode(eventChunk.value);
    expect(text).toContain(`id: ${emittedSeq}`);
    expect(text).toContain("event: run.mode_changed");
    expect(text).toContain('"to":"team"');

    // Disconnect and verify listener cleanup (no throw when emitting afterwards)
    ac.abort();
    await reader.cancel().catch(() => undefined);
    await new Promise((r) => setTimeout(r, 50));

    // Emit another event after disconnect
    let seq2 = 0;
    await store.withRunLock(runId, async () => {
      const state = await store.loadSnapshot(runId);
      if (!state) return;
      seq2 = state.eventSeq + 1;
      const ev: OrchEvent = {
        seq: seq2,
        runId,
        at: engine.now(),
        type: "run.mode_changed",
        from: "team",
        to: "contract",
      };
      await engine.persistAndEmit({ ...state, mode: "contract", eventSeq: seq2 }, [ev]);
    });

    // Reconnect with afterSeq -> replays seq2 from WAL
    const ac2 = new AbortController();
    const res2 = await fetch(`${handle.endpoint}/runs/${runId}/events?afterSeq=${emittedSeq}`, {
      signal: ac2.signal,
    });
    const reader2 = res2.body!.getReader();
    let collected = "";
    const deadline = Date.now() + 2000;
    while (!collected.includes(`id: ${seq2}`) && Date.now() < deadline) {
      const next = await reader2.read();
      if (next.done) break;
      collected += decoder.decode(next.value);
    }
    ac2.abort();
    await reader2.cancel().catch(() => undefined);
    expect(collected).toContain(`id: ${seq2}`);
    expect(collected).toContain('"to":"contract"');
  });

  it("supports Unix socket transport with 0600 permissions", async () => {
    const { ipc, repoRoot } = await setupEngine();
    const sockPath = path.join(repoRoot, "tmp-ipc", "orch.sock");
    const handle = await ipc.start({ socketPath: sockPath });
    closers.push(handle.close);

    expect(handle.transport).toBe("unix");
    const stat = await fs.stat(sockPath);
    expect(stat.mode & 0o777).toBe(0o600);

    const res = await unixGet(sockPath, "/runs");
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ ok: true, count: 1 });
  });

  it("executes CLI arg parsing & subcommands (online IPC, offline store, gc-worktrees, built dist bin)", async () => {
    const { repoRoot, ipc, runId } = await setupEngine();
    const handle = await ipc.start({ host: "127.0.0.1", port: 0, heartbeatMs: 60_000 });
    closers.push(handle.close);

    // --help
    const help = await captureCli(["--help"]);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("Usage: baton");
    expect(help.stdout).toContain("alias: orch");
    expect(help.stdout).toContain(".local/share/baton/baton.sock");
    expect(help.stdout).toContain(".local/share/orchestrator/orch.sock");

    // Validation errors -> exit 2
    expect((await captureCli([])).code).toBe(2);
    expect((await captureCli(["--unknown"])).code).toBe(2);
    expect((await captureCli(["--mcp", "websocket"])).code).toBe(2);
    expect((await captureCli(["--port", "99999"])).code).toBe(2);
    expect((await captureCli(["bogus-cmd"])).code).toBe(2);
    expect((await captureCli(["inspect"])).code).toBe(2);
    expect((await captureCli(["status", "extra"])).code).toBe(2);

    // Online status / runs / inspect via HTTP IPC
    const stOnline = await captureCli(["status", "--ipc", handle.endpoint, "--repo", repoRoot]);
    expect(stOnline.code).toBe(0);
    const stJson = JSON.parse(stOnline.stdout) as { connected: boolean; total: number };
    expect(stJson.connected).toBe(true);
    expect(stJson.total).toBe(1);

    const runsOnline = await captureCli(["runs", "--ipc", handle.endpoint, "--repo", repoRoot]);
    expect(runsOnline.code).toBe(0);
    expect(JSON.parse(runsOnline.stdout)).toMatchObject({ connected: true });

    const inspectOnline = await captureCli(["inspect", runId, "--ipc", handle.endpoint, "--repo", repoRoot]);
    expect(inspectOnline.code).toBe(0);
    expect(JSON.parse(inspectOnline.stdout)).toMatchObject({ ok: true, run: { runId } });

    // Offline fallback via missing socket path
    const missingSock = path.join(repoRoot, "no-such.sock");
    const stOffline = await captureCli(["status", "--ipc", missingSock, "--repo", repoRoot]);
    expect(stOffline.code).toBe(0);
    expect(JSON.parse(stOffline.stdout)).toMatchObject({ connected: false, total: 1 });

    // Pause then resume via CLI (online)
    await fetch(`${handle.endpoint}/runs/${runId}/pause`, { method: "POST" });
    const resumeOnline = await captureCli(["resume", runId, "--ipc", handle.endpoint, "--repo", repoRoot]);
    expect(resumeOnline.code).toBe(0);
    expect(JSON.parse(resumeOnline.stdout)).toMatchObject({ ok: true, run: { status: "active" } });

    // Offline resume on paused run
    await fetch(`${handle.endpoint}/runs/${runId}/pause`, { method: "POST" });
    const resumeOffline = await captureCli(["resume", runId, "--ipc", missingSock, "--repo", repoRoot]);
    expect(resumeOffline.code).toBe(0);
    expect(JSON.parse(resumeOffline.stdout)).toMatchObject({ ok: true, run: { status: "active" } });

    // gc-worktrees
    const gc = await captureCli(["gc-worktrees", "--repo", repoRoot]);
    expect(gc.code).toBe(0);
    expect(JSON.parse(gc.stdout)).toMatchObject({ ok: true, activeRunIds: [runId] });

    // Built dist CLI binary smoke check
    const cliDist = path.resolve(process.cwd(), "packages/server/dist/cli.js");
    const { stdout } = await execFile(process.execPath, [cliDist, "--help"]);
    expect(stdout).toContain("Usage: baton");
  });

  it("resolves .baton/runs > .orchestrator/runs and baton.sock > orch.sock fallback chains", async () => {
    // 1) resolveRunsDir default / legacy fallback / baton precedence
    const repo = await createTempRepo("bt-runs-");
    tempDirs.push(repo);
    const batonRuns = path.join(repo, ".baton", "runs");
    const legacyRuns = path.join(repo, ".orchestrator", "runs");
    expect(resolveRunsDir(repo)).toBe(batonRuns);

    const seedRun = async (runsDir: string, id: string): Promise<void> => {
      const store = new FsStore(runsDir);
      const git = new GitExec();
      const worktrees = new WorktreeManager(git, repo);
      const verifier = new KernelVerifier(git);
      const mergeQueue = new MergeQueue(git, worktrees, repo);
      const engine = new OrchestratorEngine({
        store,
        driver: new MockHostDriver(),
        worktrees,
        verifier,
        mergeQueue,
        sweepIntervalMs: 0,
        loadTeams: async () => ({ "default-dev": makeTopology() }),
        });
      await engine.start();
      try {
        await engine.createRun({
          runId: id,
          repoRoot: repo,
          teamName: "default-dev",
          mode: "contract",
          testAuthorExempt: true,
          gate: "risk-gate",
          captainRef: CAPTAIN_REF,
        });
      } finally {
        await engine.stop();
      }
    };

    await seedRun(legacyRuns, "run-legacy");
    expect(resolveRunsDir(repo)).toBe(legacyRuns);

    const missingSock = path.join(repo, "missing.sock");
    const legacyCli = await captureCli(["status", "--ipc", missingSock, "--repo", repo]);
    expect(legacyCli.code).toBe(0);
    expect(JSON.parse(legacyCli.stdout)).toMatchObject({
      connected: false,
      total: 1,
      runs: [{ runId: "run-legacy" }],
    });

    await seedRun(batonRuns, "run-baton");
    expect(resolveRunsDir(repo)).toBe(batonRuns);

    const batonCli = await captureCli(["status", "--ipc", missingSock, "--repo", repo]);
    expect(batonCli.code).toBe(0);
    expect(JSON.parse(batonCli.stdout)).toMatchObject({
      connected: false,
      total: 2,
      runs: expect.arrayContaining([
        expect.objectContaining({ runId: "run-legacy" }),
        expect.objectContaining({ runId: "run-baton" }),
      ]),
    });

    // 2) resolveIpcSocketPaths / candidateTargets with injected homeDir
    const fakeHome = await fs.mkdtemp(path.join(os.tmpdir(), "bt-"));
    tempDirs.push(fakeHome);
    const sockets = resolveIpcSocketPaths({ homeDir: fakeHome });
    expect(sockets.primary).toBe(path.join(fakeHome, ".local/share/baton/baton.sock"));
    expect(sockets.legacy).toBe(path.join(fakeHome, ".local/share/orchestrator/orch.sock"));
    expect(candidateTargets(undefined, fakeHome)).toEqual([
      { kind: "unix", endpoint: sockets.primary },
      { kind: "unix", endpoint: sockets.legacy },
    ]);

    // 3) Live CLI fallback: missing baton.sock -> listening legacy orch.sock, then baton.sock precedence when both listen
    const legacyCtx = await setupEngine();
    const batonCtx = await setupEngine();
    const legacyHandle = await legacyCtx.ipc.start({ socketPath: sockets.legacy, heartbeatMs: 60_000 });
    closers.push(legacyHandle.close);

    const origHome = process.env.HOME;
    try {
      process.env.HOME = fakeHome;

      const fallbackRes = await captureCli(["status", "--repo", repo]);
      expect(fallbackRes.code).toBe(0);
      expect(JSON.parse(fallbackRes.stdout)).toMatchObject({
        connected: true,
        transport: "unix",
        endpoint: sockets.legacy,
        total: 1,
      });

      // Now also start baton.sock and verify primary takes precedence over legacy
      const batonHandle = await batonCtx.ipc.start({ socketPath: sockets.primary, heartbeatMs: 60_000 });
      closers.push(batonHandle.close);

      const primaryRes = await captureCli(["status", "--repo", repo]);
      expect(primaryRes.code).toBe(0);
      expect(JSON.parse(primaryRes.stdout)).toMatchObject({
        connected: true,
        transport: "unix",
        endpoint: sockets.primary,
        total: 1,
      });
    } finally {
      if (origHome === undefined) delete process.env.HOME;
      else process.env.HOME = origHome;
    }
  });
});
