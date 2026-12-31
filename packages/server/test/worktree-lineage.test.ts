import { execFile as execFileCb } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FsStore,
  addTasksToRun,
  applyReviewVerdict,
  reconcileColdBoot,
  resumePausedRun,
  revokeActiveLease,
} from "@baton/core";
import {
  GitExec,
  KernelVerifier,
  MergeQueue,
  WorktreeManager,
} from "@baton/isolation";
import type {
  AgentRef,
  TaskContract,
  TeamTopology,
} from "@baton/protocol";
import {
  MockHostDriver,
  OrchestratorEngine,
  dispatchReadyTasks,
  processMergeQueueForRun,
  resolveTaskLineageRoot,
  verifyAndCompleteTask,
} from "@baton/server";
import {
  makeTaskInput,
  makeTeamRole,
  makeTopology,
} from "../../core/test/fixtures.js";

const execFile = promisify(execFileCb);

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFile("git", args, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
  });
  return stdout.trim();
}

async function revParseOrNull(cwd: string, spec: string): Promise<string | null> {
  try {
    const out = await runGit(cwd, ["rev-parse", "--verify", "--quiet", `${spec}^{commit}`]);
    return out || null;
  } catch {
    return null;
  }
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.lstat(target);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

async function createTempRepo(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  await runGit(dir, ["init", "-b", "main"]);
  await runGit(dir, ["config", "user.name", "Lineage Test"]);
  await runGit(dir, ["config", "user.email", "lineage@orchestrator.local"]);
  await runGit(dir, ["config", "commit.gpgsign", "false"]);
  await fs.mkdir(path.join(dir, "src"), { recursive: true });
  await fs.writeFile(path.join(dir, "README.md"), "# Lineage Test\n", "utf8");
  await fs.writeFile(path.join(dir, "src", "app.ts"), "export const v = 1;\n", "utf8");
  await fs.writeFile(path.join(dir, "src", "other.ts"), "export const o = 1;\n", "utf8");
  await runGit(dir, ["add", "-A"]);
  await runGit(dir, ["commit", "-m", "initial commit"]);
  return dir;
}

function makeFlatContractTeamTopology(): TeamTopology {
  const base = makeTopology();
  return makeTopology({
    ...base,
    defaultMode: "contract",
    maxActiveMembers: 10,
    roles: [
      ...base.roles,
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
          whenToUse: "Independent review.",
        }),
      ),
    ],
  });
}

function makeTaskContract(overrides: Partial<TaskContract> & { id: string }): TaskContract {
  const now = 1_700_000_000_000;
  return {
    grade: "contract",
    kind: "implementation",
    title: overrides.id,
    objective: "test",
    role: "engineer-1",
    after: [],
    inScope: ["src/**"],
    outOfScope: [],
    acceptance: ["ok"],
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

const CAPTAIN_REF: AgentRef = {
  hostId: "local",
  workspaceId: "ws-lineage",
  agentId: "ag-cap-lineage",
};

describe("resolveTaskLineageRoot", () => {
  it("prefers explicit rootTaskId over review chain and suffix", () => {
    const t0 = makeTaskContract({ id: "root-0" });
    const t1 = {
      ...makeTaskContract({ id: "T1-repair-r1", kind: "repair", after: ["R1"] }),
      rootTaskId: "explicit-root",
    } as TaskContract;
    const r1 = makeTaskContract({ id: "R1", kind: "review", reviewedTaskId: "root-0" });
    expect(resolveTaskLineageRoot({ "root-0": t0, R1: r1, "T1-repair-r1": t1 }, t1)).toBe(
      "explicit-root",
    );
  });

  it("walks repair -> after review -> reviewedTaskId chains across multiple rounds and non-standard ids", () => {
    const tasks: Record<string, TaskContract> = {
      T1: makeTaskContract({ id: "T1" }),
      R1: makeTaskContract({ id: "R1", kind: "review", reviewedTaskId: "T1", after: ["T1"] }),
      "T1-repair-r1-2": makeTaskContract({ id: "T1-repair-r1-2", kind: "repair", after: ["R1"] }),
      "T1-rereview-r1": makeTaskContract({
        id: "T1-rereview-r1",
        kind: "review",
        reviewedTaskId: "T1-repair-r1-2",
        after: ["T1-repair-r1-2"],
      }),
      "T1-repair-r1-repair-r2": makeTaskContract({
        id: "T1-repair-r1-repair-r2",
        kind: "repair",
        after: ["T1-rereview-r1"],
      }),
    };
    expect(resolveTaskLineageRoot(tasks, tasks["T1"]!)).toBe("T1");
    expect(resolveTaskLineageRoot(tasks, tasks["T1-repair-r1-2"]!)).toBe("T1");
    expect(resolveTaskLineageRoot(tasks, tasks["T1-repair-r1-repair-r2"]!)).toBe("T1");
  });

  it("falls back to stripping -repair-rN suffixes when review edges or intermediate tasks are absent", () => {
    const t1 = makeTaskContract({ id: "feat-x" });
    const r2 = makeTaskContract({ id: "feat-x-repair-r1-repair-r2", kind: "repair" });
    expect(resolveTaskLineageRoot({ "feat-x": t1, [r2.id]: r2 }, r2)).toBe("feat-x");
    expect(resolveTaskLineageRoot({ [r2.id]: r2 }, r2)).toBe("feat-x");
  });

  it("terminates safely on cyclic review graphs and leaves non-repair tasks on their own id", () => {
    const tasks: Record<string, TaskContract> = {
      a: makeTaskContract({ id: "a", kind: "repair", after: ["ra"] }),
      b: makeTaskContract({ id: "b", kind: "repair", after: ["rb"] }),
      ra: makeTaskContract({ id: "ra", kind: "review", reviewedTaskId: "b" }),
      rb: makeTaskContract({ id: "rb", kind: "review", reviewedTaskId: "a" }),
      "auth-repair-r1": makeTaskContract({ id: "auth-repair-r1", kind: "implementation" }),
    };
    expect(resolveTaskLineageRoot(tasks, tasks["a"]!)).toBe("b");
    expect(resolveTaskLineageRoot(tasks, tasks["auth-repair-r1"]!)).toBe("auth-repair-r1");
  });
});

describe("engine-dispatch worktree lineage continuity & rollback refs", () => {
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

  async function setupEngine() {
    const repoRoot = await createTempRepo("dpo-wt-lineage-");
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
      loadTeams: async () => ({ "default-dev": makeFlatContractTeamTopology() }),
    });
    engines.push(engine);
    await engine.start();
    return { repoRoot, store, git, worktrees, verifier, mergeQueue, driver, engine };
  }

  it("shares one worktree and branch across T1 -> repair-r1 -> repair-r2, cleans stale locks, writes rollback refs, and merges cleanly", async () => {
    const { repoRoot, store, driver, engine, worktrees, mergeQueue } = await setupEngine();
    const run = await engine.createRun({
      runId: "run-lin-e2e",
      repoRoot,
      teamName: "default-dev",
      mode: "contract",
      captainRef: CAPTAIN_REF,
      testAuthorExempt: true,
    });
    const baseCommit = await runGit(repoRoot, ["rev-parse", "HEAD"]);

    await store.withRunLock(run.runId, async () => {
      const snap = (await store.loadSnapshot(run.runId))!;
      const added = addTasksToRun(
        { ...snap, status: "active" },
        [
          makeTaskInput({
            id: "T1",
            title: "Implement feature",
            reviewQuorum: 1,
            role: "engineer-1",
            kind: "implementation",
            grade: "contract",
            isolation: "worktree",
            inScope: ["src/**"],
            verifyCommands: [],
            maxRepairRounds: 3,
          }),
          makeTaskInput({
            id: "R1",
            title: "Review T1",
            role: "reviewer-1",
            kind: "review",
            grade: "contract",
            isolation: "read-only",
            reviewedTaskId: "T1",
            after: ["T1"],
            inScope: [],
            verifyCommands: [],
          }),
        ],
        engine.now(),
      );
      expect(added.ok).toBe(true);
      if (!added.ok) return;
      await engine.persistAndEmit(added.value.state, added.value.events);
    });

    // 1. Dispatch T1 and complete it with v=2.
    await dispatchReadyTasks(engine, run.runId);
    const snap1 = (await store.loadSnapshot(run.runId))!;
    const t1Attempt = snap1.tasks["T1"]!.activeAttemptId!;
    const t1Lease = snap1.leases[t1Attempt]!;
    const expectedWt = path.join(repoRoot, ".orchestrator", "wt", run.runId, "T1");
    expect(t1Lease.worktreePath).toBe(expectedWt);
    expect(t1Lease.branchName).toBe(`orch/${run.runId}/T1`);
    expect(t1Lease.baseCommit).toBe(baseCommit);

    await fs.writeFile(path.join(expectedWt, "src", "app.ts"), "export const v = 2;\n", "utf8");
    const done1 = await verifyAndCompleteTask(engine, {
      runId: run.runId,
      taskId: "T1",
      attemptId: t1Attempt,
      summary: "Initial implementation v2",
    });
    expect(done1.ok).toBe(true);
    if (done1.ok) expect(done1.enqueuedMerge).toBe(false);
    driver.emitTurnFinished(t1Lease.agentRef);
    const commit1 = await runGit(expectedWt, ["rev-parse", "HEAD"]);

    // 2. Dispatch R1 and submit needs_revision -> spawns T1-repair-r1 + T1-rereview-r1.
    await dispatchReadyTasks(engine, run.runId);
    const snapR1 = (await store.loadSnapshot(run.runId))!;
    const r1Attempt = snapR1.tasks["R1"]!.activeAttemptId!;
    const r1Lease = snapR1.leases[r1Attempt]!;
    let repair1Id = "";
    let rr1Id = "";
    await store.withRunLock(run.runId, async () => {
      const cur = (await store.loadSnapshot(run.runId))!;
      const rev = applyReviewVerdict(
        cur,
        "R1",
        {
          verdict: "needs_revision",
          verdictStartTreeHash: cur.tasks["T1"]!.evidence!.kind === "git-diff"
            ? cur.tasks["T1"]!.evidence!.resultTreeHash
            : null,
          reviewerRef: r1Lease.agentRef,
          reviewerRole: "reviewer-1",
          findings: [
            {
              id: "F1",
              severity: "high",
              file: "src/app.ts",
              problem: "Value should be 3",
              requiredFix: "Update to v = 3",
            },
          ],
          summary: "Needs v = 3",
          submittedAt: engine.now(),
        },
        engine.now(),
      );
      expect(rev.ok).toBe(true);
      if (!rev.ok) return;
      repair1Id = rev.value.spawnedRepairId!;
      rr1Id = rev.value.spawnedRereviewId!;
      await engine.persistAndEmit(rev.value.state, rev.value.events);
      engine.releaseLeaseRole(r1Attempt);
    });
    driver.emitTurnFinished(r1Lease.agentRef);

    // Inject a stale index.lock into T1's worktree gitdir before repair-r1 takes over.
    const dotGit = await fs.readFile(path.join(expectedWt, ".git"), "utf8");
    const rawGitDir = /^gitdir:\s*(.+?)\s*$/m.exec(dotGit)![1]!;
    const wtGitDir = path.isAbsolute(rawGitDir) ? rawGitDir : path.resolve(expectedWt, rawGitDir);
    const staleIndexLock = path.join(wtGitDir, "index.lock");
    await fs.writeFile(staleIndexLock, "", "utf8");
    const staleDate = new Date(Date.now() - 60_000);
    await fs.utimes(staleIndexLock, staleDate, staleDate);

    // 3. Dispatch T1-repair-r1 -> reuses T1 worktree/branch, cleans lock, writes attempt-2 rollback ref.
    await dispatchReadyTasks(engine, run.runId);
    const snapRep1 = (await store.loadSnapshot(run.runId))!;
    expect(repair1Id).toBe("T1-repair-r1");
    const rep1Attempt = snapRep1.tasks[repair1Id]!.activeAttemptId!;
    const rep1Lease = snapRep1.leases[rep1Attempt]!;
    expect(rep1Lease.worktreePath).toBe(expectedWt);
    expect(rep1Lease.branchName).toBe(`orch/${run.runId}/T1`);
    expect(rep1Lease.baseCommit).toBe(baseCommit);
    expect(await pathExists(staleIndexLock)).toBe(false);
    expect(await revParseOrNull(repoRoot, `refs/orch/${run.runId}/T1/attempt-2`)).toBe(commit1);
    expect(await fs.readFile(path.join(expectedWt, "src", "app.ts"), "utf8")).toBe(
      "export const v = 2;\n",
    );

    // Out-of-scope edit during repair is caught against integration baseCommit.
    await fs.writeFile(path.join(expectedWt, "README.md"), "oops\n", "utf8");
    const oosAttempt = await verifyAndCompleteTask(engine, {
      runId: run.runId,
      taskId: repair1Id,
      attemptId: rep1Attempt,
      summary: "Should fail scope check",
    });
    expect(oosAttempt.ok).toBe(false);
    if (!oosAttempt.ok) {
      expect(oosAttempt.code).toBe("ERR_VERIFY_FAILED");
    }
    await fs.writeFile(path.join(expectedWt, "README.md"), "# Lineage Test\n", "utf8");

    // Valid repair r1 change v = 3.
    await fs.writeFile(path.join(expectedWt, "src", "app.ts"), "export const v = 3;\n", "utf8");
    const doneRep1 = await verifyAndCompleteTask(engine, {
      runId: run.runId,
      taskId: repair1Id,
      attemptId: rep1Attempt,
      summary: "Repair r1 updated to v3",
    });
    expect(doneRep1.ok).toBe(true);
    driver.emitTurnFinished(rep1Lease.agentRef);
    const commit2 = await runGit(expectedWt, ["rev-parse", "HEAD"]);

    // 4. Re-review r1 requests another revision -> spawns T1-repair-r1-repair-r2.
    await dispatchReadyTasks(engine, run.runId);
    const snapRR1 = (await store.loadSnapshot(run.runId))!;
    const rr1Attempt = snapRR1.tasks[rr1Id]!.activeAttemptId!;
    const rr1Lease = snapRR1.leases[rr1Attempt]!;
    let repair2Id = "";
    let rr2Id = "";
    await store.withRunLock(run.runId, async () => {
      const cur = (await store.loadSnapshot(run.runId))!;
      const rev = applyReviewVerdict(
        cur,
        rr1Id,
        {
          verdict: "needs_revision",
          verdictStartTreeHash: cur.tasks[repair1Id]!.evidence!.kind === "git-diff"
            ? cur.tasks[repair1Id]!.evidence!.resultTreeHash
            : null,
          reviewerRef: rr1Lease.agentRef,
          reviewerRole: "reviewer-1",
          findings: [
            {
              id: "F2",
              severity: "high",
              file: "src/app.ts",
              problem: "Value should be 4",
              requiredFix: "Update to v = 4",
            },
          ],
          summary: "Needs v = 4",
          submittedAt: engine.now(),
        },
        engine.now(),
      );
      expect(rev.ok).toBe(true);
      if (!rev.ok) return;
      repair2Id = rev.value.spawnedRepairId!;
      rr2Id = rev.value.spawnedRereviewId!;
      await engine.persistAndEmit(rev.value.state, rev.value.events);
      engine.releaseLeaseRole(rr1Attempt);
    });
    driver.emitTurnFinished(rr1Lease.agentRef);

    // 5. Dispatch T1-repair-r1-repair-r2 -> still shares exact same worktree & branch,
    // and writes attempt-3 without clobbering attempt-2!
    await dispatchReadyTasks(engine, run.runId);
    const snapRep2 = (await store.loadSnapshot(run.runId))!;
    expect(repair2Id).toBe("T1-repair-r1-repair-r2");
    const rep2Attempt = snapRep2.tasks[repair2Id]!.activeAttemptId!;
    const rep2Lease = snapRep2.leases[rep2Attempt]!;
    expect(rep2Lease.worktreePath).toBe(expectedWt);
    expect(rep2Lease.branchName).toBe(`orch/${run.runId}/T1`);
    expect(rep2Lease.baseCommit).toBe(baseCommit);
    expect(await revParseOrNull(repoRoot, `refs/orch/${run.runId}/T1/attempt-2`)).toBe(commit1);
    expect(await revParseOrNull(repoRoot, `refs/orch/${run.runId}/T1/attempt-3`)).toBe(commit2);
    expect(await fs.readFile(path.join(expectedWt, "src", "app.ts"), "utf8")).toBe(
      "export const v = 3;\n",
    );

    await fs.writeFile(path.join(expectedWt, "src", "app.ts"), "export const v = 4;\n", "utf8");
    const doneRep2 = await verifyAndCompleteTask(engine, {
      runId: run.runId,
      taskId: repair2Id,
      attemptId: rep2Attempt,
      summary: "Repair r2 updated to v4",
    });
    expect(doneRep2.ok).toBe(true);
    const finalTreeHash =
      doneRep2.ok && doneRep2.evidence?.kind === "git-diff"
        ? doneRep2.evidence.resultTreeHash
        : "";
    expect(finalTreeHash).toMatch(/^[a-f0-9]{40}$/);

    // 6. Tampered resultTreeHash is rejected by MergeQueue.
    const tampered = await mergeQueue.processEntry({
      runId: run.runId,
      integrationBranch: `orch/${run.runId}/main`,
      entry: {
        id: "mq-tampered-e2e",
        taskId: repair2Id,
        attemptId: rep2Attempt,
        branchName: `orch/${run.runId}/T1`,
        resultTreeHash: "b".repeat(40),
        status: "queued",
        conflictFiles: [],
        enqueuedAt: engine.now(),
        updatedAt: engine.now(),
      },
      smokeCommands: [],
    });
    expect(tampered.outcome).toBe("failed");

    // 7. Re-review r2 passes, enqueues repair r2, and MergeQueue merges it cleanly onto integration branch.
    await dispatchReadyTasks(engine, run.runId);
    const snapRR2 = (await store.loadSnapshot(run.runId))!;
    const rr2Attempt = snapRR2.tasks[rr2Id]!.activeAttemptId!;
    const rr2Lease = snapRR2.leases[rr2Attempt]!;
    await store.withRunLock(run.runId, async () => {
      const cur = (await store.loadSnapshot(run.runId))!;
      const rev = applyReviewVerdict(
        cur,
        rr2Id,
        {
          verdict: "pass",
          verdictStartTreeHash: finalTreeHash,
          reviewerRef: rr2Lease.agentRef,
          reviewerRole: "reviewer-1",
          findings: [],
          summary: "Looks great at v4",
          submittedAt: engine.now(),
        },
        engine.now(),
      );
      expect(rev.ok).toBe(true);
      if (!rev.ok) return;
      const entry = {
        id: `mq-${repair2Id}-${engine.now()}`,
        taskId: repair2Id,
        attemptId: rep2Attempt,
        branchName: `orch/${run.runId}/T1`,
        resultTreeHash: finalTreeHash,
        status: "queued" as const,
        conflictFiles: [],
        enqueuedAt: engine.now(),
        updatedAt: engine.now(),
      };
      await engine.persistAndEmit(
        { ...rev.value.state, mergeQueue: [...rev.value.state.mergeQueue, entry] },
        rev.value.events,
      );
    });

    const merged = await processMergeQueueForRun(engine, run.runId);
    expect(merged.processed).toBe(true);
    const mergedContent = await runGit(repoRoot, [
      "show",
      `orch/${run.runId}/main:src/app.ts`,
    ]);
    expect(mergedContent).toBe("export const v = 4;");

    // 8. Closing run and running gcStaleWorktrees removes rollback refs and leftover lineage worktree.
    const gc = await worktrees.gcStaleWorktrees(new Set());
    expect(gc.removedRefs).toContain(`refs/orch/${run.runId}/T1/attempt-2`);
    expect(gc.removedRefs).toContain(`refs/orch/${run.runId}/T1/attempt-3`);
    expect(await revParseOrNull(repoRoot, `refs/orch/${run.runId}/T1/attempt-2`)).toBeNull();
    expect(await revParseOrNull(repoRoot, `refs/orch/${run.runId}/T1/attempt-3`)).toBeNull();
  });

  it("serializes tasks sharing rootTaskId across active leases, in-flight reviews, and queued/merging merge entries", async () => {
    const { repoRoot, store, engine } = await setupEngine();
    const run = await engine.createRun({
      runId: "run-lin-serial",
      repoRoot,
      teamName: "default-dev",
      mode: "contract",
      captainRef: CAPTAIN_REF,
      testAuthorExempt: true,
    });

    // Preserve optional `rootTaskId` across FsStore Zod parsing in this test
    // because TaskContractSchema in packages/protocol (out of scope here) does
    // not yet declare `rootTaskId`.
    const origLoadSnapshot = store.loadSnapshot.bind(store);
    vi.spyOn(store, "loadSnapshot").mockImplementation(async (id) => {
      const snap = await origLoadSnapshot(id);
      if (snap && id === run.runId && snap.tasks["T1-follow"]) {
        return {
          ...snap,
          tasks: {
            ...snap.tasks,
            "T1-follow": { ...snap.tasks["T1-follow"], rootTaskId: "T1" } as TaskContract,
          },
        };
      }
      return snap;
    });

    await store.withRunLock(run.runId, async () => {
      const snap = (await store.loadSnapshot(run.runId))!;
      const added = addTasksToRun(
        { ...snap, status: "active" },
        [
          makeTaskInput({
            id: "T1",
            title: "Root task",
            reviewQuorum: 1,
            role: "engineer-1",
            kind: "implementation",
            grade: "contract",
            isolation: "worktree",
            inScope: ["src/**"],
            verifyCommands: [],
          }),
          makeTaskInput({
            id: "T1-follow",
            title: "Follow-up task sharing lineage",
            role: "engineer-2",
            kind: "implementation",
            grade: "contract",
            isolation: "worktree",
            inScope: ["src/**"],
            verifyCommands: [],
          }),
          makeTaskInput({
            id: "R1",
            title: "Review T1",
            role: "reviewer-1",
            kind: "review",
            grade: "contract",
            isolation: "read-only",
            reviewedTaskId: "T1",
            after: ["T1"],
            inScope: [],
            verifyCommands: [],
          }),
        ],
        engine.now(),
      );
      expect(added.ok).toBe(true);
      if (!added.ok) return;
      const followTask = added.value.state.tasks["T1-follow"]!;
      const nextState = {
        ...added.value.state,
        tasks: {
          ...added.value.state.tasks,
          "T1-follow": { ...followTask, rootTaskId: "T1" } as TaskContract,
        },
      };
      await engine.persistAndEmit(nextState, added.value.events);
    });

    // (a) Active lease guard: only T1 dispatches; T1-follow is blocked while T1 holds an active lease.
    await dispatchReadyTasks(engine, run.runId);
    const snapActive = (await store.loadSnapshot(run.runId))!;
    const activeLineageTasks = ["T1", "T1-follow"].filter(
      (id) => snapActive.tasks[id]!.activeAttemptId !== null,
    );
    expect(activeLineageTasks).toEqual(["T1"]);
    expect(snapActive.tasks["T1-follow"]!.status).toBe("todo");

    // Complete T1 -> R1 unlocks to todo (and will dispatch next).
    const t1Attempt = snapActive.tasks["T1"]!.activeAttemptId!;
    const t1Wt = snapActive.leases[t1Attempt]!.worktreePath!;
    await fs.writeFile(path.join(t1Wt, "src", "app.ts"), "export const v = 50;\n", "utf8");
    const done1 = await verifyAndCompleteTask(engine, {
      runId: run.runId,
      taskId: "T1",
      attemptId: t1Attempt,
      summary: "T1 done",
    });
    expect(done1.ok).toBe(true);
    const t1TreeHash =
      done1.ok && done1.evidence?.kind === "git-diff"
        ? done1.evidence.resultTreeHash
        : "";

    // (b) In-flight review guard: R1 is now todo -> dispatching starts R1, NOT T1-follow.
    await dispatchReadyTasks(engine, run.runId);
    const snapReview = (await store.loadSnapshot(run.runId))!;
    expect(snapReview.tasks["R1"]!.activeAttemptId).not.toBeNull();
    expect(snapReview.tasks["T1-follow"]!.activeAttemptId).toBeNull();

    // Even calling dispatchReadyTasks again while R1 is doing keeps T1-follow blocked.
    await dispatchReadyTasks(engine, run.runId);
    const snapReview2 = (await store.loadSnapshot(run.runId))!;
    expect(snapReview2.tasks["T1-follow"]!.activeAttemptId).toBeNull();

    // Finish R1 as pass and enqueue a queued MergeQueueEntry on orch/<runId>/T1.
    const r1Attempt = snapReview2.tasks["R1"]!.activeAttemptId!;
    const r1Lease = snapReview2.leases[r1Attempt]!;
    const mqId = `mq-T1-${engine.now()}`;
    await store.withRunLock(run.runId, async () => {
      const cur = (await store.loadSnapshot(run.runId))!;
      const rev = applyReviewVerdict(
        cur,
        "R1",
        {
          verdict: "pass",
          verdictStartTreeHash: t1TreeHash,
          reviewerRef: r1Lease.agentRef,
          reviewerRole: "reviewer-1",
          findings: [],
          summary: "Approved",
          submittedAt: engine.now(),
        },
        engine.now(),
      );
      expect(rev.ok).toBe(true);
      if (!rev.ok) return;
      const entry = {
        id: mqId,
        taskId: "T1",
        attemptId: t1Attempt,
        branchName: `orch/${run.runId}/T1`,
        resultTreeHash: t1TreeHash,
        status: "queued" as const,
        conflictFiles: [],
        enqueuedAt: engine.now(),
        updatedAt: engine.now(),
      };
      await engine.persistAndEmit(
        { ...rev.value.state, mergeQueue: [...rev.value.state.mergeQueue, entry] },
        rev.value.events,
      );
      engine.releaseLeaseRole(r1Attempt);
    });

    // (c) Queued/merging MergeQueueEntry guard: T1-follow stays blocked while queued or merging.
    await dispatchReadyTasks(engine, run.runId);
    expect((await store.loadSnapshot(run.runId))!.tasks["T1-follow"]!.activeAttemptId).toBeNull();

    await store.withRunLock(run.runId, async () => {
      const cur = (await store.loadSnapshot(run.runId))!;
      const updatedQueue = cur.mergeQueue.map((entry) =>
        entry.id === mqId ? { ...entry, status: "merging" as const } : entry,
      );
      await engine.persistAndEmit({ ...cur, mergeQueue: updatedQueue }, []);
    });
    await dispatchReadyTasks(engine, run.runId);
    expect((await store.loadSnapshot(run.runId))!.tasks["T1-follow"]!.activeAttemptId).toBeNull();

    // Once MergeQueueEntry reaches terminal "merged", T1-follow dispatches onto the lineage worktree.
    await store.withRunLock(run.runId, async () => {
      const cur = (await store.loadSnapshot(run.runId))!;
      const updatedQueue = cur.mergeQueue.map((entry) =>
        entry.id === mqId ? { ...entry, status: "merged" as const } : entry,
      );
      await engine.persistAndEmit({ ...cur, mergeQueue: updatedQueue }, []);
    });
    await dispatchReadyTasks(engine, run.runId);
    const snapAfterMerge = (await store.loadSnapshot(run.runId))!;
    expect(snapAfterMerge.tasks["T1-follow"]!.activeAttemptId).not.toBeNull();
    const followLease = snapAfterMerge.leases[snapAfterMerge.tasks["T1-follow"]!.activeAttemptId!]!;
    expect(followLease.worktreePath).toBe(t1Wt);
    expect(followLease.branchName).toBe(`orch/${run.runId}/T1`);
  });

  it("preserves worktree and writes attempt-<leaseEpoch> rollback ref on same-task revoke/reassign", async () => {
    const { repoRoot, store, engine } = await setupEngine();
    const run = await engine.createRun({
      runId: "run-reassign-lin",
      repoRoot,
      teamName: "default-dev",
      mode: "contract",
      captainRef: CAPTAIN_REF,
      testAuthorExempt: true,
    });
    const baseCommit = await runGit(repoRoot, ["rev-parse", "HEAD"]);

    await store.withRunLock(run.runId, async () => {
      const snap = (await store.loadSnapshot(run.runId))!;
      const added = addTasksToRun(
        { ...snap, status: "active" },
        [
          makeTaskInput({
            id: "T2",
            title: "Reassignable task",
            role: "engineer-1",
            kind: "implementation",
            grade: "contract",
            isolation: "worktree",
            inScope: ["src/**"],
            verifyCommands: [],
          }),
        ],
        engine.now(),
      );
      expect(added.ok).toBe(true);
      if (!added.ok) return;
      await engine.persistAndEmit(added.value.state, added.value.events);
    });

    await dispatchReadyTasks(engine, run.runId);
    const snap1 = (await store.loadSnapshot(run.runId))!;
    const att1 = snap1.tasks["T2"]!.activeAttemptId!;
    const lease1 = snap1.leases[att1]!;
    const wt = lease1.worktreePath!;
    await fs.writeFile(path.join(wt, "src", "app.ts"), "export const v = 99;\n", "utf8");
    await runGit(wt, ["add", "-A"]);
    await runGit(wt, ["commit", "-m", "partial work before reassign"]);
    const c1 = await runGit(wt, ["rev-parse", "HEAD"]);

    // Revoke epoch 1 and reassign to engineer-2 (flat orch_tasks(reassign) execution target; no in-place model upgrade).
    await store.withRunLock(run.runId, async () => {
      const cur = (await store.loadSnapshot(run.runId))!;
      const revoked = revokeActiveLease(cur, "T2", "reassigned", engine.now());
      expect(revoked.ok).toBe(true);
      if (!revoked.ok) return;
      const nextState = {
        ...revoked.value.state,
        tasks: {
          ...revoked.value.state.tasks,
          T2: {
            ...revoked.value.state.tasks["T2"]!,
            role: "engineer-2",
            updatedAt: engine.now(),
          },
        },
      };
      await engine.persistAndEmit(nextState, revoked.value.events);
    });

    await dispatchReadyTasks(engine, run.runId);
    const snap2 = (await store.loadSnapshot(run.runId))!;
    const att2 = snap2.tasks["T2"]!.activeAttemptId!;
    const lease2 = snap2.leases[att2]!;
    expect(lease2.leaseEpoch).toBe(2);
    expect(lease2.worktreePath).toBe(wt);
    expect(lease2.branchName).toBe(`orch/${run.runId}/T2`);
    expect(lease2.baseCommit).toBe(baseCommit);
    expect(await revParseOrNull(repoRoot, `refs/orch/${run.runId}/T2/attempt-2`)).toBe(c1);
    expect(await fs.readFile(path.join(wt, "src", "app.ts"), "utf8")).toBe(
      "export const v = 99;\n",
    );
  });

  it("unblocks repair and lineage siblings after pause/cold-boot resume and settled host_offline while still serializing attached leases", async () => {
    const { repoRoot, store, driver, engine } = await setupEngine();
    const run = await engine.createRun({
      runId: "run-lin-interrupted",
      repoRoot,
      teamName: "default-dev",
      mode: "contract",
      captainRef: CAPTAIN_REF,
      testAuthorExempt: true,
    });

    const origLoadSnapshot = store.loadSnapshot.bind(store);
    vi.spyOn(store, "loadSnapshot").mockImplementation(async (id) => {
      const snap = await origLoadSnapshot(id);
      if (snap && id === run.runId && snap.tasks["T1-follow"]) {
        return {
          ...snap,
          tasks: {
            ...snap.tasks,
            "T1-follow": { ...snap.tasks["T1-follow"], rootTaskId: "T1" } as TaskContract,
          },
        };
      }
      return snap;
    });

    await store.withRunLock(run.runId, async () => {
      const snap = (await store.loadSnapshot(run.runId))!;
      const added = addTasksToRun(
        { ...snap, status: "active" },
        [
          makeTaskInput({
            id: "T1",
            title: "Root task",
            reviewQuorum: 1,
            role: "engineer-1",
            kind: "implementation",
            grade: "contract",
            isolation: "worktree",
            inScope: ["src/**"],
            verifyCommands: [],
            maxRepairRounds: 3,
          }),
          makeTaskInput({
            id: "R1",
            title: "Review T1",
            role: "reviewer-1",
            kind: "review",
            grade: "contract",
            isolation: "read-only",
            reviewedTaskId: "T1",
            after: ["T1"],
            inScope: [],
            verifyCommands: [],
          }),
        ],
        engine.now(),
      );
      expect(added.ok).toBe(true);
      if (!added.ok) return;
      await engine.persistAndEmit(added.value.state, added.value.events);
    });

    // 1. Dispatch T1 (epoch 1), then pauseRun -> sets epoch-1 lease to "interrupted".
    await dispatchReadyTasks(engine, run.runId);
    const snap1 = (await store.loadSnapshot(run.runId))!;
    const att1 = snap1.tasks["T1"]!.activeAttemptId!;
    const expectedWt = snap1.leases[att1]!.worktreePath!;
    await engine.pauseRun(run.runId, "manual pause", {
      expectedStatus: "active",
      leaseTarget: "interrupted",
      dedupKey: "test_pause_1",
    });

    // Resume via resumePausedRun -> T1 returns to todo/activeAttemptId=null, while att1 stays "interrupted".
    await store.withRunLock(run.runId, async () => {
      const cur = (await store.loadSnapshot(run.runId))!;
      const resumed = resumePausedRun(cur, "boot-test-1", engine.now());
      expect(resumed.ok).toBe(true);
      if (!resumed.ok) return;
      await engine.persistAndEmit(resumed.value.state, resumed.value.events);
    });
    const afterResume1 = (await store.loadSnapshot(run.runId))!;
    expect(afterResume1.leases[att1]!.status).toBe("interrupted");
    expect(afterResume1.tasks["T1"]!.activeAttemptId).toBeNull();

    // 2. Dispatch T1 (epoch 2), then simulate cold-boot reconcile -> resumePausedRun.
    await dispatchReadyTasks(engine, run.runId);
    const snap2 = (await store.loadSnapshot(run.runId))!;
    const att2 = snap2.tasks["T1"]!.activeAttemptId!;
    expect(snap2.leases[att2]!.leaseEpoch).toBe(2);
    await store.withRunLock(run.runId, async () => {
      const cur = (await store.loadSnapshot(run.runId))!;
      const cold = reconcileColdBoot(cur, "boot-test-2", engine.now());
      expect(cold.paused).toBe(true);
      expect(cold.interruptedLeaseIds).toContain(att2);
      const resumed = resumePausedRun(cold.state, "boot-test-2", engine.now());
      expect(resumed.ok).toBe(true);
      if (!resumed.ok) return;
      await engine.persistAndEmit(resumed.value.state, [...cold.events, ...resumed.value.events]);
    });
    engine.releaseLeaseRole(att2);
    const afterResume2 = (await store.loadSnapshot(run.runId))!;
    expect(afterResume2.leases[att2]!.status).toBe("interrupted");

    // 3. Complete T1 on epoch 3, then R1 requests revision -> T1-repair-r1 MUST dispatch cleanly!
    await dispatchReadyTasks(engine, run.runId);
    const snap3 = (await store.loadSnapshot(run.runId))!;
    const att3 = snap3.tasks["T1"]!.activeAttemptId!;
    expect(snap3.leases[att3]!.leaseEpoch).toBe(3);
    await fs.writeFile(path.join(expectedWt, "src", "app.ts"), "export const v = 5;\n", "utf8");
    const doneT1 = await verifyAndCompleteTask(engine, {
      runId: run.runId,
      taskId: "T1",
      attemptId: att3,
      summary: "Done on epoch 3",
    });
    expect(doneT1.ok).toBe(true);
    driver.emitTurnFinished(snap3.leases[att3]!.agentRef);

    await dispatchReadyTasks(engine, run.runId);
    const snapR1 = (await store.loadSnapshot(run.runId))!;
    const r1Attempt = snapR1.tasks["R1"]!.activeAttemptId!;
    const r1Lease = snapR1.leases[r1Attempt]!;
    await store.withRunLock(run.runId, async () => {
      const cur = (await store.loadSnapshot(run.runId))!;
      const rev = applyReviewVerdict(
        cur,
        "R1",
        {
          verdict: "needs_revision",
          verdictStartTreeHash: cur.tasks["T1"]!.evidence!.kind === "git-diff"
            ? cur.tasks["T1"]!.evidence!.resultTreeHash
            : null,
          reviewerRef: r1Lease.agentRef,
          reviewerRole: "reviewer-1",
          findings: [
            { id: "F1", severity: "high", file: "src/app.ts", problem: "Needs 6", requiredFix: "Set v=6" },
          ],
          summary: "Needs revision",
          submittedAt: engine.now(),
        },
        engine.now(),
      );
      expect(rev.ok).toBe(true);
      if (!rev.ok) return;
      await engine.persistAndEmit(rev.value.state, rev.value.events);
      engine.releaseLeaseRole(r1Attempt);
    });
    driver.emitTurnFinished(r1Lease.agentRef);

    await dispatchReadyTasks(engine, run.runId);
    const snapRep = (await store.loadSnapshot(run.runId))!;
    const repAttempt = snapRep.tasks["T1-repair-r1"]!.activeAttemptId;
    expect(repAttempt).not.toBeNull();
    expect(snapRep.leases[repAttempt!]!.worktreePath).toBe(expectedWt);
    expect(snapRep.leases[repAttempt!]!.branchName).toBe(`orch/${run.runId}/T1`);

    // Finish repair so T1-repair-r1 is settled, then test host_offline & attached lease serialization.
    await fs.writeFile(path.join(expectedWt, "src", "app.ts"), "export const v = 6;\n", "utf8");
    const doneRep = await verifyAndCompleteTask(engine, {
      runId: run.runId,
      taskId: "T1-repair-r1",
      attemptId: repAttempt!,
      summary: "Repair done",
    });
    expect(doneRep.ok).toBe(true);

    // Add T1-follow sharing rootTaskId="T1" and finish R1 rereview so reviews don't block.
    await store.withRunLock(run.runId, async () => {
      const cur = (await store.loadSnapshot(run.runId))!;
      const added = addTasksToRun(
        cur,
        [
          makeTaskInput({
            id: "T1-follow",
            title: "Follow-up task",
            role: "engineer-2",
            kind: "implementation",
            grade: "contract",
            isolation: "worktree",
            inScope: ["src/**"],
            verifyCommands: [],
          }),
        ],
        engine.now(),
      );
      expect(added.ok).toBe(true);
      if (!added.ok) return;
      const tasks = { ...added.value.state.tasks };
      const rr = tasks["T1-rereview-r1"];
      if (rr) tasks["T1-rereview-r1"] = { ...rr, status: "done", updatedAt: engine.now() };
      tasks["T1-follow"] = { ...tasks["T1-follow"]!, rootTaskId: "T1" } as TaskContract;
      // Inject an attached stalled lease on T1-repair-r1 -> must block T1-follow.
      const attachedStalledId = "att-stalled-attached";
      tasks["T1-repair-r1"] = {
        ...tasks["T1-repair-r1"]!,
        status: "doing",
        activeAttemptId: attachedStalledId,
        leaseEpoch: 10,
      };
      await engine.persistAndEmit(
        {
          ...added.value.state,
          tasks,
          leases: {
            ...added.value.state.leases,
            [attachedStalledId]: {
              ...snapRep.leases[repAttempt!]!,
              attemptId: attachedStalledId,
              taskId: "T1-repair-r1",
              leaseEpoch: 10,
              status: "stalled",
            },
          },
        },
        added.value.events,
      );
    });
    await dispatchReadyTasks(engine, run.runId);
    expect((await store.loadSnapshot(run.runId))!.tasks["T1-follow"]!.activeAttemptId).toBeNull();

    // Waiting dependency lease on T1-repair-r1 must also block T1-follow.
    await store.withRunLock(run.runId, async () => {
      const cur = (await store.loadSnapshot(run.runId))!;
      const leaseId = "att-stalled-attached";
      await engine.persistAndEmit(
        {
          ...cur,
          leases: {
            ...cur.leases,
            [leaseId]: { ...cur.leases[leaseId]!, status: "waiting_dependency" },
          },
        },
        [],
      );
    });
    await dispatchReadyTasks(engine, run.runId);
    expect((await store.loadSnapshot(run.runId))!.tasks["T1-follow"]!.activeAttemptId).toBeNull();

    // Active host_offline (non-terminal task & matching leaseEpoch) blocks T1-follow.
    await store.withRunLock(run.runId, async () => {
      const cur = (await store.loadSnapshot(run.runId))!;
      const leaseId = "att-stalled-attached";
      await engine.persistAndEmit(
        {
          ...cur,
          tasks: {
            ...cur.tasks,
            "T1-repair-r1": {
              ...cur.tasks["T1-repair-r1"]!,
              status: "waiting_dependency",
              activeAttemptId: null,
              leaseEpoch: 10,
            },
          },
          leases: {
            ...cur.leases,
            [leaseId]: { ...cur.leases[leaseId]!, status: "host_offline" },
          },
        },
        [],
      );
    });
    await dispatchReadyTasks(engine, run.runId);
    expect((await store.loadSnapshot(run.runId))!.tasks["T1-follow"]!.activeAttemptId).toBeNull();

    // Once host_offline task is superseded (leaseEpoch incremented) or completed,
    // and even with a detached historical stalled lease present, T1-follow dispatches.
    await store.withRunLock(run.runId, async () => {
      const cur = (await store.loadSnapshot(run.runId))!;
      const detachedStalledId = "att-stalled-detached";
      await engine.persistAndEmit(
        {
          ...cur,
          tasks: {
            ...cur.tasks,
            "T1-repair-r1": {
              ...cur.tasks["T1-repair-r1"]!,
              status: "done",
              activeAttemptId: null,
              leaseEpoch: 11,
            },
          },
          leases: {
            ...cur.leases,
            [detachedStalledId]: {
              ...snapRep.leases[repAttempt!]!,
              attemptId: detachedStalledId,
              taskId: "T1-repair-r1",
              leaseEpoch: 9,
              status: "stalled",
            },
          },
        },
        [],
      );
    });
    await dispatchReadyTasks(engine, run.runId);
    expect((await store.loadSnapshot(run.runId))!.tasks["T1-follow"]!.activeAttemptId).not.toBeNull();
  });

  it("skips provisionWorkspace when task is claimed before preProvisionSnap is loaded", async () => {
    const { repoRoot, store, engine, driver, worktrees } = await setupEngine();
    const run = await engine.createRun({
      runId: "run-lin-claim-race",
      repoRoot,
      teamName: "default-dev",
      mode: "contract",
      captainRef: CAPTAIN_REF,
      testAuthorExempt: true,
    });

    await store.withRunLock(run.runId, async () => {
      const snap = (await store.loadSnapshot(run.runId))!;
      const added = addTasksToRun(
        { ...snap, status: "active" },
        [
          makeTaskInput({
            id: "T-race",
            title: "Race task",
            role: "engineer-1",
            kind: "implementation",
            grade: "contract",
            isolation: "worktree",
            inScope: ["src/**"],
            verifyCommands: [],
          }),
        ],
        engine.now(),
      );
      expect(added.ok).toBe(true);
      if (!added.ok) return;
      await engine.persistAndEmit(added.value.state, added.value.events);
    });

    const provisionSpy = vi.spyOn(worktrees, "provisionWorkspace");
    const origListProviders = driver.listProviders.bind(driver);
    vi.spyOn(driver, "listProviders").mockImplementation(async (hostId) => {
      // Simulate concurrent member_task(claim) winning while dispatchReadyTasks awaits resolveProviderCaps.
      await store.withRunLock(run.runId, async () => {
        const cur = (await store.loadSnapshot(run.runId))!;
        const task = cur.tasks["T-race"]!;
        await engine.persistAndEmit(
          {
            ...cur,
            tasks: {
              ...cur.tasks,
              "T-race": {
                ...task,
                status: "doing",
                activeAttemptId: "att-concurrent-claim",
                leaseEpoch: 1,
                updatedAt: engine.now(),
              },
            },
          },
          [],
        );
      });
      return origListProviders(hostId);
    });

    await dispatchReadyTasks(engine, run.runId);
    expect(provisionSpy).not.toHaveBeenCalled();
  });

  it("requests advance after terminal merge outcome unblocks waiting lineage follow-up task", async () => {
    const { repoRoot, store, engine } = await setupEngine();
    const run = await engine.createRun({
      runId: "run-lin-merge-wake",
      repoRoot,
      teamName: "default-dev",
      mode: "contract",
      captainRef: CAPTAIN_REF,
      testAuthorExempt: true,
    });

    const origLoadSnapshot = store.loadSnapshot.bind(store);
    vi.spyOn(store, "loadSnapshot").mockImplementation(async (id) => {
      const snap = await origLoadSnapshot(id);
      if (snap && id === run.runId && snap.tasks["T1-follow"]) {
        return {
          ...snap,
          tasks: {
            ...snap.tasks,
            "T1-follow": { ...snap.tasks["T1-follow"], rootTaskId: "T1" } as TaskContract,
          },
        };
      }
      return snap;
    });

    await store.withRunLock(run.runId, async () => {
      const snap = (await store.loadSnapshot(run.runId))!;
      const added = addTasksToRun(
        { ...snap, status: "active" },
        [
          makeTaskInput({
            id: "T1",
            title: "Root task",
            reviewQuorum: 1,
            role: "engineer-1",
            kind: "implementation",
            grade: "contract",
            isolation: "worktree",
            inScope: ["src/**"],
            verifyCommands: [],
          }),
          makeTaskInput({
            id: "T1-follow",
            title: "Follow-up task",
            role: "engineer-2",
            kind: "implementation",
            grade: "contract",
            isolation: "worktree",
            inScope: ["src/**"],
            verifyCommands: [],
          }),
          makeTaskInput({
            id: "R1",
            title: "Review T1",
            role: "reviewer-1",
            kind: "review",
            grade: "contract",
            isolation: "read-only",
            reviewedTaskId: "T1",
            after: ["T1"],
            inScope: [],
            verifyCommands: [],
          }),
        ],
        engine.now(),
      );
      expect(added.ok).toBe(true);
      if (!added.ok) return;
      const tasks = {
        ...added.value.state.tasks,
        "T1-follow": { ...added.value.state.tasks["T1-follow"]!, rootTaskId: "T1" } as TaskContract,
      };
      await engine.persistAndEmit({ ...added.value.state, tasks }, added.value.events);
    });

    await dispatchReadyTasks(engine, run.runId);
    const snap1 = (await store.loadSnapshot(run.runId))!;
    const t1Attempt = snap1.tasks["T1"]!.activeAttemptId!;
    const t1Wt = snap1.leases[t1Attempt]!.worktreePath!;
    await fs.writeFile(path.join(t1Wt, "src", "app.ts"), "export const v = 88;\n", "utf8");
    const done1 = await verifyAndCompleteTask(engine, {
      runId: run.runId,
      taskId: "T1",
      attemptId: t1Attempt,
      summary: "T1 done",
    });
    expect(done1.ok).toBe(true);
    const t1TreeHash =
      done1.ok && done1.evidence?.kind === "git-diff"
        ? done1.evidence.resultTreeHash
        : "";

    await dispatchReadyTasks(engine, run.runId);
    const snapR1 = (await store.loadSnapshot(run.runId))!;
    const r1Attempt = snapR1.tasks["R1"]!.activeAttemptId!;
    const r1Lease = snapR1.leases[r1Attempt]!;
    await store.withRunLock(run.runId, async () => {
      const cur = (await store.loadSnapshot(run.runId))!;
      const rev = applyReviewVerdict(
        cur,
        "R1",
        {
          verdict: "pass",
          verdictStartTreeHash: t1TreeHash,
          reviewerRef: r1Lease.agentRef,
          reviewerRole: "reviewer-1",
          findings: [],
          summary: "Pass",
          submittedAt: engine.now(),
        },
        engine.now(),
      );
      expect(rev.ok).toBe(true);
      if (!rev.ok) return;
      await engine.persistAndEmit(
        {
          ...rev.value.state,
          mergeQueue: [
            ...rev.value.state.mergeQueue,
            {
              id: "mq-auto-wake",
              taskId: "T1",
              attemptId: t1Attempt,
              branchName: `orch/${run.runId}/T1`,
              resultTreeHash: t1TreeHash,
              status: "queued" as const,
              conflictFiles: [],
              enqueuedAt: engine.now(),
              updatedAt: engine.now(),
            },
          ],
        },
        rev.value.events,
      );
      engine.releaseLeaseRole(r1Attempt);
    });

    // While queued, T1-follow is blocked.
    await dispatchReadyTasks(engine, run.runId);
    expect((await store.loadSnapshot(run.runId))!.tasks["T1-follow"]!.activeAttemptId).toBeNull();

    // Completing the final queued merge item triggers requestAdvance and automatically dispatches T1-follow.
    const requestAdvanceSpy = vi.spyOn(engine, "requestAdvance");
    const mergeRes = await processMergeQueueForRun(engine, run.runId);
    expect(mergeRes.processed).toBe(true);
    expect(mergeRes.hasMoreQueued).toBe(false);
    expect(requestAdvanceSpy).toHaveBeenCalledWith(run.runId);

    // Wait briefly for the async advanceRun triggered by requestAdvance to dispatch T1-follow.
    await vi.waitFor(async () => {
      const snap = (await store.loadSnapshot(run.runId))!;
      expect(snap.tasks["T1-follow"]!.activeAttemptId).not.toBeNull();
    });
  });
});
