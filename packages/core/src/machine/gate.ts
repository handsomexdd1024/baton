import {
  err,
  isTerminalRunStatus,
  ok,
  type ApprovalKind,
  type ApprovalRequest,
  type HumanGate,
  type KernelResult,
  type OrchEvent,
  type RunBrief,
  type RunState,
  type TaskContract,
} from "@baton/protocol";
import { MODE_POLICY_TABLE } from "./mode.js";
import { deriveRunDisplayName, normalizeCustomDisplayName } from "./naming.js";

const QUOTE_LINE = /^\s*>/;
const MATCH_STRIP = /[\s\u3000，。！？、；：,.!?;:—–\-_"'“”‘’`*()（）\[\]【】<>《》]/g;

function normalizeForMatch(text: string): string {
  return text
    .split(/\r?\n/)
    .filter((line) => !QUOTE_LINE.test(line))
    .join("\n")
    .toLowerCase()
    .replace(MATCH_STRIP, "");
}

function hasSubstantiveContent(text: string): boolean {
  return /[\p{L}\p{N}]/u.test(normalizeForMatch(text));
}

function confirmationMatchesMessage(confirmation: string, message: string): boolean {
  const c = normalizeForMatch(confirmation);
  return c.length > 0 && normalizeForMatch(message).includes(c);
}

export function submitRunBrief(
  state: RunState,
  brief: Omit<RunBrief, "submittedAt" | "confirmedAt" | "userConfirmation">,
  now: number,
  options?: { displayName?: string },
): KernelResult<{ state: RunState; events: OrchEvent[] }> {
  if (isTerminalRunStatus(state.status)) {
    return err("ERR_INVALID_STATE", `Cannot submit a brief for closed run "${state.runId}"`, { runId: state.runId });
  }
  if (state.status === "paused") {
    return err("ERR_INVALID_STATE", `Cannot submit a brief for paused run "${state.runId}"`, { runId: state.runId, status: state.status });
  }
  if (!brief.title.trim() || !brief.goal.trim()) {
    return err("ERR_CONTRACT_VIOLATION", "Run brief requires a non-empty title and goal", { runId: state.runId });
  }
  if (!brief.acceptance.some((item) => item.trim().length > 0)) {
    return err("ERR_CONTRACT_VIOLATION", "Run brief requires at least one non-empty acceptance criterion", { runId: state.runId });
  }
  const nextBrief: RunBrief = { ...brief, submittedAt: now };
  const explicitDisplayName = normalizeCustomDisplayName(options?.displayName);
  const existingCustomDisplayName = state.customDisplayName
    ? normalizeCustomDisplayName(state.displayName)
    : null;
  const preserveExistingCustom = existingCustomDisplayName !== null;
  const nextDisplayName =
    explicitDisplayName !== null
      ? explicitDisplayName
      : existingCustomDisplayName !== null
        ? existingCustomDisplayName
        : deriveRunDisplayName({
            title: nextBrief.title,
            goal: nextBrief.goal,
            teamName: state.teamName,
            mode: state.mode,
            language: state.language,
          });
  const nextCustomDisplayName = explicitDisplayName !== null || preserveExistingCustom;
  const policy = MODE_POLICY_TABLE[state.mode];
  if (policy.skipBriefAndKickoff || state.gate === "auto") {
    // L0/L1 and gate="auto" skip RunBrief confirmation gates; keep/activate run without pausing at awaiting_brief.
    let seq = state.eventSeq;
    const userConfirmation = policy.skipBriefAndKickoff
      ? "auto-skip-tier"
      : "auto-kickoff";
    const confirmedBrief: RunBrief = {
      ...nextBrief,
      confirmedAt: now,
      userConfirmation,
    };
    const events: OrchEvent[] = [
      { seq: ++seq, runId: state.runId, at: now, type: "brief.submitted", title: confirmedBrief.title },
    ];
    if (!policy.skipBriefAndKickoff) {
      events.push({
        seq: ++seq,
        runId: state.runId,
        at: now,
        type: "brief.confirmed",
        userConfirmation,
      });
    }
    if (state.status !== "active") {
      events.push({
        seq: ++seq,
        runId: state.runId,
        at: now,
        type: "run.state_changed",
        from: state.status,
        to: "active",
        reason: policy.skipBriefAndKickoff ? "tier-auto-active" : "auto-gate-kickoff",
      });
    }
    const nextState: RunState = {
      ...state,
      brief: confirmedBrief,
      displayName: nextDisplayName,
      customDisplayName: nextCustomDisplayName,
      status: "active",
      eventSeq: seq,
      updatedAt: now,
    };
    return ok({ state: nextState, events });
  }
  const from = state.status;
  const to = "awaiting_brief" as const;
  let seq = state.eventSeq;
  const events: OrchEvent[] = [{ seq: ++seq, runId: state.runId, at: now, type: "brief.submitted", title: nextBrief.title }];
  if (from !== to) {
    events.push({ seq: ++seq, runId: state.runId, at: now, type: "run.state_changed", from, to, reason: "brief-submitted" });
  }
  const nextState: RunState = {
    ...state,
    brief: nextBrief,
    displayName: nextDisplayName,
    customDisplayName: nextCustomDisplayName,
    status: to,
    eventSeq: seq,
    updatedAt: now,
  };
  return ok({ state: nextState, events });
}

export function confirmBriefAndKickoff(
  state: RunState,
  params: {
    userConfirmation?: string;
    recentUserMessages: { text: string; at: number }[];
    confirmedByUi?: boolean;
  },
  now: number,
): KernelResult<{ state: RunState; events: OrchEvent[] }> {
  if (isTerminalRunStatus(state.status)) {
    return err("ERR_INVALID_STATE", `Cannot kick off closed run "${state.runId}"`, { runId: state.runId });
  }
  const policy = MODE_POLICY_TABLE[state.mode];
  if (policy.skipBriefAndKickoff || state.gate === "auto") {
    // L0/L1 and gate="auto" skip RunBrief & kickoff confirmation gates.
    if (state.status === "active") {
      return ok({ state, events: [] });
    }
    if (state.status !== "draft" && state.status !== "awaiting_brief") {
      return err("ERR_INVALID_STATE", `Cannot kick off run "${state.runId}" in status "${state.status}"`, { runId: state.runId, status: state.status });
    }
    let seq = state.eventSeq;
    const confirmation =
      params.userConfirmation?.trim() ||
      state.brief?.userConfirmation ||
      "auto-kickoff";
    const events: OrchEvent[] = [];
    const nextBrief: RunBrief | null = state.brief
      ? {
          ...state.brief,
          confirmedAt: state.brief.confirmedAt ?? now,
          userConfirmation: state.brief.userConfirmation ?? confirmation,
        }
      : null;
    if (state.brief && state.brief.confirmedAt === undefined) {
      events.push({
        seq: ++seq,
        runId: state.runId,
        at: now,
        type: "brief.confirmed",
        userConfirmation: nextBrief!.userConfirmation!,
      });
    }
    events.push({
      seq: ++seq,
      runId: state.runId,
      at: now,
      type: "run.state_changed",
      from: state.status,
      to: "active",
      reason: policy.skipBriefAndKickoff ? "tier-auto-kickoff" : "auto-gate-kickoff",
    });
    const nextState: RunState = { ...state, brief: nextBrief, status: "active", eventSeq: seq, updatedAt: now };
    return ok({ state: nextState, events });
  }
  if (state.status !== "draft" && state.status !== "awaiting_brief") {
    return err("ERR_INVALID_STATE", `Cannot kick off run "${state.runId}" in status "${state.status}"`, { runId: state.runId, status: state.status });
  }
  const brief = state.brief;
  if (brief === null) {
    return err("ERR_BRIEF_UNCONFIRMED", "Run brief must be submitted before kickoff", { runId: state.runId });
  }
  const afterBrief = params.recentUserMessages
    .filter((m) => m.at >= brief.submittedAt)
    .sort((a, b) => a.at - b.at);
  let confirmation: string;
  if (state.gate === "brief-confirm") {
    if (params.confirmedByUi === true) {
      const explicit = params.userConfirmation?.trim();
      confirmation = explicit && explicit.length > 0 ? explicit : "confirmed-via-ui";
    } else {
      // Anti self-talk guard: require a real user reply after the brief was pinned.
      if (afterBrief.length === 0) {
        return err("ERR_BRIEF_UNCONFIRMED", "No user message found in the timeline after brief submission", { runId: state.runId, briefSubmittedAt: brief.submittedAt });
      }
      const explicit = params.userConfirmation;
      if (explicit !== undefined) {
        if (!hasSubstantiveContent(explicit)) {
          return err("ERR_BRIEF_UNCONFIRMED", "userConfirmation is empty or only repeats quoted lines from the brief", { runId: state.runId });
        }
        if (!afterBrief.some((m) => confirmationMatchesMessage(explicit, m.text))) {
          return err("ERR_BRIEF_UNCONFIRMED", "userConfirmation does not match any user message after brief submission", { runId: state.runId });
        }
        confirmation = explicit.trim();
      } else {
        const latest = afterBrief[afterBrief.length - 1]!;
        if (!hasSubstantiveContent(latest.text)) {
          return err("ERR_BRIEF_UNCONFIRMED", "Latest user message after brief submission is empty or only quoted lines", { runId: state.runId });
        }
        confirmation = latest.text.trim();
      }
    }
  } else {
    // risk-gate: routine kickoff proceeds without user confirmation.
    const explicit = params.userConfirmation?.trim();
    const latest = afterBrief[afterBrief.length - 1];
    confirmation = explicit && explicit.length > 0 ? explicit : latest ? latest.text.trim() : "auto-kickoff";
  }
  const nextBrief: RunBrief = { ...brief, confirmedAt: now, userConfirmation: confirmation };
  let seq = state.eventSeq;
  const events: OrchEvent[] = [
    { seq: ++seq, runId: state.runId, at: now, type: "brief.confirmed", userConfirmation: confirmation },
    {
      seq: ++seq,
      runId: state.runId,
      at: now,
      type: "run.state_changed",
      from: state.status,
      to: "active",
      reason: params.confirmedByUi === true ? "brief-confirmed-ui" : "brief-confirmed",
    },
  ];
  const nextState: RunState = { ...state, brief: nextBrief, status: "active", eventSeq: seq, updatedAt: now };
  return ok({ state: nextState, events });
}

export function setRunGate(
  state: RunState,
  nextGate: HumanGate,
  now: number,
  options?: { reason?: string },
): KernelResult<{ state: RunState; events: OrchEvent[]; releasedGate: boolean }> {
  if (isTerminalRunStatus(state.status)) {
    return err("ERR_INVALID_STATE", `Cannot change gate for closed run "${state.runId}"`, {
      runId: state.runId,
      status: state.status,
    });
  }
  const policy = MODE_POLICY_TABLE[state.mode];
  if (policy.lockedGate !== null && nextGate !== policy.lockedGate) {
    return err(
      "ERR_CONTRACT_VIOLATION",
      `Mode "${state.mode}" locks gate to "${policy.lockedGate}" and cannot switch to "${nextGate}"`,
      {
        runId: state.runId,
        mode: state.mode,
        lockedGate: policy.lockedGate,
        requestedGate: nextGate,
      },
    );
  }
  let seq = state.eventSeq;
  const events: OrchEvent[] = [];
  let nextStatus = state.status;
  let nextBrief = state.brief;
  let nextApprovals = state.approvals;
  let nextTasks = state.tasks;
  let releasedGate = false;

  if (state.gate !== nextGate) {
    events.push({
      seq: ++seq,
      runId: state.runId,
      at: now,
      type: "run.gate_changed",
      from: state.gate,
      to: nextGate,
      ...(options?.reason ? { reason: options.reason } : {}),
    });
  }

  if (nextGate === "auto") {
    if (nextStatus === "awaiting_brief" || nextStatus === "draft") {
      if (nextBrief && nextBrief.confirmedAt === undefined) {
        nextBrief = {
          ...nextBrief,
          confirmedAt: now,
          userConfirmation: "auto-gate-switch",
        };
        events.push({
          seq: ++seq,
          runId: state.runId,
          at: now,
          type: "brief.confirmed",
          userConfirmation: "auto-gate-switch",
        });
      }
      events.push({
        seq: ++seq,
        runId: state.runId,
        at: now,
        type: "run.state_changed",
        from: nextStatus,
        to: "active",
        reason: options?.reason ?? "gate-switched-to-auto",
      });
      nextStatus = "active";
      releasedGate = true;
    }

    const pendingApprovals = Object.values(nextApprovals).filter(
      (approval) => approval.status === "pending",
    );
    if (pendingApprovals.length > 0) {
      const updatedApprovals: Record<string, ApprovalRequest> = { ...nextApprovals };
      let updatedTasks: Record<string, TaskContract> | null = null;
      for (const approval of pendingApprovals) {
        updatedApprovals[approval.id] = {
          ...approval,
          status: "approved",
          feedback: "auto-gate-switch",
          resolvedAt: now,
        };
        events.push({
          seq: ++seq,
          runId: state.runId,
          at: now,
          type: "approval.resolved",
          approvalId: approval.id,
          status: "approved",
        });
        if (approval.kind === "plan" && approval.taskId) {
          const task = (updatedTasks ?? nextTasks)[approval.taskId];
          if (task?.plan && task.plan.status === "pending") {
            if (!updatedTasks) updatedTasks = { ...nextTasks };
            updatedTasks[approval.taskId] = {
              ...task,
              plan: {
                ...task.plan,
                status: "approved",
                feedback: "auto-gate-switch",
                decidedAt: now,
              },
              updatedAt: now,
            };
          }
        }
      }
      nextApprovals = updatedApprovals;
      if (updatedTasks) nextTasks = updatedTasks;
      releasedGate = true;
    }
  }

  if (events.length === 0) {
    return ok({ state, events: [], releasedGate: false });
  }

  const nextState: RunState = {
    ...state,
    gate: nextGate,
    status: nextStatus,
    brief: nextBrief,
    approvals: nextApprovals,
    tasks: nextTasks,
    eventSeq: seq,
    updatedAt: now,
  };
  return ok({ state: nextState, events, releasedGate });
}

function nextApprovalId(approvals: Record<string, ApprovalRequest>): string {
  let max = 0;
  for (const id of Object.keys(approvals)) {
    const m = /^apr-(\d+)$/.exec(id);
    if (m && m[1]) max = Math.max(max, Number.parseInt(m[1], 10));
  }
  let n = max + 1;
  while (Object.prototype.hasOwnProperty.call(approvals, `apr-${n}`)) n += 1;
  return `apr-${n}`;
}

export function requestApproval(
  state: RunState,
  req: { kind: ApprovalKind; taskId?: string; role?: string; summary: string },
  now: number,
): { state: RunState; approval: ApprovalRequest; events: OrchEvent[] } {
  const approvalId = nextApprovalId(state.approvals);
  const approval: ApprovalRequest = {
    id: approvalId,
    kind: req.kind,
    ...(req.taskId !== undefined ? { taskId: req.taskId } : {}),
    ...(req.role !== undefined ? { role: req.role } : {}),
    summary: req.summary,
    status: "pending",
    feedback: "",
    createdAt: now,
  };
  const seq = state.eventSeq + 1;
  const events: OrchEvent[] = [{ seq, runId: state.runId, at: now, type: "approval.requested", approvalId, kind: req.kind, summary: req.summary }];
  const nextState: RunState = {
    ...state,
    approvals: { ...state.approvals, [approvalId]: approval },
    eventSeq: seq,
    updatedAt: now,
  };
  return { state: nextState, approval, events };
}

export function resolveApproval(
  state: RunState,
  approvalId: string,
  decision: "approved" | "rejected",
  feedback: string,
  now: number,
): KernelResult<{ state: RunState; events: OrchEvent[] }> {
  const approval = state.approvals[approvalId];
  if (!approval) {
    return err("ERR_NOT_FOUND", `Approval "${approvalId}" not found`, { runId: state.runId, approvalId });
  }
  if (approval.status !== "pending") {
    return err("ERR_INVALID_STATE", `Approval "${approvalId}" is already ${approval.status}`, { runId: state.runId, approvalId, status: approval.status });
  }
  const resolved: ApprovalRequest = { ...approval, status: decision, feedback, resolvedAt: now };
  const seq = state.eventSeq + 1;
  const events: OrchEvent[] = [{ seq, runId: state.runId, at: now, type: "approval.resolved", approvalId, status: decision }];
  const nextState: RunState = {
    ...state,
    approvals: { ...state.approvals, [approvalId]: resolved },
    eventSeq: seq,
    updatedAt: now,
  };
  return ok({ state: nextState, events });
}

export function checkBudgetGuard(state: RunState, now: number): KernelResult<void> {
  const raw = state.budget as unknown as Record<string, unknown>;
  const limit = (key: string): number | undefined => {
    const value = raw[key];
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
  };
  const exceeded = (metric: string, actual: number, cap: number): KernelResult<void> =>
    err("ERR_BUDGET_EXCEEDED", `Budget exceeded: ${metric} ${actual} > ${cap}`, { runId: state.runId, metric, actual, limit: cap });

  const wall = limit("maxWallTimeMs") ?? limit("maxWallClockMs");
  if (wall !== undefined) {
    const elapsed = Math.max(0, now - state.createdAt);
    if (elapsed > wall) return exceeded("wallClockMs", elapsed, wall);
  }
  const dispatches = limit("maxTotalAttempts") ?? limit("maxDispatches");
  if (dispatches !== undefined) {
    const leaseCount = Object.keys(state.leases).length;
    const epochSum = Object.values(state.tasks).reduce((sum, t) => sum + t.leaseEpoch, 0);
    const used = Math.max(leaseCount, epochSum);
    if (used > dispatches) return exceeded("dispatches", used, dispatches);
  }
  const repairs = limit("maxRepairRoundsGlobal");
  if (repairs !== undefined) {
    const used = Object.values(state.tasks).reduce((sum, t) => sum + t.repairRound, 0);
    if (used > repairs) return exceeded("repairRoundsGlobal", used, repairs);
  }
  return ok(undefined);
}
