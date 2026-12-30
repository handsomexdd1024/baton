import { describe, expect, it } from "vitest";
import {
  addTasksToRun,
  applyReviewVerdict,
  checkBudgetGuard,
  completeLease,
  drainMemberPendingDeliveries,
  enqueueMemberPendingDelivery,
  evaluateTurnFinished,
  issueLease,
  markLeaseHostOffline,
  restoreHostOnline,
} from "@baton/core";
import {
  DEV_A_REF,
  DEV_B_REF,
  makeMember,
  makeRunState,
  makeTaskInput,
  NOW,
  REMOTE_WIN_REF,
  REVIEWER_REF,
} from "./fixtures.js";

describe("Audit regressions (core state machine)", () => {
  it("AUD-05: completeLease rejects task.kind === 'review' with ERR_INVALID_STATE", () => {
    const base = makeRunState({
      members: { "reviewer-1": makeMember("reviewer-1", REVIEWER_REF, { tier: "reviewer" }) },
    });
    const added = addTasksToRun(
      base,
      [
        makeTaskInput({ id: "T1", title: "Target impl", role: "engineer-1", inScope: ["src/a.ts"] }),
        makeTaskInput({
          id: "R1",
          kind: "review",
          title: "Review T1",
          role: "reviewer-1",
          after: ["T1"],
          reviewedTaskId: "T1",
          inScope: [],
          isolation: "read-only",
        }),
      ],
      NOW,
    );
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    // Force T1 done so R1 can be leased
    const stateWithDone = {
      ...added.value.state,
      tasks: {
        ...added.value.state.tasks,
        T1: { ...added.value.state.tasks.T1!, status: "done" as const },
        R1: { ...added.value.state.tasks.R1!, status: "todo" as const },
      },
    };
    const leased = issueLease(
      stateWithDone,
      {
        taskId: "R1",
        role: "reviewer-1",
        agentRef: REVIEWER_REF,
        baseCommit: null,
        worktreePath: null,
        branchName: null,
      },
      NOW + 1,
    );
    expect(leased.ok).toBe(true);
    if (!leased.ok) return;

    const doneRes = completeLease(
      leased.value.state,
      "R1",
      leased.value.lease.attemptId,
      null,
      "trying to bypass verdict",
      NOW + 2,
    );
    expect(doneRes.ok).toBe(false);
    if (!doneRes.ok) {
      expect(doneRes.error.code).toBe("ERR_INVALID_STATE");
      expect(doneRes.error.message).toContain("member_verdict");
    }
  });

  it("AUD-20: evaluateTurnFinished excludes read-only tasks and escalates write tasks on L2 stall", () => {
    const policy = { maxL1Reminders: 1, zeroByteStallMs: 60_000, idleGraceMs: 10_000 };
    const base = makeRunState({
      members: {
        "engineer-1": makeMember("engineer-1", DEV_A_REF),
        "reviewer-1": makeMember("reviewer-1", REVIEWER_REF, { tier: "reviewer" }),
        "researcher-1": makeMember("researcher-1", DEV_B_REF, { tier: "dev" }),
      },
    });
    const added = addTasksToRun(
      base,
      [
        makeTaskInput({ id: "W1", kind: "implementation", title: "Write task", role: "engineer-1", inScope: ["src/w.ts"] }),
        makeTaskInput({ id: "R1", kind: "review", title: "Review task", role: "reviewer-1", reviewedTaskId: "W1", inScope: [], isolation: "read-only" }),
        makeTaskInput({ id: "RS1", kind: "research", title: "Research task", role: "researcher-1", inScope: [], isolation: "read-only" }),
      ],
      NOW,
    );
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    let state = added.value.state;
    const lW = issueLease(state, { taskId: "W1", role: "engineer-1", agentRef: DEV_A_REF, baseCommit: null, worktreePath: "/wt/w1", branchName: "orch/w1" }, NOW + 1);
    expect(lW.ok).toBe(true);
    if (!lW.ok) return;
    state = lW.value.state;

    const lR = issueLease(state, { taskId: "R1", role: "reviewer-1", agentRef: REVIEWER_REF, baseCommit: null, worktreePath: null, branchName: null }, NOW + 2);
    expect(lR.ok).toBe(true);
    if (!lR.ok) return;
    state = lR.value.state;

    const lRS = issueLease(state, { taskId: "RS1", role: "researcher-1", agentRef: DEV_B_REF, baseCommit: null, worktreePath: null, branchName: null }, NOW + 3);
    expect(lRS.ok).toBe(true);
    if (!lRS.ok) return;
    state = lRS.value.state;

    // Read-only review & research tasks must NOT trigger L1/L2 reminders on turn_finished
    const revEval = evaluateTurnFinished(state, "reviewer-1", policy, NOW + 10);
    expect(revEval.decisions).toHaveLength(0);
    expect(revEval.state.leases[lR.value.lease.attemptId]?.remindersSent).toBe(0);

    const resEval = evaluateTurnFinished(state, "researcher-1", policy, NOW + 10);
    expect(resEval.decisions).toHaveLength(0);
    expect(resEval.state.leases[lRS.value.lease.attemptId]?.remindersSent).toBe(0);

    // Write task gets 1 L1 reminder then escalates to stalled + task.status = "escalated"
    const w1 = evaluateTurnFinished(state, "engineer-1", policy, NOW + 10);
    expect(w1.decisions[0]?.action).toBe("send_l1_reminder");
    const w2 = evaluateTurnFinished(w1.state, "engineer-1", policy, NOW + 20);
    expect(w2.decisions[0]?.action).toBe("escalate_l2_stalled");
    expect(w2.state.leases[lW.value.lease.attemptId]?.status).toBe("stalled");
    expect(w2.state.tasks.W1?.status).toBe("escalated");
  });

  it("AUD-21: markLeaseHostOffline & restoreHostOnline round-trip offline leases and member state", () => {
    const base = makeRunState({
      members: {
        "cua-1": makeMember("cua-1", REMOTE_WIN_REF, { tier: "cua" }),
      },
    });
    const added = addTasksToRun(
      base,
      [makeTaskInput({ id: "WIN-1", title: "GUI job", role: "cua-1", inScope: ["win/a.ts"] })],
      NOW,
    );
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    const leased = issueLease(
      added.value.state,
      { taskId: "WIN-1", role: "cua-1", agentRef: REMOTE_WIN_REF, baseCommit: null, worktreePath: null, branchName: null },
      NOW + 1,
    );
    expect(leased.ok).toBe(true);
    if (!leased.ok) return;

    const off = markLeaseHostOffline(leased.value.state, "exusiai", NOW + 2);
    expect(off.affectedTaskIds).toEqual(["WIN-1"]);
    expect(off.state.leases[leased.value.lease.attemptId]?.status).toBe("host_offline");
    expect(off.state.members["cua-1"]?.state).toBe("offline");
    expect(off.state.tasks["WIN-1"]?.status).toBe("todo");
    expect(off.state.tasks["WIN-1"]?.activeAttemptId).toBeNull();

    const online = restoreHostOnline(off.state, "exusiai", NOW + 3);
    expect(online.restoredMemberRoles).toEqual(["cua-1"]);
    expect(online.state.members["cua-1"]?.state).toBe("idle");
  });

  it("AUD-22: completeLease rejects when run is paused; checkBudgetGuard applies to non-auto gates", () => {
    const base = makeRunState({
      gate: "risk-gate",
      budget: { maxWallTimeMs: 500, maxTotalAttempts: 5, maxRepairRoundsGlobal: 2 },
      createdAt: NOW,
    });
    expect(checkBudgetGuard(base, NOW + 600).ok).toBe(false);

    const added = addTasksToRun(
      makeRunState({ members: { "engineer-1": makeMember("engineer-1", DEV_A_REF) } }),
      [makeTaskInput({ id: "T1", title: "Work" })],
      NOW,
    );
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    const leased = issueLease(
      added.value.state,
      { taskId: "T1", role: "engineer-1", agentRef: DEV_A_REF, baseCommit: null, worktreePath: null, branchName: null },
      NOW + 1,
    );
    expect(leased.ok).toBe(true);
    if (!leased.ok) return;

    const pausedState = { ...leased.value.state, status: "paused" as const };
    const blocked = completeLease(pausedState, "T1", leased.value.lease.attemptId, null, "nope", NOW + 2);
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.error.code).toBe("ERR_INVALID_STATE");
  });

  it("AUD-27: drainMemberPendingDeliveries delivers idle and matching-epoch mail while preserving foreign-epoch mail", () => {
    const base = makeRunState({
      members: { "engineer-1": makeMember("engineer-1", DEV_A_REF) },
    });
    const added = addTasksToRun(base, [makeTaskInput({ id: "T1", title: "Work" })], NOW);
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    const idle = enqueueMemberPendingDelivery(
      added.value.state,
      "engineer-1",
      { from: "captain", text: "idle-msg" },
      NOW,
    );
    expect(idle.ok).toBe(true);
    if (!idle.ok) return;

    const leased = issueLease(
      idle.value.state,
      { taskId: "T1", role: "engineer-1", agentRef: DEV_A_REF, baseCommit: null, worktreePath: null, branchName: null },
      NOW + 1,
    );
    expect(leased.ok).toBe(true);
    if (!leased.ok) return;

    const m1 = enqueueMemberPendingDelivery(
      leased.value.state,
      "engineer-1",
      { from: "captain", text: "epoch-1" },
      NOW + 2,
    );
    expect(m1.ok).toBe(true);
    if (!m1.ok) return;

    // Bump epoch to 2 without clearing pendingDeliveries
    const bumped = {
      ...m1.value.state,
      leases: {
        ...m1.value.state.leases,
        [leased.value.lease.attemptId]: {
          ...m1.value.state.leases[leased.value.lease.attemptId]!,
          leaseEpoch: 2,
        },
      },
    };
    const drained = drainMemberPendingDeliveries(bumped, "engineer-1", NOW + 3);
    expect(drained.deliveries.map((m) => m.text)).toEqual(["idle-msg"]);
    expect(drained.state.members["engineer-1"]?.pendingDeliveries.map((m) => m.text)).toEqual(["epoch-1"]);
  });

  it("AUD-30 & AUD-42: rejects empty inScope on contract write task; repair/rereview preserve isolation & handle retired author fallback/error", () => {
    const base = makeRunState({
      mode: "contract",
      members: {
        "engineer-1": makeMember("engineer-1", DEV_A_REF, { state: "retired" }),
        "engineer-2": makeMember("engineer-2", DEV_B_REF, { state: "idle" }),
        "reviewer-1": makeMember("reviewer-1", REVIEWER_REF, { tier: "reviewer" }),
      },
    });

    // Empty inScope rejected on contract write task (AUD-42)
    const emptyScope = addTasksToRun(
      base,
      [makeTaskInput({ id: "BAD", title: "No scope", grade: "contract", kind: "implementation", inScope: [] })],
      NOW,
    );
    expect(emptyScope.ok).toBe(false);
    if (!emptyScope.ok) expect(emptyScope.error.code).toBe("ERR_CONTRACT_VIOLATION");

    // L3 (contract) rejects shared-soft write task with ERR_TIER_LIMIT
    const softContract = addTasksToRun(
      base,
      [
        makeTaskInput({
          id: "BAD_SOFT",
          title: "Soft contract impl",
          grade: "contract",
          kind: "implementation",
          inScope: ["src/a.ts"],
          isolation: "shared-soft",
        }),
      ],
      NOW,
    );
    expect(softContract.ok).toBe(false);
    if (!softContract.ok) expect(softContract.error.code).toBe("ERR_TIER_LIMIT");

    const teamBase = makeRunState({
      mode: "team",
      members: base.members,
    });
    const added = addTasksToRun(
      teamBase,
      [
        makeTaskInput({
          id: "T1",
          kind: "implementation",
          title: "Impl",
          role: "engineer-1",
          inScope: ["src/a.ts"],
          isolation: "shared-soft",
        }),
        makeTaskInput({
          id: "R1",
          kind: "review",
          title: "Review T1",
          role: "reviewer-1",
          after: ["T1"],
          reviewedTaskId: "T1",
          inScope: [],
          isolation: "read-only",
        }),
      ],
      NOW,
    );
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    const ready = {
      ...added.value.state,
      tasks: {
        ...added.value.state.tasks,
        T1: {
          ...added.value.state.tasks.T1!,
          status: "done" as const,
          authorAgentRef: DEV_A_REF,
          authorRole: "engineer-1",
          evidence: {
            kind: "git-diff" as const,
            attemptId: "att-t1",
            baseCommit: "b".repeat(40),
            resultTreeHash: "a".repeat(40),
            actualChangedPaths: ["src/a.ts"],
            outOfScopeViolations: [],
            commandsRun: [],
            allPassed: true,
            verifiedAt: NOW,
          },
        },
        R1: { ...added.value.state.tasks.R1!, status: "doing" as const },
      },
    };

    // Case (1): shared-soft impl + read-only review -> repair shared-soft, rereview read-only;
    // falls back from retired engineer-1 to idle engineer-2 (AUD-30).
    const verdict = applyReviewVerdict(
      ready,
      "R1",
      {
        decision: "needs_revision",
        reviewerRef: REVIEWER_REF,
        reviewerRole: "reviewer-1",
        verdictStartTreeHash: "a".repeat(40),
        findings: [{ severity: "high", file: "src/a.ts", message: "fix edge case" }],
        summary: "needs fix",
        createdAt: NOW + 1,
      },
      NOW + 1,
    );
    expect(verdict.ok).toBe(true);
    if (!verdict.ok) return;
    const repair = verdict.value.state.tasks[verdict.value.spawnedRepairId!]!;
    const rereview = verdict.value.state.tasks[verdict.value.spawnedRereviewId!]!;
    expect(repair.role).toBe("engineer-2");
    expect(repair.isolation).toBe("shared-soft");
    expect(rereview.isolation).toBe("read-only");

    // Cases (2)-(4): verify worktree+worktree, remote-git/remote-env preservation,
    // and defensive upgrade of read-only write-kind reviewedTask to worktree.
    const isolationCases: Array<{
      reviewedIsolation: "worktree" | "remote-git" | "remote-env" | "read-only";
      reviewIsolation: "worktree" | "read-only" | "remote-git" | "remote-env";
      expectedRepair: "worktree" | "remote-git" | "remote-env";
      expectedRereview: "worktree" | "read-only" | "remote-git" | "remote-env";
    }> = [
      {
        reviewedIsolation: "worktree",
        reviewIsolation: "worktree",
        expectedRepair: "worktree",
        expectedRereview: "worktree",
      },
      {
        reviewedIsolation: "remote-git",
        reviewIsolation: "read-only",
        expectedRepair: "remote-git",
        expectedRereview: "read-only",
      },
      {
        reviewedIsolation: "remote-env",
        reviewIsolation: "remote-env",
        expectedRepair: "remote-env",
        expectedRereview: "remote-env",
      },
      {
        reviewedIsolation: "read-only",
        reviewIsolation: "read-only",
        expectedRepair: "shared-soft",
        expectedRereview: "read-only",
      },
    ];

    for (const [idx, c] of isolationCases.entries()) {
      const caseState = {
        ...ready,
        tasks: {
          ...ready.tasks,
          T1: {
            ...ready.tasks.T1!,
            isolation: c.reviewedIsolation,
          },
          R1: {
            ...ready.tasks.R1!,
            isolation: c.reviewIsolation,
          },
        },
      };
      const res = applyReviewVerdict(
        caseState,
        "R1",
        {
          decision: "needs_revision",
          reviewerRef: REVIEWER_REF,
          reviewerRole: "reviewer-1",
          verdictStartTreeHash: "a".repeat(40),
          findings: [{ severity: "high", file: "src/a.ts", message: `case ${idx}` }],
          summary: `needs fix ${idx}`,
          createdAt: NOW + 10 + idx,
        },
        NOW + 10 + idx,
      );
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.value.state.tasks[res.value.spawnedRepairId!]!.isolation).toBe(c.expectedRepair);
      expect(res.value.state.tasks[res.value.spawnedRereviewId!]!.isolation).toBe(c.expectedRereview);
    }

    // If ALL same-tier roles are retired -> returns ERR_INVALID_STATE
    const allRetired = {
      ...ready,
      members: {
        ...ready.members,
        "engineer-2": { ...ready.members["engineer-2"]!, state: "retired" as const },
      },
    };
    const noFallback = applyReviewVerdict(
      allRetired,
      "R1",
      {
        decision: "needs_revision",
        reviewerRef: REVIEWER_REF,
        reviewerRole: "reviewer-1",
        verdictStartTreeHash: "a".repeat(40),
        findings: [{ severity: "high", file: "src/a.ts", message: "fix" }],
        summary: "needs fix",
        createdAt: NOW + 2,
      },
      NOW + 2,
    );
    expect(noFallback.ok).toBe(false);
    if (!noFallback.ok) expect(noFallback.error.code).toBe("ERR_INVALID_STATE");
  });
});
