import { execFile as execFileCb } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FsStore, addTasksToRun } from "@baton/core";
import { GitExec, KernelVerifier, MergeQueue, WorktreeManager } from "@baton/isolation";
import type { AgentRef, TeamTopology, WorkspaceTeamConfig } from "@baton/protocol";
import { MockHostDriver, OrchestratorEngine, ToolRouter } from "@baton/server";
import { makeMember, makeRouteProfile, makeTaskInput, makeTopology } from "../../core/test/fixtures.js";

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
  await fs.writeFile(path.join(dir, "README.md"), "# workspace team test\n", "utf8");
  await runGit(["add", "-A"]);
  await runGit(["commit", "-m", "init"]);
  return dir;
}

const CAPTAIN_REF: AgentRef = {
  hostId: "local",
  workspaceId: "ws-team-snap",
  agentId: "ag-cap-1",
};

describe("Workspace team snapshot propagation across engine and tool routers", () => {
  const tempDirs: string[] = [];
  const engines: OrchestratorEngine[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (engines.length > 0) {
      await engines.pop()!.stop().catch(() => undefined);
    }
    while (tempDirs.length > 0) {
      await fs.rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  async function setupEngine(options?: {
    loadTeams?: (repoRoot: string) => Promise<Record<string, TeamTopology>>;
    resolveWorkspaceTeam?: (workspaceId: string) => Promise<WorkspaceTeamConfig | null>;
    routes?: ReturnType<typeof makeRouteProfile>;
  }) {
    const repoRoot = await createTempRepo("dpo-ws-team-srv-");
    tempDirs.push(repoRoot);
    const store = new FsStore(path.join(repoRoot, ".orchestrator", "runs"));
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
      captainDebounceMs: 0,
      loadTeams: options?.loadTeams ?? (async () => ({ "default-dev": makeTopology() })),
      loadRoutes: async () => options?.routes ?? makeRouteProfile(),
      ...(options?.resolveWorkspaceTeam
        ? { resolveWorkspaceTeam: options.resolveWorkspaceTeam }
        : {}),
    });
    engines.push(engine);
    await engine.start();
    const router = new ToolRouter(engine);
    return { repoRoot, store, driver, engine, router };
  }

  it("createRun applies teamTopology defaults, persists snapshot, and respects explicit overrides", async () => {
    let loadTeamsCalled = 0;
    const { repoRoot, store, engine } = await setupEngine({
      loadTeams: async () => {
        loadTeamsCalled += 1;
        return {
          "ws-custom": makeTopology({
            name: "ws-custom",
            defaultMode: "delegation",
            defaultGate: "risk-gate",
            mergeStrategy: "rebase",
            language: "zh",
          }),
        };
      },
    });

    const snapshot = makeTopology({
      name: "ws-custom",
      description: "Snapshot defaults",
      defaultMode: "contract",
      defaultGate: "auto",
      mergeStrategy: "merge",
      language: "en",
    });

    const created = await engine.createRun({
      runId: "run-ws-defaults",
      repoRoot,
      teamName: "ws-custom",
      teamTopology: snapshot,
      captainRef: CAPTAIN_REF,
    });
    expect(created.mode).toBe("contract");
    expect(created.gate).toBe("auto");
    expect(created.mergeStrategy).toBe("merge");
    expect(created.language).toBe("en");
    expect(created.teamTopology).toEqual(snapshot);
    expect(loadTeamsCalled).toBe(0);

    const persisted = await store.loadSnapshot("run-ws-defaults");
    expect(persisted?.teamTopology).toEqual(snapshot);

    const overridden = await engine.createRun({
      runId: "run-ws-override",
      repoRoot,
      teamName: "ws-custom",
      teamTopology: snapshot,
      mode: "team",
      gate: "risk-gate",
      mergeStrategy: "rebase",
      language: "zh",
      captainRef: CAPTAIN_REF,
    });
    expect(overridden.mode).toBe("team");
    expect(overridden.gate).toBe("risk-gate");
    expect(overridden.mergeStrategy).toBe("rebase");
    expect(overridden.language).toBe("zh");
    expect(overridden.teamTopology).toEqual(snapshot);

    // F-04: lockedGate ("auto") is authoritative under delegation even if input.gate is passed.
    for (const requestedGate of ["risk-gate", "brief-confirm"] as const) {
      const locked = await engine.createRun({
        runId: `run-ws-locked-${requestedGate}`,
        repoRoot,
        teamName: "ws-custom",
        teamTopology: snapshot,
        mode: "delegation",
        gate: requestedGate,
        captainRef: CAPTAIN_REF,
      });
      expect(locked.mode).toBe("delegation");
      expect(locked.gate).toBe("auto");
    }
  });

  it("resolveRunTopology prefers state.teamTopology even when loadTeams mutates or throws, and falls back when absent", async () => {
    let globalTeams: Record<string, TeamTopology> = {
      "shared-name": makeTopology({ name: "shared-name", description: "GLOBAL_V1" }),
    };
    let shouldThrow = false;
    const { repoRoot, engine } = await setupEngine({
      loadTeams: async () => {
        if (shouldThrow) throw new Error("global teams unavailable");
        return globalTeams;
      },
    });

    const snap = makeTopology({ name: "shared-name", description: "SNAPSHOT_V1" });
    const withSnap = await engine.createRun({
      runId: "run-resolve-snap",
      repoRoot,
      teamName: "shared-name",
      teamTopology: snap,
      captainRef: CAPTAIN_REF,
    });
    const withoutSnap = await engine.createRun({
      runId: "run-resolve-global",
      repoRoot,
      teamName: "shared-name",
      captainRef: CAPTAIN_REF,
    });

    // Mutate global teams and even make loadTeams throw: snapshot run stays pinned
    globalTeams = {
      "shared-name": makeTopology({ name: "shared-name", description: "GLOBAL_V2" }),
    };
    expect((await engine.resolveRunTopology(withSnap))?.description).toBe("SNAPSHOT_V1");
    expect((await engine.resolveRunTopology(withoutSnap))?.description).toBe("GLOBAL_V2");

    shouldThrow = true;
    expect((await engine.resolveRunTopology(withSnap))?.description).toBe("SNAPSHOT_V1");

    shouldThrow = false;
    globalTeams = {};
    expect(await engine.resolveRunTopology(withoutSnap)).toBeNull();
  });

  it("dispatchReadyTasks and provider_error use state.teamTopology snapshot after global loadTeams changes", async () => {
    let globalTeams: Record<string, TeamTopology> = {
      "ws-snap": makeTopology({
        name: "ws-snap",
        dynamicRoles: [
          {
            pattern: "worker-*",
            tier: "cua",
            upgradeTiers: [],
            maxInstances: 1,
            isolation: "read-only",
            toolPolicy: "read-only",
            instructions: "GLOBAL_STALE_TOKEN",
          },
        ],
      }),
    };

    const { repoRoot, store, driver, engine } = await setupEngine({
      loadTeams: async () => globalTeams,
    });

    const snap = makeTopology({
      name: "ws-snap",
      dynamicRoles: [
        {
          pattern: "worker-*",
          tier: "dev",
          upgradeTiers: ["lead"],
          maxInstances: 2,
          isolation: "read-only",
          toolPolicy: "scoped-writer",
          instructions: "SNAPSHOT_DISPATCH_TOKEN",
        },
      ],
    });

    const run = await engine.createRun({
      runId: "run-dispatch-snap",
      repoRoot,
      teamName: "ws-snap",
      teamTopology: snap,
      mode: "contract",
      gate: "auto",
      captainRef: CAPTAIN_REF,
    });

    // Change global teams completely before dispatch runs
    globalTeams = {};

    await store.withRunLock(run.runId, async () => {
      const latest = (await store.loadSnapshot(run.runId))!;
      const added = addTasksToRun(
        { ...latest, status: "active" },
        [
          makeTaskInput({
            id: "t-disp",
            title: "Snapshot dispatch task",
            kind: "research",
            role: "worker-1",
            isolation: "read-only",
            inScope: [],
            verifyCommands: [],
          }),
        ],
        engine.now(),
      );
      if (!added.ok) throw new Error(added.error.message);
      await engine.persistAndEmit(added.value.state, added.value.events);
    });

    await engine.advanceRun(run.runId);
    const spawnCall = driver.calls.find(
      (call) => call.method === "spawnAgent" && call.spec.role === "worker-1",
    );
    expect(spawnCall).toBeDefined();
    if (spawnCall?.method === "spawnAgent") {
      expect(spawnCall.spec.systemPrompt).toContain("SNAPSHOT_DISPATCH_TOKEN");
      expect(spawnCall.spec.systemPrompt).not.toContain("GLOBAL_STALE_TOKEN");
      expect(spawnCall.spec.endpoint).toMatchObject({
        provider: "byr",
        model: "deepseek-flash",
      });
    }

    // provider_error on a member whose tier has fallbacks must resolve snapshot topology even with loadTeams={}
    const leadRef: AgentRef = { hostId: "local", workspaceId: "ws-team-snap", agentId: "ag-lead-err" };
    await store.withRunLock(run.runId, async () => {
      const latest = (await store.loadSnapshot(run.runId))!;
      const added = addTasksToRun(
        latest,
        [
          makeTaskInput({
            id: "t-err",
            title: "Provider error fallback task",
            kind: "research",
            role: "architect",
            isolation: "read-only",
            inScope: [],
            verifyCommands: [],
          }),
        ],
        engine.now(),
      );
      if (!added.ok) throw new Error(added.error.message);
      const tErr = added.value.state.tasks["t-err"]!;
      const now = engine.now();
      await engine.persistAndEmit(
        {
          ...added.value.state,
          tasks: {
            ...added.value.state.tasks,
            "t-err": { ...tErr, status: "doing", activeAttemptId: "att-err-1", leaseEpoch: 1 },
          },
          leases: {
            ...added.value.state.leases,
            "att-err-1": {
              attemptId: "att-err-1",
              taskId: "t-err",
              role: "architect",
              agentRef: leadRef,
              leaseEpoch: 1,
              contractRevision: 1,
              baseCommit: null,
              worktreePath: null,
              branchName: null,
              status: "active",
              startedAt: now,
              lastActivityAt: now,
              remindersSent: 0,
              degradedCapabilities: [],
            },
          },
          members: {
            ...added.value.state.members,
            architect: makeMember("architect", leadRef, {
              tier: "lead",
              state: "working",
              activeTaskId: "t-err",
              activeAttemptId: "att-err-1",
            }),
          },
        },
        [],
      );
    });

    await engine.handleHostEvent({
      type: "provider_error",
      agentRef: leadRef,
      trigger: "RATE_LIMIT",
      message: "429 too many requests",
      at: engine.now(),
    });

    const afterErr = (await engine.getRun(run.runId))!;
    expect(afterErr.tasks["t-err"]?.status).toBe("doing");
    const retrySpawn = driver.calls.find(
      (call) =>
        call.method === "spawnAgent" &&
        call.spec.role === "architect" &&
        call.spec.endpoint.provider === "anthropic" &&
        call.spec.endpoint.model === "claude-sonnet-4",
    );
    expect(retrySpawn).toBeDefined();
    const errNotice = afterErr.captainOutbox.find((item) => item.kind === "provider_error");
    expect(errNotice?.text).toContain("scheduled retry via fallback anthropic/claude-sonnet-4");
  });

  it("resolveRoleRoute (orch_role spawn/upgrade) and resolveMemberMaxConcurrency (member_task claim) use state.teamTopology snapshot", async () => {
    const routes = makeRouteProfile();
    routes.tiers.dev!.maxConcurrency = 1;

    let globalTeams: Record<string, TeamTopology> = {
      "ws-routes": makeTopology({
        name: "ws-routes",
        maxActiveMembers: 10,
      }),
    };

    const { repoRoot, store, driver, engine, router } = await setupEngine({
      loadTeams: async () => globalTeams,
      routes,
    });

    const snap = makeTopology({
      name: "ws-routes",
      maxActiveMembers: 1,
      dynamicRoles: [
        {
          pattern: "engineer-*",
          tier: "dev",
          upgradeTiers: ["lead"],
          maxInstances: 4,
          isolation: "read-only",
          toolPolicy: "scoped-writer",
          instructions: "SNAPSHOT_ROLE_ROUTE_TOKEN",
        },
      ],
    });

    const run = await engine.createRun({
      runId: "run-role-conc-snap",
      repoRoot,
      teamName: "ws-routes",
      teamTopology: snap,
      mode: "contract",
      gate: "auto",
      captainRef: CAPTAIN_REF,
    });

    await store.withRunLock(run.runId, async () => {
      const latest = (await store.loadSnapshot(run.runId))!;
      await engine.persistAndEmit({ ...latest, status: "active" }, []);
    });

    // Clear global teams so both resolveRoleRoute and resolveMemberMaxConcurrency MUST use snapshot
    globalTeams = {};

    const spawn1 = await router.callCaptainTool(
      "orch_role",
      { action: "spawn", runId: run.runId, role: "engineer-1" },
      CAPTAIN_REF,
    );
    expect(spawn1.isError, spawn1.text).toBeFalsy();
    const eng1Spawn = driver.calls.find(
      (call) => call.method === "spawnAgent" && call.spec.role === "engineer-1",
    );
    expect(eng1Spawn?.method === "spawnAgent" && eng1Spawn.spec.systemPrompt).toContain(
      "SNAPSHOT_ROLE_ROUTE_TOKEN",
    );

    // Enforces snapshot maxActiveMembers=1 (not global 10)
    const spawn2 = await router.callCaptainTool(
      "orch_role",
      { action: "spawn", runId: run.runId, role: "engineer-2" },
      CAPTAIN_REF,
    );
    expect(spawn2.isError).toBe(true);
    expect(spawn2.text).toContain("ERR_CONCURRENCY_LIMIT");
    expect(spawn2.text).toContain("maxActiveMembers (1)");

    // member_task(action="claim") calls resolveMemberMaxConcurrency using snapshot topology
    await store.withRunLock(run.runId, async () => {
      const latest = (await store.loadSnapshot(run.runId))!;
      const added = addTasksToRun(
        latest,
        [
          makeTaskInput({
            id: "t-claim-1",
            title: "Claim with snapshot concurrency",
            kind: "research",
            role: "engineer-1",
            isolation: "read-only",
            inScope: [],
            verifyCommands: [],
          }),
        ],
        engine.now(),
      );
      if (!added.ok) throw new Error(added.error.message);
      await engine.persistAndEmit(added.value.state, added.value.events);
    });
    const eng1Ref = (await engine.getRun(run.runId))!.members["engineer-1"]!.agentRef;

    // Occupy the single dev concurrency slot -> claim must fail with ERR_CONCURRENCY_LIMIT
    expect(engine.concurrency.acquire("dev", 1)).toBe(true);
    const blockedClaim = await router.callMemberTool(
      "member_task",
      { action: "claim", runId: run.runId, taskId: "t-claim-1" },
      eng1Ref,
    );
    expect(blockedClaim.isError).toBe(true);
    expect(blockedClaim.text).toContain("ERR_CONCURRENCY_LIMIT");
    engine.concurrency.release("dev");

    // Release slot -> claim succeeds via snapshot topology
    const okClaim = await router.callMemberTool(
      "member_task",
      { action: "claim", runId: run.runId, taskId: "t-claim-1" },
      eng1Ref,
    );
    expect(okClaim.isError, okClaim.text).toBeFalsy();

    // Upgrade also resolves snapshot topology
    const upgraded = await router.callCaptainTool(
      "orch_role",
      {
        action: "upgrade",
        runId: run.runId,
        role: "engineer-1",
        targetTier: "lead",
        reason: "escalate complexity",
      },
      CAPTAIN_REF,
    );
    expect(upgraded.isError, upgraded.text).toBeFalsy();
    expect((await engine.getRun(run.runId))!.members["engineer-1"]?.tier).toBe("lead");
  });

  it("tool-router-captain orch_run(create) attaches workspace snapshot on match and falls back to global on teamName mismatch", async () => {
    const globalTeam = makeTopology({
      name: "global-team",
      description: "GLOBAL_TEAM_DESC",
      defaultMode: "team",
      defaultGate: "risk-gate",
    });
    const wsTeam = makeTopology({
      name: "ws-team",
      description: "WORKSPACE_TEAM_DESC",
      defaultMode: "contract",
      defaultGate: "auto",
      mergeStrategy: "merge",
      language: "en",
    });
    const wsConfig: WorkspaceTeamConfig = {
      version: 1,
      id: "wst-router-1",
      baseTemplate: "global-team",
      profile: { provider: "antigravity", model: "gemini-4-neon" },
      topology: wsTeam,
      createdAt: 1_735_300_000_000,
      updatedAt: 1_735_300_000_000,
    };

    const { repoRoot, engine, router } = await setupEngine({
      loadTeams: async () => ({ "global-team": globalTeam }),
      resolveWorkspaceTeam: async (workspaceId) =>
        workspaceId === CAPTAIN_REF.workspaceId ? wsConfig : null,
    });

    // 1. Matching teamName -> passes snapshot topology
    const matchedRes = await router.callCaptainTool(
      "orch_run",
      {
        action: "create",
        repoRoot,
        teamName: "ws-team",
        mode: "contract",
      },
      CAPTAIN_REF,
    );
    expect(matchedRes.isError, matchedRes.text).toBeFalsy();
    const matchedData = matchedRes.data as { runId: string; mergeStrategy: string; teamName: string };
    expect(matchedData.teamName).toBe("ws-team");
    expect(matchedData.mergeStrategy).toBe("merge");
    const matchedRun = (await engine.getRun(matchedData.runId))!;
    expect(matchedRun.teamTopology).toEqual(wsTeam);
    expect(matchedRun.gate).toBe("auto");
    expect(matchedRun.language).toBe("en");

    // 2. Mismatched teamName -> falls back to global template, no teamTopology snapshot
    const fallbackRes = await router.callCaptainTool(
      "orch_run",
      {
        action: "create",
        repoRoot,
        teamName: "global-team",
        mode: "team",
      },
      CAPTAIN_REF,
    );
    expect(fallbackRes.isError, fallbackRes.text).toBeFalsy();
    const fallbackData = fallbackRes.data as { runId: string; teamName: string; mergeStrategy: string };
    expect(fallbackData.teamName).toBe("global-team");
    expect(fallbackData.mergeStrategy).toBe("rebase");
    const fallbackRun = (await engine.getRun(fallbackData.runId))!;
    expect(fallbackRun.teamTopology).toBeUndefined();
    expect((await engine.resolveRunTopology(fallbackRun))?.description).toBe("GLOBAL_TEAM_DESC");

    // 3. Different caller workspaceId (no config) -> falls back to global even when teamName equals wsTeam.name
    const otherWsRef: AgentRef = { hostId: "local", workspaceId: "ws-other", agentId: "ag-cap-2" };
    const otherWsRes = await router.callCaptainTool(
      "orch_run",
      {
        action: "create",
        repoRoot,
        teamName: "global-team",
        mode: "team",
      },
      otherWsRef,
    );
    expect(otherWsRes.isError, otherWsRes.text).toBeFalsy();
    const otherWsData = otherWsRes.data as { runId: string };
    expect((await engine.getRun(otherWsData.runId))!.teamTopology).toBeUndefined();
  });
});
