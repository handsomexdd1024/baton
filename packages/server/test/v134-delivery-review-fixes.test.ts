import { execFile as execFileCb } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FsStore, addTasksToRun } from "@baton/core";
import {
  GitExec,
  KernelVerifier,
  MergeQueue,
  WorktreeManager,
} from "@baton/isolation";
import {
  type AgentRef,
  type MergeQueueEntry,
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
  makeTaskInput,
  makeTopology,
} from "../../core/test/fixtures.js";

const execFile = promisify(execFileCb);
const NOW = 1_735_900_000_000;

const CAPTAIN_REF: AgentRef = {
  hostId: "local",
  workspaceId: "ws-v134-delivery",
  agentId: "captain-1",
};

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFile("git", args, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
  });
  return stdout.trim();
}

async function makeRepo(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "baton-v134-delivery-"));
  await git(dir, ["init", "-b", "main"]);
  await git(dir, ["config", "user.name", "V134 Test"]);
  await git(dir, ["config", "user.email", "v134@orchestrator.local"]);
  await git(dir, ["config", "commit.gpgsign", "false"]);
  await fs.mkdir(path.join(dir, "src"), { recursive: true });
  await fs.writeFile(path.join(dir, "src", "app.ts"), "export const value = 1;\n", "utf8");
  await git(dir, ["add", "-A"]);
  await git(dir, ["commit", "-m", "initial"]);
  return dir;
}

function evidenceFor(
  task: TaskContract,
  attemptId: string,
  baseCommit: string,
  resultTreeHash: string,
): NonNullable<TaskContract["evidence"]> {
  return {
    kind: "git-diff",
    attemptId,
    baseCommit,
    resultTreeHash,
    actualChangedPaths: ["src/feature.ts"],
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
    verifiedAt: NOW,
  };
}

function queueEntry(
  overrides: Partial<MergeQueueEntry> & { id: string; taskId: string },
): MergeQueueEntry {
  return {
    id: overrides.id,
    taskId: overrides.taskId,
    attemptId: overrides.attemptId ?? "att-default",
    branchName: overrides.branchName ?? "orch/test/branch",
    resultTreeHash: overrides.resultTreeHash ?? "a".repeat(40),
    mergeAfter: overrides.mergeAfter ?? [],
    status: overrides.status ?? "queued",
    conflictFiles: overrides.conflictFiles ?? [],
    enqueuedAt: overrides.enqueuedAt ?? NOW,
    updatedAt: overrides.updatedAt ?? NOW,
    ...overrides,
  };
}

function resultData(result: {
  data?: Record<string, unknown>;
  text: string;
}): Record<string, unknown> {
  return result.data ?? (JSON.parse(result.text) as Record<string, unknown>);
}

describe("v1.3.4 detached delivery review checkout fixes", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  async function setup() {
    const repoRoot = await makeRepo();
    const store = new FsStore(path.join(repoRoot, ".orchestrator", "runs"));
    const gitExec = new GitExec();
    const worktrees = new WorktreeManager(gitExec, repoRoot);
    const verifier = new KernelVerifier(gitExec);
    const mergeQueue = new MergeQueue(gitExec, worktrees, repoRoot);
    const driver = new MockHostDriver({ now: () => NOW });
    const topology = makeTopology();
    let clock = 1_735_900_100_000;
    const engine = new OrchestratorEngine({
      store,
      driver,
      worktrees,
      verifier,
      mergeQueue,
      sweepIntervalMs: 0,
      captainDebounceMs: 60_000,
      now: () => (clock += 5),
      loadTeams: async () => ({ "default-dev": topology }),
    });
    const run = await engine.createRun({
      repoRoot,
      baseBranch: "main",
      teamName: "default-dev",
      mode: "contract",
      gate: "auto",
      language: "en",
      captainRef: CAPTAIN_REF,
      testAuthorExempt: true,
      integrationSmokeCommands: [],
    });
    await store.saveSnapshotAtomic({
      ...(await store.loadSnapshot(run.runId))!,
      status: "active",
    });
    cleanups.push(async () => {
      await engine.stop();
      await fs.rm(repoRoot, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 30,
      });
    });
    return {
      repoRoot,
      store,
      gitExec,
      worktrees,
      verifier,
      mergeQueue,
      driver,
      engine,
      topology,
      run,
    };
  }

  async function seedTasks(
    rig: Awaited<ReturnType<typeof setup>>,
    inputs: Parameters<typeof addTasksToRun>[1],
  ): Promise<RunState> {
    let addedState: RunState | null = null;
    await rig.store.withRunLock(rig.run.runId, async () => {
      const state = (await rig.store.loadSnapshot(rig.run.runId))!;
      const added = addTasksToRun(state, inputs, rig.engine.now());
      expect(added.ok, added.ok ? undefined : added.error.message).toBe(true);
      if (!added.ok) return;
      addedState = added.value.state;
      await rig.engine.persistAndEmit(added.value.state, added.value.events);
    });
    return addedState!;
  }

  async function prepareMergedFeature(rig: Awaited<ReturnType<typeof setup>>) {
    const baseCommit = await git(rig.repoRoot, ["rev-parse", "main"]);
    await seedTasks(rig, [
      makeTaskInput({
        id: "T1",
        title: "Merged implementation",
        role: "engineer",
        isolation: "worktree",
        inScope: ["src/**"],
        verifyCommands: [],
        reviewQuorum: 0,
      }),
    ]);
    const seeded = (await rig.store.loadSnapshot(rig.run.runId))!;
    const t1 = seeded.tasks.T1!;
    const ws = await rig.worktrees.provisionWorkspace(rig.run.runId, t1);
    expect(ws.worktreePath).toBeTruthy();
    const taskWorktreePath = ws.worktreePath!;
    await fs.writeFile(
      path.join(taskWorktreePath, "src", "feature.ts"),
      "export const mergedFeature = true;\n",
      "utf8",
    );
    await git(taskWorktreePath, ["add", "-A"]);
    await git(taskWorktreePath, ["commit", "-m", "merged feature"]);
    const featureCommit = await git(taskWorktreePath, ["rev-parse", "HEAD"]);
    const resultTreeHash = await git(taskWorktreePath, [
      "rev-parse",
      `${featureCommit}^{tree}`,
    ]);

    const integrationBranch = rig.run.integrationBranch;
    await git(rig.repoRoot, ["checkout", integrationBranch]);
    await git(rig.repoRoot, ["merge", "--ff-only", featureCommit]);
    await git(rig.repoRoot, ["checkout", "main"]);
    // The original task worktree and branch are deleted after integration.
    await rig.worktrees.removeTaskWorktree(rig.run.runId, "T1");
    expect(existsSync(taskWorktreePath)).toBe(false);

    const integrationCommit = await git(rig.repoRoot, [
      "rev-parse",
      integrationBranch,
    ]);
    expect(await git(rig.repoRoot, ["rev-parse", "main"])).toBe(baseCommit);
    expect(existsSync(path.join(rig.repoRoot, "src", "feature.ts"))).toBe(false);
    expect(
      await git(rig.repoRoot, ["show", `${integrationBranch}:src/feature.ts`]),
    ).toContain("mergedFeature");

    const current = (await rig.store.loadSnapshot(rig.run.runId))!;
    const t1Task = current.tasks.T1!;
    await rig.store.saveSnapshotAtomic({
      ...current,
      tasks: {
        ...current.tasks,
        T1: {
          ...t1Task,
          status: "done",
          activeAttemptId: null,
          evidence: evidenceFor(t1Task, "att-T1", baseCommit, resultTreeHash),
        },
      },
      mergeQueue: [
        queueEntry({
          id: "mq-T1",
          taskId: "T1",
          attemptId: "att-T1",
          branchName: `orch/${rig.run.runId}/T1`,
          resultTreeHash,
          status: "merged",
          integrationCommit,
        }),
      ],
    });
    return {
      baseCommit,
      integrationBranch,
      integrationCommit,
      resultTreeHash,
      taskWorktreePath,
    };
  }

  async function addDeliveryReview(
    rig: Awaited<ReturnType<typeof setup>>,
    taskId: string,
    opts: { reviewedTaskId?: string } = {},
  ) {
    const callsBefore = rig.driver.calls.length;
    const added = await routeCaptainTool(
      rig.engine,
      "orch_tasks",
      {
        action: "add",
        runId: rig.run.runId,
        tasks: [
          {
            id: taskId,
            grade: "contract",
            kind: "review",
            title: `Delivery review ${taskId}`,
            objective: "Independently review the delivery candidate",
            role: "reviewer",
            isolation: "read-only",
            reviewScope: "delivery",
            ...(opts.reviewedTaskId !== undefined
              ? { reviewedTaskId: opts.reviewedTaskId }
              : {}),
          },
        ],
      },
      CAPTAIN_REF,
    );
    expect(added.isError, added.text).toBeFalsy();
    const spawn = rig.driver.calls
      .slice(callsBefore)
      .find((call) => call.method === "spawnAgent");
    const state = (await rig.store.loadSnapshot(rig.run.runId))!;
    const task = state.tasks[taskId]!;
    const lease = task.activeAttemptId
      ? state.leases[task.activeAttemptId]
      : undefined;
    return { task, lease, spawn, state };
  }

  function reviewWorktreePath(
    rig: Awaited<ReturnType<typeof setup>>,
    taskId: string,
  ): string {
    return path.join(
      rig.repoRoot,
      ".orchestrator",
      "wt",
      rig.run.runId,
      `_review-${taskId}`,
    );
  }

  function assertDetachedDeliveryDispatch(
    rig: Awaited<ReturnType<typeof setup>>,
    merged: Awaited<ReturnType<typeof prepareMergedFeature>>,
    dispatched: Awaited<ReturnType<typeof addDeliveryReview>>,
    taskId: string,
    opts: { reviewedTaskId?: string } = {},
  ): void {
    const expectedPath = reviewWorktreePath(rig, taskId);
    expect(dispatched.task.status).toBe("doing");
    expect(dispatched.task.reviewScope).toBe("delivery");
    expect(dispatched.task.reviewTargetHead).toBe(merged.integrationCommit);
    expect(dispatched.lease?.status).toBe("active");
    expect(dispatched.lease?.worktreePath).toBe(expectedPath);
    expect(dispatched.lease?.agentRef).toBeDefined();
    expect(dispatched.spawn).toBeDefined();
    if (dispatched.spawn?.method !== "spawnAgent") return;
    expect(path.resolve(dispatched.spawn.spec.cwd)).toBe(
      path.resolve(expectedPath),
    );
    const prompt = dispatched.spawn.spec.initialPrompt;
    expect(prompt).toContain("<review_target>");
    expect(prompt).toContain("<reviewScope>delivery</reviewScope>");
    expect(prompt).toContain(
      `<worktreePath>${expectedPath}</worktreePath>`,
    );
    expect(prompt).toContain(
      `<mergedCommit>${merged.integrationCommit}</mergedCommit>`,
    );
    expect(prompt).toContain(
      `<integrationBranch>${merged.integrationBranch}</integrationBranch>`,
    );
    expect(prompt).toContain("read-only detached snapshot");
    if (opts.reviewedTaskId !== undefined) {
      expect(prompt).toContain(
        `<reviewedTaskId>${opts.reviewedTaskId}</reviewedTaskId>`,
      );
    } else {
      expect(prompt).not.toContain("<reviewedTaskId>");
    }
    expect(existsSync(expectedPath)).toBe(true);
  }

  it.each([
    { label: "without reviewedTaskId", reviewedTaskId: undefined },
    {
      label: "with reviewedTaskId pointing at a deleted task worktree",
      reviewedTaskId: "T1",
    },
  ])(
    "provisions a read-only detached delivery review worktree $label",
    async ({ reviewedTaskId }) => {
      const rig = await setup();
      vi.spyOn(rig.engine, "requestAdvance").mockImplementation(() => undefined);
      const merged = await prepareMergedFeature(rig);
      const dispatched = await addDeliveryReview(rig, "review-delivery", {
        ...(reviewedTaskId !== undefined ? { reviewedTaskId } : {}),
      });
      assertDetachedDeliveryDispatch(rig, merged, dispatched, "review-delivery", {
        ...(reviewedTaskId !== undefined ? { reviewedTaskId } : {}),
      });
      const expectedPath = reviewWorktreePath(rig, "review-delivery");
      expect(
        await fs.readFile(path.join(expectedPath, "src", "feature.ts"), "utf8"),
      ).toContain("mergedFeature");
      // The main checkout stays untouched while the detached snapshot carries
      // the integrated change.
      expect(await git(rig.repoRoot, ["rev-parse", "main"])).toBe(
        merged.baseCommit,
      );
      expect(existsSync(path.join(rig.repoRoot, "src", "feature.ts"))).toBe(
        false,
      );
    },
  );

  it("blocks delivery after needs_revision and accepts delivery once a sequential same-role pass from a fresh reviewer instance supersedes it", async () => {
    const rig = await setup();
    vi.spyOn(rig.engine, "requestAdvance").mockImplementation(() => undefined);
    const merged = await prepareMergedFeature(rig);

    const first = await addDeliveryReview(rig, "R1");
    assertDetachedDeliveryDispatch(rig, merged, first, "R1");
    const firstPath = reviewWorktreePath(rig, "R1");
    expect(existsSync(firstPath)).toBe(true);

    const firstVerdict = await routeMemberTool(
      rig.engine,
      "member_verdict",
      {
        runId: rig.run.runId,
        taskId: "R1",
        attemptId: first.lease!.attemptId,
        verdict: "needs_revision",
        summary: "The delivery candidate still needs revision",
        findings: [],
      },
      first.lease!.agentRef,
    );
    expect(firstVerdict.isError, firstVerdict.text).toBeFalsy();
    expect(existsSync(firstPath)).toBe(false);

    const blocked = await routeCaptainTool(
      rig.engine,
      "orch_merge",
      {
        action: "deliver",
        runId: rig.run.runId,
        skipFullVerify: true,
        skipReason: "test delivery review gate",
      },
      CAPTAIN_REF,
    );
    expect(blocked.isError).toBe(true);
    expect(resultData(blocked)).toMatchObject({
      code: "ERR_REVIEW_GATE_PENDING",
      details: {
        rejectedOrNeedsRevisionCount: 1,
        blockingReviewTaskIds: ["R1"],
      },
    });
    expect(await git(rig.repoRoot, ["rev-parse", "main"])).toBe(
      merged.baseCommit,
    );

    const callsBeforeSecond = rig.driver.calls.length;
    const second = await addDeliveryReview(rig, "R2");
    assertDetachedDeliveryDispatch(rig, merged, second, "R2");
    expect(second.spawn).toBeDefined();
    expect(rig.driver.calls.slice(callsBeforeSecond).some(
      (call) => call.method === "spawnAgent",
    )).toBe(true);
    expect(second.lease!.agentRef).not.toEqual(first.lease!.agentRef);
    const secondPath = reviewWorktreePath(rig, "R2");
    expect(existsSync(secondPath)).toBe(true);

    const secondVerdict = await routeMemberTool(
      rig.engine,
      "member_verdict",
      {
        runId: rig.run.runId,
        taskId: "R2",
        attemptId: second.lease!.attemptId,
        verdict: "pass",
        summary: "Sequential same-role re-review passed on the same delivery target",
        findings: [],
      },
      second.lease!.agentRef,
    );
    expect(secondVerdict.isError, secondVerdict.text).toBeFalsy();
    expect(existsSync(secondPath)).toBe(false);

    const delivered = await routeCaptainTool(
      rig.engine,
      "orch_merge",
      {
        action: "deliver",
        runId: rig.run.runId,
        skipFullVerify: true,
        skipReason: "test delivery review gate",
      },
      CAPTAIN_REF,
    );
    expect(delivered.isError, delivered.text).toBeFalsy();
    expect(
      await git(rig.repoRoot, ["show", "main:src/feature.ts"]),
    ).toContain("mergedFeature");
  });

  it("cleans up detached delivery review worktrees on cancel, run close, and dispatch failure", async () => {
    const rig = await setup();
    vi.spyOn(rig.engine, "requestAdvance").mockImplementation(() => undefined);
    const merged = await prepareMergedFeature(rig);

    const cancelled = await addDeliveryReview(rig, "R-cancel");
    const cancelPath = reviewWorktreePath(rig, "R-cancel");
    expect(existsSync(cancelPath)).toBe(true);
    const cancelResult = await routeCaptainTool(
      rig.engine,
      "orch_tasks",
      {
        action: "cancel",
        runId: rig.run.runId,
        taskId: "R-cancel",
        reason: "cancel detached delivery review",
      },
      CAPTAIN_REF,
    );
    expect(cancelResult.isError, cancelResult.text).toBeFalsy();
    expect(existsSync(cancelPath)).toBe(false);
    expect(cancelled.task.status).toBe("doing");

    const closing = await addDeliveryReview(rig, "R-close");
    const closePath = reviewWorktreePath(rig, "R-close");
    expect(existsSync(closePath)).toBe(true);
    const closed = await rig.engine.closeRunFromUi(rig.run.runId, {
      reason: "test close cleans detached delivery review",
      status: "closed",
    });
    expect(closed.ok, closed.message).toBe(true);
    expect(existsSync(closePath)).toBe(false);
    expect(closing.task.status).toBe("doing");

    // Dispatch failure cleanup: a spawn error after provisioning must remove
    // the detached checkout instead of leaking it.
    const rigFailure = await setup();
    vi.spyOn(rigFailure.engine, "requestAdvance").mockImplementation(
      () => undefined,
    );
    await prepareMergedFeature(rigFailure);
    vi.spyOn(rigFailure.driver, "spawnAgent").mockRejectedValueOnce(
      new Error("spawn boom"),
    );
    const failed = await routeCaptainTool(
      rigFailure.engine,
      "orch_tasks",
      {
        action: "add",
        runId: rigFailure.run.runId,
        tasks: [
          {
            id: "R-fail",
            grade: "contract",
            kind: "review",
            title: "Delivery review that fails to spawn",
            objective: "Exercise dispatch failure cleanup",
            role: "reviewer",
            isolation: "read-only",
            reviewScope: "delivery",
          },
        ],
      },
      CAPTAIN_REF,
    );
    // The add mutation itself succeeds; dispatch failure is handled internally.
    expect(failed.isError, failed.text).toBeFalsy();
    expect(existsSync(reviewWorktreePath(rigFailure, "R-fail"))).toBe(false);
  });
});
