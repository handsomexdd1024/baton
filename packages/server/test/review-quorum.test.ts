import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  FsStore,
  REVIEW_QUORUM_TRAILING_WINDOW_MS,
  completeLease,
  issueLease,
} from "@baton/core";
import {
  GitExec,
  KernelVerifier,
  MergeQueue,
  WorktreeManager,
} from "@baton/isolation";
import type { AgentRef, VerificationEvidence } from "@baton/protocol";
import {
  MockHostDriver,
  OrchestratorEngine,
  routeCaptainTool,
  routeMemberTool,
} from "@baton/server";
import {
  dispatchReadyTasks,
  verifyAndCompleteTask,
} from "../src/engine-dispatch.js";
import { formatReviewVerdictNotice } from "../src/tool-router-member.js";
import {
  makeMember,
  makeTeamRole,
  makeTopology,
} from "../../core/test/fixtures.js";

const execFile = promisify(execFileCb);

const CAPTAIN_REF: AgentRef = {
  hostId: "local",
  workspaceId: "ws-quorum",
  agentId: "captain-q",
};

const ENG_REF: AgentRef = {
  hostId: "local",
  workspaceId: "ws-quorum",
  agentId: "eng-q-1",
};

const REV1_REF: AgentRef = {
  hostId: "local",
  workspaceId: "ws-quorum",
  agentId: "rev-q-1",
};

const REV2_REF: AgentRef = {
  hostId: "local",
  workspaceId: "ws-quorum",
  agentId: "rev-q-2",
};

async function createTempRepo(): Promise<{ repoRoot: string; commit: string; treeHash: string }> {
  const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "orch-quorum-"));
  const runGit = async (args: string[]) => {
    const res = await execFile("git", args, {
      cwd: repoRoot,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
    });
    return res.stdout.trim();
  };
  await runGit(["init", "-b", "main"]);
  await runGit(["config", "user.name", "Test"]);
  await runGit(["config", "user.email", "test@orchestrator.local"]);
  await runGit(["config", "commit.gpgsign", "false"]);
  await fs.writeFile(path.join(repoRoot, "README.md"), "# quorum test\n", "utf8");
  await runGit(["add", "-A"]);
  await runGit(["commit", "-m", "init"]);
  const commit = await runGit(["rev-parse", "HEAD"]);
  const treeHash = await runGit(["rev-parse", "HEAD^{tree}"]);
  return { repoRoot, commit, treeHash };
}

function makeGitDiffEvidence(attemptId: string, baseCommit: string, treeHash: string, now: number): VerificationEvidence {
  return {
    kind: "git-diff",
    attemptId,
    baseCommit,
    resultTreeHash: treeHash,
    actualChangedPaths: ["src/core.ts"],
    outOfScopeViolations: [],
    commandsRun: [
      {
        command: "pnpm test",
        exitCode: 0,
        passed: true,
        durationMs: 10,
        stdoutTail: "ok",
        stderrTail: "",
      },
    ],
    allPassed: true,
    verifiedAt: now,
  };
}

describe("server reviewQuorum dual-review join barrier", () => {
  const tempDirs: string[] = [];
  const engines: OrchestratorEngine[] = [];

  afterEach(async () => {
    while (engines.length > 0) {
      const eng = engines.pop()!;
      await eng.stop().catch(() => undefined);
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  async function setup(mode: "contract" | "team" = "contract") {
    const { repoRoot, commit, treeHash } = await createTempRepo();
    tempDirs.push(repoRoot);
    let clock = 1_735_400_000_000;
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
      now: () => clock,
      loadTeams: async () => ({
        "default-dev": makeTopology({
          roles: [
            ...makeTopology().roles,
            ...(["reviewer-1", "reviewer-2"] as const).map((id) =>
              makeTeamRole({
                id,
                permissions: "read-only",
                allowBash: false,
                maxConcurrency: 1,
                enabledInModes: ["delegation", "team", "contract"],
                provider: "google",
                model: "gemini-helium",
                thinking: "high",
                whenToUse: "Independent review",
              }),
            ),
          ],
        }),
      }),
    });
    engines.push(engine);

    const created = await engine.createRun({
      repoRoot,
      baseBranch: "main",
      teamName: "default-dev",
      mode,
      gate: "brief-confirm",
      language: "en",
      captainRef: CAPTAIN_REF,
      testAuthorExempt: true,
    });

    await store.withRunLock(created.runId, async () => {
      const snap = (await store.loadSnapshot(created.runId))!;
      await engine.persistAndEmit(
        {
          ...snap,
          members: {
            "engineer-1": makeMember("engineer-1", ENG_REF),
            "reviewer-1": makeMember("reviewer-1", REV1_REF),
            "reviewer-2": makeMember("reviewer-2", REV2_REF),
          },
        },
        [],
      );
    });

    const createTaskBranch = async (branchName: string) => {
      await execFile("git", ["branch", branchName, commit], {
        cwd: repoRoot,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
      });
    };

    const seedDualReviewedTask = async (opts?: {
      reviewQuorum?: 1 | 2;
      rootTaskId?: string;
      difficulty?: "S" | "M" | "L" | "X";
      maxRepairRounds?: number;
    }) => {
      const addRes = await routeCaptainTool(
        engine,
        "orch_tasks",
        {
          action: "add",
          runId: created.runId,
          tasks: [
            {
              id: "T1",
              grade: "contract",
              kind: "implementation",
              title: "Core slice",
              objective: "Implement quorum slice",
              role: "engineer-1",
              difficulty: opts?.difficulty ?? "M",
              ...(opts?.difficulty === "X"
                ? { whyNotSplittable: "Atomic quorum barrier" }
                : {}),
              ...(opts?.reviewQuorum !== undefined
                ? { reviewQuorum: opts.reviewQuorum }
                : {}),
              ...(opts?.rootTaskId !== undefined
                ? { rootTaskId: opts.rootTaskId }
                : {}),
              inScope: ["src/core.ts"],
              acceptance: ["passes tests"],
              verifyCommands: ["pnpm test"],
              isolation: "worktree",
              maxRepairRounds: opts?.maxRepairRounds ?? 2,
            },
            {
              id: "R1",
              grade: "contract",
              kind: "review",
              title: "Review seat 1",
              objective: "Check architecture",
              role: "reviewer-1",
              after: ["T1"],
              reviewedTaskId: "T1",
              isolation: "read-only",
            },
            {
              id: "R2",
              grade: "contract",
              kind: "review",
              title: "Review seat 2",
              objective: "Check security",
              role: "reviewer-2",
              after: ["T1"],
              reviewedTaskId: "T1",
              isolation: "read-only",
            },
            {
              id: "D1",
              grade: "contract",
              kind: "implementation",
              title: "Downstream slice",
              objective: "Depends on dual review",
              role: "engineer-1",
              after: ["R1", "R2"],
              reviewQuorum: 1,
              inScope: ["src/down.ts"],
              acceptance: ["passes tests"],
              verifyCommands: ["pnpm test"],
              isolation: "worktree",
            },
          ],
        },
        CAPTAIN_REF,
      );
      expect(addRes.isError).toBeFalsy();

      const branchName = `orch/${created.runId}/T1`;
      await createTaskBranch(branchName);

      let attR1 = "";
      let attR2 = "";
      await store.withRunLock(created.runId, async () => {
        let snap = {
          ...(await store.loadSnapshot(created.runId))!,
          status: "active" as const,
        };
        const lT1 = issueLease(
          snap,
          {
            taskId: "T1",
            role: "engineer-1",
            agentRef: ENG_REF,
            baseCommit: commit,
            worktreePath: null,
            branchName,
          },
          clock,
        );
        if (!lT1.ok) throw new Error(lT1.error.message);
        const cT1 = completeLease(
          lT1.value.state,
          "T1",
          lT1.value.lease.attemptId,
          makeGitDiffEvidence(lT1.value.lease.attemptId, commit, treeHash, clock),
          "T1 implemented",
          clock + 1,
        );
        if (!cT1.ok) throw new Error(cT1.error.message);
        const lR1 = issueLease(
          cT1.value.state,
          {
            taskId: "R1",
            role: "reviewer-1",
            agentRef: REV1_REF,
            baseCommit: commit,
            worktreePath: null,
            branchName: null,
          },
          clock + 2,
        );
        if (!lR1.ok) throw new Error(lR1.error.message);
        attR1 = lR1.value.lease.attemptId;
        const lR2 = issueLease(
          lR1.value.state,
          {
            taskId: "R2",
            role: "reviewer-2",
            agentRef: REV2_REF,
            baseCommit: commit,
            worktreePath: null,
            branchName: null,
          },
          clock + 3,
        );
        if (!lR2.ok) throw new Error(lR2.error.message);
        attR2 = lR2.value.lease.attemptId;
        snap = lR2.value.state;
        await engine.persistAndEmit(snap, []);
      });
      clock += 10;
      return { attR1, attR2 };
    };

    return {
      engine,
      store,
      driver,
      worktrees,
      repoRoot,
      commit,
      treeHash,
      runId: created.runId,
      getClock: () => clock,
      advanceClock: (ms: number) => {
        clock += ms;
      },
      seedDualReviewedTask,
    };
  }

  it("passes through reviewQuorum & rootTaskId in orch_tasks(add) and blocks 1/2 pass from MergeQueue until 2/2 pass", async () => {
    const rig = await setup("contract");
    const { attR1, attR2 } = await rig.seedDualReviewedTask({
      reviewQuorum: 2,
      rootTaskId: "family-root-1",
    });

    const detail = await routeCaptainTool(
      rig.engine,
      "orch_tasks",
      { action: "detail", runId: rig.runId, taskId: "T1" },
      CAPTAIN_REF,
    );
    expect(detail.isError).toBeFalsy();
    const task = (detail.data as { task: { reviewQuorum?: number; rootTaskId?: string } }).task;
    expect(task.reviewQuorum).toBe(2);
    expect(task.rootTaskId).toBe("family-root-1");

    // 1/2 pass: buffered wake, NOT enqueued into MergeQueue, downstream stays pending
    const r1Res = await routeMemberTool(
      rig.engine,
      "member_verdict",
      {
        runId: rig.runId,
        taskId: "R1",
        attemptId: attR1,
        verdict: "pass",
        summary: "seat 1 lgtm",
      },
      REV1_REF,
    );
    expect(r1Res.isError).toBeFalsy();
    expect(r1Res.data).toMatchObject({
      quorumStatus: "pending",
      effectiveQuorum: 2,
      mergeEnqueued: false,
    });

    // Manual orch_merge(enqueue) must reject 1/2 pass
    const manualEnqueue = await routeCaptainTool(
      rig.engine,
      "orch_merge",
      { action: "enqueue", runId: rig.runId, taskId: "T1" },
      CAPTAIN_REF,
    );
    expect(manualEnqueue.isError).toBe(true);
    expect((manualEnqueue.data as { code: string }).code).toBe("ERR_INVALID_STATE");
    expect(manualEnqueue.text).toContain("requires 2 independent review(pass) verdicts");

    const afterR1 = (await rig.store.loadSnapshot(rig.runId))!;
    expect(afterR1.mergeQueue).toHaveLength(0);
    expect(afterR1.tasks["D1"]?.status).toBe("pending");
    const r1Outbox = afterR1.captainOutbox.find((i) => i.kind === "review_verdict");
    expect(r1Outbox?.wakeRequired).toBe(false);

    // 2/2 pass: enqueues into MergeQueue and unlocks downstream D1
    const r2Res = await routeMemberTool(
      rig.engine,
      "member_verdict",
      {
        runId: rig.runId,
        taskId: "R2",
        attemptId: attR2,
        verdict: "pass",
        summary: "seat 2 lgtm",
      },
      REV2_REF,
    );
    expect(r2Res.isError).toBeFalsy();
    expect(r2Res.data).toMatchObject({
      quorumStatus: "passed",
      effectiveQuorum: 2,
      mergeEnqueued: true,
    });

    const afterR2 = (await rig.store.loadSnapshot(rig.runId))!;
    expect(afterR2.mergeQueue).toHaveLength(1);
    expect(afterR2.mergeQueue[0]?.taskId).toBe("T1");
    expect(afterR2.tasks["D1"]?.status).toBe("todo");
  });

  it("handles pass + needs_revision (both orders) by merging findings into a single repair with rootTaskId", async () => {
    const rig = await setup("contract");
    const { attR1, attR2 } = await rig.seedDualReviewedTask({
      reviewQuorum: 2,
      rootTaskId: "root-T1",
    });

    // R1 needs_revision first -> awaits R2, buffers wake, does NOT spawn repair yet
    const r1Res = await routeMemberTool(
      rig.engine,
      "member_verdict",
      {
        runId: rig.runId,
        taskId: "R1",
        attemptId: attR1,
        verdict: "needs_revision",
        summary: "missing validation",
        findings: [
          {
            id: "F1",
            severity: "high",
            file: "src/core.ts",
            line: 12,
            problem: "Unchecked empty input",
            requiredFix: "Return error on empty input",
          },
        ],
      },
      REV1_REF,
    );
    expect(r1Res.isError).toBeFalsy();
    expect(r1Res.data).toMatchObject({
      quorumStatus: "awaiting_sibling",
      effectiveQuorum: 2,
      mergeEnqueued: false,
    });

    const mid = (await rig.store.loadSnapshot(rig.runId))!;
    expect(mid.tasks["R2"]?.status).toBe("doing");
    expect(mid.tasks["T1"]?.repairRound).toBe(0);
    expect(mid.tasks["T1-repair-r1"]).toBeUndefined();
    const midOutbox = mid.captainOutbox.find((i) => i.kind === "review_verdict");
    expect(midOutbox?.wakeRequired).toBe(false);

    // R2 finishes with pass -> quorum finalizes as needs_revision, spawns 1 repair + 2 rereviews
    const r2Res = await routeMemberTool(
      rig.engine,
      "member_verdict",
      {
        runId: rig.runId,
        taskId: "R2",
        attemptId: attR2,
        verdict: "pass",
        summary: "no security issues",
      },
      REV2_REF,
    );
    expect(r2Res.isError).toBeFalsy();
    expect(r2Res.data).toMatchObject({
      quorumStatus: "needs_revision",
      effectiveQuorum: 2,
      mergeEnqueued: false,
      spawnedRepairId: "T1-repair-r1",
      spawnedRereviewIds: ["T1-rereview-r1-1", "T1-rereview-r1-2"],
    });

    const after = (await rig.store.loadSnapshot(rig.runId))!;
    expect(after.mergeQueue).toHaveLength(0);
    expect(after.tasks["T1"]?.repairRound).toBe(1);
    expect(after.tasks["T1-repair-r1"]?.rootTaskId).toBe("root-T1");
    expect(after.tasks["T1-repair-r1"]?.after).toEqual(["R1", "R2"]);
    expect(after.tasks["D1"]?.after).toEqual(["T1-rereview-r1-1", "T1-rereview-r1-2"]);

    const noticeKinds = after.captainOutbox
      .filter((i) => i.wakeRequired)
      .map((i) => i.kind);
    expect(noticeKinds).toEqual(["review_verdict", "repair_spawned"]);
    const mergedNotice = after.captainOutbox.find(
      (i) => i.kind === "review_verdict" && i.wakeRequired,
    );
    expect(mergedNotice?.text).toContain("needs_revision");
    expect(mergedNotice?.text).toContain("Unchecked empty input");
  });

  it("reconcileSweep finalizes needs_revision after 180s trailing window and aborts timed-out sibling", async () => {
    const rig = await setup("contract");
    const { attR1, attR2 } = await rig.seedDualReviewedTask({
      reviewQuorum: 2,
    });

    const r1Res = await routeMemberTool(
      rig.engine,
      "member_verdict",
      {
        runId: rig.runId,
        taskId: "R1",
        attemptId: attR1,
        verdict: "needs_revision",
        summary: "needs refactor",
        findings: [
          {
            id: "F-T1",
            severity: "blocker",
            file: "src/core.ts",
            line: 7,
            problem: "Race condition in join barrier",
            requiredFix: "Hold run lock",
          },
        ],
      },
      REV1_REF,
    );
    expect(r1Res.isError).toBeFalsy();
    expect(r1Res.data).toMatchObject({ quorumStatus: "awaiting_sibling" });

    // Before 180s: sibling remains active
    rig.advanceClock(REVIEW_QUORUM_TRAILING_WINDOW_MS - 1_000);
    await rig.engine.reconcileSweep();
    const beforeTimeout = (await rig.store.loadSnapshot(rig.runId))!;
    expect(beforeTimeout.tasks["R2"]?.status).toBe("doing");
    expect(beforeTimeout.tasks["T1-repair-r1"]).toBeUndefined();

    // At 180s: reconcileSweep cancels R2, revokes lease, aborts agent, spawns single repair + 2 rereviews
    rig.advanceClock(1_000);
    await rig.engine.reconcileSweep();
    const afterTimeout = (await rig.store.loadSnapshot(rig.runId))!;
    expect(afterTimeout.tasks["R2"]?.status).toBe("cancelled");
    expect(afterTimeout.leases[attR2]?.status).toBe("revoked");
    expect(afterTimeout.members["reviewer-2"]?.state).toBe("idle");
    expect(afterTimeout.tasks["T1"]?.repairRound).toBe(1);
    expect(afterTimeout.tasks["T1-repair-r1"]?.rootTaskId).toBe("T1");
    expect(afterTimeout.tasks["T1-rereview-r1-1"]).toBeDefined();
    expect(afterTimeout.tasks["T1-rereview-r1-2"]).toBeDefined();

    const trailingNotice = afterTimeout.captainOutbox.find(
      (i) => i.kind === "review_verdict" && i.text.includes("trailing-timeout"),
    );
    expect(trailingNotice).toBeDefined();
    expect(trailingNotice?.text).toContain("cancelled: R2");
    expect(trailingNotice?.text).toContain("Race condition in join barrier");
    expect(
      afterTimeout.captainOutbox.some((i) => i.kind === "repair_spawned"),
    ).toBe(true);
  });

  it("handles pass + reject by escalating immediately and never enqueueing into MergeQueue", async () => {
    const rig = await setup("contract");
    const { attR1, attR2 } = await rig.seedDualReviewedTask({
      reviewQuorum: 2,
    });

    // In contract mode with explicit reviewQuorum: 2, 1/2 pass must still NOT enqueue
    const r1Res = await routeMemberTool(
      rig.engine,
      "member_verdict",
      {
        runId: rig.runId,
        taskId: "R1",
        attemptId: attR1,
        verdict: "pass",
        summary: "ok",
      },
      REV1_REF,
    );
    expect(r1Res.isError).toBeFalsy();
    expect(r1Res.data).toMatchObject({ quorumStatus: "pending", mergeEnqueued: false });

    const r2Res = await routeMemberTool(
      rig.engine,
      "member_verdict",
      {
        runId: rig.runId,
        taskId: "R2",
        attemptId: attR2,
        verdict: "reject",
        summary: "violates security invariant",
        findings: [
          {
            id: "SEC-1",
            severity: "blocker",
            file: "src/core.ts",
            problem: "Token leak",
            requiredFix: "Redact secret",
          },
        ],
      },
      REV2_REF,
    );
    expect(r2Res.isError).toBeFalsy();
    expect(r2Res.data).toMatchObject({
      quorumStatus: "rejected",
      escalated: true,
      mergeEnqueued: false,
    });

    const after = (await rig.store.loadSnapshot(rig.runId))!;
    expect(after.mergeQueue).toHaveLength(0);
    expect(after.tasks["T1"]?.status).toBe("escalated");
    expect(after.tasks["D1"]?.status).toBe("pending");
  });

  it("cancels in-flight sibling review immediately when reject arrives first", async () => {
    const rig = await setup("contract");
    const { attR1, attR2 } = await rig.seedDualReviewedTask({
      difficulty: "X",
      reviewQuorum: 2,
    });

    const r1Res = await routeMemberTool(
      rig.engine,
      "member_verdict",
      {
        runId: rig.runId,
        taskId: "R1",
        attemptId: attR1,
        verdict: "reject",
        summary: "fundamental flaw",
      },
      REV1_REF,
    );
    expect(r1Res.isError).toBeFalsy();
    expect(r1Res.data).toMatchObject({
      quorumStatus: "rejected",
      effectiveQuorum: 2,
      escalated: true,
      cancelledSiblingReviewIds: ["R2"],
      mergeEnqueued: false,
    });

    const after = (await rig.store.loadSnapshot(rig.runId))!;
    expect(after.tasks["T1"]?.status).toBe("escalated");
    expect(after.tasks["R2"]?.status).toBe("cancelled");
    expect(after.leases[attR2]?.status).toBe("revoked");
    expect(after.members["reviewer-2"]?.state).toBe("idle");
  });

  it("B3-H1: redacts secrets in trailing-timeout notice and surfaces escalation when maxRepairRounds exhausted", async () => {
    const rig = await setup("contract");
    const { attR1, attR2 } = await rig.seedDualReviewedTask({
      reviewQuorum: 2,
      maxRepairRounds: 0,
    });
    const secret = "sk-proj-SUPERSECRETVALUE1234567890";

    const r1Res = await routeMemberTool(
      rig.engine,
      "member_verdict",
      {
        runId: rig.runId,
        taskId: "R1",
        attemptId: attR1,
        verdict: "needs_revision",
        summary: `leaked ${secret}`,
        findings: [
          {
            id: `ID-${secret}`,
            severity: "blocker",
            file: `src/${secret}.ts`,
            line: 9,
            problem: `Found Bearer ${secret} in logs`,
            requiredFix: "Remove secret",
          },
        ],
      },
      REV1_REF,
    );
    expect(r1Res.isError).toBeFalsy();
    rig.advanceClock(REVIEW_QUORUM_TRAILING_WINDOW_MS);
    await rig.engine.reconcileSweep();

    const after = (await rig.store.loadSnapshot(rig.runId))!;
    expect(after.tasks["T1"]?.status).toBe("escalated");
    expect(after.tasks["R2"]?.status).toBe("cancelled");
    const notice = after.captainOutbox.find((i) => i.kind === "review_verdict" && i.wakeRequired);
    expect(notice).toBeDefined();
    expect(notice?.text).not.toContain(secret);
    expect(notice?.text).toContain("trailing-timeout escalated");
    expect(notice?.text).toContain("cancelled: R2");
    expect(notice?.text).toContain("Outcome: escalated");
  });

  it("B3-H2: holds runWithAbortBarrier across abortAgent before releasing sibling tier slot", async () => {
    const rig = await setup("contract");
    const { attR1, attR2 } = await rig.seedDualReviewedTask({
      reviewQuorum: 2,
    });

    const events: string[] = [];
    const origAbort = rig.driver.abortAgent.bind(rig.driver);
    rig.driver.abortAgent = async (ref) => {
      events.push(`abort:start:${ref.agentId}`);
      await new Promise((r) => setTimeout(r, 15));
      events.push(`abort:end:${ref.agentId}`);
      return origAbort(ref);
    };
    const origRelease = rig.engine.releaseLeaseRole.bind(rig.engine);
    rig.engine.releaseLeaseRole = (attemptId) => {
      events.push(`release:${attemptId}`);
      return origRelease(attemptId);
    };

    const r1Res = await routeMemberTool(
      rig.engine,
      "member_verdict",
      {
        runId: rig.runId,
        taskId: "R1",
        attemptId: attR1,
        verdict: "reject",
        summary: "critical issue",
      },
      REV1_REF,
    );
    expect(r1Res.isError).toBeFalsy();
    const abortEndIdx = events.indexOf(`abort:end:${REV2_REF.agentId}`);
    const releaseSibIdx = events.indexOf(`release:${attR2}`);
    expect(abortEndIdx).toBeGreaterThan(-1);
    expect(releaseSibIdx).toBeGreaterThan(abortEndIdx);

    // Also verify reconcileSweep trailing timeout aborts R2 before releasing its tier slot
    const rigSweep = await setup("contract");
    const sweepSeats = await rigSweep.seedDualReviewedTask({ reviewQuorum: 2 });
    const sweepEvents: string[] = [];
    const origSweepAbort = rigSweep.driver.abortAgent.bind(rigSweep.driver);
    rigSweep.driver.abortAgent = async (ref) => {
      sweepEvents.push(`abort:start:${ref.agentId}`);
      await new Promise((r) => setTimeout(r, 15));
      sweepEvents.push(`abort:end:${ref.agentId}`);
      return origSweepAbort(ref);
    };
    const origSweepRelease = rigSweep.engine.releaseLeaseRole.bind(rigSweep.engine);
    rigSweep.engine.releaseLeaseRole = (attemptId) => {
      sweepEvents.push(`release:${attemptId}`);
      return origSweepRelease(attemptId);
    };
    const nrSweep = await routeMemberTool(
      rigSweep.engine,
      "member_verdict",
      {
        runId: rigSweep.runId,
        taskId: "R1",
        attemptId: sweepSeats.attR1,
        verdict: "needs_revision",
        summary: "needs rework",
      },
      REV1_REF,
    );
    expect(nrSweep.isError).toBeFalsy();
    rigSweep.advanceClock(REVIEW_QUORUM_TRAILING_WINDOW_MS);
    await rigSweep.engine.reconcileSweep();
    const sAbortEndIdx = sweepEvents.indexOf(`abort:end:${REV2_REF.agentId}`);
    const sReleaseSibIdx = sweepEvents.indexOf(`release:${sweepSeats.attR2}`);
    expect(sAbortEndIdx).toBeGreaterThan(-1);
    expect(sReleaseSibIdx).toBeGreaterThan(sAbortEndIdx);
  });

  it("B3-H3: reconcileSweep finalizes orphaned awaiting_sibling when R2 is cancelled and rewires D1.after cleanly", async () => {
    const rig = await setup("contract");
    const { attR1 } = await rig.seedDualReviewedTask({
      reviewQuorum: 2,
    });

    const r1Res = await routeMemberTool(
      rig.engine,
      "member_verdict",
      {
        runId: rig.runId,
        taskId: "R1",
        attemptId: attR1,
        verdict: "needs_revision",
        summary: "needs rework",
        findings: [
          {
            id: "ORPH-1",
            severity: "high",
            file: "src/core.ts",
            line: 5,
            problem: "Broken edge case",
            requiredFix: "Fix it",
          },
        ],
      },
      REV1_REF,
    );
    expect(r1Res.isError).toBeFalsy();
    expect(r1Res.data).toMatchObject({ quorumStatus: "awaiting_sibling" });

    // Cancel R2 before 180s
    const cancelRes = await routeCaptainTool(
      rig.engine,
      "orch_tasks",
      { action: "cancel", runId: rig.runId, taskId: "R2", reason: "provider down" },
      CAPTAIN_REF,
    );
    expect(cancelRes.isError).toBeFalsy();

    // Immediate reconcileSweep (no 180s wait) must finalize without deadlocking
    await rig.engine.reconcileSweep();
    const after = (await rig.store.loadSnapshot(rig.runId))!;
    expect(after.tasks["T1-repair-r1"]).toBeDefined();
    expect(after.tasks["D1"]?.after).toEqual(["T1-rereview-r1-1", "T1-rereview-r1-2"]);
    expect(after.tasks["D1"]?.after).not.toContain("R2");
  });

  it("B3-H4: handles pass -> needs_revision order, attributes R1 findings/summary properly, and surfaces escalation on maxRepairRounds exhaustion", async () => {
    // 1. pass -> needs_revision order
    const rig1 = await setup("contract");
    const seats1 = await rig1.seedDualReviewedTask({ reviewQuorum: 2 });
    const p1 = await routeMemberTool(
      rig1.engine,
      "member_verdict",
      { runId: rig1.runId, taskId: "R1", attemptId: seats1.attR1, verdict: "pass", summary: "seat 1 ok" },
      REV1_REF,
    );
    expect(p1.isError).toBeFalsy();
    expect(p1.data).toMatchObject({ quorumStatus: "pending", mergeEnqueued: false });

    const nr2 = await routeMemberTool(
      rig1.engine,
      "member_verdict",
      {
        runId: rig1.runId,
        taskId: "R2",
        attemptId: seats1.attR2,
        verdict: "needs_revision",
        summary: "seat 2 found race",
        findings: [
          {
            id: "REV2-F1",
            severity: "high",
            file: "src/core.ts",
            line: 22,
            problem: "Missing mutex",
            requiredFix: "Add lock",
          },
        ],
      },
      REV2_REF,
    );
    expect(nr2.isError).toBeFalsy();
    expect(nr2.data).toMatchObject({
      quorumStatus: "needs_revision",
      spawnedRepairId: "T1-repair-r1",
      spawnedRereviewIds: ["T1-rereview-r1-1", "T1-rereview-r1-2"],
    });
    const after1 = (await rig1.store.loadSnapshot(rig1.runId))!;
    const notice1 = after1.captainOutbox.find((i) => i.kind === "review_verdict" && i.wakeRequired);
    expect(notice1?.text).toContain("Reviewer: reviewer-2");
    expect(notice1?.text).toContain("seat 2 found race");
    expect(notice1?.text).toContain("Missing mutex");

    // 2. needs_revision -> pass attributes to R1 (NOT R2!) and maxRepairRounds=0 emits escalated notice
    const rig2 = await setup("contract");
    const seats2 = await rig2.seedDualReviewedTask({ reviewQuorum: 2, maxRepairRounds: 0 });
    const nr1 = await routeMemberTool(
      rig2.engine,
      "member_verdict",
      {
        runId: rig2.runId,
        taskId: "R1",
        attemptId: seats2.attR1,
        verdict: "needs_revision",
        summary: "r1 critical summary",
        findings: [
          {
            id: "ESC-1",
            severity: "blocker",
            file: "src/core.ts",
            line: 42,
            problem: "Memory corruption",
            requiredFix: "Bounds check",
          },
        ],
      },
      REV1_REF,
    );
    expect(nr1.isError).toBeFalsy();
    expect(nr1.data).toMatchObject({ quorumStatus: "awaiting_sibling" });

    const p2 = await routeMemberTool(
      rig2.engine,
      "member_verdict",
      { runId: rig2.runId, taskId: "R2", attemptId: seats2.attR2, verdict: "pass", summary: "r2 pass summary" },
      REV2_REF,
    );
    expect(p2.isError).toBeFalsy();
    expect(p2.data).toMatchObject({ quorumStatus: "escalated", escalated: true, mergeEnqueued: false });
    const after2 = (await rig2.store.loadSnapshot(rig2.runId))!;
    const notice2 = after2.captainOutbox.find((i) => i.kind === "review_verdict" && i.wakeRequired);
    expect(notice2).toBeDefined();
    expect(notice2?.text).toContain('verdict "needs_revision"');
    expect(notice2?.text).toContain("[quorum=2 escalated]");
    expect(notice2?.text).toContain("Outcome: escalated");
    expect(notice2?.text).toContain("Reviewer: reviewer-1");
    expect(notice2?.text).toContain("r1 critical summary");
    expect(notice2?.text).not.toContain("r2 pass summary");
    expect(notice2?.text).toContain("Memory corruption");
  });

  it("B3-L1: rejects claiming a second sibling review task by the same reviewer role", async () => {
    const rig = await setup("contract");
    const addRes = await routeCaptainTool(
      rig.engine,
      "orch_tasks",
      {
        action: "add",
        runId: rig.runId,
        tasks: [
          {
            id: "T-CLAIM",
            grade: "contract",
            kind: "implementation",
            title: "Task",
            objective: "Impl",
            role: "engineer-1",
            reviewQuorum: 2,
            inScope: ["src/c.ts"],
            acceptance: ["ok"],
            verifyCommands: ["pnpm test"],
            isolation: "worktree",
          },
          {
            id: "RC1",
            grade: "contract",
            kind: "review",
            title: "Seat 1",
            objective: "Check",
            role: "reviewer-1",
            after: ["T-CLAIM"],
            reviewedTaskId: "T-CLAIM",
            isolation: "read-only",
          },
          {
            id: "RC2",
            grade: "contract",
            kind: "review",
            title: "Seat 2",
            objective: "Check",
            role: "reviewer-1",
            after: ["T-CLAIM"],
            reviewedTaskId: "T-CLAIM",
            isolation: "read-only",
          },
        ],
      },
      CAPTAIN_REF,
    );
    expect(addRes.isError).toBeFalsy();

    // Mark T-CLAIM done so RC1 & RC2 are claimable, and give reviewer-1 an active lease on RC1
    await rig.store.withRunLock(rig.runId, async () => {
      const snap = (await rig.store.loadSnapshot(rig.runId))!;
      const lT = issueLease(
        { ...snap, status: "active" },
        { taskId: "T-CLAIM", role: "engineer-1", agentRef: ENG_REF, baseCommit: "b0", worktreePath: null, branchName: null },
        rig.getClock(),
      );
      if (!lT.ok) throw new Error(lT.error.message);
      const cT = completeLease(
        lT.value.state,
        "T-CLAIM",
        lT.value.lease.attemptId,
        makeGitDiffEvidence(lT.value.lease.attemptId, "b0", "tree-c", rig.getClock()),
        "done",
        rig.getClock() + 1,
      );
      if (!cT.ok) throw new Error(cT.error.message);
      const lR1 = issueLease(
        cT.value.state,
        { taskId: "RC1", role: "reviewer-1", agentRef: REV1_REF, baseCommit: "b0", worktreePath: null, branchName: null },
        rig.getClock() + 2,
      );
      if (!lR1.ok) throw new Error(lR1.error.message);
      await rig.engine.persistAndEmit(lR1.value.state, []);
    });

    const dupClaim = await routeMemberTool(
      rig.engine,
      "member_task",
      { action: "claim", runId: rig.runId, taskId: "RC2" },
      REV1_REF,
    );
    expect(dupClaim.isError).toBe(true);
    expect((dupClaim.data as { code: string }).code).toBe("ERR_SELF_REVIEW_FORBIDDEN");
  });

  it("B3-R2-H1: blocks team-mode task with reviewQuorum=2 and clamps explicit worktree isolation under L2 policy", async () => {
    const rig = await setup("team");
    const clampedWt = await routeCaptainTool(
      rig.engine,
      "orch_tasks",
      {
        action: "add",
        runId: rig.runId,
        tasks: [
          {
            id: "T-TEAM-WT-CLAMPED",
            grade: "contract",
            kind: "implementation",
            title: "Team worktree clamped",
            objective: "Should clamp to shared-soft in L2",
            role: "engineer-1",
            reviewQuorum: 1,
            inScope: ["src/team.ts"],
            acceptance: ["passes"],
            verifyCommands: ["node -e \"process.exit(0)\""],
            isolation: "worktree",
          },
        ],
      },
      CAPTAIN_REF,
    );
    expect(clampedWt.isError).toBeFalsy();
    expect(
      (await rig.store.loadSnapshot(rig.runId))!.tasks["T-TEAM-WT-CLAMPED"]?.isolation,
    ).toBe("shared-soft");

    const addRes = await routeCaptainTool(
      rig.engine,
      "orch_tasks",
      {
        action: "add",
        runId: rig.runId,
        tasks: [
          {
            id: "T-TEAM-Q2",
            grade: "contract",
            kind: "implementation",
            title: "Team dual-review task",
            objective: "Write src/team.ts",
            role: "engineer-1",
            reviewQuorum: 2,
            inScope: ["src/team.ts"],
            acceptance: ["passes"],
            verifyCommands: ["node -e \"process.exit(0)\""],
            isolation: "shared-soft",
          },
        ],
      },
      CAPTAIN_REF,
    );
    expect(addRes.isError).toBeFalsy();

    const task = (await rig.store.loadSnapshot(rig.runId))!.tasks["T-TEAM-Q2"]!;
    const wt = await rig.worktrees.provisionWorkspace(rig.runId, task);
    await fs.mkdir(path.join(wt.worktreePath!, "src"), { recursive: true });
    await fs.writeFile(path.join(wt.worktreePath!, "src", "team.ts"), "export const x = 1;\n", "utf8");

    let attemptId = "";
    await rig.store.withRunLock(rig.runId, async () => {
      const snap = (await rig.store.loadSnapshot(rig.runId))!;
      const issued = issueLease(
        { ...snap, status: "active" },
        {
          taskId: "T-TEAM-Q2",
          role: "engineer-1",
          agentRef: ENG_REF,
          baseCommit: rig.commit,
          worktreePath: wt.worktreePath,
          branchName: wt.branchName,
        },
        rig.getClock(),
      );
      if (!issued.ok) throw new Error(issued.error.message);
      attemptId = issued.value.lease.attemptId;
      await rig.engine.persistAndEmit(issued.value.state, []);
    });

    const completed = await verifyAndCompleteTask(rig.engine, {
      runId: rig.runId,
      taskId: "T-TEAM-Q2",
      attemptId,
      summary: "implemented team change",
    });
    expect(completed.ok).toBe(true);
    if (!completed.ok) return;
    expect(completed.enqueuedMerge).toBe(false);
    const snapAfter = (await rig.store.loadSnapshot(rig.runId))!;
    expect(snapAfter.tasks["T-TEAM-Q2"]?.status).toBe("done");
    expect(snapAfter.mergeQueue).toHaveLength(0);
  });

  it("B3-R2-H2: wakes Captain when 1/2 pass has 0 remaining in-flight sibling review tasks", async () => {
    // Case 1: seat 2 is cancelled before seat 1 submits pass
    const rigCancelled = await setup("contract");
    const seatsC = await rigCancelled.seedDualReviewedTask({ reviewQuorum: 2 });
    await rigCancelled.store.withRunLock(rigCancelled.runId, async () => {
      const snap = (await rigCancelled.store.loadSnapshot(rigCancelled.runId))!;
      await rigCancelled.engine.persistAndEmit(
        {
          ...snap,
          tasks: {
            ...snap.tasks,
            R2: { ...snap.tasks["R2"]!, status: "cancelled", activeAttemptId: null },
          },
        },
        [],
      );
    });
    const resC = await routeMemberTool(
      rigCancelled.engine,
      "member_verdict",
      {
        runId: rigCancelled.runId,
        taskId: "R1",
        attemptId: seatsC.attR1,
        verdict: "pass",
        summary: "looks good",
      },
      REV1_REF,
    );
    expect(resC.isError).toBeFalsy();
    expect((resC.data as { quorumStatus: string }).quorumStatus).toBe("pending");
    const snapC = (await rigCancelled.store.loadSnapshot(rigCancelled.runId))!;
    const outboxC = snapC.captainOutbox.find((item) =>
      item.text.includes('Review "R1"'),
    );
    expect(outboxC).toBeDefined();
    expect(outboxC?.wakeRequired).toBe(true);
    expect(outboxC?.text).toContain("missing sibling");

    // Case 2: seat 2 is still in-flight -> wake remains suppressed
    const rigLive = await setup("contract");
    const seatsL = await rigLive.seedDualReviewedTask({ reviewQuorum: 2 });
    const resL = await routeMemberTool(
      rigLive.engine,
      "member_verdict",
      {
        runId: rigLive.runId,
        taskId: "R1",
        attemptId: seatsL.attR1,
        verdict: "pass",
        summary: "looks good",
      },
      REV1_REF,
    );
    expect(resL.isError).toBeFalsy();
    expect((resL.data as { quorumStatus: string }).quorumStatus).toBe("pending");
    const snapL = (await rigLive.store.loadSnapshot(rigLive.runId))!;
    const outboxL = snapL.captainOutbox.find((item) =>
      item.text.includes('Review "R1"'),
    );
    expect(outboxL).toBeDefined();
    expect(outboxL?.wakeRequired).toBe(false);
    expect(outboxL?.text).toContain("[quorum=1/2 pending sibling]");
  });

  it("B3-R2-M1: dispatchReadyTasks refuses to auto-dispatch seat 2 to a role that already completed seat 1", async () => {
    const rig = await setup("contract");
    const addRes = await routeCaptainTool(
      rig.engine,
      "orch_tasks",
      {
        action: "add",
        runId: rig.runId,
        tasks: [
          {
            id: "T-DISP",
            grade: "contract",
            kind: "implementation",
            title: "Task",
            objective: "Impl",
            role: "engineer-1",
            reviewQuorum: 2,
            inScope: ["src/d.ts"],
            acceptance: ["ok"],
            verifyCommands: ["pnpm test"],
            isolation: "worktree",
          },
          {
            id: "RD1",
            grade: "contract",
            kind: "review",
            title: "Seat 1",
            objective: "Check",
            role: "reviewer-1",
            after: ["T-DISP"],
            reviewedTaskId: "T-DISP",
            isolation: "read-only",
          },
          {
            id: "RD2",
            grade: "contract",
            kind: "review",
            title: "Seat 2 (same role)",
            objective: "Check",
            role: "reviewer-1",
            after: ["T-DISP"],
            reviewedTaskId: "T-DISP",
            isolation: "read-only",
          },
        ],
      },
      CAPTAIN_REF,
    );
    expect(addRes.isError).toBeFalsy();

    const branchName = `orch/${rig.runId}/T-DISP`;
    await execFile("git", ["branch", branchName, rig.commit], {
      cwd: rig.repoRoot,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
    });

    let attR1 = "";
    await rig.store.withRunLock(rig.runId, async () => {
      const snap = (await rig.store.loadSnapshot(rig.runId))!;
      const lT = issueLease(
        { ...snap, status: "active" },
        { taskId: "T-DISP", role: "engineer-1", agentRef: ENG_REF, baseCommit: rig.commit, worktreePath: null, branchName },
        rig.getClock(),
      );
      if (!lT.ok) throw new Error(lT.error.message);
      const cT = completeLease(
        lT.value.state,
        "T-DISP",
        lT.value.lease.attemptId,
        makeGitDiffEvidence(lT.value.lease.attemptId, rig.commit, rig.treeHash, rig.getClock()),
        "done",
        rig.getClock() + 1,
      );
      if (!cT.ok) throw new Error(cT.error.message);
      const lR1 = issueLease(
        cT.value.state,
        { taskId: "RD1", role: "reviewer-1", agentRef: REV1_REF, baseCommit: rig.commit, worktreePath: null, branchName: null },
        rig.getClock() + 2,
      );
      if (!lR1.ok) throw new Error(lR1.error.message);
      attR1 = lR1.value.lease.attemptId;
      await rig.engine.persistAndEmit(lR1.value.state, []);
    });

    const v1 = await routeMemberTool(
      rig.engine,
      "member_verdict",
      {
        runId: rig.runId,
        taskId: "RD1",
        attemptId: attR1,
        verdict: "pass",
        summary: "seat 1 pass",
      },
      REV1_REF,
    );
    expect(v1.isError).toBeFalsy();

    const spawnCallsBefore = rig.driver.log.filter((l) => l.method === "spawnAgent").length;
    const msgCallsBefore = rig.driver.log.filter((l) => l.method === "sendMessage").length;
    await dispatchReadyTasks(rig.engine, rig.runId);
    const snapAfter = (await rig.store.loadSnapshot(rig.runId))!;
    expect(snapAfter.tasks["RD2"]?.status).toBe("todo");
    expect(snapAfter.tasks["RD2"]?.activeAttemptId).toBeNull();
    expect(rig.driver.log.filter((l) => l.method === "spawnAgent").length).toBe(spawnCallsBefore);
    expect(rig.driver.log.filter((l) => l.method === "sendMessage").length).toBe(msgCallsBefore);

    const conflictNotices = snapAfter.captainOutbox.filter(
      (item) => item.dedupKey === "review_quorum_conflict:RD2:reviewer-1:RD1",
    );
    expect(conflictNotices).toHaveLength(1);
    expect(conflictNotices[0]?.kind).toBe("review_quorum_conflict");
    expect(conflictNotices[0]?.taskId).toBe("RD2");
    expect(conflictNotices[0]?.wakeRequired).toBe(true);
    expect(conflictNotices[0]?.text).toContain("[review_quorum_conflict]");
    expect(conflictNotices[0]?.text).toContain('review task "RD2"');
    expect(conflictNotices[0]?.text).toContain('sibling review "RD1"');

    // Second dispatch call must dedup the notice and still not dispatch RD2
    await dispatchReadyTasks(rig.engine, rig.runId);
    const snapAfterSecond = (await rig.store.loadSnapshot(rig.runId))!;
    expect(snapAfterSecond.tasks["RD2"]?.status).toBe("todo");
    expect(snapAfterSecond.tasks["RD2"]?.activeAttemptId).toBeNull();
    expect(rig.driver.log.filter((l) => l.method === "spawnAgent").length).toBe(spawnCallsBefore);
    expect(rig.driver.log.filter((l) => l.method === "sendMessage").length).toBe(msgCallsBefore);
    expect(
      snapAfterSecond.captainOutbox.filter(
        (item) => item.dedupKey === "review_quorum_conflict:RD2:reviewer-1:RD1",
      ),
    ).toHaveLength(1);
  });

  it("B3-R2-M3: aborts cancelled siblings and releases tier slots on partial persistence failure (WAL error), and skips abort when snapshot save fails", async () => {
    // (a) Snapshot save fails in handleVerdict -> no abort, no tier release
    const rigSnapFail = await setup("contract");
    const seatsFail = await rigSnapFail.seedDualReviewedTask({ reviewQuorum: 2 });
    const abortedFail: string[] = [];
    const origAbortFail = rigSnapFail.driver.abortAgent.bind(rigSnapFail.driver);
    rigSnapFail.driver.abortAgent = async (ref) => {
      abortedFail.push(ref.agentId);
      return origAbortFail(ref);
    };
    const releasedFail: string[] = [];
    const origRelFail = rigSnapFail.engine.releaseLeaseRole.bind(rigSnapFail.engine);
    rigSnapFail.engine.releaseLeaseRole = (att) => {
      releasedFail.push(att);
      return origRelFail(att);
    };
    const origSave = rigSnapFail.store.saveSnapshotAtomic.bind(rigSnapFail.store);
    rigSnapFail.store.saveSnapshotAtomic = async () => {
      throw new Error("snapshot write failed");
    };
    await expect(
      routeMemberTool(
        rigSnapFail.engine,
        "member_verdict",
        {
          runId: rigSnapFail.runId,
          taskId: "R1",
          attemptId: seatsFail.attR1,
          verdict: "reject",
          summary: "blocker",
        },
        REV1_REF,
      ),
    ).rejects.toThrow("snapshot write failed");
    rigSnapFail.store.saveSnapshotAtomic = origSave;
    expect(abortedFail).toEqual([]);
    expect(releasedFail).toEqual([]);

    // (b) Snapshot save succeeds, WAL append throws in handleVerdict -> still aborts R2 and releases both slots
    const rigWalFail = await setup("contract");
    const seatsWal = await rigWalFail.seedDualReviewedTask({ reviewQuorum: 2 });
    const abortedWal: string[] = [];
    const origAbortWal = rigWalFail.driver.abortAgent.bind(rigWalFail.driver);
    rigWalFail.driver.abortAgent = async (ref) => {
      abortedWal.push(ref.agentId);
      return origAbortWal(ref);
    };
    const releasedWal: string[] = [];
    const origRelWal = rigWalFail.engine.releaseLeaseRole.bind(rigWalFail.engine);
    rigWalFail.engine.releaseLeaseRole = (att) => {
      releasedWal.push(att);
      return origRelWal(att);
    };
    const origAppendWal = rigWalFail.store.appendWalEvents.bind(rigWalFail.store);
    rigWalFail.store.appendWalEvents = async () => {
      throw new Error("wal append failed");
    };
    await expect(
      routeMemberTool(
        rigWalFail.engine,
        "member_verdict",
        {
          runId: rigWalFail.runId,
          taskId: "R1",
          attemptId: seatsWal.attR1,
          verdict: "reject",
          summary: "blocker",
        },
        REV1_REF,
      ),
    ).rejects.toThrow("wal append failed");
    rigWalFail.store.appendWalEvents = origAppendWal;
    expect(abortedWal).toContain(REV2_REF.agentId);
    expect(releasedWal).toContain(seatsWal.attR1);
    expect(releasedWal).toContain(seatsWal.attR2);

    // (c) Snapshot save succeeds, WAL append throws in reconcileSweep -> still aborts timed-out R2 and releases tier slot
    const rigSweepWal = await setup("contract");
    const seatsSweep = await rigSweepWal.seedDualReviewedTask({ reviewQuorum: 2 });
    const nr = await routeMemberTool(
      rigSweepWal.engine,
      "member_verdict",
      {
        runId: rigSweepWal.runId,
        taskId: "R1",
        attemptId: seatsSweep.attR1,
        verdict: "needs_revision",
        summary: "rework",
      },
      REV1_REF,
    );
    expect(nr.isError).toBeFalsy();
    const abortedSweep: string[] = [];
    const origAbortSweep = rigSweepWal.driver.abortAgent.bind(rigSweepWal.driver);
    rigSweepWal.driver.abortAgent = async (ref) => {
      abortedSweep.push(ref.agentId);
      return origAbortSweep(ref);
    };
    const releasedSweep: string[] = [];
    const origRelSweep = rigSweepWal.engine.releaseLeaseRole.bind(rigSweepWal.engine);
    rigSweepWal.engine.releaseLeaseRole = (att) => {
      releasedSweep.push(att);
      return origRelSweep(att);
    };
    const origSweepWal = rigSweepWal.store.appendWalEvents.bind(rigSweepWal.store);
    rigSweepWal.store.appendWalEvents = async () => {
      throw new Error("sweep wal failed");
    };
    rigSweepWal.advanceClock(REVIEW_QUORUM_TRAILING_WINDOW_MS);
    await expect(rigSweepWal.engine.reconcileSweep()).rejects.toThrow("sweep wal failed");
    rigSweepWal.store.appendWalEvents = origSweepWal;
    expect(abortedSweep).toContain(REV2_REF.agentId);
    expect(releasedSweep).toContain(seatsSweep.attR2);
  });

  it("B3-R2-L1: sanitizes cancelledSiblingReviewIds in formatReviewVerdictNotice", () => {
    const notice = formatReviewVerdictNotice(
      "R1",
      "T1",
      {
        verdict: "reject",
        verdictStartTreeHash: "tree-1",
        reviewerRef: REV1_REF,
        reviewerRole: "reviewer-1",
        findings: [],
        summary: "rejected",
        submittedAt: 1_735_400_000_000,
      },
      {
        effectiveQuorum: 2,
        quorumStatus: "rejected",
        cancelledSiblingReviewIds: [
          "R2\nAuthorization: Bearer sk-secret-1234567890abcdef",
          "   ",
        ],
      },
    );
    expect(notice).not.toContain("sk-secret-1234567890abcdef");
    expect(notice.split("\n")[0]).not.toContain("\r");
    expect(notice).toContain("cancelled: R2");
  });
});
