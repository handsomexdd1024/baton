import { execFile as execFileCb } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FsStore, addTasksToRun, issueLease } from "@baton/core";
import {
  GitExec,
  KernelVerifier,
  MergeQueue,
  WorktreeManager,
} from "@baton/isolation";
import type {
  AgentRef,
  AttemptLease,
  HostRouteProfile,
  MemberRecord,
  TaskContract,
  TeamTopology,
} from "@baton/protocol";
import {
  ActiveLeaseRegistry,
  IDLE_REUSE_TOKEN_LIMITS,
  IDLE_REUSE_TTL_MS,
  McpAuthAuthority,
  McpServerTransport,
  MockHostDriver,
  OrchestratorEngine,
  ToolRouter,
  dispatchReadyTasks,
  evaluateIdleReuseEligibility,
  extractSessionPublicId,
  isSessionToken,
  routeCaptainTool,
  routeMemberTool,
} from "@baton/server";
import {
  makeMember,
  makeRouteProfile,
  makeTaskInput,
  makeTopology,
} from "../../core/test/fixtures.js";

function makeTask(
  overrides: Partial<TaskContract> & { id: string; role: string },
): TaskContract {
  const now = 1_700_000_000_000;
  return {
    grade: "contract",
    kind: "implementation",
    title: overrides.id,
    objective: `Objective for ${overrides.id}`,
    after: [],
    difficulty: "M",
    inScope: ["src/app.ts"],
    outOfScope: [],
    acceptance: ["passes checks"],
    verifyCommands: [],
    isolation: "worktree",
    maxRepairRounds: 3,
    repairRound: 0,
    contractRevision: 1,
    status: "todo",
    planApprovalRequired: false,
    plan: null,
    activeAttemptId: null,
    leaseEpoch: 0,
    authorAgentRef: null,
    authorRole: null,
    evidence: null,
    verdict: null,
    summary: "",
    failureStreak: 0,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

const execFile = promisify(execFileCb);

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFile("git", args, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
  });
  return stdout.trim();
}

async function createTempRepo(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  await runGit(dir, ["init", "-b", "main"]);
  await runGit(dir, ["config", "user.name", "Dynamic Lease Test"]);
  await runGit(dir, ["config", "user.email", "dynamic-lease@orchestrator.local"]);
  await runGit(dir, ["config", "commit.gpgsign", "false"]);
  await fs.mkdir(path.join(dir, "src"), { recursive: true });
  await fs.writeFile(path.join(dir, "README.md"), "# Dynamic Lease\n", "utf8");
  await fs.writeFile(path.join(dir, "src", "app.ts"), "export const v = 1;\n", "utf8");
  await runGit(dir, ["add", "-A"]);
  await runGit(dir, ["commit", "-m", "initial commit"]);
  return dir;
}

function makeB2Topology(): TeamTopology {
  const base = makeTopology();
  return {
    ...base,
    maxActiveMembers: 10,
    dynamicRoles: [
      ...base.dynamicRoles,
      {
        pattern: "reviewer-*",
        tier: "reviewer",
        upgradeTiers: [],
        maxInstances: 3,
        isolation: "read-only",
        toolPolicy: "read-only",
        instructions: "Independent review.",
      },
      {
        pattern: "researcher-*",
        tier: "dev",
        upgradeTiers: [],
        maxInstances: 2,
        isolation: "read-only",
        toolPolicy: "read-only",
        instructions: "Research tasks.",
      },
      {
        pattern: "windows-ui-tester-*",
        tier: "dev",
        upgradeTiers: [],
        maxInstances: 2,
        isolation: "read-only",
        toolPolicy: "read-only",
        instructions: "Continuous Windows UI verification.",
      },
    ],
  };
}

function makeB2Routes(opts?: {
  devProvider?: string;
  devModel?: string;
  reviewerProvider?: string;
  reviewerModel?: string;
}): HostRouteProfile {
  const base = makeRouteProfile();
  return {
    ...base,
    tiers: {
      ...base.tiers,
      dev: {
        ...base.tiers.dev!,
        transportMode: "direct-mcp",
        maxConcurrency: 4,
        primary: {
          provider: opts?.devProvider ?? "antigravity",
          model: opts?.devModel ?? "gemini-helium",
          reasoningEffort: "high",
        },
      },
      reviewer: {
        ...base.tiers.reviewer!,
        transportMode: "direct-mcp",
        maxConcurrency: 3,
        primary: {
          provider: opts?.reviewerProvider ?? "deepseek-harness-native",
          model: opts?.reviewerModel ?? "byr/deepseek-v4.1-flash",
          reasoningEffort: "high",
        },
      },
    },
  };
}

function archiveCallsFor(driver: MockHostDriver, ref?: AgentRef): AgentRef[] {
  return driver.calls
    .filter(
      (c): c is Extract<typeof c, { method: "archiveAgent" }> =>
        c.method === "archiveAgent" &&
        (ref === undefined || c.agentRef.agentId === ref.agentId),
    )
    .map((c) => c.agentRef);
}

function spawnCallsForRole(driver: MockHostDriver, role: string) {
  return driver.calls.filter(
    (c): c is Extract<typeof c, { method: "spawnAgent" }> =>
      c.method === "spawnAgent" && c.spec.role === role,
  );
}

describe("1.1.0 B2: ActiveLeaseRegistry, direct-mcp dynamic sessions, 5-gate hot reuse & terminal archive", () => {
  const tempDirs: string[] = [];
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (closers.length > 0) {
      await closers.pop()!().catch(() => undefined);
    }
    while (tempDirs.length > 0) {
      await fs.rm(tempDirs.pop()!, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 50,
      });
    }
  });

  async function createRig(opts?: {
    routes?: HostRouteProfile;
    now?: () => number;
    withHttp?: boolean;
  }) {
    const repoRoot = await createTempRepo("dpo-b2-dynamic-lease-");
    tempDirs.push(repoRoot);
    const store = new FsStore(path.join(repoRoot, ".orchestrator", "runs"));
    const git = new GitExec();
    const worktrees = new WorktreeManager(git, repoRoot);
    const verifier = new KernelVerifier(git);
    const mergeQueue = new MergeQueue(git, worktrees, repoRoot);
    const driver = new MockHostDriver({
      now: opts?.now,
      hosts: [
        {
          hostId: "local",
          label: "Local",
          online: true,
          os: "linux",
          capabilities: ["code", "test"],
        },
      ],
    });
    const captainSpawn = await driver.spawnAgent({
      runId: "meta",
      role: "captain",
      hostId: "local",
      workspaceId: "ws-b2",
      title: "captain",
      cwd: null,
      endpoint: { provider: "openai", model: "gpt-5" },
      systemPrompt: "captain",
      initialPrompt: "",
      env: {},
      labels: {},
      transportMode: "proxy-relay",
    });
    const captainRef = captainSpawn.agentRef;
    const auth = new McpAuthAuthority("b2-test-hmac-secret");
    const engine = new OrchestratorEngine({
      store,
      driver,
      worktrees,
      verifier,
      mergeQueue,
      mcpAuth: auth,
      sweepIntervalMs: 0,
      captainDebounceMs: 0,
      ...(opts?.now ? { now: opts.now } : {}),
      loadTeams: async () => ({ "default-dev": makeB2Topology() }),
      loadRoutes: async () => opts?.routes ?? makeB2Routes(),
    });
    await engine.start();
    closers.push(async () => {
      await engine.stop();
    });
    const router = new ToolRouter(engine);
    let url = "";
    if (opts?.withHttp) {
      const transport = new McpServerTransport(
        router,
        auth,
        store,
        (claims) => engine.validateActiveLease(claims),
        engine.leaseRegistry,
      );
      const httpHandle = await transport.startHttp({
        host: "127.0.0.1",
        port: 0,
        auth,
        store,
        leaseRegistry: engine.leaseRegistry,
      });
      closers.push(httpHandle.close);
      url = httpHandle.url;
    }
    return { repoRoot, store, driver, auth, engine, router, captainRef, url };
  }

  async function startActiveRun(
    rig: Awaited<ReturnType<typeof createRig>>,
    runId: string,
  ) {
    const run = await rig.engine.createRun({
      runId,
      repoRoot: rig.repoRoot,
      teamName: "default-dev",
      mode: "contract",
      gate: "auto",
      captainRef: rig.captainRef,
      integrationSmokeCommands: ['node -e "process.exit(0)"'],
    });
    await rig.router.callCaptainTool(
      "orch_run",
      {
        action: "brief",
        runId,
        title: runId,
        goal: "B2 dynamic lease test",
        acceptance: ["pass"],
      },
      rig.captainRef,
    );
    await rig.router.callCaptainTool(
      "orch_run",
      { action: "kickoff", runId },
      rig.captainRef,
    );
    return run;
  }

  it("ActiveLeaseRegistry manages msess_* credentials, dynamic pointers, safe unbind, rollback, and revoke semantics", () => {
    let clock = 1_700_000_000_000;
    const registry = new ActiveLeaseRegistry({ now: () => clock });
    const refA: AgentRef = { hostId: "local", workspaceId: "ws", agentId: "eng-a" };

    const session = registry.issueSession({
      runId: "run-1",
      role: "engineer-1",
      cwd: "/repo/wt/t1",
      provider: "antigravity",
      model: "gemini-helium",
      lastTaskId: "t1",
      lastLineageRoot: "t1",
    });
    expect(isSessionToken(session.sessionId)).toBe(true);
    expect(session.activeLease).toBeNull();
    expect(session.revoked).toBe(false);

    const bound = registry.bindLease(
      session.sessionId,
      { attemptId: "att-1", taskId: "t1", leaseEpoch: 1, status: "active" },
      { agentRef: refA },
    );
    expect(bound?.activeLease).toEqual({
      attemptId: "att-1",
      taskId: "t1",
      leaseEpoch: 1,
      status: "active",
    });
    expect(bound?.idleSince).toBeNull();
    expect(registry.getSessionByAgent(refA)?.sessionId).toBe(session.sessionId);

    // Wrong attemptId unbind is a safe no-op
    expect(registry.unbindByAttempt("run-1", "att-wrong")).toBeNull();
    expect(registry.resolveSession(session.sessionId)?.activeLease?.attemptId).toBe("att-1");

    // Valid unbind sets activeLease=null and records idleSince without revoking session
    clock += 5_000;
    const unbound = registry.unbindByAttempt("run-1", "att-1", {
      lastTaskId: "t1",
      lastLineageRoot: "t1",
    });
    expect(unbound?.activeLease).toBeNull();
    expect(unbound?.idleSince).toBe(clock);
    expect(unbound?.revoked).toBe(false);

    // Rebind for repair attempt 2, then restore back to previous unbound snapshot
    const prevFields = {
      activeLease: unbound!.activeLease,
      idleSince: unbound!.idleSince,
      lastTaskId: unbound!.lastTaskId,
      lastLineageRoot: unbound!.lastLineageRoot,
      lastReviewedLineageRoot: unbound!.lastReviewedLineageRoot,
      cwd: unbound!.cwd,
      provider: unbound!.provider,
      model: unbound!.model,
    };
    registry.bindLease(
      session.sessionId,
      { attemptId: "att-2", taskId: "t1-repair-r1", leaseEpoch: 1, status: "active" },
      { lastTaskId: "t1-repair-r1" },
    );
    expect(
      registry.restoreLeaseState(session.sessionId, prevFields, "att-2"),
    ).toBe(true);
    const restored = registry.resolveSession(session.sessionId)!;
    expect(restored.activeLease).toBeNull();
    expect(restored.lastTaskId).toBe("t1");
    expect(restored.idleSince).toBe(clock);

    // Revoke marks revoked=true and clears activeLease
    expect(registry.revokeByAgent(refA, "done")).toBe(1);
    const revoked = registry.resolveSession(session.sessionId)!;
    expect(revoked.revoked).toBe(true);
    expect(revoked.revokedReason).toBe("done");
    expect(revoked.activeLease).toBeNull();

    // HMAC backward compatibility preserved alongside msess_* auth
    const auth = new McpAuthAuthority("hmac-secret", { leaseRegistry: registry });
    const hmacToken = auth.mintToken({
      runId: "run-1",
      taskId: "t1",
      attemptId: "att-1",
      leaseEpoch: 1,
      role: "engineer-1",
      ttlMs: 60_000,
    });
    const hmacRes = auth.verifyToken(`Bearer ${hmacToken}`);
    expect(hmacRes.ok).toBe(true);
    const signedSessionToken = auth.signSessionToken(session.sessionId);
    const unsignedRes = auth.verifyToken(`Bearer ${session.sessionId}`);
    expect(unsignedRes.ok).toBe(false);
    if (!unsignedRes.ok) {
      expect(unsignedRes.error.code).toBe("ERR_PERMISSION_DENIED");
    }
    const msessRevoked = auth.verifyToken(`Bearer ${signedSessionToken}`);
    expect(msessRevoked.ok).toBe(false);
    if (!msessRevoked.ok) {
      expect(msessRevoked.error.code).toBe("ERR_LEASE_REVOKED");
      expect(JSON.stringify(msessRevoked.error)).not.toContain(signedSessionToken);
      expect(JSON.stringify(msessRevoked.error)).not.toContain(session.sessionId);
    }
  });

  it("evaluateIdleReuseEligibility enforces all 5 gates strictly (thresholds & whitelist matrix)", () => {
    const captainRef: AgentRef = { hostId: "local", workspaceId: "ws", agentId: "captain" };
    const engRef: AgentRef = { hostId: "local", workspaceId: "ws", agentId: "eng-1" };
    const revRef: AgentRef = { hostId: "local", workspaceId: "ws", agentId: "rev-1" };
    const now = 1_700_000_000_000;

    const baseTask = makeTask({
      id: "t1",
      role: "engineer-1",
      kind: "implementation",
      status: "done",
    });
    const repairTask = makeTask({
      id: "t1-repair-r1",
      role: "engineer-1",
      kind: "repair",
      status: "todo",
      after: ["t1-rev-1"],
      repairRound: 1,
    });
    const otherWriteTask = makeTask({
      id: "t2",
      role: "engineer-1",
      kind: "implementation",
      status: "todo",
    });
    const initRevTask = makeTask({
      id: "t1-rev-1",
      role: "reviewer-1",
      kind: "review",
      reviewedTaskId: "t1",
      status: "done",
    });
    const otherInitRevTask = makeTask({
      id: "t2-rev-1",
      role: "reviewer-1",
      kind: "review",
      reviewedTaskId: "t2",
      status: "todo",
    });
    const rereviewR1 = makeTask({
      id: "t1-rereview-r1",
      role: "reviewer-1",
      kind: "review",
      reviewedTaskId: "t1-repair-r1",
      repairRound: 1,
      status: "todo",
    });
    const rereviewR1Seat2 = makeTask({
      id: "t1-rereview-r1-2",
      role: "reviewer-1",
      kind: "review",
      reviewedTaskId: "t1-repair-r1",
      repairRound: 1,
      status: "todo",
    });
    const rereviewR2 = makeTask({
      id: "t1-rereview-r2",
      role: "reviewer-1",
      kind: "review",
      reviewedTaskId: "t1-repair-r2",
      repairRound: 2,
      status: "todo",
    });
    const tasks: Record<string, TaskContract> = {
      t1: baseTask,
      "t1-repair-r1": repairTask,
      t2: otherWriteTask,
      "t1-rev-1": initRevTask,
      "t2-rev-1": otherInitRevTask,
      "t1-rereview-r1": rereviewR1,
      "t1-rereview-r1-2": rereviewR1Seat2,
      "t1-rereview-r2": rereviewR2,
    };

    const engMember: MemberRecord = makeMember("engineer-1", engRef, {
      provider: "deepseek-harness-native",
      model: "byr/deepseek-v4.1-flash",
      lastSeenAt: now - 60_000,
    });
    const revMember: MemberRecord = makeMember("reviewer-1", revRef, {
      tier: "reviewer",
      provider: "antigravity",
      model: "gemini-helium",
      lastSeenAt: now - 60_000,
    });
    const makeSession = (over: Partial<ReturnType<ActiveLeaseRegistry["issueSession"]>> = {}) => ({
      sessionId: "msess_test_session_1",
      runId: "r1",
      role: "engineer-1",
      agentRef: engRef,
      cwd: "/repo/wt/t1",
      provider: "deepseek-harness-native",
      model: "byr/deepseek-v4.1-flash",
      lastTaskId: "t1",
      lastLineageRoot: "t1",
      lastReviewedLineageRoot: null,
      idleSince: now - 60_000,
      activeLease: null,
      revoked: false,
      createdAt: now - 120_000,
      ...over,
    });

    // Gate 1 checks
    expect(
      evaluateIdleReuseEligibility({
        captainRef: engRef,
        existingMember: engMember,
        fallbackEndpoint: undefined,
        transportMode: "direct-mcp",
        session: makeSession(),
        targetCwd: "/repo/wt/t1",
        targetTask: repairTask,
        tasks,
        now,
      }),
    ).toMatchObject({ eligible: false, failedGate: 1, reason: "is_captain" });

    expect(
      evaluateIdleReuseEligibility({
        captainRef,
        existingMember: { ...engMember, role: "engineer-2" },
        fallbackEndpoint: undefined,
        transportMode: "direct-mcp",
        session: makeSession({ role: "engineer-2" }),
        targetCwd: "/repo/wt/t1",
        targetTask: repairTask,
        tasks,
        now,
      }),
    ).toMatchObject({ eligible: false, failedGate: 1, reason: "role_mismatch" });

    expect(
      evaluateIdleReuseEligibility({
        captainRef,
        existingMember: { ...engMember, state: "working" },
        fallbackEndpoint: undefined,
        transportMode: "direct-mcp",
        session: makeSession(),
        targetCwd: "/repo/wt/t1",
        targetTask: repairTask,
        tasks,
        now,
      }),
    ).toMatchObject({ eligible: false, failedGate: 1 });

    const parkedLease: AttemptLease = {
      attemptId: "att-park",
      taskId: "t1",
      role: "engineer-1",
      agentRef: engRef,
      leaseEpoch: 1,
      contractRevision: 1,
      baseCommit: null,
      worktreePath: "/repo/wt/t1",
      branchName: "orch/r1/t1",
      status: "waiting_dependency",
      startedAt: now - 1000,
      lastActivityAt: now - 1000,
      remindersSent: 0,
      degradedCapabilities: [],
    };
    expect(
      evaluateIdleReuseEligibility({
        captainRef,
        existingMember: engMember,
        existingMemberLease: parkedLease,
        fallbackEndpoint: undefined,
        transportMode: "direct-mcp",
        session: makeSession(),
        targetCwd: "/repo/wt/t1",
        targetTask: repairTask,
        tasks,
        now,
      }),
    ).toMatchObject({ eligible: false, failedGate: 1 });

    expect(
      evaluateIdleReuseEligibility({
        captainRef,
        existingMember: engMember,
        fallbackEndpoint: { provider: "openai", model: "gpt-5" },
        transportMode: "direct-mcp",
        session: makeSession(),
        targetCwd: "/repo/wt/t1",
        targetTask: repairTask,
        tasks,
        now,
      }),
    ).toMatchObject({ eligible: false, failedGate: 1 });

    expect(
      evaluateIdleReuseEligibility({
        captainRef,
        existingMember: engMember,
        fallbackEndpoint: undefined,
        transportMode: "direct-mcp",
        session: makeSession({ revoked: true }),
        targetCwd: "/repo/wt/t1",
        targetTask: repairTask,
        tasks,
        now,
      }),
    ).toMatchObject({ eligible: false, failedGate: 1, reason: "direct_mcp_session_revoked" });

    // Gate 2 checks (cwd match & unknown cwd)
    expect(
      evaluateIdleReuseEligibility({
        captainRef,
        existingMember: engMember,
        fallbackEndpoint: undefined,
        transportMode: "direct-mcp",
        session: makeSession({ cwd: null }),
        targetCwd: "/repo/wt/t1",
        targetTask: repairTask,
        tasks,
        now,
      }),
    ).toMatchObject({ eligible: false, failedGate: 2, reason: "unknown_cwd" });

    expect(
      evaluateIdleReuseEligibility({
        captainRef,
        existingMember: engMember,
        fallbackEndpoint: undefined,
        transportMode: "direct-mcp",
        session: makeSession({ cwd: "/repo/wt/t1" }),
        targetCwd: "/repo/wt/t2",
        targetTask: repairTask,
        tasks,
        now,
      }),
    ).toMatchObject({ eligible: false, failedGate: 2, reason: "cwd_mismatch" });

    // Gate 3 checks (whitelist)
    expect(
      evaluateIdleReuseEligibility({
        captainRef,
        existingMember: engMember,
        fallbackEndpoint: undefined,
        transportMode: "direct-mcp",
        session: makeSession(),
        targetCwd: "/repo/wt/t1",
        targetTask: repairTask,
        tasks,
        now,
      }),
    ).toMatchObject({ eligible: true, category: "repair" });

    expect(
      evaluateIdleReuseEligibility({
        captainRef,
        existingMember: engMember,
        fallbackEndpoint: undefined,
        transportMode: "direct-mcp",
        session: makeSession(),
        targetCwd: "/repo/wt/t1",
        targetTask: otherWriteTask,
        tasks,
        now,
      }),
    ).toMatchObject({ eligible: false, failedGate: 3, reason: "not_in_reuse_whitelist" });

    expect(
      evaluateIdleReuseEligibility({
        captainRef,
        existingMember: revMember,
        fallbackEndpoint: undefined,
        transportMode: "direct-mcp",
        session: makeSession({
          role: "reviewer-1",
          agentRef: revRef,
          cwd: "/repo",
          provider: "antigravity",
          model: "gemini-helium",
          lastTaskId: "t1-rev-1",
          lastLineageRoot: null,
          lastReviewedLineageRoot: "t1",
        }),
        targetCwd: "/repo",
        targetTask: rereviewR1,
        tasks,
        now,
      }),
    ).toMatchObject({ eligible: true, category: "rereview-r1" });

    expect(
      evaluateIdleReuseEligibility({
        captainRef,
        existingMember: revMember,
        fallbackEndpoint: undefined,
        transportMode: "direct-mcp",
        session: makeSession({
          role: "reviewer-1",
          agentRef: revRef,
          cwd: "/repo",
          provider: "antigravity",
          model: "gemini-helium",
          lastTaskId: "t1-rev-1",
          lastLineageRoot: null,
          lastReviewedLineageRoot: "t1",
        }),
        targetCwd: "/repo",
        targetTask: rereviewR1Seat2,
        tasks,
        now,
      }),
    ).toMatchObject({ eligible: true, category: "rereview-r1" });

    expect(
      evaluateIdleReuseEligibility({
        captainRef,
        existingMember: revMember,
        fallbackEndpoint: undefined,
        transportMode: "direct-mcp",
        session: makeSession({
          role: "reviewer-1",
          agentRef: revRef,
          cwd: "/repo",
          provider: "antigravity",
          model: "gemini-helium",
          lastTaskId: "t1-rereview-r1",
          lastLineageRoot: null,
          lastReviewedLineageRoot: "t1",
        }),
        targetCwd: "/repo",
        targetTask: rereviewR2,
        tasks,
        now,
      }),
    ).toMatchObject({ eligible: false, failedGate: 3, reason: "rereview_r2_plus_forbidden" });

    expect(
      evaluateIdleReuseEligibility({
        captainRef,
        existingMember: revMember,
        fallbackEndpoint: undefined,
        transportMode: "direct-mcp",
        session: makeSession({
          role: "reviewer-1",
          agentRef: revRef,
          cwd: "/repo",
          provider: "antigravity",
          model: "gemini-helium",
          lastTaskId: "t1-rev-1",
          lastLineageRoot: null,
          lastReviewedLineageRoot: "t1",
        }),
        targetCwd: "/repo",
        targetTask: otherInitRevTask,
        tasks,
        now,
      }),
    ).toMatchObject({ eligible: false, failedGate: 3, reason: "cross_task_or_initial_review_forbidden" });

    const researcherRef: AgentRef = { hostId: "local", workspaceId: "ws", agentId: "res-1" };
    const researchTask = makeTask({ id: "res-2", role: "researcher-1", kind: "research", status: "todo" });
    expect(
      evaluateIdleReuseEligibility({
        captainRef,
        existingMember: makeMember("researcher-1", researcherRef, { model: "byr/deepseek-v4.1-flash" }),
        fallbackEndpoint: undefined,
        transportMode: "direct-mcp",
        session: makeSession({
          role: "researcher-1",
          agentRef: researcherRef,
          cwd: "/repo",
        }),
        targetCwd: "/repo",
        targetTask: researchTask,
        tasks: { "res-2": researchTask },
        contextTokens: IDLE_REUSE_TOKEN_LIMITS.research,
        now,
      }),
    ).toMatchObject({ eligible: true, category: "researcher", tokenLimit: 160_000 });

    const testerRef: AgentRef = { hostId: "local", workspaceId: "ws", agentId: "win-1" };
    const testerTask = makeTask({ id: "win-2", role: "windows-ui-tester-1", kind: "verification", status: "todo" });
    expect(
      evaluateIdleReuseEligibility({
        captainRef,
        existingMember: makeMember("windows-ui-tester-1", testerRef, { model: "byr/deepseek-v4.1-flash" }),
        fallbackEndpoint: undefined,
        transportMode: "direct-mcp",
        session: makeSession({
          role: "windows-ui-tester-1",
          agentRef: testerRef,
          cwd: "/repo",
        }),
        targetCwd: "/repo",
        targetTask: testerTask,
        tasks: { "win-2": testerTask },
        now,
      }),
    ).toMatchObject({ eligible: true, category: "windows-ui-tester" });

    // Gate 4 checks (all 4 token thresholds)
    expect(
      evaluateIdleReuseEligibility({
        captainRef,
        existingMember: engMember,
        fallbackEndpoint: undefined,
        transportMode: "direct-mcp",
        session: makeSession(),
        targetCwd: "/repo/wt/t1",
        targetTask: repairTask,
        tasks,
        contextTokens: 105_000,
        now,
      }).eligible,
    ).toBe(true);
    expect(
      evaluateIdleReuseEligibility({
        captainRef,
        existingMember: engMember,
        fallbackEndpoint: undefined,
        transportMode: "direct-mcp",
        session: makeSession(),
        targetCwd: "/repo/wt/t1",
        targetTask: repairTask,
        tasks,
        contextTokens: 105_001,
        now,
      }),
    ).toMatchObject({ eligible: false, failedGate: 4, tokenLimit: 105_000 });

    expect(
      evaluateIdleReuseEligibility({
        captainRef,
        existingMember: { ...engMember, provider: "antigravity", model: "gemini-helium" },
        fallbackEndpoint: undefined,
        transportMode: "direct-mcp",
        session: makeSession({ provider: "antigravity", model: "gemini-helium" }),
        targetCwd: "/repo/wt/t1",
        targetTask: repairTask,
        tasks,
        contextTokens: 180_000,
        now,
      }).eligible,
    ).toBe(true);
    expect(
      evaluateIdleReuseEligibility({
        captainRef,
        existingMember: { ...engMember, provider: "antigravity", model: "gemini-helium" },
        fallbackEndpoint: undefined,
        transportMode: "direct-mcp",
        session: makeSession({ provider: "antigravity", model: "gemini-helium" }),
        targetCwd: "/repo/wt/t1",
        targetTask: repairTask,
        tasks,
        contextTokens: 180_001,
        now,
      }),
    ).toMatchObject({ eligible: false, failedGate: 4, tokenLimit: 180_000 });

    expect(
      evaluateIdleReuseEligibility({
        captainRef,
        existingMember: makeMember("researcher-1", researcherRef, { model: "gemini-helium" }),
        fallbackEndpoint: undefined,
        transportMode: "direct-mcp",
        session: makeSession({ role: "researcher-1", agentRef: researcherRef, cwd: "/repo" }),
        targetCwd: "/repo",
        targetTask: researchTask,
        tasks: { "res-2": researchTask },
        contextTokens: 160_001,
        now,
      }),
    ).toMatchObject({ eligible: false, failedGate: 4, tokenLimit: 160_000 });

    expect(
      evaluateIdleReuseEligibility({
        captainRef,
        existingMember: revMember,
        fallbackEndpoint: undefined,
        transportMode: "direct-mcp",
        session: makeSession({
          role: "reviewer-1",
          agentRef: revRef,
          cwd: "/repo",
          provider: "antigravity",
          model: "gemini-helium",
          lastTaskId: "t1-rev-1",
          lastLineageRoot: null,
          lastReviewedLineageRoot: "t1",
        }),
        targetCwd: "/repo",
        targetTask: rereviewR1,
        tasks,
        contextTokens: 280_000,
        now,
      }).eligible,
    ).toBe(true);
    expect(
      evaluateIdleReuseEligibility({
        captainRef,
        existingMember: revMember,
        fallbackEndpoint: undefined,
        transportMode: "direct-mcp",
        session: makeSession({
          role: "reviewer-1",
          agentRef: revRef,
          cwd: "/repo",
          provider: "antigravity",
          model: "gemini-helium",
          lastTaskId: "t1-rev-1",
          lastLineageRoot: null,
          lastReviewedLineageRoot: "t1",
        }),
        targetCwd: "/repo",
        targetTask: rereviewR1,
        tasks,
        contextTokens: 280_001,
        now,
      }),
    ).toMatchObject({ eligible: false, failedGate: 4, tokenLimit: 280_000 });

    // Gate 5 checks (10m antigravity*, 30m byr/dsh-pi/llmgw)
    expect(
      evaluateIdleReuseEligibility({
        captainRef,
        existingMember: { ...engMember, provider: "antigravity", model: "gemini-helium" },
        fallbackEndpoint: undefined,
        transportMode: "direct-mcp",
        session: makeSession({
          provider: "antigravity",
          model: "gemini-helium",
          idleSince: now - IDLE_REUSE_TTL_MS.antigravity,
        }),
        targetCwd: "/repo/wt/t1",
        targetTask: repairTask,
        tasks,
        now,
      }).eligible,
    ).toBe(true);
    expect(
      evaluateIdleReuseEligibility({
        captainRef,
        existingMember: { ...engMember, provider: "antigravity", model: "gemini-helium" },
        fallbackEndpoint: undefined,
        transportMode: "direct-mcp",
        session: makeSession({
          provider: "antigravity",
          model: "gemini-helium",
          idleSince: now - IDLE_REUSE_TTL_MS.antigravity - 1,
        }),
        targetCwd: "/repo/wt/t1",
        targetTask: repairTask,
        tasks,
        now,
      }),
    ).toMatchObject({ eligible: false, failedGate: 5, ttlLimitMs: 10 * 60_000 });

    for (const [provider, model] of [
      ["deepseek-harness-native", "byr/deepseek-v4.1-flash"],
      ["dsh-pi", "deepseek-v4"],
      ["llmgw", "gpt-5"],
    ] as const) {
      expect(
        evaluateIdleReuseEligibility({
          captainRef,
          existingMember: { ...engMember, provider, model },
          fallbackEndpoint: undefined,
          transportMode: "direct-mcp",
          session: makeSession({
            provider,
            model,
            idleSince: now - IDLE_REUSE_TTL_MS.byrOrGateway,
          }),
          targetCwd: "/repo/wt/t1",
          targetTask: repairTask,
          tasks,
          now,
        }).eligible,
      ).toBe(true);
      expect(
        evaluateIdleReuseEligibility({
          captainRef,
          existingMember: { ...engMember, provider, model },
          fallbackEndpoint: undefined,
          transportMode: "direct-mcp",
          session: makeSession({
            provider,
            model,
            idleSince: now - IDLE_REUSE_TTL_MS.byrOrGateway - 1,
          }),
          targetCwd: "/repo/wt/t1",
          targetTask: repairTask,
          tasks,
          now,
        }),
      ).toMatchObject({ eligible: false, failedGate: 5, ttlLimitMs: 30 * 60_000 });
    }
  });

  it("hot-reuses direct-mcp engineer & reviewer across same-lineage repair + rereview-r1 with constant msess_* URL/Token, and immediately revokes & archives on final pass", async () => {
    const rig = await createRig({ withHttp: true });
    const run = await startActiveRun(rig, "run-b2-hot-reuse");

    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "t-slice",
            title: "Slice 1",
            role: "engineer-1",
            inScope: ["src/app.ts"],
            verifyCommands: ['node -e "process.exit(0)"'],
            maxRepairRounds: 3,
          }),
          makeTaskInput({
            id: "t-slice-rev",
            kind: "review",
            title: "Review Slice 1",
            role: "reviewer-1",
            reviewedTaskId: "t-slice",
            isolation: "read-only",
            after: ["t-slice"],
            inScope: [],
            verifyCommands: [],
          }),
        ],
      },
      rig.captainRef,
    );

    const s1 = (await rig.engine.getRun(run.runId))!;
    const engRef1 = s1.members["engineer-1"]!.agentRef;
    const att1 = s1.tasks["t-slice"]!.activeAttemptId!;
    const wt1 = s1.leases[att1]!.worktreePath!;
    const engSpawn = spawnCallsForRole(rig.driver, "engineer-1")[0]!;
    const engToken = engSpawn.spec.mcpEndpoint!.bearerToken;
    const engMcpUrl = engSpawn.spec.mcpEndpoint!.url;
    expect(isSessionToken(engToken)).toBe(true);
    expect(engMcpUrl).toMatch(/\/mcp$/);

    // Engineer completes t-slice via real HTTP /mcp using constant msess_* token
    await fs.writeFile(path.join(wt1, "src", "app.ts"), "export const v = 2;\n", "utf8");
    const engTransport = new StreamableHTTPClientTransport(new URL(`${rig.url}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${engToken}` } },
    });
    const engClient = new Client({ name: "eng-b2", version: "1.0.0" });
    await engClient.connect(engTransport);
    closers.push(async () => {
      await engClient.close();
    });
    const done1 = await engClient.callTool({
      name: "member_task",
      arguments: {
        action: "done",
        runId: run.runId,
        taskId: "t-slice",
        attemptId: att1,
        summary: "initial slice",
      },
    });
    expect(done1.isError, JSON.stringify(done1)).toBeFalsy();
    rig.driver.emitTurnFinished(engRef1);

    // After unbind (activeLease === null), writes with msess_* return 403 ERR_LEASE_REVOKED
    const unboundWrite = await fetch(`${rig.url}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${engToken}`,
        "content-type": "application/json",
      },
      body: "{}",
    });
    expect(unboundWrite.status).toBe(403);
    expect(((await unboundWrite.json()) as { code: string }).code).toBe("ERR_LEASE_REVOKED");

    const unboundArt = await fetch(`${rig.url}/artifacts/${run.runId}/${att1}?filename=x.txt`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${engToken}` },
      body: "nope",
    });
    expect(unboundArt.status).toBe(403);
    expect(((await unboundArt.json()) as { code: string }).code).toBe("ERR_LEASE_REVOKED");

    // Advance dispatches reviewer-1
    await rig.engine.advanceRun(run.runId);
    const s2 = (await rig.engine.getRun(run.runId))!;
    const revRef1 = s2.members["reviewer-1"]!.agentRef;
    const revAtt1 = s2.tasks["t-slice-rev"]!.activeAttemptId!;
    const revSpawn = spawnCallsForRole(rig.driver, "reviewer-1")[0]!;
    const revToken = revSpawn.spec.mcpEndpoint!.bearerToken;
    expect(isSessionToken(revToken)).toBe(true);

    // Reviewer submits needs_revision -> spawns t-slice-repair-r1 and t-slice-rereview-r1
    const needsRev = await rig.router.callMemberTool(
      "member_verdict",
      {
        runId: run.runId,
        taskId: "t-slice-rev",
        attemptId: revAtt1,
        verdict: "needs_revision",
        summary: "bump v to 3",
        findings: [
          {
            id: "F1",
            severity: "medium",
            file: "src/app.ts",
            problem: "v should be 3",
            requiredFix: "export const v = 3;",
          },
        ],
      },
      revRef1,
    );
    expect(needsRev.isError, needsRev.text).toBe(false);
    rig.driver.emitTurnFinished(revRef1);

    // Engineer is HOT-REUSED for t-slice-repair-r1 (same agentRef, same msess_* token, 1 spawn total!)
    await rig.engine.advanceRun(run.runId);
    const s3 = (await rig.engine.getRun(run.runId))!;
    const repairAtt = s3.tasks["t-slice-repair-r1"]!.activeAttemptId!;
    expect(spawnCallsForRole(rig.driver, "engineer-1")).toHaveLength(1);
    expect(s3.members["engineer-1"]!.agentRef.agentId).toBe(engRef1.agentId);
    expect(rig.engine.leaseRegistry.resolveSession(extractSessionPublicId(engToken)!)?.activeLease).toMatchObject({
      attemptId: repairAtt,
      taskId: "t-slice-repair-r1",
      status: "active",
    });

    // Old attemptId on /artifacts is rejected with 403 ERR_LEASE_REVOKED
    const staleArt = await fetch(`${rig.url}/artifacts/${run.runId}/${att1}?filename=old.txt`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${engToken}` },
      body: "stale",
    });
    expect(staleArt.status).toBe(403);
    expect(((await staleArt.json()) as { code: string }).code).toBe("ERR_LEASE_REVOKED");

    // New attemptId works with the EXACT same constant msess_* token
    const freshArt = await fetch(`${rig.url}/artifacts/${run.runId}/${repairAtt}?filename=new.txt`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${engToken}` },
      body: "ok",
    });
    expect(freshArt.status).toBe(201);

    // Complete repair using the exact same msess_* HTTP client
    const wtRepair = s3.leases[repairAtt]!.worktreePath!;
    await fs.writeFile(path.join(wtRepair, "src", "app.ts"), "export const v = 3;\n", "utf8");
    const doneRepair = await engClient.callTool({
      name: "member_task",
      arguments: {
        action: "done",
        runId: run.runId,
        taskId: "t-slice-repair-r1",
        attemptId: repairAtt,
        summary: "bumped to 3",
      },
    });
    expect(doneRepair.isError, JSON.stringify(doneRepair)).toBeFalsy();
    rig.driver.emitTurnFinished(engRef1);

    // Reviewer is HOT-REUSED for t-slice-rereview-r1 (same agentRef, same msess_* token, 1 spawn total!)
    await rig.engine.advanceRun(run.runId);
    const s4 = (await rig.engine.getRun(run.runId))!;
    const rerevAtt = s4.tasks["t-slice-rereview-r1"]!.activeAttemptId!;
    expect(spawnCallsForRole(rig.driver, "reviewer-1")).toHaveLength(1);
    expect(s4.members["reviewer-1"]!.agentRef.agentId).toBe(revRef1.agentId);
    expect(rig.engine.leaseRegistry.resolveSession(extractSessionPublicId(revToken)!)?.activeLease).toMatchObject({
      attemptId: rerevAtt,
      taskId: "t-slice-rereview-r1",
      status: "active",
    });

    // Final pass pushes to MergeQueue -> IMMEDIATELY revokes both msess_* sessions and archives both agents!
    const finalPass = await rig.router.callMemberTool(
      "member_verdict",
      {
        runId: run.runId,
        taskId: "t-slice-rereview-r1",
        attemptId: rerevAtt,
        verdict: "pass",
        summary: "verified v = 3",
      },
      revRef1,
    );
    expect(finalPass.isError, finalPass.text).toBe(false);
    expect((finalPass.data as { mergeEnqueued: boolean }).mergeEnqueued).toBe(true);

    expect(rig.engine.leaseRegistry.resolveSession(extractSessionPublicId(engToken)!)?.revoked).toBe(true);
    expect(rig.engine.leaseRegistry.resolveSession(extractSessionPublicId(revToken)!)?.revoked).toBe(true);
    expect(archiveCallsFor(rig.driver, engRef1)).toHaveLength(1);
    expect(archiveCallsFor(rig.driver, revRef1)).toHaveLength(1);
    expect(archiveCallsFor(rig.driver, rig.captainRef)).toHaveLength(0);

    // Revoked session rejected with 403 ERR_LEASE_REVOKED on /mcp and /artifacts
    const postRevokeMcp = await fetch(`${rig.url}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${revToken}`,
        "content-type": "application/json",
      },
      body: "{}",
    });
    expect(postRevokeMcp.status).toBe(403);
    expect(((await postRevokeMcp.json()) as { code: string }).code).toBe("ERR_LEASE_REVOKED");
  });

  it("enforces waiting_dependency error codes across all write/submit MCP tools while allowing show/report and blocking /artifacts with 403", async () => {
    const rig = await createRig({ withHttp: true });
    const run = await startActiveRun(rig, "run-b2-parked-msess");

    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "t-parked",
            title: "Parked slice",
            role: "engineer-1",
            inScope: ["src/app.ts"],
            planApprovalRequired: true,
            verifyCommands: ['node -e "process.exit(0)"'],
          }),
        ],
      },
      rig.captainRef,
    );

    const s1 = (await rig.engine.getRun(run.runId))!;
    const attId = s1.tasks["t-parked"]!.activeAttemptId!;
    const token = spawnCallsForRole(rig.driver, "engineer-1")[0]!.spec.mcpEndpoint!.bearerToken;

    const parked = await routeCaptainTool(
      rig.engine,
      "orch_tasks",
      { action: "park", runId: run.runId, taskId: "t-parked", reason: "waiting" },
      rig.captainRef,
    );
    expect(parked.isError).toBeFalsy();
    expect(rig.engine.leaseRegistry.resolveSession(extractSessionPublicId(token)!)?.activeLease?.status).toBe("waiting_dependency");

    const client = new Client({ name: "parked-msess", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`${rig.url}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    });
    await client.connect(transport);
    closers.push(async () => {
      await client.close();
    });

    // Allowed: member_task(show) & member_report
    const showRes = await client.callTool({
      name: "member_task",
      arguments: { action: "show", runId: run.runId, taskId: "t-parked" },
    });
    expect(showRes.isError, JSON.stringify(showRes)).toBeFalsy();

    const reportRes = await client.callTool({
      name: "member_report",
      arguments: { runId: run.runId, kind: "progress", text: "still parked", attemptId: attId },
    });
    expect(reportRes.isError, JSON.stringify(reportRes)).toBeFalsy();

    // Blocked with ERR_INVALID_STATE + details.leaseStatus = "waiting_dependency"
    const blockedCalls = [
      {
        name: "member_task",
        arguments: { action: "claim", runId: run.runId, taskId: "t-other" },
      },
      {
        name: "member_task",
        arguments: { action: "done", runId: run.runId, taskId: "t-parked", attemptId: attId, summary: "no" },
      },
      {
        name: "member_task",
        arguments: { action: "release", runId: run.runId, taskId: "t-parked", attemptId: attId, reason: "no" },
      },
      {
        name: "member_task",
        arguments: {
          action: "propose_subtask",
          runId: run.runId,
          parentTaskId: "t-parked",
          attemptId: attId,
          title: "sub",
          objective: "sub",
          rationale: "sub",
        },
      },
      {
        name: "member_plan",
        arguments: { action: "submit", runId: run.runId, taskId: "t-parked", attemptId: attId, planText: "plan" },
      },
      {
        name: "member_verdict",
        arguments: { runId: run.runId, taskId: "t-parked", attemptId: attId, verdict: "pass", summary: "no" },
      },
    ];
    for (const call of blockedCalls) {
      const res = await client.callTool(call);
      expect(res.isError, `expected ${call.name} to fail while parked`).toBe(true);
      const body = JSON.parse(
        (res.content as Array<{ text?: string }>)[0]!.text!,
      ) as { code: string; details?: { leaseStatus?: string } };
      expect(body.code, `${call.name}`).toBe("ERR_INVALID_STATE");
      expect(body.details?.leaseStatus, `${call.name}`).toBe("waiting_dependency");
    }

    // /artifacts returns 403 ERR_LEASE_REVOKED while parked
    const artRes = await fetch(`${rig.url}/artifacts/${run.runId}/${attId}?filename=p.txt`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${token}` },
      body: "blocked",
    });
    expect(artRes.status).toBe(403);
    expect(((await artRes.json()) as { code: string }).code).toBe("ERR_LEASE_REVOKED");
  });

  it("reads optional driver.getAgentContextTokens for Gate 4 and rolls back leaseRegistry on sendMessage failure", async () => {
    const rig = await createRig();
    const run = await startActiveRun(rig, "run-b2-gate4-rollback");

    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "t-r1",
            kind: "research",
            title: "Research 1",
            role: "researcher-1",
            isolation: "read-only",
            inScope: [],
            verifyCommands: [],
          }),
        ],
      },
      rig.captainRef,
    );
    const s1 = (await rig.engine.getRun(run.runId))!;
    const ref1 = s1.members["researcher-1"]!.agentRef;
    const token1 = spawnCallsForRole(rig.driver, "researcher-1")[0]!.spec.mcpEndpoint!.bearerToken;
    await rig.router.callMemberTool(
      "member_task",
      {
        action: "done",
        runId: run.runId,
        taskId: "t-r1",
        attemptId: s1.tasks["t-r1"]!.activeAttemptId!,
        summary: "done",
      },
      ref1,
    );

    // Add t-r2 without dispatching
    await rig.store.withRunLock(run.runId, async () => {
      const cur = (await rig.store.loadSnapshot(run.runId))!;
      const added = addTasksToRun(
        cur,
        [
          makeTaskInput({
            id: "t-r2",
            kind: "research",
            title: "Research 2",
            role: "researcher-1",
            isolation: "read-only",
            inScope: [],
            verifyCommands: [],
          }),
        ],
        Date.now(),
      );
      if (!added.ok) throw new Error(added.error.message);
      await rig.engine.persistAndEmit(added.value.state, added.value.events);
    });

    // Part A: under watermark -> reuse attempted; sendMessage throws -> leaseRegistry rolled back!
    rig.driver.getAgentContextTokens = async () => 120_000;
    vi.spyOn(rig.driver, "sendMessage").mockRejectedValueOnce(new Error("boom"));
    await dispatchReadyTasks(rig.engine, run.runId);
    expect(spawnCallsForRole(rig.driver, "researcher-1")).toHaveLength(1);
    const rolledBack = rig.engine.leaseRegistry.resolveSession(extractSessionPublicId(token1)!)!;
    expect(rolledBack.activeLease).toBeNull();
    expect(rolledBack.lastTaskId).toBe("t-r1");
    expect(rolledBack.revoked).toBe(false);

    // Part B: over watermark (160_001 > 160_000) -> Gate 4 rejects reuse -> fresh spawn + archives old!
    rig.driver.getAgentContextTokens = async () => 160_001;
    await dispatchReadyTasks(rig.engine, run.runId);
    expect(spawnCallsForRole(rig.driver, "researcher-1")).toHaveLength(2);
    expect(archiveCallsFor(rig.driver, ref1)).toHaveLength(1);
    expect(rig.engine.leaseRegistry.resolveSession(extractSessionPublicId(token1)!)?.revoked).toBe(true);
  });

  it("handles reviewQuorum=2 terminal archive only after 2nd pass, protects busy agents, and revokes on retire/close", async () => {
    const rig = await createRig();
    const run = await startActiveRun(rig, "run-b2-quorum2-terminal");

    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          {
            ...makeTaskInput({
              id: "t-q2",
              title: "Quorum 2 slice",
              role: "engineer-1",
              inScope: ["src/app.ts"],
              verifyCommands: ['node -e "process.exit(0)"'],
            }),
            reviewQuorum: 2,
          },
          makeTaskInput({
            id: "t-q2-rev-1",
            kind: "review",
            title: "Review seat 1",
            role: "reviewer-1",
            reviewedTaskId: "t-q2",
            isolation: "read-only",
            after: ["t-q2"],
            inScope: [],
            verifyCommands: [],
          }),
          makeTaskInput({
            id: "t-q2-rev-2",
            kind: "review",
            title: "Review seat 2",
            role: "reviewer-2",
            reviewedTaskId: "t-q2",
            isolation: "read-only",
            after: ["t-q2"],
            inScope: [],
            verifyCommands: [],
          }),
        ],
      },
      rig.captainRef,
    );

    const s1 = (await rig.engine.getRun(run.runId))!;
    const engRef = s1.members["engineer-1"]!.agentRef;
    const attEng = s1.tasks["t-q2"]!.activeAttemptId!;
    const wt = s1.leases[attEng]!.worktreePath!;
    await fs.writeFile(path.join(wt, "src", "app.ts"), "export const v = 99;\n", "utf8");
    const done = await rig.router.callMemberTool(
      "member_task",
      { action: "done", runId: run.runId, taskId: "t-q2", attemptId: attEng, summary: "done" },
      engRef,
    );
    expect(done.isError, done.text).toBe(false);

    await rig.engine.advanceRun(run.runId);
    const s2 = (await rig.engine.getRun(run.runId))!;
    const rev1Ref = s2.members["reviewer-1"]!.agentRef;
    const rev2Ref = s2.members["reviewer-2"]!.agentRef;
    const rev1Att = s2.tasks["t-q2-rev-1"]!.activeAttemptId!;
    const rev2Att = s2.tasks["t-q2-rev-2"]!.activeAttemptId!;

    // 1st pass: pending quorum -> MUST NOT revoke or archive writer or either reviewer
    const pass1 = await rig.router.callMemberTool(
      "member_verdict",
      { runId: run.runId, taskId: "t-q2-rev-1", attemptId: rev1Att, verdict: "pass", summary: "ok 1" },
      rev1Ref,
    );
    expect(pass1.isError, pass1.text).toBe(false);
    expect((pass1.data as { mergeEnqueued: boolean }).mergeEnqueued).toBe(false);
    expect(rig.engine.leaseRegistry.isSessionRevoked(engRef)).toBe(false);
    expect(rig.engine.leaseRegistry.isSessionRevoked(rev1Ref)).toBe(false);
    expect(archiveCallsFor(rig.driver, engRef)).toHaveLength(0);
    expect(archiveCallsFor(rig.driver, rev1Ref)).toHaveLength(0);

    // 2nd pass: quorum reached & pushed to MergeQueue -> ALL 3 revoked & archived immediately!
    const pass2 = await rig.router.callMemberTool(
      "member_verdict",
      { runId: run.runId, taskId: "t-q2-rev-2", attemptId: rev2Att, verdict: "pass", summary: "ok 2" },
      rev2Ref,
    );
    expect(pass2.isError, pass2.text).toBe(false);
    expect((pass2.data as { mergeEnqueued: boolean }).mergeEnqueued).toBe(true);
    expect(rig.engine.leaseRegistry.isSessionRevoked(engRef)).toBe(true);
    expect(rig.engine.leaseRegistry.isSessionRevoked(rev1Ref)).toBe(true);
    expect(rig.engine.leaseRegistry.isSessionRevoked(rev2Ref)).toBe(true);
    expect(archiveCallsFor(rig.driver, engRef)).toHaveLength(1);
    expect(archiveCallsFor(rig.driver, rev1Ref)).toHaveLength(1);
    expect(archiveCallsFor(rig.driver, rev2Ref)).toHaveLength(1);

    // Also verify retire & close revoke sessions synchronously
    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "t-retire-probe",
            kind: "research",
            title: "Probe",
            role: "researcher-1",
            isolation: "read-only",
            inScope: [],
            verifyCommands: [],
          }),
        ],
      },
      rig.captainRef,
    );
    const s3 = (await rig.engine.getRun(run.runId))!;
    const resRef = s3.members["researcher-1"]!.agentRef;
    expect(rig.engine.leaseRegistry.isSessionRevoked(resRef)).toBe(false);

    const retired = await routeCaptainTool(
      rig.engine,
      "orch_role",
      { action: "retire", runId: run.runId, role: "researcher-1", reason: "done" },
      rig.captainRef,
    );
    expect(retired.isError).toBeFalsy();
    expect(rig.engine.leaseRegistry.isSessionRevoked(resRef)).toBe(true);

    // Spawn another task then close run -> revokes its session too
    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "t-close-probe",
            kind: "research",
            title: "Close probe",
            role: "researcher-2",
            isolation: "read-only",
            inScope: [],
            verifyCommands: [],
          }),
        ],
      },
      rig.captainRef,
    );
    const s4 = (await rig.engine.getRun(run.runId))!;
    const res2Ref = s4.members["researcher-2"]!.agentRef;
    expect(rig.engine.leaseRegistry.isSessionRevoked(res2Ref)).toBe(false);
    const closed = await routeCaptainTool(
      rig.engine,
      "orch_run",
      { action: "close", runId: run.runId, confirmDisband: true, reason: "end" },
      rig.captainRef,
    );
    expect(closed.isError).toBeFalsy();
    expect(rig.engine.leaseRegistry.isSessionRevoked(res2Ref)).toBe(true);
  });

  it("does not revoke or archive a participant that still holds another active lease on terminal merge enqueue", async () => {
    const rig = await createRig();
    const run = await startActiveRun(rig, "run-b2-protect-busy");

    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "t-prot",
            title: "Protected slice",
            role: "engineer-1",
            inScope: ["src/app.ts"],
            verifyCommands: ['node -e "process.exit(0)"'],
          }),
          makeTaskInput({
            id: "t-prot-rev",
            kind: "review",
            title: "Review protected slice",
            role: "reviewer-1",
            reviewedTaskId: "t-prot",
            isolation: "read-only",
            after: ["t-prot"],
            inScope: [],
            verifyCommands: [],
          }),
        ],
      },
      rig.captainRef,
    );

    const s1 = (await rig.engine.getRun(run.runId))!;
    const engRef = s1.members["engineer-1"]!.agentRef;
    const attEng = s1.tasks["t-prot"]!.activeAttemptId!;
    const wt = s1.leases[attEng]!.worktreePath!;
    await fs.writeFile(path.join(wt, "src", "app.ts"), "export const v = 4;\n", "utf8");
    await rig.router.callMemberTool(
      "member_task",
      { action: "done", runId: run.runId, taskId: "t-prot", attemptId: attEng, summary: "done" },
      engRef,
    );
    await rig.engine.advanceRun(run.runId);

    // Inject another live lease held by engRef
    await rig.store.withRunLock(run.runId, async () => {
      const cur = (await rig.store.loadSnapshot(run.runId))!;
      const added = addTasksToRun(
        cur,
        [
          makeTaskInput({
            id: "t-other-live",
            kind: "research",
            title: "Other live task",
            role: "engineer-1",
            isolation: "read-only",
            inScope: [],
            verifyCommands: [],
          }),
        ],
        Date.now(),
      );
      if (!added.ok) throw new Error(added.error.message);
      const leased = issueLease(
        added.value.state,
        {
          attemptId: "att-live-other",
          taskId: "t-other-live",
          role: "engineer-1",
          agentRef: engRef,
          baseCommit: null,
          worktreePath: null,
          branchName: null,
        },
        Date.now(),
      );
      if (!leased.ok) throw new Error(leased.error.message);
      await rig.engine.persistAndEmit(leased.value.state, leased.value.events);
    });

    const s2 = (await rig.engine.getRun(run.runId))!;
    const revRef = s2.members["reviewer-1"]!.agentRef;
    const revAtt = s2.tasks["t-prot-rev"]!.activeAttemptId!;
    const pass = await routeMemberTool(
      rig.engine,
      "member_verdict",
      { runId: run.runId, taskId: "t-prot-rev", attemptId: revAtt, verdict: "pass", summary: "ok" },
      revRef,
    );
    expect(pass.isError).toBeFalsy();
    // engRef holds another live lease -> protected!
    expect(rig.engine.leaseRegistry.isSessionRevoked(engRef)).toBe(false);
    expect(archiveCallsFor(rig.driver, engRef)).toHaveLength(0);
    // revRef is idle with no other live lease -> revoked & archived!
    expect(rig.engine.leaseRegistry.isSessionRevoked(revRef)).toBe(true);
    expect(archiveCallsFor(rig.driver, revRef)).toHaveLength(1);
  });

  it("Gate 2 allows same-host remote-env reuse (targetCwd === null) while keeping strict non-null cwd matching for local isolations", () => {
    const captainRef: AgentRef = { hostId: "local", workspaceId: "ws", agentId: "captain" };
    const winRef: AgentRef = { hostId: "exusiai", workspaceId: "ws-win", agentId: "win-1" };
    const now = 1_700_000_000_000;
    const winMember = makeMember("windows-ui-tester-1", winRef, {
      provider: "deepseek-harness-native",
      model: "byr/deepseek-v4.1-flash",
      lastSeenAt: now - 10_000,
    });
    const remoteTask = makeTask({
      id: "win-2",
      role: "windows-ui-tester-1",
      kind: "verification",
      isolation: "remote-env",
      status: "todo",
    });
    const makeRemoteSession = (cwd: string | null = null) => ({
      sessionId: "msess_remote_win_1",
      runId: "r-win",
      role: "windows-ui-tester-1",
      agentRef: winRef,
      cwd,
      provider: "deepseek-harness-native",
      model: "byr/deepseek-v4.1-flash",
      lastTaskId: "win-1",
      lastLineageRoot: null,
      lastReviewedLineageRoot: null,
      idleSince: now - 10_000,
      activeLease: null,
      revoked: false,
      createdAt: now - 60_000,
    });

    // Same hostId + both cwd === null -> PASS
    expect(
      evaluateIdleReuseEligibility({
        captainRef,
        existingMember: winMember,
        fallbackEndpoint: undefined,
        transportMode: "direct-mcp",
        session: makeRemoteSession(null),
        targetCwd: null,
        routeHostId: "exusiai",
        targetTask: remoteTask,
        tasks: { "win-2": remoteTask },
        now,
      }),
    ).toMatchObject({ eligible: true, category: "windows-ui-tester" });

    // Different hostId -> FAIL Gate 2
    expect(
      evaluateIdleReuseEligibility({
        captainRef,
        existingMember: winMember,
        fallbackEndpoint: undefined,
        transportMode: "direct-mcp",
        session: makeRemoteSession(null),
        targetCwd: null,
        routeHostId: "other-host",
        targetTask: remoteTask,
        tasks: { "win-2": remoteTask },
        now,
      }),
    ).toMatchObject({ eligible: false, failedGate: 2, reason: "remote_host_mismatch" });

    // Non-null existing cwd for remote-env null targetCwd -> FAIL Gate 2
    expect(
      evaluateIdleReuseEligibility({
        captainRef,
        existingMember: winMember,
        fallbackEndpoint: undefined,
        transportMode: "direct-mcp",
        session: makeRemoteSession("/some/local/path"),
        targetCwd: null,
        routeHostId: "exusiai",
        targetTask: remoteTask,
        tasks: { "win-2": remoteTask },
        now,
      }),
    ).toMatchObject({ eligible: false, failedGate: 2, reason: "cwd_mismatch" });

    // Missing routeHostId -> FAIL Gate 2
    expect(
      evaluateIdleReuseEligibility({
        captainRef,
        existingMember: winMember,
        fallbackEndpoint: undefined,
        transportMode: "direct-mcp",
        session: makeRemoteSession(null),
        targetCwd: null,
        targetTask: remoteTask,
        tasks: { "win-2": remoteTask },
        now,
      }),
    ).toMatchObject({ eligible: false, failedGate: 2, reason: "unknown_remote_host" });

    // Local isolations still strictly reject null cwd even when hostId matches
    for (const isolation of ["worktree", "read-only", "shared-soft"] as const) {
      const localTask = makeTask({
        id: `local-${isolation}`,
        role: "windows-ui-tester-1",
        kind: "verification",
        isolation,
        status: "todo",
      });
      expect(
        evaluateIdleReuseEligibility({
          captainRef,
          existingMember: winMember,
          fallbackEndpoint: undefined,
          transportMode: "direct-mcp",
          session: makeRemoteSession(null),
          targetCwd: null,
          routeHostId: "exusiai",
          targetTask: localTask,
          tasks: { [localTask.id]: localTask },
          now,
        }),
      ).toMatchObject({ eligible: false, failedGate: 2, reason: "unknown_cwd" });
    }
  });

  it("rolls back hot-reuse lease and falls back cleanly to fresh spawn when sendMessage returns false", async () => {
    const rig = await createRig();
    const run = await startActiveRun(rig, "run-b2-send-false-fallback");

    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "t-fb-1",
            kind: "research",
            title: "Research 1",
            role: "researcher-1",
            isolation: "read-only",
            inScope: [],
            verifyCommands: [],
          }),
        ],
      },
      rig.captainRef,
    );
    const s1 = (await rig.engine.getRun(run.runId))!;
    const ref1 = s1.members["researcher-1"]!.agentRef;
    const token1 = spawnCallsForRole(rig.driver, "researcher-1")[0]!.spec.mcpEndpoint!.bearerToken;
    await rig.router.callMemberTool(
      "member_task",
      {
        action: "done",
        runId: run.runId,
        taskId: "t-fb-1",
        attemptId: s1.tasks["t-fb-1"]!.activeAttemptId!,
        summary: "done",
      },
      ref1,
    );

    // Intentionally do NOT emit turn_finished so MockHostDriver.sendMessage(queueIfBusy: false) returns false.
    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "t-fb-2",
            kind: "research",
            title: "Research 2",
            role: "researcher-1",
            isolation: "read-only",
            inScope: [],
            verifyCommands: [],
          }),
        ],
      },
      rig.captainRef,
    );

    const s2 = (await rig.engine.getRun(run.runId))!;
    const ref2 = s2.members["researcher-1"]!.agentRef;
    expect(s2.tasks["t-fb-2"]!.status).toBe("doing");
    expect(s2.tasks["t-fb-2"]!.activeAttemptId).toBeTruthy();
    expect(s2.tasks["t-fb-2"]!.leaseEpoch).toBe(2);
    expect(ref2.agentId).not.toBe(ref1.agentId);
    expect(spawnCallsForRole(rig.driver, "researcher-1")).toHaveLength(2);
    expect(archiveCallsFor(rig.driver, ref1)).toHaveLength(1);
    expect(rig.engine.leaseRegistry.resolveSession(extractSessionPublicId(token1)!)?.revoked).toBe(true);
    const token2 = spawnCallsForRole(rig.driver, "researcher-1")[1]!.spec.mcpEndpoint!.bearerToken;
    expect(rig.engine.leaseRegistry.resolveSession(extractSessionPublicId(token2)!)?.activeLease).toMatchObject({
      attemptId: s2.tasks["t-fb-2"]!.activeAttemptId,
      taskId: "t-fb-2",
      leaseEpoch: 2,
      status: "active",
    });
    const wal = await rig.store.readWalEvents(run.runId);
    expect(
      wal.some(
        (ev) => ev.type === "lease.revoked" && ev.reason === "idle_reuse_send_failed",
      ),
    ).toBe(true);
    expect(rig.engine.concurrency.activeCount("dev")).toBe(1);
  });

  // ── B2 repair-r1 regression tests ──────────────────────────────────────────

  it("B2-B1: terminal archive emitting agent_closed does not retire roles or deadlock subsequent slices; Gate 1 rejects agentArchived", async () => {
    const rig = await createRig();
    // Simulate real Paseo/ACP behavior: archiveAgent emits agent_closed.
    const origArchive = rig.driver.archiveAgent.bind(rig.driver);
    rig.driver.archiveAgent = async (ref: AgentRef) => {
      await origArchive(ref);
      rig.driver.emitHostEvent({
        type: "agent_closed",
        agentRef: ref,
        at: Date.now(),
      });
    };

    const run = await startActiveRun(rig, "run-b2-b1-agent-closed");
    const addRes = await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "t-slice-1",
            title: "Slice 1",
            kind: "implementation",
            role: "engineer-1",
            isolation: "worktree",
            inScope: ["s1.txt"],
            verifyCommands: ["node -e \"process.exit(0)\""],
          }),
          makeTaskInput({
            id: "t-slice-1-rev",
            kind: "review",
            title: "Review Slice 1",
            role: "reviewer-1",
            reviewedTaskId: "t-slice-1",
            isolation: "read-only",
            after: ["t-slice-1"],
            inScope: [],
            verifyCommands: [],
          }),
          makeTaskInput({
            id: "t-slice-2",
            title: "Slice 2",
            kind: "implementation",
            role: "engineer-1",
            isolation: "worktree",
            inScope: ["s2.txt"],
            verifyCommands: ["node -e \"process.exit(0)\""],
            after: ["t-slice-1-rev"],
          }),
          makeTaskInput({
            id: "t-slice-2-rev",
            kind: "review",
            title: "Review Slice 2",
            role: "reviewer-1",
            reviewedTaskId: "t-slice-2",
            isolation: "read-only",
            after: ["t-slice-2"],
            inScope: [],
            verifyCommands: [],
          }),
        ],
      },
      rig.captainRef,
    );
    expect(addRes.isError, addRes.text).toBeFalsy();

    const s1 = (await rig.engine.getRun(run.runId))!;
    const engRef1 = s1.members["engineer-1"]!.agentRef;
    const att1 = s1.tasks["t-slice-1"]!.activeAttemptId!;
    const wt1 = s1.leases[att1]!.worktreePath;
    await fs.writeFile(path.join(wt1, "s1.txt"), "one\n", "utf8");
    const done1 = await routeMemberTool(
      rig.engine,
      "member_task",
      {
        action: "done",
        runId: run.runId,
        taskId: "t-slice-1",
        attemptId: att1,
        summary: "slice 1 done",
        changedFiles: ["s1.txt"],
      },
      engRef1,
    );
    expect(done1.isError, done1.text).toBeFalsy();
    await rig.engine.advanceRun(run.runId);

    const sRev = (await rig.engine.getRun(run.runId))!;
    const revTask1 = sRev.tasks["t-slice-1-rev"]!;
    const revRef1 = sRev.members["reviewer-1"]!.agentRef;
    const revAtt1 = revTask1.activeAttemptId!;
    const pass1 = await routeMemberTool(
      rig.engine,
      "member_verdict",
      {
        runId: run.runId,
        taskId: revTask1.id,
        attemptId: revAtt1,
        verdict: "pass",
        summary: "looks good",
      },
      revRef1,
    );
    expect(pass1.isError, pass1.text).toBeFalsy();

    // Wait briefly for host events to settle
    await new Promise((resolve) => setTimeout(resolve, 25));

    const postPass = (await rig.engine.getRun(run.runId))!;
    expect(postPass.members["engineer-1"]!.state).not.toBe("retired");
    expect(postPass.members["reviewer-1"]!.state).not.toBe("retired");
    expect(postPass.members["engineer-1"]!.tier).toBe("dev");
    expect(rig.engine.isAgentIntentionallyArchived(engRef1)).toBe(true);
    expect(rig.engine.isAgentIntentionallyArchived(revRef1)).toBe(true);

    // No false-alarm [agent_closed] notice emitted for either role
    const allNotes = postPass.captainOutbox ?? [];
    expect(allNotes.some((n) => n.text.includes("[agent_closed]"))).toBe(false);

    // Advance dispatches slice 2 cleanly to engineer-1 (fresh agent) and review to reviewer-1!
    await rig.engine.advanceRun(run.runId);
    const s2 = (await rig.engine.getRun(run.runId))!;
    expect(s2.tasks["t-slice-2"]!.status).toBe("doing");
    expect(s2.members["engineer-1"]!.agentRef.agentId).not.toBe(engRef1.agentId);

    // Complete slice 2 and confirm reviewer-1 also receives review-2 cleanly
    const engRef2 = s2.members["engineer-1"]!.agentRef;
    const att2 = s2.tasks["t-slice-2"]!.activeAttemptId!;
    await fs.writeFile(path.join(s2.leases[att2]!.worktreePath, "s2.txt"), "two\n", "utf8");
    const done2 = await routeMemberTool(
      rig.engine,
      "member_task",
      {
        action: "done",
        runId: run.runId,
        taskId: "t-slice-2",
        attemptId: att2,
        summary: "slice 2 done",
        changedFiles: ["s2.txt"],
      },
      engRef2,
    );
    expect(done2.isError, done2.text).toBeFalsy();
    await rig.engine.advanceRun(run.runId);
    const sRev2 = (await rig.engine.getRun(run.runId))!;
    const revTask2 = sRev2.tasks["t-slice-2-rev"]!;
    expect(revTask2.status).toBe("doing");
    expect(sRev2.members["reviewer-1"]!.agentRef.agentId).not.toBe(revRef1.agentId);

    // Pure Gate 1 check: proxy-relay archived agent is rejected
    expect(
      evaluateIdleReuseEligibility({
        captainRef: rig.captainRef,
        existingMember: makeMember("engineer-1", engRef1, {
          tier: "dev",
          state: "idle",
          transportMode: "proxy-relay",
        }),
        fallbackEndpoint: undefined,
        transportMode: "proxy-relay",
        agentArchived: true,
        existingCwd: "/repo/wt",
        targetCwd: "/repo/wt",
        targetTask: makeTask({
          id: "t-slice-1-repair-r1",
          role: "engineer-1",
          kind: "code",
          parentTaskId: "t-slice-1",
          rootTaskId: "t-slice-1",
        }),
        tasks: {
          "t-slice-1": makeTask({ id: "t-slice-1", role: "engineer-1", kind: "code" }),
        },
        now: Date.now(),
      }),
    ).toMatchObject({ eligible: false, failedGate: 1, reason: "agent_archived" });
  });

  it("B2-H1: terminal pass revokes/archives only participating AgentRefs and skips already-closed historical agents", async () => {
    const rig = await createRig();
    const run = await startActiveRun(rig, "run-b2-h1-no-collateral");

    const addRes = await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "t-slice-1",
            title: "Slice 1",
            kind: "implementation",
            role: "engineer-1",
            isolation: "worktree",
            inScope: ["s1.txt"],
            verifyCommands: ["node -e \"process.exit(0)\""],
          }),
          makeTaskInput({
            id: "t-slice-1-rev",
            kind: "review",
            title: "Review Slice 1",
            role: "reviewer-1",
            reviewedTaskId: "t-slice-1",
            isolation: "read-only",
            after: ["t-slice-1"],
            inScope: [],
            verifyCommands: [],
          }),
        ],
      },
      rig.captainRef,
    );
    expect(addRes.isError, addRes.text).toBeFalsy();

    const s1 = (await rig.engine.getRun(run.runId))!;
    const engA = s1.members["engineer-1"]!.agentRef;
    const att1 = s1.tasks["t-slice-1"]!.activeAttemptId!;
    const wt1 = s1.leases[att1]!.worktreePath;
    await fs.writeFile(path.join(wt1, "s1.txt"), "one\n", "utf8");
    const done1 = await routeMemberTool(
      rig.engine,
      "member_task",
      {
        action: "done",
        runId: run.runId,
        taskId: "t-slice-1",
        attemptId: att1,
        summary: "slice 1 done",
        changedFiles: ["s1.txt"],
      },
      engA,
    );
    expect(done1.isError, done1.text).toBeFalsy();
    await rig.engine.advanceRun(run.runId);

    // Simulate engineer-1 having moved on to an unrelated idle fresh agent eng-B for t-slice-2,
    // and add an already-closed historical lease agent eng-old on t-slice-1.
    const engB: AgentRef = { hostId: "local", workspaceId: engA.workspaceId, agentId: "eng-B-slice2" };
    const engOld: AgentRef = { hostId: "local", workspaceId: engA.workspaceId, agentId: "eng-old-closed" };
    const sessionB = rig.engine.leaseRegistry.issueSession({
      runId: run.runId,
      role: "engineer-1",
      agentRef: engB,
      cwd: "/tmp/wt-slice-2",
      provider: "antigravity",
      model: "gemini-helium-high",
      lastTaskId: "t-slice-2",
      activeLease: null,
      now: Date.now(),
    });
    const origGetState = rig.driver.getAgentState.bind(rig.driver);
    rig.driver.getAgentState = async (ref: AgentRef) => {
      if (ref.agentId === engOld.agentId) return "closed";
      return origGetState(ref);
    };

    await rig.store.withRunLock(run.runId, async () => {
      const cur = (await rig.store.loadSnapshot(run.runId))!;
      const next = {
        ...cur,
        members: {
          ...cur.members,
          "engineer-1": {
            ...cur.members["engineer-1"]!,
            agentRef: engB,
            state: "idle" as const,
            activeTaskId: null,
            activeAttemptId: null,
          },
        },
        leases: {
          ...cur.leases,
          "att-old-hist": {
            ...cur.leases[att1]!,
            attemptId: "att-old-hist",
            agentRef: engOld,
            status: "revoked" as const,
          },
        },
      };
      await rig.engine.persistAndEmit(next, []);
    });

    const sRev = (await rig.engine.getRun(run.runId))!;
    const revTask1 = sRev.tasks["t-slice-1-rev"]!;
    const pass1 = await routeMemberTool(
      rig.engine,
      "member_verdict",
      {
        runId: run.runId,
        taskId: revTask1.id,
        attemptId: revTask1.activeAttemptId!,
        verdict: "pass",
        summary: "ok",
      },
      sRev.members["reviewer-1"]!.agentRef,
    );
    expect(pass1.isError, pass1.text).toBeFalsy();

    // eng-A revoked & archived; eng-old skipped (already closed); eng-B completely untouched!
    expect(rig.engine.leaseRegistry.getSessionByAgent(engA)).toBeNull();
    expect(archiveCallsFor(rig.driver, engA)).toHaveLength(1);
    expect(archiveCallsFor(rig.driver, engOld)).toHaveLength(0);
    expect(rig.engine.leaseRegistry.resolveSession(sessionB.sessionId)?.revoked).toBe(false);
    expect(archiveCallsFor(rig.driver, engB)).toHaveLength(0);
  });

  it("B2-H2: /mcp enforces runId isolation before waiting_dependency, parentTaskId on propose_subtask, and ERR_LEASE_REVOKED for stale dynamic attemptId", async () => {
    const rig = await createRig({ withHttp: true });
    const run = await startActiveRun(rig, "run-b2-h2-scope");
    const addRes = await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "t-h2",
            title: "H2 task",
            kind: "implementation",
            role: "engineer-1",
            isolation: "worktree",
            inScope: ["h2.txt"],
            verifyCommands: ["node -e \"process.exit(0)\""],
          }),
          makeTaskInput({
            id: "t-h2-rev",
            kind: "review",
            title: "Review H2",
            role: "reviewer-1",
            reviewedTaskId: "t-h2",
            isolation: "read-only",
            after: ["t-h2"],
            inScope: [],
            verifyCommands: [],
          }),
        ],
      },
      rig.captainRef,
    );
    expect(addRes.isError, addRes.text).toBeFalsy();

    const s1 = (await rig.engine.getRun(run.runId))!;
    const att1 = s1.tasks["t-h2"]!.activeAttemptId!;
    const engRef1 = s1.members["engineer-1"]!.agentRef;
    const token = spawnCallsForRole(rig.driver, "engineer-1")[0]!.spec.mcpEndpoint!.bearerToken;

    await routeCaptainTool(
      rig.engine,
      "orch_tasks",
      { action: "park", runId: run.runId, taskId: "t-h2", reason: "waiting" },
      rig.captainRef,
    );

    const client = new Client({ name: "h2-client", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`${rig.url}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    });
    await client.connect(transport);
    closers.push(async () => {
      await client.close();
    });

    // Cross-run call while parked -> ERR_PERMISSION_DENIED (NOT ERR_INVALID_STATE)
    const crossRun = await client.callTool({
      name: "member_task",
      arguments: {
        action: "claim",
        runId: "run-other-B",
        taskId: "t-other",
      },
    });
    expect(crossRun.isError).toBe(true);
    expect((crossRun.structuredContent as { code: string }).code).toBe("ERR_PERMISSION_DENIED");

    // Same-run claim of another task while parked -> ERR_INVALID_STATE (waiting_dependency)
    const sameRunClaim = await client.callTool({
      name: "member_task",
      arguments: {
        action: "claim",
        runId: run.runId,
        taskId: "t-another",
      },
    });
    expect(sameRunClaim.isError).toBe(true);
    expect((sameRunClaim.structuredContent as { code: string; details?: { leaseStatus?: string } })).toMatchObject({
      code: "ERR_INVALID_STATE",
      details: { leaseStatus: "waiting_dependency" },
    });

    // propose_subtask with wrong parentTaskId -> ERR_PERMISSION_DENIED
    const badParent = await client.callTool({
      name: "member_task",
      arguments: {
        action: "propose_subtask",
        runId: run.runId,
        parentTaskId: "t-wrong-parent",
        attemptId: att1,
        title: "Sub",
        objective: "Sub task objective",
        inScope: ["x.txt"],
        rationale: "test",
      },
    });
    expect(badParent.isError).toBe(true);
    expect((badParent.structuredContent as { code: string }).code).toBe("ERR_PERMISSION_DENIED");

    // Unpark, complete t-h2, trigger repair hot-reuse -> dynamic session moves to att-2;
    // calling /mcp write with replaced att-1 returns ERR_LEASE_REVOKED!
    await routeCaptainTool(
      rig.engine,
      "orch_tasks",
      { action: "unpark", runId: run.runId, taskId: "t-h2", reason: "go" },
      rig.captainRef,
    );
    await fs.writeFile(path.join(s1.leases[att1]!.worktreePath, "h2.txt"), "ok\n", "utf8");
    const doneH2 = await routeMemberTool(
      rig.engine,
      "member_task",
      {
        action: "done",
        runId: run.runId,
        taskId: "t-h2",
        attemptId: att1,
        summary: "done",
        changedFiles: ["h2.txt"],
      },
      engRef1,
    );
    expect(doneH2.isError, doneH2.text).toBeFalsy();
    rig.driver.emitTurnFinished(engRef1);
    await rig.engine.advanceRun(run.runId);
    const sRev = (await rig.engine.getRun(run.runId))!;
    const revTask = sRev.tasks["t-h2-rev"]!;
    const needsRevH2 = await routeMemberTool(
      rig.engine,
      "member_verdict",
      {
        runId: run.runId,
        taskId: revTask.id,
        attemptId: revTask.activeAttemptId!,
        verdict: "needs_revision",
        summary: "fix",
        findings: [
          { id: "F1", severity: "high", file: "h2.txt", problem: "fix", requiredFix: "fix" },
        ],
      },
      sRev.members["reviewer-1"]!.agentRef,
    );
    expect(needsRevH2.isError, needsRevH2.text).toBeFalsy();
    await rig.engine.advanceRun(run.runId);
    const sRep = (await rig.engine.getRun(run.runId))!;
    expect(sRep.tasks["t-h2-repair-r1"]!.activeAttemptId).not.toBe(att1);

    const staleWrite = await client.callTool({
      name: "member_task",
      arguments: {
        action: "done",
        runId: run.runId,
        taskId: "t-h2-repair-r1",
        attemptId: att1,
        summary: "stale",
        changedFiles: ["h2.txt"],
      },
    });
    expect(staleWrite.isError).toBe(true);
    expect((staleWrite.structuredContent as { code: string }).code).toBe("ERR_LEASE_REVOKED");
  });

  it("B2-M1: tampered/wrong-secret/unsigned msess_* tokens are rejected with 401 and error payloads do not leak raw Bearer secret", async () => {
    const rig = await createRig({ withHttp: true });
    const run = await startActiveRun(rig, "run-b2-m1-hmac");
    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "t-m1",
            title: "M1 task",
            kind: "research",
            role: "researcher-1",
            isolation: "read-only",
            inScope: ["."],
            verifyCommands: [],
          }),
        ],
      },
      rig.captainRef,
    );
    const validToken = spawnCallsForRole(rig.driver, "researcher-1")[0]!.spec.mcpEndpoint!.bearerToken;
    const publicId = extractSessionPublicId(validToken)!;
    expect(validToken).toContain(".");
    expect(validToken).not.toBe(publicId);

    const tampered = `${validToken}X`;
    const otherAuth = new McpAuthAuthority("completely-different-secret");
    const wrongSecret = otherAuth.signSessionToken(publicId);

    for (const bad of [publicId, tampered, wrongSecret]) {
      const res = await fetch(`${rig.url}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${bad}`,
          "content-type": "application/json",
        },
        body: "{}",
      });
      expect(res.status).toBe(401);
      const bodyText = await res.text();
      expect(JSON.parse(bodyText).code).toBe("ERR_PERMISSION_DENIED");
      expect(bodyText).not.toContain(validToken);
      expect(bodyText).not.toContain(bad);
    }

    // Revoke session and verify 403 payload does not leak raw Bearer token or full publicId
    rig.engine.leaseRegistry.revokeSession(publicId, "security_check");
    const revRes = await fetch(`${rig.url}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${validToken}`,
        "content-type": "application/json",
      },
      body: "{}",
    });
    expect(revRes.status).toBe(403);
    const revText = await revRes.text();
    expect(JSON.parse(revText).code).toBe("ERR_LEASE_REVOKED");
    expect(revText).not.toContain(validToken);
    expect(revText).not.toContain(publicId);
  });

  it("B2-M2: orch_role(spawn/upgrade) on direct-mcp tier issues msess_* session with mcpEndpoint and avoids double-spawn", async () => {
    const rig = await createRig();
    const run = await startActiveRun(rig, "run-b2-m2-role-spawn");

    const spawned = await routeCaptainTool(
      rig.engine,
      "orch_role",
      {
        action: "spawn",
        runId: run.runId,
        role: "researcher-1",
        tier: "dev",
      },
      rig.captainRef,
    );
    expect(spawned.isError, spawned.text).toBeFalsy();
    const spawnCalls = spawnCallsForRole(rig.driver, "researcher-1");
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]!.spec.mcpEndpoint?.bearerToken).toMatch(/^msess_.+\..+$/);
    const s1 = (await rig.engine.getRun(run.runId))!;
    const ref1 = s1.members["researcher-1"]!.agentRef;
    const sess1 = rig.engine.leaseRegistry.getSessionByAgent(ref1)!;
    expect(sess1.activeLease).toBeNull();
    expect(sess1.revoked).toBe(false);
    expect(archiveCallsFor(rig.driver, ref1)).toHaveLength(0);

    // Upgrade researcher-1 to reviewer tier (also direct-mcp): issues new session & revokes old
    const upgraded = await routeCaptainTool(
      rig.engine,
      "orch_role",
      {
        action: "upgrade",
        runId: run.runId,
        role: "researcher-1",
        targetTier: "reviewer",
        reason: "need reviewer tier",
      },
      rig.captainRef,
    );
    expect(upgraded.isError, upgraded.text).toBeFalsy();
    const afterUpgradeSpawns = spawnCallsForRole(rig.driver, "researcher-1");
    expect(afterUpgradeSpawns).toHaveLength(2);
    expect(afterUpgradeSpawns[1]!.spec.mcpEndpoint?.bearerToken).toMatch(/^msess_.+\..+$/);
    const s2 = (await rig.engine.getRun(run.runId))!;
    const ref2 = s2.members["researcher-1"]!.agentRef;
    expect(rig.engine.leaseRegistry.resolveSession(sess1.sessionId)?.revoked).toBe(true);
    expect(rig.engine.leaseRegistry.getSessionByAgent(ref2)?.activeLease).toBeNull();
    expect(rig.engine.leaseRegistry.getSessionByAgent(ref2)?.revoked).toBe(false);
    expect(archiveCallsFor(rig.driver, ref2)).toHaveLength(0);
  });

  it("B2-M3: leaseRegistry is not mutated when persistAndEmit fails on park/unpark/cancel/pauseRun", async () => {
    const rig = await createRig();
    const run = await startActiveRun(rig, "run-b2-m3-persist-guard");
    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "t-m3",
            title: "M3 task",
            kind: "research",
            role: "researcher-1",
            isolation: "read-only",
            inScope: ["."],
            verifyCommands: [],
          }),
        ],
      },
      rig.captainRef,
    );

    const token = spawnCallsForRole(rig.driver, "researcher-1")[0]!.spec.mcpEndpoint!.bearerToken;
    const publicId = extractSessionPublicId(token)!;
    expect(rig.engine.leaseRegistry.resolveSession(publicId)?.activeLease?.status).toBe("active");

    const spy = vi.spyOn(rig.engine, "persistAndEmit").mockRejectedValueOnce(new Error("disk full"));
    const failedPark = await routeCaptainTool(
      rig.engine,
      "orch_tasks",
      { action: "park", runId: run.runId, taskId: "t-m3", reason: "dep" },
      rig.captainRef,
    );
    spy.mockRestore();
    expect(failedPark.isError).toBe(true);
    expect(rig.engine.leaseRegistry.resolveSession(publicId)?.activeLease?.status).toBe("active");

    // Real park succeeds -> now fail unpark persist
    await routeCaptainTool(
      rig.engine,
      "orch_tasks",
      { action: "park", runId: run.runId, taskId: "t-m3", reason: "dep" },
      rig.captainRef,
    );
    expect(rig.engine.leaseRegistry.resolveSession(publicId)?.activeLease?.status).toBe("waiting_dependency");

    const spy2 = vi.spyOn(rig.engine, "persistAndEmit").mockRejectedValueOnce(new Error("disk full"));
    const failedUnpark = await routeCaptainTool(
      rig.engine,
      "orch_tasks",
      { action: "unpark", runId: run.runId, taskId: "t-m3", reason: "ready" },
      rig.captainRef,
    );
    spy2.mockRestore();
    expect(failedUnpark.isError).toBe(true);
    expect(rig.engine.leaseRegistry.resolveSession(publicId)?.activeLease?.status).toBe("waiting_dependency");

    // Fail cancel persist -> activeLease remains waiting_dependency (not unbound)
    const spyCancel = vi.spyOn(rig.engine, "persistAndEmit").mockRejectedValueOnce(new Error("disk full"));
    const failedCancel = await routeCaptainTool(
      rig.engine,
      "orch_tasks",
      { action: "cancel", runId: run.runId, taskId: "t-m3", reason: "nope" },
      rig.captainRef,
    );
    spyCancel.mockRestore();
    expect(failedCancel.isError).toBe(true);
    expect(rig.engine.leaseRegistry.resolveSession(publicId)?.activeLease?.status).toBe("waiting_dependency");

    // Fail pauseRun persist -> activeLease remains waiting_dependency (not unbound/revoked)
    const spy3 = vi.spyOn(rig.engine, "persistAndEmit").mockRejectedValueOnce(new Error("disk full"));
    await expect(
      rig.engine.pauseRun(run.runId, "manual pause"),
    ).rejects.toThrow("disk full");
    spy3.mockRestore();
    expect(rig.engine.leaseRegistry.resolveSession(publicId)?.activeLease?.status).toBe("waiting_dependency");
  });

  it("B2-L1: evaluateIdleReuseEligibility rejects transportMode mismatch at Gate 1", () => {
    const captainRef: AgentRef = { hostId: "local", workspaceId: "ws", agentId: "captain" };
    const engRef: AgentRef = { hostId: "local", workspaceId: "ws", agentId: "eng-1" };
    const res = evaluateIdleReuseEligibility({
      captainRef,
      existingMember: makeMember("engineer-1", engRef, {
        tier: "dev",
        state: "idle",
        transportMode: "direct-mcp",
      }),
      fallbackEndpoint: undefined,
      transportMode: "proxy-relay",
      existingCwd: "/repo/wt",
      targetCwd: "/repo/wt",
      targetTask: makeTask({
        id: "t1-repair-r1",
        role: "engineer-1",
        kind: "code",
        parentTaskId: "t1",
        rootTaskId: "t1",
      }),
      tasks: {
        t1: makeTask({ id: "t1", role: "engineer-1", kind: "code" }),
      },
      now: Date.now(),
    });
    expect(res).toMatchObject({
      eligible: false,
      failedGate: 1,
      reason: "transport_mode_mismatch",
    });
  });

  it("B2-R2-H1(a): reassign on maxConcurrency:1 tier releases slot and aborts before advanceRun so task dispatches immediately", async () => {
    const routes = makeB2Routes();
    routes.tiers.dev!.maxConcurrency = 1;
    const rig = await createRig({ routes });
    const run = await startActiveRun(rig, "run-b2-r2-h1-reassign");

    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "t-h1a",
            title: "Reassign task",
            kind: "research",
            role: "researcher-1",
            isolation: "read-only",
            inScope: ["."],
            verifyCommands: [],
          }),
        ],
      },
      rig.captainRef,
    );

    const before = (await rig.engine.getRun(run.runId))!;
    expect(before.tasks["t-h1a"]?.status).toBe("doing");
    const oldAttemptId = before.tasks["t-h1a"]!.activeAttemptId!;
    const oldRef = before.members["researcher-1"]!.agentRef;
    const oldSess = rig.engine.leaseRegistry.getSessionByAgent(oldRef)!;
    expect(oldSess.activeLease?.attemptId).toBe(oldAttemptId);

    const order: string[] = [];
    const origAbort = rig.driver.abortAgent.bind(rig.driver);
    vi.spyOn(rig.driver, "abortAgent").mockImplementation(async (ref) => {
      order.push("abortAgent");
      return origAbort(ref);
    });
    const origRelease = rig.engine.releaseLeaseTier.bind(rig.engine);
    vi.spyOn(rig.engine, "releaseLeaseTier").mockImplementation((attemptId) => {
      order.push(`releaseLeaseTier:${attemptId}`);
      return origRelease(attemptId);
    });
    const origUnbind = rig.engine.leaseRegistry.unbindByAttempt.bind(rig.engine.leaseRegistry);
    vi.spyOn(rig.engine.leaseRegistry, "unbindByAttempt").mockImplementation((runId, attemptId, opts) => {
      order.push(`unbindByAttempt:${attemptId}`);
      return origUnbind(runId, attemptId, opts);
    });
    const origAdvance = rig.engine.advanceRun.bind(rig.engine);
    vi.spyOn(rig.engine, "advanceRun").mockImplementation(async (runId) => {
      order.push("advanceRun");
      return origAdvance(runId);
    });

    const res = await routeCaptainTool(
      rig.engine,
      "orch_tasks",
      {
        action: "reassign",
        runId: run.runId,
        taskId: "t-h1a",
        targetRole: "researcher-2",
        reason: "reroute to second researcher",
      },
      rig.captainRef,
    );
    expect(res.isError, res.text).toBeFalsy();

    expect(order.indexOf("abortAgent")).toBeGreaterThanOrEqual(0);
    expect(order.indexOf(`releaseLeaseTier:${oldAttemptId}`)).toBeGreaterThan(order.indexOf("abortAgent"));
    expect(order.indexOf(`unbindByAttempt:${oldAttemptId}`)).toBeGreaterThan(order.indexOf("abortAgent"));
    expect(order.indexOf("advanceRun")).toBeGreaterThan(order.indexOf(`releaseLeaseTier:${oldAttemptId}`));
    expect(order.indexOf("advanceRun")).toBeGreaterThan(order.indexOf(`unbindByAttempt:${oldAttemptId}`));

    const after = (await rig.engine.getRun(run.runId))!;
    expect(after.tasks["t-h1a"]?.status).toBe("doing");
    expect(after.tasks["t-h1a"]?.role).toBe("researcher-2");
    expect(after.tasks["t-h1a"]?.activeAttemptId).not.toBe(oldAttemptId);
    expect(after.leases[oldAttemptId]?.status).toBe("revoked");
    expect(rig.engine.leaseRegistry.resolveSession(oldSess.sessionId)?.activeLease).toBeNull();
    expect(after.members["researcher-2"]?.state).toBe("working");
  });

  it("B2-R2-H1(b): cancelling active direct-mcp researcher-* task unbinds session before advanceRun so queued task hot-reuses same agent/msess_*", async () => {
    const routes = makeB2Routes();
    routes.tiers.dev!.maxConcurrency = 1;
    const rig = await createRig({ routes });
    const run = await startActiveRun(rig, "run-b2-r2-h1-cancel-reuse");

    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "t-r1",
            title: "First research",
            kind: "research",
            role: "researcher-1",
            isolation: "read-only",
            inScope: ["."],
            verifyCommands: [],
          }),
          makeTaskInput({
            id: "t-r2",
            title: "Queued research",
            kind: "research",
            role: "researcher-1",
            isolation: "read-only",
            inScope: ["."],
            verifyCommands: [],
          }),
        ],
      },
      rig.captainRef,
    );

    const before = (await rig.engine.getRun(run.runId))!;
    expect(before.tasks["t-r1"]?.status).toBe("doing");
    expect(before.tasks["t-r2"]?.status).toBe("todo");
    expect(spawnCallsForRole(rig.driver, "researcher-1")).toHaveLength(1);
    const tok1 = spawnCallsForRole(rig.driver, "researcher-1")[0]!.spec.mcpEndpoint!.bearerToken;
    const publicId1 = extractSessionPublicId(tok1)!;
    const ref1 = before.members["researcher-1"]!.agentRef;

    const cancelled = await routeCaptainTool(
      rig.engine,
      "orch_tasks",
      {
        action: "cancel",
        runId: run.runId,
        taskId: "t-r1",
        reason: "superseded by t-r2",
      },
      rig.captainRef,
    );
    expect(cancelled.isError, cancelled.text).toBeFalsy();

    // No duplicate agent spawned; t-r2 immediately hot-reuses the same agent & msess_* session
    expect(spawnCallsForRole(rig.driver, "researcher-1")).toHaveLength(1);
    expect(archiveCallsFor(rig.driver, ref1)).toHaveLength(0);

    const after = (await rig.engine.getRun(run.runId))!;
    expect(after.tasks["t-r1"]?.status).toBe("cancelled");
    expect(after.tasks["t-r2"]?.status).toBe("doing");
    expect(after.members["researcher-1"]?.agentRef.agentId).toBe(ref1.agentId);
    const sessAfter = rig.engine.leaseRegistry.resolveSession(publicId1)!;
    expect(sessAfter.revoked).toBe(false);
    expect(sessAfter.activeLease?.taskId).toBe("t-r2");
    expect(sessAfter.activeLease?.attemptId).toBe(after.tasks["t-r2"]!.activeAttemptId);
  });

  it("B2-R2-M1: persist failure on upgrade/retire/close keeps concurrency slots; upgrade archives oldAgent before advanceRun; retire suppresses agent_closed alert", async () => {
    const routes = makeB2Routes();
    routes.tiers.dev!.maxConcurrency = 1;
    const rig = await createRig({ routes });
    const run = await startActiveRun(rig, "run-b2-r2-m1");

    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "t-m1",
            title: "Active task",
            kind: "research",
            role: "researcher-1",
            isolation: "read-only",
            inScope: ["."],
            verifyCommands: [],
          }),
        ],
      },
      rig.captainRef,
    );

    const releaseSpy = vi.spyOn(rig.engine, "releaseLeaseTier");

    // 1a. persistAndEmit failure on upgrade does NOT release concurrency slot
    const failUpgradePersist = vi
      .spyOn(rig.engine, "persistAndEmit")
      .mockRejectedValueOnce(new Error("disk full"));
    const badUpgrade = await routeCaptainTool(
      rig.engine,
      "orch_role",
      {
        action: "upgrade",
        runId: run.runId,
        role: "researcher-1",
        targetTier: "reviewer",
        reason: "try upgrade",
      },
      rig.captainRef,
    );
    failUpgradePersist.mockRestore();
    expect(badUpgrade.isError).toBe(true);
    expect(releaseSpy).not.toHaveBeenCalled();

    // 1b. persistAndEmit failure on retire does NOT release concurrency slot
    const failRetirePersist = vi
      .spyOn(rig.engine, "persistAndEmit")
      .mockRejectedValueOnce(new Error("disk full"));
    const badRetire = await routeCaptainTool(
      rig.engine,
      "orch_role",
      {
        action: "retire",
        runId: run.runId,
        role: "researcher-1",
        reason: "try retire",
      },
      rig.captainRef,
    );
    failRetirePersist.mockRestore();
    expect(badRetire.isError).toBe(true);
    expect(releaseSpy).not.toHaveBeenCalled();

    // 1c. persistAndEmit failure on run close does NOT release concurrency slot
    const failClosePersist = vi
      .spyOn(rig.engine, "persistAndEmit")
      .mockRejectedValueOnce(new Error("disk full"));
    const badClose = await routeCaptainTool(
      rig.engine,
      "orch_run",
      {
        action: "close",
        runId: run.runId,
        confirmDisband: true,
        reason: "try close",
      },
      rig.captainRef,
    );
    failClosePersist.mockRestore();
    expect(badClose.isError).toBe(true);
    expect(releaseSpy).not.toHaveBeenCalled();

    // 2. Successful upgrade releases tier, revokes & archives oldAgent BEFORE advanceRun
    const beforeUpgrade = (await rig.engine.getRun(run.runId))!;
    const oldRef = beforeUpgrade.members["researcher-1"]!.agentRef;
    const oldAttemptId = beforeUpgrade.tasks["t-m1"]!.activeAttemptId!;
    const upgradeOrder: string[] = [];
    const origRelease = releaseSpy.getMockImplementation();
    releaseSpy.mockImplementation((attemptId) => {
      upgradeOrder.push(`releaseLeaseTier:${attemptId}`);
      return origRelease ? origRelease(attemptId) : OrchestratorEngine.prototype.releaseLeaseTier.call(rig.engine, attemptId);
    });
    const origRevokeByAgent = rig.engine.leaseRegistry.revokeByAgent.bind(rig.engine.leaseRegistry);
    vi.spyOn(rig.engine.leaseRegistry, "revokeByAgent").mockImplementation((ref, reason, now) => {
      if (ref.agentId === oldRef.agentId) upgradeOrder.push("revokeByAgent:old");
      return origRevokeByAgent(ref, reason, now);
    });
    const origArchive = rig.driver.archiveAgent.bind(rig.driver);
    let emitClosedOnArchive = false;
    vi.spyOn(rig.driver, "archiveAgent").mockImplementation(async (ref) => {
      if (ref.agentId === oldRef.agentId) upgradeOrder.push("archiveAgent:old");
      if (emitClosedOnArchive) {
        upgradeOrder.push(`archiveAgent:${ref.agentId}`);
        await rig.engine.handleHostEvent({
          type: "agent_closed",
          agentRef: ref,
          at: rig.engine.now(),
        });
      }
      return origArchive(ref);
    });
    const origAdvance = rig.engine.advanceRun.bind(rig.engine);
    vi.spyOn(rig.engine, "advanceRun").mockImplementation(async (runId) => {
      upgradeOrder.push("advanceRun");
      return origAdvance(runId);
    });

    const okUpgrade = await routeCaptainTool(
      rig.engine,
      "orch_role",
      {
        action: "upgrade",
        runId: run.runId,
        role: "researcher-1",
        targetTier: "reviewer",
        reason: "need reviewer",
      },
      rig.captainRef,
    );
    expect(okUpgrade.isError, okUpgrade.text).toBeFalsy();
    expect(upgradeOrder.indexOf(`releaseLeaseTier:${oldAttemptId}`)).toBeGreaterThanOrEqual(0);
    expect(upgradeOrder.indexOf("revokeByAgent:old")).toBeGreaterThanOrEqual(0);
    expect(upgradeOrder.indexOf("archiveAgent:old")).toBeGreaterThanOrEqual(0);
    expect(upgradeOrder.indexOf("advanceRun")).toBeGreaterThan(upgradeOrder.indexOf("revokeByAgent:old"));
    expect(upgradeOrder.indexOf("advanceRun")).toBeGreaterThan(upgradeOrder.indexOf("archiveAgent:old"));
    expect(rig.engine.isAgentIntentionallyArchived(oldRef)).toBe(true);

    // 3. Retire marks agent intentionally archived AND suppresses agent_closed emitted by archiveAgent
    const beforeRetire = (await rig.engine.getRun(run.runId))!;
    const ref2 = beforeRetire.members["researcher-1"]!.agentRef;
    upgradeOrder.length = 0;
    emitClosedOnArchive = true;
    const okRetire = await routeCaptainTool(
      rig.engine,
      "orch_role",
      {
        action: "retire",
        runId: run.runId,
        role: "researcher-1",
        reason: "done",
      },
      rig.captainRef,
    );
    expect(okRetire.isError, okRetire.text).toBeFalsy();
    expect(rig.engine.isAgentIntentionallyArchived(ref2)).toBe(true);
    expect(upgradeOrder.indexOf(`archiveAgent:${ref2.agentId}`)).toBeGreaterThanOrEqual(0);
    expect(upgradeOrder.indexOf("advanceRun")).toBeGreaterThan(upgradeOrder.indexOf(`archiveAgent:${ref2.agentId}`));

    // Also verify handleHostEvent(agent_closed) ignores retired member even if archived flag is cleared (e.g. post-restart)
    rig.engine.clearAgentIntentionallyArchived(ref2);
    await rig.engine.handleHostEvent({
      type: "agent_closed",
      agentRef: ref2,
      at: rig.engine.now(),
    });

    const afterRetire = (await rig.engine.getRun(run.runId))!;
    expect(afterRetire.members["researcher-1"]?.state).toBe("retired");
    expect(afterRetire.captainOutbox.some((n) => n.text.includes("[agent_closed]"))).toBe(false);
  });

  it("B2-R2-M2: hot-reuse withRunLock rejects concurrent member replacement (direct-mcp) and intentional archival (proxy-relay)", async () => {
    // (a) direct-mcp concurrent member replacement between pre-lock check and withRunLock
    const rig = await createRig();
    const run = await startActiveRun(rig, "run-b2-r2-m2-direct");
    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "t-old",
            title: "Initial research",
            kind: "research",
            role: "researcher-1",
            isolation: "read-only",
            inScope: ["."],
            verifyCommands: [],
          }),
        ],
      },
      rig.captainRef,
    );
    const snap1 = (await rig.engine.getRun(run.runId))!;
    const ref1 = snap1.members["researcher-1"]!.agentRef;
    const sess1 = rig.engine.leaseRegistry.getSessionByAgent(ref1)!;
    // Complete t-old so researcher-1 becomes idle with an unbound session
    const done1 = await routeMemberTool(
      rig.engine,
      "member_task",
      {
        action: "done",
        runId: run.runId,
        taskId: "t-old",
        attemptId: snap1.tasks["t-old"]!.activeAttemptId!,
        summary: "done",
      },
      ref1,
    );
    expect(done1.isError, done1.text).toBeFalsy();
    expect(rig.engine.leaseRegistry.resolveSession(sess1.sessionId)?.activeLease).toBeNull();

    // Queue t-new without triggering dispatch yet (add directly to store)
    await rig.store.withRunLock(run.runId, async () => {
      const s = (await rig.store.loadSnapshot(run.runId))!;
      const added = addTasksToRun(
        s,
        [
          makeTaskInput({
            id: "t-new",
            title: "Followup research",
            kind: "research",
            role: "researcher-1",
            isolation: "read-only",
            inScope: ["."],
            verifyCommands: [],
          }),
        ],
        rig.engine.now(),
      );
      if (!added.ok) throw new Error(added.error.message);
      await rig.engine.persistAndEmit(added.value.state, added.value.events);
    });

    const replacementRef: AgentRef = { ...ref1, agentId: "researcher-1-replacement" };
    rig.engine.leaseRegistry.issueSession({
      runId: run.runId,
      role: "researcher-1",
      agentRef: replacementRef,
      cwd: rig.repoRoot,
    });
    let injected = false;
    rig.driver.getAgentContextTokens = async () => {
      if (!injected) {
        injected = true;
        await rig.store.withRunLock(run.runId, async () => {
          const s = (await rig.store.loadSnapshot(run.runId))!;
          const m = s.members["researcher-1"]!;
          await rig.engine.persistAndEmit(
            {
              ...s,
              members: {
                ...s.members,
                "researcher-1": { ...m, agentRef: replacementRef, state: "idle" },
              },
            },
            [],
          );
        });
      }
      return 1000;
    };

    await dispatchReadyTasks(rig.engine, run.runId);
    expect(injected).toBe(true);
    // sess1 must NOT be misbound to replacementRef
    const sess1After = rig.engine.leaseRegistry.resolveSession(sess1.sessionId)!;
    expect(sess1After.activeLease).toBeNull();
    expect(sess1After.agentRef?.agentId).toBe(ref1.agentId);
    const snapAfterDirect = (await rig.engine.getRun(run.runId))!;
    expect(snapAfterDirect.tasks["t-new"]?.status).toBe("todo");

    // (b) proxy-relay concurrent intentional archival between pre-lock check and withRunLock
    const proxyRoutes = makeB2Routes();
    proxyRoutes.tiers.dev!.transportMode = "proxy-relay";
    const rig2 = await createRig({ routes: proxyRoutes });
    const run2 = await startActiveRun(rig2, "run-b2-r2-m2-proxy");
    await rig2.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run2.runId,
        tasks: [
          makeTaskInput({
            id: "t-p1",
            title: "Proxy research 1",
            kind: "research",
            role: "researcher-1",
            isolation: "read-only",
            inScope: ["."],
            verifyCommands: [],
          }),
        ],
      },
      rig2.captainRef,
    );
    const pSnap1 = (await rig2.engine.getRun(run2.runId))!;
    const pRef1 = pSnap1.members["researcher-1"]!.agentRef;
    const pDone1 = await routeMemberTool(
      rig2.engine,
      "member_task",
      {
        action: "done",
        runId: run2.runId,
        taskId: "t-p1",
        attemptId: pSnap1.tasks["t-p1"]!.activeAttemptId!,
        summary: "done",
      },
      pRef1,
    );
    expect(pDone1.isError, pDone1.text).toBeFalsy();

    await rig2.store.withRunLock(run2.runId, async () => {
      const s = (await rig2.store.loadSnapshot(run2.runId))!;
      const added = addTasksToRun(
        s,
        [
          makeTaskInput({
            id: "t-p2",
            title: "Proxy research 2",
            kind: "research",
            role: "researcher-1",
            isolation: "read-only",
            inScope: ["."],
            verifyCommands: [],
          }),
        ],
        rig2.engine.now(),
      );
      if (!added.ok) throw new Error(added.error.message);
      await rig2.engine.persistAndEmit(added.value.state, added.value.events);
    });

    let tokensChecked = false;
    let archivedDuringCheck = false;
    const origLoadSnapshot = rig2.store.loadSnapshot.bind(rig2.store);
    vi.spyOn(rig2.store, "loadSnapshot").mockImplementation(async (runId) => {
      if (tokensChecked && !archivedDuringCheck) {
        archivedDuringCheck = true;
        rig2.engine.markAgentIntentionallyArchived(pRef1);
      }
      return origLoadSnapshot(runId);
    });
    rig2.driver.getAgentContextTokens = async () => {
      tokensChecked = true;
      return 1000;
    };

    await dispatchReadyTasks(rig2.engine, run2.runId);
    expect(tokensChecked).toBe(true);
    expect(archivedDuringCheck).toBe(true);
    expect(spawnCallsForRole(rig2.driver, "researcher-1")).toHaveLength(1);
    const pSnapAfter = (await rig2.engine.getRun(run2.runId))!;
    expect(pSnapAfter.tasks["t-p2"]?.status).toBe("todo");
    expect(pSnapAfter.tasks["t-p2"]?.activeAttemptId).toBeNull();
  });
});
