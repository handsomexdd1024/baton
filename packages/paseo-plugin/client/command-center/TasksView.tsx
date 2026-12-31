import { useRef, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { useTranslation } from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import type {
  ClosedRunDigest,
  OrchestratorActionError,
  PendingApprovalSummary,
  TaskCardItem,
  TasksViewProps,
} from "../../shared/ui-contracts.js";

type ReviewVerdict = NonNullable<TaskCardItem["reviewVerdict"]>;
import { ConfirmModal } from "../components/ConfirmModal.js";
import { messages, tKey } from "../i18n.js";
import { resolveReadableTextOnSurface } from "../ui-kit.js";

export interface TaskRoleOption {
  readonly id: string;
}

export interface TasksViewExtendedProps extends TasksViewProps {
  readonly onReassignTask?: (taskId: string, targetRole: string) => Promise<void>;
  readonly roleOptions?: ReadonlyArray<TaskRoleOption>;
}

function taskShortTitle(task: TaskCardItem): string {
  const title = task.title;
  if (typeof title === "string" && title.trim().length > 0) {
    return title.trim();
  }
  return typeof task.objective === "string" ? task.objective.trim() : "";
}

function taskFullDescription(task: TaskCardItem, shortTitle: string): string | null {
  const objective = typeof task.objective === "string" ? task.objective.trim() : "";
  if (objective.length === 0 || objective === shortTitle) {
    return null;
  }
  return objective;
}

function isolationLabel(
  isolation: TaskCardItem["isolation"],
  locale: TasksViewProps["locale"],
): string {
  if (isolation === "worktree") {
    return tKey(locale, "taskView.isolationWorktree");
  }
  if (isolation === "shared-soft") {
    return tKey(locale, "taskView.isolationShared");
  }
  if (isolation === "read-only") {
    return tKey(locale, "taskView.isolationReadOnly");
  }
  if (isolation === "remote-env") {
    return tKey(locale, "taskView.isolationRemoteEnv");
  }
  if (isolation === "remote-git") {
    return tKey(locale, "taskView.isolationRemoteGit");
  }
  return isolation;
}

function taskModelLabel(
  task: TaskCardItem,
  locale: TasksViewProps["locale"],
): string {
  const meta = task;
  const model = typeof meta.model === "string" && meta.model.length > 0 ? meta.model : null;
  if (!model) return tKey(locale, "taskView.emptyValue");
  const thinking =
    typeof meta.thinking === "string" && meta.thinking.length > 0
      ? meta.thinking
      : null;
  return thinking
    ? tKey(locale, "taskView.metaModelThinking", { model, thinking })
    : model;
}

function canReassignTask(task: TaskCardItem): boolean {
  if (task.status === "done" || task.status === "cancelled") return false;
  const meta = task;
  const isWriteTask =
    task.isolation !== "read-only" &&
    task.kind !== "research" &&
    task.kind !== "review" &&
    task.kind !== "verification";
  const escalatedWrite = task.status === "escalated" && isWriteTask;
  const highRiskOrFinalReview =
    task.kind === "review" &&
    (meta.riskGate === true ||
      meta.reviewScope === "run" ||
      meta.reviewScope === "delivery");
  return escalatedWrite || highRiskOrFinalReview;
}

function taskStatusColor(
  theme: TasksViewProps["theme"],
  task: TaskCardItem,
): string {
  if (
    task.status === "failed" ||
    task.status === "escalated" ||
    task.verificationPassed === false
  ) {
    return theme.colors.statusDanger;
  }
  if (
    task.stalled ||
    task.planStatus === "pending" ||
    task.verdict === "needs_revision"
  ) {
    return theme.colors.statusWarning;
  }
  if (task.status === "done") {
    return theme.colors.statusSuccess;
  }
  if (task.status === "waiting_dependency") {
    return theme.colors.foregroundMuted;
  }
  if (task.status === "doing") {
    return theme.colors.accent;
  }
  return theme.colors.foregroundMuted;
}

function localizedTaskStatus(
  status: TaskCardItem["status"],
  locale: TasksViewProps["locale"],
): string {
  if (status === "waiting_dependency") {
    return tKey(locale, "taskStatus.waitingDependency");
  }
  return tKey(locale, `taskStatus.${status}`);
}

interface TaskSubStatusBadge {
  readonly label: string;
  readonly tone: "danger" | "warning" | "muted";
}

function taskSubStatusBadge(
  task: TaskCardItem,
  locale: TasksViewProps["locale"],
): TaskSubStatusBadge | null {
  if (task.group === "active") {
    if (task.planStatus === "pending") {
      return { label: tKey(locale, "taskStatus.awaitingApproval"), tone: "warning" };
    }
    if (task.stalled) {
      return { label: tKey(locale, "taskStatus.stalled"), tone: "warning" };
    }
    if (task.repairRound > 0) {
      return { label: tKey(locale, "taskStatus.retrying"), tone: "warning" };
    }
    return null;
  }
  if (task.group === "queued") {
    if (task.planStatus === "pending") {
      return { label: tKey(locale, "taskStatus.awaitingApproval"), tone: "warning" };
    }
    return null;
  }
  if (task.group === "waiting") {
    if (task.stalled) {
      return { label: tKey(locale, "taskStatus.stalled"), tone: "warning" };
    }
    return null;
  }
  if (task.group === "completed") {
    if (task.status === "cancelled") {
      return { label: tKey(locale, "taskStatus.cancelled"), tone: "muted" };
    }
    return null;
  }
  // Attention group holds mixed states: surface the specific sub-state concisely.
  if (task.planStatus === "pending") {
    return { label: tKey(locale, "taskStatus.awaitingApproval"), tone: "warning" };
  }
  if (task.status === "failed") {
    return { label: tKey(locale, "taskStatus.failed"), tone: "danger" };
  }
  if (task.status === "escalated") {
    return { label: tKey(locale, "taskStatus.escalated"), tone: "danger" };
  }
  if (task.verdict === "needs_revision" || task.reviewVerdict?.verdict === "needs_revision") {
    return { label: tKey(locale, "tasks.verifyNeedsRevisionBadge"), tone: "warning" };
  }
  if (task.verificationPassed === false) {
    return { label: tKey(locale, "tasks.verifyFailedBadge"), tone: "danger" };
  }
  if (task.stalled) {
    return { label: tKey(locale, "taskStatus.stalled"), tone: "warning" };
  }
  if (task.repairRound > 0) {
    return { label: tKey(locale, "taskStatus.retrying"), tone: "warning" };
  }
  return null;
}

function needsRecoveryActions(task: TaskCardItem): boolean {
  if (task.status === "done" || task.status === "cancelled") return false;
  return (
    task.stalled ||
    task.status === "failed" ||
    task.status === "escalated" ||
    task.verificationPassed === false ||
    task.verdict === "needs_revision"
  );
}

function toInlineError(error: unknown): OrchestratorActionError {
  if (error && typeof error === "object") {
    const rec = error as {
      code?: unknown;
      message?: unknown;
      hint?: unknown;
      nextSteps?: unknown;
    };
    const nextSteps = Array.isArray(rec.nextSteps)
      ? rec.nextSteps.filter((step): step is string => typeof step === "string")
      : undefined;
    return {
      scope: "tasks",
      code:
        typeof rec.code === "string" && rec.code.length > 0
          ? rec.code
          : "ERR_TASK_ACTION",
      message:
        typeof rec.message === "string" && rec.message.length > 0
          ? rec.message
          : String(error),
      ...(typeof rec.hint === "string" && rec.hint.length > 0
        ? { hint: rec.hint }
        : {}),
      ...(nextSteps && nextSteps.length > 0 ? { nextSteps } : {}),
    };
  }
  return {
    scope: "tasks",
    code: "ERR_TASK_ACTION",
    message: String(error),
  };
}

function findingSeverityLabel(
  severity: ReviewVerdict["findings"][number]["severity"],
  locale: TasksViewProps["locale"],
): string {
  if (severity === "blocker") return tKey(locale, "tasks.severityBlocker");
  if (severity === "high") return tKey(locale, "tasks.severityHigh");
  if (severity === "medium") return tKey(locale, "tasks.severityMedium");
  return tKey(locale, "tasks.severityLow");
}

function findingSeverityColor(
  theme: TasksViewProps["theme"],
  severity: ReviewVerdict["findings"][number]["severity"],
): string {
  if (severity === "blocker" || severity === "high") return theme.colors.statusDanger;
  if (severity === "medium") return theme.colors.statusWarning;
  return theme.colors.foregroundMuted;
}

function verdictLabel(
  verdict: ReviewVerdict["verdict"],
  locale: TasksViewProps["locale"],
): string {
  if (verdict === "pass") return tKey(locale, "tasks.verifyVerdictPass");
  if (verdict === "reject") return tKey(locale, "tasks.verifyVerdictReject");
  return tKey(locale, "tasks.verifyNeedsRevisionBadge");
}

function verdictColor(
  theme: TasksViewProps["theme"],
  verdict: ReviewVerdict["verdict"],
): string {
  if (verdict === "pass") return theme.colors.statusSuccess;
  if (verdict === "reject") return theme.colors.statusDanger;
  return theme.colors.statusWarning;
}

function verifySummaryInfo(
  task: TaskCardItem,
  locale: TasksViewProps["locale"],
): { readonly label: string; readonly count: number; readonly hasFailure: boolean } {
  const evidence = task.verificationEvidence ?? null;
  const verdict = task.reviewVerdict ?? null;

  if (evidence?.kind === "git-diff" && evidence.commandsRun.length > 0) {
    const total = evidence.commandsRun.length;
    const passed = evidence.commandsRun.filter((cmd) => cmd.passed).length;
    const failed = total - passed;
    const hasOos = evidence.outOfScopeViolations.length > 0;
    return {
      label:
        failed > 0
          ? tKey(locale, "tasks.verifySummaryFailed", { passed, total, failed })
          : tKey(locale, "tasks.verifySummaryCounts", { passed, total }),
      count: total,
      hasFailure: failed > 0 || hasOos,
    };
  }

  if (evidence?.kind === "artifact-bundle" && evidence.assertions.length > 0) {
    const total = evidence.assertions.length;
    const passed = evidence.assertions.filter((a) => a.passed).length;
    const failed = total - passed;
    return {
      label:
        failed > 0
          ? tKey(locale, "tasks.verifySummaryFailed", { passed, total, failed })
          : tKey(locale, "tasks.verifySummaryCounts", { passed, total }),
      count: total,
      hasFailure: failed > 0,
    };
  }

  if (verdict && task.verifyCommands.length === 0) {
    const count = verdict.findings.length;
    return {
      label: tKey(locale, "tasks.verifyFindingsTitle", { count }),
      count,
      hasFailure: verdict.verdict !== "pass",
    };
  }

  const count = task.verifyCommands.length;
  return {
    label: tKey(locale, "tasks.verifySummary", { count }),
    count,
    hasFailure:
      evidence?.allPassed === false ||
      (verdict !== null && verdict.verdict !== "pass"),
  };
}

/**
 * Unified Command Center Tasks tab (`TasksView`).
 */
export function TasksView({
  theme,
  compact,
  locale,
  groups,
  recentClosedRuns,
  pendingApprovals = [],
  pendingTaskId = null,
  focusedRole = null,
  focusedTaskId = null,
  actionError = null,
  onDismissActionError,
  onOpenClosedRun,
  onFocusMember,
  onClearFocusedRole,
  onClearFocusedTask,
  onApproveTaskPlan,
  onResolveApproval,
  onRetryTask,
  onReassignTask,
  roleOptions = [],
  onCancelTask,
  onInspectActivityForTask,
}: TasksViewExtendedProps) {
  useTranslation(messages);
  const [completedOpen, setCompletedOpen] = useState(false);
  const [recentRunsOpen, setRecentRunsOpen] = useState(false);
  const [expandedCardIds, setExpandedCardIds] = useState<
    Readonly<Record<string, boolean>>
  >({});
  const [reassignMenuTaskId, setReassignMenuTaskId] = useState<string | null>(null);
  const [expandedVerifyIds, setExpandedVerifyIds] = useState<
    Readonly<Record<string, boolean>>
  >({});
  const [expandedCommandOutputKeys, setExpandedCommandOutputKeys] = useState<
    Readonly<Record<string, boolean>>
  >({});
  const [expandedPathsIds, setExpandedPathsIds] = useState<
    Readonly<Record<string, boolean>>
  >({});
  const [cancelTargetTask, setCancelTargetTask] = useState<TaskCardItem | null>(null);
  const [localPendingTaskIds, setLocalPendingTaskIds] = useState<
    Readonly<Record<string, true>>
  >({});
  const [localPendingApprovalIds, setLocalPendingApprovalIds] = useState<
    Readonly<Record<string, true>>
  >({});
  const [localError, setLocalError] = useState<OrchestratorActionError | null>(null);

  const pendingTaskIdsRef = useRef<Set<string>>(new Set());
  const pendingApprovalIdsRef = useRef<Set<string>>(new Set());

  const layout = { compact, platform: "web" as const };
  const fontSm = theme.fontSize?.sm ?? 12;
  const fontBase = theme.fontSize?.base ?? 14;
  const fontCode = theme.fontSize?.code ?? fontSm;
  const accentOnSurface1 = resolveReadableTextOnSurface(theme.colors.accent, theme.colors.surface1);
  const accentOnSurface2 = resolveReadableTextOnSurface(theme.colors.accent, theme.colors.surface2);
  const dangerOnSurface0 = resolveReadableTextOnSurface(theme.colors.statusDanger, theme.colors.surface0);
  const dangerOnSurface1 = resolveReadableTextOnSurface(theme.colors.statusDanger, theme.colors.surface1);
  const dangerOnSurface2 = resolveReadableTextOnSurface(theme.colors.statusDanger, theme.colors.surface2);
  const successOnSurface0 = resolveReadableTextOnSurface(theme.colors.statusSuccess, theme.colors.surface0);
  const successOnSurface1 = resolveReadableTextOnSurface(theme.colors.statusSuccess, theme.colors.surface1);
  const successOnSurface2 = resolveReadableTextOnSurface(theme.colors.statusSuccess, theme.colors.surface2);
  const warningOnSurface1 = resolveReadableTextOnSurface(theme.colors.statusWarning, theme.colors.surface1);
  const warningOnSurface0 = resolveReadableTextOnSurface(theme.colors.statusWarning, theme.colors.surface0);
  const mutedOnSurface0 = resolveReadableTextOnSurface(theme.colors.foregroundMuted, theme.colors.surface0);
  const mutedOnSurface1 = resolveReadableTextOnSurface(theme.colors.foregroundMuted, theme.colors.surface1);
  const mutedOnSurface2 = resolveReadableTextOnSurface(theme.colors.foregroundMuted, theme.colors.surface2);
  const fgOnSurface0 = resolveReadableTextOnSurface(theme.colors.foreground, theme.colors.surface0);
  const fgOnSurface1 = resolveReadableTextOnSurface(theme.colors.foreground, theme.colors.surface1);
  const fgOnSurface2 = resolveReadableTextOnSurface(theme.colors.foreground, theme.colors.surface2);

  const matchesFilter = (task: TaskCardItem): boolean => {
    if (focusedTaskId && task.id !== focusedTaskId) return false;
    if (focusedRole && task.role !== focusedRole) return false;
    return true;
  };

  const attentionTasks = groups.attention.filter(matchesFilter);
  const activeTasks = groups.active.filter(matchesFilter);
  const waitingTasks = (groups.waiting ?? []).filter(matchesFilter);
  const queuedTasks = groups.queued.filter(matchesFilter);
  const completedTasks = groups.completed.filter(matchesFilter);

  const allTasksById = new Map<string, TaskCardItem>();
  for (const task of [
    ...groups.attention,
    ...groups.active,
    ...(groups.waiting ?? []),
    ...groups.queued,
    ...groups.completed,
  ]) {
    allTasksById.set(task.id, task);
  }

  const totalTasks =
    attentionTasks.length +
    activeTasks.length +
    waitingTasks.length +
    queuedTasks.length +
    completedTasks.length;

  const effectiveError = actionError ?? localError;
  const canDismissError =
    Boolean(localError) || (Boolean(actionError) && Boolean(onDismissActionError));

  const isTaskBusy = (taskId: string): boolean =>
    pendingTaskId === taskId ||
    localPendingTaskIds[taskId] === true ||
    pendingTaskIdsRef.current.has(taskId);

  const isApprovalBusy = (approvalId: string): boolean =>
    localPendingApprovalIds[approvalId] === true ||
    pendingApprovalIdsRef.current.has(approvalId);

  const hasBusyApprovalForTask = (taskId: string): boolean =>
    pendingApprovals.some(
      (approval) => approval.taskId === taskId && isApprovalBusy(approval.id),
    );

  const hasBusyTaskForApproval = (approval: PendingApprovalSummary): boolean =>
    approval.taskId !== undefined && isTaskBusy(approval.taskId);

  const runTaskAction = async (
    taskId: string,
    fn: () => Promise<void>,
    options?: { crossCheckApproval?: boolean },
  ): Promise<void> => {
    if (isTaskBusy(taskId)) return;
    if (options?.crossCheckApproval && hasBusyApprovalForTask(taskId)) return;
    pendingTaskIdsRef.current.add(taskId);
    setLocalPendingTaskIds((prev) => ({ ...prev, [taskId]: true }));
    setLocalError(null);
    try {
      await fn();
    } catch (error) {
      setLocalError(toInlineError(error));
    } finally {
      pendingTaskIdsRef.current.delete(taskId);
      setLocalPendingTaskIds((prev) => {
        if (!(taskId in prev)) return prev;
        const next = { ...prev };
        delete next[taskId];
        return next;
      });
    }
  };

  const runApprovalAction = async (
    approval: PendingApprovalSummary,
    approved: boolean,
  ): Promise<void> => {
    if (!onResolveApproval) return;
    const approvalId = approval.id;
    if (isApprovalBusy(approvalId) || hasBusyTaskForApproval(approval)) return;
    pendingApprovalIdsRef.current.add(approvalId);
    setLocalPendingApprovalIds((prev) => ({ ...prev, [approvalId]: true }));
    setLocalError(null);
    try {
      await onResolveApproval(approvalId, approved);
    } catch (error) {
      setLocalError(toInlineError(error));
    } finally {
      pendingApprovalIdsRef.current.delete(approvalId);
      setLocalPendingApprovalIds((prev) => {
        if (!(approvalId in prev)) return prev;
        const next = { ...prev };
        delete next[approvalId];
        return next;
      });
    }
  };

  const toggleVerify = (taskId: string): void => {
    setExpandedVerifyIds((prev) => ({ ...prev, [taskId]: !prev[taskId] }));
  };

  const toggleCommandOutput = (cmdKey: string, currentlyOpen: boolean): void => {
    setExpandedCommandOutputKeys((prev) => ({ ...prev, [cmdKey]: !currentlyOpen }));
  };

  const togglePaths = (taskId: string): void => {
    setExpandedPathsIds((prev) => ({ ...prev, [taskId]: !prev[taskId] }));
  };

  const buttonStyle = (borderColor: string, disabled: boolean) => ({
    minHeight: 44,
    justifyContent: "center" as const,
    alignItems: "center" as const,
    flexDirection: "row" as const,
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
    borderWidth: 1,
    borderColor,
    backgroundColor: theme.colors.surface2,
    opacity: disabled ? 0.5 : 1,
    ...(compact ? { alignSelf: "stretch" as const } : {}),
  });

  const renderVerificationDetails = (task: TaskCardItem) => {
    const evidence = task.verificationEvidence ?? null;
    const verdict = task.reviewVerdict ?? null;

    if (!evidence && !verdict) {
      return (
        <View style={{ gap: 4 }}>
          {task.verifyCommands.map((cmd, idx) => (
            <Text
              key={`${task.id}-cmd-${idx}`}
              selectable
              style={{
                color: fgOnSurface0,
                fontSize: fontCode,
              }}
            >
              {`$ ${cmd}`}
            </Text>
          ))}
        </View>
      );
    }

    const pathsOpen = expandedPathsIds[task.id] === true;

    return (
      <View style={{ gap: 8 }}>
        {evidence?.kind === "git-diff" ? (
          <>
            {evidence.outOfScopeViolations.length > 0 ? (
              <View
                testID={`orch-task-verify-oos-${task.id}`}
                accessibilityRole="alert"
                style={{
                  padding: 8,
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: theme.colors.statusDanger,
                  backgroundColor: theme.colors.surface2,
                  gap: 4,
                }}
              >
                <Text
                  style={{
                    color: dangerOnSurface2,
                    fontSize: fontSm,
                    fontWeight: "700",
                  }}
                >
                  {tKey(locale, "tasks.verifyOutOfScopeTitle", {
                    count: evidence.outOfScopeViolations.length,
                  })}
                </Text>
                {evidence.outOfScopeViolations.map((filePath, idx) => (
                  <Text
                    key={`${task.id}-oos-${idx}`}
                    selectable
                    style={{
                      color: dangerOnSurface2,
                      fontSize: fontCode,
                    }}
                  >
                    {filePath}
                  </Text>
                ))}
              </View>
            ) : null}

            {evidence.commandsRun.length > 0 ? (
              <View style={{ gap: 6 }}>
                {evidence.commandsRun.map((cmd, idx) => {
                  const cmdKey = `${task.id}:cmd:${idx}`;
                  const hasOutput =
                    cmd.stderrTail.trim().length > 0 ||
                    cmd.stdoutTail.trim().length > 0;
                  const failed = !cmd.passed || cmd.timedOut;
                  const cmdOpen =
                    cmdKey in expandedCommandOutputKeys
                      ? expandedCommandOutputKeys[cmdKey] === true
                      : failed;
                  const cmdColor = cmd.passed
                    ? successOnSurface1
                    : dangerOnSurface1;
                  const statusBadge = cmd.timedOut
                    ? tKey(locale, "tasks.verifyTimedOutBadge")
                    : cmd.passed
                      ? tKey(locale, "tasks.verifyPassedBadge")
                      : tKey(locale, "tasks.verifyFailedBadge");

                  return (
                    <View
                      key={cmdKey}
                      testID={`orch-task-verify-cmd-${task.id}-${idx}`}
                      style={{
                        borderWidth: 1,
                        borderColor: cmd.passed
                          ? theme.colors.border
                          : theme.colors.statusDanger,
                        borderRadius: 6,
                        padding: 8,
                        backgroundColor: theme.colors.surface1,
                        gap: 4,
                      }}
                    >
                      <View
                        style={{
                          flexDirection: "row",
                          flexWrap: "wrap",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 6,
                        }}
                      >
                        <Text
                          selectable
                          style={{
                            flexShrink: 1,
                            color: fgOnSurface1,
                            fontSize: fontCode,
                            fontWeight: "600",
                          }}
                        >
                          {`$ ${cmd.command}`}
                        </Text>
                        <View
                          style={{
                            flexDirection: "row",
                            flexWrap: "wrap",
                            alignItems: "center",
                            gap: 4,
                          }}
                        >
                          <Text
                            style={{
                              color: cmdColor,
                              fontSize: fontSm,
                              fontWeight: "700",
                            }}
                          >
                            {statusBadge}
                          </Text>
                          <Text
                            style={{
                              color: mutedOnSurface1,
                              fontSize: fontSm,
                            }}
                          >
                            {tKey(locale, "tasks.verifyExitCode", {
                              code: cmd.exitCode,
                            })}
                          </Text>
                          <Text
                            style={{
                              color: mutedOnSurface1,
                              fontSize: fontSm,
                            }}
                          >
                            {tKey(locale, "tasks.verifyDurationMs", {
                              ms: cmd.durationMs,
                            })}
                          </Text>
                        </View>
                      </View>

                      {hasOutput ? (
                        <Pressable
                          testID={`orch-task-verify-cmd-toggle-${task.id}-${idx}`}
                          accessibilityRole="button"
                          accessibilityLabel={`${cmdOpen ? tKey(locale, "common.collapse") : tKey(locale, "common.expand")}: ${cmd.command}`}
                          accessibilityState={{ expanded: cmdOpen }}
                          onPress={() => toggleCommandOutput(cmdKey, cmdOpen)}
                          style={{
                            minHeight: 44,
                            justifyContent: "center",
                            paddingHorizontal: 6,
                          }}
                        >
                          <Text
                            style={{
                              color: accentOnSurface1,
                              fontSize: fontSm,
                              fontWeight: "600",
                            }}
                          >
                            {cmdOpen
                              ? `▾ ${tKey(locale, "common.collapse")}`
                              : `▸ ${tKey(locale, "common.expand")}`}
                          </Text>
                        </Pressable>
                      ) : null}

                      {hasOutput && cmdOpen ? (
                        <View style={{ gap: 6 }}>
                          {cmd.stderrTail.trim().length > 0 ? (
                            <View style={{ gap: 2 }}>
                              <Text
                                style={{
                                  color: dangerOnSurface1,
                                  fontSize: fontSm,
                                  fontWeight: "600",
                                }}
                              >
                                {tKey(locale, "tasks.verifyStderrLabel")}
                              </Text>
                              <ScrollView
                                style={{ maxHeight: 180 }}
                                keyboardShouldPersistTaps="handled"
                                nestedScrollEnabled
                              >
                                <Text
                                  testID={`orch-task-verify-stderr-${task.id}-${idx}`}
                                  selectable
                                  style={{
                                    color: fgOnSurface0,
                                    fontSize: fontCode,
                                    backgroundColor: theme.colors.surface0,
                                    padding: 6,
                                    borderRadius: 4,
                                  }}
                                >
                                  {cmd.stderrTail}
                                </Text>
                              </ScrollView>
                            </View>
                          ) : null}
                          {cmd.stdoutTail.trim().length > 0 ? (
                            <View style={{ gap: 2 }}>
                              <Text
                                style={{
                                  color: mutedOnSurface1,
                                  fontSize: fontSm,
                                  fontWeight: "600",
                                }}
                              >
                                {tKey(locale, "tasks.verifyStdoutLabel")}
                              </Text>
                              <ScrollView
                                style={{ maxHeight: 180 }}
                                keyboardShouldPersistTaps="handled"
                                nestedScrollEnabled
                              >
                                <Text
                                  testID={`orch-task-verify-stdout-${task.id}-${idx}`}
                                  selectable
                                  style={{
                                    color: fgOnSurface0,
                                    fontSize: fontCode,
                                    backgroundColor: theme.colors.surface0,
                                    padding: 6,
                                    borderRadius: 4,
                                  }}
                                >
                                  {cmd.stdoutTail}
                                </Text>
                              </ScrollView>
                            </View>
                          ) : null}
                        </View>
                      ) : null}
                    </View>
                  );
                })}
              </View>
            ) : task.verifyCommands.length > 0 ? (
              <View style={{ gap: 4 }}>
                {task.verifyCommands.map((cmd, idx) => (
                  <Text
                    key={`${task.id}-fallback-cmd-${idx}`}
                    selectable
                    style={{ color: fgOnSurface0, fontSize: fontCode }}
                  >
                    {`$ ${cmd}`}
                  </Text>
                ))}
              </View>
            ) : null}

            {evidence.actualChangedPaths.length > 0 ? (
              <View style={{ gap: 4 }}>
                <Pressable
                  testID={`orch-task-verify-paths-toggle-${task.id}`}
                  accessibilityRole="button"
                  accessibilityLabel={tKey(locale, "tasks.verifyChangedPathsTitle", {
                    count: evidence.actualChangedPaths.length,
                  })}
                  accessibilityState={{ expanded: pathsOpen }}
                  onPress={() => togglePaths(task.id)}
                  style={{
                    minHeight: 44,
                    justifyContent: "center",
                    paddingHorizontal: 8,
                    borderRadius: 6,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface1,
                  }}
                >
                  <Text
                    style={{
                      color: mutedOnSurface1,
                      fontSize: fontSm,
                      fontWeight: "600",
                    }}
                  >
                    {`${pathsOpen ? "▾" : "▸"} ${tKey(locale, "tasks.verifyChangedPathsTitle", {
                      count: evidence.actualChangedPaths.length,
                    })}`}
                  </Text>
                </Pressable>
                {pathsOpen ? (
                  <View style={{ paddingHorizontal: 8, gap: 2 }}>
                    {evidence.actualChangedPaths.map((p, idx) => (
                      <Text
                        key={`${task.id}-path-${idx}`}
                        selectable
                        style={{ color: fgOnSurface0, fontSize: fontCode }}
                      >
                        {p}
                      </Text>
                    ))}
                  </View>
                ) : null}
              </View>
            ) : null}
          </>
        ) : null}

        {evidence?.kind === "artifact-bundle" ? (
          <View testID={`orch-task-verify-artifacts-${task.id}`} style={{ gap: 6 }}>
            {evidence.assertions.length > 0 ? (
              <View style={{ gap: 4 }}>
                <Text
                  style={{
                    color: fgOnSurface0,
                    fontSize: fontSm,
                    fontWeight: "700",
                  }}
                >
                  {tKey(locale, "tasks.verifyAssertionsTitle", {
                    passed: evidence.assertions.filter((a) => a.passed).length,
                    total: evidence.assertions.length,
                  })}
                </Text>
                {evidence.assertions.map((assertion, idx) => (
                  <View
                    key={`${task.id}-assert-${idx}`}
                    style={{
                      padding: 6,
                      borderRadius: 6,
                      borderWidth: 1,
                      borderColor: assertion.passed
                        ? theme.colors.border
                        : theme.colors.statusDanger,
                      backgroundColor: theme.colors.surface1,
                      gap: 2,
                    }}
                  >
                    <Text
                      selectable
                      style={{
                        color: assertion.passed ? successOnSurface1 : dangerOnSurface1,
                        fontSize: fontSm,
                        fontWeight: "600",
                      }}
                    >
                      {`${assertion.passed ? "✓" : "✗"} ${assertion.name}`}
                    </Text>
                    {assertion.detail ? (
                      <Text
                        selectable
                        style={{ color: mutedOnSurface1, fontSize: fontSm }}
                      >
                        {assertion.detail}
                      </Text>
                    ) : null}
                  </View>
                ))}
              </View>
            ) : null}

            {evidence.artifacts.length > 0 ? (
              <View style={{ gap: 2 }}>
                <Text
                  style={{
                    color: fgOnSurface0,
                    fontSize: fontSm,
                    fontWeight: "700",
                  }}
                >
                  {tKey(locale, "tasks.verifyArtifactsTitle", {
                    count: evidence.artifacts.length,
                  })}
                </Text>
                {evidence.artifacts.map((art, idx) => (
                  <Text
                    key={`${task.id}-art-${idx}`}
                    selectable
                    style={{ color: mutedOnSurface0, fontSize: fontCode }}
                  >
                    {`${art.path} (${art.bytes} B · ${art.mimeType})`}
                  </Text>
                ))}
              </View>
            ) : null}
          </View>
        ) : null}

        {verdict ? (
          <View
            testID={`orch-task-verify-verdict-${task.id}`}
            style={{
              padding: 8,
              borderRadius: 6,
              borderWidth: 1,
              borderColor: verdictColor(theme, verdict.verdict),
              backgroundColor: theme.colors.surface1,
              gap: 6,
            }}
          >
            <View
              style={{
                flexDirection: "row",
                flexWrap: "wrap",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 6,
              }}
            >
              <Text
                style={{
                  color: resolveReadableTextOnSurface(
                    verdictColor(theme, verdict.verdict),
                    theme.colors.surface1,
                  ),
                  fontSize: fontSm,
                  fontWeight: "700",
                }}
              >
                {verdictLabel(verdict.verdict, locale)}
              </Text>
              <Text style={{ color: mutedOnSurface1, fontSize: fontSm }}>
                {tKey(locale, "tasks.verifyVerdictBy", { role: verdict.reviewerRole })}
              </Text>
            </View>
            <Text selectable style={{ color: fgOnSurface1, fontSize: fontSm }}>
              {verdict.summary}
            </Text>
            {verdict.findings.length > 0 ? (
              <View style={{ gap: 4 }}>
                <Text
                  style={{
                    color: fgOnSurface1,
                    fontSize: fontSm,
                    fontWeight: "600",
                  }}
                >
                  {tKey(locale, "tasks.verifyFindingsTitle", {
                    count: verdict.findings.length,
                  })}
                </Text>
                {verdict.findings.map((finding, idx) => {
                  const sevColor = resolveReadableTextOnSurface(
                    findingSeverityColor(theme, finding.severity),
                    theme.colors.surface2,
                  );
                  const location = finding.file
                    ? finding.line
                      ? `${finding.file}:${finding.line}`
                      : finding.file
                    : null;
                  return (
                    <View
                      key={finding.id || `${task.id}-finding-${idx}`}
                      testID={`orch-task-finding-${task.id}-${idx}`}
                      style={{
                        padding: 6,
                        borderRadius: 6,
                        borderWidth: 1,
                        borderColor: sevColor,
                        backgroundColor: theme.colors.surface2,
                        gap: 2,
                      }}
                    >
                      <View
                        style={{
                          flexDirection: "row",
                          flexWrap: "wrap",
                          alignItems: "center",
                          gap: 6,
                        }}
                      >
                        <Text
                          style={{
                            color: sevColor,
                            fontSize: fontSm,
                            fontWeight: "700",
                          }}
                        >
                          {findingSeverityLabel(finding.severity, locale)}
                        </Text>
                        {location ? (
                          <Text
                            selectable
                            style={{ color: fgOnSurface2, fontSize: fontCode }}
                          >
                            {location}
                          </Text>
                        ) : null}
                      </View>
                      <Text selectable style={{ color: fgOnSurface2, fontSize: fontSm }}>
                        {finding.problem}
                      </Text>
                      <Text selectable style={{ color: mutedOnSurface2, fontSize: fontSm }}>
                        {finding.requiredFix}
                      </Text>
                    </View>
                  );
                })}
              </View>
            ) : null}
          </View>
        ) : null}
      </View>
    );
  };

  const renderCard = (task: TaskCardItem) => {
    const busy = isTaskBusy(task.id);
    const planBusy = busy || hasBusyApprovalForTask(task.id);
    const isTerminal = task.status === "done" || task.status === "cancelled";
    const showRecovery = needsRecoveryActions(task);
    const statusColor = taskStatusColor(theme, task);
    const verifyOpen = expandedVerifyIds[task.id] === true;
    const showVerifySection =
      task.verifyCommands.length > 0 ||
      task.verificationEvidence != null ||
      task.reviewVerdict != null;
    const verifyInfo = verifySummaryInfo(task, locale);
    const verifyToggleA11y = verifyOpen
      ? tKey(locale, "tasks.verifyCollapseA11y", {
          title: task.title,
          count: verifyInfo.count,
        })
      : tKey(locale, "tasks.verifyExpandA11y", {
          title: task.title,
          count: verifyInfo.count,
        });
    const cardExpanded = expandedCardIds[task.id] === true;
    const reassignMenuOpen = reassignMenuTaskId === task.id;
    const canReassign =
      canReassignTask(task) &&
      onReassignTask !== undefined &&
      roleOptions.length > 0;
    const shortTitle = taskShortTitle(task);
    const fullDescription = taskFullDescription(task, shortTitle);
    const subStatus = taskSubStatusBadge(task, locale);
    const subStatusColor =
      subStatus?.tone === "danger"
        ? resolveReadableTextOnSurface(theme.colors.statusDanger, theme.colors.surface1)
        : subStatus?.tone === "warning"
          ? resolveReadableTextOnSurface(theme.colors.statusWarning, theme.colors.surface1)
          : mutedOnSurface1;
    const cancelIconColor = resolveReadableTextOnSurface(
      theme.colors.foregroundMuted,
      theme.colors.surface1,
    );
    const modelLabel = taskModelLabel(task, locale);
    const isolation = isolationLabel(task.isolation, locale);
    const dependencyTitles = task.after.map((depId) => {
      const related = allTasksById.get(depId);
      return related ? related.title : depId;
    });
    const detailBits: string[] = [];
    if (task.failureStreak > 0) {
      detailBits.push(
        tKey(locale, "tasks.detailStreak", { count: task.failureStreak }),
      );
    }
    if (task.repairRound > 0 || task.maxRepairRounds > 0) {
      detailBits.push(
        tKey(locale, "tasks.detailRepair", {
          round: task.repairRound,
          max: task.maxRepairRounds,
        }),
      );
    }

    return (
      <Pressable
        key={task.id}
        testID={`orch-task-card-${task.id}`}
        accessibilityRole="summary"
        accessibilityLabel={shortTitle}
        accessibilityState={{ expanded: cardExpanded }}
        onPress={() => {
          setExpandedCardIds((prev) => ({
            ...prev,
            [task.id]: !prev[task.id],
          }));
        }}
        style={{
          borderWidth: focusedTaskId === task.id ? 2 : 1,
          borderColor:
            focusedTaskId === task.id
              ? theme.colors.accent
              : task.group === "attention"
                ? statusColor
                : theme.colors.border,
          backgroundColor: theme.colors.surface1,
          borderRadius: 8,
          padding: compact ? 10 : 12,
          gap: 6,
          opacity: busy ? 0.72 : 1,
        }}
      >
        {/* Row 1: Identity ([role] · model/profile · isolation + optional sub-status) & lightweight actions */}
        <View
          testID={`orch-task-header-row-${task.id}`}
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 6,
          }}
        >
          <View
            style={{
              flex: 1,
              minWidth: 0,
              flexDirection: "row",
              flexWrap: "wrap",
              alignItems: "center",
              gap: 6,
            }}
          >
            <Pressable
              testID={`orch-task-role-${task.id}`}
              accessibilityRole="button"
              accessibilityLabel={`${tKey(locale, "tasks.focusMemberBtn")}: ${task.role}`}
              onPress={(event?: { stopPropagation?: () => void }) => {
                event?.stopPropagation?.();
                onFocusMember?.(task.role);
              }}
              style={{
                minHeight: 24,
                paddingHorizontal: 7,
                paddingVertical: 2,
                borderRadius: 6,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface2,
                justifyContent: "center",
              }}
            >
              <Text
                style={{
                  color: accentOnSurface2,
                  fontSize: fontSm,
                  lineHeight: Math.round(fontSm * 1.25),
                  fontWeight: "600",
                }}
              >
                {task.role}
              </Text>
            </Pressable>
            <Text
              testID={`orch-task-meta-${task.id}`}
              style={{
                color: mutedOnSurface1,
                fontSize: fontSm,
                lineHeight: Math.round(fontSm * 1.3),
                flexShrink: 1,
              }}
            >
              {` · ${modelLabel} · ${isolation}`}
            </Text>
            {subStatus ? (
              <View
                testID={`orch-task-substatus-${task.id}`}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 4,
                }}
              >
                <View
                  style={{
                    width: 6,
                    height: 6,
                    borderRadius: 3,
                    backgroundColor: subStatusColor,
                  }}
                />
                <Text
                  style={{
                    color: subStatusColor,
                    fontSize: fontSm,
                    lineHeight: Math.round(fontSm * 1.25),
                    fontWeight: "600",
                  }}
                >
                  {subStatus.label}
                </Text>
              </View>
            ) : null}
          </View>
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 2,
              flexShrink: 0,
            }}
          >
            {busy ? (
              <ActivityIndicator size="small" color={theme.colors.accent} />
            ) : null}
            <Text
              testID={`orch-task-chevron-${task.id}`}
              style={{
                color: mutedOnSurface1,
                fontSize: fontSm,
                paddingHorizontal: 4,
              }}
            >
              {cardExpanded ? "▾" : "▸"}
            </Text>
            {!isTerminal ? (
              <Pressable
                testID={`orch-task-cancel-${task.id}`}
                accessibilityRole="button"
                accessibilityLabel={tKey(locale, "tasks.cancelBtn")}
                accessibilityState={{ disabled: busy, busy }}
                disabled={busy}
                onPress={(event?: { stopPropagation?: () => void }) => {
                  event?.stopPropagation?.();
                  setCancelTargetTask(task);
                }}
                style={{
                  width: compact ? 44 : 28,
                  height: compact ? 44 : 28,
                  borderRadius: 6,
                  borderWidth: 0,
                  backgroundColor: "transparent",
                  alignItems: "center",
                  justifyContent: "center",
                  opacity: busy ? 0.5 : 1,
                }}
              >
                <Icon name="X" size={14} color={cancelIconColor} />
              </Pressable>
            ) : null}
          </View>
        </View>

        {/* Row 2: Full-width short title (strictly clamped to 2 lines when collapsed) */}
        <View
          testID={`orch-task-expand-${task.id}`}
          style={{ width: "100%", minWidth: 0 }}
        >
          <Text
            testID={`orch-task-title-${task.id}`}
            selectable
            numberOfLines={cardExpanded ? undefined : 2}
            ellipsizeMode="tail"
            style={{
              color: fgOnSurface1,
              fontSize: fontBase,
              lineHeight: Math.round(fontBase * 1.35),
              fontWeight: "600",
            }}
          >
            {shortTitle}
          </Text>
        </View>

        {task.status === "waiting_dependency" ? (
          <Text
            testID={`orch-task-waiting-hint-${task.id}`}
            style={{ color: mutedOnSurface1, fontSize: fontSm }}
          >
            {tKey(locale, "taskStatus.waitingDependencyHint")}
          </Text>
        ) : null}

        {/* Primary recovery action only when genuinely meaningful */}
        {showRecovery ? (
          <View
            testID={`orch-task-primary-actions-${task.id}`}
            style={{
              flexDirection: "row",
              flexWrap: "wrap",
              alignItems: "center",
              gap: 6,
            }}
          >
            <Pressable
              testID={`orch-task-retry-${task.id}`}
              accessibilityRole="button"
              accessibilityLabel={tKey(locale, "tasks.retryBtn")}
              accessibilityState={{ disabled: busy, busy }}
              disabled={busy}
              onPress={(event?: { stopPropagation?: () => void }) => {
                event?.stopPropagation?.();
                void runTaskAction(task.id, () => onRetryTask(task.id));
              }}
              style={{
                ...buttonStyle(theme.colors.border, busy),
                ...(compact ? { alignSelf: "flex-start" as const } : {}),
              }}
            >
              <Text
                style={{
                  color: fgOnSurface2,
                  fontSize: fontSm,
                  fontWeight: "600",
                }}
              >
                {tKey(locale, "tasks.retryBtn")}
              </Text>
            </Pressable>
          </View>
        ) : null}

        {/* Compact role reassignment for escalated write tasks + high-risk/final reviews */}
        {canReassign ? (
          <View style={{ gap: 4 }}>
            <Pressable
              testID={`orch-task-reassign-${task.id}`}
              accessibilityRole="button"
              accessibilityLabel={tKey(locale, "taskView.reassignRole")}
              accessibilityState={{
                expanded: reassignMenuOpen,
                disabled: busy,
              }}
              disabled={busy}
              onPress={(event?: { stopPropagation?: () => void }) => {
                event?.stopPropagation?.();
                setReassignMenuTaskId((current) =>
                  current === task.id ? null : task.id,
                );
              }}
              style={{
                minHeight: 36,
                alignSelf: "flex-start",
                justifyContent: "center",
                paddingHorizontal: 10,
                paddingVertical: 4,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface2,
                opacity: busy ? 0.5 : 1,
              }}
            >
              <Text
                style={{
                  color: accentOnSurface2,
                  fontSize: fontSm,
                  fontWeight: "600",
                }}
              >
                {tKey(locale, "taskView.reassignRole")}
              </Text>
            </Pressable>
            {reassignMenuOpen ? (
              <View
                testID={`orch-task-reassign-menu-${task.id}`}
                style={{
                  flexDirection: "row",
                  flexWrap: "wrap",
                  gap: 6,
                  padding: 6,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface0,
                }}
              >
                {roleOptions.map((option) => (
                  <Pressable
                    key={option.id}
                    testID={`orch-task-reassign-option-${task.id}-${option.id}`}
                    accessibilityRole="button"
                    accessibilityLabel={tKey(locale, "taskView.reassignOptionA11y", {
                      title: task.title,
                      role: option.id,
                    })}
                    accessibilityState={{ disabled: busy }}
                    disabled={busy}
                    onPress={(event?: { stopPropagation?: () => void }) => {
                      event?.stopPropagation?.();
                      setReassignMenuTaskId(null);
                      if (!onReassignTask) return;
                      // Flat-role reassignment keeps the same task and its worktree;
                      // it never routes through tier/profile upgrade hooks.
                      void runTaskAction(task.id, () =>
                        onReassignTask(task.id, option.id),
                      );
                    }}
                    style={{
                      minHeight: 36,
                      justifyContent: "center",
                      paddingHorizontal: 10,
                      paddingVertical: 4,
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor: theme.colors.border,
                      backgroundColor: theme.colors.surface2,
                      opacity: busy ? 0.5 : 1,
                    }}
                  >
                    <Text
                      style={{
                        color: fgOnSurface2,
                        fontSize: fontSm,
                        fontWeight: "600",
                      }}
                    >
                      {option.id}
                    </Text>
                  </Pressable>
                ))}
              </View>
            ) : null}
          </View>
        ) : null}

        {/* Expanded detail: full description, dependencies, summary, repair metadata, plan approval, verification, activity */}
        {cardExpanded ? (
          <View testID={`orch-task-detail-${task.id}`} style={{ gap: 8 }}>
            {fullDescription ? (
              <Text
                testID={`orch-task-description-${task.id}`}
                selectable
                style={{
                  color: fgOnSurface1,
                  fontSize: fontSm,
                  lineHeight: Math.round(fontSm * 1.45),
                }}
              >
                {fullDescription}
              </Text>
            ) : null}

            {dependencyTitles.length > 0 ? (
              <Text
                testID={`orch-task-deps-${task.id}`}
                style={{
                  color: mutedOnSurface1,
                  fontSize: fontSm,
                  lineHeight: Math.round(fontSm * 1.35),
                }}
              >
                {tKey(locale, "taskView.dependsOn", {
                  titles: dependencyTitles.join(", "),
                })}
              </Text>
            ) : null}

            {task.summary ? (
              <Text selectable style={{ color: fgOnSurface1, fontSize: fontSm }}>
                {task.summary}
              </Text>
            ) : null}

            {detailBits.length > 0 ? (
              <Text style={{ color: mutedOnSurface1, fontSize: fontSm }}>
                {detailBits.join(" · ")}
              </Text>
            ) : null}

            {task.planStatus === "pending" ? (
              <View
                testID={`orch-task-plan-box-${task.id}`}
                style={{
                  borderWidth: 1,
                  borderColor: theme.colors.statusWarning,
                  backgroundColor: theme.colors.surface2,
                  borderRadius: 8,
                  padding: compact ? 8 : 10,
                  gap: 8,
                }}
              >
                {task.planText ? (
                  <ScrollView
                    style={{ maxHeight: compact ? 180 : 240 }}
                    keyboardShouldPersistTaps="handled"
                    nestedScrollEnabled
                    contentContainerStyle={{ gap: 4 }}
                  >
                    <Text selectable style={{ color: fgOnSurface2, fontSize: fontSm }}>
                      {task.planText}
                    </Text>
                  </ScrollView>
                ) : null}
                <View
                  style={{
                    flexDirection: compact ? "column" : "row",
                    gap: 6,
                  }}
                >
                  <Pressable
                    testID={`orch-task-plan-approve-${task.id}`}
                    accessibilityRole="button"
                    accessibilityLabel={tKey(locale, "tasks.approvePlan")}
                    accessibilityState={{ disabled: planBusy, busy: planBusy }}
                    disabled={planBusy}
                    onPress={(event?: { stopPropagation?: () => void }) => {
                      event?.stopPropagation?.();
                      void runTaskAction(task.id, () => onApproveTaskPlan(task.id, true), {
                        crossCheckApproval: true,
                      });
                    }}
                    style={buttonStyle(theme.colors.statusSuccess, planBusy)}
                  >
                    <Text
                      style={{
                        color: successOnSurface2,
                        fontSize: fontSm,
                        fontWeight: "600",
                      }}
                    >
                      {tKey(locale, "tasks.approvePlan")}
                    </Text>
                  </Pressable>
                  <Pressable
                    testID={`orch-task-plan-reject-${task.id}`}
                    accessibilityRole="button"
                    accessibilityLabel={tKey(locale, "tasks.rejectPlan")}
                    accessibilityState={{ disabled: planBusy, busy: planBusy }}
                    disabled={planBusy}
                    onPress={(event?: { stopPropagation?: () => void }) => {
                      event?.stopPropagation?.();
                      void runTaskAction(task.id, () => onApproveTaskPlan(task.id, false), {
                        crossCheckApproval: true,
                      });
                    }}
                    style={buttonStyle(theme.colors.statusDanger, planBusy)}
                  >
                    <Text
                      style={{
                        color: dangerOnSurface2,
                        fontSize: fontSm,
                        fontWeight: "600",
                      }}
                    >
                      {tKey(locale, "tasks.rejectPlan")}
                    </Text>
                  </Pressable>
                </View>
              </View>
            ) : null}

            {showVerifySection ? (
              <View style={{ gap: 4 }}>
                <Pressable
                  testID={`orch-task-verify-toggle-${task.id}`}
                  accessibilityRole="button"
                  accessibilityLabel={verifyToggleA11y}
                  accessibilityState={{ expanded: verifyOpen }}
                  onPress={(event?: { stopPropagation?: () => void }) => {
                    event?.stopPropagation?.();
                    toggleVerify(task.id);
                  }}
                  style={{
                    minHeight: 44,
                    justifyContent: "center",
                    paddingHorizontal: 8,
                    borderRadius: 6,
                    borderWidth: 1,
                    borderColor: verifyInfo.hasFailure
                      ? theme.colors.statusDanger
                      : theme.colors.border,
                    backgroundColor: theme.colors.surface0,
                  }}
                >
                  <Text
                    style={{
                      color: verifyInfo.hasFailure ? dangerOnSurface0 : mutedOnSurface0,
                      fontSize: fontSm,
                      fontWeight: "600",
                    }}
                  >
                    {`${verifyOpen ? "▾" : "▸"} ${verifyInfo.label}`}
                  </Text>
                </Pressable>
                {verifyOpen ? (
                  <View
                    testID={`orch-task-verify-list-${task.id}`}
                    style={{
                      padding: 8,
                      borderRadius: 6,
                      borderWidth: 1,
                      borderColor: theme.colors.border,
                      backgroundColor: theme.colors.surface0,
                      gap: 6,
                    }}
                  >
                    {renderVerificationDetails(task)}
                  </View>
                ) : null}
              </View>
            ) : null}

            <Pressable
              testID={`orch-task-activity-${task.id}`}
              accessibilityRole="button"
              accessibilityLabel={tKey(locale, "tasks.inspectActivity")}
              onPress={(event?: { stopPropagation?: () => void }) => {
                event?.stopPropagation?.();
                onInspectActivityForTask(task.id);
              }}
              style={{
                ...buttonStyle(theme.colors.border, false),
                ...(compact ? { alignSelf: "flex-start" as const } : {}),
              }}
            >
              <Text
                style={{
                  color: accentOnSurface2,
                  fontSize: fontSm,
                  fontWeight: "600",
                }}
              >
                {tKey(locale, "tasks.inspectActivity")}
              </Text>
            </Pressable>
          </View>
        ) : null}
      </Pressable>
    );
  };

  const renderApprovalCard = (approval: PendingApprovalSummary) => {
    const busy =
      isApprovalBusy(approval.id) || hasBusyTaskForApproval(approval);
    return (
      <View
        key={approval.id}
        testID={`orch-approval-card-${approval.id}`}
        style={{
          borderWidth: 1,
          borderColor: theme.colors.statusWarning,
          backgroundColor: theme.colors.surface1,
          borderRadius: 8,
          padding: compact ? 10 : 12,
          gap: 6,
          opacity: busy ? 0.72 : 1,
        }}
      >
        <View
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            gap: 6,
          }}
        >
          <Text
            style={{
              color: warningOnSurface1,
              fontSize: fontSm,
              fontWeight: "700",
            }}
          >
            {tKey(locale, `approvalKind.${approval.kind}`)}
          </Text>
          {approval.role ? (
            <Text style={{ color: mutedOnSurface1, fontSize: fontSm }}>
              {approval.role}
            </Text>
          ) : null}
          {approval.taskId ? (
            <Text style={{ color: mutedOnSurface1, fontSize: fontSm }}>
              {approval.taskId}
            </Text>
          ) : null}
          {busy ? (
            <ActivityIndicator size="small" color={theme.colors.statusWarning} />
          ) : null}
        </View>
        <ScrollView
          style={{ maxHeight: compact ? 140 : 200 }}
          keyboardShouldPersistTaps="handled"
          nestedScrollEnabled
        >
          <Text
            selectable
            style={{
              color: fgOnSurface1,
              fontSize: fontBase,
              fontWeight: "600",
            }}
          >
            {approval.summary}
          </Text>
        </ScrollView>
        {onResolveApproval ? (
          <View style={{ flexDirection: compact ? "column" : "row", gap: 6 }}>
            <Pressable
              testID={`orch-approval-approve-${approval.id}`}
              accessibilityRole="button"
              accessibilityLabel={tKey(locale, "tasks.approveBtn")}
              accessibilityState={{ disabled: busy, busy }}
              disabled={busy}
              onPress={() => {
                void runApprovalAction(approval, true);
              }}
              style={buttonStyle(theme.colors.statusSuccess, busy)}
            >
              <Text
                style={{
                  color: successOnSurface2,
                  fontSize: fontSm,
                  fontWeight: "600",
                }}
              >
                {tKey(locale, "tasks.approveBtn")}
              </Text>
            </Pressable>
            <Pressable
              testID={`orch-approval-reject-${approval.id}`}
              accessibilityRole="button"
              accessibilityLabel={tKey(locale, "tasks.rejectBtn")}
              accessibilityState={{ disabled: busy, busy }}
              disabled={busy}
              onPress={() => {
                void runApprovalAction(approval, false);
              }}
              style={buttonStyle(theme.colors.statusDanger, busy)}
            >
              <Text
                style={{
                  color: dangerOnSurface2,
                  fontSize: fontSm,
                  fontWeight: "600",
                }}
              >
                {tKey(locale, "tasks.rejectBtn")}
              </Text>
            </Pressable>
          </View>
        ) : null}
      </View>
    );
  };

  const renderRecentClosedRuns = (runs: ReadonlyArray<ClosedRunDigest>) => {
    if (runs.length === 0) return null;
    const label = tKey(locale, "tasks.recentClosedTitle", { count: runs.length });
    return (
      <View style={{ gap: 6 }}>
        <Pressable
          testID="orch-tasks-recent-runs-toggle"
          accessibilityRole="button"
          accessibilityLabel={label}
          accessibilityState={{ expanded: recentRunsOpen }}
          onPress={() => setRecentRunsOpen((prev) => !prev)}
          style={{
            minHeight: 44,
            justifyContent: "center",
            paddingHorizontal: 8,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface1,
          }}
        >
          <Text
            style={{
              color: mutedOnSurface1,
              fontSize: fontBase,
              fontWeight: "700",
            }}
          >
            {`${recentRunsOpen ? "▾" : "▸"} ${label}`}
          </Text>
        </Pressable>
        {recentRunsOpen
          ? runs.map((digest) => {
              const name = digest.displayName || digest.teamName;
              const modeLabel = tKey(locale, `mode.${digest.mode}`);
              const gateKey =
                digest.gate === "brief-confirm"
                  ? "gate.briefConfirm"
                  : digest.gate === "risk-gate"
                    ? "gate.riskGate"
                    : "gate.auto";
              const gateLabel = tKey(locale, gateKey);
              const cardContent = (
                <>
                  <Text
                    style={{
                      color: fgOnSurface1,
                      fontSize: fontBase,
                      fontWeight: "600",
                    }}
                  >
                    {`${name} · ${modeLabel}`}
                  </Text>
                  <Text
                    style={{
                      color: mutedOnSurface1,
                      fontSize: fontSm,
                    }}
                  >
                    {`${digest.runId} · ${gateLabel} · ${digest.completedTasks}/${digest.totalTasks}`}
                  </Text>
                </>
              );

              if (!onOpenClosedRun) {
                return (
                  <View
                    key={digest.runId}
                    testID={`orch-recent-run-${digest.runId}`}
                    style={{
                      borderWidth: 1,
                      borderColor: theme.colors.border,
                      backgroundColor: theme.colors.surface1,
                      borderRadius: 8,
                      padding: compact ? 8 : 10,
                      gap: 2,
                    }}
                  >
                    {cardContent}
                  </View>
                );
              }

              return (
                <Pressable
                  key={digest.runId}
                  testID={`orch-recent-run-${digest.runId}`}
                  accessibilityRole="button"
                  accessibilityLabel={tKey(locale, "tasks.openClosedRunA11y", { name })}
                  onPress={() => onOpenClosedRun(digest.runId)}
                  style={({ pressed }) => ({
                    minHeight: 44,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface1,
                    borderRadius: 8,
                    padding: compact ? 8 : 10,
                    gap: 2,
                    justifyContent: "center",
                    opacity: pressed ? 0.8 : 1,
                  })}
                >
                  {cardContent}
                </Pressable>
              );
            })
          : null}
      </View>
    );
  };

  const completedLabel = tKey(locale, "tasks.groupCompleted", {
    count: completedTasks.length,
  });

  const renderErrorBanner = () =>
    effectiveError ? (
      <View
        testID="orch-tasks-error-banner"
        accessibilityRole="alert"
        style={{
          padding: compact ? 10 : 12,
          borderWidth: 1,
          borderColor: theme.colors.statusDanger,
          backgroundColor: theme.colors.surface2,
          borderRadius: 8,
          gap: 4,
        }}
      >
        <Text
          selectable
          style={{
            color: dangerOnSurface2,
            fontSize: fontSm,
            fontWeight: "600",
          }}
        >
          {effectiveError.message}
        </Text>
        {effectiveError.hint ? (
          <Text selectable style={{ color: mutedOnSurface2, fontSize: fontSm }}>
            {effectiveError.hint}
          </Text>
        ) : null}
        {effectiveError.nextSteps && effectiveError.nextSteps.length > 0 ? (
          <View style={{ gap: 2 }}>
            {effectiveError.nextSteps.map((step, idx) => (
              <Text
                key={`err-step-${idx}`}
                selectable
                style={{ color: mutedOnSurface2, fontSize: fontSm }}
              >
                {`- ${step}`}
              </Text>
            ))}
          </View>
        ) : null}
        {canDismissError ? (
          <Pressable
            testID="orch-tasks-error-dismiss"
            accessibilityRole="button"
            accessibilityLabel={tKey(locale, "common.dismiss")}
            onPress={() => {
              setLocalError(null);
              onDismissActionError?.();
            }}
            style={{
              minHeight: 44,
              alignSelf: compact ? "stretch" : "flex-end",
              justifyContent: "center",
              alignItems: "center",
              paddingHorizontal: 10,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
            }}
          >
            <Text
              style={{
                color: fgOnSurface1,
                fontSize: fontSm,
                fontWeight: "600",
              }}
            >
              {tKey(locale, "common.dismiss")}
            </Text>
          </Pressable>
        ) : null}
      </View>
    ) : null;

  const renderCancelConfirmModal = () =>
    cancelTargetTask ? (
      <ConfirmModal
        theme={theme}
        layout={layout}
        open={true}
        title={tKey(locale, "tasks.cancelConfirmTitle")}
        message={tKey(locale, "tasks.cancelConfirmMessage", {
          title: cancelTargetTask.title,
        })}
        detailLines={[cancelTargetTask.id, `${cancelTargetTask.role} · ${localizedTaskStatus(cancelTargetTask.status, locale)}`]}
        confirmLabel={tKey(locale, "tasks.cancelConfirmBtn")}
        cancelLabel={tKey(locale, "common.cancel")}
        tone="danger"
        busy={isTaskBusy(cancelTargetTask.id)}
        testID="orch-task-cancel-confirm-modal"
        confirmTestID="orch-task-cancel-confirm-btn"
        cancelTestID="orch-task-cancel-cancel-btn"
        onCancel={() => setCancelTargetTask(null)}
        onConfirm={async () => {
          const target = cancelTargetTask;
          setCancelTargetTask(null);
          await runTaskAction(target.id, () => onCancelTask(target.id));
        }}
      />
    ) : null;

  const renderFocusedRoleBanner = () =>
    focusedTaskId ? (
      <View
        testID="orch-tasks-focused-task-banner"
        style={{
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          paddingHorizontal: 10,
          paddingVertical: 6,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.accent,
          backgroundColor: theme.colors.surface2,
        }}
      >
        <Text
          style={{
            color: accentOnSurface2,
            fontSize: fontSm,
            fontWeight: "600",
          }}
        >
          {tKey(locale, "tasks.focusedTaskBanner", { task: focusedTaskId })}
        </Text>
        {onClearFocusedTask ? (
          <Pressable
            testID="orch-tasks-clear-task-focus-btn"
            accessibilityRole="button"
            accessibilityLabel={tKey(locale, "tasks.clearTaskFocus")}
            onPress={onClearFocusedTask}
            style={{
              minHeight: 44,
              paddingHorizontal: 10,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
              justifyContent: "center",
              alignItems: "center",
            }}
          >
            <Text style={{ color: fgOnSurface1, fontSize: fontSm, fontWeight: "600" }}>
              {tKey(locale, "tasks.clearTaskFocus")}
            </Text>
          </Pressable>
        ) : null}
      </View>
    ) : focusedRole ? (
      <View
        testID="orch-tasks-focused-role-banner"
        style={{
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          paddingHorizontal: 10,
          paddingVertical: 6,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.accent,
          backgroundColor: theme.colors.surface2,
        }}
      >
        <Text
          style={{
            color: accentOnSurface2,
            fontSize: fontSm,
            fontWeight: "600",
          }}
        >
          {tKey(locale, "tasks.focusedRoleBanner", { role: focusedRole })}
        </Text>
        {onClearFocusedRole ? (
          <Pressable
            testID="orch-tasks-clear-role-focus-btn"
            accessibilityRole="button"
            accessibilityLabel={tKey(locale, "tasks.clearRoleFocus")}
            onPress={onClearFocusedRole}
            style={{
              minHeight: 44,
              paddingHorizontal: 10,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
              justifyContent: "center",
              alignItems: "center",
            }}
          >
            <Text style={{ color: fgOnSurface1, fontSize: fontSm, fontWeight: "600" }}>
              {tKey(locale, "tasks.clearRoleFocus")}
            </Text>
          </Pressable>
        ) : null}
      </View>
    ) : null;

  if (totalTasks === 0 && pendingApprovals.length === 0) {
    return (
      <View testID="orch-tasks-view" style={{ padding: compact ? 12 : 16, gap: 10 }}>
        {renderErrorBanner()}
        {renderFocusedRoleBanner()}
        <View style={{ gap: 6 }}>
          <Text
            style={{
              color: fgOnSurface0,
              fontSize: fontBase,
              fontWeight: "700",
            }}
          >
            {tKey(locale, "tasks.emptyTitle")}
          </Text>
          <Text style={{ color: mutedOnSurface0, fontSize: fontSm }}>
            {tKey(locale, "tasks.emptyDesc")}
          </Text>
        </View>
        {renderRecentClosedRuns(recentClosedRuns)}
        {renderCancelConfirmModal()}
      </View>
    );
  }

  return (
    <View testID="orch-tasks-view" style={{ gap: compact ? 8 : 10 }}>
      {renderErrorBanner()}
      {renderFocusedRoleBanner()}

      {pendingApprovals.length > 0 ? (
        <View style={{ gap: 6 }}>
          <Text
            style={{
              color: warningOnSurface0,
              fontSize: fontBase,
              fontWeight: "700",
            }}
          >
            {tKey(locale, "tasks.pendingApprovalsTitle", {
              count: pendingApprovals.length,
            })}
          </Text>
          {pendingApprovals.map(renderApprovalCard)}
        </View>
      ) : null}

      {attentionTasks.length > 0 ? (
        <View testID="orch-tasks-group-attention" style={{ gap: 6 }}>
          <Text
            style={{
              color: fgOnSurface0,
              fontSize: fontBase,
              fontWeight: "700",
            }}
          >
            {tKey(locale, "tasks.groupAttention", {
              count: attentionTasks.length,
            })}
          </Text>
          {attentionTasks.map(renderCard)}
        </View>
      ) : null}

      {activeTasks.length > 0 ? (
        <View testID="orch-tasks-group-active" style={{ gap: 6 }}>
          <Text
            style={{
              color: fgOnSurface0,
              fontSize: fontBase,
              fontWeight: "700",
            }}
          >
            {tKey(locale, "tasks.groupActive", { count: activeTasks.length })}
          </Text>
          {activeTasks.map(renderCard)}
        </View>
      ) : null}

      {waitingTasks.length > 0 ? (
        <View testID="orch-tasks-group-waiting" style={{ gap: 6 }}>
          <Text
            style={{
              color: fgOnSurface0,
              fontSize: fontBase,
              fontWeight: "700",
            }}
          >
            {tKey(locale, "tasks.groupWaiting", { count: waitingTasks.length })}
          </Text>
          {waitingTasks.map(renderCard)}
        </View>
      ) : null}

      {queuedTasks.length > 0 ? (
        <View testID="orch-tasks-group-queued" style={{ gap: 6 }}>
          <Text
            style={{
              color: fgOnSurface0,
              fontSize: fontBase,
              fontWeight: "700",
            }}
          >
            {tKey(locale, "tasks.groupQueued", { count: queuedTasks.length })}
          </Text>
          {queuedTasks.map(renderCard)}
        </View>
      ) : null}

      {completedTasks.length > 0 ? (
        <View testID="orch-tasks-group-completed" style={{ gap: 6 }}>
          <Pressable
            testID="orch-tasks-completed-toggle"
            accessibilityRole="button"
            accessibilityLabel={completedLabel}
            accessibilityState={{ expanded: completedOpen }}
            onPress={() => setCompletedOpen((prev) => !prev)}
            style={{
              minHeight: 44,
              justifyContent: "center",
              paddingHorizontal: 8,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
            }}
          >
            <Text
              style={{
                color: mutedOnSurface1,
                fontSize: fontBase,
                fontWeight: "700",
              }}
            >
              {`${completedOpen ? "▾" : "▸"} ${completedLabel}`}
            </Text>
          </Pressable>
          {completedOpen ? completedTasks.map(renderCard) : null}
        </View>
      ) : null}

      {renderRecentClosedRuns(recentClosedRuns)}
      {renderCancelConfirmModal()}
    </View>
  );
}

export default TasksView;
