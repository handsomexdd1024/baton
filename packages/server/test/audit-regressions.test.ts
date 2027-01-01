import { execFile as execFileCb } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FsStore,
  addTasksToRun,
  enqueueCaptainOutbox,
  enqueueMemberPendingDelivery,
  issueLease,
  requestApproval,
  type CaptainOutboxPolicy,
} from "@baton/core";
import {
  GitExec,
  KernelVerifier,
  MergeQueue,
  WorktreeManager,
} from "@baton/isolation";
import {
  CAPTAIN_OUTBOX_MAX_TEXT_CHARS,
  type AgentRef,
  type MergeQueueEntry,
  type TaskContract,
  type TeamTopology,
} from "@baton/protocol";
import {
  HttpIpcServer,
  McpAuthAuthority,
  MockHostDriver,
  OrchestratorEngine,
  ToolRouter,
  dispatchReadyTasks,
  formatReviewVerdictNotice,
  processMergeQueueForRun,
  verifyAndCompleteTask,
} from "@baton/server";
import {
  makeMember,
  makeTaskInput,
  makeTeamRole,
  makeTopology,
} from "../../core/test/fixtures.js";
import { isSameHostAsCaptain } from "../src/engine-dispatch.js";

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
  await runGit(dir, ["config", "user.name", "Audit Server Test"]);
  await runGit(dir, ["config", "user.email", "audit-server@orchestrator.local"]);
  await runGit(dir, ["config", "commit.gpgsign", "false"]);
  await fs.mkdir(path.join(dir, "src"), { recursive: true });
  await fs.writeFile(path.join(dir, "README.md"), "# Audit Server\n", "utf8");
  await fs.writeFile(path.join(dir, "src", "app.ts"), "export const v = 1;\n", "utf8");
  await fs.writeFile(path.join(dir, "src", "other.ts"), "export const o = 1;\n", "utf8");
  await runGit(dir, ["add", "-A"]);
  await runGit(dir, ["commit", "-m", "initial commit"]);
  return dir;
}

function parseData(res: { data?: unknown; text: string }): Record<string, unknown> {
  if (res.data && typeof res.data === "object") return res.data as Record<string, unknown>;
  return JSON.parse(res.text) as Record<string, unknown>;
}

function makeAuditTopology(): TeamTopology {
  return makeTopology({
    maxActiveMembers: 10,
    roles: [
      ...makeTopology().roles.filter((role) => role.id !== "reviewer"),
      makeTeamRole({
        id: "reviewer",
        permissions: "read-only",
        allowBash: false,
        maxConcurrency: 2,
        enabledInModes: ["delegation", "team", "contract"],
        provider: "google",
        model: "gemini-helium",
        thinking: "high",
        whenToUse: "Independent review via member_verdict.",
      }),
      makeTeamRole({
        id: "cua",
        permissions: "write",
        allowBash: true,
        maxConcurrency: 2,
        enabledInModes: ["delegation", "team", "contract"],
        host: "exusiai",
        provider: "openai",
        model: "gpt-5",
        thinking: "medium",
        whenToUse: "Remote artifact worker.",
      }),
      makeTeamRole({
        id: "windows-ui-tester",
        permissions: "write",
        allowBash: true,
        maxConcurrency: 2,
        enabledInModes: ["delegation", "team", "contract"],
        host: "exusiai",
        provider: "openai",
        model: "gpt-5",
        thinking: "medium",
        whenToUse: "Continuous remote Windows UI tester.",
      }),
      makeTeamRole({
        id: "solo",
        permissions: "write",
        allowBash: true,
        maxConcurrency: 2,
        enabledInModes: ["delegation", "team", "contract"],
        provider: "openai",
        model: "gpt-broken",
        thinking: "medium",
        whenToUse: "No-fallback worker.",
      }),
      makeTeamRole({
        id: "integrator",
        permissions: "write",
        allowBash: true,
        maxConcurrency: 1,
        enabledInModes: ["delegation", "team", "contract"],
        provider: "openai",
        model: "gpt-5",
        thinking: "medium",
        whenToUse: "Resolve merge conflicts and smoke failures.",
      }),
    ],
  });
}

function findFirstPrivateIpv4(): string | null {
  const nets = os.networkInterfaces();
  for (const entries of Object.values(nets)) {
    for (const addr of entries ?? []) {
      if (addr.internal || addr.family !== "IPv4") continue;
      if (
        addr.address.startsWith("10.") ||
        addr.address.startsWith("192.168.") ||
        /^172\.(1[6-9]|2\d|3[01])\./.test(addr.address)
      ) {
        return addr.address;
      }
    }
  }
  return null;
}

async function flushMicrotasks(ms = 40): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

describe("Audit regressions (server engine, tool routers & HTTP IPC)", () => {
  const tempDirs: string[] = [];
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (closers.length > 0) {
      await closers.pop()!().catch(() => undefined);
    }
    while (tempDirs.length > 0) {
      await fs.rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  async function spawnCaptain(driver: MockHostDriver): Promise<AgentRef> {
    const res = await driver.spawnAgent({
      runId: "meta",
      role: "captain",
      hostId: "local",
      workspaceId: "ws-audit",
      title: "captain",
      cwd: null,
      endpoint: { host: "local", provider: "openai", model: "gpt-5" },
      systemPrompt: "captain",
      initialPrompt: "",
      env: {},
      labels: {},
      transportMode: "proxy-relay",
    });
    return res.agentRef;
  }

  async function createRig(opts?: {
    repoRoot?: string;
    driver?: MockHostDriver;
    now?: () => number;
    teams?: Record<string, TeamTopology>;
    livenessPolicy?: { maxL1Reminders: number; zeroByteStallMs: number; idleGraceMs: number };
    captainDebounceMs?: number;
    captainMaxWaitMs?: number;
    captainOutboxPolicy?: Partial<CaptainOutboxPolicy>;
    autoStart?: boolean;
  }) {
    const repoRoot = opts?.repoRoot ?? (await createTempRepo("dpo-aud-srv-"));
    if (!opts?.repoRoot) tempDirs.push(repoRoot);
    const store = new FsStore(path.join(repoRoot, ".orchestrator", "runs"));
    const git = new GitExec();
    const worktrees = new WorktreeManager(git, repoRoot);
    const verifier = new KernelVerifier(git);
    const mergeQueue = new MergeQueue(git, worktrees, repoRoot);
    const driver =
      opts?.driver ??
      new MockHostDriver({
        hosts: [
          { hostId: "local", label: "Local", online: true, os: "linux", capabilities: ["code", "test"] },
          { hostId: "exusiai", label: "Windows VM", online: true, os: "windows", capabilities: ["gui", "windows"] },
        ],
        now: opts?.now,
      });
    const captainRef = await spawnCaptain(driver);
    const engine = new OrchestratorEngine({
      store,
      driver,
      worktrees,
      verifier,
      mergeQueue,
      mcpAuth: new McpAuthAuthority("audit-server-secret"),
      sweepIntervalMs: 0,
      captainDebounceMs: opts?.captainDebounceMs ?? 0,
      ...(opts?.captainMaxWaitMs !== undefined ? { captainMaxWaitMs: opts.captainMaxWaitMs } : {}),
      ...(opts?.captainOutboxPolicy !== undefined ? { captainOutboxPolicy: opts.captainOutboxPolicy } : {}),
      now: opts?.now,
      livenessPolicy: opts?.livenessPolicy,
      loadTeams: async () => opts?.teams ?? { "default-dev": makeAuditTopology() },
    });
    if (opts?.autoStart !== false) {
      await engine.start();
      closers.push(async () => {
        await engine.stop();
      });
    }
    const router = new ToolRouter(engine);
    return {
      repoRoot,
      store,
      git,
      worktrees,
      verifier,
      mergeQueue,
      driver,
      captainRef,
      engine,
      router,
    };
  }

  function captainMessages(driver: MockHostDriver, captainRef: AgentRef): string[] {
    return driver.calls
      .filter(
        (c): c is Extract<typeof c, { method: "sendMessage" }> =>
          c.method === "sendMessage" &&
          c.agentRef.agentId === captainRef.agentId &&
          c.agentRef.hostId === captainRef.hostId,
      )
      .map((c) => c.text);
  }

  async function createActiveRun(
    rig: Awaited<ReturnType<typeof createRig>>,
    runId: string,
    opts?: {
      budget?: { maxWallTimeMs?: number; maxTotalAttempts?: number; maxRepairRoundsGlobal?: number };
      smokeCommands?: string[];
      mode?: "team" | "contract";
    },
  ) {
    const run = await rig.engine.createRun({
      runId,
      repoRoot: rig.repoRoot,
      teamName: "default-dev",
      mode: opts?.mode ?? "contract",
      gate: "risk-gate",
      captainRef: rig.captainRef,
      testAuthorExempt: true,
      ...(opts?.budget ? { budget: opts.budget } : {}),
      integrationSmokeCommands: opts?.smokeCommands ?? ['node -e "process.exit(0)"'],
    });
    await rig.router.callCaptainTool(
      "orch_run",
      { action: "brief", runId, title: runId, goal: "audit regression", acceptance: ["ok"] },
      rig.captainRef,
    );
    await rig.router.callCaptainTool("orch_run", { action: "kickoff", runId }, rig.captainRef);
    return run;
  }

  it("AUD-03: wakes Captain on task completion, all-terminal, review verdict/repair, approval request, merge succeeded/conflict/smoke_failed, and budget pause, but not on cold-boot pause", async () => {
    let clock = 1_740_000_000_000;
    const rig = await createRig({ now: () => (clock += 5) });
    const run = await createActiveRun(rig, "run-aud03");

    // 1. Add implementation + review task
    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "t-impl",
            title: "Impl for AUD-03",
            role: "engineer-1",
            reviewQuorum: 1,
            inScope: ["src/app.ts"],
            verifyCommands: ['node -e "process.exit(0)"'],
            maxRepairRounds: 2,
          }),
          makeTaskInput({
            id: "t-rev",
            kind: "review",
            title: "Review t-impl",
            role: "reviewer-1",
            reviewedTaskId: "t-impl",
            isolation: "read-only",
            after: ["t-impl"],
            inScope: [],
            verifyCommands: [],
          }),
        ],
      },
      rig.captainRef,
    );

    const s1 = (await rig.engine.getRun(run.runId))!;
    const implAtt = s1.tasks["t-impl"]!.activeAttemptId!;
    const implWt = s1.leases[implAtt]!.worktreePath!;
    const implRef = s1.members["engineer-1"]!.agentRef;
    await fs.writeFile(path.join(implWt, "src", "app.ts"), "export const v = 2;\n", "utf8");

    // Task completion is queued in captainOutbox (buffered below max limit=10 while t-rev is todo);
    // force drain (slow tier / tool piggyback) delivers it to Captain.
    const doneRes = await rig.router.callMemberTool(
      "member_task",
      { action: "done", runId: run.runId, taskId: "t-impl", attemptId: implAtt, summary: "done impl" },
      implRef,
    );
    expect(doneRes.isError).toBe(false);
    await flushMicrotasks();
    await rig.engine.captainOutbox.flushCaptainOutbox(run.runId, { forceDrainPiggyback: true });
    expect(captainMessages(rig.driver, rig.captainRef).some((m) => m.includes("t-impl") && m.includes("completed"))).toBe(true);

    // Review verdict (needs_revision) + repair.spawned wake Captain
    await rig.engine.advanceRun(run.runId);
    const s2 = (await rig.engine.getRun(run.runId))!;
    const revAtt = s2.tasks["t-rev"]!.activeAttemptId!;
    const revRef = s2.members["reviewer-1"]!.agentRef;
    const revRes = parseData(
      await rig.router.callMemberTool(
        "member_verdict",
        {
          runId: run.runId,
          taskId: "t-rev",
          attemptId: revAtt,
          verdict: "needs_revision",
          summary: "bump to 3",
          findings: [{ id: "F1", severity: "high", problem: "wrong value", requiredFix: "set v=3" }],
        },
        revRef,
      ),
    );
    expect(revRes.ok).toBe(true);
    await flushMicrotasks();
    const afterVerdictMsgs = captainMessages(rig.driver, rig.captainRef);
    expect(afterVerdictMsgs.some((m) => m.includes("[review_verdict]") && m.includes("needs_revision"))).toBe(true);
    expect(afterVerdictMsgs.some((m) => m.includes("[repair_spawned]"))).toBe(true);

    // Approval requested wakes Captain
    await rig.store.withRunLock(run.runId, async () => {
      const cur = (await rig.store.loadSnapshot(run.runId))!;
      const req = requestApproval(
        cur,
        { kind: "user_confirm", summary: "ship release?", role: "captain" },
        rig.engine.now(),
      );
      await rig.engine.persistAndEmit(req.state, req.events);
    });
    await flushMicrotasks();
    expect(
      captainMessages(rig.driver, rig.captainRef).some(
        (m) => m.includes("[approval_requested]") && m.includes("ship release?"),
      ),
    ).toBe(true);

    // Complete repair + rereview -> merge_succeeded + allTasksTerminal
    await rig.engine.advanceRun(run.runId);
    const repairId = String(revRes.spawnedRepairId);
    const rereviewId = String(revRes.spawnedRereviewId);
    const s3 = (await rig.engine.getRun(run.runId))!;
    const repairAtt = s3.tasks[repairId]!.activeAttemptId!;
    const repairWt = s3.leases[repairAtt]!.worktreePath!;
    const repairRef = s3.members[s3.tasks[repairId]!.role]!.agentRef;
    await fs.writeFile(path.join(repairWt, "src", "app.ts"), "export const v = 3;\n", "utf8");
    const repDone = await rig.router.callMemberTool(
      "member_task",
      { action: "done", runId: run.runId, taskId: repairId, attemptId: repairAtt, summary: "v=3" },
      repairRef,
    );
    expect(repDone.isError).toBe(false);

    await rig.engine.advanceRun(run.runId);
    const s4 = (await rig.engine.getRun(run.runId))!;
    const rrAtt = s4.tasks[rereviewId]!.activeAttemptId!;
    const rrRef = s4.members[s4.tasks[rereviewId]!.role]!.agentRef;
    const passRes = await rig.router.callMemberTool(
      "member_verdict",
      { runId: run.runId, taskId: rereviewId, attemptId: rrAtt, verdict: "pass", summary: "ok" },
      rrRef,
    );
    expect(passRes.isError).toBe(false);

    await processMergeQueueForRun(rig.engine, run.runId);
    await flushMicrotasks();
    const afterMergeMsgs = captainMessages(rig.driver, rig.captainRef);
    expect(afterMergeMsgs.some((m) => m.includes("[merge_succeeded]"))).toBe(true);
    expect(afterMergeMsgs.some((m) => m.includes("terminal") || m.includes("[run_ready_to_deliver]"))).toBe(true);

    // Merge conflict wakes Captain and reopens the original task under debugger,
    // preserving its taskId/branch/worktree lineage instead of spawning integrate-*.
    const conflictRun = await createActiveRun(rig, "run-aud03-conflict");
    const conflictWt = await rig.worktrees.provisionWorkspace(
      conflictRun.runId,
      {
        id: "t-conf",
        grade: "contract",
        kind: "implementation",
        title: "Conflict task",
        objective: "edit src/app.ts",
        role: "engineer-1",
        after: [],
        inScope: ["src/app.ts"],
        outOfScope: [],
        acceptance: ["ok"],
        verifyCommands: [],
        isolation: "worktree",
        maxRepairRounds: 1,
        repairRound: 0,
        contractRevision: 1,
        status: "doing",
        planApprovalRequired: false,
        plan: null,
        activeAttemptId: "att-conf",
        leaseEpoch: 1,
        authorAgentRef: null,
        authorRole: null,
        evidence: null,
        verdict: null,
        summary: "",
        failureStreak: 0,
        createdAt: clock,
        updatedAt: clock,
      },
    );
    await fs.writeFile(path.join(conflictWt.worktreePath!, "src", "app.ts"), "export const v = 'branch';\n", "utf8");
    const confCommit = await rig.worktrees.commitTaskChanges(conflictWt.worktreePath!, "branch edit");
    // Advance integration branch with conflicting change on src/app.ts
    const intBranch = (await rig.engine.getRun(conflictRun.runId))!.integrationBranch;
    const intTmp = await fs.mkdtemp(path.join(os.tmpdir(), "dpo-conf-int-"));
    tempDirs.push(intTmp);
    await runGit(rig.repoRoot, ["worktree", "add", intTmp, intBranch]);
    await fs.writeFile(path.join(intTmp, "src", "app.ts"), "export const v = 'integration';\n", "utf8");
    await runGit(intTmp, ["add", "-A"]);
    await runGit(intTmp, ["commit", "-m", "integration conflicting edit"]);
    await runGit(rig.repoRoot, ["worktree", "remove", "--force", intTmp]);

    await rig.store.withRunLock(conflictRun.runId, async () => {
      const cur = (await rig.store.loadSnapshot(conflictRun.runId))!;
      const added = addTasksToRun(
        cur,
        [makeTaskInput({ id: "t-conf", title: "Conflict task", role: "engineer-1", inScope: ["src/app.ts"] })],
        rig.engine.now(),
      );
      if (!added.ok) throw new Error(added.error.message);
      const entry: MergeQueueEntry = {
        id: "mq-conf",
        taskId: "t-conf",
        attemptId: "att-conf",
        branchName: conflictWt.branchName!,
        resultTreeHash: confCommit.treeHash,
        status: "queued",
        conflictFiles: [],
        enqueuedAt: clock,
        updatedAt: clock,
      };
      await rig.engine.persistAndEmit({ ...added.value.state, mergeQueue: [entry] }, added.value.events);
    });
    await processMergeQueueForRun(rig.engine, conflictRun.runId);
    await flushMicrotasks();
    expect(captainMessages(rig.driver, rig.captainRef).some((m) => m.includes("[merge_conflict]"))).toBe(true);
    const afterConf = (await rig.engine.getRun(conflictRun.runId))!;
    const fixTask = afterConf.tasks["t-conf"];
    expect(fixTask).toMatchObject({ kind: "repair", role: "debugger", repairRound: 1 });
    expect(fixTask!.inScope).toContain("src/app.ts");
    expect(afterConf.mergeQueue.find((entry) => entry.id === "mq-conf")?.status).toBe("aborted");

    // Smoke failure uses the same-lineage debugger recovery rather than smoke-fix-*.
    const smokeRun = await createActiveRun(rig, "run-aud03-smoke", {
      smokeCommands: ['node -e "process.exit(1)"'],
    });
    const smokeWt = await rig.worktrees.provisionWorkspace(smokeRun.runId, {
      id: "t-smoke",
      grade: "contract",
      kind: "implementation",
      title: "Smoke task",
      objective: "edit src/other.ts",
      role: "engineer-1",
      after: [],
      inScope: ["src/other.ts"],
      outOfScope: [],
      acceptance: ["ok"],
      verifyCommands: [],
      isolation: "worktree",
      maxRepairRounds: 1,
      repairRound: 0,
      contractRevision: 1,
      status: "doing",
      planApprovalRequired: false,
      plan: null,
      activeAttemptId: "att-smoke",
      leaseEpoch: 1,
      authorAgentRef: null,
      authorRole: null,
      evidence: null,
      verdict: null,
      summary: "",
      failureStreak: 0,
      createdAt: clock,
      updatedAt: clock,
    });
    await fs.writeFile(path.join(smokeWt.worktreePath!, "src", "other.ts"), "export const o = 9;\n", "utf8");
    const smokeCommit = await rig.worktrees.commitTaskChanges(smokeWt.worktreePath!, "smoke edit");
    await rig.store.withRunLock(smokeRun.runId, async () => {
      const cur = (await rig.store.loadSnapshot(smokeRun.runId))!;
      const added = addTasksToRun(
        cur,
        [makeTaskInput({ id: "t-smoke", title: "Smoke task", role: "engineer-1", inScope: ["src/other.ts"] })],
        rig.engine.now(),
      );
      if (!added.ok) throw new Error(added.error.message);
      const entry: MergeQueueEntry = {
        id: "mq-smoke",
        taskId: "t-smoke",
        attemptId: "att-smoke",
        branchName: smokeWt.branchName!,
        resultTreeHash: smokeCommit.treeHash,
        status: "queued",
        conflictFiles: [],
        enqueuedAt: clock,
        updatedAt: clock,
      };
      await rig.engine.persistAndEmit({ ...added.value.state, mergeQueue: [entry] }, added.value.events);
    });
    await processMergeQueueForRun(rig.engine, smokeRun.runId);
    await flushMicrotasks();
    expect(
      captainMessages(rig.driver, rig.captainRef).some((m) =>
        m.toLowerCase().includes("smoke"),
      ),
    ).toBe(true);
    const afterSmoke = (await rig.engine.getRun(smokeRun.runId))!;
    expect(afterSmoke.tasks["t-smoke"]).toMatchObject({ kind: "repair", role: "debugger", repairRound: 1 });
    expect(afterSmoke.mergeQueue.find((entry) => entry.id === "mq-smoke")?.status).toBe("aborted");

    // Budget pause (under non-auto risk-gate!) pauses run & wakes Captain (AUD-03 + AUD-22)
    const budgetRun = await createActiveRun(rig, "run-aud03-budget", {
      budget: { maxWallTimeMs: 100 },
    });
    clock += 500;
    await dispatchReadyTasks(rig.engine, budgetRun.runId);
    const afterBudget = (await rig.engine.getRun(budgetRun.runId))!;
    expect(afterBudget.status).toBe("paused");
    expect(
      captainMessages(rig.driver, rig.captainRef).some(
        (m) => m.includes("run-aud03-budget") && m.includes("paused"),
      ),
    ).toBe(true);

    // Cold-boot pause on restart with an active run + active lease pauses the run & resets stuck merging entry WITHOUT waking Captain (AUD-03 + AUD-06)
    const coldRig = await createRig({ repoRoot: rig.repoRoot, driver: rig.driver, autoStart: false });
    const coldRun = await coldRig.engine.createRun({
      runId: "run-aud03-cold",
      repoRoot: rig.repoRoot,
      teamName: "default-dev",
      mode: "contract",
      gate: "risk-gate",
      captainRef: rig.captainRef,
      testAuthorExempt: true,
    });
    await coldRig.store.withRunLock(coldRun.runId, async () => {
      const cur = (await coldRig.store.loadSnapshot(coldRun.runId))!;
      const added = addTasksToRun(
        { ...cur, status: "active" },
        [makeTaskInput({ id: "t-cold", title: "Cold task", role: "engineer-1", inScope: ["src/app.ts"] })],
        Date.now(),
      );
      if (!added.ok) throw new Error(added.error.message);
      const leased = issueLease(
        added.value.state,
        {
          taskId: "t-cold",
          role: "engineer-1",
          agentRef: { hostId: "local", workspaceId: "ws-audit", agentId: "stale-agent" },
          baseCommit: null,
          worktreePath: null,
          branchName: null,
        },
        Date.now(),
      );
      if (!leased.ok) throw new Error(leased.error.message);
      const stuckEntry: MergeQueueEntry = {
        id: "mq-stuck-cold",
        taskId: "t-cold",
        attemptId: leased.value.lease.attemptId,
        branchName: "orch/run-aud03-cold/t-cold",
        resultTreeHash: "a".repeat(40),
        status: "merging",
        conflictFiles: [],
        enqueuedAt: Date.now(),
        updatedAt: Date.now(),
      };
      await coldRig.engine.persistAndEmit(
        { ...leased.value.state, bootId: "previous-boot-id", mergeQueue: [stuckEntry] },
        leased.value.events,
      );
    });
    const captainMessagesBeforeColdStart = captainMessages(rig.driver, rig.captainRef);
    await coldRig.engine.start();
    closers.push(async () => {
      await coldRig.engine.stop();
    });
    await flushMicrotasks();
    const afterCold = (await coldRig.engine.getRun(coldRun.runId))!;
    expect(afterCold.status).toBe("paused");
    expect(afterCold.mergeQueue.find((e) => e.id === "mq-stuck-cold")?.status).toBe("queued");
    const captainMessagesAfterColdStart = captainMessages(rig.driver, rig.captainRef);
    expect(captainMessagesAfterColdStart).toEqual(captainMessagesBeforeColdStart);
    expect(
      captainMessagesAfterColdStart.some((m) => m.includes("[cold_boot_paused]")),
    ).toBe(false);
  });

  it("AUD-04 & AUD-05: review task cannot call member_task(done); shared-soft & artifact-bundle pass member_verdict and catch drift", async () => {
    const rig = await createRig();
    // Pre-existing untracked baseline file outside task scope
    await fs.writeFile(path.join(rig.repoRoot, "baseline-noise.tmp"), "pre-existing\n", "utf8");
    const run = await createActiveRun(rig, "run-aud04-05");

    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "t-soft",
            kind: "research",
            title: "Shared-soft task",
            role: "engineer-1",
            reviewQuorum: 1,
            isolation: "shared-soft",
            inScope: ["src/app.ts"],
            verifyCommands: [],
          }),
          makeTaskInput({
            id: "r-soft",
            kind: "review",
            title: "Review shared-soft",
            role: "reviewer-1",
            reviewedTaskId: "t-soft",
            isolation: "read-only",
            after: ["t-soft"],
            inScope: [],
            verifyCommands: [],
          }),
          makeTaskInput({
            id: "t-art",
            kind: "verification",
            title: "Artifact bundle task",
            role: "cua-1",
            reviewQuorum: 1,
            isolation: "remote-env",
            inScope: [],
            verifyCommands: [],
          }),
          makeTaskInput({
            id: "r-art",
            kind: "review",
            title: "Review artifact bundle",
            role: "reviewer-2",
            reviewedTaskId: "t-art",
            isolation: "read-only",
            after: ["t-art"],
            inScope: [],
            verifyCommands: [],
          }),
        ],
      },
      rig.captainRef,
    );

    const s1 = (await rig.engine.getRun(run.runId))!;
    // Complete shared-soft task with in-scope edit only (baseline noise ignored)
    const softAtt = s1.tasks["t-soft"]!.activeAttemptId!;
    const softRef = s1.members["engineer-1"]!.agentRef;
    await fs.writeFile(path.join(rig.repoRoot, "src", "app.ts"), "export const v = 55;\n", "utf8");
    const softDone = await rig.router.callMemberTool(
      "member_task",
      { action: "done", runId: run.runId, taskId: "t-soft", attemptId: softAtt, summary: "soft done" },
      softRef,
    );
    expect(softDone.isError, softDone.text).toBe(false);

    // Complete artifact-bundle task
    const artAtt = s1.tasks["t-art"]!.activeAttemptId!;
    const artRef = s1.members["cua-1"]!.agentRef;
    const payload = Buffer.from("gui-proof-ok", "utf8");
    const saved = await rig.store.saveArtifact(run.runId, artAtt, "gui.png", payload);
    expect(saved.sha256).toBe(createHash("sha256").update(payload).digest("hex"));
    const artDone = await rig.router.callMemberTool(
      "member_task",
      {
        action: "done",
        runId: run.runId,
        taskId: "t-art",
        attemptId: artAtt,
        summary: "artifact uploaded",
        artifactPaths: [saved.path],
        assertions: [{ name: "modal_open", passed: true }],
      },
      artRef,
    );
    expect(artDone.isError).toBe(false);

    await rig.engine.advanceRun(run.runId);
    const s2 = (await rig.engine.getRun(run.runId))!;
    const rSoftAtt = s2.tasks["r-soft"]!.activeAttemptId!;
    const rSoftRef = s2.members["reviewer-1"]!.agentRef;

    // AUD-05: review task MUST be rejected on member_task(done)
    const bypass = await rig.router.callMemberTool(
      "member_task",
      { action: "done", runId: run.runId, taskId: "r-soft", attemptId: rSoftAtt, summary: "bypass" },
      rSoftRef,
    );
    expect(bypass.isError).toBe(true);
    expect(bypass.text).toContain("ERR_INVALID_STATE");
    expect(bypass.text).toContain("member_verdict");

    // AUD-04: drifting src/app.ts after shared-soft completion must be caught
    await fs.writeFile(path.join(rig.repoRoot, "src", "app.ts"), "export const v = 999;\n", "utf8");
    const drifted = await rig.router.callMemberTool(
      "member_verdict",
      { runId: run.runId, taskId: "r-soft", attemptId: rSoftAtt, verdict: "pass", summary: "drift" },
      rSoftRef,
    );
    expect(drifted.isError).toBe(true);
    expect(drifted.text).toContain("ERR_TREE_HASH_DRIFT");

    // Restore src/app.ts to exact verified content -> member_verdict(pass) succeeds
    await fs.writeFile(path.join(rig.repoRoot, "src", "app.ts"), "export const v = 55;\n", "utf8");
    const okSoft = await rig.router.callMemberTool(
      "member_verdict",
      { runId: run.runId, taskId: "r-soft", attemptId: rSoftAtt, verdict: "pass", summary: "clean" },
      rSoftRef,
    );
    expect(okSoft.isError).toBe(false);

    // AUD-04: artifact-bundle task passes member_verdict(pass)
    const rArtAtt = s2.tasks["r-art"]!.activeAttemptId!;
    const rArtRef = s2.members["reviewer-2"]!.agentRef;
    const okArt = await rig.router.callMemberTool(
      "member_verdict",
      { runId: run.runId, taskId: "r-art", attemptId: rArtAtt, verdict: "pass", summary: "artifact verified" },
      rArtRef,
    );
    expect(okArt.isError).toBe(false);
  });

  it("AUD-06: thrown processEntry transitions to failed (never stuck merging) and allows retry; commitTaskChanges failure returns ERR_VERIFY_FAILED", async () => {
    const rig = await createRig();
    const run = await createActiveRun(rig, "run-aud06-srv");

    // 1. processEntry throwing unexpectedly -> status becomes "failed", retry resets to "queued"
    await rig.store.withRunLock(run.runId, async () => {
      const cur = (await rig.store.loadSnapshot(run.runId))!;
      const entry: MergeQueueEntry = {
        id: "mq-throw",
        taskId: "t-throw",
        attemptId: "att-throw",
        branchName: "orch/run-aud06-srv/t-throw",
        resultTreeHash: "a".repeat(40),
        status: "queued",
        conflictFiles: [],
        enqueuedAt: Date.now(),
        updatedAt: Date.now(),
      };
      await rig.engine.persistAndEmit({ ...cur, mergeQueue: [entry] }, []);
    });

    const spy = vi
      .spyOn(rig.mergeQueue, "processEntry")
      .mockRejectedValueOnce(new Error("boom disk I/O"));
    await processMergeQueueForRun(rig.engine, run.runId);
    expect(spy).toHaveBeenCalledTimes(1);

    const afterThrow = (await rig.engine.getRun(run.runId))!;
    const failedEntry = afterThrow.mergeQueue.find((e) => e.id === "mq-throw")!;
    expect(failedEntry.status).toBe("failed");
    expect(failedEntry.error).toContain("boom disk I/O");

    // Verify orch_merge(retry) accepts "failed", re-queues, and triggers reprocessing (never stuck in "merging")
    const retried = parseData(
      await rig.router.callCaptainTool(
        "orch_merge",
        { action: "retry", runId: run.runId, entryId: "mq-throw" },
        rig.captainRef,
      ),
    );
    expect(retried.ok).toBe(true);
    expect((retried.entry as MergeQueueEntry).status).toBe("queued");
    await flushMicrotasks();
    expect(spy).toHaveBeenCalledTimes(2);
    const afterRetry = (await rig.engine.getRun(run.runId))!;
    expect(afterRetry.mergeQueue.find((e) => e.id === "mq-throw")?.status).toBe("failed");

    // 2. commitTaskChanges failure returns ERR_VERIFY_FAILED instead of swallowing
    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "t-commit-fail",
            title: "Commit failure test",
            role: "engineer-1",
            inScope: ["src/app.ts"],
            verifyCommands: ['node -e "process.exit(0)"'],
          }),
        ],
      },
      rig.captainRef,
    );
    const s = (await rig.engine.getRun(run.runId))!;
    const att = s.tasks["t-commit-fail"]!.activeAttemptId!;
    const wt = s.leases[att]!.worktreePath!;
    await fs.writeFile(path.join(wt, "src", "app.ts"), "export const v = 88;\n", "utf8");

    vi.spyOn(rig.worktrees, "commitTaskChanges").mockRejectedValueOnce(
      new Error("index.lock held"),
    );
    const verifyRes = await verifyAndCompleteTask(rig.engine, {
      runId: run.runId,
      taskId: "t-commit-fail",
      attemptId: att,
      summary: "should fail on commit error",
    });
    expect(verifyRes.ok).toBe(false);
    expect(verifyRes.code).toBe("ERR_VERIFY_FAILED");
    expect(verifyRes.message).toContain("index.lock held");
  });

  it("AUD-20 & AUD-21: read-only review avoids L2 stall; write L2 releases slot; host offline/online releases slot and re-dispatches", async () => {
    const rig = await createRig({
      livenessPolicy: { maxL1Reminders: 0, zeroByteStallMs: 60_000, idleGraceMs: 10_000 },
    });
    const run = await createActiveRun(rig, "run-aud20-21");

    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "t-write",
            title: "Write task",
            role: "engineer-1",
            reviewQuorum: 1,
            inScope: ["src/app.ts"],
            verifyCommands: [],
          }),
          makeTaskInput({
            id: "t-rev-ro",
            kind: "review",
            title: "Read-only review",
            role: "reviewer-1",
            reviewedTaskId: "t-write",
            isolation: "read-only",
            inScope: [],
            verifyCommands: [],
          }),
          makeTaskInput({
            id: "t-remote",
            kind: "verification",
            title: "Remote task",
            role: "cua-1",
            isolation: "remote-env",
            inScope: [],
            verifyCommands: [],
          }),
        ],
      },
      rig.captainRef,
    );

    const s0 = (await rig.engine.getRun(run.runId))!;
    const devBefore = rig.engine.concurrency.activeCount(`${run.runId}:engineer`);
    expect(devBefore).toBe(1);

    // AUD-20: read-only review turn_finished must NOT trigger L2 stall
    const revRef = s0.members["reviewer-1"]!.agentRef;
    const revAtt = s0.tasks["t-rev-ro"]!.activeAttemptId!;
    await rig.engine.handleHostEvent({
      type: "turn_finished",
      agentRef: revRef,
      lastText: "thinking...",
      at: Date.now(),
    });
    const afterRevTurn = (await rig.engine.getRun(run.runId))!;
    expect(afterRevTurn.leases[revAtt]?.status).toBe("active");
    expect(afterRevTurn.tasks["t-rev-ro"]?.status).toBe("doing");

    // AUD-20: write task L2 stall escalates task AND releases dev tier slot
    const engRef = s0.members["engineer-1"]!.agentRef;
    const engAtt = s0.tasks["t-write"]!.activeAttemptId!;
    await rig.engine.handleHostEvent({
      type: "turn_finished",
      agentRef: engRef,
      lastText: "stopped",
      at: Date.now(),
    });
    const afterWriteTurn = (await rig.engine.getRun(run.runId))!;
    expect(afterWriteTurn.leases[engAtt]?.status).toBe("stalled");
    expect(afterWriteTurn.tasks["t-write"]?.status).toBe("escalated");
    expect(rig.engine.concurrency.activeCount(`${run.runId}:engineer`)).toBe(0);

    // AUD-21: host offline releases cua slot, sets task to todo & member offline
    const remoteAtt = s0.tasks["t-remote"]!.activeAttemptId!;
    expect(rig.engine.concurrency.activeCount(`${run.runId}:cua`)).toBe(1);
    rig.driver.setHostOnline("exusiai", false);
    await flushMicrotasks();

    const afterOff = (await rig.engine.getRun(run.runId))!;
    expect(afterOff.leases[remoteAtt]?.status).toBe("host_offline");
    expect(afterOff.tasks["t-remote"]?.status).toBe("todo");
    expect(afterOff.tasks["t-remote"]?.activeAttemptId).toBeNull();
    expect(afterOff.members["cua-1"]?.state).toBe("offline");
    expect(rig.engine.concurrency.activeCount(`${run.runId}:cua`)).toBe(0);

    // AUD-21: host online restores member & re-dispatches task (remote host reboot leaves old agent non-working)
    const cuaRef = s0.members["cua-1"]!.agentRef;
    await rig.driver.abortAgent(cuaRef);
    rig.driver.setHostOnline("exusiai", true);
    await flushMicrotasks(80);
    const afterOn = (await rig.engine.getRun(run.runId))!;
    expect(afterOn.tasks["t-remote"]?.status).toBe("doing");
    expect(afterOn.tasks["t-remote"]?.activeAttemptId).toBeTruthy();
    expect(afterOn.tasks["t-remote"]?.activeAttemptId).not.toBe(remoteAtt);
    expect(afterOn.members["cua-1"]?.state).toBe("working");
  });

  it("AUD-22: paused run rejects member write tools (claim, done, release, verdict, plan.submit)", async () => {
    const rig = await createRig();
    const run = await createActiveRun(rig, "run-aud22");

    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "t-w",
            title: "Work",
            role: "engineer-1",
            reviewQuorum: 1,
            inScope: ["src/app.ts"],
            verifyCommands: [],
          }),
          makeTaskInput({
            id: "t-r",
            kind: "review",
            title: "Rev",
            role: "reviewer-1",
            reviewedTaskId: "t-w",
            isolation: "read-only",
            inScope: [],
            verifyCommands: [],
          }),
        ],
      },
      rig.captainRef,
    );

    const s0 = (await rig.engine.getRun(run.runId))!;
    const engRef = s0.members["engineer-1"]!.agentRef;
    const engAtt = s0.tasks["t-w"]!.activeAttemptId!;
    const revRef = s0.members["reviewer-1"]!.agentRef;
    const revAtt = s0.tasks["t-r"]!.activeAttemptId!;

    // Pause run via unified pauseRun
    const paused = await rig.engine.pauseRun(run.runId, "operator pause");
    expect(paused.ok).toBe(true);
    expect(rig.engine.concurrency.activeCount(`${run.runId}:engineer`)).toBe(0);

    const calls = [
      rig.router.callMemberTool(
        "member_task",
        { action: "claim", runId: run.runId, taskId: "t-w" },
        engRef,
      ),
      rig.router.callMemberTool(
        "member_task",
        { action: "done", runId: run.runId, taskId: "t-w", attemptId: engAtt, summary: "no" },
        engRef,
      ),
      rig.router.callMemberTool(
        "member_task",
        { action: "release", runId: run.runId, taskId: "t-w", attemptId: engAtt, reason: "no" },
        engRef,
      ),
      rig.router.callMemberTool(
        "member_plan",
        { action: "submit", runId: run.runId, taskId: "t-w", attemptId: engAtt, planText: "no" },
        engRef,
      ),
      rig.router.callMemberTool(
        "member_verdict",
        { runId: run.runId, taskId: "t-r", attemptId: revAtt, verdict: "pass", summary: "no" },
        revRef,
      ),
    ];
    for (const res of await Promise.all(calls)) {
      expect(res.isError).toBe(true);
      expect(res.text).toContain("ERR_INVALID_STATE");
    }
  });

  it("AUD-23: dispatchReadyTasks does not overwrite working or retired members", async () => {
    const rig = await createRig();
    const run = await createActiveRun(rig, "run-aud23");

    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "t-busy-1",
            title: "Busy 1",
            role: "engineer-1",
            inScope: ["src/app.ts"],
            verifyCommands: [],
          }),
          makeTaskInput({
            id: "t-busy-2",
            title: "Busy 2 (same role)",
            role: "engineer-1",
            inScope: ["src/other.ts"],
            verifyCommands: [],
          }),
          makeTaskInput({
            id: "t-ret",
            title: "Retired role task",
            role: "engineer-2",
            after: ["t-busy-1"],
            inScope: ["src/ret.ts"],
            verifyCommands: [],
          }),
        ],
      },
      rig.captainRef,
    );

    const s0 = (await rig.engine.getRun(run.runId))!;
    const eng1AgentId = s0.members["engineer-1"]!.agentRef.agentId;
    expect(s0.tasks["t-busy-1"]?.status).toBe("doing");
    expect(s0.tasks["t-busy-2"]?.status).toBe("todo");

    // Seed a retired engineer-2 member (post-Run-close lifecycle state) and make t-ret ready.
    await rig.store.withRunLock(run.runId, async () => {
      const cur = (await rig.store.loadSnapshot(run.runId))!;
      const retTask = cur.tasks["t-ret"]!;
      const retRef: AgentRef = {
        hostId: "local",
        workspaceId: rig.captainRef.workspaceId,
        agentId: "ag-aud23-retired-engineer-2",
      };
      await rig.engine.persistAndEmit(
        {
          ...cur,
          members: {
            ...cur.members,
            "engineer-2": makeMember("engineer-2", retRef, { state: "retired" }),
          },
          tasks: {
            ...cur.tasks,
            "t-ret": { ...retTask, after: [], status: "todo", activeAttemptId: null },
          },
        },
        [],
      );
    });
    const spawnsBefore = rig.driver.calls.filter(
      (c) => c.method === "spawnAgent" && c.spec.role === "engineer-2",
    ).length;

    await dispatchReadyTasks(rig.engine, run.runId);
    const s1 = (await rig.engine.getRun(run.runId))!;
    // engineer-1 was NOT overwritten while working
    expect(s1.members["engineer-1"]?.agentRef.agentId).toBe(eng1AgentId);
    expect(s1.tasks["t-busy-2"]?.status).toBe("todo");
    // engineer-2 was NOT revived/spawned again
    const spawnsAfter = rig.driver.calls.filter(
      (c) => c.method === "spawnAgent" && c.spec.role === "engineer-2",
    ).length;
    expect(spawnsAfter).toBe(spawnsBefore);
    expect(s1.members["engineer-2"]?.state).toBe("retired");
  });

  it("AUD-25: idle reuse issues lease BEFORE sendMessage (full initial task packet) and rolls back lease/slot/pendingDeliveries if sendMessage fails", async () => {
    const rig = await createRig();
    const run = await createActiveRun(rig, "run-aud25");

    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "t-1",
            title: "First task",
            role: "engineer-1",
            inScope: ["src/app.ts"],
            verifyCommands: [],
          }),
        ],
      },
      rig.captainRef,
    );
    const s1 = (await rig.engine.getRun(run.runId))!;
    const engRef = s1.members["engineer-1"]!.agentRef;
    const att1 = s1.tasks["t-1"]!.activeAttemptId!;
    const done1 = await rig.router.callMemberTool(
      "member_task",
      { action: "done", runId: run.runId, taskId: "t-1", attemptId: att1, summary: "done 1" },
      engRef,
    );
    expect(done1.isError, done1.text).toBe(false);

    // Enqueue idle pending delivery and keep mock agent idle
    await rig.store.withRunLock(run.runId, async () => {
      const cur = (await rig.store.loadSnapshot(run.runId))!;
      const mail = enqueueMemberPendingDelivery(
        cur,
        "engineer-1",
        { from: "captain", text: "delta-mail-item" },
        Date.now(),
      );
      if (!mail.ok) throw new Error(mail.error.message);
      await rig.engine.persistAndEmit(mail.value.state, []);
    });
    await rig.driver.abortAgent(engRef);

    // 1. Throw from sendMessage once for engRef -> must already have issued lease inside lock, then roll back lease + slot + pendingDeliveries
    let leaseWasActiveDuringSend = false;
    let capturedPacket = "";
    let failedEngOnce = false;
    const origSend = rig.driver.sendMessage.bind(rig.driver);
    const sendSpy = vi
      .spyOn(rig.driver, "sendMessage")
      .mockImplementation(async (ref, text, opts) => {
        if (!failedEngOnce && ref.agentId === engRef.agentId) {
          failedEngOnce = true;
          capturedPacket = text;
          const mid = (await rig.engine.getRun(run.runId))!;
          leaseWasActiveDuringSend = mid.tasks["t-1-repair-r1"]?.activeAttemptId !== null;
          throw new Error("simulated send failure");
        }
        return origSend(ref, text, opts);
      });

    const add2 = await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "t-1-repair-r1",
            kind: "repair",
            repairRound: 1,
            title: "Follow-up repair task",
            role: "engineer-1",
            inScope: ["src/app.ts"],
            verifyCommands: [],
          }),
        ],
      },
      rig.captainRef,
    );
    expect(add2.isError, add2.text).not.toBe(true);
    await flushMicrotasks();
    sendSpy.mockRestore();

    const afterFail = (await rig.engine.getRun(run.runId))!;
    expect(failedEngOnce, `expected idle-reuse sendMessage to ${engRef.agentId}`).toBe(true);
    expect(leaseWasActiveDuringSend).toBe(true);
    expect(capturedPacket).toContain("delta-mail-item");
    expect(capturedPacket).toContain("t-1-repair-r1");
    expect(capturedPacket).toContain("src/app.ts");
    expect(afterFail.tasks["t-1-repair-r1"]?.status).toBe("todo");
    expect(afterFail.tasks["t-1-repair-r1"]?.activeAttemptId).toBeNull();
    expect(rig.engine.concurrency.activeCount(`${run.runId}:engineer`)).toBe(0);
    expect(
      afterFail.members["engineer-1"]?.pendingDeliveries.some((m) => m.text === "delta-mail-item"),
    ).toBe(true);

    // 2. Retry dispatch -> succeeds with full packet + pending delivery & consumes it
    await dispatchReadyTasks(rig.engine, run.runId);
    const afterOk = (await rig.engine.getRun(run.runId))!;
    expect(afterOk.tasks["t-1-repair-r1"]?.status).toBe("doing");
    expect(afterOk.members["engineer-1"]?.agentRef.agentId).toBe(engRef.agentId);
    expect(afterOk.members["engineer-1"]?.pendingDeliveries).toHaveLength(0);
  });

  it("AUD-26: member_task(claim) enforces flat role maxConcurrency limit with ERR_CONCURRENCY_LIMIT", async () => {
    const baseTeam = makeAuditTopology();
    const singleSlotTopology = makeTopology({
      ...baseTeam,
      roles: baseTeam.roles.map((role) =>
        role.id === "engineer" ? { ...role, maxConcurrency: 1 } : role,
      ),
    });
    const rig = await createRig({ teams: { "default-dev": singleSlotTopology } });
    const run = await createActiveRun(rig, "run-aud26");

    await rig.store.withRunLock(run.runId, async () => {
      const cur = (await rig.store.loadSnapshot(run.runId))!;
      const added = addTasksToRun(
        cur,
        [
          makeTaskInput({ id: "t-c1", title: "C1", role: "engineer-1", inScope: ["src/app.ts"], verifyCommands: [] }),
          makeTaskInput({ id: "t-c2", title: "C2", role: "engineer-2", inScope: ["src/other.ts"], verifyCommands: [] }),
        ],
        Date.now(),
      );
      if (!added.ok) throw new Error(added.error.message);
      const ref1: AgentRef = { hostId: "local", workspaceId: "ws-audit", agentId: "eng-1-claim" };
      const ref2: AgentRef = { hostId: "local", workspaceId: "ws-audit", agentId: "eng-2-claim" };
      const makeIdleMember = (role: string, ref: AgentRef) => ({
        role,
        agentRef: ref,
        state: "idle",
        activeTaskId: null,
        activeAttemptId: null,
        pendingDeliveries: [],
        transportMode: "direct-mcp",
        degradedCapabilities: [],
        spawnedAt: Date.now(),
        lastSeenAt: Date.now(),
      });
      await rig.engine.persistAndEmit(
        {
          ...added.value.state,
          members: {
            "engineer-1": makeIdleMember("engineer-1", ref1),
            "engineer-2": makeIdleMember("engineer-2", ref2),
          },
        },
        added.value.events,
      );
    });

    const s0 = (await rig.engine.getRun(run.runId))!;
    const ref1 = s0.members["engineer-1"]!.agentRef;
    const ref2 = s0.members["engineer-2"]!.agentRef;

    const c1 = await rig.router.callMemberTool(
      "member_task",
      { action: "claim", runId: run.runId, taskId: "t-c1" },
      ref1,
    );
    expect(c1.isError).toBe(false);
    expect(rig.engine.concurrency.activeCount(`${run.runId}:engineer`)).toBe(1);

    const c2 = await rig.router.callMemberTool(
      "member_task",
      { action: "claim", runId: run.runId, taskId: "t-c2" },
      ref2,
    );
    expect(c2.isError).toBe(true);
    expect(c2.text).toContain("ERR_CONCURRENCY_LIMIT");
    expect(c2.text).toContain("max=1");
    expect(rig.engine.concurrency.activeCount(`${run.runId}:engineer`)).toBe(1);
  });

  it("AUD-27: member_report(blocker) wakes captain via outbox and member_task(done) preserves foreign-epoch pendingDeliveries", async () => {
    const rig = await createRig();
    const run = await createActiveRun(rig, "run-aud27");

    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({ id: "t-b1", title: "B1", role: "engineer-1", inScope: ["src/app.ts"], verifyCommands: [] }),
          makeTaskInput({ id: "t-b2", title: "B2", role: "engineer-2", inScope: ["src/other.ts"], verifyCommands: [] }),
        ],
      },
      rig.captainRef,
    );

    const s0 = (await rig.engine.getRun(run.runId))!;
    const ref1 = s0.members["engineer-1"]!.agentRef;
    const att1 = s0.tasks["t-b1"]!.activeAttemptId!;

    // Blocker report from engineer-1 wakes captain via <orchestrator_inbox>
    const reported = await rig.router.callMemberTool(
      "member_report",
      {
        runId: run.runId,
        kind: "blocker",
        text: "API contract mismatch blocking t-b1",
      },
      ref1,
    );
    expect(reported.isError).toBe(false);
    expect(
      rig.driver.calls.some(
        (c) =>
          c.method === "sendMessage" &&
          c.agentRef.agentId === rig.captainRef.agentId &&
          c.opts.queueIfBusy === true &&
          c.opts.busyBehavior === "queue" &&
          c.text.includes("<orchestrator_inbox") &&
          c.text.includes("API contract mismatch blocking t-b1"),
      ),
    ).toBe(true);

    // Put a current-epoch delivery and a foreign-epoch/foreign-attempt delivery into engineer-1's pendingDeliveries, then bump epoch
    await rig.store.withRunLock(run.runId, async () => {
      const cur = (await rig.store.loadSnapshot(run.runId))!;
      const m1 = enqueueMemberPendingDelivery(
        cur,
        "engineer-1",
        {
          from: "captain",
          text: "foreign-epoch-mail",
          attemptId: "att-foreign",
          leaseEpoch: 1,
        },
        Date.now(),
      );
      if (!m1.ok) throw new Error(m1.error.message);
      const bumped = {
        ...m1.value.state,
        tasks: {
          ...m1.value.state.tasks,
          "t-b1": { ...m1.value.state.tasks["t-b1"]!, leaseEpoch: 2 },
        },
        leases: {
          ...m1.value.state.leases,
          [att1]: { ...m1.value.state.leases[att1]!, leaseEpoch: 2 },
        },
      };
      const m2 = enqueueMemberPendingDelivery(
        bumped,
        "engineer-1",
        { from: "captain", text: "current-epoch-mail" },
        Date.now(),
      );
      if (!m2.ok) throw new Error(m2.error.message);
      await rig.engine.persistAndEmit(m2.value.state, []);
    });

    const doneRes = parseData(
      await rig.router.callMemberTool(
        "member_task",
        { action: "done", runId: run.runId, taskId: "t-b1", attemptId: att1, summary: "done b1" },
        ref1,
      ),
    );
    expect(doneRes.ok).toBe(true);
    expect((doneRes.piggybackMessages as Array<{ text: string }>).map((m) => m.text)).toEqual([
      "current-epoch-mail",
    ]);
    const afterDone = (await rig.engine.getRun(run.runId))!;
    expect(
      afterDone.members["engineer-1"]?.pendingDeliveries.map((m) => m.text),
    ).toEqual(["foreign-epoch-mail"]);
  });

  it("AUD-29: provider_error with no fallback escalates task and notifies Captain", async () => {
    const rig = await createRig();
    const run = await createActiveRun(rig, "run-aud29");

    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "t-nofb",
            title: "No fallback task",
            role: "solo-1",
            inScope: ["src/app.ts"],
            verifyCommands: [],
          }),
        ],
      },
      rig.captainRef,
    );

    const s0 = (await rig.engine.getRun(run.runId))!;
    const soloRef = s0.members["solo-1"]!.agentRef;
    rig.driver.emitProviderError(soloRef, "RATE_LIMIT", "429 permanent");
    await flushMicrotasks();

    const after = (await rig.engine.getRun(run.runId))!;
    expect(after.tasks["t-nofb"]?.status).toBe("escalated");
    expect(after.tasks["t-nofb"]?.activeAttemptId).toBeNull();
    expect(rig.engine.concurrency.activeCount(`${run.runId}:solo`)).toBe(0);
    expect(
      captainMessages(rig.driver, rig.captainRef).some(
        (m) => m.includes("[provider_error]") && m.includes("escalated"),
      ),
    ).toBe(true);
  });

  it("AUD-31: HTTP IPC refuses non-loopback private bind without ipcToken and enforces Bearer / x-ipc-token auth when configured", async () => {
    const rig = await createRig();
    const ipc = new HttpIpcServer(rig.engine);
    const privateIp = findFirstPrivateIpv4() ?? "192.168.13.3";

    // Without ipcToken -> refuses to start
    await expect(ipc.start({ host: privateIp, port: 0 })).rejects.toThrow(
      /ERR_PERMISSION_DENIED/,
    );

    // With ipcToken -> binds and enforces auth (skip listen assertion only if synthetic fallback IP isn't local)
    if (findFirstPrivateIpv4() === null) return;
    const token = "super-secret-ipc-token-audit";
    const handle = await ipc.start({
      host: privateIp,
      port: 0,
      ipcToken: token,
      heartbeatMs: 60_000,
    });
    closers.push(handle.close);

    // Missing token -> 401
    expect((await fetch(`${handle.endpoint}/runs`)).status).toBe(401);
    // Wrong token -> 401
    expect(
      (
        await fetch(`${handle.endpoint}/runs`, {
          headers: { authorization: "Bearer wrong-token" },
        })
      ).status,
    ).toBe(401);
    // Correct Bearer token -> 200
    expect(
      (
        await fetch(`${handle.endpoint}/runs`, {
          headers: { authorization: `Bearer ${token}` },
        })
      ).status,
    ).toBe(200);
    // Correct x-ipc-token header -> 200
    expect(
      (
        await fetch(`${handle.endpoint}/runs`, {
          headers: { "x-ipc-token": token },
        })
      ).status,
    ).toBe(200);
  });

  it("REV-02: deliver MUST reject when merge queue contains a failed entry (captain tool & HTTP IPC)", async () => {
    const rig = await createRig();
    const run = await createActiveRun(rig, "run-rev02-failed-deliver");
    const mainBefore = await runGit(rig.repoRoot, ["rev-parse", "main"]);

    await rig.store.withRunLock(run.runId, async () => {
      const state = (await rig.store.loadSnapshot(run.runId))!;
      const failedEntry: MergeQueueEntry = {
        id: "mq-failed-rev02",
        taskId: "t-missing",
        attemptId: "att-failed-rev02",
        branchName: "orch/run-rev02-failed-deliver/t-missing",
        resultTreeHash: "a".repeat(40),
        status: "failed",
        conflictFiles: [],
        error: "branch missing before merge",
        enqueuedAt: state.updatedAt,
        updatedAt: state.updatedAt,
      };
      await rig.engine.persistAndEmit(
        {
          ...state,
          mergeQueue: [failedEntry],
        },
        [],
      );
    });

    // Captain orch_merge(deliver) must block on status === "failed"
    const toolRes = await rig.router.callCaptainTool(
      "orch_merge",
      {
        action: "deliver",
        runId: run.runId,
        targetBranch: "main",
        requireClean: true,
      },
      rig.captainRef,
    );
    expect(toolRes.isError).toBe(true);
    const toolData = parseData(toolRes);
    expect(toolData.code).toBe("ERR_INVALID_STATE");
    expect(JSON.stringify(toolData.details)).toContain("mq-failed-rev02");
    expect(await runGit(rig.repoRoot, ["rev-parse", "main"])).toBe(mainBefore);

    // HTTP IPC /runs/:id/merge { action: "deliver" } must also block on status === "failed"
    const ipc = new HttpIpcServer(rig.engine);
    const handle = await ipc.start({ host: "127.0.0.1", port: 0, heartbeatMs: 60_000 });
    closers.push(handle.close);
    const ipcRes = await fetch(`${handle.endpoint}/runs/${run.runId}/merge`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "deliver", targetBranch: "main", requireClean: true }),
    });
    expect(ipcRes.status).toBe(409);
    const ipcBody = (await ipcRes.json()) as { ok: boolean; code: string; details?: unknown };
    expect(ipcBody.ok).toBe(false);
    expect(ipcBody.code).toBe("ERR_INVALID_STATE");
    expect(JSON.stringify(ipcBody.details ?? ipcBody)).toContain("mq-failed-rev02");
    expect(await runGit(rig.repoRoot, ["rev-parse", "main"])).toBe(mainBefore);
  });

  it("SharedNotes: write/read/list, expectedRevision conflict, 32KB guard, and orch_message refs inline vs pointer downgrade", async () => {
    const rig = await createRig();
    const run = await createActiveRun(rig, "run-shared-notes");

    const addWarmup = parseData(
      await rig.router.callCaptainTool(
        "orch_tasks",
        {
          action: "add",
          runId: run.runId,
          tasks: [
            makeTaskInput({
              id: "t-notes-warmup",
              kind: "research",
              title: "Notes member warmup",
              role: "engineer-1",
              isolation: "read-only",
              inScope: [],
              verifyCommands: [],
            }),
          ],
        },
        rig.captainRef,
      ),
    );
    expect(addWarmup.ok).toBe(true);
    const cancelWarmup = parseData(
      await rig.router.callCaptainTool(
        "orch_tasks",
        { action: "cancel", runId: run.runId, taskId: "t-notes-warmup", reason: "idle member for notes" },
        rig.captainRef,
      ),
    );
    expect(cancelWarmup.ok).toBe(true);
    const s0 = (await rig.engine.getRun(run.runId))!;
    const ref1 = s0.members["engineer-1"]!.agentRef;

    // 1. Member writes a short note (rev 1) -> pull-only (zero push messages)
    const logBeforeWrite = rig.driver.calls.length;
    const write1 = parseData(
      await rig.router.callMemberTool(
        "member_note",
        {
          action: "write",
          runId: run.runId,
          key: "api-spec",
          title: "API Spec",
          body: "GET /v1/health -> 200 OK",
        },
        ref1,
      ),
    );
    expect(write1.ok).toBe(true);
    expect((write1.meta as { revision: number }).revision).toBe(1);
    expect(
      rig.driver.calls.slice(logBeforeWrite).filter((c) => c.method === "sendMessage"),
    ).toEqual([]);

    // 2. Captain updates with matching expectedRevision=1 -> rev 2
    const write2 = parseData(
      await rig.router.callCaptainTool(
        "orch_note",
        {
          action: "write",
          runId: run.runId,
          key: "api-spec",
          title: "API Spec v2",
          body: "GET /v1/health -> 200 OK\nGET /v1/runs -> []",
          expectedRevision: 1,
        },
        rig.captainRef,
      ),
    );
    expect(write2.ok).toBe(true);
    expect((write2.meta as { revision: number }).revision).toBe(2);

    // 3. Stale expectedRevision=1 fails cleanly and does NOT overwrite body
    const conflict = await rig.router.callMemberTool(
      "member_note",
      {
        action: "write",
        runId: run.runId,
        key: "api-spec",
        title: "Stale overwrite",
        body: "BAD BODY",
        expectedRevision: 1,
      },
      ref1,
    );
    expect(conflict.isError).toBe(true);
    expect(conflict.text).toContain("ERR_CONTRACT_VIOLATION");
    const readCheck = parseData(
      await rig.router.callCaptainTool(
        "orch_note",
        { action: "read", runId: run.runId, key: "api-spec" },
        rig.captainRef,
      ),
    );
    expect(readCheck.body).toBe("GET /v1/health -> 200 OK\nGET /v1/runs -> []");

    // 4. Oversized (>32KB) note rejected
    const tooBig = await rig.router.callCaptainTool(
      "orch_note",
      {
        action: "write",
        runId: run.runId,
        key: "huge-note",
        title: "Too big",
        body: "X".repeat(33_000),
      },
      rig.captainRef,
    );
    expect(tooBig.isError).toBe(true);
    expect(tooBig.text).toContain("ERR_CONTRACT_VIOLATION");

    // 5. orch_message with short ref inlines body
    const logBeforeInline = rig.driver.calls.length;
    const inlineMsg = parseData(
      await rig.router.callCaptainTool(
        "orch_message",
        {
          action: "direct",
          runId: run.runId,
          targetRole: "engineer-1",
          text: "Follow this spec",
          refs: ["note:api-spec"],
        },
        rig.captainRef,
      ),
    );
    expect(inlineMsg.ok).toBe(true);
    const inlineSent = rig.driver.calls
      .slice(logBeforeInline)
      .find((c) => c.method === "sendMessage" && c.agentRef.agentId === ref1.agentId);
    expect(inlineSent?.method === "sendMessage" && inlineSent.text).toContain("[note:api-spec]");
    expect(inlineSent?.method === "sendMessage" && inlineSent.text).toContain("GET /v1/runs -> []");

    // 6. orch_message with large note (>4000 chars) downgrades to pointer guidance
    const longBody = "L".repeat(4_500);
    await rig.router.callCaptainTool(
      "orch_note",
      { action: "write", runId: run.runId, key: "long-spec", title: "Long Spec", body: longBody },
      rig.captainRef,
    );
    const logBeforePtr = rig.driver.calls.length;
    await rig.router.callCaptainTool(
      "orch_message",
      {
        action: "direct",
        runId: run.runId,
        targetRole: "engineer-1",
        text: "Check long spec",
        refs: ["note:long-spec"],
      },
      rig.captainRef,
    );
    const ptrSent = rig.driver.calls
      .slice(logBeforePtr)
      .find((c) => c.method === "sendMessage" && c.agentRef.agentId === ref1.agentId);
    expect(ptrSent?.method === "sendMessage" && ptrSent.text).toContain('member_note(action="read", key="long-spec")');
    expect(ptrSent?.method === "sendMessage" && ptrSent.text.includes(longBody)).toBe(false);

    // 7. orch_note(list) lists both notes
    const listRes = parseData(
      await rig.router.callCaptainTool("orch_note", { action: "list", runId: run.runId }, rig.captainRef),
    );
    expect(listRes.count).toBe(2);
  });

  it("orch_message nudge & direct default to busyBehavior=steer with captain sourceAgentId and allow explicit interrupt", async () => {
    const rig = await createRig();
    const run = await createActiveRun(rig, "run-steer-nudge");

    // Add a task and spawn a busy worker
    const addRes = await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "t-steer-1",
            title: "Long running audit",
            role: "engineer-1",
            isolation: "worktree",
          }),
        ],
      },
      rig.captainRef,
    );
    expect(addRes.isError).toBeFalsy();

    // Clear prior sendMessage logs and nudge the working member
    const beforeCount = rig.driver.log.length;
    const nudgeRes = await rig.router.callCaptainTool(
      "orch_message",
      {
        action: "nudge",
        runId: run.runId,
        targetRole: "engineer-1",
        taskId: "t-steer-1",
        text: "请先增量落盘当前审计结论",
      },
      rig.captainRef,
    );
    expect(nudgeRes.isError).toBeFalsy();
    expect(parseData(nudgeRes).busyBehavior).toBe("steer");

    const nudgeCall = rig.driver.log
      .slice(beforeCount)
      .find((entry) => entry.method === "sendMessage");
    expect(nudgeCall?.method).toBe("sendMessage");
    if (nudgeCall?.method === "sendMessage") {
      expect(nudgeCall.opts.queueIfBusy).toBe(true);
      expect(nudgeCall.opts.busyBehavior).toBe("steer");
      expect(nudgeCall.opts.sourceAgentId).toBe(rig.captainRef.agentId);
    }

    // Direct message to busy member also defaults to busyBehavior="steer"
    const beforeDirect = rig.driver.log.length;
    const directRes = await rig.router.callCaptainTool(
      "orch_message",
      {
        action: "direct",
        runId: run.runId,
        targetRole: "engineer-1",
        text: "请同步当前阻塞点",
      },
      rig.captainRef,
    );
    expect(directRes.isError).toBeFalsy();
    expect(parseData(directRes).busyBehavior).toBe("steer");
    const directCall = rig.driver.log
      .slice(beforeDirect)
      .find((entry) => entry.method === "sendMessage");
    expect(directCall?.method).toBe("sendMessage");
    if (directCall?.method === "sendMessage") {
      expect(directCall.opts.busyBehavior).toBe("steer");
      expect(directCall.opts.sourceAgentId).toBe(rig.captainRef.agentId);
    }

    // Explicit busyBehavior="interrupt" passes through for wedged turns
    const beforeInt = rig.driver.log.length;
    const intRes = await rig.router.callCaptainTool(
      "orch_message",
      {
        action: "nudge",
        runId: run.runId,
        targetRole: "engineer-1",
        taskId: "t-steer-1",
        text: "立即中断并收敛输出",
        busyBehavior: "interrupt",
      },
      rig.captainRef,
    );
    expect(intRes.isError).toBeFalsy();
    expect(parseData(intRes).busyBehavior).toBe("interrupt");
    const intCall = rig.driver.log
      .slice(beforeInt)
      .find((entry) => entry.method === "sendMessage");
    expect(intCall?.method).toBe("sendMessage");
    if (intCall?.method === "sendMessage") {
      expect(intCall.opts.busyBehavior).toBe("interrupt");
    }
  });

  it("run merge strategy defaults from team topology, create overrides it, and set_merge_strategy updates pending entries", async () => {
    const mergeTeam: TeamTopology = {
      ...makeAuditTopology(),
      name: "merge-dev",
      mergeStrategy: "merge",
    };
    const rig = await createRig({ teams: { "merge-dev": mergeTeam } });
    const defaulted = await rig.engine.createRun({
      runId: "run-merge-default",
      repoRoot: rig.repoRoot,
      teamName: "merge-dev",
      mode: "contract",
      gate: "risk-gate",
      captainRef: rig.captainRef,
      integrationSmokeCommands: [],
      testAuthorExempt: true,
    });
    expect(defaulted.mergeStrategy).toBe("merge");

    const created = await rig.router.callCaptainTool(
      "orch_run",
      {
        action: "create",
        repoRoot: rig.repoRoot,
        teamName: "merge-dev",
        mode: "contract",
        gate: "risk-gate",
        mergeStrategy: "rebase",
        integrationSmokeCommands: [],
        testAuthorExempt: true,
      },
      rig.captainRef,
    );
    expect(created.isError).toBeFalsy();
    const createdData = parseData(created);
    expect(createdData.mergeStrategy).toBe("rebase");
    const runId = createdData.runId as string;

    const ts = rig.engine.now();
    const pendingEntry = (
      id: string,
      status: MergeQueueEntry["status"],
    ): MergeQueueEntry => ({
      id,
      taskId: `t-${id}`,
      attemptId: `att-${id}`,
      branchName: `orch/${runId}/t-${id}`,
      resultTreeHash: "0".repeat(40),
      status,
      strategy: "rebase",
      conflictFiles: [],
      enqueuedAt: ts,
      updatedAt: ts,
    });
    const entries: MergeQueueEntry[] = [
      pendingEntry("queued", "queued"),
      pendingEntry("conflict", "conflict"),
      pendingEntry("smoke-failed", "smoke_failed"),
      pendingEntry("failed", "failed"),
      pendingEntry("merging", "merging"),
      pendingEntry("merged", "merged"),
    ];
    await rig.store.withRunLock(runId, async () => {
      const cur = (await rig.store.loadSnapshot(runId))!;
      await rig.engine.persistAndEmit({ ...cur, mergeQueue: entries, updatedAt: ts }, []);
    });

    const switched = await rig.router.callCaptainTool(
      "orch_run",
      { action: "set_merge_strategy", runId, mergeStrategy: "merge" },
      rig.captainRef,
    );
    expect(switched.isError).toBeFalsy();
    const after = (await rig.engine.getRun(runId))!;
    expect(after.mergeStrategy).toBe("merge");
    const byId = Object.fromEntries(after.mergeQueue.map((entry) => [entry.id, entry]));
    for (const status of ["queued", "conflict", "smoke-failed", "failed"] as const) {
      expect(byId[status]?.strategy).toBe("merge");
    }
    expect(byId["merging"]?.strategy).toBe("rebase");
    expect(byId["merged"]?.strategy).toBe("rebase");
  });

  it("processMergeQueueForRun honors run.mergeStrategy and dispatched members record their effective model", async () => {
    const mergeTeam: TeamTopology = {
      ...makeAuditTopology(),
      name: "merge-dev",
      mergeStrategy: "merge",
    };
    const rig = await createRig({ teams: { "merge-dev": mergeTeam } });
    const run = await rig.engine.createRun({
      runId: "run-merge-wiring",
      repoRoot: rig.repoRoot,
      teamName: "merge-dev",
      mode: "contract",
      gate: "risk-gate",
      captainRef: rig.captainRef,
      integrationSmokeCommands: [],
      testAuthorExempt: true,
    });
    expect(run.mergeStrategy).toBe("merge");
    await rig.router.callCaptainTool(
      "orch_run",
      { action: "brief", runId: run.runId, title: "Merge wiring", goal: "verify merge strategy", acceptance: ["ok"] },
      rig.captainRef,
    );
    await rig.router.callCaptainTool("orch_run", { action: "kickoff", runId: run.runId }, rig.captainRef);

    const added = await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "t-model",
            title: "Model field task",
            role: "engineer-1",
            inScope: ["src/app.ts"],
            verifyCommands: ['node -e "process.exit(0)"'],
          }),
        ],
      },
      rig.captainRef,
    );
    expect(added.isError).toBeFalsy();
    await rig.engine.advanceRun(run.runId);
    const withMember = (await rig.engine.getRun(run.runId))!;
    const engineer = withMember.members["engineer-1"];
    expect(engineer?.provider).toBe("byr");
    expect(engineer?.model).toBe("deepseek-flash");
    expect(engineer?.reasoningEffort).toBe("high");

    const statusRes = await rig.router.callCaptainTool(
      "orch_status",
      { runId: run.runId, includeMembers: true },
      rig.captainRef,
    );
    const statusData = parseData(statusRes);
    const listed = (statusData.members as Array<Record<string, unknown>>).find(
      (member) => member.role === "engineer-1",
    );
    expect(listed).toMatchObject({
      provider: "byr",
      model: "deepseek-flash",
      reasoningEffort: "high",
    });

    const queuedTask: TaskContract = {
      id: "t-merge",
      grade: "contract",
      kind: "implementation",
      title: "Queued merge task",
      objective: "edit src/other.ts",
      role: "engineer-1",
      after: [],
      inScope: ["src/other.ts"],
      outOfScope: [],
      acceptance: ["ok"],
      verifyCommands: [],
      isolation: "worktree",
      maxRepairRounds: 1,
      repairRound: 0,
      contractRevision: 1,
      status: "doing",
      planApprovalRequired: false,
      plan: null,
      activeAttemptId: "att-merge",
      leaseEpoch: 1,
      authorAgentRef: null,
      authorRole: null,
      evidence: null,
      verdict: null,
      summary: "",
      failureStreak: 0,
      createdAt: rig.engine.now(),
      updatedAt: rig.engine.now(),
    };
    const ws = await rig.worktrees.provisionWorkspace(run.runId, queuedTask);
    await fs.writeFile(path.join(ws.worktreePath!, "src", "other.ts"), "export const o = 42;\n", "utf8");
    const commit = await rig.worktrees.commitTaskChanges(ws.worktreePath!, "queued merge edit");
    await rig.store.withRunLock(run.runId, async () => {
      const cur = (await rig.store.loadSnapshot(run.runId))!;
      const taskAdded = addTasksToRun(
        cur,
        [
          makeTaskInput({
            id: "t-merge",
            title: "Queued merge task",
            role: "engineer-1",
            inScope: ["src/other.ts"],
            verifyCommands: ['node -e "process.exit(0)"'],
          }),
        ],
        rig.engine.now(),
      );
      if (!taskAdded.ok) throw new Error(taskAdded.error.message);
      const entry: MergeQueueEntry = {
        id: "mq-merge-wiring",
        taskId: "t-merge",
        attemptId: "att-merge",
        branchName: ws.branchName!,
        resultTreeHash: commit.treeHash,
        status: "queued",
        conflictFiles: [],
        enqueuedAt: rig.engine.now(),
        updatedAt: rig.engine.now(),
      };
      await rig.engine.persistAndEmit(
        { ...taskAdded.value.state, mergeQueue: [...taskAdded.value.state.mergeQueue, entry] },
        taskAdded.value.events,
      );
    });

    await processMergeQueueForRun(rig.engine, run.runId);
    const after = (await rig.engine.getRun(run.runId))!;
    const entry = after.mergeQueue.find((item) => item.id === "mq-merge-wiring");
    expect(entry?.status).toBe("merged");
    const parents = (
      await runGit(rig.repoRoot, ["rev-list", "--parents", "-n", "1", after.integrationBranch])
    ).split(" ");
    expect(parents).toHaveLength(3);
    expect(await runGit(rig.repoRoot, ["show", `${after.integrationBranch}:src/other.ts`])).toBe(
      "export const o = 42;",
    );
  });

  it("normalizes sameHostAsCaptain across casing, whitespace, and unambiguous host aliases, and threads parentAgentId on flat task dispatch", async () => {
    const aliasBase = makeAuditTopology();
    const aliasedTeam = makeTopology({
      ...aliasBase,
      roles: aliasBase.roles.map((role) =>
        role.id === "engineer" ? { ...role, host: " Local Dev " } : role,
      ),
    });
    const driver = new MockHostDriver({
      hosts: [
        {
          hostId: "local",
          label: "local dev",
          online: true,
          os: "linux",
          capabilities: ["git", "node", "shell"],
        },
        {
          hostId: "remote-a",
          label: "Shared Label",
          online: true,
          os: "linux",
          capabilities: ["git", "node", "shell"],
        },
        {
          hostId: "remote-b",
          label: "Shared Label",
          online: true,
          os: "linux",
          capabilities: ["git", "node", "shell"],
        },
      ],
    });
    const rig = await createRig({
      driver,
      teams: { "default-dev": aliasedTeam },
    });
    expect(await isSameHostAsCaptain(rig.engine, "LOCAL", "local")).toBe(true);
    expect(await isSameHostAsCaptain(rig.engine, " Local Dev ", "local")).toBe(true);
    expect(await isSameHostAsCaptain(rig.engine, "Shared Label", "remote-a")).toBe(false);
    expect(await isSameHostAsCaptain(rig.engine, "remote-a", "local")).toBe(false);

    const originalSpawn = rig.driver.spawnAgent.bind(rig.driver);
    const originalListProviders = rig.driver.listProviders.bind(rig.driver);
    vi.spyOn(rig.driver, "listProviders").mockImplementation(async (hostId) =>
      originalListProviders(hostId?.trim().toLowerCase() === "local dev" ? "local" : hostId),
    );
    vi.spyOn(rig.driver, "spawnAgent").mockImplementation(async (spec) =>
      originalSpawn({
        ...spec,
        hostId: spec.hostId.trim().toLowerCase() === "local dev" ? "local" : spec.hostId,
      }),
    );

    const run = await createActiveRun(rig, "run-same-host-norm");

    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "t-same-host",
            title: "Same host dispatch",
            role: "engineer-1",
            inScope: ["src/same.ts"],
            verifyCommands: [],
          }),
        ],
      },
      rig.captainRef,
    );
    const dispatchSpawn = rig.driver.calls.find(
      (c) => c.method === "spawnAgent" && c.spec.role === "engineer-1",
    );
    expect(dispatchSpawn && dispatchSpawn.method === "spawnAgent").toBe(true);
    if (dispatchSpawn && dispatchSpawn.method === "spawnAgent") {
      expect(dispatchSpawn.spec.workspaceId).toBe(rig.captainRef.workspaceId);
      expect(dispatchSpawn.spec.parentAgentId).toBe(rig.captainRef.agentId);
      expect(dispatchSpawn.spec.labels["orchestrator.parent"]).toBe(rig.captainRef.agentId);
    }

    const roleSpawnRes = await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "t-same-host-role-2",
            kind: "research",
            title: "Same host dispatched role 2",
            role: "engineer-2",
            isolation: "read-only",
            inScope: [],
            verifyCommands: [],
          }),
        ],
      },
      rig.captainRef,
    );
    expect(roleSpawnRes.isError, roleSpawnRes.text).toBeFalsy();
    const roleSpawn = rig.driver.calls.find(
      (c) => c.method === "spawnAgent" && c.spec.role === "engineer-2",
    );
    expect(roleSpawn && roleSpawn.method === "spawnAgent").toBe(true);
    if (roleSpawn && roleSpawn.method === "spawnAgent") {
      expect(roleSpawn.spec.workspaceId).toBe(rig.captainRef.workspaceId);
      expect(roleSpawn.spec.parentAgentId).toBe(rig.captainRef.agentId);
      expect(roleSpawn.spec.labels["orchestrator.parent"]).toBe(rig.captainRef.agentId);
    }

    const crossBase = makeAuditTopology();
    const crossTeam = makeTopology({
      ...crossBase,
      roles: crossBase.roles.map((role) =>
        role.id === "engineer" ? { ...role, host: "remote-a" } : role,
      ),
    });
    const crossDriver = new MockHostDriver({
      hosts: [
        { hostId: "local", label: "Local", online: true, os: "linux", capabilities: ["git", "node", "shell"] },
        { hostId: "remote-a", label: "Remote A", online: true, os: "linux", capabilities: ["git", "node", "shell"] },
      ],
    });
    const crossRig = await createRig({
      driver: crossDriver,
      teams: { "default-dev": crossTeam },
    });
    const engineerRole = crossBase.roles.find((role) => role.id === "engineer")!;
    crossRig.driver.addProvider({
      hostId: "remote-a",
      provider: engineerRole.provider,
      models: [engineerRole.model],
      capabilities: {
        supportsReasoningEffort: true,
        supportsToolPolicies: true,
        supportsMcpServers: true,
        supportsAppendSystemPrompt: true,
      },
      ready: true,
    });
    const crossRun = await createActiveRun(crossRig, "run-cross-host");
    const crossRoleRes = await crossRig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: crossRun.runId,
        tasks: [
          makeTaskInput({
            id: "t-cross-host",
            kind: "research",
            title: "Cross host research",
            role: "engineer-1",
            isolation: "read-only",
            inScope: [],
            verifyCommands: [],
          }),
        ],
      },
      crossRig.captainRef,
    );
    expect(crossRoleRes.isError, crossRoleRes.text).toBeFalsy();
    const crossSpawn = crossRig.driver.calls.find(
      (c) => c.method === "spawnAgent" && c.spec.role === "engineer-1",
    );
    expect(crossSpawn && crossSpawn.method === "spawnAgent").toBe(true);
    if (crossSpawn && crossSpawn.method === "spawnAgent") {
      expect(crossSpawn.spec.workspaceId).toBeUndefined();
      expect(crossSpawn.spec.parentAgentId).toBeUndefined();
      expect(crossSpawn.spec.labels["orchestrator.parent"]).toBeUndefined();
    }
  });

  it("T-fix-message-flow: routine progress buffered without wake; broadcast fan-out skips idle by default; subtask_proposal wakes captain untruncated", async () => {
    const rig = await createRig({
      captainOutboxPolicy: { piggybackMaxSize: 10, piggybackMemberRatio: 1 },
    });
    const run = await createActiveRun(rig, "run-comm-push-flow");

    // Warm up idle engineer-2 via a task + cancel, then dispatch working engineer-1 with t-push.
    const warmup2 = parseData(
      await rig.router.callCaptainTool(
        "orch_tasks",
        {
          action: "add",
          runId: run.runId,
          tasks: [
            makeTaskInput({
              id: "t-push-idle-warmup",
              kind: "research",
              title: "Idle member warmup",
              role: "engineer-2",
              isolation: "read-only",
              inScope: [],
              verifyCommands: [],
            }),
          ],
        },
        rig.captainRef,
      ),
    );
    expect(warmup2.ok).toBe(true);
    const cancelWarmup2 = parseData(
      await rig.router.callCaptainTool(
        "orch_tasks",
        { action: "cancel", runId: run.runId, taskId: "t-push-idle-warmup", reason: "keep idle for broadcast" },
        rig.captainRef,
      ),
    );
    expect(cancelWarmup2.ok).toBe(true);
    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({ id: "t-push", title: "Push task", role: "engineer-1", inScope: ["src/app.ts"], verifyCommands: [] }),
          makeTaskInput({ id: "t-push-dep", title: "Downstream", role: "engineer-2", after: ["t-push"], inScope: ["src/other.ts"], verifyCommands: [] }),
        ],
      },
      rig.captainRef,
    );

    const s0 = (await rig.engine.getRun(run.runId))!;
    const ref1 = s0.members["engineer-1"]!.agentRef;
    const ref2 = s0.members["engineer-2"]!.agentRef;
    const att1 = s0.tasks["t-push"]!.activeAttemptId!;
    expect(s0.members["engineer-2"]!.state).toBe("idle");

    // 1. Single progress report does NOT wake captain or idle engineer-2
    const logStart1 = rig.driver.calls.length;
    const r1 = parseData(
      await rig.router.callMemberTool(
        "member_report",
        { runId: run.runId, kind: "progress", text: "Halfway through t-push" },
        ref1,
      ),
    );
    expect(r1.ok).toBe(true);
    expect(r1.wakeRequired).toBe(false);
    expect(r1.bufferFull).toBe(false);
    expect(
      rig.driver.calls.slice(logStart1).filter((c) => c.method === "sendMessage"),
    ).toEqual([]);

    // 2. Broadcast defaults to targetStates: ["working"] -> hits working engineer-1 only, skips idle engineer-2
    const logStart2 = rig.driver.calls.length;
    const r2 = parseData(
      await rig.router.callCaptainTool(
        "orch_message",
        { action: "broadcast", runId: run.runId, text: "API freeze in 5m" },
        rig.captainRef,
      ),
    );
    expect(r2.ok).toBe(true);
    expect(r2.deliveredRoles).toEqual(["engineer-1"]);
    const sent2 = rig.driver.calls.slice(logStart2).filter((c) => c.method === "sendMessage");
    expect(sent2).toHaveLength(1);
    expect(sent2[0]!.method === "sendMessage" && sent2[0]!.agentRef.agentId).toBe(ref1.agentId);
    expect(sent2[0]!.method === "sendMessage" && sent2[0]!.agentRef.agentId).not.toBe(ref2.agentId);

    // 3. subtask_proposal wakes captain untruncated via <orchestrator_inbox>
    const logStart3 = rig.driver.calls.length;
    const longTitle = "Subtask ".padEnd(180, "x");
    const r3 = parseData(
      await rig.router.callMemberTool(
        "member_task",
        {
          action: "propose_subtask",
          runId: run.runId,
          parentTaskId: "t-push",
          attemptId: att1,
          title: longTitle,
          objective: "Add detail",
          rationale: "Need split",
        },
        ref1,
      ),
    );
    expect(r3.ok).toBe(true);
    const capProposal = rig.driver.calls
      .slice(logStart3)
      .filter((c) => c.method === "sendMessage" && c.agentRef.agentId === rig.captainRef.agentId);
    expect(capProposal).toHaveLength(1);
    if (capProposal[0]!.method === "sendMessage") {
      expect(capProposal[0]!.text).toContain("<orchestrator_inbox");
      expect(capProposal[0]!.text).toContain("[subtask_proposal]");
      expect(capProposal[0]!.text).toContain(longTitle);
      expect(capProposal[0]!.text).toContain("Halfway through t-push");
    }

    // 4. orch_tasks(detail) returns task commLog including the subtask proposal
    const detail = parseData(
      await rig.router.callCaptainTool(
        "orch_tasks",
        { action: "detail", runId: run.runId, taskId: "t-push" },
        rig.captainRef,
      ),
    );
    expect(detail.ok).toBe(true);
    expect((detail.commLog as Array<{ kind: string }>).some((e) => e.kind === "subtask_proposal")).toBe(true);
  });

  it("T-fix-message-flow: single-exit verdict/approval notices work with and without engine.start(), and permission_waiting deduplicates", async () => {
    for (const autoStart of [true, false]) {
      const rig = await createRig({ autoStart });
      const run = await createActiveRun(rig, `run-single-exit-${autoStart}`);

      await rig.router.callCaptainTool(
        "orch_tasks",
        {
          action: "add",
          runId: run.runId,
          tasks: [
            makeTaskInput({
              id: "t-plan",
              title: "Plan task",
              role: "engineer-1",
              reviewQuorum: 1,
              planApprovalRequired: true,
              inScope: ["src/app.ts"],
              verifyCommands: [],
            }),
          ],
        },
        rig.captainRef,
      );
      const s0 = (await rig.engine.getRun(run.runId))!;
      const ref1 = s0.members["engineer-1"]!.agentRef;
      const att1 = s0.tasks["t-plan"]!.activeAttemptId!;

      const logBeforePlan = rig.driver.calls.length;
      const planRes = await rig.router.callMemberTool(
        "member_plan",
        { action: "submit", runId: run.runId, taskId: "t-plan", attemptId: att1, planText: "Step 1" },
        ref1,
      );
      expect(planRes.isError).toBeFalsy();
      await flushMicrotasks();
      const approvalMsgs = rig.driver.calls
        .slice(logBeforePlan)
        .filter((c) => c.method === "sendMessage" && c.agentRef.agentId === rig.captainRef.agentId && c.text.includes("[approval_requested]"));
      expect(approvalMsgs).toHaveLength(1);

      // Approve plan, complete task, submit review verdict
      await rig.router.callCaptainTool(
        "orch_approve",
        { action: "approve_plan", runId: run.runId, taskId: "t-plan" },
        rig.captainRef,
      );
      const wt1 = s0.leases[att1]!.worktreePath!;
      await fs.writeFile(path.join(wt1, "src", "app.ts"), "export const v = 42;\n", "utf8");
      await rig.router.callCaptainTool(
        "orch_tasks",
        {
          action: "add",
          runId: run.runId,
          tasks: [
            makeTaskInput({
              id: "t-plan-rev",
              title: "Review plan task",
              role: "reviewer-1",
              kind: "review",
              reviewedTaskId: "t-plan",
              isolation: "read-only",
              after: ["t-plan"],
              inScope: [],
              verifyCommands: [],
            }),
          ],
        },
        rig.captainRef,
      );
      await rig.router.callMemberTool(
        "member_task",
        { action: "done", runId: run.runId, taskId: "t-plan", attemptId: att1, summary: "done" },
        ref1,
      );
      await rig.engine.advanceRun(run.runId);
      const s1 = (await rig.engine.getRun(run.runId))!;
      const revAtt = s1.tasks["t-plan-rev"]!.activeAttemptId!;
      const revRef = s1.members["reviewer-1"]!.agentRef;

      const logBeforeVerdict = rig.driver.calls.length;
      const advSpy = vi.spyOn(rig.engine, "requestAdvance").mockImplementation(() => {});
      let verdictRes;
      try {
        verdictRes = await rig.router.callMemberTool(
          "member_verdict",
          { action: "submit", runId: run.runId, taskId: "t-plan-rev", attemptId: revAtt, verdict: "pass", summary: "ok" },
          revRef,
        );
        expect(verdictRes.isError).toBeFalsy();
        expect(parseData(verdictRes).mergeEnqueued).toBe(true);
        await flushMicrotasks();
        // Pass verdict with mergeEnqueued=true enters protected piggyback buffer (wakeRequired=false)
        // and coalesces with the subsequent merge_succeeded notice in one inbox batch.
        const beforeMergeVerdictMsgs = rig.driver.calls
          .slice(logBeforeVerdict)
          .filter((c) => c.method === "sendMessage" && c.agentRef.agentId === rig.captainRef.agentId && c.text.includes("[review_verdict]"));
        expect(beforeMergeVerdictMsgs).toHaveLength(0);
      } finally {
        advSpy.mockRestore();
      }
      await processMergeQueueForRun(rig.engine, run.runId);
      await flushMicrotasks();
      const verdictMsgs = rig.driver.calls
        .slice(logBeforeVerdict)
        .filter((c) => c.method === "sendMessage" && c.agentRef.agentId === rig.captainRef.agentId && c.text.includes("[review_verdict]"));
      expect(verdictMsgs).toHaveLength(1);
      if (verdictMsgs[0]!.method === "sendMessage") {
        expect(verdictMsgs[0]!.text).toContain("[merge_succeeded]");
      }

      // Engine permission_waiting deduplicates identical runId/role/reason
      const logBeforePerm = rig.driver.calls.length;
      await rig.engine.handleHostEvent({ type: "permission_waiting", agentRef: revRef, reason: "bash:rm", at: 100 });
      await rig.engine.handleHostEvent({ type: "permission_waiting", agentRef: revRef, reason: "bash:rm", at: 200 });
      const permMsgs = rig.driver.calls
        .slice(logBeforePerm)
        .filter((c) => c.method === "sendMessage" && c.agentRef.agentId === rig.captainRef.agentId && c.text.includes("[permission_waiting]"));
      expect(permMsgs).toHaveLength(1);
    }
  });

  it("T-fix-message-flow: closed run blocks notices, paused run still sends [run_paused], and orch_status reports outbox/wake state", async () => {
    const rig = await createRig();
    const run = await createActiveRun(rig, "run-closed-guard");

    // Deduped notice suppresses duplicate send and persists dedup key in RunState
    expect(await rig.engine.notifyCaptain(run.runId, "[custom] hello", "dup-key")).toBe(true);
    expect(await rig.engine.notifyCaptain(run.runId, "[custom] hello", "dup-key")).toBe(false);

    const statusBefore = parseData(
      await rig.router.callCaptainTool("orch_status", { runId: run.runId }, rig.captainRef),
    );
    expect(statusBefore.captainWakePaused).toBe(false);
    expect((statusBefore.pendingOutboxCount as { total: number }).total).toBe(0);
    expect((statusBefore.commSeq as number)).toBeGreaterThanOrEqual(1);

    // Pause run MUST still send [run_paused]
    const logBeforePause = rig.driver.calls.length;
    const paused = await rig.engine.pauseRun(run.runId, "manual check");
    expect(paused.ok).toBe(true);
    expect(
      rig.driver.calls
        .slice(logBeforePause)
        .some((c) => c.method === "sendMessage" && c.agentRef.agentId === rig.captainRef.agentId && c.text.includes("[run_paused]")),
    ).toBe(true);

    // Closing run with confirmDisband: true returns pendingOutboxCount
    const closeRes = parseData(
      await rig.router.callCaptainTool("orch_run", { action: "close", runId: run.runId, reason: "done", confirmDisband: true }, rig.captainRef),
    );
    expect(closeRes.ok).toBe(true);
    expect(closeRes.pendingOutboxCount).toBe(0);

    // After close, outbound notices MUST be blocked (no sendMessage call)
    const logAfterClose = rig.driver.calls.length;
    expect(await rig.engine.notifyCaptain(run.runId, "[late_notice] should block", "late-1")).toBe(false);
    expect(
      rig.driver.calls.slice(logAfterClose).filter((c) => c.method === "sendMessage"),
    ).toEqual([]);
  });

  it("F-06: permission_waiting dedupKey includes activeAttemptId and clears on turn_finished leaving attention", async () => {
    const rig = await createRig();
    const run = await createActiveRun(rig, "run-perm-attempt-clear");
    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({ id: "t-perm-1", title: "Perm task 1", role: "engineer-1", inScope: ["src/app.ts"], verifyCommands: [] }),
        ],
      },
      rig.captainRef,
    );
    const s0 = (await rig.engine.getRun(run.runId))!;
    const ref1 = s0.members["engineer-1"]!.agentRef;

    // 1. Duplicate permission_waiting during the same waiting state deduplicates to 1
    const start1 = rig.driver.calls.length;
    await rig.engine.handleHostEvent({ type: "permission_waiting", agentRef: ref1, reason: "bash:rm", at: 100 });
    await rig.engine.handleHostEvent({ type: "permission_waiting", agentRef: ref1, reason: "bash:rm", at: 150 });
    expect(
      rig.driver.calls.slice(start1).filter((c) => c.method === "sendMessage" && c.text.includes("[permission_waiting]")),
    ).toHaveLength(1);
    expect((await rig.engine.getRun(run.runId))!.members["engineer-1"]?.state).toBe("attention");

    // 2. turn_finished while in attention clears attention state and dedup prefix
    await rig.engine.handleHostEvent({ type: "turn_finished", agentRef: ref1, at: 200 });
    expect((await rig.engine.getRun(run.runId))!.members["engineer-1"]?.state).toBe("working");

    // 3. Subsequent permission_waiting with the same reason notifies Captain again
    const start2 = rig.driver.calls.length;
    await rig.engine.handleHostEvent({ type: "permission_waiting", agentRef: ref1, reason: "bash:rm", at: 300 });
    expect(
      rig.driver.calls.slice(start2).filter((c) => c.method === "sendMessage" && c.text.includes("[permission_waiting]")),
    ).toHaveLength(1);

    // 4. Changing activeAttemptId yields a distinct dedupKey even without clearing prefix
    await rig.store.withRunLock(run.runId, async () => {
      const cur = (await rig.store.loadSnapshot(run.runId))!;
      await rig.engine.persistAndEmit(
        {
          ...cur,
          members: {
            ...cur.members,
            "engineer-1": { ...cur.members["engineer-1"]!, activeAttemptId: "att-new-2" },
          },
        },
        [],
      );
    });
    const start3 = rig.driver.calls.length;
    await rig.engine.handleHostEvent({ type: "permission_waiting", agentRef: ref1, reason: "bash:rm", at: 400 });
    expect(
      rig.driver.calls.slice(start3).filter((c) => c.method === "sendMessage" && c.text.includes("[permission_waiting]")),
    ).toHaveLength(1);
  });

  it("T-fix-message-flow: nudge/direct sent=true does not queue pendingDeliveries; sent=false queues fallback; cross-task leaseEpoch=1 never leaks on idle reuse", async () => {
    const rig = await createRig();
    const run = await createActiveRun(rig, "run-nudge-isolation");

    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({ id: "t-iso-a", title: "Task A", role: "engineer-1", inScope: ["src/app.ts"], verifyCommands: [] }),
        ],
      },
      rig.captainRef,
    );
    const s0 = (await rig.engine.getRun(run.runId))!;
    const ref1 = s0.members["engineer-1"]!.agentRef;
    const attA = s0.tasks["t-iso-a"]!.activeAttemptId!;
    expect(s0.leases[attA]!.leaseEpoch).toBe(1);

    // 1. Nudge sent=true does NOT enqueue into pendingDeliveries
    const nudgeOk = parseData(
      await rig.router.callCaptainTool(
        "orch_message",
        { action: "nudge", runId: run.runId, targetRole: "engineer-1", taskId: "t-iso-a", text: "delivered-once-nudge" },
        rig.captainRef,
      ),
    );
    expect(nudgeOk.ok).toBe(true);
    expect(nudgeOk.delivered).toBe(true);
    expect(nudgeOk.queuedForRetry).toBe(false);
    expect((nudgeOk.commSeq as number)).toBeGreaterThan(0);
    const afterNudgeOk = (await rig.engine.getRun(run.runId))!;
    expect(afterNudgeOk.members["engineer-1"]?.pendingDeliveries).toHaveLength(0);

    // 2. Direct sent=true does NOT enqueue into pendingDeliveries either
    const directOk = parseData(
      await rig.router.callCaptainTool(
        "orch_message",
        { action: "direct", runId: run.runId, targetRole: "engineer-1", text: "delivered-once-direct" },
        rig.captainRef,
      ),
    );
    expect(directOk.ok).toBe(true);
    expect(directOk.delivered).toBe(true);
    expect(directOk.queuedForRetry).toBe(false);

    // 3. Nudge sent=false queues fallback in pendingDeliveries
    const sendSpy = vi.spyOn(rig.driver, "sendMessage").mockResolvedValueOnce(false);
    const nudgeFail = await rig.router.callCaptainTool(
      "orch_message",
      { action: "nudge", runId: run.runId, targetRole: "engineer-1", taskId: "t-iso-a", text: "fallback-task-a-only" },
      rig.captainRef,
    );
    sendSpy.mockRestore();
    expect(nudgeFail.isError).toBe(true);
    const failData = parseData(nudgeFail);
    expect(failData.code).toBe("ERR_HOST_OFFLINE");
    expect((failData.details as Record<string, unknown>).queuedForRetry).toBe(true);
    expect((failData.details as Record<string, unknown>).delivered).toBe(false);
    expect((failData.details as Record<string, unknown>).deliveryId).toBeTruthy();

    const beforeDone = (await rig.engine.getRun(run.runId))!;
    expect(
      beforeDone.members["engineer-1"]?.pendingDeliveries.some(
        (m) => m.text === "fallback-task-a-only" && m.attemptId === attA,
      ),
    ).toBe(true);

    // Verify task A's undelivered fallback IS piggybacked on task A done
    const doneA = parseData(
      await rig.router.callMemberTool(
        "member_task",
        { action: "done", runId: run.runId, taskId: "t-iso-a", attemptId: attA, summary: "a done" },
        ref1,
      ),
    );
    expect(doneA.ok).toBe(true);
    expect((doneA.piggybackMessages as Array<{ text: string }>).map((m) => m.text)).toEqual([
      "fallback-task-a-only",
    ]);

    // Now test idle reuse cross-task isolation directly: leave a task-A leaseEpoch=1 delivery queued, then dispatch task-B (leaseEpoch=1)
    await rig.store.withRunLock(run.runId, async () => {
      const cur = (await rig.store.loadSnapshot(run.runId))!;
      const now = rig.engine.now();
      const injected = {
        ...cur,
        members: {
          ...cur.members,
          "engineer-1": {
            ...cur.members["engineer-1"]!,
            state: "idle" as const,
            activeTaskId: null,
            activeAttemptId: null,
            pendingDeliveries: [
              {
                id: "stale-task-a",
                commSeq: 99,
                from: "captain",
                text: "must-not-leak-to-task-B",
                refs: [],
                leaseEpoch: 1,
                taskId: "t-iso-a",
                attemptId: attA,
                createdAt: now,
                expiresAt: now + 60_000,
                retryCount: 0,
              },
            ],
          },
        },
      };
      await rig.engine.persistAndEmit(injected, []);
    });

    const logBeforeB = rig.driver.calls.length;
    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({ id: "t-iso-b", title: "Task B", role: "engineer-1", inScope: ["src/other.ts"], verifyCommands: [] }),
        ],
      },
      rig.captainRef,
    );
    await flushMicrotasks();
    const sentToB = rig.driver.calls
      .slice(logBeforeB)
      .filter((c) => c.method === "sendMessage" && c.agentRef.agentId === ref1.agentId);
    expect(sentToB.some((c) => c.method === "sendMessage" && c.text.includes("must-not-leak-to-task-B"))).toBe(false);
    const afterB = (await rig.engine.getRun(run.runId))!;
    expect(afterB.members["engineer-1"]?.pendingDeliveries.map((m) => m.text)).toEqual([
      "must-not-leak-to-task-B",
    ]);
  });

  it("T-fix-message-flow: coalesces [task_completed] + [all_tasks_terminal] and [merge_succeeded] + [all_tasks_terminal] into single wakes", async () => {
    // 1. Read-only final task -> single wake containing [task_completed] + [all_tasks_terminal]
    const roRig = await createRig();
    const roRun = await createActiveRun(roRig, "run-coalesce-ro");
    await roRig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: roRun.runId,
        tasks: [
          makeTaskInput({
            id: "t-ro-solo",
            title: "Solo RO",
            role: "engineer-1",
            kind: "research",
            isolation: "read-only",
            inScope: [],
            verifyCommands: [],
          }),
        ],
      },
      roRig.captainRef,
    );
    const rs0 = (await roRig.engine.getRun(roRun.runId))!;
    const rRef1 = rs0.members["engineer-1"]!.agentRef;
    const rAtt1 = rs0.tasks["t-ro-solo"]!.activeAttemptId!;

    const logBeforeRoDone = roRig.driver.calls.length;
    const roDoneRes = await roRig.router.callMemberTool(
      "member_task",
      { action: "done", runId: roRun.runId, taskId: "t-ro-solo", attemptId: rAtt1, summary: "ro done" },
      rRef1,
    );
    expect(roDoneRes.isError).toBeFalsy();
    await flushMicrotasks();

    const roCapMsgs = roRig.driver.calls
      .slice(logBeforeRoDone)
      .filter((c) => c.method === "sendMessage" && c.agentRef.agentId === roRig.captainRef.agentId);
    expect(roCapMsgs).toHaveLength(1);
    if (roCapMsgs[0]!.method === "sendMessage") {
      expect(roCapMsgs[0]!.text).toContain("[task_completed]");
      expect(roCapMsgs[0]!.text).toContain("[all_tasks_terminal]");
    }

    // 2. Git-diff final task (in L3 contract mode with independent review pass)
    //    -> merge_succeeded + all_tasks_terminal coalesced into 1 wake
    const rig = await createRig();
    const run = await rig.engine.createRun({
      runId: "run-coalesce-merge",
      repoRoot: rig.repoRoot,
      teamName: "default-dev",
      mode: "contract",
      gate: "risk-gate",
      captainRef: rig.captainRef,
      integrationSmokeCommands: ['node -e "process.exit(0)"'],
      testAuthorExempt: true,
    });
    await rig.router.callCaptainTool(
      "orch_run",
      { action: "brief", runId: run.runId, title: run.runId, goal: "coalesce merge", acceptance: ["ok"] },
      rig.captainRef,
    );
    await rig.router.callCaptainTool("orch_run", { action: "kickoff", runId: run.runId }, rig.captainRef);
    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "t-solo",
            title: "Solo",
            role: "engineer-1",
            reviewQuorum: 1,
            isolation: "worktree",
            inScope: ["src/app.ts"],
            verifyCommands: [],
          }),
          makeTaskInput({
            id: "t-solo-rev",
            kind: "review",
            title: "Review solo",
            role: "reviewer-1",
            reviewedTaskId: "t-solo",
            isolation: "read-only",
            after: ["t-solo"],
            inScope: [],
            verifyCommands: [],
          }),
        ],
      },
      rig.captainRef,
    );
    const s0 = (await rig.engine.getRun(run.runId))!;
    const ref1 = s0.members["engineer-1"]!.agentRef;
    const att1 = s0.tasks["t-solo"]!.activeAttemptId!;
    const wt1 = s0.leases[att1]!.worktreePath!;
    await fs.writeFile(path.join(wt1, "src", "app.ts"), "export const coalesced = 1;\n", "utf8");

    const doneRes = await rig.router.callMemberTool(
      "member_task",
      { action: "done", runId: run.runId, taskId: "t-solo", attemptId: att1, summary: "all done" },
      ref1,
    );
    expect(doneRes.isError).toBeFalsy();
    await rig.engine.advanceRun(run.runId);

    const s1 = (await rig.engine.getRun(run.runId))!;
    const revRef = s1.members["reviewer-1"]!.agentRef;
    const revAtt = s1.tasks["t-solo-rev"]!.activeAttemptId!;
    const verdictRes = parseData(
      await rig.router.callMemberTool(
        "member_verdict",
        { runId: run.runId, taskId: "t-solo-rev", attemptId: revAtt, verdict: "pass", summary: "ok" },
        revRef,
      ),
    );
    expect(verdictRes.ok).toBe(true);
    expect(verdictRes.mergeEnqueued).toBe(true);

    const logBeforeMerge = rig.driver.calls.length;
    await processMergeQueueForRun(rig.engine, run.runId);
    await flushMicrotasks();

    const capMsgs = rig.driver.calls
      .slice(logBeforeMerge)
      .filter((c) => c.method === "sendMessage" && c.agentRef.agentId === rig.captainRef.agentId);
    expect(capMsgs).toHaveLength(1);
    if (capMsgs[0]!.method === "sendMessage") {
      expect(capMsgs[0]!.text).toContain("[merge_succeeded]");
      expect(capMsgs[0]!.text).toContain("[all_tasks_terminal]");
    }
  });

  it("Phase 3.1: Captain turn_canceled pauses auto-wake (blocks blocker & sweep); turn_finished or resume_wake flushes merged batch once", async () => {
    const rig = await createRig({ captainDebounceMs: 0 });
    const run = await createActiveRun(rig, "run-cap-pause-wake");

    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({ id: "t-wp1", title: "WP1", role: "engineer-1", inScope: ["src/app.ts"], verifyCommands: [] }),
        ],
      },
      rig.captainRef,
    );
    const s0 = (await rig.engine.getRun(run.runId))!;
    const ref1 = s0.members["engineer-1"]!.agentRef;

    // 1. Captain turn_canceled -> captainWakePaused = true
    const logStart = rig.driver.calls.length;
    await rig.engine.handleHostEvent({
      type: "turn_canceled",
      agentRef: rig.captainRef,
      reason: "user_stop",
      at: rig.engine.now(),
    });
    expect((await rig.engine.getRun(run.runId))?.captainWakePaused).toBe(true);

    // 2. New blocker report + reconcileSweep do NOT wake captain
    await rig.router.callMemberTool(
      "member_report",
      { runId: run.runId, kind: "blocker", text: "blocked while paused" },
      ref1,
    );
    await rig.router.callMemberTool(
      "member_report",
      { runId: run.runId, kind: "progress", text: "also progress while paused" },
      ref1,
    );
    await rig.engine.reconcileSweep();
    expect(
      rig.driver.calls
        .slice(logStart)
        .filter((c) => c.method === "sendMessage" && c.agentRef.agentId === rig.captainRef.agentId),
    ).toEqual([]);

    // 3. Captain turn_finished unlocks & flushes merged batch once
    await rig.engine.handleHostEvent({
      type: "turn_finished",
      agentRef: rig.captainRef,
      at: rig.engine.now(),
    });
    const afterResume = (await rig.engine.getRun(run.runId))!;
    expect(afterResume.captainWakePaused).toBe(false);
    expect(afterResume.captainOutbox).toHaveLength(0);
    const flushedMsgs = rig.driver.calls
      .slice(logStart)
      .filter((c) => c.method === "sendMessage" && c.agentRef.agentId === rig.captainRef.agentId);
    expect(flushedMsgs).toHaveLength(1);
    if (flushedMsgs[0]!.method === "sendMessage") {
      expect(flushedMsgs[0]!.text).toContain("blocked while paused");
      expect(flushedMsgs[0]!.text).toContain("also progress while paused");
    }

    // 4. Pause again and resume via orch_run(resume_wake)
    await rig.engine.handleHostEvent({
      type: "turn_canceled",
      agentRef: rig.captainRef,
      reason: "user_stop_2",
      at: rig.engine.now(),
    });
    await rig.router.callMemberTool(
      "member_report",
      { runId: run.runId, kind: "question", text: "need answer on resume_wake" },
      ref1,
    );
    const logBeforeCmd = rig.driver.calls.length;
    const rw = parseData(
      await rig.router.callCaptainTool(
        "orch_run",
        { action: "resume_wake", runId: run.runId, reason: "operator_resume" },
        rig.captainRef,
      ),
    );
    expect(rw.ok).toBe(true);
    expect(rw.captainWakePaused).toBe(false);
    expect(rw.flushed).toBe(true);
    const rwMsgs = rig.driver.calls
      .slice(logBeforeCmd)
      .filter((c) => c.method === "sendMessage" && c.agentRef.agentId === rig.captainRef.agentId);
    expect(rwMsgs).toHaveLength(1);
    if (rwMsgs[0]!.method === "sendMessage") {
      expect(rwMsgs[0]!.text).toContain("need answer on resume_wake");
    }
  });

  it("Phase 3.2: merges concurrent reports into one <orchestrator_inbox>; sent=true dequeues once, sent=false reverts to pending with retryCount", async () => {
    // Use a short debounce timer so multiple reports coalesce into a single batch
    const rig = await createRig({ captainDebounceMs: 60, captainMaxWaitMs: 300 });
    const run = await createActiveRun(rig, "run-outbox-batch");

    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({ id: "t-obx1", title: "O1", role: "engineer-1", inScope: ["src/app.ts"], verifyCommands: [] }),
        ],
      },
      rig.captainRef,
    );
    const s0 = (await rig.engine.getRun(run.runId))!;
    const ref1 = s0.members["engineer-1"]!.agentRef;

    const logStart = rig.driver.calls.length;
    await Promise.all([
      rig.router.callMemberTool(
        "member_report",
        { runId: run.runId, kind: "blocker", text: "blocker-one" },
        ref1,
      ),
      rig.router.callMemberTool(
        "member_report",
        { runId: run.runId, kind: "question", text: "question-two" },
        ref1,
      ),
      rig.router.callMemberTool(
        "member_report",
        { runId: run.runId, kind: "progress", text: "progress-three" },
        ref1,
      ),
    ]);

    // Wait for debounce flush
    await flushMicrotasks(150);

    const batchMsgs = rig.driver.calls
      .slice(logStart)
      .filter((c) => c.method === "sendMessage" && c.agentRef.agentId === rig.captainRef.agentId);
    expect(batchMsgs).toHaveLength(1);
    if (batchMsgs[0]!.method === "sendMessage") {
      expect(batchMsgs[0]!.text).toContain("<orchestrator_inbox");
      expect(batchMsgs[0]!.text).toContain("blocker-one");
      expect(batchMsgs[0]!.text).toContain("question-two");
      expect(batchMsgs[0]!.text).toContain("progress-three");
    }
    expect((await rig.engine.getRun(run.runId))!.captainOutbox).toHaveLength(0);

    // Calling flush again does NOT re-send delivered items
    const logAfterDelivered = rig.driver.calls.length;
    expect(await rig.engine.flushCaptainOutbox(run.runId)).toBe(false);
    expect(
      rig.driver.calls.slice(logAfterDelivered).filter((c) => c.method === "sendMessage"),
    ).toEqual([]);

    // Enqueue a blocker while driver rejects sendMessage -> reverts to pending & increments retryCount
    const spy = vi.spyOn(rig.driver, "sendMessage").mockResolvedValueOnce(false);
    await rig.router.callMemberTool(
      "member_report",
      { runId: run.runId, kind: "blocker", text: "retry-me" },
      ref1,
    );
    const flushedFail = await rig.engine.flushCaptainOutbox(run.runId);
    spy.mockRestore();
    expect(flushedFail).toBe(false);
    const afterFail = (await rig.engine.getRun(run.runId))!;
    expect(afterFail.captainOutbox).toHaveLength(1);
    expect(afterFail.captainOutbox[0]!.status).toBe("pending");
    expect(afterFail.captainOutbox[0]!.retryCount).toBe(1);

    // Next flush succeeds and empties outbox
    expect(await rig.engine.flushCaptainOutbox(run.runId)).toBe(true);
    expect((await rig.engine.getRun(run.runId))!.captainOutbox).toHaveLength(0);
  });

  it("Phase 3.3: dynamic piggyback buffer triggers merged flush when full and stays silent when below threshold", async () => {
    const rig = await createRig({
      captainDebounceMs: 0,
      captainOutboxPolicy: { piggybackMaxSize: 10, piggybackMemberRatio: 0.75 },
    });
    const run = await createActiveRun(rig, "run-dyn-buffer");

    // Dispatch 4 active members -> max(10, ceil(4 * 0.75)) = 10
    const spawnBatch = await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: ["engineer-1", "engineer-2", "engineer-3", "engineer-4"].map((role, idx) =>
          makeTaskInput({
            id: `t-dyn-${idx + 1}`,
            kind: "research",
            title: `Dynamic buffer member ${idx + 1}`,
            role,
            isolation: "read-only",
            inScope: [],
            verifyCommands: [],
          }),
        ),
      },
      rig.captainRef,
    );
    expect(spawnBatch.isError, spawnBatch.text).toBeFalsy();
    const s0 = (await rig.engine.getRun(run.runId))!;
    const ref1 = s0.members["engineer-1"]!.agentRef;

    const status = parseData(
      await rig.router.callCaptainTool("orch_status", { runId: run.runId }, rig.captainRef),
    );
    expect((status.pendingOutboxCount as { piggybackBufferLimit: number }).piggybackBufferLimit).toBe(10);

    const logStart = rig.driver.calls.length;
    for (let i = 1; i <= 9; i += 1) {
      await rig.router.callMemberTool(
        "member_report",
        { runId: run.runId, kind: i % 2 === 0 ? "finding" : "progress", text: `p${i}` },
        ref1,
      );
    }
    // Below threshold (9 < 10) -> zero wakes
    expect(
      rig.driver.calls.slice(logStart).filter((c) => c.method === "sendMessage" && c.agentRef.agentId === rig.captainRef.agentId),
    ).toEqual([]);

    // Tenth piggyback item fills buffer (10 == 10) -> triggers merged flush & clears
    const tenth = parseData(
      await rig.router.callMemberTool(
        "member_report",
        { runId: run.runId, kind: "progress", text: "p10" },
        ref1,
      ),
    );
    expect(tenth.bufferFull).toBe(true);
    const wakes = rig.driver.calls
      .slice(logStart)
      .filter((c) => c.method === "sendMessage" && c.agentRef.agentId === rig.captainRef.agentId);
    expect(wakes).toHaveLength(1);
    if (wakes[0]!.method === "sendMessage") {
      // N = 4 -> maxBatchSize = 6; first batch carries p1..p6 + overflow remaining="4"
      expect(wakes[0]!.text).toContain("p1");
      expect(wakes[0]!.text).toContain("p6");
      expect(wakes[0]!.text).not.toContain("p9");
      expect(wakes[0]!.text).toContain('<inbox_overflow remaining="4"');
    }
    const remaining = (await rig.engine.getRun(run.runId))!.captainOutbox;
    expect(remaining.filter((i) => i.status === "pending").map((i) => i.text)).toEqual([
      "p7",
      "p8",
      "p9",
      "p10",
    ]);
    // Drain the remaining 4 items via slow-tier force flush
    expect(
      await rig.engine.captainOutbox.flushCaptainOutbox(run.runId, { forceDrainPiggyback: true }),
    ).toBe(true);
    const wakesAfter = rig.driver.calls
      .slice(logStart)
      .filter((c) => c.method === "sendMessage" && c.agentRef.agentId === rig.captainRef.agentId);
    expect(wakesAfter).toHaveLength(2);
    if (wakesAfter[1]!.method === "sendMessage") {
      expect(wakesAfter[1]!.text).toContain("p7");
      expect(wakesAfter[1]!.text).toContain("p10");
      expect(wakesAfter[1]!.text).not.toContain("<inbox_overflow");
    }
    expect((await rig.engine.getRun(run.runId))!.captainOutbox).toHaveLength(0);
  });

  it("v1.1 Stage 2A: three-tier capped watermark, overflow folding, and protected event preservation", async () => {
    const rig = await createRig({ captainDebounceMs: 0 });
    const run = await createActiveRun(rig, "run-stage2a-quotas");

    // Dispatch 6 active members (engineer-1..4 + reviewer-1..2) -> watermark uses N=6 -> ceil(0.75*6) = 5
    const spawnBatch = await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: ["engineer-1", "engineer-2", "engineer-3", "engineer-4", "reviewer-1", "reviewer-2"].map((role, idx) =>
          makeTaskInput({
            id: `t-watermark-${idx + 1}`,
            kind: "research",
            title: `Watermark member ${idx + 1}`,
            role,
            isolation: "read-only",
            inScope: [],
            verifyCommands: [],
          }),
        ),
      },
      rig.captainRef,
    );
    expect(spawnBatch.isError, spawnBatch.text).toBeFalsy();
    // Add 4 retired members directly in snapshot and verify they are excluded from N
    await rig.store.withRunLock(run.runId, async () => {
      const cur = (await rig.store.loadSnapshot(run.runId))!;
      const extraRetired = Object.fromEntries(
        [1, 2, 3, 4].map((idx) => [
          `retired-${idx}`,
          {
            role: `retired-${idx}`,
            agentRef: { hostId: "local", workspaceId: "ws-audit", agentId: `ag-ret-${idx}` },
            state: "retired" as const,
            activeTaskId: null,
            activeAttemptId: null,
            transportMode: "direct-mcp" as const,
            degradedCapabilities: [],
            pendingDeliveries: [],
            spawnedAt: rig.engine.now(),
            lastSeenAt: rig.engine.now(),
          },
        ]),
      );
      await rig.engine.persistAndEmit(
        { ...cur, members: { ...cur.members, ...extraRetired } },
        [],
      );
    });
    const statusActive = parseData(
      await rig.router.callCaptainTool("orch_status", { runId: run.runId }, rig.captainRef),
    );
    expect((statusActive.pendingOutboxCount as { piggybackBufferLimit: number }).piggybackBufferLimit).toBe(5);

    // Inject 26 items (N=6 -> maxBufferCapacity=24): 1 protected blocker + 20 same-source progress + 5 unique findings
    await rig.store.withRunLock(run.runId, async () => {
      let cur = (await rig.store.loadSnapshot(run.runId))!;
      const now = rig.engine.now();
      const blocker = enqueueCaptainOutbox(
        cur,
        {
          source: "member_report",
          kind: "blocker",
          fromRole: "engineer-1",
          taskId: "t-crit",
          text: "must-keep-blocker",
          wakeRequired: true,
        },
        now,
      );
      if (blocker.enqueued) cur = blocker.state;
      for (let i = 1; i <= 20; i += 1) {
        const p = enqueueCaptainOutbox(
          cur,
          {
            source: "member_report",
            kind: "progress",
            fromRole: "engineer-1",
            taskId: "t-fold",
            text: `fold-${i}`,
            wakeRequired: false,
          },
          now + i,
        );
        if (p.enqueued) cur = p.state;
      }
      for (let i = 1; i <= 5; i += 1) {
        const f = enqueueCaptainOutbox(
          cur,
          {
            source: "member_report",
            kind: "finding",
            fromRole: `engineer-${i + 1}`,
            taskId: `t-f-${i}`,
            text: `keep-finding-${i}`,
            wakeRequired: false,
          },
          now + 30 + i,
        );
        if (f.enqueued) cur = f.state;
      }
      await rig.engine.persistAndEmit(cur, []);
    });

    const beforeFlush = (await rig.engine.getRun(run.runId))!;
    const pending = beforeFlush.captainOutbox.filter((i) => i.status === "pending");
    const dropped = beforeFlush.captainOutbox.filter((i) => i.status === "dropped");
    expect(pending.some((i) => i.text === "must-keep-blocker")).toBe(true);
    expect(pending.some((i) => i.text === "fold-20")).toBe(true);
    expect(pending).toHaveLength(7); // 1 blocker + 1 latest progress + 5 findings
    expect(dropped).toHaveLength(19);
    expect(dropped.every((i) => i.dropReason === "folded_same_source")).toBe(true);

    expect(await rig.engine.flushCaptainOutbox(run.runId)).toBe(true);
    const msgs = captainMessages(rig.driver, rig.captainRef);
    const delivered = msgs[msgs.length - 1]!;
    expect(delivered).toContain("must-keep-blocker");
    expect(delivered).toContain("fold-20");
    expect(delivered).toContain("keep-finding-5");
    expect(delivered).not.toContain("<inbox_overflow");
    expect((await rig.engine.getRun(run.runId))!.captainOutbox).toHaveLength(0);
  });

  it("Phase 3.4: JIT lease/task pruning drops stale reports & superseded progress with zero wake on empty batch", async () => {
    const rig = await createRig({ captainDebounceMs: 0 });
    const run = await createActiveRun(rig, "run-jit-prune");

    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({ id: "t-jit", title: "JIT Task", role: "engineer-1", inScope: ["src/app.ts"], verifyCommands: [] }),
        ],
      },
      rig.captainRef,
    );
    const s0 = (await rig.engine.getRun(run.runId))!;
    const att1 = s0.tasks["t-jit"]!.activeAttemptId!;

    // Inject stale progress + stale blocker directly tied to t-jit/att1, then mark t-jit done & lease completed
    await rig.store.withRunLock(run.runId, async () => {
      const cur = (await rig.store.loadSnapshot(run.runId))!;
      const now = rig.engine.now();
      let st = {
        ...cur,
        tasks: {
          ...cur.tasks,
          "t-jit": { ...cur.tasks["t-jit"]!, status: "done" as const, activeAttemptId: null },
        },
        leases: {
          ...cur.leases,
          [att1]: { ...cur.leases[att1]!, status: "completed" as const },
        },
      };
      const r1 = enqueueCaptainOutbox(st, {
        source: "member_report",
        kind: "progress",
        fromRole: "engineer-1",
        taskId: "t-jit",
        attemptId: att1,
        leaseEpoch: 1,
        text: "stale-progress",
        wakeRequired: false,
      }, now);
      if (r1.enqueued) st = r1.state;
      const r2 = enqueueCaptainOutbox(st, {
        source: "member_report",
        kind: "blocker",
        fromRole: "engineer-1",
        taskId: "t-jit",
        attemptId: att1,
        leaseEpoch: 1,
        text: "stale-blocker-after-done",
        wakeRequired: true,
      }, now);
      if (r2.enqueued) st = r2.state;
      await rig.engine.persistAndEmit(st, []);
    });

    const logStart = rig.driver.calls.length;
    const flushed = await rig.engine.flushCaptainOutbox(run.runId);
    expect(flushed).toBe(false);
    expect(
      rig.driver.calls.slice(logStart).filter((c) => c.method === "sendMessage"),
    ).toEqual([]);
    expect((await rig.engine.getRun(run.runId))!.captainOutbox).toHaveLength(0);
  });

  it("Phase 3.5: downlink sendMessage failure retries on member turn_finished, host_online, and tool piggyback; member turn_canceled never triggers liveness", async () => {
    // 1. Verify member turn_canceled NEVER triggers evaluateTurnFinished (even with maxL1Reminders=0)
    const cancelRig = await createRig({
      captainDebounceMs: 0,
      livenessPolicy: { maxL1Reminders: 0, zeroByteStallMs: 0, idleGraceMs: 0 },
    });
    const cancelRun = await createActiveRun(cancelRig, "run-member-cancel");
    await cancelRig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: cancelRun.runId,
        tasks: [
          makeTaskInput({ id: "t-mc1", title: "MC1", role: "engineer-1", inScope: ["src/app.ts"], verifyCommands: [] }),
        ],
      },
      cancelRig.captainRef,
    );
    const cs0 = (await cancelRig.engine.getRun(cancelRun.runId))!;
    const cref1 = cs0.members["engineer-1"]!.agentRef;
    const logBeforeCancel = cancelRig.driver.calls.length;
    await cancelRig.engine.handleHostEvent({
      type: "turn_canceled",
      agentRef: cref1,
      reason: "user_cancel",
      at: cancelRig.engine.now(),
    });
    expect((await cancelRig.engine.getRun(cancelRun.runId))!.tasks["t-mc1"]!.status).toBe("doing");
    expect(
      cancelRig.driver.calls.slice(logBeforeCancel).filter((c) => c.method === "sendMessage"),
    ).toEqual([]);

    // 2. Downlink retry checks with standard liveness policy
    const rig = await createRig({
      captainDebounceMs: 0,
      livenessPolicy: { maxL1Reminders: 2, zeroByteStallMs: 180_000, idleGraceMs: 15_000 },
    });
    const run = await createActiveRun(rig, "run-dl-retry");

    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({ id: "t-dl1", title: "DL1", role: "engineer-1", inScope: ["src/app.ts"], verifyCommands: [] }),
        ],
      },
      rig.captainRef,
    );
    const s0 = (await rig.engine.getRun(run.runId))!;
    const ref1 = s0.members["engineer-1"]!.agentRef;

    // 2a. Fail direct send -> queued in pendingDeliveries -> auto-retry on member turn_finished
    const spy1 = vi.spyOn(rig.driver, "sendMessage").mockResolvedValueOnce(false);
    const fail1 = await rig.router.callCaptainTool(
      "orch_message",
      { action: "direct", runId: run.runId, targetRole: "engineer-1", text: "retry-on-turn-finished" },
      rig.captainRef,
    );
    spy1.mockRestore();
    expect(fail1.isError).toBe(true);
    expect((await rig.engine.getRun(run.runId))!.members["engineer-1"]!.pendingDeliveries).toHaveLength(1);

    const logBeforeTf = rig.driver.calls.length;
    await rig.engine.handleHostEvent({
      type: "turn_finished",
      agentRef: ref1,
      at: rig.engine.now(),
    });
    expect(
      rig.driver.calls
        .slice(logBeforeTf)
        .some((c) => c.method === "sendMessage" && c.agentRef.agentId === ref1.agentId && c.text.includes("retry-on-turn-finished")),
    ).toBe(true);
    expect((await rig.engine.getRun(run.runId))!.members["engineer-1"]!.pendingDeliveries).toHaveLength(0);

    // 3. Fail direct send -> queued -> auto-retry on host_status_changed(online: true)
    const spy2 = vi.spyOn(rig.driver, "sendMessage").mockResolvedValueOnce(false);
    await rig.router.callCaptainTool(
      "orch_message",
      { action: "direct", runId: run.runId, targetRole: "engineer-1", text: "retry-on-host-online" },
      rig.captainRef,
    );
    spy2.mockRestore();
    expect((await rig.engine.getRun(run.runId))!.members["engineer-1"]!.pendingDeliveries).toHaveLength(1);

    const logBeforeHost = rig.driver.calls.length;
    await rig.engine.handleHostEvent({
      type: "host_status_changed",
      hostId: ref1.hostId,
      online: true,
      at: rig.engine.now(),
    });
    expect(
      rig.driver.calls
        .slice(logBeforeHost)
        .some((c) => c.method === "sendMessage" && c.agentRef.agentId === ref1.agentId && c.text.includes("retry-on-host-online")),
    ).toBe(true);
    expect((await rig.engine.getRun(run.runId))!.members["engineer-1"]!.pendingDeliveries).toHaveLength(0);

    // 4. Fail direct send -> queued -> piggybacked on next member_report call
    const spy3 = vi.spyOn(rig.driver, "sendMessage").mockResolvedValueOnce(false);
    await rig.router.callCaptainTool(
      "orch_message",
      { action: "direct", runId: run.runId, targetRole: "engineer-1", text: "piggyback-on-report" },
      rig.captainRef,
    );
    spy3.mockRestore();

    const reportRes = parseData(
      await rig.router.callMemberTool(
        "member_report",
        { runId: run.runId, kind: "progress", text: "checking in" },
        ref1,
      ),
    );
    expect(reportRes.ok).toBe(true);
    expect((reportRes.piggybackMessages as Array<{ text: string }>).map((m) => m.text)).toEqual([
      "piggyback-on-report",
    ]);
    expect((await rig.engine.getRun(run.runId))!.members["engineer-1"]!.pendingDeliveries).toHaveLength(0);
  });

  it("Phase 3.6: orch_run(create) injects runTailProtocol and cold boot resets inflight captainOutbox to pending", async () => {
    const rig = await createRig({ autoStart: false });
    const created = parseData(
      await rig.router.callCaptainTool(
        "orch_run",
        {
          action: "create",
          teamName: "default-dev",
          mode: "team",
          gate: "auto",
          repoRoot: rig.repoRoot,
        },
        rig.captainRef,
      ),
    );
    expect(created.ok).toBe(true);
    expect(typeof created.runTailProtocol).toBe("string");
    expect((created.runTailProtocol as string).length).toBeGreaterThan(20);

    const runId = created.runId as string;
    // Inject an inflight outbox item left over from a simulated crash
    await rig.store.withRunLock(runId, async () => {
      const cur = (await rig.store.loadSnapshot(runId))!;
      const now = rig.engine.now();
      await rig.engine.persistAndEmit(
        {
          ...cur,
          status: "active",
          captainOutbox: [
            {
              id: "obx-crash-1",
              seq: 1,
              createdAt: now,
              source: "member_report",
              kind: "blocker",
              fromRole: "engineer-1",
              taskId: null,
              attemptId: null,
              leaseEpoch: 0,
              refs: [],
              text: "survived-crash",
              wakeRequired: true,
              status: "inflight",
              batchId: "old-batch",
              dropReason: null,
              retryCount: 0,
              deliveredAt: null,
            },
          ],
        },
        [],
      );
    });

    await rig.engine.start();
    closers.push(async () => {
      await rig.engine.stop();
    });

    const recovered = (await rig.engine.getRun(runId))!;
    expect(recovered.captainOutbox).toHaveLength(1);
    expect(recovered.captainOutbox[0]!.status).toBe("pending");
    expect(recovered.captainOutbox[0]!.batchId).toBeNull();
  });

  it("M0-3: orch_tasks(amend) releases lease and awaits abortAgent before advanceRun spawns new attempt for same role", async () => {
    const rig = await createRig();
    const run = await createActiveRun(rig, "run-m0-3-amend-order");

    const addRes = parseData(
      await rig.router.callCaptainTool(
        "orch_tasks",
        {
          action: "add",
          runId: run.runId,
          tasks: [
            makeTaskInput({
              id: "t-amend",
              kind: "verification",
              title: "Amend ordering task",
              objective: "initial objective",
              role: "cua-1",
              isolation: "remote-env",
              inScope: [],
              verifyCommands: [],
            }),
          ],
        },
        rig.captainRef,
      ),
    );
    expect(addRes.ok).toBe(true);

    const before = (await rig.engine.getRun(run.runId))!;
    const att1 = before.tasks["t-amend"]!.activeAttemptId!;
    const oldRef = before.members["cua-1"]!.agentRef;
    expect(att1).toBeTruthy();
    expect(before.tasks["t-amend"]!.leaseEpoch).toBe(1);
    expect(before.tasks["t-amend"]!.contractRevision).toBe(1);
    expect(rig.engine.concurrency.activeCount(`${run.runId}:cua`)).toBe(1);

    const timeline: string[] = [];
    let stateAtAbortStart: {
      leaseStatus: string | undefined;
      taskActiveAttempt: string | null | undefined;
      cuaActiveCount: number;
    } | null = null;
    let cuaActiveAtAdvanceEntry: number | null = null;

    const origAbort = rig.driver.abortAgent.bind(rig.driver);
    const origSpawn = rig.driver.spawnAgent.bind(rig.driver);
    const origAdvance = rig.engine.advanceRun.bind(rig.engine);
    vi.spyOn(rig.driver, "abortAgent").mockImplementation(async (ref) => {
      timeline.push(`abort:start:${ref.agentId}`);
      const snap = (await rig.engine.getRun(run.runId))!;
      stateAtAbortStart = {
        leaseStatus: snap.leases[att1]?.status,
        taskActiveAttempt: snap.tasks["t-amend"]?.activeAttemptId,
        cuaActiveCount: rig.engine.concurrency.activeCount(`${run.runId}:cua`),
      };
      // Intentional delay so premature advanceRun would interleave spawnAgent before abort:end.
      await new Promise((r) => setTimeout(r, 30));
      await origAbort(ref);
      timeline.push(`abort:end:${ref.agentId}`);
    });
    vi.spyOn(rig.driver, "spawnAgent").mockImplementation(async (spec) => {
      timeline.push(`spawn:start:${spec.role}`);
      const spawned = await origSpawn(spec);
      timeline.push(`spawn:end:${spec.role}:${spawned.agentRef.agentId}`);
      return spawned;
    });
    const advanceSpy = vi.spyOn(rig.engine, "advanceRun").mockImplementation(async (runId) => {
      cuaActiveAtAdvanceEntry = rig.engine.concurrency.activeCount(`${run.runId}:cua`);
      timeline.push(`advance:start:${cuaActiveAtAdvanceEntry}`);
      return await origAdvance(runId);
    });

    const amendRes = parseData(
      await rig.router.callCaptainTool(
        "orch_tasks",
        {
          action: "amend",
          runId: run.runId,
          taskId: "t-amend",
          objective: "updated objective after amend",
        },
        rig.captainRef,
      ),
    );
    expect(amendRes.ok).toBe(true);
    expect(amendRes.requiresRevoke).toBe(true);
    expect(amendRes.revokedAttemptId).toBe(att1);

    expect(advanceSpy).toHaveBeenCalledTimes(1);
    expect(stateAtAbortStart).toEqual({
      leaseStatus: "revoked",
      taskActiveAttempt: null,
      cuaActiveCount: 1,
    });
    expect(cuaActiveAtAdvanceEntry).toBe(0);

    const abortEndIdx = timeline.findIndex((e) => e === `abort:end:${oldRef.agentId}`);
    const advanceStartIdx = timeline.findIndex((e) => e === "advance:start:0");
    const spawnStartIdx = timeline.findIndex((e) => e === "spawn:start:cua-1");
    expect(abortEndIdx).toBeGreaterThanOrEqual(0);
    expect(advanceStartIdx).toBeGreaterThan(abortEndIdx);
    expect(spawnStartIdx).toBeGreaterThan(advanceStartIdx);

    // Same role must be re-dispatched immediately without waiting for reconcileSweep.
    const after = (await rig.engine.getRun(run.runId))!;
    const att2 = after.tasks["t-amend"]!.activeAttemptId;
    expect(att2).toBeTruthy();
    expect(att2).not.toBe(att1);
    expect(after.tasks["t-amend"]!.leaseEpoch).toBe(2);
    expect(after.tasks["t-amend"]!.contractRevision).toBe(2);
    expect(after.tasks["t-amend"]!.objective).toBe("updated objective after amend");
    expect(after.leases[att1]!.status).toBe("revoked");
    expect(after.leases[att2!]!.status).toBe("active");
    expect(after.members["cua-1"]!.activeAttemptId).toBe(att2);
    expect(after.members["cua-1"]!.agentRef.agentId).not.toBe(oldRef.agentId);
    expect(rig.engine.concurrency.activeCount(`${run.runId}:cua`)).toBe(1);
  });

  it("M0-3: concurrent advanceRun waits on abort barrier during in-flight amend abort and persist failure preserves slot", async () => {
    const rig = await createRig();
    const run = await createActiveRun(rig, "run-m0-3-abort-barrier");

    const addRes = parseData(
      await rig.router.callCaptainTool(
        "orch_tasks",
        {
          action: "add",
          runId: run.runId,
          tasks: [
            makeTaskInput({
              id: "t-barrier",
              kind: "verification",
              title: "Abort barrier task",
              objective: "initial",
              role: "cua-1",
              isolation: "remote-env",
              inScope: [],
              verifyCommands: [],
            }),
          ],
        },
        rig.captainRef,
      ),
    );
    expect(addRes.ok).toBe(true);
    const before = (await rig.engine.getRun(run.runId))!;
    const att1 = before.tasks["t-barrier"]!.activeAttemptId!;
    const oldRef = before.members["cua-1"]!.agentRef;
    expect(rig.engine.concurrency.activeCount(`${run.runId}:cua`)).toBe(1);

    // If persistAndEmit fails inside mutate(), tier slot must NOT be released and abort/advance must NOT run.
    const persistSpy = vi
      .spyOn(rig.engine, "persistAndEmit")
      .mockRejectedValueOnce(new Error("simulated disk failure"));
    const abortSpyForFail = vi.spyOn(rig.driver, "abortAgent");
    const advanceSpyForFail = vi.spyOn(rig.engine, "advanceRun");

    const persistFailRes = await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "amend",
        runId: run.runId,
        taskId: "t-barrier",
        objective: "should fail to persist",
      },
      rig.captainRef,
    );
    expect(persistFailRes.isError).toBe(true);
    expect(parseData(persistFailRes).code).toBe("ERR_INTERNAL");
    expect(String(parseData(persistFailRes).message)).toMatch(/simulated disk failure/);
    expect(persistSpy).toHaveBeenCalledTimes(1);
    expect(abortSpyForFail).not.toHaveBeenCalled();
    expect(advanceSpyForFail).not.toHaveBeenCalled();
    expect(rig.engine.concurrency.activeCount(`${run.runId}:cua`)).toBe(1);
    const afterPersistFail = (await rig.engine.getRun(run.runId))!;
    expect(afterPersistFail.tasks["t-barrier"]!.activeAttemptId).toBe(att1);
    expect(afterPersistFail.leases[att1]!.status).toBe("active");
    persistSpy.mockRestore();
    abortSpyForFail.mockRestore();
    advanceSpyForFail.mockRestore();

    // Now trigger a real amend whose abortAgent stays in flight while a concurrent advanceRun fires.
    let resolveAbort!: () => void;
    let notifyAbortStarted!: () => void;
    const abortStarted = new Promise<void>((r) => {
      notifyAbortStarted = r;
    });
    const abortGate = new Promise<void>((r) => {
      resolveAbort = r;
    });
    const timeline: string[] = [];
    let spawnCount = 0;

    const origAbort = rig.driver.abortAgent.bind(rig.driver);
    const origSpawn = rig.driver.spawnAgent.bind(rig.driver);
    vi.spyOn(rig.driver, "abortAgent").mockImplementation(async (ref) => {
      timeline.push(`abort:start:${ref.agentId}`);
      notifyAbortStarted();
      await abortGate;
      await origAbort(ref);
      timeline.push(`abort:end:${ref.agentId}`);
    });
    vi.spyOn(rig.driver, "spawnAgent").mockImplementation(async (spec) => {
      spawnCount += 1;
      timeline.push(`spawn:start:${spec.role}:${spawnCount}`);
      const spawned = await origSpawn(spec);
      timeline.push(`spawn:end:${spec.role}:${spawned.agentRef.agentId}`);
      return spawned;
    });

    const amendPromise = rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "amend",
        runId: run.runId,
        taskId: "t-barrier",
        objective: "updated behind barrier",
      },
      rig.captainRef,
    );
    await abortStarted;

    // Concurrent advanceRun (e.g. from reconcileSweep or sibling completion) must block behind abort barrier.
    const concurrentAdvance = rig.engine.advanceRun(run.runId);
    await flushMicrotasks(30);
    expect(spawnCount).toBe(0);
    expect(rig.engine.concurrency.activeCount(`${run.runId}:cua`)).toBe(1);

    resolveAbort();
    const [rawAmend] = await Promise.all([amendPromise, concurrentAdvance]);
    const amendRes = parseData(rawAmend);
    expect(amendRes.ok).toBe(true);
    expect(amendRes.revokedAttemptId).toBe(att1);

    const abortEndIdx = timeline.findIndex((e) => e === `abort:end:${oldRef.agentId}`);
    const spawnStartIdx = timeline.findIndex((e) => e === "spawn:start:cua-1:1");
    expect(abortEndIdx).toBeGreaterThanOrEqual(0);
    expect(spawnStartIdx).toBeGreaterThan(abortEndIdx);
    expect(spawnCount).toBe(1);

    const after = (await rig.engine.getRun(run.runId))!;
    const att2 = after.tasks["t-barrier"]!.activeAttemptId;
    expect(att2).toBeTruthy();
    expect(att2).not.toBe(att1);
    expect(after.tasks["t-barrier"]!.leaseEpoch).toBe(2);
    expect(after.leases[att2!]!.status).toBe("active");
    expect(rig.engine.concurrency.activeCount(`${run.runId}:cua`)).toBe(1);
  });

  it("M0-3: orch_tasks(amend) handles abortAgent rejection, requiresRevoke=false advance, and error-path no-op", async () => {
    const rig = await createRig();
    const run = await createActiveRun(rig, "run-m0-3-amend-paths");

    const addRes = parseData(
      await rig.router.callCaptainTool(
        "orch_tasks",
        {
          action: "add",
          runId: run.runId,
          tasks: [
            makeTaskInput({
              id: "t-abort-fail",
              kind: "verification",
              title: "Abort failure fallback task",
              objective: "initial",
              role: "cua-1",
              isolation: "remote-env",
              inScope: [],
              verifyCommands: [],
            }),
            makeTaskInput({
              id: "t-blocked",
              kind: "implementation",
              title: "Blocked task to unblock via amend",
              objective: "run once unblocked",
              role: "engineer-1",
              after: ["t-abort-fail"],
              isolation: "worktree",
              inScope: ["src/unblocked.ts"],
              verifyCommands: [],
            }),
          ],
        },
        rig.captainRef,
      ),
    );
    expect(addRes.ok).toBe(true);
    const before = (await rig.engine.getRun(run.runId))!;
    const att1 = before.tasks["t-abort-fail"]!.activeAttemptId!;
    expect(before.tasks["t-blocked"]!.status).toBe("pending");
    expect(rig.engine.concurrency.activeCount(`${run.runId}:cua`)).toBe(1);

    // 1) abortAgent rejection fallback: still returns ok:true, releases tier slot, and re-dispatches.
    let activeAtAdvance: number | null = null;
    const origAdvance = rig.engine.advanceRun.bind(rig.engine);
    const abortSpy = vi
      .spyOn(rig.driver, "abortAgent")
      .mockRejectedValueOnce(new Error("abort RPC timeout"));
    const advanceSpy = vi.spyOn(rig.engine, "advanceRun").mockImplementation(async (runId) => {
      activeAtAdvance = rig.engine.concurrency.activeCount(`${run.runId}:cua`);
      return await origAdvance(runId);
    });

    const failAmendRes = parseData(
      await rig.router.callCaptainTool(
        "orch_tasks",
        {
          action: "amend",
          runId: run.runId,
          taskId: "t-abort-fail",
          objective: "updated despite abort failure",
        },
        rig.captainRef,
      ),
    );
    expect(failAmendRes.ok).toBe(true);
    expect(failAmendRes.requiresRevoke).toBe(true);
    expect(failAmendRes.revokedAttemptId).toBe(att1);
    expect(abortSpy).toHaveBeenCalledTimes(1);
    expect(advanceSpy).toHaveBeenCalledTimes(1);
    expect(activeAtAdvance).toBe(0);

    const afterAbortFail = (await rig.engine.getRun(run.runId))!;
    const att2 = afterAbortFail.tasks["t-abort-fail"]!.activeAttemptId;
    expect(att2).toBeTruthy();
    expect(att2).not.toBe(att1);
    expect(afterAbortFail.tasks["t-abort-fail"]!.leaseEpoch).toBe(2);
    expect(afterAbortFail.leases[att2!]!.status).toBe("active");
    expect(rig.engine.concurrency.activeCount(`${run.runId}:cua`)).toBe(1);

    // 1b) Synchronous throw from abortAgent must also release tier slot and run advanceRun.
    abortSpy.mockClear();
    advanceSpy.mockClear();
    activeAtAdvance = null;
    abortSpy.mockImplementationOnce(() => {
      throw new Error("sync abort throw");
    });
    const syncThrowAmendRes = parseData(
      await rig.router.callCaptainTool(
        "orch_tasks",
        {
          action: "amend",
          runId: run.runId,
          taskId: "t-abort-fail",
          objective: "updated despite sync abort throw",
        },
        rig.captainRef,
      ),
    );
    expect(syncThrowAmendRes.ok).toBe(true);
    expect(syncThrowAmendRes.requiresRevoke).toBe(true);
    expect(syncThrowAmendRes.revokedAttemptId).toBe(att2);
    expect(abortSpy).toHaveBeenCalledTimes(1);
    expect(advanceSpy).toHaveBeenCalledTimes(1);
    expect(activeAtAdvance).toBe(0);

    const afterSyncThrow = (await rig.engine.getRun(run.runId))!;
    const att3 = afterSyncThrow.tasks["t-abort-fail"]!.activeAttemptId;
    expect(att3).toBeTruthy();
    expect(att3).not.toBe(att2);
    expect(afterSyncThrow.tasks["t-abort-fail"]!.leaseEpoch).toBe(3);
    expect(afterSyncThrow.leases[att3!]!.status).toBe("active");
    expect(rig.engine.concurrency.activeCount(`${run.runId}:cua`)).toBe(1);

    // 2) requiresRevoke=false: unblocking pending task skips abortAgent and still advances.
    abortSpy.mockClear();
    advanceSpy.mockClear();
    const unblockRes = parseData(
      await rig.router.callCaptainTool(
        "orch_tasks",
        {
          action: "amend",
          runId: run.runId,
          taskId: "t-blocked",
          after: [],
        },
        rig.captainRef,
      ),
    );
    expect(unblockRes.ok).toBe(true);
    expect(unblockRes.requiresRevoke).toBe(false);
    expect(abortSpy).not.toHaveBeenCalled();
    expect(advanceSpy).toHaveBeenCalledTimes(1);
    const afterUnblock = (await rig.engine.getRun(run.runId))!;
    expect(afterUnblock.tasks["t-blocked"]!.status).toBe("doing");
    expect(afterUnblock.tasks["t-blocked"]!.activeAttemptId).toBeTruthy();

    // 3) Error path (!amended.ok): calls neither abortAgent nor advanceRun.
    abortSpy.mockClear();
    advanceSpy.mockClear();
    const errRes = parseData(
      await rig.router.callCaptainTool(
        "orch_tasks",
        {
          action: "amend",
          runId: run.runId,
          taskId: "t-does-not-exist",
          objective: "nope",
        },
        rig.captainRef,
      ),
    );
    expect(errRes.ok).toBe(false);
    expect(abortSpy).not.toHaveBeenCalled();
    expect(advanceSpy).not.toHaveBeenCalled();
  });

  it("M0-3: orch_tasks(amend) on flat remote-env windows role re-dispatches same role via idle reuse without idle_reuse_send_failed", async () => {
    const rig = await createRig();
    const run = await createActiveRun(rig, "run-m0-3-proxy-relay-reuse");

    const addRes = parseData(
      await rig.router.callCaptainTool(
        "orch_tasks",
        {
          action: "add",
          runId: run.runId,
          tasks: [
            makeTaskInput({
              id: "t-proxy-amend",
              kind: "verification",
              title: "Proxy-relay amend reuse task",
              objective: "initial proxy objective",
              role: "windows-ui-tester-1",
              isolation: "remote-env",
              inScope: [],
              verifyCommands: [],
            }),
          ],
        },
        rig.captainRef,
      ),
    );
    expect(addRes.ok).toBe(true);

    const before = (await rig.engine.getRun(run.runId))!;
    const att1 = before.tasks["t-proxy-amend"]!.activeAttemptId!;
    const oldRef = before.members["windows-ui-tester-1"]!.agentRef;
    expect(before.members["windows-ui-tester-1"]!.transportMode).toBe("direct-mcp");
    expect(rig.engine.concurrency.activeCount(`${run.runId}:windows-ui-tester`)).toBe(1);

    const timeline: string[] = [];
    const sendCalls: Array<{ agentId: string; opts: Record<string, unknown> | undefined }> = [];
    const origAbort = rig.driver.abortAgent.bind(rig.driver);
    const origSend = rig.driver.sendMessage.bind(rig.driver);
    const spawnSpy = vi.spyOn(rig.driver, "spawnAgent");

    vi.spyOn(rig.driver, "abortAgent").mockImplementation(async (ref) => {
      timeline.push(`abort:start:${ref.agentId}`);
      await new Promise((r) => setTimeout(r, 25));
      await origAbort(ref);
      timeline.push(`abort:end:${ref.agentId}`);
    });
    vi.spyOn(rig.driver, "sendMessage").mockImplementation(async (ref, text, opts) => {
      timeline.push(`send:start:${ref.agentId}`);
      sendCalls.push({
        agentId: ref.agentId,
        opts: opts as Record<string, unknown> | undefined,
      });
      const ok = await origSend(ref, text, opts);
      timeline.push(`send:end:${ref.agentId}:${ok}`);
      return ok;
    });

    const amendRes = parseData(
      await rig.router.callCaptainTool(
        "orch_tasks",
        {
          action: "amend",
          runId: run.runId,
          taskId: "t-proxy-amend",
          objective: "updated proxy objective",
        },
        rig.captainRef,
      ),
    );
    expect(amendRes.ok).toBe(true);
    expect(amendRes.requiresRevoke).toBe(true);
    expect(amendRes.revokedAttemptId).toBe(att1);

    expect(spawnSpy).not.toHaveBeenCalled();
    expect(sendCalls).toEqual([
      {
        agentId: oldRef.agentId,
        opts: { queueIfBusy: false },
      },
    ]);
    const abortEndIdx = timeline.findIndex((e) => e === `abort:end:${oldRef.agentId}`);
    const sendStartIdx = timeline.findIndex((e) => e === `send:start:${oldRef.agentId}`);
    expect(abortEndIdx).toBeGreaterThanOrEqual(0);
    expect(sendStartIdx).toBeGreaterThan(abortEndIdx);

    const after = (await rig.engine.getRun(run.runId))!;
    const att2 = after.tasks["t-proxy-amend"]!.activeAttemptId;
    expect(att2).toBeTruthy();
    expect(att2).not.toBe(att1);
    expect(after.tasks["t-proxy-amend"]!.leaseEpoch).toBe(2);
    expect(after.tasks["t-proxy-amend"]!.contractRevision).toBe(2);
    expect(after.leases[att1]!.status).toBe("revoked");
    expect(after.leases[att2!]!.status).toBe("active");
    expect(after.leases[att2!]!.agentRef.agentId).toBe(oldRef.agentId);
    expect(after.members["windows-ui-tester-1"]!.activeAttemptId).toBe(att2);
    const walEvents = await rig.store.readWalEvents(run.runId);
    expect(
      walEvents.some(
        (ev) => ev.type === "lease.revoked" && ev.reason === "idle_reuse_send_failed",
      ),
    ).toBe(false);
    expect(rig.engine.concurrency.activeCount(`${run.runId}:windows-ui-tester`)).toBe(1);
  });

  it.each(["amend-first", "advance-first"] as const)(
    "M0-3: same-turn concurrent orch_tasks(amend) and advanceRun (%s) respect abort barrier on flat cua direct-mcp (maxConcurrency=2)",
    async (order) => {
      const rig = await createRig();
      const run = await createActiveRun(rig, `run-m0-3-race-direct-${order}`);

      const addRes = parseData(
        await rig.router.callCaptainTool(
          "orch_tasks",
          {
            action: "add",
            runId: run.runId,
            tasks: [
              makeTaskInput({
                id: "t-race-direct",
                kind: "verification",
                title: "Same-turn direct-mcp race task",
                objective: "initial",
                role: "cua-1",
                isolation: "remote-env",
                inScope: [],
                verifyCommands: [],
              }),
            ],
          },
          rig.captainRef,
        ),
      );
      expect(addRes.ok).toBe(true);

      const before = (await rig.engine.getRun(run.runId))!;
      const att1 = before.tasks["t-race-direct"]!.activeAttemptId!;
      const oldRef = before.members["cua-1"]!.agentRef;
      expect(before.members["cua-1"]!.transportMode).toBe("direct-mcp");
      expect(rig.engine.concurrency.activeCount(`${run.runId}:cua`)).toBe(1);

      const timeline: string[] = [];
      let spawnCount = 0;
      const origAbort = rig.driver.abortAgent.bind(rig.driver);
      const origSpawn = rig.driver.spawnAgent.bind(rig.driver);
      vi.spyOn(rig.driver, "abortAgent").mockImplementation(async (ref) => {
        timeline.push(`abort:start:${ref.agentId}`);
        await new Promise((r) => setTimeout(r, 40));
        await origAbort(ref);
        timeline.push(`abort:end:${ref.agentId}`);
      });
      vi.spyOn(rig.driver, "spawnAgent").mockImplementation(async (spec) => {
        spawnCount += 1;
        timeline.push(`spawn:start:${spec.role}:${spawnCount}`);
        const spawned = await origSpawn(spec);
        timeline.push(`spawn:end:${spec.role}:${spawned.agentRef.agentId}`);
        return spawned;
      });

      const callAmend = () =>
        rig.router.callCaptainTool(
          "orch_tasks",
          {
            action: "amend",
            runId: run.runId,
            taskId: "t-race-direct",
            objective: "updated concurrently",
          },
          rig.captainRef,
        );
      const callAdvance = () => rig.engine.advanceRun(run.runId);

      // Fire BOTH in the same turn WITHOUT awaiting abortStarted first.
      const rawAmend =
        order === "amend-first"
          ? (await Promise.all([callAmend(), callAdvance()]))[0]
          : (await Promise.all([callAdvance(), callAmend()]))[1];

      const amendRes = parseData(rawAmend);
      expect(amendRes.ok).toBe(true);
      expect(amendRes.requiresRevoke).toBe(true);
      expect(amendRes.revokedAttemptId).toBe(att1);

      expect(spawnCount).toBe(1);
      const abortEndIdx = timeline.findIndex((e) => e === `abort:end:${oldRef.agentId}`);
      const spawnStartIdx = timeline.findIndex((e) => e === "spawn:start:cua-1:1");
      expect(abortEndIdx).toBeGreaterThanOrEqual(0);
      expect(spawnStartIdx).toBeGreaterThan(abortEndIdx);

      const after = (await rig.engine.getRun(run.runId))!;
      const att2 = after.tasks["t-race-direct"]!.activeAttemptId;
      expect(att2).toBeTruthy();
      expect(att2).not.toBe(att1);
      expect(after.tasks["t-race-direct"]!.leaseEpoch).toBe(2);
      expect(after.leases[att1]!.status).toBe("revoked");
      expect(after.leases[att2!]!.status).toBe("active");
      expect(rig.engine.concurrency.activeCount(`${run.runId}:cua`)).toBe(1);
    },
  );

  it.each(["amend-first", "advance-first"] as const)(
    "M0-3: same-turn concurrent orch_tasks(amend) and advanceRun (%s) respect abort barrier on flat windows-ui-tester direct-mcp (maxConcurrency=2)",
    async (order) => {
      const rig = await createRig();
      const run = await createActiveRun(rig, `run-m0-3-race-proxy-${order}`);

      const addRes = parseData(
        await rig.router.callCaptainTool(
          "orch_tasks",
          {
            action: "add",
            runId: run.runId,
            tasks: [
              makeTaskInput({
                id: "t-race-proxy",
                kind: "verification",
                title: "Same-turn proxy-relay race task",
                objective: "initial",
                role: "windows-ui-tester-1",
                isolation: "remote-env",
                inScope: [],
                verifyCommands: [],
              }),
            ],
          },
          rig.captainRef,
        ),
      );
      expect(addRes.ok).toBe(true);

      const before = (await rig.engine.getRun(run.runId))!;
      const att1 = before.tasks["t-race-proxy"]!.activeAttemptId!;
      const oldRef = before.members["windows-ui-tester-1"]!.agentRef;
      expect(before.members["windows-ui-tester-1"]!.transportMode).toBe("direct-mcp");
      expect(rig.engine.concurrency.activeCount(`${run.runId}:windows-ui-tester`)).toBe(1);

      const timeline: string[] = [];
      const origAbort = rig.driver.abortAgent.bind(rig.driver);
      const origSend = rig.driver.sendMessage.bind(rig.driver);
      const spawnSpy = vi.spyOn(rig.driver, "spawnAgent");

      vi.spyOn(rig.driver, "abortAgent").mockImplementation(async (ref) => {
        timeline.push(`abort:start:${ref.agentId}`);
        await new Promise((r) => setTimeout(r, 40));
        await origAbort(ref);
        timeline.push(`abort:end:${ref.agentId}`);
      });
      vi.spyOn(rig.driver, "sendMessage").mockImplementation(async (ref, text, opts) => {
        timeline.push(`send:start:${ref.agentId}`);
        const ok = await origSend(ref, text, opts);
        timeline.push(`send:end:${ref.agentId}:${ok}`);
        return ok;
      });

      const callAmend = () =>
        rig.router.callCaptainTool(
          "orch_tasks",
          {
            action: "amend",
            runId: run.runId,
            taskId: "t-race-proxy",
            objective: "updated proxy concurrently",
          },
          rig.captainRef,
        );
      const callAdvance = () => rig.engine.advanceRun(run.runId);

      // Fire BOTH in the same turn WITHOUT awaiting abortStarted first.
      const rawAmend =
        order === "amend-first"
          ? (await Promise.all([callAmend(), callAdvance()]))[0]
          : (await Promise.all([callAdvance(), callAmend()]))[1];

      const amendRes = parseData(rawAmend);
      expect(amendRes.ok).toBe(true);
      expect(amendRes.requiresRevoke).toBe(true);
      expect(amendRes.revokedAttemptId).toBe(att1);

      expect(spawnSpy).not.toHaveBeenCalled();
      const abortEndIdx = timeline.findIndex((e) => e === `abort:end:${oldRef.agentId}`);
      const sendStartIdx = timeline.findIndex((e) => e === `send:start:${oldRef.agentId}`);
      expect(abortEndIdx).toBeGreaterThanOrEqual(0);
      expect(sendStartIdx).toBeGreaterThan(abortEndIdx);

      const after = (await rig.engine.getRun(run.runId))!;
      const att2 = after.tasks["t-race-proxy"]!.activeAttemptId;
      expect(att2).toBeTruthy();
      expect(att2).not.toBe(att1);
      expect(after.tasks["t-race-proxy"]!.leaseEpoch).toBe(2);
      expect(after.leases[att1]!.status).toBe("revoked");
      expect(after.leases[att2!]!.status).toBe("active");
      expect(after.leases[att2!]!.agentRef.agentId).toBe(oldRef.agentId);
      const walEvents = await rig.store.readWalEvents(run.runId);
      expect(
        walEvents.some(
          (ev) => ev.type === "lease.revoked" && ev.reason === "idle_reuse_send_failed",
        ),
      ).toBe(false);
      expect(rig.engine.concurrency.activeCount(`${run.runId}:windows-ui-tester`)).toBe(1);
    },
  );

  it("M1-1 & M1-2: enforces L1/L2/L3 tier policies, ERR_TIER_LIMIT recovery, and launch-locked mode guards", async () => {
    const rig = await createRig();

    // 1. L1 (delegation): created as active with gate=auto, exposes tierPolicy, skips brief/kickoff
    const l1Created = parseData(
      await rig.router.callCaptainTool(
        "orch_run",
        {
          action: "create",
          teamName: "default-dev",
          mode: "delegation",
          gate: "brief-confirm",
          repoRoot: rig.repoRoot,
        },
        rig.captainRef,
      ),
    );
    expect(l1Created.ok).toBe(true);
    expect(l1Created.status).toBe("active");
    expect(l1Created.gate).toBe("auto");
    expect(l1Created.tierPolicy).toMatchObject({
      tier: "L1",
      mode: "delegation",
      maxActiveTasks: 4,
      maxConcurrentWriters: 1,
      allowWorktree: false,
      allowSharedNotes: true,
      allowReviewTasks: false,
      allowMergeQueue: false,
    });
    const l1RunId = l1Created.runId as string;

    const l1Status = parseData(
      await rig.router.callCaptainTool("orch_status", { runId: l1RunId }, rig.captainRef),
    );
    expect(l1Status.tierPolicy).toMatchObject({ tier: "L1", mode: "delegation" });

    // L1 allows SharedNotes (captain & member) and rejects MergeQueue without
    // recommending that the caller escalate this launch-locked Run in place.
    const capNoteOk = parseData(
      await rig.router.callCaptainTool(
        "orch_note",
        { action: "write", runId: l1RunId, key: "k1", title: "Note", body: "allowed in L1" },
        rig.captainRef,
      ),
    );
    expect(capNoteOk.ok).toBe(true);

    const mergeErr = parseData(
      await rig.router.callCaptainTool(
        "orch_merge",
        { action: "enqueue", runId: l1RunId, taskId: "missing" },
        rig.captainRef,
      ),
    );
    expect(mergeErr.code).toBe("ERR_TIER_LIMIT");
    expect(mergeErr.details).toMatchObject({ mode: "delegation", tier: "L1", feature: "mergeQueue" });
    expect(mergeErr.details).not.toHaveProperty("recommendedMode");
    expect((mergeErr.nextSteps as string[]).some((s) => s.includes("create a new Run"))).toBe(true);
    expect((mergeErr.nextSteps as string[]).some((s) => s.includes("set_mode") || s.includes("promote"))).toBe(false);

    // Add single light write task in L1 -> dispatches immediately without brief/kickoff, shared-soft
    const addL1 = parseData(
      await rig.router.callCaptainTool(
        "orch_tasks",
        {
          action: "add",
          runId: l1RunId,
          tasks: [
            makeTaskInput({
              id: "l1-w1",
              grade: "light",
              kind: "implementation",
              title: "Single soft fix",
              role: "engineer-1",
              inScope: ["src/app.ts"],
              verifyCommands: ['node -e "process.exit(0)"'],
            }),
          ],
        },
        rig.captainRef,
      ),
    );
    expect(addL1.ok).toBe(true);
    const l1State = (await rig.engine.getRun(l1RunId))!;
    expect(l1State.tasks["l1-w1"]?.isolation).toBe("shared-soft");
    const l1MemberRef = l1State.members["engineer-1"]!.agentRef;

    const memNoteOk = parseData(
      await rig.router.callMemberTool(
        "member_note",
        { action: "list", runId: l1RunId },
        l1MemberRef,
      ),
    );
    expect(memNoteOk.ok).toBe(true);
    expect(memNoteOk.count).toBe(1);

    const l1BeforeRejectedMigration = (await rig.engine.getRun(l1RunId))!;

    // set_mode is no longer a supported captain action. Rejection happens without
    // leaking legacy migration blockers or changing any launch state.
    const blockedL3 = parseData(
      await rig.router.callCaptainTool(
        "orch_run",
        { action: "set_mode", runId: l1RunId, mode: "contract" },
        rig.captainRef,
      ),
    );
    expect(blockedL3.code).toBe("ERR_CONTRACT_VIOLATION");
    expect(blockedL3.details).toMatchObject({ action: "set_mode" });
    expect(blockedL3.details).not.toHaveProperty("blockers");
    const afterBlockedL3 = (await rig.engine.getRun(l1RunId))!;
    expect(afterBlockedL3.mode).toBe("delegation");
    expect(afterBlockedL3.enabledRoles).toEqual(l1BeforeRejectedMigration.enabledRoles);
    expect(afterBlockedL3.eventSeq).toBe(l1BeforeRejectedMigration.eventSeq);
    await expect(runGit(rig.repoRoot, ["show-ref", "--verify", "--quiet", `refs/heads/orch/${l1RunId}/main`])).rejects.toThrow();

    // Clearing blockers cannot enable an L1 -> L2 migration either.
    const toTeam = parseData(
      await rig.router.callCaptainTool(
        "orch_run",
        { action: "set_mode", runId: l1RunId, mode: "team" },
        rig.captainRef,
      ),
    );
    expect(toTeam.code).toBe("ERR_CONTRACT_VIOLATION");
    expect(toTeam.details).toMatchObject({ action: "set_mode" });
    expect((await rig.engine.getRun(l1RunId))!).toMatchObject({
      mode: "delegation",
      enabledRoles: l1BeforeRejectedMigration.enabledRoles,
      eventSeq: l1BeforeRejectedMigration.eventSeq,
    });

    // Exercise L2 in its own launch configuration instead of migrating the L1 Run.
    const l2Run = await createActiveRun(rig, "run-m1-l2-policy", { mode: "team" });
    const l2RunId = l2Run.runId;
    const l2Status = parseData(
      await rig.router.callCaptainTool("orch_status", { runId: l2RunId }, rig.captainRef),
    );
    expect(l2Status.tierPolicy).toMatchObject({
      tier: "L2",
      mode: "team",
      maxConcurrentWriters: 3,
      allowWorktree: false,
      allowMergeQueue: false,
    });

    // L2 clamps explicit worktree input to shared-soft and still rejects MergeQueue.
    const l2ExplicitWt = parseData(
      await rig.router.callCaptainTool(
        "orch_tasks",
        {
          action: "add",
          runId: l2RunId,
          tasks: [
            makeTaskInput({
              id: "l2-wt-clamped",
              grade: "contract",
              kind: "implementation",
              isolation: "worktree",
              title: "Explicit worktree clamped in L2",
              role: "engineer-2",
              inScope: ["src/wt.ts"],
              verifyCommands: ['node -e "process.exit(0)"'],
            }),
          ],
        },
        rig.captainRef,
      ),
    );
    expect(l2ExplicitWt.ok).toBe(true);
    expect((l2ExplicitWt.warnings as string[]).some((warning) => warning.includes('"worktree" to "shared-soft"'))).toBe(true);
    expect((await rig.engine.getRun(l2RunId))!.tasks["l2-wt-clamped"]?.isolation).toBe("shared-soft");

    const l2MergeDenied = parseData(
      await rig.router.callCaptainTool(
        "orch_merge",
        { action: "enqueue", runId: l2RunId, taskId: "l2-wt-clamped" },
        rig.captainRef,
      ),
    );
    expect(l2MergeDenied.code).toBe("ERR_TIER_LIMIT");
    expect(l2MergeDenied.details).not.toHaveProperty("recommendedMode");
    expect(l2MergeDenied.details).toMatchObject({ mode: "team", tier: "L2" });

    const addL2Second = parseData(
      await rig.router.callCaptainTool(
        "orch_tasks",
        {
          action: "add",
          runId: l2RunId,
          tasks: [
            makeTaskInput({
              id: "l2-w2",
              grade: "contract",
              kind: "implementation",
              title: "Second concurrent writer",
              role: "engineer-3",
              inScope: ["src/other.ts"],
              verifyCommands: ['node -e "process.exit(0)"'],
            }),
          ],
        },
        rig.captainRef,
      ),
    );
    expect(addL2Second.ok).toBe(true);
    const l2State = (await rig.engine.getRun(l2RunId))!;
    expect(l2State.tasks["l2-w2"]?.isolation).toBe("shared-soft");
    const l2Att = l2State.tasks["l2-w2"]!.activeAttemptId!;
    expect(l2State.leases[l2Att]?.branchName).toBeNull();

    // L2 must NOT create an integration branch ref in git
    const { execFileSync } = await import("node:child_process");
    expect(() =>
      execFileSync(
        "git",
        ["rev-parse", "--verify", `refs/heads/orch/${l2RunId}/main`],
        { cwd: l2State.repoRoot, encoding: "utf8", stdio: "pipe" },
      ),
    ).toThrow();

    // L2 -> L1 is likewise unsupported and cannot alter this Run's launch lock.
    const blockedDown = parseData(
      await rig.router.callCaptainTool(
        "orch_run",
        { action: "set_mode", runId: l2RunId, mode: "delegation" },
        rig.captainRef,
      ),
    );
    expect(blockedDown.code).toBe("ERR_CONTRACT_VIOLATION");
    expect(blockedDown.details).toMatchObject({ action: "set_mode" });
    expect((await rig.engine.getRun(l2RunId))!).toMatchObject({
      mode: "team",
      enabledRoles: l2State.enabledRoles,
      eventSeq: l2State.eventSeq,
    });

    // 2. L3 (contract): blocks MergeQueue enqueue until heterogeneous independent review(pass) exists
    const l3Run = await createActiveRun(rig, "run-m1-l3-merge-gate");
    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: l3Run.runId,
        tasks: [
          makeTaskInput({
            id: "l3-impl",
            title: "L3 impl",
            role: "engineer-1",
            reviewQuorum: 1,
            inScope: ["src/app.ts"],
            verifyCommands: ['node -e "process.exit(0)"'],
          }),
        ],
      },
      rig.captainRef,
    );
    const s1 = (await rig.engine.getRun(l3Run.runId))!;
    const implAtt = s1.tasks["l3-impl"]!.activeAttemptId!;
    const implWt = s1.leases[implAtt]!.worktreePath!;
    const implRef = s1.members["engineer-1"]!.agentRef;
    await fs.writeFile(path.join(implWt, "src", "app.ts"), "export const v = 42;\n", "utf8");

    const doneRes = parseData(
      await rig.router.callMemberTool(
        "member_task",
        { action: "done", runId: l3Run.runId, taskId: "l3-impl", attemptId: implAtt, summary: "ready" },
        implRef,
      ),
    );
    expect(doneRes.ok).toBe(true);
    expect(doneRes.enqueuedMerge).toBe(false);

    const earlyEnqueue = parseData(
      await rig.router.callCaptainTool(
        "orch_merge",
        { action: "enqueue", runId: l3Run.runId, taskId: "l3-impl" },
        rig.captainRef,
      ),
    );
    expect(earlyEnqueue.code).toBe("ERR_INVALID_STATE");
    expect((earlyEnqueue.details as { reason?: string }).reason).toBe("independent_review_required");

    // Add independent review and pass it -> MergeQueue enqueue now succeeds
    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: l3Run.runId,
        tasks: [
          makeTaskInput({
            id: "l3-rev",
            kind: "review",
            title: "Review l3-impl",
            role: "reviewer-1",
            reviewedTaskId: "l3-impl",
            isolation: "read-only",
            after: ["l3-impl"],
            inScope: [],
            verifyCommands: [],
          }),
        ],
      },
      rig.captainRef,
    );
    const s2 = (await rig.engine.getRun(l3Run.runId))!;
    const revAtt = s2.tasks["l3-rev"]!.activeAttemptId!;
    const revRef = s2.members["reviewer-1"]!.agentRef;
    const verdictRes = parseData(
      await rig.router.callMemberTool(
        "member_verdict",
        { runId: l3Run.runId, taskId: "l3-rev", attemptId: revAtt, verdict: "pass", summary: "verified" },
        revRef,
      ),
    );
    expect(verdictRes.ok).toBe(true);
    expect(verdictRes.mergeEnqueued).toBe(true);
  });

  it("F-03/F-05/F-08/F-09: enforces claim tier guards, note authz-first order, L3 skeleton gate, and set_mode branch side-effect prevention", async () => {
    const rig = await createRig();

    // --- F-05: unauthorized/retired callers on L1 member_note get ERR_PERMISSION_DENIED/ERR_LEASE_REVOKED, NOT ERR_TIER_LIMIT ---
    const l1Run = parseData(
      await rig.router.callCaptainTool(
        "orch_run",
        { action: "create", repoRoot: rig.repoRoot, teamName: "default-dev", mode: "delegation" },
        rig.captainRef,
      ),
    );
    expect(l1Run.ok).toBe(true);
    const l1NoteRunId = l1Run.runId as string;
    const outsiderRef: AgentRef = { hostId: "local", workspaceId: "ws-audit", agentId: "outsider-999" };
    const outsiderList = parseData(
      await rig.router.callMemberTool("member_note", { action: "list", runId: l1NoteRunId }, outsiderRef),
    );
    expect(outsiderList.code).toBe("ERR_PERMISSION_DENIED");
    const outsiderWrite = parseData(
      await rig.router.callMemberTool(
        "member_note",
        { action: "write", runId: l1NoteRunId, key: "k", title: "t", body: "b" },
        outsiderRef,
      ),
    );
    expect(outsiderWrite.code).toBe("ERR_PERMISSION_DENIED");

    // Seed retired member -> must get ERR_LEASE_REVOKED, not ERR_TIER_LIMIT
    const retiredRef: AgentRef = { hostId: "local", workspaceId: "ws-audit", agentId: "retired-1" };
    await rig.store.withRunLock(l1NoteRunId, async () => {
      const cur = (await rig.store.loadSnapshot(l1NoteRunId))!;
      await rig.engine.persistAndEmit(
        {
          ...cur,
          members: {
            ...cur.members,
            "engineer-1": {
              role: "engineer-1",
              tier: "dev",
              agentRef: retiredRef,
              transportMode: "direct-mcp",
              state: "retired",
              activeTaskId: null,
              activeAttemptId: null,
              degradedCapabilities: [],
              pendingDeliveries: [],
              spawnedAt: cur.createdAt,
              lastSeenAt: cur.createdAt,
            },
          },
        },
        [],
      );
    });
    const retiredRead = parseData(
      await rig.router.callMemberTool("member_note", { action: "list", runId: l1NoteRunId }, retiredRef),
    );
    expect(retiredRead.code).toBe("ERR_LEASE_REVOKED");
    const retiredWrite = parseData(
      await rig.router.callMemberTool(
        "member_note",
        { action: "write", runId: l1NoteRunId, key: "k", title: "t", body: "b" },
        retiredRef,
      ),
    );
    expect(retiredWrite.code).toBe("ERR_LEASE_REVOKED");

    // --- F-03: member_task(claim) stays within L1 after rejected set_mode ---
    const l1ClaimRun = parseData(
      await rig.router.callCaptainTool(
        "orch_run",
        { action: "create", repoRoot: rig.repoRoot, teamName: "default-dev", mode: "delegation" },
        rig.captainRef,
      ),
    );
    expect(l1ClaimRun.ok).toBe(true);
    const l1ClaimRunId = l1ClaimRun.runId as string;
    const eng1Ref: AgentRef = { hostId: "local", workspaceId: "ws-audit", agentId: "claim-e1" };
    const eng2Ref: AgentRef = { hostId: "local", workspaceId: "ws-audit", agentId: "claim-e2" };
    await rig.store.withRunLock(l1ClaimRunId, async () => {
      const cur = (await rig.store.loadSnapshot(l1ClaimRunId))!;
      await rig.engine.persistAndEmit(
        {
          ...cur,
          tasks: {
            w1: {
              id: "w1", grade: "light", kind: "implementation", title: "w1", objective: "w1",
              role: "engineer-1", after: [], inScope: ["src/a.ts"], outOfScope: [], acceptance: ["ok"],
              verifyCommands: [], isolation: "shared-soft", maxRepairRounds: 1, repairRound: 0,
              contractRevision: 1, status: "todo", planApprovalRequired: false, plan: null,
              activeAttemptId: null, leaseEpoch: 0, authorAgentRef: null, authorRole: null,
              evidence: null, verdict: null, summary: "", failureStreak: 0,
              createdAt: cur.createdAt, updatedAt: cur.createdAt,
            },
            w2: {
              id: "w2", grade: "light", kind: "implementation", title: "w2", objective: "w2",
              role: "engineer-2", after: [], inScope: ["src/b.ts"], outOfScope: [], acceptance: ["ok"],
              verifyCommands: [], isolation: "shared-soft", maxRepairRounds: 1, repairRound: 0,
              contractRevision: 1, status: "todo", planApprovalRequired: false, plan: null,
              activeAttemptId: null, leaseEpoch: 0, authorAgentRef: null, authorRole: null,
              evidence: null, verdict: null, summary: "", failureStreak: 0,
              createdAt: cur.createdAt, updatedAt: cur.createdAt,
            },
          },
          members: {
            "engineer-1": {
              role: "engineer-1", tier: "dev", agentRef: eng1Ref, transportMode: "direct-mcp",
              state: "idle", activeTaskId: null, activeAttemptId: null, degradedCapabilities: [],
              pendingDeliveries: [], spawnedAt: cur.createdAt, lastSeenAt: cur.createdAt,
            },
            "engineer-2": {
              role: "engineer-2", tier: "dev", agentRef: eng2Ref, transportMode: "direct-mcp",
              state: "idle", activeTaskId: null, activeAttemptId: null, degradedCapabilities: [],
              pendingDeliveries: [], spawnedAt: cur.createdAt, lastSeenAt: cur.createdAt,
            },
          },
        },
        [],
      );
    });
    const claim1 = parseData(
      await rig.router.callMemberTool("member_task", { action: "claim", runId: l1ClaimRunId, taskId: "w1" }, eng1Ref),
    );
    expect(claim1.ok).toBe(true);
    // Second concurrent writer claim in L1 must fail with ERR_TIER_LIMIT
    const claim2L1 = parseData(
      await rig.router.callMemberTool("member_task", { action: "claim", runId: l1ClaimRunId, taskId: "w2" }, eng2Ref),
    );
    expect(claim2L1.code).toBe("ERR_TIER_LIMIT");

    const l1ClaimBeforeSetMode = (await rig.engine.getRun(l1ClaimRunId))!;

    // set_mode cannot switch this snapshot to L2. The second disjoint claim still
    // obeys L1, remains shared-soft, and creates no branch or lease.
    const toL2 = parseData(
      await rig.router.callCaptainTool(
        "orch_run",
        { action: "set_mode", runId: l1ClaimRunId, mode: "team" },
        rig.captainRef,
      ),
    );
    expect(toL2.code).toBe("ERR_CONTRACT_VIOLATION");
    expect(toL2.details).toMatchObject({ action: "set_mode" });
    expect((await rig.engine.getRun(l1ClaimRunId))!).toMatchObject({
      mode: "delegation",
      enabledRoles: l1ClaimBeforeSetMode.enabledRoles,
      eventSeq: l1ClaimBeforeSetMode.eventSeq,
    });
    const claim2L2 = parseData(
      await rig.router.callMemberTool("member_task", { action: "claim", runId: l1ClaimRunId, taskId: "w2" }, eng2Ref),
    );
    expect(claim2L2.code).toBe("ERR_TIER_LIMIT");
    expect(claim2L2.details).toMatchObject({ mode: "delegation", tier: "L1" });
    const afterClaim2 = (await rig.engine.getRun(l1ClaimRunId))!;
    expect(afterClaim2.tasks["w2"]?.isolation).toBe("shared-soft");
    expect(afterClaim2.tasks["w2"]).toMatchObject({ status: "todo", activeAttemptId: null });
    expect(afterClaim2.leases).toEqual(l1ClaimBeforeSetMode.leases);
    await expect(runGit(rig.repoRoot, ["show-ref", "--verify", "--quiet", `refs/heads/orch/${l1ClaimRunId}/main`])).rejects.toThrow();

    // --- F-08: L3 manual orch_merge(enqueue) on an unreviewed skeleton branch is blocked ---
    const l3SkelRun = await createActiveRun(rig, "run-f08-l3-skel");
    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: l3SkelRun.runId,
        tasks: [
          makeTaskInput({
            id: "l3-skel",
            grade: "light",
            kind: "skeleton",
            isolation: "worktree",
            title: "L3 skeleton",
            role: "engineer-1",
            inScope: ["src/skel.ts"],
            verifyCommands: ['node -e "process.exit(0)"'],
          }),
        ],
      },
      rig.captainRef,
    );
    const skelState = (await rig.engine.getRun(l3SkelRun.runId))!;
    const skelAtt = skelState.tasks["l3-skel"]!.activeAttemptId!;
    const skelWt = skelState.leases[skelAtt]!.worktreePath!;
    await fs.writeFile(path.join(skelWt, "src", "skel.ts"), "export const s = 1;\n", "utf8");
    const skelDone = parseData(
      await rig.router.callMemberTool(
        "member_task",
        { action: "done", runId: l3SkelRun.runId, taskId: "l3-skel", attemptId: skelAtt, summary: "skel done" },
        skelState.members["engineer-1"]!.agentRef,
      ),
    );
    expect(skelDone.ok).toBe(true);
    const skelEnqueue = parseData(
      await rig.router.callCaptainTool(
        "orch_merge",
        { action: "enqueue", runId: l3SkelRun.runId, taskId: "l3-skel" },
        rig.captainRef,
      ),
    );
    expect(skelEnqueue.code, JSON.stringify(skelEnqueue)).toBe("ERR_INVALID_STATE");
    expect((skelEnqueue.details as { reason?: string }).reason).toBe("independent_review_required");

    // --- F-09: removed set_mode cannot reach ensureIntegrationBranch ---
    const wtMgr = rig.engine.worktreesFor(rig.repoRoot);
    const spy = vi.spyOn(wtMgr, "ensureIntegrationBranch").mockRejectedValueOnce(new Error("git init branch failed"));
    const failSetModeRun = parseData(
      await rig.router.callCaptainTool(
        "orch_run",
        { action: "create", repoRoot: rig.repoRoot, teamName: "default-dev", mode: "delegation" },
        rig.captainRef,
      ),
    );
    expect(failSetModeRun.ok).toBe(true);
    const failSetModeRunId = failSetModeRun.runId as string;
    const failLaunch = (await rig.engine.getRun(failSetModeRunId))!;
    const setModeFail = parseData(
      await rig.router.callCaptainTool(
        "orch_run",
        { action: "set_mode", runId: failSetModeRunId, mode: "contract" },
        rig.captainRef,
      ),
    );
    expect(setModeFail.ok).toBe(false);
    expect(setModeFail.code).toBe("ERR_CONTRACT_VIOLATION");
    expect(setModeFail.details).toMatchObject({ action: "set_mode" });
    expect((await rig.engine.getRun(failSetModeRunId))!).toMatchObject({
      mode: "delegation",
      enabledRoles: failLaunch.enabledRoles,
      eventSeq: failLaunch.eventSeq,
    });
    expect(spy).not.toHaveBeenCalled();
    await expect(runGit(rig.repoRoot, ["show-ref", "--verify", "--quiet", `refs/heads/orch/${failSetModeRunId}/main`])).rejects.toThrow();
    spy.mockRestore();
  });

  it("R2-01: removed set_mode plus unauthorized add/promote leak no blockers and create no integration branches", async () => {
    const rig = await createRig();
    const outsiderRef: AgentRef = { hostId: "local", workspaceId: "ws-audit", agentId: "outsider-r201" };

    const refExists = async (runId: string): Promise<boolean> => {
      try {
        await execFile("git", ["show-ref", "--verify", "--quiet", `refs/heads/orch/${runId}/main`], {
          cwd: rig.repoRoot,
        });
        return true;
      } catch {
        return false;
      }
    };

    // 1. Delegation run with a queued light/shared-soft phase-2 write task (L3 blocker) and no integration branch.
    const l1Run = parseData(
      await rig.router.callCaptainTool(
        "orch_run",
        { action: "create", repoRoot: rig.repoRoot, teamName: "default-dev", mode: "delegation" },
        rig.captainRef,
      ),
    );
    expect(l1Run.ok).toBe(true);
    const l1RunId = l1Run.runId as string;
    await rig.store.withRunLock(l1RunId, async () => {
      const cur = (await rig.store.loadSnapshot(l1RunId))!;
      const added = addTasksToRun(
        cur,
        [makeTaskInput({ id: "blk-w1", grade: "light", kind: "implementation", title: "Blocker", inScope: ["src/blk.ts"] })],
        cur.createdAt,
      );
      if (!added.ok) throw new Error(added.error.message);
      await rig.engine.persistAndEmit(added.value.state, added.value.events);
    });
    expect(await refExists(l1RunId)).toBe(false);

    const wtMgr = rig.engine.worktreesFor(rig.repoRoot);
    const branchSpy = vi.spyOn(wtMgr, "ensureIntegrationBranch");

    const unauthSetContract = parseData(
      await rig.router.callCaptainTool(
        "orch_run",
        { action: "set_mode", runId: l1RunId, mode: "contract" },
        outsiderRef,
      ),
    );
    expect(unauthSetContract.ok).toBe(false);
    // OrchRunInputSchema no longer admits set_mode, so the request is rejected
    // before reaching Captain-only state inspection.
    expect(unauthSetContract.code).toBe("ERR_CONTRACT_VIOLATION");
    expect(unauthSetContract.details).toMatchObject({ action: "set_mode" });
    expect((unauthSetContract.details as Record<string, unknown> | undefined)?.blockers).toBeUndefined();
    expect(branchSpy).not.toHaveBeenCalled();
    expect(await refExists(l1RunId)).toBe(false);
    expect((await rig.engine.getRun(l1RunId))!.mode).toBe("delegation");

    const unauthSetTeam = parseData(
      await rig.router.callCaptainTool(
        "orch_run",
        { action: "set_mode", runId: l1RunId, mode: "team" },
        outsiderRef,
      ),
    );
    expect(unauthSetTeam.ok).toBe(false);
    expect(unauthSetTeam.code).toBe("ERR_CONTRACT_VIOLATION");
    expect(unauthSetTeam.details).toMatchObject({ action: "set_mode" });
    expect((unauthSetTeam.details as Record<string, unknown> | undefined)?.blockers).toBeUndefined();
    expect(branchSpy).not.toHaveBeenCalled();
    expect(await refExists(l1RunId)).toBe(false);

    // 2. Team run with a light task and no integration branch: unauthorized add/promote must fail before ensureIntegrationBranch.
    const l2Run = parseData(
      await rig.router.callCaptainTool(
        "orch_run",
        { action: "create", repoRoot: rig.repoRoot, teamName: "default-dev", mode: "team" },
        rig.captainRef,
      ),
    );
    expect(l2Run.ok).toBe(true);
    const l2RunId = l2Run.runId as string;
    await rig.store.withRunLock(l2RunId, async () => {
      const cur = (await rig.store.loadSnapshot(l2RunId))!;
      const added = addTasksToRun(
        cur,
        [makeTaskInput({ id: "lt-1", grade: "light", kind: "implementation", title: "Light", inScope: ["src/lt.ts"] })],
        cur.createdAt,
      );
      if (!added.ok) throw new Error(added.error.message);
      await rig.engine.persistAndEmit(added.value.state, added.value.events);
    });
    expect(await refExists(l2RunId)).toBe(false);

    const unauthAdd = parseData(
      await rig.router.callCaptainTool(
        "orch_tasks",
        {
          action: "add",
          runId: l2RunId,
          tasks: [
            makeTaskInput({
              id: "wt-1",
              grade: "contract",
              kind: "implementation",
              isolation: "worktree",
              title: "Worktree task",
              inScope: ["src/wt.ts"],
              verifyCommands: ["pnpm test"],
              acceptance: ["ok"],
            }),
          ],
        },
        outsiderRef,
      ),
    );
    expect(unauthAdd.ok).toBe(false);
    expect(unauthAdd.code).toBe("ERR_PERMISSION_DENIED");
    expect((unauthAdd.details as Record<string, unknown> | undefined)?.integrationBranch).toBeUndefined();
    expect(branchSpy).not.toHaveBeenCalled();
    expect(await refExists(l2RunId)).toBe(false);

    const unauthPromote = parseData(
      await rig.router.callCaptainTool(
        "orch_tasks",
        {
          action: "promote",
          runId: l2RunId,
          taskId: "lt-1",
          inScope: ["src/lt.ts"],
          acceptance: ["ok"],
          verifyCommands: ["pnpm test"],
          isolation: "worktree",
        },
        outsiderRef,
      ),
    );
    expect(unauthPromote.ok).toBe(false);
    expect(unauthPromote.code).toBe("ERR_PERMISSION_DENIED");
    expect((unauthPromote.details as Record<string, unknown> | undefined)?.integrationBranch).toBeUndefined();
    expect(branchSpy).not.toHaveBeenCalled();
    expect(await refExists(l2RunId)).toBe(false);

    // Even the owning Captain cannot turn this light task into a contract task
    // dynamically: grade and the full task contract are fixed when adding it.
    const beforeCaptainPromote = (await rig.engine.getRun(l2RunId))!;
    const captainPromote = parseData(
      await rig.router.callCaptainTool(
        "orch_tasks",
        {
          action: "promote",
          runId: l2RunId,
          taskId: "lt-1",
          inScope: ["src/lt.ts"],
          acceptance: ["ok"],
          verifyCommands: ["pnpm test"],
          isolation: "worktree",
        },
        rig.captainRef,
      ),
    );
    expect(captainPromote.ok).toBe(false);
    expect(captainPromote.code).toBe("ERR_INVALID_STATE");
    expect(captainPromote.details).toMatchObject({ reason: "task_promotion_disabled", taskId: "lt-1" });
    expect(branchSpy).not.toHaveBeenCalled();
    const afterCaptainPromote = (await rig.engine.getRun(l2RunId))!;
    expect(afterCaptainPromote.mode).toBe("team");
    expect(afterCaptainPromote.enabledRoles).toEqual(beforeCaptainPromote.enabledRoles);
    expect(afterCaptainPromote.tasks["lt-1"]).toMatchObject({
      grade: "light",
      contractRevision: 1,
      isolation: "shared-soft",
    });
    expect(await refExists(l2RunId)).toBe(false);

    branchSpy.mockRestore();
  });

  it("M1-5b: orch_run(close) enforces confirmDisband guard after authorization and closed-state checks", async () => {
    const rig = await createRig();
    const run = await createActiveRun(rig, "run-close-guard");
    const outsiderRef: AgentRef = {
      hostId: rig.captainRef.hostId,
      workspaceId: rig.captainRef.workspaceId,
      agentId: "ag-outsider-close-guard",
    };

    // Spawn an active member to verify close guard does not retire members.
    const spawnRes = parseData(
      await rig.router.callCaptainTool(
        "orch_tasks",
        {
          action: "add",
          runId: run.runId,
          tasks: [
            makeTaskInput({
              id: "t-close-guard-active",
              kind: "research",
              title: "Active member for close guard",
              role: "engineer-1",
              isolation: "read-only",
              inScope: [],
              verifyCommands: [],
            }),
          ],
        },
        rig.captainRef,
      ),
    );
    expect(spawnRes.ok).toBe(true);

    // Non-captain caller must still receive ERR_PERMISSION_DENIED without leaking guard details.
    const unauthClose = parseData(
      await rig.router.callCaptainTool(
        "orch_run",
        { action: "close", runId: run.runId },
        outsiderRef,
      ),
    );
    expect(unauthClose.ok).toBe(false);
    expect(unauthClose.code).toBe("ERR_PERMISSION_DENIED");
    expect(
      (unauthClose.details as Record<string, unknown> | undefined)
        ?.requiresUserDisbandConfirmation,
    ).toBeUndefined();

    // Non-captain caller must still receive ERR_PERMISSION_DENIED even with confirmDisband: true.
    const unauthCloseWithConfirm = parseData(
      await rig.router.callCaptainTool(
        "orch_run",
        { action: "close", runId: run.runId, confirmDisband: true },
        outsiderRef,
      ),
    );
    expect(unauthCloseWithConfirm.ok).toBe(false);
    expect(unauthCloseWithConfirm.code).toBe("ERR_PERMISSION_DENIED");
    expect(
      (unauthCloseWithConfirm.details as Record<string, unknown> | undefined)
        ?.requiresUserDisbandConfirmation,
    ).toBeUndefined();

    // Captain calling close without confirmDisband (omitted) is rejected with ERR_RISK_GATE_REQUIRED.
    const deniedOmitted = parseData(
      await rig.router.callCaptainTool(
        "orch_run",
        { action: "close", runId: run.runId, reason: "milestone complete" },
        rig.captainRef,
      ),
    );
    expect(deniedOmitted.ok).toBe(false);
    expect(deniedOmitted.code).toBe("ERR_RISK_GATE_REQUIRED");
    expect(deniedOmitted.details).toMatchObject({
      action: "close",
      requiresUserDisbandConfirmation: true,
    });
    expect(String(deniedOmitted.hint ?? "")).toContain("confirmDisband");
    expect(Array.isArray(deniedOmitted.nextSteps)).toBe(true);
    expect((deniedOmitted.nextSteps as string[]).join(" ")).toMatch(/active|活跃/i);

    // Captain calling close with confirmDisband: false is also rejected.
    const deniedFalse = parseData(
      await rig.router.callCaptainTool(
        "orch_run",
        { action: "close", runId: run.runId, confirmDisband: false },
        rig.captainRef,
      ),
    );
    expect(deniedFalse.ok).toBe(false);
    expect(deniedFalse.code).toBe("ERR_RISK_GATE_REQUIRED");
    expect(deniedFalse.details).toMatchObject({
      action: "close",
      requiresUserDisbandConfirmation: true,
    });

    // Run remains active and member remains unretired.
    const stillActive = (await rig.engine.getRun(run.runId))!;
    expect(stillActive.status).toBe("active");
    expect(stillActive.members["engineer-1"]?.state).not.toBe("retired");

    // Captain calling close with confirmDisband: true closes run and retires members.
    const allowed = parseData(
      await rig.router.callCaptainTool(
        "orch_run",
        { action: "close", runId: run.runId, reason: "user requested disband", confirmDisband: true },
        rig.captainRef,
      ),
    );
    expect(allowed.ok).toBe(true);
    expect(allowed.status).toBe("closed");
    const closedState = (await rig.engine.getRun(run.runId))!;
    expect(closedState.status).toBe("closed");
    expect(closedState.members["engineer-1"]?.state).toBe("retired");

    // Already-closed run returns ERR_INVALID_STATE even without confirmDisband.
    const alreadyClosed = parseData(
      await rig.router.callCaptainTool(
        "orch_run",
        { action: "close", runId: run.runId },
        rig.captainRef,
      ),
    );
    expect(alreadyClosed.ok).toBe(false);
    expect(alreadyClosed.code).toBe("ERR_INVALID_STATE");

    // Non-captain calling close on an already-closed run still receives ERR_PERMISSION_DENIED.
    const unauthClosed = parseData(
      await rig.router.callCaptainTool(
        "orch_run",
        { action: "close", runId: run.runId, confirmDisband: true },
        outsiderRef,
      ),
    );
    expect(unauthClosed.ok).toBe(false);
    expect(unauthClosed.code).toBe("ERR_PERMISSION_DENIED");
    expect(
      (unauthClosed.details as Record<string, unknown> | undefined)
        ?.requiresUserDisbandConfirmation,
    ).toBeUndefined();
  });

  it("M1-5b: all_tasks_terminal notice avoids inducing close and promotes keeping team active", async () => {
    const rig = await createRig();
    const run = await createActiveRun(rig, "run-terminal-notice-guard");
    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({
            id: "t-term-only",
            title: "Terminal check",
            role: "engineer-1",
            kind: "research",
            isolation: "read-only",
            inScope: [],
            verifyCommands: [],
          }),
        ],
      },
      rig.captainRef,
    );
    await rig.engine.advanceRun(run.runId);
    const s1 = (await rig.engine.getRun(run.runId))!;
    const att = s1.tasks["t-term-only"]!.activeAttemptId!;
    const ref = s1.members["engineer-1"]!.agentRef;
    const doneRes = await rig.router.callMemberTool(
      "member_task",
      { action: "done", runId: run.runId, taskId: "t-term-only", attemptId: att, summary: "researched" },
      ref,
    );
    expect(doneRes.isError).toBe(false);
    await flushMicrotasks();

    const termMsg = captainMessages(rig.driver, rig.captainRef).find((m) =>
      m.includes("[all_tasks_terminal]"),
    );
    expect(termMsg).toBeDefined();
    expect(termMsg!).not.toMatch(/wrap-up/i);
    expect(termMsg!).toMatch(/keep the run active/i);
    expect(termMsg!).toMatch(/reuse/i);
    expect(termMsg!).toMatch(/do not call orch_run\(close\)/i);
  });

  it("M1-5b: member_verdict inlines bounded redacted review brief for needs_revision/reject and keeps pass concise", async () => {
    const rig = await createRig();
    const run = await createActiveRun(rig, "run-review-brief");
    await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({ id: "t-rb-impl-1", title: "Impl 1", role: "engineer-1", reviewQuorum: 1, inScope: ["src/app.ts"], verifyCommands: [] }),
          makeTaskInput({
            id: "t-rb-rev-1",
            title: "Rev 1",
            role: "reviewer-1",
            kind: "review",
            reviewedTaskId: "t-rb-impl-1",
            isolation: "read-only",
            after: ["t-rb-impl-1"],
            inScope: [],
            verifyCommands: [],
          }),
          makeTaskInput({ id: "t-rb-impl-2", title: "Impl 2", role: "engineer-1", reviewQuorum: 1, inScope: ["src/b.ts"], verifyCommands: [] }),
          makeTaskInput({
            id: "t-rb-rev-2",
            title: "Rev 2",
            role: "reviewer-1",
            kind: "review",
            reviewedTaskId: "t-rb-impl-2",
            isolation: "read-only",
            after: ["t-rb-impl-2"],
            inScope: [],
            verifyCommands: [],
          }),
          makeTaskInput({ id: "t-rb-impl-3", title: "Impl 3", role: "engineer-1", reviewQuorum: 1, inScope: ["src/c.ts"], verifyCommands: [] }),
          makeTaskInput({
            id: "t-rb-rev-3",
            title: "Rev 3",
            role: "reviewer-1",
            kind: "review",
            reviewedTaskId: "t-rb-impl-3",
            isolation: "read-only",
            after: ["t-rb-impl-3"],
            inScope: [],
            verifyCommands: [],
          }),
        ],
      },
      rig.captainRef,
    );

    const completeImpl = async (taskId: string, relFile: string, content: string) => {
      await rig.engine.advanceRun(run.runId);
      const s = (await rig.engine.getRun(run.runId))!;
      const att = s.tasks[taskId]!.activeAttemptId!;
      const wt = s.leases[att]!.worktreePath!;
      const ref = s.members["engineer-1"]!.agentRef;
      await fs.mkdir(path.dirname(path.join(wt, relFile)), { recursive: true });
      await fs.writeFile(path.join(wt, relFile), content, "utf8");
      const done = await rig.router.callMemberTool(
        "member_task",
        { action: "done", runId: run.runId, taskId, attemptId: att, summary: "done" },
        ref,
      );
      expect(done.isError).toBe(false);
    };

    await completeImpl("t-rb-impl-1", "src/app.ts", "export const v = 1;\n");
    await completeImpl("t-rb-impl-2", "src/b.ts", "export const b = 1;\n");
    await completeImpl("t-rb-impl-3", "src/c.ts", "export const c = 1;\n");

    await rig.engine.advanceRun(run.runId);
    const sRev = (await rig.engine.getRun(run.runId))!;
    const revRef = sRev.members["reviewer-1"]!.agentRef;

    // 1. needs_revision with secrets + many findings must inline bounded redacted brief and severity counts.
    const rev1Att = sRev.tasks["t-rb-rev-1"]!.activeAttemptId!;
    const secretSummary =
      `Found auth leak api_key=sk-1234567890abcdef123456 Bearer top-secret-token-xyz ${"long-detail ".repeat(40)}`;
    const manyFindings = [
      {
        id: "F-LOW",
        severity: "low" as const,
        file: "src/app.ts",
        line: 99,
        problem: "minor formatting issue",
        requiredFix: "format",
      },
      {
        id: "F-BLK",
        severity: "blocker" as const,
        file: "src/app.ts",
        line: 12,
        problem: `secret leaked token=super_secret_value_12345 ${"x".repeat(200)}`,
        requiredFix: "remove secret",
      },
      ...Array.from({ length: 8 }, (_, idx) => ({
        id: `F-HI-${idx + 1}`,
        severity: "high" as const,
        file: `src/file-${idx + 1}.ts`,
        line: idx + 1,
        problem: `issue ${idx + 1} ${"detail ".repeat(18)}`,
        requiredFix: "fix it",
      })),
    ];

    const rev1Res = parseData(
      await rig.router.callMemberTool(
        "member_verdict",
        {
          runId: run.runId,
          taskId: "t-rb-rev-1",
          attemptId: rev1Att,
          verdict: "needs_revision",
          summary: secretSummary,
          findings: manyFindings,
        },
        revRef,
      ),
    );
    expect(rev1Res.ok).toBe(true);
    await flushMicrotasks();

    const commAfter1 = await rig.store.readCommLog(run.runId);
    const rev1Entries = commAfter1.filter(
      (item) =>
        item.direction === "kernel_to_captain" &&
        item.taskId === "t-rb-impl-1" &&
        item.text.includes("[review_verdict]"),
    );
    expect(rev1Entries).toHaveLength(1);
    const rev1Text = rev1Entries[0]!.text;
    expect(rev1Text).toContain("[review_verdict]");
    expect(rev1Text).toContain("needs_revision");
    expect(rev1Text).toContain("blocker=1, high=8, medium=0, low=1");
    expect(rev1Text).toContain("[F-BLK][blocker] src/app.ts:12");
    expect(rev1Text).not.toContain("sk-1234567890abcdef123456");
    expect(rev1Text).not.toContain("top-secret-token-xyz");
    expect(rev1Text).not.toContain("super_secret_value_12345");
    expect(rev1Text).toContain("[REDACTED]");
    expect(rev1Text).toContain("more finding(s)");
    expect(Array.from(rev1Text).length).toBeLessThanOrEqual(1200);
    // Delivered message pushed to captain matches the enriched brief.
    const capMsgs1 = captainMessages(rig.driver, rig.captainRef).filter((m) =>
      m.includes('Review "t-rb-rev-1"'),
    );
    expect(capMsgs1).toHaveLength(1);
    expect(capMsgs1[0]!).toContain("blocker=1, high=8, medium=0, low=1");
    expect(capMsgs1[0]!).toContain("[F-BLK][blocker] src/app.ts:12");

    // 2. reject also inlines brief into captainOutbox/commLog & captain delivery.
    await rig.engine.advanceRun(run.runId);
    const sAfter1 = (await rig.engine.getRun(run.runId))!;
    const rev2Att = sAfter1.tasks["t-rb-rev-2"]!.activeAttemptId!;
    const rev2Ref = sAfter1.members["reviewer-1"]!.agentRef;
    const rev2Res = parseData(
      await rig.router.callMemberTool(
        "member_verdict",
        {
          runId: run.runId,
          taskId: "t-rb-rev-2",
          attemptId: rev2Att,
          verdict: "reject",
          summary: "fundamental design flaw",
          findings: [
            {
              id: "R1",
              severity: "blocker",
              file: "src/b.ts",
              line: 5,
              problem: "bypasses access control",
              requiredFix: "enforce auth check",
            },
          ],
        },
        rev2Ref,
      ),
    );
    expect(rev2Res.ok, JSON.stringify(rev2Res)).toBe(true);
    await flushMicrotasks();

    const commAfter2 = await rig.store.readCommLog(run.runId);
    const rev2Entries = commAfter2.filter(
      (item) =>
        item.direction === "kernel_to_captain" &&
        item.taskId === "t-rb-impl-2" &&
        item.text.includes("[review_verdict]"),
    );
    expect(rev2Entries).toHaveLength(1);
    const rev2Text = rev2Entries[0]!.text;
    expect(rev2Text).toContain("reject");
    expect(rev2Text).toContain("blocker=1, high=0, medium=0, low=0");
    expect(rev2Text).toContain("fundamental design flaw");
    expect(rev2Text).toContain("[R1][blocker] src/b.ts:5 bypasses access control");
    expect(Array.from(rev2Text).length).toBeLessThanOrEqual(1200);
    const capMsgs2 = captainMessages(rig.driver, rig.captainRef).filter((m) =>
      m.includes('Review "t-rb-rev-2"'),
    );
    expect(capMsgs2).toHaveLength(1);
    expect(capMsgs2[0]!).toContain("fundamental design flaw");

    // 3. pass stays concise without summary or findings inline.
    await rig.engine.advanceRun(run.runId);
    const sAfter2 = (await rig.engine.getRun(run.runId))!;
    const rev3Att = sAfter2.tasks["t-rb-rev-3"]!.activeAttemptId!;
    const rev3Ref = sAfter2.members["reviewer-1"]!.agentRef;
    const advSpy3 = vi.spyOn(rig.engine, "requestAdvance").mockImplementation(() => {});
    try {
      const rev3Res = parseData(
        await rig.router.callMemberTool(
          "member_verdict",
          {
            runId: run.runId,
            taskId: "t-rb-rev-3",
            attemptId: rev3Att,
            verdict: "pass",
            summary: "verbose pass note that should stay out of notice",
            findings: [
              {
                id: "N1",
                severity: "low",
                file: "src/c.ts",
                line: 1,
                problem: "tiny nit",
                requiredFix: "optional",
              },
            ],
          },
          rev3Ref,
        ),
      );
      expect(rev3Res.ok, JSON.stringify(rev3Res)).toBe(true);
      expect(rev3Res.mergeEnqueued).toBe(true);
      await flushMicrotasks();

      const commAfter3 = await rig.store.readCommLog(run.runId);
      const rev3Entries = commAfter3.filter(
        (item) =>
          item.direction === "kernel_to_captain" &&
          item.taskId === "t-rb-impl-3" &&
          item.text.includes("[review_verdict]"),
      );
      expect(rev3Entries).toHaveLength(1);
      const rev3Text = rev3Entries[0]!.text;
      expect(rev3Text).toContain('[review_verdict] Review "t-rb-rev-3" submitted verdict "pass" for task "t-rb-impl-3".');
      expect(rev3Text).not.toContain("verbose pass note that should stay out of notice");
      expect(rev3Text).not.toContain("[N1]");
      // Pass verdict with mergeEnqueued=true is buffered until merge processing.
      // Because repair task(s) from rev-1 are still active, merge_succeeded is also buffered (wakeRequired=false).
      expect(
        captainMessages(rig.driver, rig.captainRef).filter((m) =>
          m.includes('Review "t-rb-rev-3"'),
        ),
      ).toHaveLength(0);
    } finally {
      advSpy3.mockRestore();
    }
    await processMergeQueueForRun(rig.engine, run.runId);
    await flushMicrotasks();
    expect(
      captainMessages(rig.driver, rig.captainRef).filter((m) =>
        m.includes('Review "t-rb-rev-3"'),
      ),
    ).toHaveLength(0);
    expect(
      (await rig.engine.getRun(run.runId))!.captainOutbox.some(
        (i) => i.status === "pending" && i.kind === "merge_succeeded" && i.taskId === "t-rb-impl-3" && !i.wakeRequired,
      ),
    ).toBe(true);
    await rig.engine.captainOutbox.flushCaptainOutbox(run.runId, { forceDrainPiggyback: true });
    await flushMicrotasks();
    const capMsgs3 = captainMessages(rig.driver, rig.captainRef).filter((m) =>
      m.includes('Review "t-rb-rev-3"'),
    );
    expect(capMsgs3).toHaveLength(1);
    expect(capMsgs3[0]!).toContain("[merge_succeeded]");
    expect(capMsgs3[0]!).not.toContain("verbose pass note that should stay out of notice");
  });

  it("M1-5b repair: review brief preserves prose, sanitizes controls/secrets/files, bounds UTF-16 & escapes XML", async () => {
    const isWellFormedUtf16 = (value: string): boolean => {
      for (let i = 0; i < value.length; i++) {
        const code = value.charCodeAt(i);
        if (code >= 0xd800 && code <= 0xdbff) {
          const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
          if (next < 0xdc00 || next > 0xdfff) return false;
          i += 1;
        } else if (code >= 0xdc00 && code <= 0xdfff) {
          return false;
        }
      }
      return true;
    };

    const rig = await createRig();
    const run = await createActiveRun(rig, "run-review-brief-boundaries");

    // 1. Direct formatter coverage: control chars in task IDs, "At "/"Stack:" prose,
    // whitespace/missing file, quoted & multi-format secrets, and empty findings.
    const emptyBrief = formatReviewVerdictNotice(
      "rev\n\x00\x1f-id",
      "impl\r\n\x07-id",
      {
        verdict: "needs_revision",
        verdictStartTreeHash: null,
        reviewerRef: rig.captainRef,
        reviewerRole: "reviewer-1",
        summary: "At least 2 critical auth bugs found in close handler.",
        findings: [],
        submittedAt: 1,
      },
    );
    const headerLine = emptyBrief.split("\n")[0] ?? "";
    expect(headerLine).toBe('[review_verdict] Review "rev -id" submitted verdict "needs_revision" for task "impl -id".');
    expect(headerLine).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    expect(emptyBrief).toContain("findings: 0 (blocker=0, high=0, medium=0, low=0)");
    expect(emptyBrief).toContain("Summary: At least 2 critical auth bugs found in close handler.");
    expect(emptyBrief).not.toContain("Findings:");

    const proseAndSecretsBrief = formatReviewVerdictNotice("rev-1", "impl-1", {
      verdict: "reject",
      verdictStartTreeHash: null,
      reviewerRef: rig.captainRef,
      reviewerRole: "reviewer-1",
      summary:
        'Stack: TypeError at src/auth.ts:42:10 api_key="my secret with spaces" ghp_1234567890abcdef1234 Basic dXNlcjpwYXNz',
      findings: [
        {
          id: "F1",
          severity: "blocker",
          file: "src/auth.ts",
          line: 42,
          problem: "At line 42 the guard runs before authorization check.",
          requiredFix: "reorder",
        },
        {
          id: "F2",
          severity: "high",
          file: "   \t  ",
          line: 10,
          problem: "Whitespace file must not render colon-line.",
          requiredFix: "fix",
        },
        {
          id: "F3",
          severity: "medium",
          problem: "No file provided with xoxb-1234567890-secretval and eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijkl",
          requiredFix: "redact",
        },
      ],
      submittedAt: 2,
    });
    expect(proseAndSecretsBrief).toContain("Stack: TypeError at src/auth.ts:42:10");
    expect(proseAndSecretsBrief).not.toContain("my secret with spaces");
    expect(proseAndSecretsBrief).not.toContain("ghp_1234567890abcdef1234");
    expect(proseAndSecretsBrief).not.toContain("dXNlcjpwYXNz");
    expect(proseAndSecretsBrief).not.toContain("xoxb-1234567890-secretval");
    expect(proseAndSecretsBrief).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(proseAndSecretsBrief).toContain("[F1][blocker] src/auth.ts:42 At line 42 the guard runs before authorization check.");
    expect(proseAndSecretsBrief).toContain("- [F2][high] Whitespace file must not render colon-line.");
    expect(proseAndSecretsBrief).not.toContain(" :10 ");
    expect(proseAndSecretsBrief).toContain("[F3][medium] No file provided with [REDACTED] and [REDACTED]");

    // 2. Emoji/surrogate-pair UTF-16 budget: enqueueCaptainOutbox must NOT re-truncate or split surrogates.
    const emojiFindings = Array.from({ length: 8 }, (_, idx) => ({
      id: `E${idx + 1}`,
      severity: "high" as const,
      file: `src/emoji-${idx + 1}.ts`,
      line: idx + 1,
      problem: `🚨🔥 ${"🚨🔥".repeat(80)}`,
      requiredFix: "fix",
    }));
    const emojiBrief = formatReviewVerdictNotice("rev-emoji", "impl-emoji", {
      verdict: "needs_revision",
      verdictStartTreeHash: null,
      reviewerRef: rig.captainRef,
      reviewerRole: "reviewer-1",
      summary: `🚨🔥 ${"🔥".repeat(140)}`,
      findings: emojiFindings,
      submittedAt: 3,
    });
    expect(emojiBrief.length).toBeLessThanOrEqual(CAPTAIN_OUTBOX_MAX_TEXT_CHARS);
    expect(isWellFormedUtf16(emojiBrief)).toBe(true);
    expect(emojiBrief).toContain("more finding(s)");

    const loaded = (await rig.engine.getRun(run.runId))!;
    const enq = enqueueCaptainOutbox(
      loaded,
      {
        source: "kernel_event",
        kind: "review_verdict",
        fromRole: "reviewer-1",
        taskId: "impl-emoji",
        text: emojiBrief,
        wakeRequired: true,
      },
      10,
    );
    expect(enq.enqueued).toBe(true);
    if (enq.enqueued) {
      expect(enq.item.text).toBe(emojiBrief);
      expect(enq.item.text.length).toBeLessThanOrEqual(CAPTAIN_OUTBOX_MAX_TEXT_CHARS);
      expect(isWellFormedUtf16(enq.item.text)).toBe(true);
    }

    // 3. End-to-end XML escaping + omitted findings + emoji delivery through <orchestrator_inbox>.
    const addRes = parseData(await rig.router.callCaptainTool(
      "orch_tasks",
      {
        action: "add",
        runId: run.runId,
        tasks: [
          makeTaskInput({ id: "t-xml-impl", title: "XML impl", role: "engineer-1", reviewQuorum: 1, inScope: ["src/app.ts"], verifyCommands: [] }),
          makeTaskInput({
            id: "t-xml-rev",
            title: "XML rev",
            role: "reviewer-1",
            kind: "review",
            reviewedTaskId: "t-xml-impl",
            isolation: "read-only",
            after: ["t-xml-impl"],
            inScope: [],
            verifyCommands: [],
          }),
          makeTaskInput({ id: "t-empty-impl", title: "Empty findings impl", role: "engineer-1", reviewQuorum: 1, inScope: ["src/other.ts"], verifyCommands: [] }),
          makeTaskInput({
            id: "t-empty-rev",
            title: "Empty findings rev",
            role: "reviewer-1",
            kind: "review",
            reviewedTaskId: "t-empty-impl",
            isolation: "read-only",
            after: ["t-empty-impl"],
            inScope: [],
            verifyCommands: [],
          }),
        ],
      },
      rig.captainRef,
    ));
    expect(addRes.ok, JSON.stringify(addRes)).toBe(true);

    const complete = async (taskId: string, relFile: string, content: string) => {
      await rig.engine.advanceRun(run.runId);
      const s = (await rig.engine.getRun(run.runId))!;
      const task = s.tasks[taskId]!;
      expect(task.activeAttemptId, `task=${taskId} status=${task.status}`).toBeTruthy();
      const att = task.activeAttemptId!;
      const wt = s.leases[att]!.worktreePath!;
      const ref = s.members["engineer-1"]!.agentRef;
      await fs.writeFile(path.join(wt, relFile), content, "utf8");
      const done = await rig.router.callMemberTool(
        "member_task",
        { action: "done", runId: run.runId, taskId, attemptId: att, summary: "done" },
        ref,
      );
      expect(done.isError).toBe(false);
    };

    await complete("t-empty-impl", "src/other.ts", "export const o = 2;\n");
    await complete("t-xml-impl", "src/app.ts", "export const v = 2;\n");
    await rig.engine.advanceRun(run.runId);

    // Submit needs_revision with omitted findings field (t-empty-rev dispatches first alphabetically).
    const sEmpty = (await rig.engine.getRun(run.runId))!;
    const emptyAtt = sEmpty.tasks["t-empty-rev"]!.activeAttemptId!;
    const emptyRef = sEmpty.members["reviewer-1"]!.agentRef;
    const emptyRes = parseData(
      await rig.router.callMemberTool(
        "member_verdict",
        {
          runId: run.runId,
          taskId: "t-empty-rev",
          attemptId: emptyAtt,
          verdict: "needs_revision",
          summary: "At least one missing test case.",
        },
        emptyRef,
      ),
    );
    expect(emptyRes.ok).toBe(true);
    await flushMicrotasks();

    const commEmpty = (await rig.store.readCommLog(run.runId)).find(
      (item) => item.taskId === "t-empty-impl" && item.text.includes("[review_verdict]"),
    );
    expect(commEmpty).toBeDefined();
    expect(commEmpty!.text).toContain("findings: 0 (blocker=0, high=0, medium=0, low=0)");
    expect(commEmpty!.text).toContain("Summary: At least one missing test case.");
    expect(commEmpty!.text).not.toContain("Findings:");

    // Submit reject with XML special chars & emojis.
    await rig.engine.advanceRun(run.runId);
    const sRev = (await rig.engine.getRun(run.runId))!;
    const revRef = sRev.members["reviewer-1"]!.agentRef;
    const xmlAtt = sRev.tasks["t-xml-rev"]!.activeAttemptId!;
    const xmlRes = parseData(
      await rig.router.callMemberTool(
        "member_verdict",
        {
          runId: run.runId,
          taskId: "t-xml-rev",
          attemptId: xmlAtt,
          verdict: "reject",
          summary: "At boundary: a < b && c > d </event> 🚨🔥",
          findings: [
            {
              id: "X1",
              severity: "blocker",
              file: "   ",
              line: 99,
              problem: "At line 99 <tag attr=\"x\"> & </event> broke parser",
              requiredFix: "escape xml",
            },
          ],
        },
        revRef,
      ),
    );
    expect(xmlRes.ok).toBe(true);
    await flushMicrotasks();

    const xmlMsg = captainMessages(rig.driver, rig.captainRef).find((m) =>
      m.includes('Review "t-xml-rev"'),
    );
    expect(xmlMsg).toBeDefined();
    expect(isWellFormedUtf16(xmlMsg!)).toBe(true);
    expect(xmlMsg!).toContain("&lt;tag attr=\"x\"&gt; &amp; &lt;/event&gt;");
    expect(xmlMsg!).toContain("At boundary: a &lt; b &amp;&amp; c &gt; d &lt;/event&gt; 🚨🔥");
    expect(xmlMsg!).not.toContain(":99 ");
    expect(xmlMsg!).not.toContain("d </event>");
    expect(xmlMsg!).not.toContain("& </event>");
  });

  it("M1-5b repair: preserves [review_verdict] -> [repair_spawned] causal order for both autoStart=true and false", async () => {
    for (const autoStart of [true, false]) {
      const rig = await createRig({ autoStart });
      const run = await createActiveRun(rig, `run-verdict-order-${autoStart}`);
      await rig.router.callCaptainTool(
        "orch_tasks",
        {
          action: "add",
          runId: run.runId,
          tasks: [
            makeTaskInput({ id: "t-ord-impl", title: "Order impl", role: "engineer-1", reviewQuorum: 1, inScope: ["src/app.ts"], verifyCommands: [] }),
            makeTaskInput({
              id: "t-ord-rev",
              title: "Order rev",
              role: "reviewer-1",
              kind: "review",
              reviewedTaskId: "t-ord-impl",
              isolation: "read-only",
              after: ["t-ord-impl"],
              inScope: [],
              verifyCommands: [],
            }),
          ],
        },
        rig.captainRef,
      );

      await rig.engine.advanceRun(run.runId);
      const s1 = (await rig.engine.getRun(run.runId))!;
      const implAtt = s1.tasks["t-ord-impl"]!.activeAttemptId!;
      const wt = s1.leases[implAtt]!.worktreePath!;
      const engRef = s1.members["engineer-1"]!.agentRef;
      await fs.writeFile(path.join(wt, "src/app.ts"), "export const v = 42;\n", "utf8");
      const done = await rig.router.callMemberTool(
        "member_task",
        { action: "done", runId: run.runId, taskId: "t-ord-impl", attemptId: implAtt, summary: "done" },
        engRef,
      );
      expect(done.isError).toBe(false);

      await rig.engine.advanceRun(run.runId);
      const s2 = (await rig.engine.getRun(run.runId))!;
      const revAtt = s2.tasks["t-ord-rev"]!.activeAttemptId!;
      const revRef = s2.members["reviewer-1"]!.agentRef;
      const revRes = parseData(
        await rig.router.callMemberTool(
          "member_verdict",
          {
            runId: run.runId,
            taskId: "t-ord-rev",
            attemptId: revAtt,
            verdict: "needs_revision",
            summary: "Needs repair ordering check.",
            findings: [
              {
                id: "O1",
                severity: "high",
                file: "src/app.ts",
                line: 1,
                problem: "ordering regression check",
                requiredFix: "fix order",
              },
            ],
          },
          revRef,
        ),
      );
      expect(revRes.ok).toBe(true);
      await flushMicrotasks();

      const comm = await rig.store.readCommLog(run.runId);
      const tags = comm
        .filter((item) => item.direction === "kernel_to_captain" && item.taskId === "t-ord-impl")
        .map((item) => item.kind === "kernel_notice" ? (item.text.includes("[review_verdict]") ? "review.verdict" : item.text.includes("[repair_spawned]") ? "repair.spawned" : item.kind) : item.kind)
        .filter((tag) => tag === "review.verdict" || tag === "repair.spawned");
      expect(tags).toEqual(["review.verdict", "repair.spawned"]);

      if (autoStart) {
        const delivered = captainMessages(rig.driver, rig.captainRef).join("\n");
        const verdictIdx = delivered.indexOf("[review_verdict]");
        const spawnedIdx = delivered.indexOf("[repair_spawned]");
        expect(verdictIdx).toBeGreaterThanOrEqual(0);
        expect(spawnedIdx).toBeGreaterThan(verdictIdx);
      }
    }
  });
});
