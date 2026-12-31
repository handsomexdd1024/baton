import { execFile as execFileCb } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FsStore,
  addTasksToRun,
  issueLease,
  type NewTaskInput,
  type RunState,
} from "@baton/core";
import {
  GitExec,
  KernelVerifier,
  MergeQueue,
  WorktreeManager,
} from "@baton/isolation";
import {
  type AgentRef,
  type RunMode,
  type TaskContract,
  type TeamTopology,
} from "@baton/protocol";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  McpAuthAuthority,
  McpServerTransport,
  MockHostDriver,
  OrchestratorEngine,
  ToolRouter,
  buildReviewCiAttestation,
  dispatchReadyTasks,
  formatRoleConcurrencyKey,
  routeCaptainTool,
  routeMemberTool,
  verifyAndCompleteTask,
} from "@baton/server";
import {
  makeMember,
  makeTaskInput,
  makeTeamRole,
  makeTopology,
} from "../../core/test/fixtures.js";

const execFile = promisify(execFileCb);

const CAPTAIN_REF: AgentRef = {
  hostId: "local",
  workspaceId: "ws-slice-b",
  agentId: "captain-1",
};

async function createTempRepo(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "orch-slice-b-"));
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
  await fs.writeFile(path.join(dir, "README.md"), "# slice b\n", "utf8");
  await runGit(["add", "-A"]);
  await runGit(["commit", "-m", "init"]);
  return dir;
}

function makeSliceBTopology(engineerMaxConcurrency?: number): TeamTopology {
  const base = makeTopology();
  return makeTopology({
    maxActiveMembers: 10,
    roles: [
      ...base.roles.map((role) =>
        role.id === "engineer" && engineerMaxConcurrency !== undefined
          ? { ...role, maxConcurrency: engineerMaxConcurrency }
          : role,
      ),
      makeTeamRole({
        id: "reviewer-1",
        permissions: "read-only",
        allowBash: false,
        maxConcurrency: 2,
        enabledInModes: ["delegation", "team", "contract"],
        provider: "google",
        model: "gemini-helium",
        thinking: "high",
        whenToUse: "Independent review",
      }),
      makeTeamRole({
        id: "solo",
        permissions: "write",
        allowBash: true,
        maxConcurrency: 1,
        enabledInModes: ["delegation", "team", "contract"],
        provider: "openai",
        model: "gpt-5",
        thinking: "medium",
        whenToUse: "Solo worker",
      }),
    ],
  });
}

describe("v1.3.2 Slice B server runtime fixes", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  async function createRig(opts?: {
    topology?: TeamTopology;
    livenessPolicy?: { maxL1Reminders: number; zeroByteStallMs: number; idleGraceMs: number };
    now?: () => number;
  }) {
    const repoRoot = await createTempRepo();
    const storeRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-slice-b-store-"));
    tempDirs.push(repoRoot, storeRoot);
    const store = new FsStore(path.join(storeRoot, "runs"));
    const git = new GitExec();
    const worktrees = new WorktreeManager(git, repoRoot);
    const verifier = new KernelVerifier(git);
    const mergeQueue = new MergeQueue(git, worktrees, repoRoot);
    const driver = new MockHostDriver();
    const auth = new McpAuthAuthority("slice-b-secret");
    const topology = opts?.topology ?? makeSliceBTopology();
    const engine = new OrchestratorEngine({
      store,
      driver,
      worktrees,
      verifier,
      mergeQueue,
      mcpAuth: auth,
      sweepIntervalMs: 0,
      captainDebounceMs: 60_000,
      now: opts?.now,
      livenessPolicy: opts?.livenessPolicy,
      loadTeams: async () => ({ "default-dev": topology }),
    });
    const router = new ToolRouter(engine);
    return {
      repoRoot,
      storeRoot,
      store,
      git,
      worktrees,
      verifier,
      mergeQueue,
      driver,
      auth,
      topology,
      engine,
      router,
    };
  }

  type Rig = Awaited<ReturnType<typeof createRig>>;

  async function createManualRun(
    rig: Rig,
    opts?: {
      mode?: RunMode;
      testAuthorExempt?: boolean;
      integrationSmokeCommands?: string[];
      spawnRoles?: string[];
      tasks?: NewTaskInput[];
    },
  ) {
    const created = await rig.engine.createRun({
      repoRoot: rig.repoRoot,
      baseBranch: "main",
      teamName: "default-dev",
      mode: opts?.mode ?? "team",
      gate: "auto",
      language: "zh",
      captainRef: CAPTAIN_REF,
      ...(opts?.testAuthorExempt !== undefined
        ? { testAuthorExempt: opts.testAuthorExempt }
        : {}),
      ...(opts?.integrationSmokeCommands
        ? { integrationSmokeCommands: opts.integrationSmokeCommands }
        : {}),
    });
    const members: RunState["members"] = {};
    const refs: Record<string, AgentRef> = {};
    for (const role of opts?.spawnRoles ?? []) {
      const spawned = await rig.driver.spawnAgent({
        runId: created.runId,
        role,
        hostId: "local",
        workspaceId: CAPTAIN_REF.workspaceId,
        title: role,
        cwd: rig.repoRoot,
        endpoint: { provider: "mock", model: "mock-1" },
        systemPrompt: "",
        initialPrompt: "",
        env: {},
        labels: {},
        transportMode: "direct-mcp",
      });
      refs[role] = spawned.agentRef;
      members[role] = makeMember(role, spawned.agentRef);
    }
    let state: RunState = {
      ...created,
      status: "active",
      members: { ...created.members, ...members },
    };
    if (opts?.tasks && opts.tasks.length > 0) {
      const added = addTasksToRun(state, opts.tasks, rig.engine.now());
      if (!added.ok) throw new Error(added.error.message);
      state = added.value.state;
    }
    await rig.store.saveSnapshotAtomic(state);
    return { runId: created.runId, state, refs };
  }

  async function updateState(
    rig: Rig,
    runId: string,
    fn: (state: RunState, now: number) => RunState,
  ): Promise<RunState> {
    let next!: RunState;
    await rig.store.withRunLock(runId, async () => {
      const current = await rig.store.loadSnapshot(runId);
      if (!current) throw new Error(`Run "${runId}" missing`);
      next = fn(current, rig.engine.now());
      await rig.store.saveSnapshotAtomic(next);
    });
    return next;
  }

  function withLease(
    state: RunState,
    params: {
      taskId: string;
      role: string;
      agentRef: AgentRef;
      baseCommit?: string | null;
      worktreePath?: string | null;
      branchName?: string | null;
    },
    now: number,
  ): { state: RunState; attemptId: string } {
    const issued = issueLease(
      state,
      {
        taskId: params.taskId,
        role: params.role,
        agentRef: params.agentRef,
        baseCommit: params.baseCommit ?? null,
        worktreePath: params.worktreePath ?? null,
        branchName: params.branchName ?? null,
      },
      now,
    );
    if (!issued.ok) throw new Error(issued.error.message);
    return { state: issued.value.state, attemptId: issued.value.lease.attemptId };
  }

  function makeGitDiffEvidence(
    attemptId: string,
    baseCommit: string,
    resultTreeHash: string,
    now: number,
  ): NonNullable<TaskContract["evidence"]> {
    return {
      kind: "git-diff",
      attemptId,
      baseCommit,
      resultTreeHash,
      actualChangedPaths: ["src/app.ts"],
      outOfScopeViolations: [],
      commandsRun: [
        {
          command: "pnpm test",
          exitCode: 0,
          passed: true,
          durationMs: 10,
          stdoutTail: "ok",
          stderrTail: "",
          timedOut: false,
        },
      ],
      allPassed: true,
      verifiedAt: now,
    };
  }

  function findOutbox(
    state: RunState,
    predicate: (item: RunState["captainOutbox"][number]) => boolean,
  ) {
    return state.captainOutbox.find(predicate);
  }

  describe("B1 stall sweep / turn_finished attention exemption and idle sync", () => {
    it("skips attention members in reconcile sweep and returns to working on turn_finished while lease is live", async () => {
      let clock = 1_800_000_000_000;
      const rig = await createRig({
        now: () => (clock += 5),
        livenessPolicy: { maxL1Reminders: 1, zeroByteStallMs: 60_000, idleGraceMs: 10_000 },
      });
      const { runId, refs, state } = await createManualRun(rig, {
        spawnRoles: ["engineer-1"],
        tasks: [
          makeTaskInput({
            id: "t-attn",
            title: "Attention task",
            role: "engineer-1",
            isolation: "shared-soft",
            inScope: ["src/app.ts"],
            verifyCommands: [],
          }),
        ],
      });
      const leased = withLease(
        state,
        {
          taskId: "t-attn",
          role: "engineer-1",
          agentRef: refs["engineer-1"]!,
          baseCommit: null,
          worktreePath: rig.repoRoot,
          branchName: null,
        },
        rig.engine.now(),
      );
      const oldStartedAt = rig.engine.now() - 600_000;
      const prepared: RunState = {
        ...leased.state,
        leases: {
          ...leased.state.leases,
          [leased.attemptId]: {
            ...leased.state.leases[leased.attemptId]!,
            startedAt: oldStartedAt,
          },
        },
        members: {
          ...leased.state.members,
          "engineer-1": {
            ...leased.state.members["engineer-1"]!,
            state: "attention",
          },
        },
      };
      await rig.store.saveSnapshotAtomic(prepared);

      await rig.engine.reconcileSweep();
      const afterSweep = (await rig.engine.getRun(runId))!;
      expect(afterSweep.members["engineer-1"]?.state).toBe("attention");
      expect(afterSweep.tasks["t-attn"]?.status).toBe("doing");
      expect(afterSweep.leases[leased.attemptId]?.status).toBe("active");

      await rig.engine.handleHostEvent({
        type: "turn_finished",
        agentRef: refs["engineer-1"]!,
        at: rig.engine.now(),
      });
      const afterTurn = (await rig.engine.getRun(runId))!;
      expect(afterTurn.members["engineer-1"]?.state).toBe("working");
      expect(afterTurn.members["engineer-1"]?.activeAttemptId).toBe(leased.attemptId);
    });

    it("reconciles working members whose lease is revoked or missing to idle during sweep", async () => {
      const rig = await createRig();
      const { runId, refs, state } = await createManualRun(rig, {
        spawnRoles: ["engineer-1", "engineer-2"],
        tasks: [
          makeTaskInput({
            id: "t-rev",
            title: "Revoked lease task",
            role: "engineer-1",
            isolation: "shared-soft",
            inScope: ["src/app.ts"],
            verifyCommands: [],
          }),
          makeTaskInput({
            id: "t-miss",
            title: "Missing lease task",
            role: "engineer-2",
            isolation: "shared-soft",
            inScope: ["src/other.ts"],
            verifyCommands: [],
          }),
        ],
      });
      let current = state;
      const lease1 = withLease(
        current,
        {
          taskId: "t-rev",
          role: "engineer-1",
          agentRef: refs["engineer-1"]!,
          worktreePath: rig.repoRoot,
        },
        rig.engine.now(),
      );
      current = lease1.state;
      const lease2 = withLease(
        current,
        {
          taskId: "t-miss",
          role: "engineer-2",
          agentRef: refs["engineer-2"]!,
          worktreePath: rig.repoRoot,
        },
        rig.engine.now() + 1,
      );
      current = lease2.state;
      const prepared: RunState = {
        ...current,
        leases: {
          ...current.leases,
          [lease1.attemptId]: {
            ...current.leases[lease1.attemptId]!,
            status: "revoked",
          },
        },
        members: {
          ...current.members,
          "engineer-2": {
            ...current.members["engineer-2"]!,
            activeAttemptId: "att-missing",
          },
        },
        tasks: {
          ...current.tasks,
          "t-rev": {
            ...current.tasks["t-rev"]!,
            status: "cancelled",
            activeAttemptId: null,
          },
          "t-miss": {
            ...current.tasks["t-miss"]!,
            status: "cancelled",
            activeAttemptId: null,
          },
        },
      };
      await rig.store.saveSnapshotAtomic(prepared);

      await rig.engine.reconcileSweep();
      const after = (await rig.engine.getRun(runId))!;
      expect(after.members["engineer-1"]).toMatchObject({
        state: "idle",
        activeTaskId: null,
        activeAttemptId: null,
      });
      expect(after.members["engineer-2"]).toMatchObject({
        state: "idle",
        activeTaskId: null,
        activeAttemptId: null,
      });
    });

    it("returns working/stalled members without a live lease to idle on turn_finished", async () => {
      const rig = await createRig();
      const { runId, refs, state } = await createManualRun(rig, {
        spawnRoles: ["engineer-1"],
        tasks: [
          makeTaskInput({
            id: "t-idle",
            title: "Idle sync task",
            role: "engineer-1",
            isolation: "shared-soft",
            inScope: ["src/app.ts"],
            verifyCommands: [],
          }),
        ],
      });
      const leased = withLease(
        state,
        {
          taskId: "t-idle",
          role: "engineer-1",
          agentRef: refs["engineer-1"]!,
          worktreePath: rig.repoRoot,
        },
        rig.engine.now(),
      );
      const withRevoked: RunState = {
        ...leased.state,
        leases: {
          ...leased.state.leases,
          [leased.attemptId]: {
            ...leased.state.leases[leased.attemptId]!,
            status: "revoked",
          },
        },
        tasks: {
          ...leased.state.tasks,
          "t-idle": {
            ...leased.state.tasks["t-idle"]!,
            status: "todo",
            activeAttemptId: null,
          },
        },
      };
      await rig.store.saveSnapshotAtomic(withRevoked);

      await rig.engine.handleHostEvent({
        type: "turn_finished",
        agentRef: refs["engineer-1"]!,
        at: rig.engine.now(),
      });
      let after = (await rig.engine.getRun(runId))!;
      expect(after.members["engineer-1"]).toMatchObject({
        state: "idle",
        activeTaskId: null,
        activeAttemptId: null,
      });

      await updateState(rig, runId, (cur) => ({
        ...cur,
        members: {
          ...cur.members,
          "engineer-1": {
            ...cur.members["engineer-1"]!,
            state: "stalled",
            activeTaskId: null,
            activeAttemptId: null,
          },
        },
      }));
      await rig.engine.handleHostEvent({
        type: "turn_finished",
        agentRef: refs["engineer-1"]!,
        at: rig.engine.now() + 10,
      });
      after = (await rig.engine.getRun(runId))!;
      expect(after.members["engineer-1"]?.state).toBe("idle");
    });
  });

  describe("B2 ERR_LEASE_REVOKED wake + member_report escape", () => {
    it("wakes Captain with worktree/dirtyBytes when verifyAndCompleteTask hits ERR_LEASE_REVOKED", async () => {
      const rig = await createRig();
      const { runId, refs, state } = await createManualRun(rig, {
        spawnRoles: ["engineer-1"],
        tasks: [
          makeTaskInput({
            id: "t-verify",
            title: "Verify revoked task",
            role: "engineer-1",
            isolation: "shared-soft",
            inScope: ["src/app.ts"],
            verifyCommands: [],
          }),
        ],
      });
      const leased = withLease(
        state,
        {
          taskId: "t-verify",
          role: "engineer-1",
          agentRef: refs["engineer-1"]!,
          worktreePath: rig.repoRoot,
        },
        rig.engine.now(),
      );
      await rig.store.saveSnapshotAtomic({
        ...leased.state,
        leases: {
          ...leased.state.leases,
          [leased.attemptId]: {
            ...leased.state.leases[leased.attemptId]!,
            status: "revoked",
          },
        },
      });
      await fs.writeFile(
        path.join(rig.repoRoot, "dirty-slice-b.txt"),
        "0123456789",
        "utf8",
      );
      const dirtyBytes = await rig.worktrees
        .measureDirtyBytes(rig.repoRoot)
        .catch(() => null);
      const result = await verifyAndCompleteTask(rig.engine, {
        runId,
        taskId: "t-verify",
        attemptId: leased.attemptId,
        summary: "  member finished work  but lease got revoked  ",
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.code).toBe("ERR_LEASE_REVOKED");

      const after = (await rig.engine.getRun(runId))!;
      const notice = findOutbox(
        after,
        (item) => item.dedupKey === `lease_revoked_submit:t-verify:${leased.attemptId}`,
      );
      expect(notice, JSON.stringify(after.captainOutbox)).toBeDefined();
      expect(notice?.kind).toBe("lease_revoked_submit");
      expect(notice?.wakeRequired).toBe(true);
      expect(notice?.taskId).toBe("t-verify");
      expect(notice?.attemptId).toBe(leased.attemptId);
      expect(notice?.text).toContain("[lease_revoked_submit]");
      expect(notice?.text).toContain(`worktreePath: ${rig.repoRoot}`);
      expect(notice?.text).toContain("lease status: revoked");
      if (dirtyBytes !== null) {
        expect(notice?.text).toContain(`dirtyBytes: ${dirtyBytes}`);
      }
      expect(notice?.text).toContain("member finished work but lease got revoked");
      expect(notice?.text).toContain('orch_tasks(action="renew_lease"');
    });

    it("wakes Captain when member_verdict hits ERR_LEASE_REVOKED", async () => {
      const rig = await createRig();
      const { runId, refs, state } = await createManualRun(rig, {
        spawnRoles: ["engineer-1", "reviewer-1"],
        tasks: [
          makeTaskInput({
            id: "t-impl",
            title: "Implementation for review",
            role: "engineer-1",
            isolation: "shared-soft",
            inScope: ["src/app.ts"],
            verifyCommands: [],
          }),
          makeTaskInput({
            id: "t-review",
            title: "Review implementation",
            kind: "review",
            role: "reviewer-1",
            reviewedTaskId: "t-impl",
            isolation: "read-only",
            inScope: [],
            verifyCommands: [],
          }),
        ],
      });
      const leased = withLease(
        state,
        {
          taskId: "t-review",
          role: "reviewer-1",
          agentRef: refs["reviewer-1"]!,
          worktreePath: rig.repoRoot,
        },
        rig.engine.now(),
      );
      await rig.store.saveSnapshotAtomic({
        ...leased.state,
        leases: {
          ...leased.state.leases,
          [leased.attemptId]: {
            ...leased.state.leases[leased.attemptId]!,
            status: "revoked",
          },
        },
      });
      const result = await routeMemberTool(
        rig.engine,
        "member_verdict",
        {
          runId,
          taskId: "t-review",
          attemptId: leased.attemptId,
          verdict: "pass",
          summary: "review summary after revocation",
        },
        refs["reviewer-1"]!,
      );
      expect(result.isError).toBe(true);
      expect((result.data as { code?: string } | undefined)?.code).toBe(
        "ERR_LEASE_REVOKED",
      );
      const after = (await rig.engine.getRun(runId))!;
      const notice = findOutbox(
        after,
        (item) =>
          item.dedupKey === `lease_revoked_submit:t-review:${leased.attemptId}`,
      );
      expect(notice, JSON.stringify(after.captainOutbox)).toBeDefined();
      expect(notice?.kind).toBe("lease_revoked_submit");
      expect(notice?.wakeRequired).toBe(true);
      expect(notice?.text).toContain("review summary after revocation");
      expect(notice?.text).toContain(`worktreePath: ${rig.repoRoot}`);
    });

    it("allows member_report with revoked lease, missing lease, or no active lease and wakes Captain", async () => {
      const rig = await createRig();
      const { runId, refs, state } = await createManualRun(rig, {
        spawnRoles: ["engineer-1"],
        tasks: [
          makeTaskInput({
            id: "t-report",
            title: "Report task",
            role: "engineer-1",
            isolation: "shared-soft",
            inScope: ["src/app.ts"],
            verifyCommands: [],
          }),
        ],
      });
      const leased = withLease(
        state,
        {
          taskId: "t-report",
          role: "engineer-1",
          agentRef: refs["engineer-1"]!,
          worktreePath: rig.repoRoot,
        },
        rig.engine.now(),
      );
      await rig.store.saveSnapshotAtomic({
        ...leased.state,
        leases: {
          ...leased.state.leases,
          [leased.attemptId]: {
            ...leased.state.leases[leased.attemptId]!,
            status: "revoked",
          },
        },
      });
      const reportRevoked = await routeMemberTool(
        rig.engine,
        "member_report",
        {
          runId,
          kind: "blocker",
          attemptId: leased.attemptId,
          text: "blocked after revoked lease",
        },
        refs["engineer-1"]!,
      );
      expect(reportRevoked.isError, reportRevoked.text).toBeFalsy();
      expect((reportRevoked.data as { wakeRequired?: boolean }).wakeRequired).toBe(true);
      let after = (await rig.engine.getRun(runId))!;
      expect(
        findOutbox(after, (item) => item.source === "member_report" && item.text.includes("blocked after revoked lease")),
      ).toBeDefined();

      const missingAttempt = "att-ghost-missing";
      const reportMissing = await routeMemberTool(
        rig.engine,
        "member_report",
        {
          runId,
          kind: "question",
          attemptId: missingAttempt,
          text: "question with missing lease",
        },
        refs["engineer-1"]!,
      );
      expect(reportMissing.isError, reportMissing.text).toBeFalsy();
      expect((reportMissing.data as { wakeRequired?: boolean }).wakeRequired).toBe(true);
      after = (await rig.engine.getRun(runId))!;
      expect(
        findOutbox(after, (item) => item.text.includes("question with missing lease")),
      ).toBeDefined();

      await updateState(rig, runId, (cur) => ({
        ...cur,
        leases: {},
        members: {
          ...cur.members,
          "engineer-1": {
            ...cur.members["engineer-1"]!,
            state: "idle",
            activeTaskId: null,
            activeAttemptId: null,
          },
        },
      }));
      const reportNoLease = await routeMemberTool(
        rig.engine,
        "member_report",
        {
          runId,
          kind: "question",
          text: "question with no active lease",
        },
        refs["engineer-1"]!,
      );
      expect(reportNoLease.isError, reportNoLease.text).toBeFalsy();
      expect((reportNoLease.data as { wakeRequired?: boolean }).wakeRequired).toBe(true);
      after = (await rig.engine.getRun(runId))!;
      expect(
        findOutbox(after, (item) => item.text.includes("question with no active lease")),
      ).toBeDefined();
    });

    it("lets member_report bypass attemptId mismatch at MCP scope while still blocking other tools", async () => {
      const rig = await createRig();
      const { runId, refs, state } = await createManualRun(rig, {
        spawnRoles: ["engineer-1"],
        tasks: [
          makeTaskInput({
            id: "t-mcp",
            title: "MCP scope task",
            role: "engineer-1",
            isolation: "shared-soft",
            inScope: ["src/app.ts"],
            verifyCommands: [],
          }),
        ],
      });
      const leased = withLease(
        state,
        {
          taskId: "t-mcp",
          role: "engineer-1",
          agentRef: refs["engineer-1"]!,
          worktreePath: rig.repoRoot,
        },
        rig.engine.now(),
      );
      await rig.store.saveSnapshotAtomic(leased.state);
      const transport = new McpServerTransport(
        rig.router,
        rig.auth,
        rig.store,
        (claims) => rig.engine.validateActiveLease(claims),
      );
      const server = await transport.startHttp({
        host: "127.0.0.1",
        port: 0,
        auth: rig.auth,
        store: rig.store,
      });
      try {
        const token = rig.auth.mintToken({
          runId,
          taskId: "t-mcp",
          attemptId: leased.attemptId,
          leaseEpoch: leased.state.leases[leased.attemptId]!.leaseEpoch,
          role: "engineer-1",
          ttlMs: 60_000,
        });
        const client = new Client({ name: "slice-b-test", version: "1.0.0" });
        await client.connect(
          new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`), {
            requestInit: { headers: { Authorization: `Bearer ${token}` } },
          }),
        );
        try {
          const report = await client.callTool({
            name: "member_report",
            arguments: {
              runId,
              kind: "progress",
              attemptId: "att-stale-ghost",
              text: "member report escape via http",
            },
          });
          expect(report.isError).toBeFalsy();
          const blocked = await client.callTool({
            name: "member_task",
            arguments: {
              action: "show",
              runId,
              taskId: "t-mcp",
              attemptId: "att-stale-ghost",
            },
          });
          expect(blocked.isError).toBe(true);
          const blockedText = (blocked.content as Array<{ text?: string }>)
            .map((entry) => entry.text ?? "")
            .join("\n");
          expect(blockedText).toContain("ERR_PERMISSION_DENIED");
        } finally {
          await client.close();
        }
      } finally {
        await server.close();
      }
      const after = (await rig.engine.getRun(runId))!;
      expect(
        findOutbox(after, (item) => item.text.includes("member report escape via http")),
      ).toBeDefined();
    });
  });

  describe("B3 renew_lease, set_integration_smoke_commands, reassign L3 validation", () => {
    it("renews a stalled lease in place, rebinds dynamic session, and notifies original member", async () => {
      const rig = await createRig();
      const { runId, refs, state } = await createManualRun(rig, {
        spawnRoles: ["engineer-1"],
        tasks: [
          makeTaskInput({
            id: "t-renew",
            title: "Renew lease task",
            role: "engineer-1",
            isolation: "shared-soft",
            inScope: ["src/app.ts"],
            verifyCommands: [],
          }),
        ],
      });
      const leased = withLease(
        state,
        {
          taskId: "t-renew",
          role: "engineer-1",
          agentRef: refs["engineer-1"]!,
          baseCommit: "base-renew",
          worktreePath: rig.repoRoot,
          branchName: "orch/t-renew",
        },
        rig.engine.now(),
      );
      await rig.store.saveSnapshotAtomic({
        ...leased.state,
        leases: {
          ...leased.state.leases,
          [leased.attemptId]: {
            ...leased.state.leases[leased.attemptId]!,
            status: "stalled",
          },
        },
      });
      const session = rig.engine.leaseRegistry.issueSession({
        runId,
        role: "engineer-1",
        cwd: rig.repoRoot,
        provider: "mock",
        model: "mock-1",
        lastTaskId: "t-renew",
      });
      rig.engine.leaseRegistry.bindLease(
        session.sessionId,
        {
          attemptId: leased.attemptId,
          taskId: "t-renew",
          leaseEpoch: leased.state.leases[leased.attemptId]!.leaseEpoch,
          status: "stalled",
        },
        { agentRef: refs["engineer-1"]! },
      );

      const renewed = await routeCaptainTool(
        rig.engine,
        "orch_tasks",
        {
          action: "renew_lease",
          runId,
          taskId: "t-renew",
          reason: "recover stalled permission work",
        },
        CAPTAIN_REF,
      );
      expect(renewed.isError, renewed.text).toBeFalsy();
      const data = renewed.data as {
        attemptId: string;
        leaseEpoch: number;
        leaseRenewed: boolean;
        priorAttemptId: string;
        priorLeaseStatus: string;
        worktreePath: string;
        branchName: string;
        baseCommit: string;
      };
      expect(data.leaseRenewed).toBe(true);
      expect(data.priorAttemptId).toBe(leased.attemptId);
      expect(data.priorLeaseStatus).toBe("stalled");
      expect(data.attemptId).not.toBe(leased.attemptId);
      expect(data.worktreePath).toBe(rig.repoRoot);
      expect(data.branchName).toBe("orch/t-renew");
      expect(data.baseCommit).toBe("base-renew");

      const after = (await rig.engine.getRun(runId))!;
      expect(after.tasks["t-renew"]).toMatchObject({
        status: "doing",
        activeAttemptId: data.attemptId,
      });
      expect(after.leases[data.attemptId]).toMatchObject({
        status: "active",
        taskId: "t-renew",
        worktreePath: rig.repoRoot,
        branchName: "orch/t-renew",
        baseCommit: "base-renew",
      });
      expect(after.leases[leased.attemptId]?.status).toBe("stalled");
      expect(after.members["engineer-1"]).toMatchObject({
        state: "working",
        activeTaskId: "t-renew",
        activeAttemptId: data.attemptId,
      });
      expect(
        rig.engine.concurrency.activeCount(formatRoleConcurrencyKey(runId, "engineer")),
      ).toBeGreaterThanOrEqual(1);
      const rebound = rig.engine.leaseRegistry.getSessionByAgent(refs["engineer-1"]!);
      expect(rebound?.activeLease).toEqual({
        attemptId: data.attemptId,
        taskId: "t-renew",
        leaseEpoch: data.leaseEpoch,
        status: "active",
      });
      const memberMessage = rig.driver.calls.find(
        (call): call is Extract<typeof call, { method: "sendMessage" }> =>
          call.method === "sendMessage" &&
          call.agentRef.agentId === refs["engineer-1"]!.agentId,
      );
      expect(memberMessage).toBeDefined();
      expect(memberMessage?.text).toContain("[lease_renewed]");
      expect(memberMessage?.text).toContain(data.attemptId);
      expect(memberMessage?.text).toContain("member_task");
    });

    it("sets integrationSmokeCommands on active/paused runs with trim+dedupe and rejects blank/terminal runs", async () => {
      const rig = await createRig();
      const { runId } = await createManualRun(rig, {
        integrationSmokeCommands: ["old-smoke"],
      });
      const updated = await routeCaptainTool(
        rig.engine,
        "orch_run",
        {
          action: "set_integration_smoke_commands",
          runId,
          integrationSmokeCommands: [
            "  pnpm test ",
            "   ",
            "pnpm test",
            "pnpm lint",
          ],
        },
        CAPTAIN_REF,
      );
      expect(updated.isError, updated.text).toBeFalsy();
      expect(updated.data).toMatchObject({
        runId,
        integrationSmokeCommands: ["pnpm test", "pnpm lint"],
        previousIntegrationSmokeCommands: ["old-smoke"],
      });
      let after = (await rig.engine.getRun(runId))!;
      expect(after.integrationSmokeCommands).toEqual(["pnpm test", "pnpm lint"]);

      const blank = await routeCaptainTool(
        rig.engine,
        "orch_run",
        {
          action: "set_integration_smoke_commands",
          runId,
          integrationSmokeCommands: ["   ", " "],
        },
        CAPTAIN_REF,
      );
      expect(blank.isError).toBe(true);
      expect((blank.data as { code?: string } | undefined)?.code).toBe(
        "ERR_CONTRACT_VIOLATION",
      );

      const paused = await rig.engine.pauseRun(runId, "slice b pause");
      expect(paused.ok).toBe(true);
      const whilePaused = await routeCaptainTool(
        rig.engine,
        "orch_run",
        {
          action: "set_integration_smoke_commands",
          runId,
          integrationSmokeCommands: ["pnpm build"],
        },
        CAPTAIN_REF,
      );
      expect(whilePaused.isError, whilePaused.text).toBeFalsy();
      after = (await rig.engine.getRun(runId))!;
      expect(after.status).toBe("paused");
      expect(after.integrationSmokeCommands).toEqual(["pnpm build"]);

      await updateState(rig, runId, (cur) => ({ ...cur, status: "closed" }));
      const whileClosed = await routeCaptainTool(
        rig.engine,
        "orch_run",
        {
          action: "set_integration_smoke_commands",
          runId,
          integrationSmokeCommands: ["pnpm build"],
        },
        CAPTAIN_REF,
      );
      expect(whileClosed.isError).toBe(true);
      expect((whileClosed.data as { code?: string } | undefined)?.code).toBe(
        "ERR_INVALID_STATE",
      );
    });

    it("applies L3 integrationSmokeCommands validation on reassign and allows after smoke commands are set", async () => {
      const rig = await createRig();
      const { runId, state } = await createManualRun(rig, {
        mode: "contract",
        testAuthorExempt: true,
        integrationSmokeCommands: ["node -e 0"],
        tasks: [
          makeTaskInput({
            id: "t-reassign",
            title: "Reassign L3 task",
            role: "engineer-1",
            isolation: "worktree",
            inScope: ["src/app.ts"],
            verifyCommands: [],
          }),
        ],
      });
      expect(state.tasks["t-reassign"]?.role).toBe("engineer-1");
      await updateState(rig, runId, (cur) => ({
        ...cur,
        testAuthorExempt: false,
        integrationSmokeCommands: [],
      }));
      const blocked = await routeCaptainTool(
        rig.engine,
        "orch_tasks",
        {
          action: "reassign",
          runId,
          taskId: "t-reassign",
          targetRole: "engineer-2",
          reason: "L3 check",
        },
        CAPTAIN_REF,
      );
      expect(blocked.isError).toBe(true);
      expect((blocked.data as { code?: string } | undefined)?.code).toBe(
        "ERR_CONTRACT_VIOLATION",
      );
      expect(blocked.text).toContain("set_integration_smoke_commands");
      const stillOriginal = (await rig.engine.getRun(runId))!;
      expect(stillOriginal.tasks["t-reassign"]?.role).toBe("engineer-1");

      const smokeSet = await routeCaptainTool(
        rig.engine,
        "orch_run",
        {
          action: "set_integration_smoke_commands",
          runId,
          integrationSmokeCommands: ["pnpm verify"],
        },
        CAPTAIN_REF,
      );
      expect(smokeSet.isError, smokeSet.text).toBeFalsy();
      const reassigned = await routeCaptainTool(
        rig.engine,
        "orch_tasks",
        {
          action: "reassign",
          runId,
          taskId: "t-reassign",
          targetRole: "engineer-2",
          reason: "L3 check after smoke set",
        },
        CAPTAIN_REF,
      );
      expect(reassigned.isError, reassigned.text).toBeFalsy();
      const after = (await rig.engine.getRun(runId))!;
      expect(after.tasks["t-reassign"]?.role).toBe("engineer-2");
    });
  });

  describe("B4 run-scoped concurrency isolation and starvation/dispatch wakeups", () => {
    it("isolates roleFamily concurrency slots per runId so two runs do not starve each other", async () => {
      const rig = await createRig({
        topology: makeSliceBTopology(4),
      });
      const run1 = await createManualRun(rig, {
        tasks: [
          makeTaskInput({
            id: "t-solo-1",
            title: "Solo run 1",
            role: "solo",
            isolation: "shared-soft",
            inScope: ["src/a.ts"],
            verifyCommands: [],
          }),
        ],
      });
      const run2 = await createManualRun(rig, {
        tasks: [
          makeTaskInput({
            id: "t-solo-2",
            title: "Solo run 2",
            role: "solo",
            isolation: "shared-soft",
            inScope: ["src/b.ts"],
            verifyCommands: [],
          }),
        ],
      });
      await dispatchReadyTasks(rig.engine, run1.runId);
      await dispatchReadyTasks(rig.engine, run2.runId);
      const state1 = (await rig.engine.getRun(run1.runId))!;
      const state2 = (await rig.engine.getRun(run2.runId))!;
      expect(state1.tasks["t-solo-1"]?.status).toBe("doing");
      expect(state2.tasks["t-solo-2"]?.status).toBe("doing");
      expect(state1.tasks["t-solo-1"]?.activeAttemptId).toBeTruthy();
      expect(state2.tasks["t-solo-2"]?.activeAttemptId).toBeTruthy();
      expect(rig.engine.concurrency.activeCount(`${run1.runId}:solo`)).toBe(1);
      expect(rig.engine.concurrency.activeCount(`${run2.runId}:solo`)).toBe(1);
      expect(rig.engine.concurrency.activeCount("solo")).toBe(0);
    });

    it("wakes Captain when dispatch hits concurrency starvation with zero active role leases", async () => {
      const rig = await createRig();
      const { runId, state } = await createManualRun(rig, {
        tasks: [
          makeTaskInput({
            id: "t-starve",
            title: "Starved task",
            role: "solo",
            isolation: "shared-soft",
            inScope: ["src/a.ts"],
            verifyCommands: [],
          }),
        ],
      });
      expect(state.tasks["t-starve"]?.status).toBe("todo");
      const slotKey = formatRoleConcurrencyKey(runId, "solo");
      expect(rig.engine.concurrency.acquire(slotKey, 1)).toBe(true);
      try {
        await dispatchReadyTasks(rig.engine, runId);
        const after = (await rig.engine.getRun(runId))!;
        const notice = findOutbox(
          after,
          (item) => item.dedupKey === `concurrency_starvation:${runId}:solo:t-starve`,
        );
        expect(notice, JSON.stringify(after.captainOutbox)).toBeDefined();
        expect(notice?.kind).toBe("concurrency_starvation");
        expect(notice?.wakeRequired).toBe(true);
        expect(notice?.taskId).toBe("t-starve");
        expect(notice?.text).toContain("[concurrency_starvation]");
        expect(notice?.text).toContain('"solo"');
        expect(notice?.text).toContain('"t-starve"');
      } finally {
        rig.engine.concurrency.release(slotKey);
      }
    });

    it("wakes Captain when dispatch catches a spawn failure", async () => {
      const rig = await createRig();
      const { runId } = await createManualRun(rig, {
        tasks: [
          makeTaskInput({
            id: "t-spawn-fail",
            title: "Spawn failure task",
            role: "engineer-1",
            isolation: "shared-soft",
            inScope: ["src/app.ts"],
            verifyCommands: [],
          }),
        ],
      });
      vi.spyOn(rig.driver, "spawnAgent").mockRejectedValueOnce(
        new Error("boom spawn"),
      );
      await dispatchReadyTasks(rig.engine, runId);
      const after = (await rig.engine.getRun(runId))!;
      const notice = findOutbox(
        after,
        (item) => item.dedupKey === "dispatch_failed:t-spawn-fail:engineer-1",
      );
      expect(notice, JSON.stringify(after.captainOutbox)).toBeDefined();
      expect(notice?.kind).toBe("dispatch_failed");
      expect(notice?.wakeRequired).toBe(true);
      expect(notice?.taskId).toBe("t-spawn-fail");
      expect(notice?.text).toBe(
        `[dispatch_failed] Failed to dispatch task "t-spawn-fail" to role "engineer-1": boom spawn`,
      );
    });
  });

  describe("B5 <review_target> injection for review and auto *-rereview-* tasks", () => {
    it("injects <review_target> with lease worktree coordinates for an evidence-less *-rereview-* task", async () => {
      const rig = await createRig();
      const { runId, refs, state } = await createManualRun(rig, {
        spawnRoles: ["engineer-1", "reviewer-1"],
        tasks: [
          makeTaskInput({
            id: "t-impl",
            title: "Reviewed implementation",
            role: "engineer-1",
            isolation: "shared-soft",
            inScope: ["src/app.ts"],
            verifyCommands: [],
          }),
          makeTaskInput({
            id: "t-impl-rereview-1",
            title: "Auto rereview",
            kind: "review",
            role: "reviewer-1",
            reviewedTaskId: "t-impl",
            isolation: "read-only",
            inScope: [],
            verifyCommands: [],
          }),
        ],
      });
      const leased = withLease(
        state,
        {
          taskId: "t-impl",
          role: "engineer-1",
          agentRef: refs["engineer-1"]!,
          baseCommit: "base-impl-1",
          worktreePath: "/tmp/orch-slice-b-review-wt",
          branchName: "orch/t-impl",
        },
        rig.engine.now(),
      );
      const worktreePath = "/tmp/orch-slice-b-review-wt";
      await rig.store.saveSnapshotAtomic({
        ...leased.state,
        leases: {
          ...leased.state.leases,
          [leased.attemptId]: {
            ...leased.state.leases[leased.attemptId]!,
            status: "completed",
          },
        },
        tasks: {
          ...leased.state.tasks,
          "t-impl": {
            ...leased.state.tasks["t-impl"]!,
            status: "done",
            activeAttemptId: null,
          },
          "t-impl-rereview-1": {
            ...leased.state.tasks["t-impl-rereview-1"]!,
            status: "todo",
            activeAttemptId: null,
          },
        },
      });
      await dispatchReadyTasks(rig.engine, runId);
      const packets = rig.driver.calls
        .map((call) =>
          call.method === "spawnAgent"
            ? call.spec.initialPrompt
            : call.method === "sendMessage"
              ? call.text
              : "",
        );
      const packet = packets.find((text) => text.includes("<review_target>"));
      expect(packet, packets.join("\n---\n")).toBeDefined();
      expect(packet).toContain("<reviewedTaskId>t-impl</reviewedTaskId>");
      expect(packet).toContain(
        `<worktreePath>${worktreePath}</worktreePath>`,
      );
      expect(packet).toContain("<branchName>orch/t-impl</branchName>");
      expect(packet).toContain("<baseCommit>base-impl-1</baseCommit>");
      expect(packet).toContain("<resultTreeHash>unknown</resultTreeHash>");
      expect(packet).toContain("never mis-review old main-branch code");
    });

    it("builds review_target coordinates from git-diff evidence even when diff is unavailable", async () => {
      const rig = await createRig();
      const { runId, refs, state } = await createManualRun(rig, {
        spawnRoles: ["engineer-1", "reviewer-1"],
        tasks: [
          makeTaskInput({
            id: "t-ev-impl",
            title: "Evidence implementation",
            role: "engineer-1",
            isolation: "shared-soft",
            inScope: ["src/app.ts"],
            verifyCommands: [],
          }),
          makeTaskInput({
            id: "t-ev-rereview-1",
            title: "Evidence rereview",
            kind: "review",
            role: "reviewer-1",
            reviewedTaskId: "t-ev-impl",
            isolation: "read-only",
            inScope: [],
            verifyCommands: [],
          }),
        ],
      });
      const now = rig.engine.now();
      const leased = withLease(
        state,
        {
          taskId: "t-ev-impl",
          role: "engineer-1",
          agentRef: refs["engineer-1"]!,
          baseCommit: "base-ev-1",
          worktreePath: "/tmp/orch-slice-b-evidence-wt",
          branchName: "orch/t-ev-impl",
        },
        now,
      );
      const evidence = makeGitDiffEvidence(
        leased.attemptId,
        "base-ev-from-diff",
        "treehash-from-diff",
        now,
      );
      const updated: RunState = {
        ...leased.state,
        leases: {
          ...leased.state.leases,
          [leased.attemptId]: {
            ...leased.state.leases[leased.attemptId]!,
            status: "completed",
          },
        },
        tasks: {
          ...leased.state.tasks,
          "t-ev-impl": {
            ...leased.state.tasks["t-ev-impl"]!,
            status: "done",
            activeAttemptId: null,
            evidence,
          },
        },
      };
      await rig.store.saveSnapshotAtomic(updated);
      const attestation = buildReviewCiAttestation(
        updated.tasks["t-ev-impl"]!,
        undefined,
        updated,
      );
      expect(attestation).toContain("<review_target>");
      expect(attestation).toContain("<reviewedTaskId>t-ev-impl</reviewedTaskId>");
      expect(attestation).toContain(
        "<worktreePath>/tmp/orch-slice-b-evidence-wt</worktreePath>",
      );
      expect(attestation).toContain("<branchName>orch/t-ev-impl</branchName>");
      expect(attestation).toContain("<baseCommit>base-ev-from-diff</baseCommit>");
      expect(attestation).toContain(
        "<resultTreeHash>treehash-from-diff</resultTreeHash>",
      );

      await dispatchReadyTasks(rig.engine, runId);
      const packet = rig.driver.calls
        .map((call) =>
          call.method === "spawnAgent"
            ? call.spec.initialPrompt
            : call.method === "sendMessage"
              ? call.text
              : "",
        )
        .find(
          (text) =>
            text.includes("<review_target>") &&
            text.includes("<reviewedTaskId>t-ev-impl</reviewedTaskId>"),
        );
      expect(packet).toBeDefined();
      expect(packet).toContain("<resultTreeHash>treehash-from-diff</resultTreeHash>");
      expect(packet).toContain("t-ev-rereview-1");
    });
  });
});
