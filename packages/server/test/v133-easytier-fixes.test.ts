import { execFile as execFileCb } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FsStore, addTasksToRun, issueLease } from "@baton/core";
import {
  GitExec,
  KernelVerifier,
  MergeQueue,
  WorktreeManager,
} from "@baton/isolation";
import {
  TaskContractSchema,
  type AgentRef,
  type MergeQueueEntry,
  type RunState,
  type TaskContract,
  type TeamTopology,
} from "@baton/protocol";
import {
  MockHostDriver,
  OrchestratorEngine,
  ToolRouter,
  buildAllTasksTerminalNotice,
  dispatchReadyTasks,
  findMergedEntryForReviewedTask,
  isMergeQueueEntryReadyForIntegration,
  processMergeQueueForRun,
  routeCaptainTool,
  routeMemberTool,
} from "@baton/server";
import {
  makeMember,
  makeTaskInput,
  makeTeamRole,
  makeTopology,
} from "../../core/test/fixtures.js";

const execFile = promisify(execFileCb);
const NOW = 1_735_900_000_000;

const CAPTAIN_REF: AgentRef = {
  hostId: "local",
  workspaceId: "ws-v133-easytier",
  agentId: "captain-1",
};
const ENGINEER_REF: AgentRef = {
  hostId: "local",
  workspaceId: "ws-v133-easytier",
  agentId: "engineer-1",
};
const REVIEWER_REF: AgentRef = {
  hostId: "local",
  workspaceId: "ws-v133-easytier",
  agentId: "reviewer-1",
};

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFile("git", args, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
  });
  return stdout.trim();
}

async function makeRepo(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "baton-v133-fixes-"));
  await git(dir, ["init", "-b", "main"]);
  await git(dir, ["config", "user.name", "V133 Test"]);
  await git(dir, ["config", "user.email", "v133@orchestrator.local"]);
  await git(dir, ["config", "commit.gpgsign", "false"]);
  await fs.mkdir(path.join(dir, "src"), { recursive: true });
  await fs.writeFile(path.join(dir, "src", "app.ts"), "export const value = 1;\n", "utf8");
  await git(dir, ["add", "-A"]);
  await git(dir, ["commit", "-m", "initial"]);
  return dir;
}

function makeReviewTopology(): TeamTopology {
  const base = makeTopology();
  return makeTopology({
    maxActiveMembers: 10,
    roles: [
      ...base.roles,
      makeTeamRole({
        id: "reviewer-1",
        permissions: "read-only",
        allowBash: false,
        maxConcurrency: 2,
        enabledInModes: ["delegation", "team", "contract"],
        provider: "google",
        model: "gemini-helium",
        thinking: "high",
        whenToUse: "Independent review via member_verdict.",
      }),
    ],
  });
}

function makeTask(id: string, overrides: Partial<TaskContract> = {}): TaskContract {
  return TaskContractSchema.parse({
    id,
    grade: "contract",
    kind: "implementation",
    title: id,
    objective: `Implement ${id}`,
    role: "engineer-1",
    after: [],
    difficulty: "M",
    inScope: ["src/**"],
    outOfScope: [],
    acceptance: ["checks pass"],
    verifyCommands: [],
    isolation: "worktree",
    status: "todo",
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  });
}

function evidenceFor(
  task: TaskContract,
  attemptId: string,
  baseCommit = "base",
  resultTreeHash = "a".repeat(40),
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

describe("v1.3.3 server runtime field fixes", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  async function setup(mode: "contract" | "team" = "team") {
    const repoRoot = await makeRepo();
    const store = new FsStore(path.join(repoRoot, ".orchestrator", "runs"));
    const gitExec = new GitExec();
    const worktrees = new WorktreeManager(gitExec, repoRoot);
    const verifier = new KernelVerifier(gitExec);
    const mergeQueue = new MergeQueue(gitExec, worktrees, repoRoot);
    const driver = new MockHostDriver({ now: () => NOW });
    const topology = makeReviewTopology();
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
      mode,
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
      await fs.rm(repoRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
    });
    return { repoRoot, store, gitExec, worktrees, verifier, mergeQueue, driver, engine, topology, run };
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

  describe("P1 merge dependency delegation and integrationCommit persistence", () => {
    it("delegates isMergeQueueEntryReadyForIntegration to repair-lineage readiness", async () => {
      const rig = await setup();
      const business = makeTask("business", {
        status: "done",
        evidence: evidenceFor(makeTask("business"), "att-business"),
      });
      const repair = makeTask("business-repair-r1", {
        kind: "repair",
        role: "debugger",
        rootTaskId: "business",
        repairRound: 1,
        status: "done",
        evidence: evidenceFor(makeTask("business-repair-r1"), "att-repair-1"),
      });
      const downstream = makeTask("downstream", { status: "done" });
      const dependentEntry = queueEntry({
        id: "mq-downstream",
        taskId: "downstream",
        attemptId: "att-downstream",
        mergeAfter: ["business"],
        status: "queued",
      });
      const baseState: RunState = {
        ...(await rig.store.loadSnapshot(rig.run.runId))!,
        tasks: { business, "business-repair-r1": repair, downstream },
        mergeQueue: [
          queueEntry({
            id: "mq-business-old",
            taskId: "business",
            attemptId: "att-business",
            status: "merged",
          }),
        ],
      };
      // Only the stale original merged entry exists: the repaired dependency
      // has not merged yet, so the dependent must still be held.
      expect(isMergeQueueEntryReadyForIntegration(baseState, dependentEntry)).toBe(false);

      const withRepairMerge: RunState = {
        ...baseState,
        mergeQueue: [
          ...baseState.mergeQueue,
          queueEntry({
            id: "mq-business-repair",
            taskId: "business-repair-r1",
            attemptId: "att-repair-1",
            status: "merged",
          }),
        ],
      };
      expect(isMergeQueueEntryReadyForIntegration(withRepairMerge, dependentEntry)).toBe(true);
    });

    it("persists integrationCommit on merged entries and advances repair-dependent queued entries", async () => {
      const rig = await setup();
      vi.spyOn(rig.engine, "requestAdvance").mockImplementation(() => undefined);
      const business = makeTask("business", {
        status: "done",
        evidence: evidenceFor(makeTask("business"), "att-business"),
      });
      const repair = makeTask("business-repair-r1", {
        kind: "repair",
        role: "debugger",
        rootTaskId: "business",
        repairRound: 1,
        status: "done",
        evidence: evidenceFor(makeTask("business-repair-r1"), "att-repair-1"),
      });
      const downstream = makeTask("downstream", {
        status: "done",
        evidence: evidenceFor(makeTask("downstream"), "att-downstream"),
      });
      const integrationCommit = "c".repeat(40);
      const state: RunState = {
        ...(await rig.store.loadSnapshot(rig.run.runId))!,
        tasks: { business, "business-repair-r1": repair, downstream },
        mergeQueue: [
          queueEntry({
            id: "mq-business-old",
            taskId: "business",
            attemptId: "att-business",
            status: "merged",
          }),
          queueEntry({
            id: "mq-business-repair",
            taskId: "business-repair-r1",
            attemptId: "att-repair-1",
            status: "merged",
          }),
          queueEntry({
            id: "mq-downstream",
            taskId: "downstream",
            attemptId: "att-downstream",
            mergeAfter: ["business"],
            status: "queued",
          }),
        ],
      };
      await rig.store.saveSnapshotAtomic(state);
      const processSpy = vi.spyOn(rig.mergeQueue, "processEntry").mockResolvedValue({
        outcome: "merged",
        integrationCommit,
        smokeCommandsRun: [],
      });
      const processed = await processMergeQueueForRun(rig.engine, rig.run.runId);
      expect(processed).toEqual({ processed: true, hasMoreQueued: false });
      expect(processSpy).toHaveBeenCalledTimes(1);
      expect(processSpy.mock.calls[0]?.[0].entry.id).toBe("mq-downstream");
      const after = (await rig.store.loadSnapshot(rig.run.runId))!;
      const mergedEntry = after.mergeQueue.find((entry) => entry.id === "mq-downstream");
      expect(mergedEntry?.status).toBe("merged");
      expect(mergedEntry?.integrationCommit).toBe(integrationCommit);
    });
  });

  describe("P2 blocked queued merge wake and diagnostics", () => {
    it("buildAllTasksTerminalNotice reports blocked queued entries instead of staying silent", async () => {
      const rig = await setup();
      const done = makeTask("business", {
        status: "done",
        evidence: evidenceFor(makeTask("business"), "att-business"),
      });
      const blockedEntry = queueEntry({
        id: "mq-blocked",
        taskId: "dep",
        mergeAfter: ["missing-dependency"],
        status: "queued",
      });
      const state: RunState = {
        ...(await rig.store.loadSnapshot(rig.run.runId))!,
        tasks: { business: done },
        mergeQueue: [blockedEntry],
      };
      const notice = buildAllTasksTerminalNotice(state, rig.run.runId);
      expect(notice).not.toBeNull();
      expect(notice?.message).toContain(
        "Blocked queued merge entries: mq-blocked(task=dep, mergeAfter=[missing-dependency]).",
      );

      // Once the dependency is satisfied by a repair-lineage merged entry the
      // queued entry is runnable again, so the terminal notice stays silent.
      const repair = makeTask("missing-dependency-repair-r1", {
        kind: "repair",
        rootTaskId: "missing-dependency",
        status: "done",
        evidence: evidenceFor(makeTask("missing-dependency-repair-r1"), "att-dep-repair"),
      });
      const readyState: RunState = {
        ...state,
        tasks: {
          ...state.tasks,
          "missing-dependency": makeTask("missing-dependency", { status: "done" }),
          "missing-dependency-repair-r1": repair,
        },
        mergeQueue: [
          blockedEntry,
          queueEntry({
            id: "mq-dep-repair",
            taskId: "missing-dependency-repair-r1",
            attemptId: "att-dep-repair",
            status: "merged",
          }),
        ],
      };
      expect(buildAllTasksTerminalNotice(readyState, rig.run.runId)).toBeNull();
    });

    it("member_verdict forces wakeRequired with blocked queued diagnostics and cleans up detached review worktree", async () => {
      const rig = await setup("contract");
      vi.spyOn(rig.engine, "advanceRun").mockResolvedValue(undefined);
      const head = await git(rig.repoRoot, ["rev-parse", "HEAD"]);
      const headTree = await git(rig.repoRoot, ["rev-parse", "HEAD^{tree}"]);
      await seedTasks(rig, [
        makeTaskInput({
          id: "impl",
          title: "Implementation under review",
          role: "engineer-1",
          after: [],
          isolation: "worktree",
          inScope: ["src/**"],
          verifyCommands: [],
          reviewQuorum: 0,
        }),
        makeTaskInput({
          id: "review-1",
          title: "Review implementation",
          kind: "review",
          role: "reviewer-1",
          after: ["impl"],
          reviewedTaskId: "impl",
          isolation: "read-only",
          inScope: [],
          verifyCommands: [],
        }),
      ]);
      const loaded = (await rig.store.loadSnapshot(rig.run.runId))!;
      const implLeased = withLease(
        loaded,
        {
          taskId: "impl",
          role: "engineer-1",
          agentRef: ENGINEER_REF,
          baseCommit: head,
          worktreePath: rig.repoRoot,
          branchName: `orch/${rig.run.runId}/impl`,
        },
        rig.engine.now(),
      );
      const leased = withLease(
        implLeased.state,
        {
          taskId: "review-1",
          role: "reviewer-1",
          agentRef: REVIEWER_REF,
          worktreePath: rig.repoRoot,
        },
        rig.engine.now(),
      );
      const implTask = {
        ...leased.state.tasks.impl!,
        status: "done" as const,
        activeAttemptId: null,
        evidence: evidenceFor(
          leased.state.tasks.impl!,
          implLeased.attemptId,
          head,
          headTree,
        ),
        mergeAfter: ["missing-dependency"],
      };
      const reviewTask = {
        ...leased.state.tasks["review-1"]!,
        status: "doing" as const,
        activeAttemptId: leased.attemptId,
      };
      const prepared: RunState = {
        ...leased.state,
        members: {
          ...leased.state.members,
          "reviewer-1": makeMember("reviewer-1", REVIEWER_REF),
        },
        tasks: {
          ...leased.state.tasks,
          impl: implTask,
          "review-1": reviewTask,
        },
      };
      await rig.store.saveSnapshotAtomic(prepared);
      const detached = await rig.worktrees.provisionDetachedReviewWorktree(
        rig.run.runId,
        "review-1",
        head,
      );
      expect(existsSync(detached.worktreePath)).toBe(true);

      const result = await routeMemberTool(
        rig.engine,
        "member_verdict",
        {
          runId: rig.run.runId,
          taskId: "review-1",
          attemptId: leased.attemptId,
          verdict: "pass",
          summary: "review passed",
        },
        REVIEWER_REF,
      );
      expect(result.isError, result.text).toBeFalsy();
      const after = (await rig.store.loadSnapshot(rig.run.runId))!;
      const blockedNotice = after.captainOutbox.find((item) =>
        item.text.includes("Blocked queued merge entries:"),
      );
      expect(blockedNotice, JSON.stringify(after.captainOutbox)).toBeDefined();
      expect(blockedNotice?.wakeRequired).toBe(true);
      expect(blockedNotice?.text).toContain("mergeAfter=[missing-dependency]");
      expect(existsSync(detached.worktreePath)).toBe(false);
    });
  });

  describe("P3 post-merge detached review checkout, diff fallback, cleanup", () => {
    async function makeIntegratedCommit(rig: Awaited<ReturnType<typeof setup>>) {
      const baseCommit = await git(rig.repoRoot, ["rev-parse", "HEAD"]);
      const branch = `orch/${rig.run.runId}/impl`;
      await git(rig.repoRoot, ["checkout", "-b", branch]);
      await fs.writeFile(
        path.join(rig.repoRoot, "src", "app.ts"),
        "export const value = 2;\n",
        "utf8",
      );
      await git(rig.repoRoot, ["add", "-A"]);
      await git(rig.repoRoot, ["commit", "-m", "impl change"]);
      const integrationCommit = await git(rig.repoRoot, ["rev-parse", "HEAD"]);
      const resultTreeHash = await git(rig.repoRoot, [
        "rev-parse",
        `${integrationCommit}^{tree}`,
      ]);
      await git(rig.repoRoot, ["checkout", "main"]);
      // The task branch is cleaned up after integration; the old worktree is gone.
      await git(rig.repoRoot, ["branch", "-D", branch]);
      return { baseCommit, branch, integrationCommit, resultTreeHash };
    }

    async function seedPostMergeReview(
      rig: Awaited<ReturnType<typeof setup>>,
      opts: { integrationCommit?: string | null; resultTreeHash: string; baseCommit: string; branch: string },
    ) {
      await seedTasks(rig, [
        makeTaskInput({
          id: "impl",
          title: "Implementation",
          role: "engineer-1",
          after: [],
          isolation: "worktree",
          inScope: ["src/**"],
          verifyCommands: [],
          reviewQuorum: 0,
        }),
        makeTaskInput({
          id: "review-1",
          title: "Post-merge review",
          kind: "review",
          role: "reviewer-1",
          after: ["impl"],
          reviewedTaskId: "impl",
          isolation: "read-only",
          inScope: [],
          verifyCommands: [],
        }),
      ]);
      const loaded = (await rig.store.loadSnapshot(rig.run.runId))!;
      const oldWorktree = path.join(rig.repoRoot, ".orchestrator", "old-impl-worktree");
      const leased = withLease(
        loaded,
        {
          taskId: "impl",
          role: "engineer-1",
          agentRef: ENGINEER_REF,
          baseCommit: opts.baseCommit,
          worktreePath: oldWorktree,
          branchName: opts.branch,
        },
        rig.engine.now(),
      );
      const implTask: TaskContract = {
        ...leased.state.tasks.impl!,
        status: "done",
        activeAttemptId: null,
        evidence: evidenceFor(
          leased.state.tasks.impl!,
          leased.attemptId,
          opts.baseCommit,
          opts.resultTreeHash,
        ),
      };
      const reviewTask: TaskContract = {
        ...leased.state.tasks["review-1"]!,
        status: "todo",
      };
      const state: RunState = {
        ...leased.state,
        tasks: {
          ...leased.state.tasks,
          impl: implTask,
          "review-1": reviewTask,
        },
        mergeQueue: [
          queueEntry({
            id: "mq-impl",
            taskId: "impl",
            attemptId: leased.attemptId,
            branchName: opts.branch,
            resultTreeHash: opts.resultTreeHash,
            status: "merged",
            ...(opts.integrationCommit
              ? { integrationCommit: opts.integrationCommit }
              : {}),
          }),
        ],
      };
      await rig.store.saveSnapshotAtomic(state);
      return { leased, state };
    }

    it("auto-checks out a detached read-only worktree for merged tasks and injects merged coordinates plus diff", async () => {
      const rig = await setup();
      vi.spyOn(rig.engine, "requestAdvance").mockImplementation(() => undefined);
      const commits = await makeIntegratedCommit(rig);
      const { state } = await seedPostMergeReview(rig, {
        integrationCommit: commits.integrationCommit,
        resultTreeHash: commits.resultTreeHash,
        baseCommit: commits.baseCommit,
        branch: commits.branch,
      });
      expect(findMergedEntryForReviewedTask(state, state.tasks.impl!)?.integrationCommit).toBe(
        commits.integrationCommit,
      );

      await dispatchReadyTasks(rig.engine, rig.run.runId);
      const spawn = rig.driver.calls.find(
        (call) =>
          call.method === "spawnAgent" &&
          typeof call.spec.role === "string" &&
          call.spec.role.startsWith("reviewer-1"),
      );
      expect(
        spawn,
        JSON.stringify(
          rig.driver.calls.map((call) =>
            call.method === "spawnAgent"
              ? {
                  role: call.spec.role,
                  prompt: call.spec.initialPrompt.slice(0, 300),
                }
              : call.method,
          ),
        ),
      ).toBeDefined();
      if (spawn?.method !== "spawnAgent") return;
      const prompt = spawn.spec.initialPrompt;
      const reviewPath = path.join(
        rig.repoRoot,
        ".orchestrator",
        "wt",
        rig.run.runId,
        "_review-review-1",
      );
      expect(prompt).toContain("<review_target>");
      expect(prompt).toContain(
        `<mergedCommit>${commits.integrationCommit}</mergedCommit>`,
      );
      expect(prompt).toContain(
        `<integrationBranch>orch/${rig.run.runId}/main</integrationBranch>`,
      );
      expect(prompt).toContain("read-only detached snapshot");
      expect(prompt).toContain(`<worktreePath>${reviewPath}</worktreePath>`);
      // Diff fallback went through integrationCommit even though branchName is gone.
      expect(prompt).toContain("<ci_attestation>");
      expect(prompt).toContain("export const value = 2;");
      expect(prompt).toContain("src/app.ts");
      expect(existsSync(path.join(reviewPath, "src", "app.ts"))).toBe(true);
      expect(
        await fs.readFile(path.join(reviewPath, "src", "app.ts"), "utf8"),
      ).toContain("export const value = 2;");
    });

    it("falls back to resultTreeHash for the attestation diff when no integrationCommit is recorded", async () => {
      const rig = await setup();
      vi.spyOn(rig.engine, "requestAdvance").mockImplementation(() => undefined);
      const commits = await makeIntegratedCommit(rig);
      const integrationBranch = `orch/${rig.run.runId}/main`;
      await git(rig.repoRoot, ["branch", integrationBranch, commits.integrationCommit]);
      // Advance the integration branch past the reviewed result tree so the
      // test can tell resultTreeHash fallback apart from integrationBranch.
      await git(rig.repoRoot, ["checkout", integrationBranch]);
      await fs.writeFile(
        path.join(rig.repoRoot, "src", "app.ts"),
        "export const value = 3;\n",
        "utf8",
      );
      await git(rig.repoRoot, ["add", "-A"]);
      await git(rig.repoRoot, ["commit", "-m", "later integration change"]);
      const integrationHead = await git(rig.repoRoot, ["rev-parse", "HEAD"]);
      await git(rig.repoRoot, ["checkout", "main"]);
      await seedPostMergeReview(rig, {
        integrationCommit: null,
        resultTreeHash: commits.resultTreeHash,
        baseCommit: commits.baseCommit,
        branch: commits.branch,
      });
      await dispatchReadyTasks(rig.engine, rig.run.runId);
      const spawn = rig.driver.calls.find(
        (call) =>
          call.method === "spawnAgent" &&
          typeof call.spec.role === "string" &&
          call.spec.role.startsWith("reviewer-1"),
      );
      expect(spawn).toBeDefined();
      if (spawn?.method !== "spawnAgent") return;
      const prompt = spawn.spec.initialPrompt;
      expect(prompt).toContain("<ci_attestation>");
      // The detached checkout fell back to the integration branch head...
      expect(prompt).toContain(`<mergedCommit>${integrationHead}</mergedCommit>`);
      // ...while the attestation diff used evidence.resultTreeHash (value 2),
      // not the later integration branch HEAD (value 3).
      expect(prompt).toContain("+export const value = 2;");
      expect(prompt).not.toContain("+export const value = 3;");
    });

    it("removes detached review worktrees on review task cancel and run close", async () => {
      const rig = await setup();
      vi.spyOn(rig.engine, "advanceRun").mockResolvedValue(undefined);
      const head = await git(rig.repoRoot, ["rev-parse", "HEAD"]);
      await seedTasks(rig, [
        makeTaskInput({
          id: "impl",
          title: "Impl for reviews",
          role: "engineer-1",
          isolation: "worktree",
          inScope: ["src/**"],
          verifyCommands: [],
          reviewQuorum: 0,
        }),
        makeTaskInput({
          id: "review-cancel",
          title: "Review to cancel",
          kind: "review",
          role: "reviewer-1",
          reviewedTaskId: "impl",
          isolation: "read-only",
          inScope: [],
          verifyCommands: [],
        }),
        makeTaskInput({
          id: "review-close",
          title: "Review kept for close",
          kind: "review",
          role: "reviewer-1",
          reviewedTaskId: "impl",
          isolation: "read-only",
          inScope: [],
          verifyCommands: [],
        }),
      ]);
      const cancelDetached = await rig.worktrees.provisionDetachedReviewWorktree(
        rig.run.runId,
        "review-cancel",
        head,
      );
      const closeDetached = await rig.worktrees.provisionDetachedReviewWorktree(
        rig.run.runId,
        "review-close",
        head,
      );
      expect(existsSync(cancelDetached.worktreePath)).toBe(true);
      expect(existsSync(closeDetached.worktreePath)).toBe(true);
      const cancelled = await routeCaptainTool(
        rig.engine,
        "orch_tasks",
        {
          action: "cancel",
          runId: rig.run.runId,
          taskId: "review-cancel",
          reason: "cancel detached review",
        },
        CAPTAIN_REF,
      );
      expect(cancelled.isError, cancelled.text).toBeFalsy();
      expect(existsSync(cancelDetached.worktreePath)).toBe(false);
      expect(existsSync(closeDetached.worktreePath)).toBe(true);
      const closed = await rig.engine.closeRunFromUi(rig.run.runId, {
        reason: "test close cleanup",
        status: "closed",
      });
      expect(closed.ok, closed.message).toBe(true);
      expect(existsSync(closeDetached.worktreePath)).toBe(false);
    });
  });
});
