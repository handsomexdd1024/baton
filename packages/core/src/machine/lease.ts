import {
  err,
  ok,
  type AgentRef,
  type AttemptLease,
  type KernelResult,
  type OrchEvent,
  type RunState,
  type TaskContract,
  type VerificationEvidence,
} from "@baton/protocol";
import { pruneStaleMemberDeliveries } from "./comm.js";
import { isRoleEnabledForRun } from "./mode.js";

/** Lease statuses that still own a task or host slot and must be settled. */
export const NON_TERMINAL_LEASE_STATUSES: ReadonlySet<AttemptLease["status"]> =
  new Set([
    "active",
    "waiting_dependency",
    "stalled",
    "interrupted",
    "host_offline",
  ]);

export function isNonTerminalLeaseStatus(status: AttemptLease["status"]): boolean {
  return NON_TERMINAL_LEASE_STATUSES.has(status);
}

/**
 * True when a lease still actively owns its task/slot. Historical `stalled` or
 * `host_offline` leases remain on `state.leases` for auditability after lease
 * renewal or task completion, so consumers must check `task.activeAttemptId`.
 */
export function isLiveLease(
  state: Pick<RunState, "tasks">,
  lease: Pick<AttemptLease, "attemptId" | "taskId" | "status">,
): boolean {
  if (lease.status === "active" || lease.status === "waiting_dependency") {
    return true;
  }
  if (lease.status === "stalled" || lease.status === "host_offline") {
    const task = state.tasks[lease.taskId];
    return (
      task !== undefined &&
      task.activeAttemptId === lease.attemptId &&
      task.status !== "done" &&
      task.status !== "cancelled"
    );
  }
  return false;
}

function unlockPendingDependents(
  tasks: Record<string, TaskContract>,
  now: number,
): Record<string, TaskContract> {
  let nextTasks: Record<string, TaskContract> | null = null;
  for (const [id, task] of Object.entries(tasks)) {
    if (task.status !== "pending") continue;
    const allDepsDone = task.after.every((depId) => {
      const dep = tasks[depId];
      return dep !== undefined && dep.status === "done";
    });
    if (allDepsDone) {
      if (!nextTasks) nextTasks = { ...tasks };
      nextTasks[id] = { ...task, status: "todo", updatedAt: now };
    }
  }
  return nextTasks ?? tasks;
}

export function issueLease(
  state: RunState,
  params: {
    taskId: string;
    role: string;
    agentRef: AgentRef;
    baseCommit: string | null;
    worktreePath: string | null;
    branchName: string | null;
    degradedCapabilities?: string[];
    attemptId?: string;
  },
  now: number,
): KernelResult<{
  state: RunState;
  lease: AttemptLease;
  events: OrchEvent[];
}> {
  const task = state.tasks[params.taskId];
  if (!task) {
    return err("ERR_NOT_FOUND", `Task "${params.taskId}" not found`, {
      taskId: params.taskId,
    });
  }

  if (!isRoleEnabledForRun(state, params.role)) {
    return err(
      "ERR_PERMISSION_DENIED",
      `Role "${params.role}" is outside the enabled role-family mask for run "${state.runId}"`,
      {
        taskId: params.taskId,
        role: params.role,
        enabledRoles: [...state.enabledRoles],
      },
    );
  }

  if (
    task.status === "done" ||
    task.status === "cancelled" ||
    task.status === "failed"
  ) {
    return err(
      "ERR_INVALID_STATE",
      `Cannot issue lease for task "${params.taskId}" in terminal status "${task.status}"`,
      { taskId: params.taskId, status: task.status },
    );
  }

  if (task.status === "waiting_dependency") {
    return err(
      "ERR_LEASE_CONFLICT",
      `Task "${params.taskId}" is parked in waiting_dependency (attempt "${task.activeAttemptId ?? "unknown"}") and cannot be re-dispatched; unpark or reassign it instead`,
      {
        taskId: params.taskId,
        status: task.status,
        activeAttemptId: task.activeAttemptId,
        leaseEpoch: task.leaseEpoch,
      },
    );
  }

  if (task.activeAttemptId !== null) {
    const existingLease = state.leases[task.activeAttemptId];
    if (
      existingLease &&
      (existingLease.status === "active" ||
        existingLease.status === "waiting_dependency")
    ) {
      return err(
        "ERR_LEASE_CONFLICT",
        `Task "${params.taskId}" already has a ${existingLease.status} lease "${task.activeAttemptId}"`,
        {
          taskId: params.taskId,
          activeAttemptId: task.activeAttemptId,
          leaseEpoch: task.leaseEpoch,
          leaseStatus: existingLease.status,
        },
      );
    }
  }

  const nextEpoch = task.leaseEpoch + 1;
  let attemptId: string;
  if (params.attemptId !== undefined) {
    const trimmed = params.attemptId.trim();
    if (trimmed.length === 0) {
      return err(
        "ERR_CONTRACT_VIOLATION",
        `Pre-allocated attemptId for task "${params.taskId}" must be non-empty`,
        { taskId: params.taskId },
      );
    }
    if (Object.prototype.hasOwnProperty.call(state.leases, trimmed)) {
      return err(
        "ERR_LEASE_CONFLICT",
        `Attempt id "${trimmed}" already exists in run "${state.runId}"`,
        { taskId: params.taskId, attemptId: trimmed },
      );
    }
    attemptId = trimmed;
  } else {
    attemptId = `att-${params.taskId}-e${nextEpoch}-${now}`;
  }

  const lease: AttemptLease = {
    attemptId,
    taskId: params.taskId,
    role: params.role,
    agentRef: params.agentRef,
    leaseEpoch: nextEpoch,
    contractRevision: task.contractRevision,
    baseCommit: params.baseCommit,
    worktreePath: params.worktreePath,
    branchName: params.branchName,
    status: "active",
    startedAt: now,
    lastActivityAt: now,
    remindersSent: 0,
    degradedCapabilities: params.degradedCapabilities
      ? [...params.degradedCapabilities]
      : [],
  };

  const nextTask: TaskContract = {
    ...task,
    status: "doing",
    role: params.role,
    activeAttemptId: attemptId,
    leaseEpoch: nextEpoch,
    authorAgentRef:
      task.kind === "review" ? task.authorAgentRef : params.agentRef,
    authorRole: task.kind === "review" ? task.authorRole : params.role,
    updatedAt: now,
  };

  const nextLeases: Record<string, AttemptLease> = {
    ...state.leases,
    [attemptId]: lease,
  };

  let nextMembers = state.members;
  const member = state.members[params.role];
  if (member) {
    nextMembers = {
      ...state.members,
      [params.role]: {
        ...member,
        state: "working",
        activeTaskId: params.taskId,
        activeAttemptId: attemptId,
        lastSeenAt: now,
      },
    };
  }

  const nextSeq = state.eventSeq + 1;
  const events: OrchEvent[] = [
    {
      seq: nextSeq,
      runId: state.runId,
      at: now,
      type: "task.claimed",
      taskId: params.taskId,
      attemptId,
      role: params.role,
      leaseEpoch: nextEpoch,
    },
  ];

  const nextState: RunState = {
    ...state,
    tasks: { ...state.tasks, [params.taskId]: nextTask },
    leases: nextLeases,
    members: nextMembers,
    eventSeq: nextSeq,
    updatedAt: now,
  };

  return ok({ state: nextState, lease, events });
}

export function revokeActiveLease(
  state: RunState,
  taskId: string,
  reason: string,
  now: number,
): KernelResult<{
  state: RunState;
  revoked: AttemptLease | null;
  events: OrchEvent[];
}> {
  const task = state.tasks[taskId];
  if (!task) {
    return err("ERR_NOT_FOUND", `Task "${taskId}" not found`, { taskId });
  }

  if (task.activeAttemptId === null) {
    return ok({ state, revoked: null, events: [] });
  }

  const attemptId = task.activeAttemptId;
  const existingLease = state.leases[attemptId];

  // Step 1: mark the lease revoked first (preserving monotonic task.leaseEpoch).
  const revokedLease: AttemptLease | null = existingLease
    ? { ...existingLease, status: "revoked", lastActivityAt: now }
    : null;

  const nextLeases = revokedLease
    ? { ...state.leases, [attemptId]: revokedLease }
    : state.leases;

  // Step 2: clear activeAttemptId on the task and return in-flight tasks to "todo".
  const nextTask: TaskContract = {
    ...task,
    activeAttemptId: null,
    status:
      task.status === "doing" ||
      task.status === "waiting_dependency" ||
      task.status === "escalated"
        ? "todo"
        : task.status,
    updatedAt: now,
  };

  let nextMembers = state.members;
  if (existingLease) {
    const member = state.members[existingLease.role];
    if (member && member.activeAttemptId === attemptId) {
      nextMembers = {
        ...state.members,
        [existingLease.role]: {
          ...member,
          state: member.state === "retired" ? "retired" : "idle",
          activeTaskId: null,
          activeAttemptId: null,
          lastSeenAt: now,
        },
      };
    }
  }

  const nextSeq = state.eventSeq + 1;
  const events: OrchEvent[] = [
    {
      seq: nextSeq,
      runId: state.runId,
      at: now,
      type: "lease.revoked",
      taskId,
      attemptId,
      leaseEpoch: task.leaseEpoch,
      reason,
    },
  ];

  let nextState: RunState = {
    ...state,
    tasks: { ...state.tasks, [taskId]: nextTask },
    leases: nextLeases,
    members: nextMembers,
    eventSeq: nextSeq,
    updatedAt: now,
  };

  if (existingLease) {
    nextState = pruneStaleMemberDeliveries(
      nextState,
      existingLease.role,
      attemptId,
      now,
    ).state;
  }

  return ok({ state: nextState, revoked: revokedLease, events });
}

export interface ParkLeaseOptions {
  reason: string;
  waitingForTaskIds?: string[];
}

/**
 * Parks an active lease in-place into `waiting_dependency` without revoking it
 * or incrementing `leaseEpoch`. L1/L2 stall timers pause while parked.
 */
export function parkActiveLease(
  state: RunState,
  taskId: string,
  optionsOrReason: string | ParkLeaseOptions,
  now: number,
): KernelResult<{
  state: RunState;
  lease: AttemptLease;
  task: TaskContract;
  waitingForTaskIds: string[];
  events: OrchEvent[];
}> {
  if (state.status !== "active") {
    return err(
      "ERR_INVALID_STATE",
      `Cannot park task "${taskId}" while run "${state.runId}" is in status "${state.status}"`,
      { runId: state.runId, taskId, status: state.status },
    );
  }

  const task = state.tasks[taskId];
  if (!task) {
    return err("ERR_NOT_FOUND", `Task "${taskId}" not found`, { taskId });
  }

  const rawReason =
    typeof optionsOrReason === "string"
      ? optionsOrReason
      : optionsOrReason.reason;
  const reason = rawReason.trim();
  if (reason.length === 0) {
    return err(
      "ERR_CONTRACT_VIOLATION",
      `Parking task "${taskId}" requires a non-empty reason`,
      { taskId },
    );
  }

  const rawWaiting =
    typeof optionsOrReason === "string"
      ? []
      : (optionsOrReason.waitingForTaskIds ?? []);
  const waitingForTaskIds: string[] = [];
  const seenWaiting = new Set<string>();
  for (const rawId of rawWaiting) {
    const depId = rawId.trim();
    if (depId.length === 0) {
      return err(
        "ERR_CONTRACT_VIOLATION",
        `waitingForTaskIds entries for task "${taskId}" must be non-empty`,
        { taskId },
      );
    }
    if (depId === taskId) {
      return err(
        "ERR_DAG_CYCLE",
        `Task "${taskId}" cannot wait on itself`,
        { taskId, cycle: [taskId, taskId] },
      );
    }
    if (!Object.prototype.hasOwnProperty.call(state.tasks, depId)) {
      return err(
        "ERR_NOT_FOUND",
        `Task "${taskId}" cannot wait on unknown task "${depId}"`,
        { taskId, missingTaskId: depId },
      );
    }
    if (!seenWaiting.has(depId)) {
      seenWaiting.add(depId);
      waitingForTaskIds.push(depId);
    }
  }

  if (task.activeAttemptId === null) {
    return err(
      "ERR_INVALID_STATE",
      `Task "${taskId}" has no active lease to park (status: ${task.status})`,
      { taskId, status: task.status },
    );
  }

  const attemptId = task.activeAttemptId;
  const lease = state.leases[attemptId];
  if (!lease || lease.taskId !== taskId || lease.leaseEpoch !== task.leaseEpoch) {
    return err(
      "ERR_INVALID_STATE",
      `Lease "${attemptId}" for task "${taskId}" is missing or epoch-mismatched`,
      { taskId, attemptId, taskEpoch: task.leaseEpoch },
    );
  }

  if (lease.status === "waiting_dependency") {
    return err(
      "ERR_INVALID_STATE",
      `Task "${taskId}" (attempt "${attemptId}") is already parked in waiting_dependency`,
      { taskId, attemptId, leaseStatus: lease.status },
    );
  }

  if (lease.status !== "active" || task.status !== "doing") {
    return err(
      "ERR_INVALID_STATE",
      `Cannot park task "${taskId}" in task status "${task.status}" / lease status "${lease.status}" (expected doing / active)`,
      { taskId, attemptId, taskStatus: task.status, leaseStatus: lease.status },
    );
  }

  const parkedLease: AttemptLease = {
    ...lease,
    status: "waiting_dependency",
    lastActivityAt: now,
  };

  const parkedTask: TaskContract = {
    ...task,
    status: "waiting_dependency",
    updatedAt: now,
  };

  let nextMembers = state.members;
  const member = state.members[lease.role];
  if (member && member.activeAttemptId === attemptId) {
    nextMembers = {
      ...state.members,
      [lease.role]: {
        ...member,
        state:
          member.state === "retired" || member.state === "offline"
            ? member.state
            : "attention",
        lastSeenAt: now,
      },
    };
  }

  const nextSeq = state.eventSeq + 1;
  const events: OrchEvent[] = [
    {
      seq: nextSeq,
      runId: state.runId,
      at: now,
      type: "lease.parked",
      taskId,
      attemptId,
      leaseEpoch: lease.leaseEpoch,
      role: lease.role,
      reason,
      waitingForTaskIds,
    },
  ];

  const nextState: RunState = {
    ...state,
    tasks: { ...state.tasks, [taskId]: parkedTask },
    leases: { ...state.leases, [attemptId]: parkedLease },
    members: nextMembers,
    eventSeq: nextSeq,
    updatedAt: now,
  };

  return ok({
    state: nextState,
    lease: parkedLease,
    task: parkedTask,
    waitingForTaskIds,
    events,
  });
}

/**
 * Resumes a parked `waiting_dependency` lease in-place back to `active`,
 * preserving `attemptId` and `leaseEpoch`, refreshing `lastActivityAt = now`,
 * and resetting `remindersSent = 0`.
 */
export function unparkLease(
  state: RunState,
  taskId: string,
  reason: string | undefined,
  now: number,
): KernelResult<{
  state: RunState;
  lease: AttemptLease;
  task: TaskContract;
  events: OrchEvent[];
}> {
  if (state.status !== "active") {
    return err(
      "ERR_INVALID_STATE",
      `Cannot unpark task "${taskId}" while run "${state.runId}" is in status "${state.status}"`,
      { runId: state.runId, taskId, status: state.status },
    );
  }

  const task = state.tasks[taskId];
  if (!task) {
    return err("ERR_NOT_FOUND", `Task "${taskId}" not found`, { taskId });
  }

  if (task.activeAttemptId === null) {
    return err(
      "ERR_INVALID_STATE",
      `Task "${taskId}" has no parked lease to unpark (status: ${task.status})`,
      { taskId, status: task.status },
    );
  }

  const attemptId = task.activeAttemptId;
  const lease = state.leases[attemptId];
  if (!lease || lease.taskId !== taskId || lease.leaseEpoch !== task.leaseEpoch) {
    return err(
      "ERR_INVALID_STATE",
      `Lease "${attemptId}" for task "${taskId}" is missing or epoch-mismatched`,
      { taskId, attemptId, taskEpoch: task.leaseEpoch },
    );
  }

  if (
    lease.status !== "waiting_dependency" ||
    task.status !== "waiting_dependency"
  ) {
    return err(
      "ERR_INVALID_STATE",
      `Cannot unpark task "${taskId}" in task status "${task.status}" / lease status "${lease.status}" (expected waiting_dependency)`,
      { taskId, attemptId, taskStatus: task.status, leaseStatus: lease.status },
    );
  }

  const trimmedReason = reason?.trim();
  const resumedLease: AttemptLease = {
    ...lease,
    status: "active",
    lastActivityAt: now,
    remindersSent: 0,
  };

  const resumedTask: TaskContract = {
    ...task,
    status: "doing",
    updatedAt: now,
  };

  let nextMembers = state.members;
  const member = state.members[lease.role];
  if (member && (member.state === "retired" || member.state === "offline")) {
    return err(
      "ERR_INVALID_STATE",
      `Cannot unpark task "${taskId}" because member role "${lease.role}" is ${member.state}`,
      { taskId, attemptId, role: lease.role, memberState: member.state },
    );
  }
  if (member && member.activeAttemptId === attemptId) {
    nextMembers = {
      ...state.members,
      [lease.role]: {
        ...member,
        state: "working",
        lastSeenAt: now,
      },
    };
  }

  const nextSeq = state.eventSeq + 1;
  const events: OrchEvent[] = [
    {
      seq: nextSeq,
      runId: state.runId,
      at: now,
      type: "lease.resumed",
      taskId,
      attemptId,
      leaseEpoch: lease.leaseEpoch,
      role: lease.role,
      ...(trimmedReason ? { reason: trimmedReason } : {}),
    },
  ];

  const nextState: RunState = {
    ...state,
    tasks: { ...state.tasks, [taskId]: resumedTask },
    leases: { ...state.leases, [attemptId]: resumedLease },
    members: nextMembers,
    eventSeq: nextSeq,
    updatedAt: now,
  };

  return ok({
    state: nextState,
    lease: resumedLease,
    task: resumedTask,
    events,
  });
}

/**
 * Renews an escalated/stalled task lease in place: issues a fresh active lease
 * with an incremented `leaseEpoch`, reusing the prior lease's physical worktree
 * coordinates (`worktreePath` / `branchName` / `baseCommit`) and `agentRef`,
 * resetting stall observation fields, and rebinding the original member.
 *
 * Rejects terminal tasks, `waiting_dependency` (use unpark), tasks that still
 * hold an active lease, non-escalated/non-stalled tasks, and retired / offline /
 * busy members.
 */
export function renewStalledLease(
  state: RunState,
  taskId: string,
  reason: string | undefined,
  now: number,
): KernelResult<{
  state: RunState;
  lease: AttemptLease;
  task: TaskContract;
  priorLease: AttemptLease;
  events: OrchEvent[];
}> {
  if (state.status !== "active") {
    return err(
      "ERR_INVALID_STATE",
      `Cannot renew lease for task "${taskId}" while run "${state.runId}" is in status "${state.status}"`,
      { runId: state.runId, taskId, status: state.status },
    );
  }

  const task = state.tasks[taskId];
  if (!task) {
    return err("ERR_NOT_FOUND", `Task "${taskId}" not found`, { taskId });
  }

  const activeLease =
    task.activeAttemptId !== null
      ? state.leases[task.activeAttemptId]
      : undefined;

  if (
    task.status === "done" ||
    task.status === "cancelled" ||
    task.status === "failed"
  ) {
    return err(
      "ERR_INVALID_STATE",
      `Cannot renew lease for task "${taskId}" in terminal status "${task.status}"`,
      { taskId, status: task.status },
    );
  }

  if (task.status === "waiting_dependency") {
    return err(
      "ERR_INVALID_STATE",
      `Task "${taskId}" is parked in waiting_dependency; use unpark instead of renew_lease`,
      {
        taskId,
        status: task.status,
        activeAttemptId: task.activeAttemptId,
        hint: "call orch_tasks(action=\"unpark\", ...)",
      },
    );
  }

  if (activeLease?.status === "active") {
    return err(
      "ERR_INVALID_STATE",
      `Task "${taskId}" already has an active lease "${activeLease.attemptId}"; nothing to renew`,
      {
        taskId,
        attemptId: activeLease.attemptId,
        leaseStatus: activeLease.status,
      },
    );
  }

  const renewable =
    task.status === "escalated" ||
    (task.status === "doing" && activeLease?.status === "stalled");
  if (!renewable) {
    return err(
      "ERR_INVALID_STATE",
      `Cannot renew lease for task "${taskId}" in task status "${task.status}" / lease status "${activeLease?.status ?? "none"}" (expected escalated, or doing with a stalled lease)`,
      {
        taskId,
        status: task.status,
        attemptId: task.activeAttemptId,
        leaseStatus: activeLease?.status ?? null,
      },
    );
  }

  let priorLease: AttemptLease | undefined;
  if (task.activeAttemptId !== null) {
    const byActive = state.leases[task.activeAttemptId];
    if (byActive && byActive.taskId === taskId) priorLease = byActive;
  }
  if (!priorLease) {
    priorLease = Object.values(state.leases)
      .filter((lease) => lease.taskId === taskId)
      .sort((a, b) => b.leaseEpoch - a.leaseEpoch)[0];
  }
  if (!priorLease) {
    return err(
      "ERR_INVALID_STATE",
      `Task "${taskId}" has no prior lease to renew`,
      { taskId, status: task.status },
    );
  }

  if (
    priorLease.status !== "stalled" &&
    priorLease.status !== "revoked" &&
    priorLease.status !== "interrupted"
  ) {
    return err(
      "ERR_INVALID_STATE",
      `Cannot renew task "${taskId}" from lease "${priorLease.attemptId}" in status "${priorLease.status}" (expected stalled, revoked, or interrupted)`,
      {
        taskId,
        attemptId: priorLease.attemptId,
        leaseStatus: priorLease.status,
      },
    );
  }

  const member = state.members[priorLease.role];
  if (!member) {
    return err(
      "ERR_INVALID_STATE",
      `Cannot renew task "${taskId}" because member role "${priorLease.role}" is not registered`,
      { taskId, role: priorLease.role },
    );
  }
  if (member.state === "retired" || member.state === "offline") {
    return err(
      "ERR_INVALID_STATE",
      `Cannot renew task "${taskId}" because member role "${priorLease.role}" is ${member.state}`,
      { taskId, role: priorLease.role, memberState: member.state },
    );
  }
  const otherActiveLease = Object.values(state.leases).find(
    (lease) =>
      lease.role === priorLease.role &&
      lease.taskId !== taskId &&
      lease.status === "active",
  );
  if (
    (member.activeTaskId !== null && member.activeTaskId !== taskId) ||
    otherActiveLease !== undefined
  ) {
    return err(
      "ERR_INVALID_STATE",
      `Cannot renew task "${taskId}" because member role "${priorLease.role}" is busy on task "${member.activeTaskId ?? otherActiveLease?.taskId ?? "unknown"}"`,
      {
        taskId,
        role: priorLease.role,
        memberActiveTaskId: member.activeTaskId,
        busyTaskId: member.activeTaskId ?? otherActiveLease?.taskId ?? null,
        busyAttemptId: otherActiveLease?.attemptId ?? null,
      },
    );
  }

  const nextEpoch = Math.max(task.leaseEpoch, priorLease.leaseEpoch) + 1;
  let suffix = 1;
  let attemptId = `att-${taskId}-e${nextEpoch}-${now}-r${suffix}`;
  while (Object.prototype.hasOwnProperty.call(state.leases, attemptId)) {
    suffix += 1;
    attemptId = `att-${taskId}-e${nextEpoch}-${now}-r${suffix}`;
  }

  const renewedLease: AttemptLease = {
    attemptId,
    taskId,
    role: priorLease.role,
    agentRef: priorLease.agentRef,
    leaseEpoch: nextEpoch,
    contractRevision: task.contractRevision,
    baseCommit: priorLease.baseCommit,
    worktreePath: priorLease.worktreePath,
    branchName: priorLease.branchName,
    status: "active",
    startedAt: now,
    lastActivityAt: now,
    remindersSent: 0,
    stallGraceCount: 0,
    stallGraceUntil: null,
    degradedCapabilities: [...(priorLease.degradedCapabilities ?? [])],
  };

  // Prior lease is already non-active (stalled/revoked/interrupted) — keep it
  // untouched so the renewal record retains its original terminal reason.
  const priorLeaseNext: AttemptLease = priorLease;

  const renewedTask: TaskContract = {
    ...task,
    status: "doing",
    activeAttemptId: attemptId,
    leaseEpoch: nextEpoch,
    updatedAt: now,
  };

  const trimmedReason = reason?.trim();
  const nextSeq = state.eventSeq + 1;
  const events: OrchEvent[] = [
    {
      seq: nextSeq,
      runId: state.runId,
      at: now,
      type: "lease.resumed",
      taskId,
      attemptId,
      leaseEpoch: nextEpoch,
      role: priorLease.role,
      reason: trimmedReason
        ? `lease_renewed: ${trimmedReason}`
        : "lease_renewed",
    },
  ];

  const nextState: RunState = {
    ...state,
    tasks: { ...state.tasks, [taskId]: renewedTask },
    leases: {
      ...state.leases,
      [priorLease.attemptId]: priorLeaseNext,
      [attemptId]: renewedLease,
    },
    members: {
      ...state.members,
      [priorLease.role]: {
        ...member,
        state: "working",
        activeTaskId: taskId,
        activeAttemptId: attemptId,
        lastSeenAt: now,
      },
    },
    eventSeq: nextSeq,
    updatedAt: now,
  };

  return ok({
    state: nextState,
    lease: renewedLease,
    task: renewedTask,
    priorLease,
    events,
  });
}

export function assertActiveLease(
  state: RunState,
  taskId: string,
  attemptId: string,
): KernelResult<AttemptLease> {
  const task = state.tasks[taskId];
  if (!task) {
    return err("ERR_NOT_FOUND", `Task "${taskId}" not found`, { taskId });
  }

  if (task.activeAttemptId !== attemptId) {
    return err(
      "ERR_LEASE_REVOKED",
      `Attempt "${attemptId}" is not the active lease for task "${taskId}"`,
      {
        taskId,
        attemptId,
        activeAttemptId: task.activeAttemptId,
        leaseEpoch: task.leaseEpoch,
      },
    );
  }

  const lease = state.leases[attemptId];
  if (!lease) {
    return err(
      "ERR_LEASE_REVOKED",
      `Lease record "${attemptId}" for task "${taskId}" not found`,
      { taskId, attemptId },
    );
  }

  if (
    lease.status !== "active" ||
    lease.taskId !== taskId ||
    lease.leaseEpoch !== task.leaseEpoch
  ) {
    return err(
      "ERR_LEASE_REVOKED",
      lease.status === "waiting_dependency"
        ? `Lease "${attemptId}" for task "${taskId}" is parked in waiting_dependency and must be unparked before proceeding`
        : `Lease "${attemptId}" for task "${taskId}" is not active (status: ${lease.status})`,
      {
        taskId,
        attemptId,
        leaseStatus: lease.status,
        leaseEpoch: lease.leaseEpoch,
        taskEpoch: task.leaseEpoch,
      },
    );
  }

  return ok(lease);
}

/**
 * Like assertActiveLease, but also accepts a stalled lease so a stalled
 * member can release its lease gracefully instead of deadlocking the task.
 */
export function assertReleasableLease(
  state: RunState,
  taskId: string,
  attemptId: string,
): KernelResult<AttemptLease> {
  const task = state.tasks[taskId];
  if (!task) {
    return err("ERR_NOT_FOUND", `Task "${taskId}" not found`, { taskId });
  }
  if (task.activeAttemptId !== attemptId) {
    return err(
      "ERR_LEASE_REVOKED",
      `Attempt "${attemptId}" is not the current lease for task "${taskId}"`,
      {
        taskId,
        attemptId,
        activeAttemptId: task.activeAttemptId,
        leaseEpoch: task.leaseEpoch,
      },
    );
  }
  const lease = state.leases[attemptId];
  if (
    !lease ||
    lease.taskId !== taskId ||
    lease.leaseEpoch !== task.leaseEpoch ||
    (lease.status !== "active" && lease.status !== "stalled")
  ) {
    return err(
      "ERR_LEASE_REVOKED",
      `Lease "${attemptId}" for task "${taskId}" cannot be released (status: ${
        lease?.status ?? "missing"
      })`,
      {
        taskId,
        attemptId,
        leaseStatus: lease?.status ?? null,
        leaseEpoch: lease?.leaseEpoch ?? null,
        taskEpoch: task.leaseEpoch,
      },
    );
  }
  return ok(lease);
}

/**
 * Graceful release for active or stalled leases. Releases a stalled task back
 * to the dispatchable pool (doing/escalated -> todo) and revokes the lease.
 */
export function releaseLease(
  state: RunState,
  taskId: string,
  attemptId: string,
  reason: string,
  now: number,
): KernelResult<{
  state: RunState;
  revoked: AttemptLease | null;
  events: OrchEvent[];
}> {
  const check = assertReleasableLease(state, taskId, attemptId);
  if (!check.ok) {
    return check;
  }
  return revokeActiveLease(state, taskId, reason, now);
}

export interface CompleteLeaseOptions {
  viaVerdict?: boolean;
  allowReviewCompletion?: boolean;
}

export function completeLease(
  state: RunState,
  taskId: string,
  attemptId: string,
  evidence: VerificationEvidence | null,
  summary: string,
  now: number,
  options: CompleteLeaseOptions | boolean = {},
): KernelResult<{ state: RunState; events: OrchEvent[] }> {
  if (state.status !== "active") {
    return err(
      "ERR_INVALID_STATE",
      `Cannot complete task "${taskId}" while run "${state.runId}" is in status "${state.status}"`,
      { runId: state.runId, taskId, status: state.status },
    );
  }

  const check = assertActiveLease(state, taskId, attemptId);
  if (!check.ok) {
    return check;
  }
  const lease = check.value;
  const task = state.tasks[taskId]!;
  const viaVerdict =
    typeof options === "boolean"
      ? options
      : options.viaVerdict === true || options.allowReviewCompletion === true;
  if (task.kind === "review" && !viaVerdict) {
    return err(
      "ERR_INVALID_STATE",
      `Task "${taskId}" is a review task; submit its verdict via member_verdict instead of completing it with member_task(done)`,
      {
        taskId,
        attemptId,
        kind: task.kind,
        nextHint:
          "Review tasks must be closed with member_verdict (pass | needs_revision | reject)",
      },
    );
  }

  if (evidence !== null) {
    if (evidence.attemptId !== attemptId) {
      return err(
        "ERR_LEASE_REVOKED",
        `Evidence attemptId "${evidence.attemptId}" does not match active lease "${attemptId}"`,
        { taskId, attemptId, evidenceAttemptId: evidence.attemptId },
      );
    }
    if (!evidence.allPassed) {
      return err(
        "ERR_VERIFY_FAILED",
        `Cannot complete task "${taskId}" with failing verification evidence`,
        { taskId, attemptId, evidenceKind: evidence.kind },
      );
    }
  }

  const completedLease: AttemptLease = {
    ...lease,
    status: "completed",
    lastActivityAt: now,
  };

  const completedTask: TaskContract = {
    ...task,
    status: "done",
    activeAttemptId: null,
    authorAgentRef:
      task.kind === "review" ? task.authorAgentRef : lease.agentRef,
    authorRole: task.kind === "review" ? task.authorRole : lease.role,
    evidence,
    summary,
    failureStreak: 0,
    updatedAt: now,
  };

  const nextTasks = unlockPendingDependents(
    { ...state.tasks, [taskId]: completedTask },
    now,
  );

  let nextMembers = state.members;
  const member = state.members[lease.role];
  if (member && member.activeAttemptId === attemptId) {
    nextMembers = {
      ...state.members,
      [lease.role]: {
        ...member,
        state: member.state === "retired" ? "retired" : "idle",
        activeTaskId: null,
        activeAttemptId: null,
        lastSeenAt: now,
      },
    };
  }

  const nextSeq = state.eventSeq + 1;
  const events: OrchEvent[] = [
    {
      seq: nextSeq,
      runId: state.runId,
      at: now,
      type: "task.completed",
      taskId,
      attemptId,
      evidenceKind: evidence ? evidence.kind : null,
    },
  ];

  let nextState: RunState = {
    ...state,
    tasks: nextTasks,
    leases: { ...state.leases, [attemptId]: completedLease },
    members: nextMembers,
    eventSeq: nextSeq,
    updatedAt: now,
  };

  nextState = pruneStaleMemberDeliveries(
    nextState,
    lease.role,
    attemptId,
    now,
  ).state;

  return ok({ state: nextState, events });
}

export function markLeaseHostOffline(
  state: RunState,
  hostId: string,
  now: number,
): {
  state: RunState;
  affectedTaskIds: string[];
  affectedAttemptIds: string[];
  events: OrchEvent[];
} {
  const affectedTaskIds: string[] = [];
  const affectedAttemptIds: string[] = [];
  const events: OrchEvent[] = [];
  let nextLeases: Record<string, AttemptLease> | null = null;
  let nextMembers: Record<string, RunState["members"][string]> | null = null;
  let nextTasks: Record<string, TaskContract> | null = null;
  let eventSeq = state.eventSeq;

  const leaseIds = Object.keys(state.leases).sort();
  for (const attemptId of leaseIds) {
    const lease = state.leases[attemptId]!;
    if (lease.status !== "active" || lease.agentRef.hostId !== hostId) {
      continue;
    }
    if (!nextLeases) nextLeases = { ...state.leases };
    nextLeases[attemptId] = {
      ...lease,
      status: "host_offline",
      lastActivityAt: now,
    };
    affectedTaskIds.push(lease.taskId);
    affectedAttemptIds.push(attemptId);

    const task = state.tasks[lease.taskId];
    if (task && task.activeAttemptId === attemptId) {
      if (!nextTasks) nextTasks = { ...state.tasks };
      nextTasks[lease.taskId] = {
        ...task,
        status: task.status === "doing" ? "todo" : task.status,
        activeAttemptId: null,
        updatedAt: now,
      };
    }

    const member = state.members[lease.role];
    if (member && member.activeAttemptId === attemptId) {
      if (!nextMembers) nextMembers = { ...state.members };
      nextMembers[lease.role] = {
        ...member,
        state: "offline",
        activeTaskId: null,
        activeAttemptId: null,
        lastSeenAt: now,
      };
    }

    eventSeq += 1;
    events.push({
      seq: eventSeq,
      runId: state.runId,
      at: now,
      type: "lease.host_offline",
      taskId: lease.taskId,
      attemptId,
      hostId,
    });
  }

  if (affectedTaskIds.length === 0) {
    return { state, affectedTaskIds, affectedAttemptIds, events };
  }

  return {
    state: {
      ...state,
      leases: nextLeases ?? state.leases,
      tasks: nextTasks ?? state.tasks,
      members: nextMembers ?? state.members,
      eventSeq,
      updatedAt: now,
    },
    affectedTaskIds,
    affectedAttemptIds,
    events,
  };
}

/**
 * Restores a host after it comes back online: offline members become idle so
 * advanceRun can re-dispatch their tasks, and the suspended host_offline leases
 * are settled as revoked (tasks were already returned to todo on offline).
 */
export function restoreHostOnline(
  state: RunState,
  hostId: string,
  now: number,
): {
  state: RunState;
  restoredLeaseIds: string[];
  restoredTaskIds: string[];
  restoredMemberRoles: string[];
  events: OrchEvent[];
} {
  const restoredLeaseIds: string[] = [];
  const restoredTaskIds: string[] = [];
  const restoredMemberRoles: string[] = [];
  const events: OrchEvent[] = [];
  let nextLeases: Record<string, AttemptLease> | null = null;
  let nextTasks: Record<string, TaskContract> | null = null;
  let nextMembers: Record<string, RunState["members"][string]> | null = null;
  let eventSeq = state.eventSeq;

  for (const attemptId of Object.keys(state.leases).sort()) {
    const lease = state.leases[attemptId];
    if (
      !lease ||
      lease.status !== "host_offline" ||
      lease.agentRef.hostId !== hostId
    ) {
      continue;
    }
    if (!nextLeases) nextLeases = { ...state.leases };
    nextLeases[attemptId] = {
      ...lease,
      status: "revoked",
      lastActivityAt: now,
    };
    restoredLeaseIds.push(attemptId);

    const task = state.tasks[lease.taskId];
    if (task) {
      const needsReset =
        task.activeAttemptId === attemptId || task.status === "doing";
      if (needsReset) {
        if (!nextTasks) nextTasks = { ...state.tasks };
        nextTasks[lease.taskId] = {
          ...task,
          status: task.status === "doing" ? "todo" : task.status,
          activeAttemptId:
            task.activeAttemptId === attemptId ? null : task.activeAttemptId,
          updatedAt: now,
        };
      }
      restoredTaskIds.push(lease.taskId);
    }

    eventSeq += 1;
    events.push({
      seq: eventSeq,
      runId: state.runId,
      at: now,
      type: "lease.revoked",
      taskId: lease.taskId,
      attemptId,
      leaseEpoch: lease.leaseEpoch,
      reason: `host_online_restore:${hostId}`,
    });
  }

  for (const role of Object.keys(state.members).sort()) {
    const member = state.members[role];
    if (
      !member ||
      member.state !== "offline" ||
      member.agentRef.hostId !== hostId
    ) {
      continue;
    }
    const effectiveLeases = nextLeases ?? state.leases;
    const memberLease = member.activeAttemptId
      ? effectiveLeases[member.activeAttemptId]
      : undefined;
    if (!nextMembers) nextMembers = { ...state.members };
    if (
      memberLease &&
      memberLease.role === role &&
      (memberLease.status === "waiting_dependency" ||
        memberLease.status === "active" ||
        memberLease.status === "stalled")
    ) {
      nextMembers[role] = {
        ...member,
        state:
          memberLease.status === "waiting_dependency" ? "attention" : "working",
        lastSeenAt: now,
      };
    } else {
      nextMembers[role] = {
        ...member,
        state: "idle",
        activeTaskId: null,
        activeAttemptId: null,
        lastSeenAt: now,
      };
    }
    restoredMemberRoles.push(role);
  }

  if (restoredLeaseIds.length === 0 && restoredMemberRoles.length === 0) {
    return {
      state,
      restoredLeaseIds,
      restoredTaskIds,
      restoredMemberRoles,
      events,
    };
  }

  return {
    state: {
      ...state,
      leases: nextLeases ?? state.leases,
      tasks: nextTasks ?? state.tasks,
      members: nextMembers ?? state.members,
      eventSeq,
      updatedAt: now,
    },
    restoredLeaseIds,
    restoredTaskIds,
    restoredMemberRoles,
    events,
  };
}

export interface FinalizeLeasesOptions {
  reason: string;
  target: "revoked" | "interrupted";
  /** Close marks every member retired; pause only frees members holding leases. */
  retireMembers?: boolean;
}

/**
 * Unified cleanup for pause/close: settles every non-terminal lease
 * (active, waiting_dependency, stalled, interrupted, host_offline) to the
 * requested target status, clears task.activeAttemptId and returns doing or
 * waiting_dependency tasks to todo.
 */
export function finalizeNonTerminalLeases(
  state: RunState,
  options: FinalizeLeasesOptions,
  now: number,
): {
  state: RunState;
  leaseIds: string[];
  taskIds: string[];
  events: OrchEvent[];
} {
  const leaseIds: string[] = [];
  const taskIds: string[] = [];
  const events: OrchEvent[] = [];
  let nextLeases: Record<string, AttemptLease> | null = null;
  let nextTasks: Record<string, TaskContract> | null = null;
  let nextMembers: Record<string, RunState["members"][string]> | null = null;
  let eventSeq = state.eventSeq;

  for (const attemptId of Object.keys(state.leases).sort()) {
    const lease = state.leases[attemptId];
    if (!lease || !isNonTerminalLeaseStatus(lease.status)) continue;
    leaseIds.push(attemptId);
    const nextEpoch =
      options.target === "revoked" ? lease.leaseEpoch + 1 : lease.leaseEpoch;
    if (!nextLeases) nextLeases = { ...state.leases };
    nextLeases[attemptId] = {
      ...lease,
      leaseEpoch: nextEpoch,
      status: options.target,
      lastActivityAt: now,
    };

    const task = state.tasks[lease.taskId];
    if (task && task.activeAttemptId === attemptId) {
      if (!nextTasks) nextTasks = { ...state.tasks };
      nextTasks[lease.taskId] = {
        ...task,
        status:
          task.status === "doing" || task.status === "waiting_dependency"
            ? "todo"
            : task.status,
        activeAttemptId: null,
        updatedAt: now,
      };
      taskIds.push(lease.taskId);
    }

    if (options.target === "revoked") {
      eventSeq += 1;
      events.push({
        seq: eventSeq,
        runId: state.runId,
        at: now,
        type: "lease.revoked",
        taskId: lease.taskId,
        attemptId,
        leaseEpoch: nextEpoch,
        reason: options.reason,
      });
    }
  }

  const affected = new Set(leaseIds);
  for (const role of Object.keys(state.members).sort()) {
    const member = state.members[role];
    if (!member) continue;
    if (options.retireMembers === true) {
      if (
        member.state === "retired" &&
        member.activeTaskId === null &&
        member.activeAttemptId === null
      ) {
        continue;
      }
      if (!nextMembers) nextMembers = { ...state.members };
      nextMembers[role] = {
        ...member,
        state: "retired",
        activeTaskId: null,
        activeAttemptId: null,
        lastSeenAt: now,
      };
      continue;
    }
    if (
      member.state !== "retired" &&
      member.activeAttemptId !== null &&
      affected.has(member.activeAttemptId)
    ) {
      if (!nextMembers) nextMembers = { ...state.members };
      nextMembers[role] = {
        ...member,
        state: "idle",
        activeTaskId: null,
        activeAttemptId: null,
        lastSeenAt: now,
      };
    }
  }

  const leasesChanged = leaseIds.length > 0;
  const membersChanged = nextMembers !== null;
  if (!leasesChanged && !membersChanged) {
    return { state, leaseIds, taskIds, events };
  }

  let nextState: RunState = {
    ...state,
    leases: nextLeases ?? state.leases,
    tasks: nextTasks ?? state.tasks,
    members: nextMembers ?? state.members,
    eventSeq,
    updatedAt: now,
  };

  for (const attemptId of leaseIds) {
    const lease = state.leases[attemptId];
    if (!lease) continue;
    nextState = pruneStaleMemberDeliveries(
      nextState,
      lease.role,
      attemptId,
      now,
    ).state;
  }

  return {
    state: nextState,
    leaseIds,
    taskIds,
    events,
  };
}

/**
 * Returns `true` when an event for `(taskId, attemptId)` is stale (its lease
 * is revoked, completed, superseded, offline, or missing) and should be dropped.
 */
export function filterStaleEvent(
  state: RunState,
  taskId: string,
  attemptId: string,
): boolean {
  return !assertActiveLease(state, taskId, attemptId).ok;
}
