import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  FsStore,
  addTasksToRun,
  enqueueMemberPendingDelivery,
  issueLease,
  resumePausedRun,
} from "@baton/core";
import {
  GitExec,
  KernelVerifier,
  MergeQueue,
  WorktreeManager,
} from "@baton/isolation";
import {
  CAPTAIN_TOOL_METADATA,
  OrchTasksInputSchema,
  type AgentRef,
} from "@baton/protocol";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  McpAuthAuthority,
  McpServerTransport,
  MockHostDriver,
  OrchestratorEngine,
  ToolRouter,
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
  workspaceId: "ws-park",
  agentId: "captain-1",
};

const UNAUTHORIZED_REF: AgentRef = {
  hostId: "local",
  workspaceId: "ws-park",
  agentId: "outsider-1",
};

async function createTempRepo(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "orch-parked-"));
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
  await fs.writeFile(path.join(dir, "README.md"), "# test\n", "utf8");
  await runGit(["add", "-A"]);
  await runGit(["commit", "-m", "init"]);
  return dir;
}

describe("server parked state (orch_tasks park/unpark & member boundaries)", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  async function setup() {
    const repoRoot = await createTempRepo();
    tempDirs.push(repoRoot);
    const store = new FsStore(path.join(repoRoot, ".orchestrator", "runs"));
    const git = new GitExec();
    const worktrees = new WorktreeManager(git, repoRoot);
    const verifier = new KernelVerifier(git);
    const mergeQueue = new MergeQueue(git, worktrees, repoRoot);
    const driver = new MockHostDriver();
    const auth = new McpAuthAuthority("park-test-secret");
    const engine = new OrchestratorEngine({
      store,
      driver,
      worktrees,
      verifier,
      mergeQueue,
      mcpAuth: auth,
      sweepIntervalMs: 0,
      loadTeams: async () => ({
        "default-dev": makeTopology({
          roles: [
            ...makeTopology().roles,
            makeTeamRole({
              id: "reviewer-1",
              permissions: "read-only",
              allowBash: false,
              maxConcurrency: 1,
              enabledInModes: ["delegation", "team", "contract"],
              provider: "google",
              model: "gemini-helium",
              thinking: "high",
              whenToUse: "Independent review",
            }),
          ],
        }),
      }),
    });

    const created = await engine.createRun({
      repoRoot,
      baseBranch: "main",
      teamName: "default-dev",
      mode: "team",
      gate: "auto",
      language: "zh",
      captainRef: CAPTAIN_REF,
    });
    const now = engine.now();

    const spawnedMember = await driver.spawnAgent({
      runId: created.runId,
      role: "engineer-1",
      hostId: "local",
      workspaceId: CAPTAIN_REF.workspaceId,
      title: "engineer-1",
      cwd: repoRoot,
      endpoint: { provider: "mock", model: "mock-1" },
      systemPrompt: "",
      initialPrompt: "",
      env: {},
      labels: {},
      transportMode: "direct-mcp",
    });
    const spawnedReviewer = await driver.spawnAgent({
      runId: created.runId,
      role: "reviewer-1",
      hostId: "local",
      workspaceId: CAPTAIN_REF.workspaceId,
      title: "reviewer-1",
      cwd: repoRoot,
      endpoint: { provider: "mock", model: "mock-1" },
      systemPrompt: "",
      initialPrompt: "",
      env: {},
      labels: {},
      transportMode: "direct-mcp",
    });
    const memberRef = spawnedMember.agentRef;
    const reviewerRef = spawnedReviewer.agentRef;

    const added = addTasksToRun(
      {
        ...created,
        status: "active",
        members: {
          "engineer-1": makeMember("engineer-1", memberRef),
          "reviewer-1": makeMember("reviewer-1", reviewerRef),
        },
      },
      [
        makeTaskInput({
          id: "FIX-1",
          title: "Upstream fix",
          kind: "implementation",
          grade: "light",
          isolation: "shared-soft",
          inScope: ["src/fix.ts"],
        }),
        makeTaskInput({
          id: "T1",
          title: "Main slice",
          kind: "implementation",
          grade: "light",
          isolation: "shared-soft",
          inScope: ["src/main.ts"],
          planApprovalRequired: true,
        }),
        makeTaskInput({
          id: "REV-1",
          title: "Review fix",
          kind: "review",
          role: "reviewer-1",
          grade: "light",
          isolation: "read-only",
          reviewedTaskId: "FIX-1",
          inScope: [],
        }),
      ],
      now,
    );
    if (!added.ok) throw new Error(added.error.message);

    const leasedT1 = issueLease(
      added.value.state,
      {
        taskId: "T1",
        role: "engineer-1",
        agentRef: memberRef,
        baseCommit: null,
        worktreePath: repoRoot,
        branchName: null,
      },
      now + 1,
    );
    if (!leasedT1.ok) throw new Error(leasedT1.error.message);

    const leasedRev = issueLease(
      leasedT1.value.state,
      {
        taskId: "REV-1",
        role: "reviewer-1",
        agentRef: reviewerRef,
        baseCommit: null,
        worktreePath: null,
        branchName: null,
      },
      now + 2,
    );
    if (!leasedRev.ok) throw new Error(leasedRev.error.message);

    await store.saveSnapshotAtomic(leasedRev.value.state);
    return {
      engine,
      store,
      driver,
      auth,
      runId: created.runId,
      memberRef,
      reviewerRef,
      t1AttemptId: leasedT1.value.lease.attemptId,
      revAttemptId: leasedRev.value.lease.attemptId,
    };
  }

  it("validates bilingual park/unpark schemas and metadata", () => {
    expect(CAPTAIN_TOOL_METADATA.orch_tasks.description).toContain(
      "waiting_dependency",
    );
    expect(CAPTAIN_TOOL_METADATA.orch_tasks.description).toContain("暂挂");

    const parsedPark = OrchTasksInputSchema.parse({
      action: "park",
      runId: "r1",
      taskId: "T1",
      reason: "wait for FIX-1",
      waitingForTaskIds: ["FIX-1"],
    });
    expect(parsedPark.action).toBe("park");

    const parsedUnpark = OrchTasksInputSchema.parse({
      action: "unpark",
      runId: "r1",
      taskId: "T1",
      reason: "FIX-1 done",
    });
    expect(parsedUnpark.action).toBe("unpark");
  });

  it("enforces captain auth, parks/unparks in-place, notifies original member, and guards member write/done tools", async () => {
    const {
      engine,
      store,
      driver,
      runId,
      memberRef,
      reviewerRef,
      t1AttemptId,
      revAttemptId,
    } = await setup();

    // Non-captain cannot park or unpark
    const deniedPark = await routeCaptainTool(
      engine,
      "orch_tasks",
      {
        action: "park",
        runId,
        taskId: "T1",
        reason: "unauthorized",
      },
      UNAUTHORIZED_REF,
    );
    expect(deniedPark.isError).toBe(true);
    expect((deniedPark.data as { code: string }).code).toBe(
      "ERR_PERMISSION_DENIED",
    );

    // Captain parks T1 waiting for FIX-1
    const parked = await routeCaptainTool(
      engine,
      "orch_tasks",
      {
        action: "park",
        runId,
        taskId: "T1",
        reason: "waiting for FIX-1",
        waitingForTaskIds: ["FIX-1"],
      },
      CAPTAIN_REF,
    );
    expect(parked.isError).toBeFalsy();
    const parkedData = parked.data as Record<string, unknown>;
    expect(parkedData.status).toBe("waiting_dependency");
    expect(parkedData.taskStatus).toBe("waiting_dependency");
    expect(parkedData.attemptId).toBe(t1AttemptId);
    expect(parkedData.leaseEpoch).toBe(1);
    expect(parkedData.waitingForTaskIds).toEqual(["FIX-1"]);

    // orch_status surfaces parkedTaskIds separately from stalledTaskIds
    const status = await routeCaptainTool(
      engine,
      "orch_status",
      { runId },
      CAPTAIN_REF,
    );
    expect(status.isError).toBeFalsy();
    const statusData = status.data as {
      parkedTaskIds: string[];
      stalledTaskIds: string[];
    };
    expect(statusData.parkedTaskIds).toEqual(["T1"]);
    expect(statusData.stalledTaskIds).toEqual([]);

    // Non-captain cannot unpark
    const deniedUnpark = await routeCaptainTool(
      engine,
      "orch_tasks",
      {
        action: "unpark",
        runId,
        taskId: "T1",
        reason: "unauthorized",
      },
      UNAUTHORIZED_REF,
    );
    expect(deniedUnpark.isError).toBe(true);
    expect((deniedUnpark.data as { code: string }).code).toBe(
      "ERR_PERMISSION_DENIED",
    );

    // Member CAN still call member_report while parked (both with and without attemptId)
    const reportWithAttempt = await routeMemberTool(
      engine,
      "member_report",
      {
        runId,
        kind: "progress",
        text: "Still parked waiting on FIX-1",
        attemptId: t1AttemptId,
      },
      memberRef,
    );
    expect(reportWithAttempt.isError).toBeFalsy();
    expect((reportWithAttempt.data as Record<string, unknown>).leaseStatus).toBe(
      "waiting_dependency",
    );

    const reportWithoutAttempt = await routeMemberTool(
      engine,
      "member_report",
      {
        runId,
        kind: "question",
        text: "Is FIX-1 merged yet?",
      },
      memberRef,
    );
    expect(reportWithoutAttempt.isError).toBeFalsy();
    expect(
      (reportWithoutAttempt.data as Record<string, unknown>).leaseStatus,
    ).toBe("waiting_dependency");

    // Member write/done/release/plan/propose_subtask MUST fail with clear waiting_dependency guidance
    const doneRes = await routeMemberTool(
      engine,
      "member_task",
      {
        action: "done",
        runId,
        taskId: "T1",
        attemptId: t1AttemptId,
        summary: "premature done",
      },
      memberRef,
    );
    expect(doneRes.isError).toBe(true);
    const doneData = doneRes.data as {
      code: string;
      message: string;
      hint: string;
      details: { leaseStatus: string };
    };
    expect(doneData.code).toBe("ERR_INVALID_STATE");
    expect(doneData.details.leaseStatus).toBe("waiting_dependency");
    expect(doneData.message).toContain("waiting_dependency");
    expect(doneData.hint).toContain("unpark");

    const releaseRes = await routeMemberTool(
      engine,
      "member_task",
      {
        action: "release",
        runId,
        taskId: "T1",
        attemptId: t1AttemptId,
        reason: "oops",
      },
      memberRef,
    );
    expect(releaseRes.isError).toBe(true);
    expect((releaseRes.data as { code: string }).code).toBe("ERR_INVALID_STATE");
    expect((releaseRes.data as { message: string }).message).toContain(
      "waiting_dependency",
    );

    const proposeRes = await routeMemberTool(
      engine,
      "member_task",
      {
        action: "propose_subtask",
        runId,
        parentTaskId: "T1",
        attemptId: t1AttemptId,
        title: "Sub",
        objective: "Sub obj",
        rationale: "Need sub",
      },
      memberRef,
    );
    expect(proposeRes.isError).toBe(true);
    expect((proposeRes.data as { code: string }).code).toBe("ERR_INVALID_STATE");

    const planRes = await routeMemberTool(
      engine,
      "member_plan",
      {
        action: "submit",
        runId,
        taskId: "T1",
        attemptId: t1AttemptId,
        planText: "Plan while parked",
      },
      memberRef,
    );
    expect(planRes.isError).toBe(true);
    expect((planRes.data as { code: string }).code).toBe("ERR_INVALID_STATE");

    // Parked review task also blocks member_verdict with clear waiting_dependency guidance
    const parkRev = await routeCaptainTool(
      engine,
      "orch_tasks",
      {
        action: "park",
        runId,
        taskId: "REV-1",
        reason: "waiting for FIX-1",
      },
      CAPTAIN_REF,
    );
    expect(parkRev.isError).toBeFalsy();

    const verdictRes = await routeMemberTool(
      engine,
      "member_verdict",
      {
        runId,
        taskId: "REV-1",
        attemptId: revAttemptId,
        verdict: "pass",
        summary: "premature pass",
      },
      reviewerRef,
    );
    expect(verdictRes.isError).toBe(true);
    expect((verdictRes.data as { code: string }).code).toBe("ERR_INVALID_STATE");
    expect((verdictRes.data as { message: string }).message).toContain(
      "waiting_dependency",
    );

    // Captain unparks T1 -> preserves attemptId/leaseEpoch, resets remindersSent, notifies member
    const beforeState = await store.loadSnapshot(runId);
    expect(beforeState).not.toBeNull();
    await store.saveSnapshotAtomic({
      ...beforeState!,
      leases: {
        ...beforeState!.leases,
        [t1AttemptId]: {
          ...beforeState!.leases[t1AttemptId]!,
          remindersSent: 2,
          lastActivityAt: 123,
        },
      },
    });

    const unparked = await routeCaptainTool(
      engine,
      "orch_tasks",
      {
        action: "unpark",
        runId,
        taskId: "T1",
        reason: "FIX-1 merged",
      },
      CAPTAIN_REF,
    );
    expect(unparked.isError).toBeFalsy();
    const unparkData = unparked.data as Record<string, unknown>;
    expect(unparkData.status).toBe("active");
    expect(unparkData.taskStatus).toBe("doing");
    expect(unparkData.attemptId).toBe(t1AttemptId);
    expect(unparkData.leaseEpoch).toBe(1);
    expect(unparkData.remindersSent).toBe(0);
    expect(Number(unparkData.lastActivityAt)).toBeGreaterThan(123);
    expect(unparkData.notified).toBe(true);

    // Verify notification sent to original member includes original attemptId and leaseEpoch
    const sentToMember = driver.calls.filter(
      (c): c is Extract<(typeof driver.calls)[number], { method: "sendMessage" }> =>
        c.method === "sendMessage" && c.agentRef.agentId === memberRef.agentId,
    );
    expect(sentToMember).toHaveLength(1);
    expect(sentToMember[0]!.text).toContain("T1");
    expect(sentToMember[0]!.text).toContain(t1AttemptId);
    expect(sentToMember[0]!.text).toContain("leaseEpoch=1");
    expect(sentToMember[0]!.text).toContain("FIX-1 merged");

    // Reassigning a parked task (REV-1) cleanly revokes its parked lease and advances with a fresh epoch
    const reassigned = await routeCaptainTool(
      engine,
      "orch_tasks",
      {
        action: "reassign",
        runId,
        taskId: "REV-1",
        targetRole: "reviewer-1",
        reason: "refresh reviewer",
      },
      CAPTAIN_REF,
    );
    expect(reassigned.isError).toBeFalsy();
    const afterReassign = await store.loadSnapshot(runId);
    expect(afterReassign?.leases[revAttemptId]?.status).toBe("revoked");
    expect(afterReassign?.tasks["REV-1"]?.activeAttemptId).not.toBe(revAttemptId);
    expect(afterReassign?.tasks["REV-1"]?.leaseEpoch).toBe(2);

    // Park and cancel T1 -> cleanly revokes parked lease and sets task status to cancelled
    const reParked = await routeCaptainTool(
      engine,
      "orch_tasks",
      {
        action: "park",
        runId,
        taskId: "T1",
        reason: "waiting again",
      },
      CAPTAIN_REF,
    );
    expect(reParked.isError).toBeFalsy();
    const cancelled = await routeCaptainTool(
      engine,
      "orch_tasks",
      {
        action: "cancel",
        runId,
        taskId: "T1",
        reason: "no longer needed",
      },
      CAPTAIN_REF,
    );
    expect(cancelled.isError).toBeFalsy();
    const afterCancel = await store.loadSnapshot(runId);
    expect(afterCancel?.tasks["T1"]?.status).toBe("cancelled");
    expect(afterCancel?.tasks["T1"]?.activeAttemptId).toBeNull();
    expect(afterCancel?.leases[t1AttemptId]?.status).toBe("revoked");
  });

  it("queues unpark resume notice into pendingDeliveries when member host is offline", async () => {
    const { engine, store, driver, runId, memberRef, t1AttemptId } =
      await setup();

    const parked = await routeCaptainTool(
      engine,
      "orch_tasks",
      {
        action: "park",
        runId,
        taskId: "T1",
        reason: "wait for FIX-1",
      },
      CAPTAIN_REF,
    );
    expect(parked.isError).toBeFalsy();

    await driver.archiveAgent(memberRef);

    const unparked = await routeCaptainTool(
      engine,
      "orch_tasks",
      {
        action: "unpark",
        runId,
        taskId: "T1",
        reason: "ready now",
      },
      CAPTAIN_REF,
    );
    expect(unparked.isError).toBeFalsy();
    const data = unparked.data as Record<string, unknown>;
    expect(data.status).toBe("active");
    expect(data.taskStatus).toBe("doing");
    expect(data.attemptId).toBe(t1AttemptId);
    expect(data.leaseEpoch).toBe(1);
    expect(data.notified).toBe(false);
    expect(data.queuedForRetry).toBe(true);

    const snap = await store.loadSnapshot(runId);
    const pending = snap?.members["engineer-1"]?.pendingDeliveries ?? [];
    expect(pending.length).toBeGreaterThan(0);
    expect(pending[0]!.text).toContain(t1AttemptId);
    expect(pending[0]!.text).toContain("leaseEpoch=1");
  });

  it("delivers parked member_report through flushCaptainOutbox and drains parked pendingDeliveries (PARK-01)", async () => {
    const { engine, store, driver, runId, t1AttemptId, memberRef } =
      await setup();

    // Register a real mock captain agent so driver.sendMessage accepts outbox flushes
    const initSnap = await store.loadSnapshot(runId);
    const spawnedCaptain = await driver.spawnAgent({
      runId,
      role: "captain",
      hostId: "local",
      workspaceId: CAPTAIN_REF.workspaceId,
      title: "captain",
      cwd: initSnap!.repoRoot,
      endpoint: { provider: "mock", model: "mock-1" },
      systemPrompt: "",
      initialPrompt: "",
      env: {},
      labels: {},
      transportMode: "direct-mcp",
    });
    const captainRef = spawnedCaptain.agentRef;
    await store.saveSnapshotAtomic({
      ...initSnap!,
      captainRef,
    });

    const parked = await routeCaptainTool(
      engine,
      "orch_tasks",
      {
        action: "park",
        runId,
        taskId: "T1",
        reason: "waiting on FIX-1",
      },
      captainRef,
    );
    expect(parked.isError).toBeFalsy();

    const blockerReport = await routeMemberTool(
      engine,
      "member_report",
      {
        runId,
        attemptId: t1AttemptId,
        kind: "blocker",
        text: "Still blocked on FIX-1 contract",
      },
      memberRef,
    );
    expect(blockerReport.isError).toBeFalsy();

    const questionReport = await routeMemberTool(
      engine,
      "member_report",
      {
        runId,
        attemptId: t1AttemptId,
        kind: "question",
        text: "Should T1 keep old helper signature?",
      },
      memberRef,
    );
    expect(questionReport.isError).toBeFalsy();

    const flushed = await engine.flushCaptainOutbox(runId);
    expect(flushed).toBe(true);

    const captainMessages = driver.calls.filter(
      (c): c is Extract<(typeof driver.calls)[number], { method: "sendMessage" }> =>
        c.method === "sendMessage" && c.agentRef.agentId === captainRef.agentId,
    );
    expect(captainMessages.length).toBeGreaterThan(0);
    const combined = captainMessages.map((m) => m.text).join("\n");
    expect(combined).toContain("Still blocked on FIX-1 contract");
    expect(combined).toContain("Should T1 keep old helper signature?");

    const afterFlush = await store.loadSnapshot(runId);
    expect(afterFlush?.captainOutbox.every((item) => item.dropReason !== "stale_lease_or_task")).toBe(true);

    // Enqueue pending delivery while parked keeps leaseEpoch/attemptId binding and drains cleanly
    const enq = enqueueMemberPendingDelivery(
      afterFlush!,
      "engineer-1",
      {
        from: "captain",
        text: "Parked update for T1",
        taskId: "T1",
      },
      engine.now(),
    );
    expect(enq.ok).toBe(true);
    if (!enq.ok) return;
    expect(enq.value.delivery.attemptId).toBe(t1AttemptId);
    expect(enq.value.delivery.leaseEpoch).toBe(1);
    await store.saveSnapshotAtomic(enq.value.state);

    const drainedCount = await engine.retryMemberPendingDeliveries(runId, "engineer-1");
    expect(drainedCount).toBe(1);
    const sentToMember = driver.calls.filter(
      (c): c is Extract<(typeof driver.calls)[number], { method: "sendMessage" }> =>
        c.method === "sendMessage" &&
        c.agentRef.agentId === memberRef.agentId &&
        c.text.includes("Parked update for T1"),
    );
    expect(sentToMember).toHaveLength(1);
  });

  it("preserves attention on turn_finished and protects L1/L2 concurrent writer guards when parked (PARK-02)", async () => {
    const { engine, store, driver, runId, t1AttemptId, memberRef } =
      await setup();

    const parked = await routeCaptainTool(
      engine,
      "orch_tasks",
      {
        action: "park",
        runId,
        taskId: "T1",
        reason: "waiting on FIX-1",
      },
      CAPTAIN_REF,
    );
    expect(parked.isError).toBeFalsy();

    // turn_finished while parked must invoke engine.handleHostEvent, update lastSeenAt,
    // preserve member.state === "attention" and activeAttemptId, and send no L1 reminder.
    const beforeTurn = driver.calls.length;
    const turnAt = engine.now() + 100;
    await engine.handleHostEvent({
      type: "turn_finished",
      agentRef: memberRef,
      at: turnAt,
    });
    const afterTurn = await store.loadSnapshot(runId);
    expect(afterTurn?.members["engineer-1"]?.state).toBe("attention");
    expect(afterTurn?.members["engineer-1"]?.activeAttemptId).toBe(t1AttemptId);
    expect(afterTurn?.members["engineer-1"]?.lastSeenAt).toBe(turnAt);
    const l1Reminders = driver.calls
      .slice(beforeTurn)
      .filter(
        (c): c is Extract<(typeof driver.calls)[number], { method: "sendMessage" }> =>
          c.method === "sendMessage" && c.agentRef.agentId === memberRef.agentId,
      );
    expect(l1Reminders).toHaveLength(0);

    // advanceRun must NOT dispatch FIX-1 onto parked engineer-1 even though FIX-1 is todo & ready
    await engine.advanceRun(runId);
    const afterAdvanceL2 = await store.loadSnapshot(runId);
    expect(afterAdvanceL2?.members["engineer-1"]?.activeAttemptId).toBe(t1AttemptId);
    expect(afterAdvanceL2?.tasks["FIX-1"]?.activeAttemptId).toBeNull();
    expect(afterAdvanceL2?.tasks["FIX-1"]?.status).toBe("todo");

    // In L1 (delegation) mode, parked writer T1 blocks dispatching a 2nd concurrent writer FIX-2 (even to engineer-2)
    const eng2 = await driver.spawnAgent({
      runId,
      role: "engineer-2",
      hostId: "local",
      workspaceId: CAPTAIN_REF.workspaceId,
      title: "engineer-2",
      cwd: afterAdvanceL2!.repoRoot,
      endpoint: { provider: "mock", model: "mock-1" },
      systemPrompt: "",
      initialPrompt: "",
      env: {},
      labels: {},
      transportMode: "direct-mcp",
    });
    const withEng2 = addTasksToRun(
      {
        ...afterAdvanceL2!,
        members: {
          ...afterAdvanceL2!.members,
          "engineer-2": makeMember("engineer-2", eng2.agentRef),
        },
      },
      [
        makeTaskInput({
          id: "FIX-2",
          title: "Second writer",
          role: "engineer-2",
          kind: "implementation",
          grade: "light",
          isolation: "shared-soft",
          inScope: ["src/fix2.ts"],
        }),
      ],
      engine.now(),
    );
    expect(withEng2.ok).toBe(true);
    if (!withEng2.ok) return;
    // Save in delegation mode with FIX-2 as shared-soft to test L1 dispatch guard
    await store.saveSnapshotAtomic({
      ...withEng2.value.state,
      mode: "delegation",
      tasks: {
        ...withEng2.value.state.tasks,
        "FIX-2": { ...withEng2.value.state.tasks["FIX-2"]!, isolation: "shared-soft" },
      },
    });

    await engine.advanceRun(runId);
    const afterAdvanceL1 = await store.loadSnapshot(runId);
    expect(afterAdvanceL1?.tasks["FIX-2"]?.status).toBe("todo");
    expect(afterAdvanceL1?.tasks["FIX-2"]?.activeAttemptId).toBeNull();

    // In L2 (team) mode, parked shared-soft writer T1 (src/main.ts) does NOT escalate
    // disjoint FIX-2 (src/fix2.ts) to worktree; it dispatches in-place in shared-soft.
    await store.saveSnapshotAtomic({
      ...afterAdvanceL1!,
      mode: "team",
      members: {
        ...afterAdvanceL1!.members,
        "engineer-2": { ...afterAdvanceL1!.members["engineer-2"]!, state: "idle" },
      },
    });
    await engine.advanceRun(runId);
    const afterL2Dispatch = await store.loadSnapshot(runId);
    expect(afterL2Dispatch?.tasks["FIX-2"]?.isolation).toBe("shared-soft");
    expect(afterL2Dispatch?.tasks["FIX-2"]?.activeAttemptId).toBeTruthy();
  });

  it("allows parked member_report and returns ERR_INVALID_STATE on done over HTTP /mcp while blocking /artifacts (PARK-03)", async () => {
    const { engine, store, auth, runId, t1AttemptId, memberRef } =
      await setup();

    const router = new ToolRouter(engine);
    const transport = new McpServerTransport(router, auth, store, (claims) =>
      engine.validateActiveLease(claims),
    );
    const httpHandle = await transport.startHttp({
      host: "127.0.0.1",
      port: 0,
      auth,
      store,
    });
    try {
      const parked = await routeCaptainTool(
        engine,
        "orch_tasks",
        {
          action: "park",
          runId,
          taskId: "T1",
          reason: "waiting on FIX-1",
        },
        CAPTAIN_REF,
      );
      expect(parked.isError).toBeFalsy();

      const token = auth.mintToken({
        runId,
        taskId: "T1",
        attemptId: t1AttemptId,
        leaseEpoch: 1,
        role: "engineer-1",
        ttlMs: 60_000,
      });

      const client = new Client({ name: "parked-test", version: "0.1.0" });
      const clientTransport = new StreamableHTTPClientTransport(
        new URL(`${httpHandle.url}/mcp`),
        { requestInit: { headers: { Authorization: `Bearer ${token}` } } },
      );
      await client.connect(clientTransport);
      try {
        const reportCall = await client.callTool({
          name: "member_report",
          arguments: {
            runId,
            attemptId: t1AttemptId,
            kind: "question",
            text: "HTTP MCP report while parked",
          },
        });
        expect(reportCall.isError).toBeFalsy();

        const doneCall = await client.callTool({
          name: "member_task",
          arguments: {
            action: "done",
            runId,
            taskId: "T1",
            attemptId: t1AttemptId,
            summary: "trying done while parked",
          },
        });
        expect(doneCall.isError).toBe(true);
        const doneText = (doneCall.content as Array<{ text?: string }>)[0]?.text ?? "";
        const parsed = JSON.parse(doneText) as { code?: string; message?: string };
        expect(parsed.code).toBe("ERR_INVALID_STATE");
        expect(parsed.message).toContain("waiting_dependency");
      } finally {
        await client.close();
      }

      // Artifact upload MUST remain restricted to active leases (403 ERR_LEASE_REVOKED for parked lease)
      const artifactUrl = `${httpHandle.url}/artifacts/${encodeURIComponent(runId)}/${encodeURIComponent(t1AttemptId)}?filename=note.txt`;
      const uploadRes = await fetch(artifactUrl, {
        method: "PUT",
        headers: { Authorization: `Bearer ${token}` },
        body: "artifact payload",
      });
      expect(uploadRes.status).toBe(403);
      const uploadErr = (await uploadRes.json()) as { code?: string };
      expect(uploadErr.code).toBe("ERR_LEASE_REVOKED");

      // After unparking T1, the identical PUT MUST succeed with HTTP 201
      const unparked = await routeCaptainTool(
        engine,
        "orch_tasks",
        {
          action: "unpark",
          runId,
          taskId: "T1",
          reason: "FIX-1 ready",
        },
        CAPTAIN_REF,
      );
      expect(unparked.isError).toBeFalsy();

      const uploadAfterUnpark = await fetch(artifactUrl, {
        method: "PUT",
        headers: { Authorization: `Bearer ${token}` },
        body: "artifact payload",
      });
      expect(uploadAfterUnpark.status).toBe(201);
      expect(memberRef.agentId).toBeTruthy();
    } finally {
      await httpHandle.close();
    }
  });

  it("revokes parked lease on orch_tasks(amend) (PARK-04)", async () => {
    const { engine, store, runId, t1AttemptId } = await setup();

    const parked = await routeCaptainTool(
      engine,
      "orch_tasks",
      {
        action: "park",
        runId,
        taskId: "T1",
        reason: "waiting on FIX-1",
      },
      CAPTAIN_REF,
    );
    expect(parked.isError).toBeFalsy();

    const amended = await routeCaptainTool(
      engine,
      "orch_tasks",
      {
        action: "amend",
        runId,
        taskId: "T1",
        objective: "Updated contract while parked",
      },
      CAPTAIN_REF,
    );
    expect(amended.isError).toBeFalsy();
    const data = amended.data as { requiresRevoke: boolean; revokedAttemptId: string | null };
    expect(data.requiresRevoke).toBe(true);
    expect(data.revokedAttemptId).toBe(t1AttemptId);

    const snap = await store.loadSnapshot(runId);
    expect(snap?.leases[t1AttemptId]?.status).toBe("revoked");
    expect(snap?.tasks["T1"]?.activeAttemptId).toBeNull();
    expect(snap?.tasks["T1"]?.status).toBe("todo");
  });

  it("returns ERR_INVALID_STATE in verifyAndCompleteTask and blocks claiming a second task when parked (PARK-05)", async () => {
    const { engine, store, runId, t1AttemptId, memberRef } = await setup();

    const parked = await routeCaptainTool(
      engine,
      "orch_tasks",
      {
        action: "park",
        runId,
        taskId: "T1",
        reason: "waiting on FIX-1",
      },
      CAPTAIN_REF,
    );
    expect(parked.isError).toBeFalsy();

    // Direct verifyAndCompleteTask call on a parked lease returns ERR_INVALID_STATE (never ERR_LEASE_REVOKED)
    const verifyRes = await verifyAndCompleteTask(engine, {
      runId,
      taskId: "T1",
      attemptId: t1AttemptId,
      summary: "racing done vs park",
    });
    expect(verifyRes.ok).toBe(false);
    if (!verifyRes.ok) {
      expect(verifyRes.code).toBe("ERR_INVALID_STATE");
      expect(verifyRes.details?.leaseStatus).toBe("waiting_dependency");
    }

    // Claiming another todo task (FIX-1) of the same role while parked on T1 must fail with ERR_INVALID_STATE
    const claimOther = await routeMemberTool(
      engine,
      "member_task",
      {
        action: "claim",
        runId,
        taskId: "FIX-1",
      },
      memberRef,
    );
    expect(claimOther.isError).toBe(true);
    const otherData = claimOther.data as { code: string; details?: { leaseStatus?: string; activeAttemptId?: string } };
    expect(otherData.code).toBe("ERR_INVALID_STATE");
    expect(otherData.details?.leaseStatus).toBe("waiting_dependency");
    expect(otherData.details?.activeAttemptId).toBe(t1AttemptId);

    // Re-claiming the parked task itself also returns ERR_INVALID_STATE with parked guidance
    const claimSelf = await routeMemberTool(
      engine,
      "member_task",
      {
        action: "claim",
        runId,
        taskId: "T1",
      },
      memberRef,
    );
    expect(claimSelf.isError).toBe(true);
    expect((claimSelf.data as { code: string }).code).toBe("ERR_INVALID_STATE");

    const snap = await store.loadSnapshot(runId);
    expect(snap?.members["engineer-1"]?.activeTaskId).toBe("T1");
    expect(snap?.members["engineer-1"]?.activeAttemptId).toBe(t1AttemptId);
  });

  it("aborts parked members on pauseRun, trims unpark reason, and preserves parked lease across cold resumePausedRun (PARK-06)", async () => {
    const { engine, store, driver, runId, t1AttemptId, memberRef } =
      await setup();

    const parked = await routeCaptainTool(
      engine,
      "orch_tasks",
      {
        action: "park",
        runId,
        taskId: "T1",
        reason: "waiting on FIX-1",
      },
      CAPTAIN_REF,
    );
    expect(parked.isError).toBeFalsy();

    // Trim unpark reason & surface delivery error when sendMessage throws
    const origSend = driver.sendMessage.bind(driver);
    driver.sendMessage = async (...args) => {
      if (args[1].includes("[lease_resumed]")) {
        throw new Error("transport boom");
      }
      return origSend(...args);
    };
    const unparked = await routeCaptainTool(
      engine,
      "orch_tasks",
      {
        action: "unpark",
        runId,
        taskId: "T1",
        reason: "  FIX-1 landed  ",
      },
      CAPTAIN_REF,
    );
    driver.sendMessage = origSend;
    expect(unparked.isError).toBeFalsy();
    const unparkData = unparked.data as Record<string, unknown>;
    expect(unparkData.reason).toBe("FIX-1 landed");
    expect(unparkData.notified).toBe(false);
    expect(unparkData.notificationError).toBe("transport boom");

    // Re-park and verify resumePausedRun keeps a paused-snapshot parked lease intact
    const reparked = await routeCaptainTool(
      engine,
      "orch_tasks",
      {
        action: "park",
        runId,
        taskId: "T1",
        reason: "waiting again",
      },
      CAPTAIN_REF,
    );
    expect(reparked.isError).toBeFalsy();
    const parkedSnap = await store.loadSnapshot(runId);
    const coldResumed = resumePausedRun(
      { ...parkedSnap!, status: "paused" },
      "new-boot",
      engine.now() + 100,
    );
    expect(coldResumed.ok).toBe(true);
    if (!coldResumed.ok) return;
    expect(coldResumed.value.state.leases[t1AttemptId]?.status).toBe("waiting_dependency");
    expect(coldResumed.value.state.tasks["T1"]?.status).toBe("waiting_dependency");

    // Explicit engine.pauseRun aborts the parked member consistently with finalizeNonTerminalLeases
    const paused = await engine.pauseRun(runId, "operator pause");
    expect(paused.ok).toBe(true);
    expect(paused.abortedRoles).toContain("engineer-1");
    expect(paused.interruptedLeaseIds).toContain(t1AttemptId);
    const abortCalls = driver.calls.filter(
      (c) => c.method === "abortAgent" && c.agentRef.agentId === memberRef.agentId,
    );
    expect(abortCalls.length).toBeGreaterThan(0);
    const afterPause = await store.loadSnapshot(runId);
    expect(afterPause?.leases[t1AttemptId]?.status).toBe("interrupted");
    expect(afterPause?.tasks["T1"]?.status).toBe("todo");
  });
});
