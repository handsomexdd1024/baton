import { describe, expect, it } from "vitest";
import {
  addTasksToRun,
  evaluateLayer1TelemetryFunnel,
  evaluateSweepTick,
  issueLease,
  PROMPT_MESSAGES,
  renewStalledLease,
  validateL3Phase2SmokeCommandsForRole,
} from "@baton/core";
import {
  OrchEventSchema,
  OrchRunInputSchema,
  OrchTasksInputSchema,
  type RunState,
} from "@baton/protocol";
import {
  DEV_A_REF,
  DEV_B_REF,
  makeMember,
  makeRunState,
  makeTaskInput,
  NOW,
} from "./fixtures.js";

const sweepPolicy = {
  maxL1Reminders: 2,
  zeroByteStallMs: 60_000,
  idleGraceMs: 10_000,
};

function setupActiveWorktreeRun() {
  const base = makeRunState({
    members: {
      "engineer-1": makeMember("engineer-1", DEV_A_REF),
      "engineer-2": makeMember("engineer-2", DEV_B_REF),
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
  if (!added.ok) throw new Error("addTasksToRun failed in fixture");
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
  if (!leased.ok) throw new Error("issueLease failed in fixture");
  return { state: leased.value.state, attemptId: leased.value.lease.attemptId };
}

describe("T-fix-p0-core-protocol Slice A protocol surface", () => {
  it("accepts renew_lease and set_integration_smoke_commands on captain schemas", () => {
    const renew = OrchTasksInputSchema.safeParse({
      action: "renew_lease",
      runId: "r1",
      taskId: "T1",
    });
    expect(renew.success).toBe(true);
    const renewWithReason = OrchTasksInputSchema.safeParse({
      action: "renew_lease",
      runId: "r1",
      taskId: "T1",
      reason: "stalled after 2 reminders",
    });
    expect(renewWithReason.success).toBe(true);

    const smoke = OrchRunInputSchema.safeParse({
      action: "set_integration_smoke_commands",
      runId: "r1",
      integrationSmokeCommands: ["pnpm test"],
    });
    expect(smoke.success).toBe(true);
    expect(
      OrchRunInputSchema.safeParse({
        action: "set_integration_smoke_commands",
        runId: "r1",
        integrationSmokeCommands: [],
      }).success,
    ).toBe(false);
  });

  it("keeps captain static prompt quick references in sync in zh and en", () => {
    expect(PROMPT_MESSAGES.zh["captain.static.prefix"]).toContain(
      "set_integration_smoke_commands{runId,integrationSmokeCommands[]}",
    );
    expect(PROMPT_MESSAGES.zh["captain.static.prefix"]).toContain(
      "renew_lease{runId,taskId,reason?}",
    );
    expect(PROMPT_MESSAGES.en["captain.static.prefix"]).toContain(
      "set_integration_smoke_commands{runId,integrationSmokeCommands[]}",
    );
    expect(PROMPT_MESSAGES.en["captain.static.prefix"]).toContain(
      "renew_lease{runId,taskId,reason?}",
    );
  });
});

describe("T-fix-p0-core-protocol Slice A2 attention / permission-waiting stall exemption", () => {
  it("evaluateSweepTick skips zero-output stall detection and L2 escalation for attention members", () => {
    const { state, attemptId } = setupActiveWorktreeRun();
    const attentionState: RunState = {
      ...state,
      leases: {
        ...state.leases,
        [attemptId]: {
          ...state.leases[attemptId]!,
          remindersSent: 2,
          stallGraceCount: 1,
        },
      },
      members: {
        ...state.members,
        "engineer-1": {
          ...state.members["engineer-1"]!,
          state: "attention",
        },
      },
    };

    const sweep = evaluateSweepTick(
      attentionState,
      { T1: 0 },
      sweepPolicy,
      NOW + 900_000,
    );
    expect(sweep.decisions).toHaveLength(0);
    expect(sweep.events).toHaveLength(0);
    expect(sweep.state.leases[attemptId]?.status).toBe("active");
    expect(sweep.state.tasks["T1"]?.status).toBe("doing");

    // Control: once attention clears, the same silent zero-byte state escalates.
    const workingState: RunState = {
      ...attentionState,
      members: {
        ...attentionState.members,
        "engineer-1": {
          ...attentionState.members["engineer-1"]!,
          state: "working",
        },
      },
    };
    const control = evaluateSweepTick(
      workingState,
      { T1: 0 },
      sweepPolicy,
      NOW + 900_000,
    );
    expect(control.decisions.length).toBeGreaterThan(0);
    expect(control.decisions[0]?.action).toBe("escalate_l2_stalled");
    expect(control.state.leases[attemptId]?.status).toBe("stalled");
  });

  it("evaluateLayer1TelemetryFunnel reports permission_waiting before the hard ceiling", () => {
    const codingTask = {
      kind: "implementation" as const,
      difficulty: "M" as const,
      plan: null,
      planApprovalRequired: false,
    };
    const waiting = evaluateLayer1TelemetryFunnel({
      now: NOW + 480_000,
      task: codingTask,
      leaseStartedAt: NOW,
      dirtyBytes: 0,
      activeTurn: true,
      recentToolCalls: [],
      isPermissionWaiting: true,
    });
    expect(waiting.verdict).toBe("none");
    expect(waiting.reason).toBe("permission_waiting");
    expect(waiting.resetStallCounters).toBe(false);
    expect(waiting.skipSidecar).toBe(true);

    // Dirty work still wins over permission_waiting.
    const dirty = evaluateLayer1TelemetryFunnel({
      now: NOW + 480_000,
      task: codingTask,
      leaseStartedAt: NOW,
      dirtyBytes: 120,
      activeTurn: true,
      recentToolCalls: [],
      isPermissionWaiting: true,
    });
    expect(dirty.verdict).toBe("none");
    expect(dirty.reason).toBe("dirty_bytes_nonzero");

    // Without the flag the same input escalates through the hard ceiling.
    const ceiling = evaluateLayer1TelemetryFunnel({
      now: NOW + 480_000,
      task: codingTask,
      leaseStartedAt: NOW,
      dirtyBytes: 0,
      activeTurn: true,
      recentToolCalls: [],
      isPermissionWaiting: false,
    });
    expect(ceiling.verdict).toBe("hard_ceiling_l2");
  });
});

describe("T-fix-p0-core-protocol Slice A3 renewStalledLease", () => {
  it("renews an escalated/stalled lease in place, preserving worktree coordinates and incrementing leaseEpoch", () => {
    const { state, attemptId } = setupActiveWorktreeRun();
    const prior = state.leases[attemptId]!;
    const escalated: RunState = {
      ...state,
      tasks: {
        ...state.tasks,
        T1: { ...state.tasks["T1"]!, status: "escalated" },
      },
      leases: {
        ...state.leases,
        [attemptId]: {
          ...prior,
          status: "stalled",
          remindersSent: 2,
          stallGraceCount: 1,
          stallGraceUntil: NOW + 300_000,
        },
      },
      members: {
        ...state.members,
        "engineer-1": {
          ...state.members["engineer-1"]!,
          state: "attention",
        },
      },
    };
    const renewAt = NOW + 100_000;
    const renewed = renewStalledLease(
      escalated,
      "T1",
      "stalled after 2 L1 reminders",
      renewAt,
    );
    expect(renewed.ok).toBe(true);
    if (!renewed.ok) return;

    const { lease, task, priorLease, state: nextState, events } = renewed.value;
    const expectedEpoch =
      Math.max(escalated.tasks["T1"]!.leaseEpoch, prior.leaseEpoch) + 1;
    expect(lease.attemptId).not.toBe(attemptId);
    expect(lease.status).toBe("active");
    expect(lease.leaseEpoch).toBe(expectedEpoch);
    expect(lease.leaseEpoch).toBe(prior.leaseEpoch + 1);
    expect(lease.role).toBe(prior.role);
    expect(lease.agentRef).toEqual(prior.agentRef);
    expect(lease.worktreePath).toBe(prior.worktreePath);
    expect(lease.branchName).toBe(prior.branchName);
    expect(lease.baseCommit).toBe(prior.baseCommit);
    expect(lease.startedAt).toBe(renewAt);
    expect(lease.lastActivityAt).toBe(renewAt);
    expect(lease.remindersSent).toBe(0);
    expect(lease.stallGraceCount).toBe(0);
    expect(lease.stallGraceUntil).toBeNull();

    expect(task.id).toBe("T1");
    expect(task.status).toBe("doing");
    expect(task.activeAttemptId).toBe(lease.attemptId);
    expect(task.leaseEpoch).toBe(lease.leaseEpoch);
    expect(task.updatedAt).toBe(renewAt);

    // Prior stalled lease is preserved (never upgraded to active), new lease stored.
    expect(nextState.leases[attemptId]?.status).toBe("stalled");
    expect(nextState.leases[lease.attemptId]).toEqual(lease);
    expect(nextState.tasks["T1"]).toEqual(task);

    const member = nextState.members["engineer-1"]!;
    expect(member.state).toBe("working");
    expect(member.activeTaskId).toBe("T1");
    expect(member.activeAttemptId).toBe(lease.attemptId);
    expect(member.lastSeenAt).toBe(renewAt);

    expect(nextState.eventSeq).toBe(escalated.eventSeq + 1);
    expect(events).toHaveLength(1);
    const event = OrchEventSchema.parse(events[0]);
    expect(event.type).toBe("lease.resumed");
    expect(event.seq).toBe(nextState.eventSeq);
    if (event.type === "lease.resumed") {
      expect(event.attemptId).toBe(lease.attemptId);
      expect(event.leaseEpoch).toBe(lease.leaseEpoch);
      expect(event.reason).toContain("lease_renewed");
    }
    expect(priorLease.attemptId).toBe(attemptId);
  });

  it("renews a doing task whose active lease is stalled and reuses prior fields", () => {
    const { state, attemptId } = setupActiveWorktreeRun();
    const stalledState: RunState = {
      ...state,
      leases: {
        ...state.leases,
        [attemptId]: {
          ...state.leases[attemptId]!,
          status: "stalled",
          remindersSent: 3,
        },
      },
      members: {
        ...state.members,
        "engineer-1": {
          ...state.members["engineer-1"]!,
          state: "working",
          activeTaskId: "T1",
          activeAttemptId: attemptId,
        },
      },
    };
    const renewed = renewStalledLease(stalledState, "T1", undefined, NOW + 50_000);
    expect(renewed.ok).toBe(true);
    if (!renewed.ok) return;
    expect(renewed.value.lease.leaseEpoch).toBe(2);
    expect(renewed.value.task.status).toBe("doing");
    expect(renewed.value.lease.worktreePath).toBe("/wt/T1");
    expect(renewed.value.lease.branchName).toBe("orch/T1");
    expect(renewed.value.lease.baseCommit).toBe("c0");
    expect(renewed.value.lease.agentRef).toEqual(DEV_A_REF);
  });

  it("rejects paused runs, missing tasks, terminal states, waiting_dependency, and already-active tasks", () => {
    const { state, attemptId } = setupActiveWorktreeRun();
    const paused: RunState = { ...state, status: "paused" };
    const pausedResult = renewStalledLease(paused, "T1", "retry", NOW + 10_000);
    expect(pausedResult.ok).toBe(false);
    if (!pausedResult.ok) expect(pausedResult.error.code).toBe("ERR_INVALID_STATE");

    const missing = renewStalledLease(state, "NOPE", "retry", NOW + 10_000);
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe("ERR_NOT_FOUND");

    // Active lease on a doing task -> already active, reject.
    const activeResult = renewStalledLease(state, "T1", "retry", NOW + 10_000);
    expect(activeResult.ok).toBe(false);
    if (!activeResult.ok) expect(activeResult.error.code).toBe("ERR_INVALID_STATE");

    const stalledBase: RunState = {
      ...state,
      leases: {
        ...state.leases,
        [attemptId]: { ...state.leases[attemptId]!, status: "stalled" },
      },
    };

    for (const status of ["done", "failed", "cancelled"] as const) {
      const terminal: RunState = {
        ...stalledBase,
        tasks: { ...stalledBase.tasks, T1: { ...stalledBase.tasks["T1"]!, status } },
      };
      const result = renewStalledLease(terminal, "T1", "retry", NOW + 10_000);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe("ERR_INVALID_STATE");
    }

    const parked: RunState = {
      ...stalledBase,
      tasks: {
        ...stalledBase.tasks,
        T1: { ...stalledBase.tasks["T1"]!, status: "waiting_dependency" },
      },
    };
    const parkedResult = renewStalledLease(parked, "T1", "retry", NOW + 10_000);
    expect(parkedResult.ok).toBe(false);
    if (!parkedResult.ok) {
      expect(parkedResult.error.code).toBe("ERR_INVALID_STATE");
      expect(parkedResult.error.message.toLowerCase()).toContain("unpark");
    }

    // To-do task without any renewable lease.
    const todoState: RunState = {
      ...state,
      tasks: { ...state.tasks, T1: { ...state.tasks["T1"]!, status: "todo" } },
    };
    const todoResult = renewStalledLease(todoState, "T1", "retry", NOW + 10_000);
    expect(todoResult.ok).toBe(false);
    if (!todoResult.ok) expect(todoResult.error.code).toBe("ERR_INVALID_STATE");
  });

  it("rejects retired, offline, and busy members", () => {
    const { state, attemptId } = setupActiveWorktreeRun();
    const stalledBase: RunState = {
      ...state,
      tasks: { ...state.tasks, T1: { ...state.tasks["T1"]!, status: "escalated" } },
      leases: {
        ...state.leases,
        [attemptId]: { ...state.leases[attemptId]!, status: "stalled" },
      },
      members: {
        ...state.members,
        "engineer-1": {
          ...state.members["engineer-1"]!,
          activeTaskId: null,
          activeAttemptId: null,
        },
      },
    };

    for (const memberState of ["retired", "offline"] as const) {
      const badMember: RunState = {
        ...stalledBase,
        members: {
          ...stalledBase.members,
          "engineer-1": {
            ...stalledBase.members["engineer-1"]!,
            state: memberState,
          },
        },
      };
      const result = renewStalledLease(badMember, "T1", "retry", NOW + 10_000);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe("ERR_INVALID_STATE");
        expect(result.error.message).toContain(memberState);
      }
    }

    // Member busy on another task via activeTaskId.
    const busyMember: RunState = {
      ...stalledBase,
      members: {
        ...stalledBase.members,
        "engineer-1": {
          ...stalledBase.members["engineer-1"]!,
          state: "working",
          activeTaskId: "T-other",
        },
      },
    };
    const busyResult = renewStalledLease(busyMember, "T1", "retry", NOW + 10_000);
    expect(busyResult.ok).toBe(false);
    if (!busyResult.ok) expect(busyResult.error.code).toBe("ERR_INVALID_STATE");

    // Member busy on another task via an active lease owned by the same role.
    const otherLease = {
      ...state.leases[attemptId]!,
      attemptId: "att-T-other-e1-1",
      taskId: "T-other",
      status: "active" as const,
    };
    const busyViaLease: RunState = {
      ...stalledBase,
      leases: { ...stalledBase.leases, [otherLease.attemptId]: otherLease },
    };
    const busyLeaseResult = renewStalledLease(
      busyViaLease,
      "T1",
      "retry",
      NOW + 10_000,
    );
    expect(busyLeaseResult.ok).toBe(false);
    if (!busyLeaseResult.ok) {
      expect(busyLeaseResult.error.code).toBe("ERR_INVALID_STATE");
    }
  });
});

describe("T-fix-p0-core-protocol Slice A4 validateL3Phase2SmokeCommandsForRole", () => {
  it("blocks missing integration smoke commands for contract-mode engineer implementation tasks", () => {
    const state = makeRunState({
      mode: "contract",
      testAuthorExempt: false,
      integrationSmokeCommands: [],
    });
    const task = { id: "T1", kind: "implementation" as const, testAuthor: undefined };

    const blocked = validateL3Phase2SmokeCommandsForRole(state, task, "engineer-1");
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.error.code).toBe("ERR_CONTRACT_VIOLATION");
      expect(blocked.error.message).toContain("set_integration_smoke_commands");
    }

    const baseRoleBlocked = validateL3Phase2SmokeCommandsForRole(
      state,
      task,
      "engineer",
    );
    expect(baseRoleBlocked.ok).toBe(false);

    const whitespaceOnly = validateL3Phase2SmokeCommandsForRole(
      { ...state, integrationSmokeCommands: ["   ", ""] },
      task,
      "engineer-1",
    );
    expect(whitespaceOnly.ok).toBe(false);

    const withSmoke = validateL3Phase2SmokeCommandsForRole(
      { ...state, integrationSmokeCommands: ["pnpm test"] },
      task,
      "engineer-1",
    );
    expect(withSmoke.ok).toBe(true);
  });

  it("exempts non-contract modes, testAuthorExempt runs, non-implementation kinds, test authors, and non-engineer roles", () => {
    const emptySmoke = makeRunState({
      mode: "contract",
      testAuthorExempt: false,
      integrationSmokeCommands: [],
    });
    const task = { id: "T1", kind: "implementation" as const, testAuthor: undefined };

    expect(
      validateL3Phase2SmokeCommandsForRole(
        { ...emptySmoke, mode: "team" },
        task,
        "engineer-1",
      ).ok,
    ).toBe(true);
    expect(
      validateL3Phase2SmokeCommandsForRole(
        { ...emptySmoke, testAuthorExempt: true },
        task,
        "engineer-1",
      ).ok,
    ).toBe(true);
    expect(
      validateL3Phase2SmokeCommandsForRole(
        emptySmoke,
        { id: "T2", kind: "skeleton", testAuthor: undefined },
        "engineer-1",
      ).ok,
    ).toBe(true);
    expect(
      validateL3Phase2SmokeCommandsForRole(
        emptySmoke,
        { id: "T3", kind: "implementation", testAuthor: true },
        "engineer-1",
      ).ok,
    ).toBe(true);
    for (const role of ["reviewer", "researcher", "debugger", "tech-lead"]) {
      expect(
        validateL3Phase2SmokeCommandsForRole(emptySmoke, task, role).ok,
      ).toBe(true);
    }
  });

  it("is reused by addTasksToRun, keeping ERR_CONTRACT_VIOLATION for empty smoke commands", () => {
    const base = makeRunState({
      mode: "contract",
      testAuthorExempt: false,
      integrationSmokeCommands: [],
      members: { "engineer-1": makeMember("engineer-1", DEV_A_REF) },
    });
    const added = addTasksToRun(
      base,
      [
        makeTaskInput({
          id: "T1",
          title: "Business slice",
          isolation: "worktree",
          inScope: ["src/a.ts"],
        }),
      ],
      NOW,
    );
    expect(added.ok).toBe(false);
    if (!added.ok) {
      expect(added.error.code).toBe("ERR_CONTRACT_VIOLATION");
      expect(added.error.message).toContain("set_integration_smoke_commands");
    }

    const allowed = addTasksToRun(
      { ...base, integrationSmokeCommands: ["pnpm test"] },
      [
        makeTaskInput({
          id: "T1",
          title: "Business slice",
          role: "engineer-1",
          isolation: "worktree",
          inScope: ["src/a.ts"],
        }),
        makeTaskInput({
          id: "T2",
          title: "Independent tests",
          role: "engineer-2",
          kind: "implementation",
          testAuthor: true,
          isolation: "worktree",
          inScope: ["test/a.test.ts"],
          after: [],
        }),
      ],
      NOW,
    );
    expect(allowed.ok).toBe(true);
  });
});
