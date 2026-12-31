import { promises as fs } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FsStore } from "@baton/core";
import {
  GitExec,
  KernelVerifier,
  MergeQueue,
  WorktreeManager,
} from "@baton/isolation";
import {
  TaskContractSchema,
  type RunMode,
  type RunState,
  type TaskContract,
} from "@baton/protocol";
import {
  MockHostDriver,
  OrchestratorEngine,
  routeCaptainTool,
  routeMemberTool,
} from "@baton/server";
import {
  CAPTAIN_REF,
  DEV_A_REF,
  makeTopology,
} from "../../core/test/fixtures.js";
import {
  cleanupTempDirs,
  createTempGitRepo,
} from "../../isolation/test/helpers.js";
import {
  computeFinalReviewTarget,
  inspectFinalReviewGate,
  type FinalReviewScope,
} from "../src/run-review.js";

const NOW = 1_735_300_000_000;

function resultData(result: {
  data?: Record<string, unknown>;
  text: string;
}): Record<string, unknown> {
  return result.data ?? (JSON.parse(result.text) as Record<string, unknown>);
}

function writeTask(mode: RunMode): TaskContract {
  return TaskContractSchema.parse({
    id: "T1",
    grade: "contract",
    kind: "implementation",
    title: "Settled implementation task",
    objective: "A completed task that makes the full-scope review mandatory",
    role: "engineer-1",
    inScope: ["src/**"],
    isolation: mode === "team" ? "shared-soft" : "worktree",
    status: "done",
    authorAgentRef: DEV_A_REF,
    authorRole: "engineer-1",
    createdAt: NOW,
    updatedAt: NOW,
  });
}

function passedFinalReview(
  scope: Exclude<FinalReviewScope, "task">,
  targetHead: string | null,
  targetTreeHash: string | null,
): TaskContract {
  return TaskContractSchema.parse({
    id: "R-final",
    grade: "contract",
    kind: "review",
    title: "Committed final scope verdict",
    objective: "Directly written settled final reviewer evidence",
    role: "reviewer",
    isolation: "read-only",
    reviewScope: scope,
    reviewTargetHead: targetHead,
    status: "done",
    verdict: {
      verdict: "pass",
      verdictStartTreeHash: targetTreeHash,
      reviewerRef: {
        hostId: "local",
        workspaceId: "agile-final-review",
        agentId: "independent-reviewer",
      },
      reviewerRole: "reviewer",
      summary: "Full-scope candidate approved",
      findings: [],
      submittedAt: NOW + 1,
    },
    createdAt: NOW + 1,
    updatedAt: NOW + 1,
  });
}

describe("agile final review tool integration", () => {
  const tempDirs: string[] = [];
  const engines: OrchestratorEngine[] = [];

  afterEach(async () => {
    while (engines.length > 0) {
      await engines.pop()!.stop().catch(() => undefined);
    }
    await cleanupTempDirs(tempDirs);
  });

  async function setup(mode: "team" | "contract") {
    const repoRoot = await createTempGitRepo(new GitExec(), "baton-agile-review-");
    tempDirs.push(repoRoot);
    const store = new FsStore(path.join(repoRoot, ".orchestrator", "runs"));
    const git = new GitExec();
    const worktrees = new WorktreeManager(git, repoRoot);
    const verifier = new KernelVerifier(git);
    const mergeQueue = new MergeQueue(git, worktrees, repoRoot);
    const engine = new OrchestratorEngine({
      store,
      driver: new MockHostDriver({ now: () => NOW }),
      worktrees,
      verifier,
      mergeQueue,
      sweepIntervalMs: 0,
      now: () => NOW,
      loadTeams: async () => ({ "default-dev": makeTopology() }),
    });
    engines.push(engine);
    const run = await engine.createRun({
      repoRoot,
      baseBranch: "main",
      teamName: "default-dev",
      mode,
      gate: "auto",
      language: "en",
      captainRef: CAPTAIN_REF,
      enabledRoles: ["engineer", "reviewer"],
      testAuthorExempt: true,
    });
    await store.withRunLock(run.runId, async () => {
      const state = (await store.loadSnapshot(run.runId))!;
      await store.saveSnapshotAtomic({
        ...state,
        status: "active",
        tasks: { T1: writeTask(mode) },
      });
    });
    return { engine, run, repoRoot, store, verifier, mode };
  }

  async function saveScopedPass(
    rig: Awaited<ReturnType<typeof setup>>,
    scope: FinalReviewScope,
  ): Promise<RunState> {
    const current = await rig.store.loadSnapshot(rig.run.runId);
    expect(current).not.toBeNull();
    const target = await computeFinalReviewTarget(rig.verifier, current!, scope);
    let saved: RunState | null = null;
    await rig.store.withRunLock(rig.run.runId, async () => {
      const state = (await rig.store.loadSnapshot(rig.run.runId))!;
      saved = {
        ...state,
        tasks: {
          ...state.tasks,
          "R-final": passedFinalReview(scope, target.head, target.treeHash),
        },
      };
      await rig.store.saveSnapshotAtomic(saved);
    });
    return saved!;
  }

  async function dispatchScopedReview(
    rig: Awaited<ReturnType<typeof setup>>,
    scope: FinalReviewScope,
  ) {
    const added = await routeCaptainTool(
      rig.engine,
      "orch_tasks",
      {
        action: "add",
        runId: rig.run.runId,
        tasks: [{
          id: "R-scoped",
          grade: "contract",
          kind: "review",
          title: `${scope} full-scope review`,
          objective: "Independently review the entire settled changeset",
          role: "reviewer",
          isolation: "read-only",
          reviewScope: scope,
        }],
      },
      CAPTAIN_REF,
    );
    expect(added.isError, JSON.stringify(resultData(added))).toBeFalsy();
    const state = await rig.store.loadSnapshot(rig.run.runId);
    const task = state?.tasks["R-scoped"];
    const lease = task?.activeAttemptId ? state?.leases[task.activeAttemptId] : undefined;
    expect(task?.status).toBe("doing");
    expect(task?.reviewedTaskId).toBeUndefined();
    expect(task?.reviewScope).toBe(scope);
    expect(task?.reviewTargetHead).toBeTruthy();
    expect(lease?.status).toBe("active");
    expect(lease?.agentRef).toBeDefined();
    return { task: task!, lease: lease! };
  }

  async function closeRun(rig: Awaited<ReturnType<typeof setup>>) {
    return routeCaptainTool(
      rig.engine,
      "orch_run",
      {
        action: "close",
        runId: rig.run.runId,
        confirmDisband: true,
        reason: "test final review close gate",
      },
      CAPTAIN_REF,
    );
  }

  it("orch_run(close) rejects a missing L2 scoped review and accepts the current scoped pass", async () => {
    const rig = await setup("team");

    const missing = await closeRun(rig);
    expect(missing.isError).toBe(true);
    expect(resultData(missing)).toMatchObject({
      code: "ERR_REVIEW_GATE_PENDING",
      details: { reason: "final_review_required", scope: "run" },
    });
    expect((await rig.store.loadSnapshot(rig.run.runId))?.status).toBe("active");

    await saveScopedPass(rig, "run");
    const closed = await closeRun(rig);
    expect(closed.isError, JSON.stringify(resultData(closed))).toBeFalsy();
    expect(resultData(closed)).toMatchObject({ status: "closed" });
    expect((await rig.store.loadSnapshot(rig.run.runId))?.status).toBe("closed");
  });

  it("orch_run(close) rejects a stale scoped pass after the working tree changes", async () => {
    const rig = await setup("team");
    await saveScopedPass(rig, "run");

    await fs.writeFile(
      path.join(rig.repoRoot, "src", "after-review.txt"),
      "Changed after the run scope pass\n",
      "utf8",
    );
    const blocked = await closeRun(rig);
    expect(blocked.isError).toBe(true);
    expect(resultData(blocked)).toMatchObject({
      code: "ERR_REVIEW_GATE_PENDING",
      details: { reason: "final_review_stale_or_not_passed", scope: "run" },
    });
    expect((await rig.store.loadSnapshot(rig.run.runId))?.status).toBe("active");
  });

  it.each([
    { mode: "team" as const, scope: "run" as const },
    { mode: "contract" as const, scope: "delivery" as const },
  ])("handleVerdict accepts a $scope scoped pass without reviewedTaskId and never enqueues merge", async ({ mode, scope }) => {
    const rig = await setup(mode);
    const { task, lease } = await dispatchScopedReview(rig, scope);

    const verdict = await routeMemberTool(
      rig.engine,
      "member_verdict",
      {
        runId: rig.run.runId,
        taskId: task.id,
        attemptId: lease.attemptId,
        verdict: "pass",
        summary: "Scoped command approved",
        findings: [],
      },
      lease.agentRef,
    );
    expect(verdict.isError, JSON.stringify(resultData(verdict))).toBeFalsy();
    expect(resultData(verdict)).toMatchObject({
      reviewScope: scope,
      reviewTargetHead: task.reviewTargetHead,
      mergeEnqueued: false,
    });
    const current = await rig.store.loadSnapshot(rig.run.runId);
    expect(current?.tasks[task.id]?.reviewedTaskId).toBeUndefined();
    expect(current?.tasks[task.id]?.status).toBe("done");
    expect(current?.tasks[task.id]?.verdict?.verdict).toBe("pass");
    expect(current?.mergeQueue).toEqual([]);
  });

  it.each([
    { mode: "team" as const, scope: "run" as const },
    { mode: "contract" as const, scope: "delivery" as const },
  ])("a $scope needs_revision verdict leaves the final gate blocked", async ({ mode, scope }) => {
    const rig = await setup(mode);
    const { task, lease } = await dispatchScopedReview(rig, scope);
    const verdict = await routeMemberTool(
      rig.engine,
      "member_verdict",
      {
        runId: rig.run.runId,
        taskId: task.id,
        attemptId: lease.attemptId,
        verdict: "needs_revision",
        summary: "The candidate still needs changes",
        findings: [],
      },
      lease.agentRef,
    );
    expect(verdict.isError, JSON.stringify(resultData(verdict))).toBeFalsy();
    const current = await rig.store.loadSnapshot(rig.run.runId);
    expect(current?.mergeQueue).toEqual([]);
    expect(current?.tasks[task.id]?.verdict?.verdict).toBe("needs_revision");
    const target = await computeFinalReviewTarget(rig.verifier, current!, scope);
    const blocker = inspectFinalReviewGate({
      state: current!,
      scope,
      targetHead: target.head,
      targetTreeHash: target.treeHash,
    });
    expect(blocker).toMatchObject({
      code: "ERR_REVIEW_GATE_PENDING",
      details: {
        reason: "final_review_stale_or_not_passed",
        latestReviewTaskId: task.id,
      },
    });
  });

  it.each([
    { mode: "team" as const, scope: "run" as const },
    { mode: "contract" as const, scope: "delivery" as const },
  ])("completeRun enforces final review gate while closeRunFromUi/abortOrCloseRun always unlocks $mode unconditionally", async ({ mode, scope }) => {
    const rig = await setup(mode);

    // Normal completion path strictly enforces the final review gate.
    const blockedComplete = await rig.engine.completeRun(rig.run.runId, {
      reason: "captain_complete_probe",
    });
    expect(blockedComplete.ok).toBe(false);
    expect(blockedComplete.code).toBe("ERR_REVIEW_GATE_PENDING");
    expect((await rig.store.loadSnapshot(rig.run.runId))?.status).toBe("active");

    // Human UI close unconditionally bypasses business review gates and releases the workspace slot.
    const humanClose = await rig.engine.closeRunFromUi(rig.run.runId, {
      reason: "ui_close_probe",
    });
    expect(humanClose.ok).toBe(true);
    expect(humanClose.state?.status).toBe("closed");
    const closedSnap = await rig.store.loadSnapshot(rig.run.runId);
    expect(closedSnap?.status).toBe("closed");
    expect(closedSnap?.closeReason).toBe("ui_close_probe");
    expect(Object.values(closedSnap?.members ?? {}).every((m) => m.state === "retired")).toBe(true);

    // Force close transitions to terminal "aborted" state even without review pass.
    const rigForce = await setup(mode);
    const forced = await rigForce.engine.abortOrCloseRun(rigForce.run.runId, {
      reason: "ui_force_close",
      force: true,
    });
    expect(forced.ok).toBe(true);
    expect(forced.forced).toBe(true);
    expect(forced.state?.status).toBe("aborted");

    // Separate run that passed full review completes cleanly via completeRun.
    const rigPassed = await setup(mode);
    await saveScopedPass(rigPassed, scope);
    const normalComplete = await rigPassed.engine.completeRun(rigPassed.run.runId, {
      reason: "ui_normal_complete",
    });
    expect(normalComplete.ok).toBe(true);
    expect(normalComplete.state?.status).toBe("closed");
  });

  it("abortOrCloseRun allows closing L3 even when integration branch is missing", async () => {
    const rig = await setup("contract");
    await rig.verifier.git.run(rig.repoRoot, ["branch", "-D", rig.run.integrationBranch]);

    // completeRun fails because target branch is missing
    const blocked = await rig.engine.completeRun(rig.run.runId);
    expect(blocked.ok).toBe(false);
    expect(blocked.code).toBe("ERR_REVIEW_GATE_PENDING");

    // Human close unconditionally unlocks without needing the branch to exist
    const closed = await rig.engine.closeRunFromUi(rig.run.runId, { force: true });
    expect(closed.ok).toBe(true);
    expect(closed.forced).toBe(true);
    expect(closed.state?.status).toBe("aborted");
  });
});
