import {
  err,
  ok,
  type AttemptLease,
  type KernelResult,
  type OrchEvent,
  type RunState,
  type TaskContract,
} from "@baton/protocol";
import { isNonTerminalLeaseStatus } from "./lease.js";

export interface LivenessPolicy {
  maxL1Reminders: number;
  zeroByteStallMs: number;
  idleGraceMs: number;
}

export interface LivenessDecision {
  action: "none" | "send_l1_reminder" | "escalate_l2_stalled";
  taskId: string;
  attemptId: string;
  role: string;
  message?: string;
  suggestions?: string[];
}

// Structural actions offered to the captain on an L2 stall escalation.
export const L2_STALL_SUGGESTIONS: readonly string[] = [
  "amend/split",
  "upgrade",
  "reassign",
];

const WRITE_TASK_KINDS: ReadonlySet<TaskContract["kind"]> = new Set([
  "implementation",
  "repair",
  "integration",
  "skeleton",
  "custom",
]);

const READ_ONLY_TASK_KINDS: ReadonlySet<TaskContract["kind"]> = new Set([
  "review",
  "research",
  "architecture",
  "verification",
]);

const CODING_ROLE_HINTS = [
  "engineer",
  "coder",
  "debugger",
  "builder",
  "implement",
  "integrator",
];

function isCodingRole(role: string): boolean {
  const normalized = role.toLowerCase();
  return CODING_ROLE_HINTS.some((hint) => normalized.includes(hint));
}

function buildL1Message(
  role: string,
  taskId: string,
  attemptId: string,
  reminderNo: number,
  maxReminders: number,
  silentMs: number | null,
  taskKind: TaskContract["kind"],
): string {
  const header = `[L1 活性提醒 ${reminderNo}/${maxReminders}] 任务 ${taskId}（attempt ${attemptId}，角色 ${role}）`;
  const writeReminder =
    "请停止脑推，立即分段增量写盘（incremental write-to-disk）：先落盘可编译骨架/前 200 行并跑编译或类型检查验证，然后回报剩余范围与阻塞点；完成后调用 member_task(done)。";
  const releaseHint = "无法继续则调用 member_task(release)。";
  if (taskKind === "review") {
    if (silentMs === null) {
      return `${header} 回合已结束但仍持有 active 租约，且尚未提交审查结论。审查任务为只读：【必须调用 member_verdict 提交 verdict，严禁调用 member_task(done)】；请继续核查并在完成后调用 member_verdict，${releaseHint}`;
    }
    return `${header} 的 worktree 已静默 ${silentMs} ms 且 0 字节改动（0 bytes changed）。审查任务为只读：【必须调用 member_verdict 提交 verdict，严禁调用 member_task(done)】；请继续核查并在完成后调用 member_verdict，${releaseHint}`;
  }
  if (taskKind === "architecture" || taskKind === "research") {
    if (silentMs === null) {
      return `${header} 回合已结束但仍持有 active 租约，且尚未调用 done/release。只读任务无需增量写盘：请通过 member_plan 提交或更新计划并回报进展，完成后调用 member_task(done)，${releaseHint}`;
    }
    return `${header} 的 worktree 已静默 ${silentMs} ms 且 0 字节改动（0 bytes changed）。只读任务无需增量写盘：请通过 member_plan 提交或更新计划并回报进展，完成后调用 member_task(done)，${releaseHint}`;
  }
  if (silentMs === null) {
    if (isCodingRole(role)) {
      return `${header} 回合已结束但仍持有 active 租约，且尚未调用 done/release。${writeReminder}`;
    }
    return `${header} 回合已结束但仍持有 active 租约，且尚未调用 done/release。请立即推进当前任务并回报最新进展或阻塞点；完成后调用 member_task(done)，无法继续则调用 member_task(release)。`;
  }
  if (isCodingRole(role)) {
    return `${header} 的 worktree 已静默 ${silentMs} ms 且 0 字节改动（0 bytes changed）。${writeReminder}`;
  }
  return `${header} 的 worktree 已静默 ${silentMs} ms 且 0 字节改动（0 bytes changed）。请立即落盘当前进展或回报阻塞点；完成后调用 member_task(done)。`;
}

function buildL2Message(
  role: string,
  taskId: string,
  attemptId: string,
  remindersSent: number,
  maxReminders: number,
): string {
  return `[L2 停滞升级] 任务 ${taskId}（attempt ${attemptId}，角色 ${role}）在 ${remindersSent}/${maxReminders} 次 L1 提醒后仍无进展，租约已标记为 stalled。请队长立即从建议动作中选择：amend/split、upgrade 或 reassign。`;
}

interface PressureOutcome { state: RunState; decision: LivenessDecision; event: OrchEvent | null }

function applyPressure(
  state: RunState,
  lease: AttemptLease,
  policy: LivenessPolicy,
  now: number,
  dirtyBytes: number,
  silentMs: number | null,
): PressureOutcome {
  const maxReminders = Math.max(0, policy.maxL1Reminders);
  const taskKind = state.tasks[lease.taskId]?.kind ?? "custom";
  if (lease.remindersSent < maxReminders) {
    const reminderNo = lease.remindersSent + 1;
    return {
      state: {
        ...state,
        leases: {
          ...state.leases,
          [lease.attemptId]: { ...lease, remindersSent: reminderNo },
        },
        updatedAt: now,
      },
      decision: {
        action: "send_l1_reminder",
        taskId: lease.taskId,
        attemptId: lease.attemptId,
        role: lease.role,
        message: buildL1Message(
          lease.role,
          lease.taskId,
          lease.attemptId,
          reminderNo,
          maxReminders,
          silentMs,
          taskKind,
        ),
      },
      event: null,
    };
  }

  let nextMembers = state.members;
  const member = state.members[lease.role];
  if (member && member.activeAttemptId === lease.attemptId) {
    nextMembers = {
      ...state.members,
      [lease.role]: {
        ...member,
        state: member.state === "retired" ? "retired" : "stalled",
        lastSeenAt: now,
      },
    };
  }

  const suggestions = [...L2_STALL_SUGGESTIONS];
  const nextSeq = state.eventSeq + 1;
  const existingTask = state.tasks[lease.taskId];
  const nextTasks =
    existingTask &&
    existingTask.status !== "done" &&
    existingTask.status !== "cancelled" &&
    existingTask.status !== "failed"
      ? {
          ...state.tasks,
          [lease.taskId]: {
            ...existingTask,
            status: "escalated" as const,
            updatedAt: now,
          },
        }
      : state.tasks;
  return {
    state: {
      ...state,
      leases: {
        ...state.leases,
        [lease.attemptId]: { ...lease, status: "stalled" },
      },
      tasks: nextTasks,
      members: nextMembers,
      eventSeq: nextSeq,
      updatedAt: now,
    },
    decision: {
      action: "escalate_l2_stalled",
      taskId: lease.taskId,
      attemptId: lease.attemptId,
      role: lease.role,
      message: buildL2Message(
        lease.role,
        lease.taskId,
        lease.attemptId,
        lease.remindersSent,
        maxReminders,
      ),
      suggestions,
    },
    event: {
      seq: nextSeq,
      runId: state.runId,
      at: now,
      type: "lease.stalled",
      taskId: lease.taskId,
      attemptId: lease.attemptId,
      role: lease.role,
      dirtyBytes,
      suggestions: [...suggestions],
    },
  };
}

// L1/L2 ladder for agent.turn.after: turn finished while still holding an active lease.
export function evaluateTurnFinished(
  state: RunState,
  role: string,
  policy: LivenessPolicy,
  now: number,
): { state: RunState; decisions: LivenessDecision[]; events: OrchEvent[] } {
  const decisions: LivenessDecision[] = [];
  const events: OrchEvent[] = [];
  let nextState = state;

  for (const attemptId of Object.keys(state.leases).sort()) {
    const lease = state.leases[attemptId];
    if (!lease || lease.status !== "active" || lease.role !== role) continue;
    const task = state.tasks[lease.taskId];
    if (!task || task.status === "waiting_dependency") continue;
    if (task.isolation === "read-only" || READ_ONLY_TASK_KINDS.has(task.kind)) {
      continue;
    }
    const outcome = applyPressure(nextState, lease, policy, now, 0, null);
    nextState = outcome.state;
    decisions.push(outcome.decision);
    if (outcome.event) events.push(outcome.event);
  }

  return { state: nextState, decisions, events };
}

// Sweep: zero-byte worktree write tasks past zeroByteStallMs take the L1 -> L2 ladder;
// non-active leases (including waiting_dependency and host_offline) are never misjudged as stalled.
export function evaluateSweepTick(
  state: RunState,
  dirtyBytesByTask: Record<string, number>,
  policy: LivenessPolicy,
  now: number,
): { state: RunState; decisions: LivenessDecision[]; events: OrchEvent[] } {
  const decisions: LivenessDecision[] = [];
  const events: OrchEvent[] = [];
  let nextState = state;

  for (const attemptId of Object.keys(state.leases).sort()) {
    const lease = state.leases[attemptId];
    if (!lease || lease.status !== "active") continue;
    const task = state.tasks[lease.taskId];
    if (!task || task.status === "waiting_dependency" || task.isolation !== "worktree") continue;
    if (!WRITE_TASK_KINDS.has(task.kind)) continue;
    const dirtyBytes = dirtyBytesByTask[lease.taskId];
    if (dirtyBytes !== 0) continue;
    const silentMs = now - lease.lastActivityAt;
    if (silentMs <= policy.zeroByteStallMs) continue;

    const outcome = applyPressure(nextState, lease, policy, now, dirtyBytes, silentMs);
    nextState = outcome.state;
    decisions.push(outcome.decision);
    if (outcome.event) events.push(outcome.event);
  }

  return { state: nextState, decisions, events };
}

// L3 cold boot: an active run owned by a previous boot becomes paused and its
// active leases become interrupted, while waiting_dependency leases and worktree
// drafts remain untouched.
export function reconcileColdBoot(
  state: RunState,
  currentBootId: string,
  now: number,
): { state: RunState; paused: boolean; interruptedLeaseIds: string[]; events: OrchEvent[] } {
  if (state.status !== "active" || state.bootId === currentBootId) {
    return { state, paused: false, interruptedLeaseIds: [], events: [] };
  }

  const interruptedLeaseIds: string[] = [];
  const nextLeases: Record<string, AttemptLease> = { ...state.leases };
  for (const attemptId of Object.keys(state.leases).sort()) {
    const lease = state.leases[attemptId];
    if (!lease || lease.status !== "active") continue;
    nextLeases[attemptId] = { ...lease, status: "interrupted" };
    interruptedLeaseIds.push(attemptId);
  }

  const nextSeq = state.eventSeq + 1;
  const events: OrchEvent[] = [
    {
      seq: nextSeq,
      runId: state.runId,
      at: now,
      type: "run.state_changed",
      from: "active",
      to: "paused",
      reason: `cold_boot_reconcile: bootId "${state.bootId}" != current "${currentBootId}"; interrupted active lease(s): ${
        interruptedLeaseIds.length === 0 ? "none" : interruptedLeaseIds.join(", ")
      }`,
    },
  ];

  return {
    state: {
      ...state,
      status: "paused",
      leases: nextLeases,
      eventSeq: nextSeq,
      updatedAt: now,
    },
    paused: true,
    interruptedLeaseIds,
    events,
  };
}

// Explicit resume: validate paused, adopt currentBootId, re-activate, and return
// interrupted tasks to a dispatchable state.
export function resumePausedRun(
  state: RunState,
  currentBootId: string,
  now: number,
): KernelResult<{ state: RunState; events: OrchEvent[] }> {
  if (state.status !== "paused") {
    return err(
      "ERR_INVALID_STATE",
      `Cannot resume run "${state.runId}" in status "${state.status}"`,
      { runId: state.runId, status: state.status },
    );
  }

  // Keep intentionally parked waiting_dependency leases intact across cold boot + resume.
  const interruptedLeaseIds = Object.keys(state.leases)
    .sort()
    .filter((attemptId) => {
      const lease = state.leases[attemptId];
      return (
        lease !== undefined &&
        lease.status !== "waiting_dependency" &&
        isNonTerminalLeaseStatus(lease.status)
      );
    });
  const interruptedAttempts = new Set(interruptedLeaseIds);
  const interruptedTasks = new Set<string>();
  let nextTasks = state.tasks;

  for (const attemptId of interruptedLeaseIds) {
    const lease = state.leases[attemptId];
    if (!lease) continue;
    const task = state.tasks[lease.taskId];
    if (!task) continue;
    if (task.activeAttemptId !== null && task.activeAttemptId !== attemptId) continue;
    interruptedTasks.add(lease.taskId);
    if (
      task.status === "done" ||
      task.status === "cancelled" ||
      task.status === "failed"
    ) {
      continue;
    }
    let nextStatus = task.status;
    if (
      task.status === "doing" ||
      task.status === "todo" ||
      task.status === "pending"
    ) {
      const depsDone = task.after.every(
        (depId) => state.tasks[depId]?.status === "done",
      );
      nextStatus = depsDone ? "todo" : "pending";
    }
    nextTasks = {
      ...nextTasks,
      [lease.taskId]: {
        ...task,
        status: nextStatus,
        activeAttemptId:
          task.activeAttemptId === attemptId ? null : task.activeAttemptId,
        updatedAt: now,
      },
    };
  }

  let nextMembers = state.members;
  for (const role of Object.keys(state.members).sort()) {
    const member = state.members[role];
    if (!member) continue;
    const attemptMatch =
      member.activeAttemptId !== null &&
      interruptedAttempts.has(member.activeAttemptId);
    const taskMatch =
      member.activeTaskId !== null && interruptedTasks.has(member.activeTaskId);
    if (!attemptMatch && !taskMatch) continue;
    nextMembers = {
      ...nextMembers,
      [role]: {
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
      type: "run.state_changed",
      from: "paused",
      to: "active",
      reason: `resume: bootId "${state.bootId}" -> "${currentBootId}"; reset ${interruptedTasks.size} interrupted task(s) for redispatch`,
    },
  ];

  return ok({
    state: {
      ...state,
      bootId: currentBootId,
      status: "active",
      tasks: nextTasks,
      members: nextMembers,
      eventSeq: nextSeq,
      updatedAt: now,
    },
    events,
  });
}
