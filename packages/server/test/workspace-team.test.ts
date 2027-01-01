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
import { makeMember, makeTaskInput, makeTeamRole, makeTopology } from "../../core/test/fixtures.js";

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

  it("createRun snapshots the resolved flat topology; resolveRunTopology is frozen even when loadTeams mutates or throws", async () => {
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

    // Both runs freeze their creation-time flat topology snapshot.
    expect(withSnap.teamTopology?.description).toBe("SNAPSHOT_V1");
    expect(withoutSnap.teamTopology?.description).toBe("GLOBAL_V1");

    globalTeams = {
      "shared-name": makeTopology({ name: "shared-name", description: "GLOBAL_V2" }),
    };
    expect((await engine.resolveRunTopology(withSnap))?.description).toBe("SNAPSHOT_V1");
    expect((await engine.resolveRunTopology(withoutSnap))?.description).toBe("GLOBAL_V1");

    shouldThrow = true;
    expect((await engine.resolveRunTopology(withSnap))?.description).toBe("SNAPSHOT_V1");
    expect((await engine.resolveRunTopology(withoutSnap))?.description).toBe("GLOBAL_V1");

    shouldThrow = false;
    globalTeams = {};
    expect((await engine.resolveRunTopology(withoutSnap))?.description).toBe("GLOBAL_V1");

    // Missing team + no snapshot fails clearly (new flat topology required, no legacy fallback).
    await expect(
      engine.createRun({
        runId: "run-resolve-missing",
        repoRoot,
        teamName: "absent-team",
        captainRef: CAPTAIN_REF,
      }),
    ).rejects.toThrow(/ERR_NOT_FOUND: Team topology "absent-team" not found/);
  });

  it("dispatchReadyTasks and provider_error use the frozen state.teamTopology snapshot after global loadTeams changes", async () => {
    let globalTeams: Record<string, TeamTopology> = {
      "ws-snap": makeTopology({
        name: "ws-snap",
        roles: [
          makeTeamRole({
            id: "worker-1",
            permissions: "read-only",
            allowBash: false,
            maxConcurrency: 1,
            enabledInModes: ["contract"],
            provider: "google",
            model: "gemini-old",
            thinking: "high",
            whenToUse: "GLOBAL_STALE_TOKEN",
          }),
        ],
      }),
    };

    const { repoRoot, store, driver, engine } = await setupEngine({
      loadTeams: async () => globalTeams,
    });

    const snap = makeTopology({
      name: "ws-snap",
      roles: [
        makeTeamRole({
          id: "worker-1",
          permissions: "read-only",
          allowBash: false,
          maxConcurrency: 1,
          enabledInModes: ["contract"],
          provider: "byr",
          model: "deepseek-flash",
          thinking: "high",
          whenToUse: "SNAPSHOT_DISPATCH_TOKEN",
        }),
        makeTeamRole({
          id: "architect",
          permissions: "write",
          allowBash: true,
          maxConcurrency: 1,
          enabledInModes: ["contract"],
          provider: "anthropic",
          model: "claude-sonnet-4",
          thinking: "high",
          whenToUse: "Architecture",
        }),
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
        host: "local",
        provider: "byr",
        model: "deepseek-flash",
        thinking: "high",
      });
    }

    // provider_error on a snapshot-bound member escalates directly; model unavailable, no fallback substituted.
    const leadRef: AgentRef = { hostId: "local", workspaceId: "ws-team-snap", agentId: "ag-lead-err" };
    await store.withRunLock(run.runId, async () => {
      const latest = (await store.loadSnapshot(run.runId))!;
      const added = addTasksToRun(
        latest,
        [
          makeTaskInput({
            id: "t-err",
            title: "Provider error task",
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
              state: "working",
              activeTaskId: "t-err",
              activeAttemptId: "att-err-1",
            }),
          },
        },
        [],
      );
    });

    const spawnsBeforeError = driver.calls.filter((call) => call.method === "spawnAgent").length;
    await engine.handleHostEvent({
      type: "provider_error",
      agentRef: leadRef,
      trigger: "RATE_LIMIT",
      message: "429 too many requests",
      at: engine.now(),
    });

    const afterErr = (await engine.getRun(run.runId))!;
    expect(afterErr.tasks["t-err"]?.status).toBe("escalated");
    expect(afterErr.leases["att-err-1"]?.status).toBe("revoked");
    expect(driver.calls.filter((call) => call.method === "spawnAgent")).toHaveLength(
      spawnsBeforeError,
    );
    const errNotice = afterErr.captainOutbox.find((item) => item.kind === "provider_error");
    expect(errNotice?.text).toContain("no fallback model was substituted");
    expect(errNotice?.text).not.toContain("fallback anthropic/claude-sonnet-4");
  });

  it("auto-spawn dispatch and member_task claim enforce flat snapshot roles, maxActiveMembers and maxConcurrency", async () => {
    let globalTeams: Record<string, TeamTopology> = {
      "ws-routes": makeTopology({
        name: "ws-routes",
        maxActiveMembers: 10,
      }),
    };

    const { repoRoot, store, driver, engine, router } = await setupEngine({
      loadTeams: async () => globalTeams,
    });

    const snap = makeTopology({
      name: "ws-routes",
      maxActiveMembers: 1,
      roles: [
        makeTeamRole({
          id: "engineer-1",
          permissions: "write",
          allowBash: true,
          maxConcurrency: 1,
          enabledInModes: ["contract"],
          provider: "byr",
          model: "deepseek-flash",
          thinking: "high",
          whenToUse: "SNAPSHOT_ROLE_ROUTE_TOKEN",
        }),
        makeTeamRole({
          id: "researcher",
          permissions: "read-only",
          allowBash: false,
          maxConcurrency: 1,
          enabledInModes: ["contract"],
          provider: "byr",
          model: "deepseek-flash-fast",
          thinking: "medium",
          whenToUse: "Research",
        }),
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

    // Clear global teams so auto-spawn/claim MUST use the frozen snapshot topology.
    globalTeams = {};

    const addedSpawn = await router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "t-spawn-1",
            title: "Spawn snapshot role for read-only research",
            kind: "research",
            role: "engineer-1",
            isolation: "read-only",
            inScope: [],
            verifyCommands: [],
          }),
        ],
      },
      CAPTAIN_REF,
    );
    expect(addedSpawn.isError, addedSpawn.text).toBeFalsy();
    const eng1Spawn = driver.calls.find(
      (call) => call.method === "spawnAgent" && call.spec.role === "engineer-1",
    );
    expect(eng1Spawn?.method === "spawnAgent" && eng1Spawn.spec.systemPrompt).toContain(
      "SNAPSHOT_ROLE_ROUTE_TOKEN",
    );

    // Cancel the spawn task's lease so engineer-1 becomes idle while remaining a live member.
    const cancelled = await router.callCaptainTool(
      "orch_tasks",
      { action: "cancel", runId: run.runId, taskId: "t-spawn-1", reason: "release slot for claim test" },
      CAPTAIN_REF,
    );
    expect(cancelled.isError, cancelled.text).toBeFalsy();

    // Enforce snapshot maxActiveMembers=1 (not global 10): researcher needs a new member but roster is full.
    const spawnResearcher = await router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "t-spawn-2",
            title: "Researcher over roster cap",
            kind: "research",
            role: "researcher",
            isolation: "read-only",
            inScope: [],
            verifyCommands: [],
          }),
        ],
      },
      CAPTAIN_REF,
    );
    expect(spawnResearcher.isError, spawnResearcher.text).toBeFalsy();
    expect(driver.calls.some((call) => call.method === "spawnAgent" && call.spec.role === "researcher")).toBe(false);
    const afterResearcher = (await engine.getRun(run.runId))!;
    expect(afterResearcher.tasks["t-spawn-2"]?.status).toBe("todo");
    const capNotice = afterResearcher.captainOutbox.find((item) => item.kind === "concurrency_limit");
    expect(capNotice?.text).toContain("maxActiveMembers (1)");

    // Seed a claim task without dispatching it, then verify member_task(claim) resolves
    // maxConcurrency from the frozen snapshot role.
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
    const claimMember = (await engine.getRun(run.runId))!.members["engineer-1"]!;
    expect(claimMember.state).toBe("idle");
    const eng1Ref = claimMember.agentRef;

    // Occupy the single engineer-1 slot -> claim fails with ERR_CONCURRENCY_LIMIT.
    expect(engine.concurrency.acquire(`${run.runId}:engineer-1`, 1)).toBe(true);
    const blockedClaim = await router.callMemberTool(
      "member_task",
      { action: "claim", runId: run.runId, taskId: "t-claim-1" },
      eng1Ref,
    );
    expect(blockedClaim.isError).toBe(true);
    expect(blockedClaim.text).toContain("ERR_CONCURRENCY_LIMIT");
    engine.concurrency.release(`${run.runId}:engineer-1`);

    // Release slot -> claim succeeds via snapshot topology.
    const okClaim = await router.callMemberTool(
      "member_task",
      { action: "claim", runId: run.runId, taskId: "t-claim-1" },
      eng1Ref,
    );
    expect(okClaim.isError, okClaim.text).toBeFalsy();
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

    // 2. Mismatched teamName -> uses and snapshots the global flat template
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
    expect(fallbackRun.teamTopology).toEqual(globalTeam);
    expect((await engine.resolveRunTopology(fallbackRun))?.description).toBe("GLOBAL_TEAM_DESC");

    // 3. Different caller workspaceId (no config) -> uses and snapshots global flat template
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
    expect((await engine.getRun(otherWsData.runId))!.teamTopology).toEqual(globalTeam);
  });

  it("injects trimmed direct rolePrompt, falls back to noInstructions when unset/blank, and ignores rolePrompt for profile-bound roles", async () => {
    const snap = makeTopology({
      name: "ws-role-prompt",
      language: "en",
      roles: [
        makeTeamRole({
          id: "prompt-direct",
          permissions: "write",
          allowBash: true,
          maxConcurrency: 1,
          enabledInModes: ["contract"],
          provider: "byr",
          model: "deepseek-flash",
          thinking: "high",
          whenToUse: "Direct prompt role",
          rolePrompt: "  Keep contracts minimal.  ",
        }),
        makeTeamRole({
          id: "prompt-blank",
          permissions: "write",
          allowBash: true,
          maxConcurrency: 1,
          enabledInModes: ["contract"],
          provider: "byr",
          model: "deepseek-flash",
          thinking: "high",
          whenToUse: "Blank prompt role",
          rolePrompt: "   ",
        }),
        makeTeamRole({
          id: "prompt-unset",
          permissions: "write",
          allowBash: true,
          maxConcurrency: 1,
          enabledInModes: ["contract"],
          provider: "byr",
          model: "deepseek-flash",
          thinking: "high",
          whenToUse: "Unset prompt role",
        }),
        makeTeamRole({
          id: "prompt-profile",
          permissions: "write",
          allowBash: true,
          maxConcurrency: 1,
          enabledInModes: ["contract"],
          profileId: "native-profile-1",
          provider: undefined,
          model: undefined,
          thinking: undefined,
          whenToUse: "Profile prompt role",
          rolePrompt: "SHOULD_NOT_REACH_PROMPT",
        }),
      ],
    });

    const { repoRoot, store, driver, engine } = await setupEngine({
      loadTeams: async () => ({ "ws-role-prompt": snap }),
    });
    driver.resolveAgentProfile = async (hostId: string, profileId: string) => ({
      id: profileId,
      hostId,
      provider: "byr",
      model: "deepseek-native",
      launch: {
        provider: "byr/deepseek-native",
        systemPrompt: "NATIVE PROFILE PROMPT",
      },
    });

    const run = await engine.createRun({
      runId: "run-role-prompt-dispatch",
      repoRoot,
      teamName: "ws-role-prompt",
      teamTopology: snap,
      mode: "contract",
      gate: "auto",
      language: "en",
      captainRef: CAPTAIN_REF,
    });

    await store.withRunLock(run.runId, async () => {
      const latest = (await store.loadSnapshot(run.runId))!;
      const added = addTasksToRun(
        { ...latest, status: "active" },
        [
          makeTaskInput({
            id: "t-prompt-direct",
            title: "Direct role prompt",
            kind: "research",
            role: "prompt-direct",
            isolation: "read-only",
            inScope: [],
            verifyCommands: [],
          }),
          makeTaskInput({
            id: "t-prompt-blank",
            title: "Blank role prompt",
            kind: "research",
            role: "prompt-blank",
            isolation: "read-only",
            inScope: [],
            verifyCommands: [],
          }),
          makeTaskInput({
            id: "t-prompt-unset",
            title: "Unset role prompt",
            kind: "research",
            role: "prompt-unset",
            isolation: "read-only",
            inScope: [],
            verifyCommands: [],
          }),
          makeTaskInput({
            id: "t-prompt-profile",
            title: "Profile-bound role prompt ignored",
            kind: "research",
            role: "prompt-profile",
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

    const spawnSpecFor = (role: string) => {
      const call = driver.calls.find(
        (entry) => entry.method === "spawnAgent" && entry.spec.role === role,
      );
      expect(call, `spawnAgent missing for role ${role}`).toBeDefined();
      return call?.method === "spawnAgent" ? call.spec : undefined;
    };

    const directSpec = spawnSpecFor("prompt-direct");
    expect(directSpec?.systemPrompt).toContain(
      "Role instructions:\nKeep contracts minimal.",
    );
    expect(directSpec?.systemPrompt).not.toContain("  Keep contracts minimal.  ");

    for (const role of ["prompt-blank", "prompt-unset"]) {
      const spec = spawnSpecFor(role);
      expect(spec?.systemPrompt).toContain("(no extra role instructions)");
      expect(spec?.systemPrompt).not.toContain("Role instructions:");
    }

    const profileSpec = spawnSpecFor("prompt-profile");
    expect(profileSpec?.systemPrompt).toContain("(no extra role instructions)");
    expect(profileSpec?.systemPrompt).not.toContain("SHOULD_NOT_REACH_PROMPT");
    expect(profileSpec?.profile?.id).toBe("native-profile-1");
    expect(profileSpec?.profile?.launch.systemPrompt).toBe(
      "NATIVE PROFILE PROMPT",
    );
    expect(profileSpec?.appendMemberPromptViaHook).toBe(true);
  });
});
