import { describe, expect, it } from "vitest";
import {
  addTasksToRun,
  assertActiveLease,
  completeLease,
  enqueueMemberPendingDelivery,
  filterStaleEvent,
  finalizeNonTerminalLeases,
  isNonTerminalLeaseStatus,
  issueLease,
  markLeaseHostOffline,
  parkActiveLease,
  restoreHostOnline,
  revokeActiveLease,
  unparkLease,
} from "@baton/core";
import {
  DEV_A_REF,
  DEV_B_REF,
  makeMember,
  makeRunState,
  makeTaskInput,
  NOW,
  REMOTE_WIN_REF,
} from "./fixtures.js";

describe("core/machine/lease", () => {
  it("enforces single active lease invariant and monotonic leaseEpoch", () => {
    const base = makeRunState({
      members: {
        "engineer-1": makeMember("engineer-1", DEV_A_REF),
        "engineer-2": makeMember("engineer-2", DEV_B_REF),
      },
    });
    const added = addTasksToRun(base, [makeTaskInput({ id: "T1", title: "Core slice" })], NOW);
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    const l1 = issueLease(
      added.value.state,
      {
        taskId: "T1",
        role: "engineer-1",
        agentRef: DEV_A_REF,
        baseCommit: "c0",
        worktreePath: "/wt/T1",
        branchName: "orch/T1",
      },
      NOW + 1,
    );
    expect(l1.ok).toBe(true);
    if (!l1.ok) return;
    expect(l1.value.lease.leaseEpoch).toBe(1);
    expect(l1.value.state.tasks["T1"]?.status).toBe("doing");
    expect(l1.value.state.members["engineer-1"]?.state).toBe("working");

    // Second concurrent lease on T1 must fail with ERR_LEASE_CONFLICT
    const conflict = issueLease(
      l1.value.state,
      {
        taskId: "T1",
        role: "engineer-2",
        agentRef: DEV_B_REF,
        baseCommit: "c0",
        worktreePath: "/wt/T1-b",
        branchName: "orch/T1-b",
      },
      NOW + 2,
    );
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.error.code).toBe("ERR_LEASE_CONFLICT");

    // Revoke preserves epoch=1, returns task to todo, frees member
    const rev = revokeActiveLease(l1.value.state, "T1", "reassign", NOW + 3);
    expect(rev.ok).toBe(true);
    if (!rev.ok) return;
    expect(rev.value.revoked?.status).toBe("revoked");
    expect(rev.value.state.tasks["T1"]?.leaseEpoch).toBe(1);
    expect(rev.value.state.tasks["T1"]?.status).toBe("todo");
    expect(rev.value.state.tasks["T1"]?.activeAttemptId).toBeNull();
    expect(rev.value.state.members["engineer-1"]?.state).toBe("idle");

    // Re-issue increments epoch strictly to 2
    const l2 = issueLease(
      rev.value.state,
      {
        taskId: "T1",
        role: "engineer-2",
        agentRef: DEV_B_REF,
        baseCommit: "c0",
        worktreePath: "/wt/T1",
        branchName: "orch/T1",
      },
      NOW + 4,
    );
    expect(l2.ok).toBe(true);
    if (!l2.ok) return;
    expect(l2.value.lease.leaseEpoch).toBe(2);
    expect(l2.value.lease.attemptId).not.toBe(l1.value.lease.attemptId);
  });

  it("rejects late completeLease/assertActiveLease and filters stale events after revocation", () => {
    const base = makeRunState();
    const added = addTasksToRun(base, [makeTaskInput({ id: "T1", title: "Slice" })], NOW);
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    const l1 = issueLease(
      added.value.state,
      { taskId: "T1", role: "engineer-1", agentRef: DEV_A_REF, baseCommit: null, worktreePath: null, branchName: null },
      NOW + 1,
    );
    expect(l1.ok).toBe(true);
    if (!l1.ok) return;
    const oldAttempt = l1.value.lease.attemptId;

    expect(filterStaleEvent(l1.value.state, "T1", oldAttempt)).toBe(false);
    expect(assertActiveLease(l1.value.state, "T1", oldAttempt).ok).toBe(true);

    const rev = revokeActiveLease(l1.value.state, "T1", "timeout", NOW + 2);
    expect(rev.ok).toBe(true);
    if (!rev.ok) return;

    const lateAssert = assertActiveLease(rev.value.state, "T1", oldAttempt);
    expect(lateAssert.ok).toBe(false);
    if (!lateAssert.ok) expect(lateAssert.error.code).toBe("ERR_LEASE_REVOKED");

    const lateComplete = completeLease(rev.value.state, "T1", oldAttempt, null, "too late", NOW + 3);
    expect(lateComplete.ok).toBe(false);
    if (!lateComplete.ok) expect(lateComplete.error.code).toBe("ERR_LEASE_REVOKED");

    expect(filterStaleEvent(rev.value.state, "T1", oldAttempt)).toBe(true);
  });

  it("rejects failing verification evidence or mismatched evidence attemptId on completeLease", () => {
    const base = makeRunState();
    const added = addTasksToRun(base, [makeTaskInput({ id: "T1", title: "Slice" })], NOW);
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    const l1 = issueLease(
      added.value.state,
      { taskId: "T1", role: "engineer-1", agentRef: DEV_A_REF, baseCommit: null, worktreePath: null, branchName: null },
      NOW + 1,
    );
    expect(l1.ok).toBe(true);
    if (!l1.ok) return;

    const wrongAttempt = completeLease(
      l1.value.state,
      "T1",
      l1.value.lease.attemptId,
      {
        kind: "artifact-bundle",
        attemptId: "att-other",
        artifacts: [],
        assertions: [],
        allPassed: true,
        verifiedAt: NOW + 2,
      },
      "bad attempt",
      NOW + 2,
    );
    expect(wrongAttempt.ok).toBe(false);
    if (!wrongAttempt.ok) expect(wrongAttempt.error.code).toBe("ERR_LEASE_REVOKED");

    const failedEvidence = completeLease(
      l1.value.state,
      "T1",
      l1.value.lease.attemptId,
      {
        kind: "artifact-bundle",
        attemptId: l1.value.lease.attemptId,
        artifacts: [],
        assertions: [{ name: "smoke", passed: false }],
        allPassed: false,
        verifiedAt: NOW + 2,
      },
      "failed verify",
      NOW + 2,
    );
    expect(failedEvidence.ok).toBe(false);
    if (!failedEvidence.ok) expect(failedEvidence.error.code).toBe("ERR_VERIFY_FAILED");
  });

  it("markLeaseHostOffline suspends only active leases belonging to target hostId", () => {
    const base = makeRunState({
      members: {
        "engineer-1": makeMember("engineer-1", DEV_A_REF),
        "cua-1": makeMember("cua-1", REMOTE_WIN_REF, { tier: "cua" }),
      },
    });
    const added = addTasksToRun(
      base,
      [
        makeTaskInput({ id: "LOCAL-1", title: "Local task", inScope: ["src/local.ts"] }),
        makeTaskInput({ id: "WIN-1", title: "Windows task", role: "cua-1", inScope: ["win/a.ts"] }),
        makeTaskInput({ id: "WIN-2", title: "Windows done task", role: "cua-1", inScope: ["win/b.ts"] }),
      ],
      NOW,
    );
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    const lLocal = issueLease(added.value.state, { taskId: "LOCAL-1", role: "engineer-1", agentRef: DEV_A_REF, baseCommit: null, worktreePath: null, branchName: null }, NOW + 1);
    expect(lLocal.ok).toBe(true);
    if (!lLocal.ok) return;

    const lWin1 = issueLease(lLocal.value.state, { taskId: "WIN-1", role: "cua-1", agentRef: REMOTE_WIN_REF, baseCommit: null, worktreePath: null, branchName: null }, NOW + 2);
    expect(lWin1.ok).toBe(true);
    if (!lWin1.ok) return;

    const lWin2 = issueLease(lWin1.value.state, { taskId: "WIN-2", role: "cua-1", agentRef: REMOTE_WIN_REF, baseCommit: null, worktreePath: null, branchName: null }, NOW + 3);
    expect(lWin2.ok).toBe(true);
    if (!lWin2.ok) return;

    // Complete WIN-2 so it is no longer active
    const cWin2 = completeLease(lWin2.value.state, "WIN-2", lWin2.value.lease.attemptId, null, "finished", NOW + 4);
    expect(cWin2.ok).toBe(true);
    if (!cWin2.ok) return;

    // Re-point member cua-1 activeAttemptId to WIN-1 to simulate live remote work
    const preDisconnect = {
      ...cWin2.value.state,
      members: {
        ...cWin2.value.state.members,
        "cua-1": {
          ...cWin2.value.state.members["cua-1"]!,
          state: "working" as const,
          activeTaskId: "WIN-1",
          activeAttemptId: lWin1.value.lease.attemptId,
        },
      },
    };

    const offline = markLeaseHostOffline(preDisconnect, "exusiai", NOW + 5);
    expect(offline.affectedTaskIds).toEqual(["WIN-1"]);
    expect(offline.state.leases[lWin1.value.lease.attemptId]?.status).toBe("host_offline");
    expect(offline.state.leases[lWin2.value.lease.attemptId]?.status).toBe("completed");
    expect(offline.state.leases[lLocal.value.lease.attemptId]?.status).toBe("active");
    expect(offline.state.members["cua-1"]?.state).toBe("offline");
    expect(offline.state.members["engineer-1"]?.state).toBe("working");
    expect(offline.events).toHaveLength(1);
    expect(offline.events[0]?.type).toBe("lease.host_offline");
  });

  it("prunes attempt-bound pendingDeliveries on completeLease, revokeActiveLease, and finalizeNonTerminalLeases while keeping unexpired idle entries", () => {
    const base = makeRunState({
      members: { "engineer-1": makeMember("engineer-1", DEV_A_REF) },
    });
    const added = addTasksToRun(
      base,
      [
        makeTaskInput({ id: "T1", title: "Complete me", inScope: ["src/1.ts"] }),
        makeTaskInput({ id: "T2", title: "Revoke me", inScope: ["src/2.ts"] }),
        makeTaskInput({ id: "T3", title: "Finalize me", inScope: ["src/3.ts"] }),
      ],
      NOW,
    );
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    // Seed one unexpired idle delivery and one expired idle delivery
    const dIdle = enqueueMemberPendingDelivery(added.value.state, "engineer-1", { from: "captain", text: "idle-keep" }, NOW);
    expect(dIdle.ok).toBe(true);
    if (!dIdle.ok) return;
    const dExpired = enqueueMemberPendingDelivery(dIdle.value.state, "engineer-1", { from: "captain", text: "idle-expired", ttlMs: 10 }, NOW);
    expect(dExpired.ok).toBe(true);
    if (!dExpired.ok) return;

    // 1. completeLease prunes T1's attemptId delivery
    const l1 = issueLease(dExpired.value.state, { attemptId: "att-1", taskId: "T1", role: "engineer-1", agentRef: DEV_A_REF, baseCommit: null, worktreePath: null, branchName: null }, NOW + 1);
    expect(l1.ok).toBe(true);
    if (!l1.ok) return;
    const d1 = enqueueMemberPendingDelivery(l1.value.state, "engineer-1", { from: "captain", text: "msg-att-1" }, NOW + 2);
    expect(d1.ok).toBe(true);
    if (!d1.ok) return;

    const c1 = completeLease(d1.value.state, "T1", "att-1", null, "done", NOW + 20);
    expect(c1.ok).toBe(true);
    if (!c1.ok) return;
    expect(c1.value.state.members["engineer-1"]?.pendingDeliveries.map((d) => d.text)).toEqual(["idle-keep"]);

    // 2. revokeActiveLease prunes T2's attemptId delivery
    const l2 = issueLease(c1.value.state, { attemptId: "att-2", taskId: "T2", role: "engineer-1", agentRef: DEV_A_REF, baseCommit: null, worktreePath: null, branchName: null }, NOW + 21);
    expect(l2.ok).toBe(true);
    if (!l2.ok) return;
    const d2 = enqueueMemberPendingDelivery(l2.value.state, "engineer-1", { from: "captain", text: "msg-att-2" }, NOW + 22);
    expect(d2.ok).toBe(true);
    if (!d2.ok) return;

    const r2 = revokeActiveLease(d2.value.state, "T2", "reassign", NOW + 25);
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;
    expect(r2.value.state.members["engineer-1"]?.pendingDeliveries.map((d) => d.text)).toEqual(["idle-keep"]);

    // 3. finalizeNonTerminalLeases prunes T3's attemptId delivery
    const l3 = issueLease(r2.value.state, { attemptId: "att-3", taskId: "T3", role: "engineer-1", agentRef: DEV_A_REF, baseCommit: null, worktreePath: null, branchName: null }, NOW + 30);
    expect(l3.ok).toBe(true);
    if (!l3.ok) return;
    const d3 = enqueueMemberPendingDelivery(l3.value.state, "engineer-1", { from: "captain", text: "msg-att-3" }, NOW + 31);
    expect(d3.ok).toBe(true);
    if (!d3.ok) return;

    const f3 = finalizeNonTerminalLeases(d3.value.state, { reason: "pause", target: "revoked" }, NOW + 35);
    expect(f3.state.members["engineer-1"]?.pendingDeliveries.map((d) => d.text)).toEqual(["idle-keep"]);
  });

  it("parks and unparks active leases in-place preserving attemptId/leaseEpoch and resetting timers", () => {
    const base = makeRunState({
      members: {
        "engineer-1": makeMember("engineer-1", DEV_A_REF),
        "engineer-2": makeMember("engineer-2", DEV_B_REF),
      },
    });
    const added = addTasksToRun(
      base,
      [
        makeTaskInput({ id: "FIX-1", title: "Prerequisite fix", inScope: ["src/fix.ts"] }),
        makeTaskInput({ id: "T1", title: "Waiter slice", inScope: ["src/waiter.ts"] }),
      ],
      NOW,
    );
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    const l1 = issueLease(
      added.value.state,
      {
        taskId: "T1",
        role: "engineer-1",
        agentRef: DEV_A_REF,
        baseCommit: "c0",
        worktreePath: "/wt/T1",
        branchName: "orch/T1",
      },
      NOW + 10,
    );
    expect(l1.ok).toBe(true);
    if (!l1.ok) return;
    const attemptId = l1.value.lease.attemptId;

    // Simulate prior L1 reminders before captain intentionally parks the lease
    const withReminders = {
      ...l1.value.state,
      leases: {
        ...l1.value.state.leases,
        [attemptId]: {
          ...l1.value.lease,
          remindersSent: 2,
          lastActivityAt: NOW + 100,
        },
      },
    };

    expect(isNonTerminalLeaseStatus("waiting_dependency")).toBe(true);

    // Park validates unknown / self waitingForTaskIds and empty reason
    const badReason = parkActiveLease(withReminders, "T1", "   ", NOW + 200);
    expect(badReason.ok).toBe(false);
    if (!badReason.ok) expect(badReason.error.code).toBe("ERR_CONTRACT_VIOLATION");

    const selfWait = parkActiveLease(
      withReminders,
      "T1",
      { reason: "self", waitingForTaskIds: ["T1"] },
      NOW + 200,
    );
    expect(selfWait.ok).toBe(false);
    if (!selfWait.ok) expect(selfWait.error.code).toBe("ERR_DAG_CYCLE");

    const unknownWait = parkActiveLease(
      withReminders,
      "T1",
      { reason: "missing", waitingForTaskIds: ["NO-SUCH"] },
      NOW + 200,
    );
    expect(unknownWait.ok).toBe(false);
    if (!unknownWait.ok) expect(unknownWait.error.code).toBe("ERR_NOT_FOUND");

    // Valid park preserves attemptId, leaseEpoch, and remindersSent
    const parked = parkActiveLease(
      withReminders,
      "T1",
      { reason: "waiting for FIX-1", waitingForTaskIds: ["FIX-1", "FIX-1"] },
      NOW + 500,
    );
    expect(parked.ok).toBe(true);
    if (!parked.ok) return;
    expect(parked.value.lease.attemptId).toBe(attemptId);
    expect(parked.value.lease.leaseEpoch).toBe(1);
    expect(parked.value.lease.status).toBe("waiting_dependency");
    expect(parked.value.lease.remindersSent).toBe(2);
    expect(parked.value.task.status).toBe("waiting_dependency");
    expect(parked.value.task.activeAttemptId).toBe(attemptId);
    expect(parked.value.task.leaseEpoch).toBe(1);
    expect(parked.value.waitingForTaskIds).toEqual(["FIX-1"]);
    expect(parked.value.state.members["engineer-1"]?.state).toBe("attention");
    expect(parked.value.state.members["engineer-1"]?.activeAttemptId).toBe(attemptId);
    expect(parked.value.events).toHaveLength(1);
    expect(parked.value.events[0]).toMatchObject({
      type: "lease.parked",
      taskId: "T1",
      attemptId,
      leaseEpoch: 1,
      role: "engineer-1",
      reason: "waiting for FIX-1",
      waitingForTaskIds: ["FIX-1"],
    });

    // Double park fails
    const doublePark = parkActiveLease(parked.value.state, "T1", "again", NOW + 600);
    expect(doublePark.ok).toBe(false);
    if (!doublePark.ok) expect(doublePark.error.code).toBe("ERR_INVALID_STATE");

    // Re-dispatching (issueLease) while parked fails with ERR_LEASE_CONFLICT
    const conflict = issueLease(
      parked.value.state,
      {
        taskId: "T1",
        role: "engineer-2",
        agentRef: DEV_B_REF,
        baseCommit: "c0",
        worktreePath: "/wt/T1-b",
        branchName: "orch/T1-b",
      },
      NOW + 650,
    );
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.error.code).toBe("ERR_LEASE_CONFLICT");

    // assertActiveLease rejects parked leases with a clear waiting_dependency message
    const activeCheck = assertActiveLease(parked.value.state, "T1", attemptId);
    expect(activeCheck.ok).toBe(false);
    if (!activeCheck.ok) {
      expect(activeCheck.error.code).toBe("ERR_LEASE_REVOKED");
      expect(activeCheck.error.message).toContain("waiting_dependency");
    }
    expect(filterStaleEvent(parked.value.state, "T1", attemptId)).toBe(true);

    // Unpark restores active/doing in-place, preserves attemptId/leaseEpoch, refreshes lastActivityAt, resets remindersSent=0
    const resumed = unparkLease(parked.value.state, "T1", "FIX-1 merged", NOW + 50_000);
    expect(resumed.ok).toBe(true);
    if (!resumed.ok) return;
    expect(resumed.value.lease.attemptId).toBe(attemptId);
    expect(resumed.value.lease.leaseEpoch).toBe(1);
    expect(resumed.value.lease.status).toBe("active");
    expect(resumed.value.lease.lastActivityAt).toBe(NOW + 50_000);
    expect(resumed.value.lease.remindersSent).toBe(0);
    expect(resumed.value.task.status).toBe("doing");
    expect(resumed.value.task.activeAttemptId).toBe(attemptId);
    expect(resumed.value.task.leaseEpoch).toBe(1);
    expect(resumed.value.state.members["engineer-1"]?.state).toBe("working");
    expect(resumed.value.state.members["engineer-1"]?.activeAttemptId).toBe(attemptId);
    expect(resumed.value.events).toHaveLength(1);
    expect(resumed.value.events[0]).toMatchObject({
      type: "lease.resumed",
      taskId: "T1",
      attemptId,
      leaseEpoch: 1,
      role: "engineer-1",
      reason: "FIX-1 merged",
    });

    // Double unpark fails
    const doubleUnpark = unparkLease(resumed.value.state, "T1", "again", NOW + 50_100);
    expect(doubleUnpark.ok).toBe(false);
    if (!doubleUnpark.ok) expect(doubleUnpark.error.code).toBe("ERR_INVALID_STATE");

    // Now assertActiveLease and completeLease succeed with the original attemptId
    expect(assertActiveLease(resumed.value.state, "T1", attemptId).ok).toBe(true);
    const done = completeLease(resumed.value.state, "T1", attemptId, null, "finished", NOW + 51_000);
    expect(done.ok).toBe(true);
  });

  it("revokeActiveLease and finalizeNonTerminalLeases settle waiting_dependency tasks back to todo", () => {
    const base = makeRunState({
      members: {
        "engineer-1": makeMember("engineer-1", DEV_A_REF),
        "engineer-2": makeMember("engineer-2", DEV_B_REF),
      },
    });
    const added = addTasksToRun(
      base,
      [
        makeTaskInput({ id: "T1", title: "Revoke parked", inScope: ["src/1.ts"] }),
        makeTaskInput({ id: "T2", title: "Finalize parked", role: "engineer-2", inScope: ["src/2.ts"] }),
      ],
      NOW,
    );
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    const l1 = issueLease(added.value.state, { taskId: "T1", role: "engineer-1", agentRef: DEV_A_REF, baseCommit: null, worktreePath: null, branchName: null }, NOW + 1);
    expect(l1.ok).toBe(true);
    if (!l1.ok) return;
    const l2 = issueLease(l1.value.state, { taskId: "T2", role: "engineer-2", agentRef: DEV_B_REF, baseCommit: null, worktreePath: null, branchName: null }, NOW + 2);
    expect(l2.ok).toBe(true);
    if (!l2.ok) return;

    const p1 = parkActiveLease(l2.value.state, "T1", "wait", NOW + 3);
    expect(p1.ok).toBe(true);
    if (!p1.ok) return;
    const p2 = parkActiveLease(p1.value.state, "T2", "wait", NOW + 4);
    expect(p2.ok).toBe(true);
    if (!p2.ok) return;

    const rev = revokeActiveLease(p2.value.state, "T1", "cancel parked", NOW + 5);
    expect(rev.ok).toBe(true);
    if (!rev.ok) return;
    expect(rev.value.state.tasks["T1"]?.status).toBe("todo");
    expect(rev.value.state.tasks["T1"]?.activeAttemptId).toBeNull();
    expect(rev.value.state.leases[l1.value.lease.attemptId]?.status).toBe("revoked");
    expect(rev.value.state.members["engineer-1"]?.state).toBe("idle");

    const fin = finalizeNonTerminalLeases(rev.value.state, { reason: "close", target: "revoked", retireMembers: true }, NOW + 6);
    expect(fin.leaseIds).toEqual([l2.value.lease.attemptId]);
    expect(fin.taskIds).toEqual(["T2"]);
    expect(fin.state.tasks["T2"]?.status).toBe("todo");
    expect(fin.state.tasks["T2"]?.activeAttemptId).toBeNull();
    expect(fin.state.leases[l2.value.lease.attemptId]?.status).toBe("revoked");
    expect(fin.state.members["engineer-2"]?.state).toBe("retired");
  });

  it("unparkLease rejects retired and offline members (PARK-06 / R2-03)", () => {
    const base = makeRunState({
      members: {
        "engineer-1": makeMember("engineer-1", DEV_A_REF),
        "engineer-2": makeMember("engineer-2", DEV_B_REF),
      },
    });
    const added = addTasksToRun(
      base,
      [
        makeTaskInput({ id: "T1", title: "Retired unpark", inScope: ["src/1.ts"] }),
        makeTaskInput({ id: "T2", title: "Offline unpark", role: "engineer-2", inScope: ["src/2.ts"] }),
      ],
      NOW,
    );
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    const l1 = issueLease(added.value.state, { taskId: "T1", role: "engineer-1", agentRef: DEV_A_REF, baseCommit: null, worktreePath: null, branchName: null }, NOW + 1);
    expect(l1.ok).toBe(true);
    if (!l1.ok) return;
    const l2 = issueLease(l1.value.state, { taskId: "T2", role: "engineer-2", agentRef: DEV_B_REF, baseCommit: null, worktreePath: null, branchName: null }, NOW + 2);
    expect(l2.ok).toBe(true);
    if (!l2.ok) return;

    const p1 = parkActiveLease(l2.value.state, "T1", "wait", NOW + 3);
    expect(p1.ok).toBe(true);
    if (!p1.ok) return;
    const p2 = parkActiveLease(p1.value.state, "T2", "wait", NOW + 4);
    expect(p2.ok).toBe(true);
    if (!p2.ok) return;

    // Retire engineer-1 and mark engineer-2 offline
    const mutated = {
      ...p2.value.state,
      members: {
        ...p2.value.state.members,
        "engineer-1": { ...p2.value.state.members["engineer-1"]!, state: "retired" as const },
        "engineer-2": { ...p2.value.state.members["engineer-2"]!, state: "offline" as const },
      },
    };

    const unparkRetired = unparkLease(mutated, "T1", "try resume", NOW + 5);
    expect(unparkRetired.ok).toBe(false);
    if (!unparkRetired.ok) {
      expect(unparkRetired.error.code).toBe("ERR_INVALID_STATE");
      expect(unparkRetired.error.message).toContain("retired");
    }

    const unparkOffline = unparkLease(mutated, "T2", "  dep ready  ", NOW + 6);
    expect(unparkOffline.ok).toBe(false);
    if (!unparkOffline.ok) {
      expect(unparkOffline.error.code).toBe("ERR_INVALID_STATE");
      expect(unparkOffline.error.message).toContain("offline");
      expect(unparkOffline.error.details?.memberState).toBe("offline");
    }
  });

  it("restoreHostOnline preserves live parked/active leases on offline members while resetting host_offline ones (R2-03)", () => {
    const devCRef = { ...REMOTE_WIN_REF, agentId: "dev-c-agent" };
    const devDRef = { ...REMOTE_WIN_REF, agentId: "dev-d-agent" };
    const devERef = { ...REMOTE_WIN_REF, agentId: "dev-e-agent" };
    const base = makeRunState({
      members: {
        "engineer-1": makeMember("engineer-1", devCRef),
        "engineer-2": makeMember("engineer-2", devDRef),
        "engineer-3": makeMember("engineer-3", devERef),
      },
    });
    const added = addTasksToRun(
      base,
      [
        makeTaskInput({ id: "T1", title: "Parked on offline member", role: "engineer-1", inScope: ["src/1.ts"] }),
        makeTaskInput({ id: "T2", title: "Active on offline member", role: "engineer-2", inScope: ["src/2.ts"] }),
        makeTaskInput({ id: "T3", title: "Host offline lease", role: "engineer-3", inScope: ["src/3.ts"] }),
      ],
      NOW,
    );
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    const l1 = issueLease(added.value.state, { taskId: "T1", role: "engineer-1", agentRef: devCRef, baseCommit: null, worktreePath: null, branchName: null }, NOW + 1);
    expect(l1.ok).toBe(true);
    if (!l1.ok) return;
    const l2 = issueLease(l1.value.state, { taskId: "T2", role: "engineer-2", agentRef: devDRef, baseCommit: null, worktreePath: null, branchName: null }, NOW + 2);
    expect(l2.ok).toBe(true);
    if (!l2.ok) return;
    const l3 = issueLease(l2.value.state, { taskId: "T3", role: "engineer-3", agentRef: devERef, baseCommit: null, worktreePath: null, branchName: null }, NOW + 3);
    expect(l3.ok).toBe(true);
    if (!l3.ok) return;

    const p1 = parkActiveLease(l3.value.state, "T1", "wait", NOW + 4);
    expect(p1.ok).toBe(true);
    if (!p1.ok) return;

    const mutated = {
      ...p1.value.state,
      leases: {
        ...p1.value.state.leases,
        [l3.value.lease.attemptId]: {
          ...p1.value.state.leases[l3.value.lease.attemptId]!,
          status: "host_offline" as const,
        },
      },
      members: {
        ...p1.value.state.members,
        "engineer-1": { ...p1.value.state.members["engineer-1"]!, state: "offline" as const },
        "engineer-2": { ...p1.value.state.members["engineer-2"]!, state: "offline" as const },
        "engineer-3": { ...p1.value.state.members["engineer-3"]!, state: "offline" as const },
      },
    };

    const restored = restoreHostOnline(mutated, REMOTE_WIN_REF.hostId, NOW + 10);
    // Parked lease stays waiting_dependency; member restored to attention with active IDs intact
    expect(restored.state.leases[l1.value.lease.attemptId]?.status).toBe("waiting_dependency");
    expect(restored.state.members["engineer-1"]?.state).toBe("attention");
    expect(restored.state.members["engineer-1"]?.activeTaskId).toBe("T1");
    expect(restored.state.members["engineer-1"]?.activeAttemptId).toBe(l1.value.lease.attemptId);

    // Active lease stays active; member restored to working with active IDs intact
    expect(restored.state.leases[l2.value.lease.attemptId]?.status).toBe("active");
    expect(restored.state.members["engineer-2"]?.state).toBe("working");
    expect(restored.state.members["engineer-2"]?.activeTaskId).toBe("T2");
    expect(restored.state.members["engineer-2"]?.activeAttemptId).toBe(l2.value.lease.attemptId);

    // host_offline lease is revoked and its member is reset to idle/null
    expect(restored.state.leases[l3.value.lease.attemptId]?.status).toBe("revoked");
    expect(restored.state.members["engineer-3"]?.state).toBe("idle");
    expect(restored.state.members["engineer-3"]?.activeTaskId).toBeNull();
    expect(restored.state.members["engineer-3"]?.activeAttemptId).toBeNull();
  });
});
