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
  return `[L2 停滞升级] 任务 ${taskId}（attempt ${attemptId}，角色 ${role}）在 ${remindersSent}/${maxReminders} 次 L1 提醒后仍无进展，租约已标记为 stalled。请队长立即从建议动作中选择：amend/split 或 reassign（通过扁平角色执行目标 reassign，保留原任务 worktree，不做原位模型升级）。`;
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

export const MAX_STALL_AUTO_GRACE_PER_ATTEMPT = 1;
export const DEFAULT_EXPLORATION_BASELINE_MS = 360_000;
export const MAX_EXPLORATION_BASELINE_MS = 480_000;
export const DEFAULT_HEALTHY_READ_WINDOW_MS = 120_000;
export const DEFAULT_HEALTHY_READ_MIN_CALLS = 2;
export const DEFAULT_SILENT_DEAD_MS = 120_000;
export const DEFAULT_MONOLOGUE_TRIAGE_MS = 180_000;
export const DEFAULT_LOOP_WINDOW_CALLS = 8;
export const DEFAULT_LOOP_MAX_UNIQUE_ARG_HASHES = 2;
export const DEFAULT_LOOP_MIN_CONSECUTIVE_ERRORS = 3;
export const DEFAULT_HARD_ZERO_OUTPUT_WALL_MS_SM = 480_000;
export const DEFAULT_HARD_ZERO_OUTPUT_WALL_MS_LX_EXPLORE = 780_000;

const READ_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set([
  "read_file",
  "view_file",
  "read",
  "grep",
  "grep_search",
  "search",
  "find",
  "find_by_name",
  "glob",
  "list_dir",
  "ls",
  "codebase_search",
  "web_search",
  "search_web",
  "read_resource",
  "list_resources",
]);

export interface HardZeroOutputWallConfig {
  hardZeroOutputWallMsSM?: number;
  hardZeroOutputWallMsLXExplore?: number;
}

/**
 * Exploration/synthesis tasks (architecture, research, review, or tasks still
 * awaiting a required `member_plan`) receive a 6-8 minute grace window before
 * `dirtyBytes > 0` is enforced.
 */
export function isExplorationPhaseTask(
  task: Pick<TaskContract, "kind"> & {
    plan?: TaskContract["plan"];
    planApprovalRequired?: boolean;
  },
): boolean {
  if (
    task.kind === "architecture" ||
    task.kind === "research" ||
    task.kind === "review" ||
    task.kind === "verification"
  ) {
    return true;
  }
  return task.planApprovalRequired === true && (task.plan ?? null) === null;
}

/**
 * Absolute zero-output wall-clock ceiling:
 * - S / M coding tasks: 8 min (480_000 ms) by default;
 * - L / X coding, architecture, research, review tasks: 13 min (780_000 ms, within 12-15m window).
 */
export function resolveHardZeroOutputWallMs(
  task: Pick<TaskContract, "kind" | "difficulty">,
  config?: HardZeroOutputWallConfig,
): number {
  const smMs = config?.hardZeroOutputWallMsSM ?? DEFAULT_HARD_ZERO_OUTPUT_WALL_MS_SM;
  const lxExploreMs =
    config?.hardZeroOutputWallMsLXExplore ??
    DEFAULT_HARD_ZERO_OUTPUT_WALL_MS_LX_EXPLORE;
  if (
    task.kind === "architecture" ||
    task.kind === "research" ||
    task.kind === "review" ||
    task.kind === "verification" ||
    task.difficulty === "L" ||
    task.difficulty === "X"
  ) {
    return lxExploreMs;
  }
  return smMs;
}

export interface FunnelToolCallSample {
  at: number;
  toolName: string;
  argHash: string;
  isError: boolean;
  isReadOnly?: boolean;
}

export interface Layer1TelemetryInput extends HardZeroOutputWallConfig {
  now: number;
  task: Pick<TaskContract, "kind" | "difficulty"> & {
    plan?: TaskContract["plan"];
    planApprovalRequired?: boolean;
  };
  leaseStartedAt: number;
  dirtyBytes: number;
  activeTurn: boolean;
  idleDurationMs?: number;
  idleGraceMs?: number;
  noStreamOrUsageDeltaMs?: number;
  monologueDurationMs?: number;
  recentToolCalls: readonly FunnelToolCallSample[];
  priorToolTargetKeys?: readonly string[];
  explorationBaselineMs?: number;
  healthyReadWindowMs?: number;
  healthyReadMinCalls?: number;
  silentDeadMs?: number;
  monologueTriageMs?: number;
  loopWindowCalls?: number;
  loopMaxUniqueArgHashes?: number;
  loopMinConsecutiveErrors?: number;
  isPermissionWaiting?: boolean;
}

export type Layer1TelemetryVerdict =
  | "hard_ceiling_l2"
  | "healthy_fast_pass"
  | "exploration_baseline_skip"
  | "idle_l1_reminder"
  | "silent_dead"
  | "trigger_sidecar_monologue"
  | "trigger_sidecar_loop"
  | "none";

export interface Layer1TelemetryDecision {
  verdict: Layer1TelemetryVerdict;
  reason: string;
  resetStallCounters: boolean;
  skipSidecar: boolean;
  hardCeilingMs: number;
  elapsedZeroOutputMs: number;
  recentNewReadTargets: number;
  tailUniqueArgHashes: number;
  consecutiveErrors: number;
  explorationPhase: boolean;
}

function isReadOnlySample(sample: FunnelToolCallSample): boolean {
  if (sample.isReadOnly !== undefined) return sample.isReadOnly;
  return READ_ONLY_TOOL_NAMES.has(sample.toolName.toLowerCase());
}

/**
 * Layer 1 deterministic telemetry funnel (zero LLM cost):
 * 1. If `dirtyBytes > 0`, no stall action.
 * 2. Hard zero-output wall ceiling unconditionally forces L2 escalation.
 * 3. `activeTurn === false` past `idleGraceMs` (default 15s) routes straight to L1.
 * 4. `activeTurn === true` with no stream/usage delta > 120s deterministically fails as `silent_dead`.
 * 5. Grey-zone loop check: >= 3 consecutive errors or last 8 calls have <= 2 unique argHashes.
 * 6. Healthy fast-pass: >= 2 successful read/search calls to new targets in the last 120s resets counters.
 * 7. Exploration phase tasks skip zero-byte stall during their first 6-8 min baseline.
 * 8. Grey-zone monologue check: active turn monologue > 180s triggers sidecar.
 */
export function evaluateLayer1TelemetryFunnel(
  input: Layer1TelemetryInput,
): Layer1TelemetryDecision {
  const healthyReadWindowMs =
    input.healthyReadWindowMs ?? DEFAULT_HEALTHY_READ_WINDOW_MS;
  const healthyReadMinCalls =
    input.healthyReadMinCalls ?? DEFAULT_HEALTHY_READ_MIN_CALLS;
  const idleGraceMs = input.idleGraceMs ?? 15_000;
  const silentDeadMs = input.silentDeadMs ?? DEFAULT_SILENT_DEAD_MS;
  const monologueTriageMs =
    input.monologueTriageMs ?? DEFAULT_MONOLOGUE_TRIAGE_MS;
  const loopWindowCalls = input.loopWindowCalls ?? DEFAULT_LOOP_WINDOW_CALLS;
  const loopMaxUniqueArgHashes =
    input.loopMaxUniqueArgHashes ?? DEFAULT_LOOP_MAX_UNIQUE_ARG_HASHES;
  const loopMinConsecutiveErrors =
    input.loopMinConsecutiveErrors ?? DEFAULT_LOOP_MIN_CONSECUTIVE_ERRORS;
  const explorationBaselineMs =
    input.explorationBaselineMs ?? DEFAULT_EXPLORATION_BASELINE_MS;

  const elapsedZeroOutputMs = Math.max(0, input.now - input.leaseStartedAt);
  const hardCeilingMs = resolveHardZeroOutputWallMs(input.task, input);
  const explorationPhase = isExplorationPhaseTask(input.task);

  const priorTargets = new Set(input.priorToolTargetKeys ?? []);
  const windowStart = input.now - healthyReadWindowMs;
  const newReadTargets = new Set<string>();
  for (const call of input.recentToolCalls) {
    if (call.at < windowStart || call.at > input.now) continue;
    if (call.isError || !isReadOnlySample(call)) continue;
    const key = `${call.toolName}\u0000${call.argHash}`;
    if (!priorTargets.has(key)) {
      newReadTargets.add(key);
    }
  }
  const recentNewReadTargets = newReadTargets.size;

  const tailCalls =
    loopWindowCalls > 0 ? input.recentToolCalls.slice(-loopWindowCalls) : [];
  const tailUniqueArgHashes = new Set(tailCalls.map((c) => c.argHash)).size;

  let consecutiveErrors = 0;
  for (let i = input.recentToolCalls.length - 1; i >= 0; i -= 1) {
    if (input.recentToolCalls[i]?.isError) {
      consecutiveErrors += 1;
    } else {
      break;
    }
  }

  const base = {
    hardCeilingMs,
    elapsedZeroOutputMs,
    recentNewReadTargets,
    tailUniqueArgHashes,
    consecutiveErrors,
    explorationPhase,
  };

  if (input.dirtyBytes > 0) {
    return {
      ...base,
      verdict: "none",
      reason: "dirty_bytes_nonzero",
      resetStallCounters: false,
      skipSidecar: true,
    };
  }

  if (input.isPermissionWaiting === true) {
    return {
      ...base,
      verdict: "none",
      reason: "permission_waiting",
      resetStallCounters: false,
      skipSidecar: true,
    };
  }

  if (elapsedZeroOutputMs >= hardCeilingMs) {
    return {
      ...base,
      verdict: "hard_ceiling_l2",
      reason: `zero_output_wall_ceiling_exceeded:${elapsedZeroOutputMs}>=${hardCeilingMs}`,
      resetStallCounters: false,
      skipSidecar: true,
    };
  }

  if (!input.activeTurn) {
    if ((input.idleDurationMs ?? 0) > idleGraceMs) {
      return {
        ...base,
        verdict: "idle_l1_reminder",
        reason: `idle_past_grace:${input.idleDurationMs ?? 0}>${idleGraceMs}`,
        resetStallCounters: false,
        skipSidecar: true,
      };
    }
    return {
      ...base,
      verdict: "none",
      reason: "idle_within_grace",
      resetStallCounters: false,
      skipSidecar: true,
    };
  }

  if ((input.noStreamOrUsageDeltaMs ?? 0) > silentDeadMs) {
    return {
      ...base,
      verdict: "silent_dead",
      reason: `no_stream_or_usage_delta:${input.noStreamOrUsageDeltaMs ?? 0}>${silentDeadMs}`,
      resetStallCounters: false,
      skipSidecar: true,
    };
  }

  if (consecutiveErrors >= loopMinConsecutiveErrors) {
    return {
      ...base,
      verdict: "trigger_sidecar_loop",
      reason: `consecutive_errors:${consecutiveErrors}>=${loopMinConsecutiveErrors}`,
      resetStallCounters: false,
      skipSidecar: false,
    };
  }

  if (
    tailCalls.length >= loopWindowCalls &&
    tailUniqueArgHashes <= loopMaxUniqueArgHashes
  ) {
    return {
      ...base,
      verdict: "trigger_sidecar_loop",
      reason: `low_unique_arg_hashes:${tailUniqueArgHashes}<=${loopMaxUniqueArgHashes}`,
      resetStallCounters: false,
      skipSidecar: false,
    };
  }

  if (recentNewReadTargets >= healthyReadMinCalls) {
    return {
      ...base,
      verdict: "healthy_fast_pass",
      reason: `new_read_targets:${recentNewReadTargets}>=${healthyReadMinCalls}`,
      resetStallCounters: true,
      skipSidecar: true,
    };
  }

  if (explorationPhase && elapsedZeroOutputMs < explorationBaselineMs) {
    return {
      ...base,
      verdict: "exploration_baseline_skip",
      reason: `exploration_phase_within_baseline:${elapsedZeroOutputMs}<${explorationBaselineMs}`,
      resetStallCounters: false,
      skipSidecar: true,
    };
  }

  if ((input.monologueDurationMs ?? 0) > monologueTriageMs) {
    return {
      ...base,
      verdict: "trigger_sidecar_monologue",
      reason: `monologue_over_threshold:${input.monologueDurationMs ?? 0}>${monologueTriageMs}`,
      resetStallCounters: false,
      skipSidecar: false,
    };
  }

  return {
    ...base,
    verdict: "none",
    reason: "within_limits",
    resetStallCounters: false,
    skipSidecar: true,
  };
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
    // Members blocked on a permission approval (attention) are not silent stalls:
    // pause zero-output stall detection and L1/L2 escalation while attention holds.
    if (state.members[lease.role]?.state === "attention") continue;
    if (
      lease.stallGraceUntil !== null &&
      lease.stallGraceUntil !== undefined &&
      now < lease.stallGraceUntil
    ) {
      continue;
    }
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
