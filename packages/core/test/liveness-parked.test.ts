import { describe, expect, it } from "vitest";
import {
  addTasksToRun,
  amendTaskInRun,
  computeReadyTaskIds,
  evaluateSweepTick,
  evaluateTurnFinished,
  inspectModeTransitionBlockers,
  issueLease,
  markLeaseHostOffline,
  parkActiveLease,
  reconcileColdBoot,
  resumePausedRun,
  transitionRunMode,
  unparkLease,
} from "@baton/core";
import {
  LeaseStatusSchema,
  OrchEventSchema,
  TaskStatusSchema,
} from "@baton/protocol";
import {
  DEV_A_REF,
  DEV_B_REF,
  makeMember,
  makeRunState,
  makeTaskInput,
  NOW,
  REMOTE_WIN_REF,
} from "./fixtures.js";

describe("core/machine/liveness parked (waiting_dependency) semantics", () => {
  const policy = {
    maxL1Reminders: 2,
    zeroByteStallMs: 60_000,
    idleGraceMs: 10_000,
  };

  it("protocol schemas include waiting_dependency and lease.parked/resumed events", () => {
    expect(LeaseStatusSchema.options).toContain("waiting_dependency");
    expect(TaskStatusSchema.options).toContain("waiting_dependency");

    const parkedEvent = OrchEventSchema.parse({
      seq: 1,
      runId: "r1",
      at: NOW,
      type: "lease.parked",
      taskId: "T1",
      attemptId: "att-1",
      leaseEpoch: 1,
      role: "engineer-1",
      reason: "awaiting fix",
      waitingForTaskIds: ["FIX-1"],
    });
    expect(parkedEvent.type).toBe("lease.parked");

    const resumedEvent = OrchEventSchema.parse({
      seq: 2,
      runId: "r1",
      at: NOW + 100,
      type: "lease.resumed",
      taskId: "T1",
      attemptId: "att-1",
      leaseEpoch: 1,
      role: "engineer-1",
      reason: "fix merged",
    });
    expect(resumedEvent.type).toBe("lease.resumed");
  });

  it("pauses L1/L2 reminders and sweep stall timers while parked, then restarts cleanly on unpark", () => {
    const base = makeRunState({
      members: {
        "engineer-1": makeMember("engineer-1", DEV_A_REF),
      },
    });
    const added = addTasksToRun(
      base,
      [
        makeTaskInput({
          id: "T1",
          title: "Worktree write task",
          isolation: "worktree",
          inScope: ["src/a.ts"],
        }),
      ],
      NOW,
    );
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    const leased = issueLease(
      added.value.state,
      {
        taskId: "T1",
        role: "engineer-1",
        agentRef: DEV_A_REF,
        baseCommit: "c0",
        worktreePath: "/wt/T1",
        branchName: "orch/T1",
      },
      NOW,
    );
    expect(leased.ok).toBe(true);
    if (!leased.ok) return;
    const attemptId = leased.value.lease.attemptId;

    // Accumulate 1 L1 reminder before parking
    const preReminder = evaluateTurnFinished(
      leased.value.state,
      "engineer-1",
      policy,
      NOW + 1_000,
    );
    expect(preReminder.decisions[0]?.action).toBe("send_l1_reminder");
    expect(preReminder.state.leases[attemptId]?.remindersSent).toBe(1);

    // Park the lease
    const parked = parkActiveLease(
      preReminder.state,
      "T1",
      "waiting on upstream slice",
      NOW + 2_000,
    );
    expect(parked.ok).toBe(true);
    if (!parked.ok) return;

    // Multiple turn finishes while parked must NOT bump remindersSent or stall
    let state = parked.value.state;
    for (let i = 1; i <= 5; i += 1) {
      const turn = evaluateTurnFinished(
        state,
        "engineer-1",
        policy,
        NOW + 2_000 + i * 1_000,
      );
      expect(turn.decisions).toHaveLength(0);
      expect(turn.events).toHaveLength(0);
      expect(turn.state.leases[attemptId]?.remindersSent).toBe(1);
      expect(turn.state.leases[attemptId]?.status).toBe("waiting_dependency");
      state = turn.state;
    }

    // Long 0-byte sweep silence while parked must NOT trigger L1/L2 stall
    const sweepParked = evaluateSweepTick(
      state,
      { T1: 0 },
      policy,
      NOW + 10_000_000,
    );
    expect(sweepParked.decisions).toHaveLength(0);
    expect(sweepParked.events).toHaveLength(0);
    expect(sweepParked.state.leases[attemptId]?.status).toBe("waiting_dependency");
    expect(sweepParked.state.tasks["T1"]?.status).toBe("waiting_dependency");

    // Unpark refreshes lastActivityAt and resets remindersSent to 0
    const unparkAt = NOW + 10_005_000;
    const resumed = unparkLease(
      sweepParked.state,
      "T1",
      "upstream ready",
      unparkAt,
    );
    expect(resumed.ok).toBe(true);
    if (!resumed.ok) return;
    expect(resumed.value.lease.remindersSent).toBe(0);
    expect(resumed.value.lease.lastActivityAt).toBe(unparkAt);

    // Within zeroByteStallMs of unparkAt -> no stall yet (timer restarted!)
    const sweepJustAfter = evaluateSweepTick(
      resumed.value.state,
      { T1: 0 },
      policy,
      unparkAt + 30_000,
    );
    expect(sweepJustAfter.decisions).toHaveLength(0);

    // Past zeroByteStallMs of unparkAt -> gets fresh L1 reminder #1 (not L2!)
    const sweepAfterTimeout = evaluateSweepTick(
      resumed.value.state,
      { T1: 0 },
      policy,
      unparkAt + 61_000,
    );
    expect(sweepAfterTimeout.decisions).toHaveLength(1);
    expect(sweepAfterTimeout.decisions[0]?.action).toBe("send_l1_reminder");
    expect(sweepAfterTimeout.state.leases[attemptId]?.remindersSent).toBe(1);
    expect(sweepAfterTimeout.events).toHaveLength(0);
  });

  it("isolates waiting_dependency from stalled, host_offline, and interrupted across cold boot + resume", () => {
    const base = makeRunState({
      bootId: "boot-old",
      members: {
        "engineer-1": makeMember("engineer-1", DEV_A_REF),
        "engineer-2": makeMember("engineer-2", DEV_B_REF),
        "cua-1": makeMember("cua-1", REMOTE_WIN_REF, { tier: "cua" }),
      },
    });
    const added = addTasksToRun(
      base,
      [
        makeTaskInput({
          id: "PARKED",
          title: "Parked waiter",
          isolation: "worktree",
          inScope: ["src/parked.ts"],
        }),
        makeTaskInput({
          id: "ACTIVE",
          title: "Active task",
          role: "engineer-2",
          isolation: "worktree",
          inScope: ["src/active.ts"],
        }),
        makeTaskInput({
          id: "REMOTE",
          title: "Remote host task",
          role: "cua-1",
          isolation: "worktree",
          inScope: ["src/remote.ts"],
        }),
      ],
      NOW,
    );
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    const lParked = issueLease(
      added.value.state,
      {
        taskId: "PARKED",
        role: "engineer-1",
        agentRef: DEV_A_REF,
        baseCommit: "c0",
        worktreePath: "/wt/parked",
        branchName: "orch/parked",
      },
      NOW + 1,
    );
    expect(lParked.ok).toBe(true);
    if (!lParked.ok) return;

    const lActive = issueLease(
      lParked.value.state,
      {
        taskId: "ACTIVE",
        role: "engineer-2",
        agentRef: DEV_B_REF,
        baseCommit: "c0",
        worktreePath: "/wt/active",
        branchName: "orch/active",
      },
      NOW + 2,
    );
    expect(lActive.ok).toBe(true);
    if (!lActive.ok) return;

    const lRemote = issueLease(
      lActive.value.state,
      {
        taskId: "REMOTE",
        role: "cua-1",
        agentRef: REMOTE_WIN_REF,
        baseCommit: "c0",
        worktreePath: "/wt/remote",
        branchName: "orch/remote",
      },
      NOW + 3,
    );
    expect(lRemote.ok).toBe(true);
    if (!lRemote.ok) return;

    const parked = parkActiveLease(
      lRemote.value.state,
      "PARKED",
      "waiting external approval",
      NOW + 10,
    );
    expect(parked.ok).toBe(true);
    if (!parked.ok) return;

    // Host offline touches ONLY REMOTE, not PARKED (even if same host!)
    const afterOffline = markLeaseHostOffline(
      parked.value.state,
      "exusiai",
      NOW + 20,
    );
    expect(afterOffline.affectedTaskIds).toEqual(["REMOTE"]);
    expect(afterOffline.state.leases[lRemote.value.lease.attemptId]?.status).toBe(
      "host_offline",
    );
    expect(afterOffline.state.leases[lParked.value.lease.attemptId]?.status).toBe(
      "waiting_dependency",
    );

    // Cold boot interrupts ONLY ACTIVE, preserves PARKED (waiting_dependency) & REMOTE (host_offline)
    const cold = reconcileColdBoot(afterOffline.state, "boot-new", NOW + 30);
    expect(cold.paused).toBe(true);
    expect(cold.interruptedLeaseIds).toEqual([lActive.value.lease.attemptId]);
    expect(cold.state.leases[lActive.value.lease.attemptId]?.status).toBe(
      "interrupted",
    );
    expect(cold.state.leases[lParked.value.lease.attemptId]?.status).toBe(
      "waiting_dependency",
    );
    expect(cold.state.leases[lRemote.value.lease.attemptId]?.status).toBe(
      "host_offline",
    );

    // Resume resets ACTIVE -> todo (and engineer-2 -> idle), keeps PARKED parked with its attemptId/epoch!
    const resumed = resumePausedRun(cold.state, "boot-new", NOW + 40);
    expect(resumed.ok).toBe(true);
    if (!resumed.ok) return;
    expect(resumed.value.state.tasks["ACTIVE"]?.status).toBe("todo");
    expect(resumed.value.state.tasks["ACTIVE"]?.activeAttemptId).toBeNull();
    expect(resumed.value.state.members["engineer-2"]?.state).toBe("idle");

    expect(resumed.value.state.tasks["PARKED"]?.status).toBe(
      "waiting_dependency",
    );
    expect(resumed.value.state.tasks["PARKED"]?.activeAttemptId).toBe(
      lParked.value.lease.attemptId,
    );
    expect(resumed.value.state.leases[lParked.value.lease.attemptId]?.status).toBe(
      "waiting_dependency",
    );
    expect(resumed.value.state.members["engineer-1"]?.state).toBe("attention");
    expect(resumed.value.state.members["engineer-1"]?.activeAttemptId).toBe(
      lParked.value.lease.attemptId,
    );

    // Sweep after resume flags ACTIVE only after it gets re-dispatched, never PARKED
    const sweep = evaluateSweepTick(
      resumed.value.state,
      { PARKED: 0, ACTIVE: 0, REMOTE: 0 },
      policy,
      NOW + 500_000,
    );
    expect(sweep.decisions).toHaveLength(0);

    // Same-host offline does NOT clobber parked lease either
    const localOffline = markLeaseHostOffline(
      resumed.value.state,
      DEV_A_REF.hostId,
      NOW + 500_001,
    );
    expect(localOffline.affectedTaskIds).toEqual([]);
    expect(
      localOffline.state.leases[lParked.value.lease.attemptId]?.status,
    ).toBe("waiting_dependency");
  });

  it("treats waiting_dependency as non-terminal, non-ready, non-revoking on amend, and blocking mode downgrades", () => {
    const base = makeRunState({
      mode: "contract",
      members: {
        "engineer-1": makeMember("engineer-1", DEV_A_REF),
      },
    });
    const added = addTasksToRun(
      base,
      [
        makeTaskInput({
          id: "T1",
          title: "Parked contract task",
          grade: "contract",
          isolation: "worktree",
          inScope: ["src/a.ts"],
        }),
        makeTaskInput({
          id: "T2",
          title: "Downstream dependent",
          after: ["T1"],
          grade: "contract",
          isolation: "worktree",
          inScope: ["src/b.ts"],
        }),
      ],
      NOW,
    );
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    const leased = issueLease(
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
    expect(leased.ok).toBe(true);
    if (!leased.ok) return;

    const parked = parkActiveLease(
      leased.value.state,
      "T1",
      "waiting on upstream",
      NOW + 2,
    );
    expect(parked.ok).toBe(true);
    if (!parked.ok) return;

    // Neither T1 nor downstream T2 is ready to dispatch
    expect(computeReadyTaskIds(parked.value.state)).toEqual([]);

    // Amending a parked task's contract MUST require revoking the parked lease (PARK-04)
    // to prevent task.role/contractRevision desync upon unpark.
    const amended = amendTaskInRun(
      parked.value.state,
      {
        runId: parked.value.state.runId,
        taskId: "T1",
        objective: "Refined scope while parked",
      },
      NOW + 3,
    );
    expect(amended.ok).toBe(true);
    if (!amended.ok) return;
    expect(amended.value.requiresRevoke).toBe(true);

    const amendedRole = amendTaskInRun(
      parked.value.state,
      {
        runId: parked.value.state.runId,
        taskId: "T1",
        role: "engineer-2",
      },
      NOW + 3,
    );
    expect(amendedRole.ok).toBe(true);
    if (!amendedRole.ok) return;
    expect(amendedRole.value.requiresRevoke).toBe(true);

    // Downgrade guards treat waiting_dependency lease & task as active blockers
    const blockersDelegation = inspectModeTransitionBlockers(
      amended.value.state,
      "delegation",
    );
    expect(blockersDelegation.activeWorktrees).toContain(
      leased.value.lease.attemptId,
    );
    expect(blockersDelegation.activeContractLeases).toContain(
      leased.value.lease.attemptId,
    );

    const downgradeDelegation = transitionRunMode(
      amended.value.state,
      "delegation",
      NOW + 4,
    );
    expect(downgradeDelegation.ok).toBe(false);
    if (!downgradeDelegation.ok) {
      expect(downgradeDelegation.error.code).toBe("ERR_INVALID_STATE");
    }

    const downgradeNone = transitionRunMode(
      amended.value.state,
      "none",
      NOW + 5,
    );
    expect(downgradeNone.ok).toBe(false);
    if (!downgradeNone.ok) {
      expect(downgradeNone.error.code).toBe("ERR_INVALID_STATE");
    }

    // Upgrading to contract is also blocked if a shared-soft writer lease is parked
    const sharedBase = makeRunState({
      mode: "team",
      members: {
        "engineer-1": makeMember("engineer-1", DEV_A_REF),
      },
    });
    const sharedAdded = addTasksToRun(
      sharedBase,
      [
        makeTaskInput({
          id: "S1",
          title: "Shared soft writer",
          grade: "contract",
          isolation: "shared-soft",
          inScope: ["src/s.ts"],
        }),
      ],
      NOW,
    );
    expect(sharedAdded.ok).toBe(true);
    if (!sharedAdded.ok) return;
    const sharedLeased = issueLease(
      sharedAdded.value.state,
      {
        taskId: "S1",
        role: "engineer-1",
        agentRef: DEV_A_REF,
        baseCommit: "c0",
        worktreePath: "/repo",
        branchName: null,
      },
      NOW + 1,
    );
    expect(sharedLeased.ok).toBe(true);
    if (!sharedLeased.ok) return;
    const sharedParked = parkActiveLease(
      sharedLeased.value.state,
      "S1",
      "waiting on dep",
      NOW + 2,
    );
    expect(sharedParked.ok).toBe(true);
    if (!sharedParked.ok) return;

    const sharedBlockers = inspectModeTransitionBlockers(
      sharedParked.value.state,
      "contract",
    );
    expect(sharedBlockers.sharedSoftWriteLeases).toContain(
      sharedLeased.value.lease.attemptId,
    );
  });
});
