import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  FsStore,
  isLiveLease,
} from "@baton/core";
import {
  GitExec,
  KernelVerifier,
  MergeQueue,
  WorktreeManager,
} from "@baton/isolation";
import {
  TaskContractSchema,
  type AgentRef,
  type AttemptLease,
  type RunState,
  type TaskContract,
} from "@baton/protocol";
import {
  MockHostDriver,
  OrchestratorEngine,
  ToolRouter,
  buildAllTasksTerminalNotice,
  dispatchReadyTasks,
  eventToCaptainNotice,
} from "@baton/server";
import { resolveDispatchRole } from "../src/engine-dispatch.js";
import { computeFinalReviewTarget } from "../src/run-review.js";
import { buildScopedReviewExecutionPacket } from "../src/scoped-review-packet.js";
import {
  makeMember,
  makeRunState,
  makeTeamRole,
  makeTopology,
} from "../../core/test/fixtures.js";
import { commitFile } from "../../isolation/test/helpers.js";

const NOW = 1_736_000_000_000;
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

function makeAgent(agentId: string): AgentRef {
  return { hostId: "local", workspaceId: "ws-main", agentId };
}

function makeContractTopology() {
  return makeTopology({
    name: "hybrid-team",
    description: "Test topology",
    maxActiveMembers: 6,
    roles: [
      makeTeamRole({
        id: "engineer",
        permissions: "write",
        allowBash: true,
        maxConcurrency: 2,
        enabledInModes: ["delegation", "team", "contract"],
        provider: "mock",
        model: "mock-eng",
      }),
      makeTeamRole({
        id: "reviewer",
        permissions: "read-only",
        allowBash: false,
        maxConcurrency: 1,
        enabledInModes: ["team", "contract"],
        provider: "mock",
        model: "mock-rev",
      }),
    ],
  });
}

describe("delivery review gate, stalled lease liveness, and retired role respawn", () => {
  it("reports pending final review in all_tasks_terminal instead of ready for delivery and wakes on delivery pass", () => {
    const baseState = makeRunState({
      mode: "contract",
      status: "active",
      tasks: {
        T1: TaskContractSchema.parse({
          id: "T1",
          grade: "contract",
          kind: "implementation",
          title: "Slice 1",
          objective: "Done slice",
          role: "engineer-1",
          isolation: "worktree",
          status: "done",
          createdAt: NOW,
          updatedAt: NOW,
        }),
      },
      mergeQueue: [],
    });

    const pending = buildAllTasksTerminalNotice(baseState, baseState.runId, {
      code: "ERR_REVIEW_GATE_PENDING",
      message: "Cannot deliver run before 1 current full-scope review passes",
      hint: "Need 1 pass",
      nextSteps: [],
      details: {
        reason: "final_review_required",
        scope: "delivery",
        quorum: 1,
        passedCount: 0,
        remainingCount: 1,
        allowedRoles: ["reviewer", "specialist"],
        targetHead: "6be820c5",
      },
    });
    expect(pending).not.toBeNull();
    expect(pending!.message).not.toContain("ready for delivery");
    expect(pending!.message).toContain('reviewScope="delivery"');
    expect(pending!.message).toContain("0/1 passed");
    expect(pending!.message).toContain("reviewer, specialist");
    expect(pending!.message).toContain("do not call orch_run(close)");

    const ready = buildAllTasksTerminalNotice(baseState, baseState.runId, null);
    expect(ready).not.toBeNull();
    expect(ready!.message).toContain("ready for delivery");
    expect(ready!.dedupKey).not.toBe(pending!.dedupKey);

    const deliveryVerdictNotice = eventToCaptainNotice({
      seq: 1,
      runId: baseState.runId,
      at: NOW,
      type: "review.verdict",
      taskId: "DELIVERY-REVIEW",
      reviewScope: "delivery",
      reviewTargetHead: "6be820c5",
      verdict: "pass",
      summary: "All good",
    });
    expect(deliveryVerdictNotice?.checkTerminal).toBe(true);
  });

  it("injects XML-escaped <passed_slice_reviews> with note refs into delivery review packets", async () => {
    const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "baton-deliv-pkt-"));
    tempDirs.push(repoRoot);
    const git = new GitExec();
    await git.run(repoRoot, ["init", "-b", "main"]);
    await git.run(repoRoot, ["config", "user.email", "test@example.com"]);
    await git.run(repoRoot, ["config", "user.name", "Test"]);
    const baseHead = await commitFile(git, repoRoot, "src/a.ts", "export const a = 1;\n", "base");
    await git.run(repoRoot, ["checkout", "-b", "orch/run-pkt/main"]);
    const targetHead = await commitFile(git, repoRoot, "src/a.ts", "export const a = 2;\n", "slice 1");

    const store = new FsStore(path.join(repoRoot, ".orchestrator", "runs"));
    const driver = new MockHostDriver();
    const verifier = new KernelVerifier(git);
    const worktrees = new WorktreeManager(git, repoRoot);
    const mergeQueue = new MergeQueue(git, verifier, worktrees);
    const engine = new OrchestratorEngine({
      store,
      driver,
      verifier,
      worktrees,
      mergeQueue,
      now: () => NOW,
    });

    const state: RunState = {
      ...makeRunState({
        runId: "run-pkt",
        repoRoot,
        mode: "contract",
        status: "active",
        baseBranch: "main",
        integrationBranch: "orch/run-pkt/main",
        runBaseHead: baseHead,
      }),
      tasks: {
        S1: TaskContractSchema.parse({
          id: "S1",
          grade: "contract",
          kind: "implementation",
          title: "Slice 1",
          objective: "Update a.ts",
          role: "engineer-1",
          isolation: "worktree",
          status: "done",
          createdAt: NOW,
          updatedAt: NOW,
        }),
        "S1-review": TaskContractSchema.parse({
          id: "S1-review",
          grade: "contract",
          kind: "review",
          title: "Review S1",
          objective: "Verify S1 against note:spec-s1",
          role: "reviewer",
          isolation: "read-only",
          reviewedTaskId: "S1",
          reviewScope: "task",
          status: "done",
          verdict: {
            verdict: "pass",
            reviewerRef: makeAgent("rev-1"),
            reviewerRole: "reviewer",
            summary: "Verified cleanly <ok> see note:review-S1-r1",
            verdictStartTreeHash: "tree-s1",
            submittedAt: NOW + 1,
          },
          createdAt: NOW + 1,
          updatedAt: NOW + 1,
        }),
        "DELIVERY-REVIEW": TaskContractSchema.parse({
          id: "DELIVERY-REVIEW",
          grade: "contract",
          kind: "review",
          title: "Delivery review",
          objective: "Audit final delivery",
          role: "reviewer",
          isolation: "worktree",
          reviewScope: "delivery",
          reviewTargetHead: targetHead,
          status: "todo",
          createdAt: NOW + 2,
          updatedAt: NOW + 2,
        }),
      },
    };
    const target = await computeFinalReviewTarget(verifier, state, "delivery");
    expect(target.head).toBe(targetHead);

    const packet = await buildScopedReviewExecutionPacket(
      engine,
      state,
      state.tasks["DELIVERY-REVIEW"] as TaskContract,
    );
    expect(packet).toContain('<passed_slice_reviews total="1" shown="1">');
    expect(packet).toContain('reviewTaskId="S1-review"');
    expect(packet).toContain('reviewedTaskId="S1"');
    expect(packet).toContain('refs="note:review-S1-r1,note:spec-s1"');
    expect(packet).toContain("Verified cleanly &lt;ok&gt; see note:review-S1-r1");
    expect(packet).toContain("Prioritize cross-slice seams");
    expect(packet).toContain("mechanically re-reading every already-passed slice file");
  });

  it("ignores historical stalled leases in isLiveLease, orch_status, and slot resolution", async () => {
    const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "baton-stalled-fix-"));
    tempDirs.push(repoRoot);
    const store = new FsStore(path.join(repoRoot, ".orchestrator", "runs"));
    const driver = new MockHostDriver();
    const git = new GitExec();
    const verifier = new KernelVerifier(git);
    const worktrees = new WorktreeManager(git, repoRoot);
    const mergeQueue = new MergeQueue(git, verifier, worktrees);
    const engine = new OrchestratorEngine({
      store,
      driver,
      verifier,
      worktrees,
      mergeQueue,
      now: () => NOW,
    });
    const topology = makeContractTopology();
    const captainRef = makeAgent("captain");
    const doneTask = TaskContractSchema.parse({
      id: "T-STALLED-DONE",
      grade: "contract",
      kind: "implementation",
      title: "Recovered task",
      objective: "Done after stall renewal",
      role: "engineer-1",
      isolation: "worktree",
      status: "done",
      activeAttemptId: null,
      leaseEpoch: 2,
      createdAt: NOW,
      updatedAt: NOW + 10,
    });
    const historicalStalledLease: AttemptLease = {
      attemptId: "att-old-stalled",
      taskId: doneTask.id,
      role: "engineer-1",
      agentRef: makeAgent("eng-1"),
      leaseEpoch: 1,
      contractRevision: 1,
      baseCommit: null,
      worktreePath: null,
      branchName: null,
      status: "stalled",
      startedAt: NOW,
      lastActivityAt: NOW,
      remindersSent: 2,
      stallGraceCount: 0,
      stallGraceUntil: null,
      degradedCapabilities: [],
    };
    const state: RunState = {
      ...makeRunState({
        runId: "run-stalled",
        repoRoot,
        mode: "contract",
        status: "active",
        captainRef,
        teamTopology: topology,
        enabledRoles: ["engineer", "reviewer"],
      }),
      tasks: { [doneTask.id]: doneTask },
      leases: { [historicalStalledLease.attemptId]: historicalStalledLease },
      members: {
        "engineer-1": makeMember("engineer-1", makeAgent("eng-1"), {
          state: "idle",
        }),
      },
    };
    await store.saveSnapshotAtomic(state);

    expect(isLiveLease(state, historicalStalledLease)).toBe(false);

    // Slot engineer-1 is reusable in an active run despite historical stalled lease
    const resolved = resolveDispatchRole(state, "engineer", topology);
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.value.instance).toBe("engineer-1");
    }

    const router = new ToolRouter(engine);
    const statusRes = await router.callCaptainTool(
      "orch_status",
      { runId: state.runId },
      captainRef,
    );
    expect(statusRes.isError).toBeFalsy();
    const payload = statusRes.data as { stalledTaskIds: string[] };
    expect(payload.stalledTaskIds).toEqual([]);
  });

  it("releases an idle member slot on unexpected agent_closed in an active run so the singleton role can respawn", async () => {
    const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "baton-respawn-"));
    tempDirs.push(repoRoot);
    const git = new GitExec();
    await git.run(repoRoot, ["init", "-b", "main"]);
    await git.run(repoRoot, ["config", "user.email", "test@example.com"]);
    await git.run(repoRoot, ["config", "user.name", "Test"]);
    await commitFile(git, repoRoot, "src/index.ts", "export const x = 1;\n", "init");

    const store = new FsStore(path.join(repoRoot, ".orchestrator", "runs"));
    const driver = new MockHostDriver();
    const verifier = new KernelVerifier(git);
    const worktrees = new WorktreeManager(git, repoRoot);
    const mergeQueue = new MergeQueue(git, verifier, worktrees);
    const engine = new OrchestratorEngine({
      store,
      driver,
      verifier,
      worktrees,
      mergeQueue,
      now: () => NOW,
    });
    const topology = makeContractTopology();
    const oldRef = makeAgent("rev-idle-closed");
    const task = TaskContractSchema.parse({
      id: "T-RESEARCH",
      grade: "light",
      kind: "research",
      title: "Inspect repo",
      objective: "Read-only check",
      role: "reviewer",
      isolation: "read-only",
      status: "todo",
      createdAt: NOW,
      updatedAt: NOW,
    });
    const state: RunState = {
      ...makeRunState({
        runId: "run-respawn",
        repoRoot,
        mode: "contract",
        status: "active",
        teamTopology: topology,
        enabledRoles: ["engineer", "reviewer"],
      }),
      tasks: {},
      members: {
        reviewer: makeMember("reviewer", oldRef, { state: "idle" }),
      },
    };
    await store.saveSnapshotAtomic(state);

    // Unexpected idle closure in an active run releases the slot instead of retiring it
    await engine.handleHostEvent({
      type: "agent_closed",
      agentRef: oldRef,
      at: NOW + 1,
    });
    const afterClose = (await store.loadSnapshot(state.runId))!;
    expect(afterClose.members["reviewer"]).toBeUndefined();

    // Add a new task targeting the singleton role and confirm a fresh agent spawns
    await store.withRunLock(state.runId, async () => {
      const cur = (await store.loadSnapshot(state.runId))!;
      await engine.persistAndEmit(
        {
          ...cur,
          tasks: { ...cur.tasks, [task.id]: task },
        },
        [],
      );
    });
    await dispatchReadyTasks(engine, state.runId);
    const after = (await store.loadSnapshot(state.runId))!;
    expect(after.tasks["T-RESEARCH"]!.status).toBe("doing");
    expect(after.members["reviewer"]!.state).toBe("working");
    expect(after.members["reviewer"]!.agentRef.agentId).not.toBe(oldRef.agentId);
    expect(
      after.captainOutbox.some((item) => item.text.includes("[member_retired]")),
    ).toBe(false);
  });
});
