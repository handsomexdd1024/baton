import { useRef, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { useTranslation } from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import type {
  ClosedRunDigest,
  OrchestratorActionError,
  PendingApprovalSummary,
  TaskCardItem,
  TasksViewProps,
} from "../../shared/ui-contracts.js";
import { messages, tKey } from "../i18n.js";
import { resolveReadableTextOnSurface } from "../ui-kit.js";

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

function taskStatusText(task: TaskCardItem, locale: TasksViewProps["locale"]): string {
  if (task.status === "waiting_dependency") {
    return tKey(locale, "taskStatus.waitingDependency");
  }
  if (task.stalled) return `${task.status} (stalled)`;
  if (task.verificationPassed === false) return `${task.status} (verify failed)`;
  if (task.verdict === "needs_revision") return `${task.status} (needs revision)`;
  if (task.planStatus === "pending") return `${task.status} (plan)`;
  return task.status;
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

/**
 * M2 unified Command Center Tasks tab (`TasksView`).
 *
 * Implements:
 * - Grouped task lists (`attention`, `active`, `queued`, `completed`)
 * - Default-collapsed `completed` group, `verifyCommands` details, and `recentClosedRuns`
 * - Inline task plan approval and pending risk/plan approval cards inside ScrollView
 * - Retry / upgrade tier / cancel actions with local double-tap guard (`pendingTaskId`)
 * - Inline error display with optional `hint` and `nextSteps`
 * - Jump-to-Activity linkage (`onInspectActivityForTask`)
 * - Full theme token support (light/dark) and `compact` single-column stacking (>=44px touch targets)
 */
export function TasksView({
  theme,
  compact,
  locale,
  groups,
  recentClosedRuns,
  pendingApprovals = [],
  pendingTaskId = null,
  actionError = null,
  onApproveTaskPlan,
  onResolveApproval,
  onRetryOrUpgradeTask,
  onCancelTask,
  onInspectActivityForTask,
}: TasksViewProps) {
  useTranslation(messages);
  const [completedOpen, setCompletedOpen] = useState(false);
  const [recentRunsOpen, setRecentRunsOpen] = useState(false);
  const [expandedVerifyIds, setExpandedVerifyIds] = useState<
    Readonly<Record<string, boolean>>
  >({});
  const [localPendingTaskIds, setLocalPendingTaskIds] = useState<
    Readonly<Record<string, true>>
  >({});
  const [localPendingApprovalIds, setLocalPendingApprovalIds] = useState<
    Readonly<Record<string, true>>
  >({});
  const [localError, setLocalError] = useState<OrchestratorActionError | null>(null);

  const pendingTaskIdsRef = useRef<Set<string>>(new Set());
  const pendingApprovalIdsRef = useRef<Set<string>>(new Set());

  const fontSm = theme.fontSize?.sm ?? 12;
  const fontBase = theme.fontSize?.base ?? 14;
  const accentOnSurface2 = resolveReadableTextOnSurface(theme.colors.accent, theme.colors.surface2);
  const dangerOnSurface2 = resolveReadableTextOnSurface(theme.colors.statusDanger, theme.colors.surface2);
  const successOnSurface2 = resolveReadableTextOnSurface(theme.colors.statusSuccess, theme.colors.surface2);
  const warningOnSurface1 = resolveReadableTextOnSurface(theme.colors.statusWarning, theme.colors.surface1);
  const warningOnSurface0 = resolveReadableTextOnSurface(theme.colors.statusWarning, theme.colors.surface0);

  const waitingTasks = groups.waiting ?? [];
  const totalTasks =
    groups.attention.length +
    groups.active.length +
    waitingTasks.length +
    groups.queued.length +
    groups.completed.length;

  const effectiveError = actionError ?? localError;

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

  const renderCard = (task: TaskCardItem) => {
    const busy = isTaskBusy(task.id);
    const planBusy = busy || hasBusyApprovalForTask(task.id);
    const isTerminal = task.status === "done" || task.status === "cancelled";
    const showRecovery = needsRecoveryActions(task);
    const useCompactPairRow = !isTerminal && !showRecovery;
    const statusColor = taskStatusColor(theme, task);
    const statusTextColor = resolveReadableTextOnSurface(statusColor, theme.colors.surface2);
    const verifyOpen = expandedVerifyIds[task.id] === true;
    const detailBits: string[] = [];
    if (task.after.length > 0) detailBits.push(`after: ${task.after.join(", ")}`);
    if (task.failureStreak > 0) detailBits.push(`streak: ${task.failureStreak}`);
    if (task.repairRound > 0 || task.maxRepairRounds > 0) {
      detailBits.push(`repair: ${task.repairRound}/${task.maxRepairRounds}`);
    }

    return (
      <View
        key={task.id}
        testID={`orch-task-card-${task.id}`}
        accessibilityRole="button"
        accessibilityLabel={task.title}
        style={{
          borderWidth: 1,
          borderColor:
            task.group === "attention" ? statusColor : theme.colors.border,
          backgroundColor: theme.colors.surface1,
          borderRadius: 8,
          padding: compact ? 10 : 12,
          gap: 8,
          opacity: busy ? 0.72 : 1,
        }}
      >
        {/* Header: title + status pill */}
        <View
          style={{
            flexDirection: compact ? "column" : "row",
            alignItems: compact ? "flex-start" : "center",
            justifyContent: "space-between",
            gap: 6,
          }}
        >
          <View
            style={{
              ...(compact ? { alignSelf: "stretch" as const } : { flex: 1, minWidth: 0 }),
              gap: 2,
            }}
          >
            <Text
              style={{
                color: theme.colors.foreground,
                fontSize: fontBase,
                fontWeight: "600",
              }}
            >
              {task.title}
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
              {tKey(locale, "tasks.metaLine", {
                role: task.role,
                kind: task.kind,
                isolation: task.isolation,
              })}
            </Text>
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            {busy ? (
              <ActivityIndicator size="small" color={theme.colors.accent} />
            ) : null}
            <View
              style={{
                paddingHorizontal: 8,
                paddingVertical: 2,
                borderRadius: 999,
                borderWidth: 1,
                borderColor: statusTextColor,
                backgroundColor: theme.colors.surface2,
              }}
            >
              <Text
                style={{
                  color: statusTextColor,
                  fontSize: fontSm,
                  fontWeight: "600",
                }}
              >
                {taskStatusText(task, locale)}
              </Text>
            </View>
          </View>
        </View>

        {task.status === "waiting_dependency" ? (
          <Text
            testID={`orch-task-waiting-hint-${task.id}`}
            style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}
          >
            {tKey(locale, "taskStatus.waitingDependencyHint")}
          </Text>
        ) : null}

        {task.summary ? (
          <Text style={{ color: theme.colors.foreground, fontSize: fontSm }}>
            {task.summary}
          </Text>
        ) : null}

        {detailBits.length > 0 ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
            {detailBits.join(" · ")}
          </Text>
        ) : null}

        {/* Inline plan approval section wrapped in ScrollView to prevent clipping in compact viewports */}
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
                <Text style={{ color: theme.colors.foreground, fontSize: fontSm }}>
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
                onPress={() => {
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
                onPress={() => {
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

        {/* Default-collapsed verifyCommands detail toggle */}
        {task.verifyCommands.length > 0 ? (
          <View style={{ gap: 4 }}>
            <Pressable
              testID={`orch-task-verify-toggle-${task.id}`}
              accessibilityRole="button"
              accessibilityLabel={
                verifyOpen
                  ? tKey(locale, "common.collapse")
                  : tKey(locale, "common.expand")
              }
              accessibilityState={{ expanded: verifyOpen }}
              onPress={() => toggleVerify(task.id)}
              style={{
                minHeight: 44,
                justifyContent: "center",
                paddingHorizontal: 8,
                borderRadius: 6,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface0,
              }}
            >
              <Text
                style={{
                  color: theme.colors.foregroundMuted,
                  fontSize: fontSm,
                  fontWeight: "600",
                }}
              >
                {`${verifyOpen ? "▾" : "▸"} verify (${task.verifyCommands.length})`}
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
                  gap: 4,
                }}
              >
                {task.verifyCommands.map((cmd, idx) => (
                  <Text
                    key={`${task.id}-cmd-${idx}`}
                    style={{
                      color: theme.colors.foreground,
                      fontSize: theme.fontSize?.code ?? fontSm,
                    }}
                  >
                    {`$ ${cmd}`}
                  </Text>
                ))}
              </View>
            ) : null}
          </View>
        ) : null}

        {/* Action row: recovery tasks show full controls; healthy tasks use compact 2-column secondary row */}
        <View
          style={{
            flexDirection: useCompactPairRow ? "row" : compact ? "column" : "row",
            flexWrap: compact && !useCompactPairRow ? "nowrap" : "wrap",
            gap: 6,
          }}
        >
          {showRecovery ? (
            <Pressable
              testID={`orch-task-retry-${task.id}`}
              accessibilityRole="button"
              accessibilityLabel={tKey(locale, "tasks.retryBtn")}
              accessibilityState={{ disabled: busy, busy }}
              disabled={busy}
              onPress={() => {
                void runTaskAction(task.id, () => onRetryOrUpgradeTask(task.id, false));
              }}
              style={buttonStyle(theme.colors.border, busy)}
            >
              <Text
                style={{
                  color: theme.colors.foreground,
                  fontSize: fontSm,
                  fontWeight: "600",
                }}
              >
                {tKey(locale, "tasks.retryBtn")}
              </Text>
            </Pressable>
          ) : null}
          {showRecovery ? (
            <Pressable
              testID={`orch-task-upgrade-${task.id}`}
              accessibilityRole="button"
              accessibilityLabel={tKey(locale, "tasks.upgradeBtn")}
              accessibilityState={{ disabled: busy, busy }}
              disabled={busy}
              onPress={() => {
                void runTaskAction(task.id, () => onRetryOrUpgradeTask(task.id, true));
              }}
              style={buttonStyle(theme.colors.border, busy)}
            >
              <Text
                style={{
                  color: theme.colors.foreground,
                  fontSize: fontSm,
                  fontWeight: "600",
                }}
              >
                {tKey(locale, "tasks.upgradeBtn")}
              </Text>
            </Pressable>
          ) : null}
          {!isTerminal ? (
            <Pressable
              testID={`orch-task-cancel-${task.id}`}
              accessibilityRole="button"
              accessibilityLabel={tKey(locale, "tasks.cancelBtn")}
              accessibilityState={{ disabled: busy, busy }}
              disabled={busy}
              onPress={() => {
                void runTaskAction(task.id, () => onCancelTask(task.id));
              }}
              style={{
                ...buttonStyle(
                  useCompactPairRow ? theme.colors.border : theme.colors.statusDanger,
                  busy,
                ),
                ...(useCompactPairRow
                  ? { flex: 1, alignSelf: undefined }
                  : {}),
              }}
            >
              <Text
                style={{
                  color: useCompactPairRow
                    ? theme.colors.foregroundMuted
                    : dangerOnSurface2,
                  fontSize: fontSm,
                  fontWeight: "600",
                }}
              >
                {tKey(locale, "tasks.cancelBtn")}
              </Text>
            </Pressable>
          ) : null}
          <Pressable
            testID={`orch-task-activity-${task.id}`}
            accessibilityRole="button"
            accessibilityLabel={tKey(locale, "tasks.inspectActivity")}
            onPress={() => onInspectActivityForTask(task.id)}
            style={{
              ...buttonStyle(theme.colors.border, false),
              ...(useCompactPairRow
                ? { flex: 1, alignSelf: undefined }
                : {}),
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
      </View>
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
            {approval.kind}
          </Text>
          {approval.role ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
              {approval.role}
            </Text>
          ) : null}
          {approval.taskId ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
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
            style={{
              color: theme.colors.foreground,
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
              color: theme.colors.foregroundMuted,
              fontSize: fontBase,
              fontWeight: "700",
            }}
          >
            {`${recentRunsOpen ? "▾" : "▸"} ${label}`}
          </Text>
        </Pressable>
        {recentRunsOpen
          ? runs.map((digest) => (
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
                <Text
                  style={{
                    color: theme.colors.foreground,
                    fontSize: fontBase,
                    fontWeight: "600",
                  }}
                >
                  {`${digest.displayName || digest.teamName} · ${digest.mode}`}
                </Text>
                <Text
                  style={{
                    color: theme.colors.foregroundMuted,
                    fontSize: fontSm,
                  }}
                >
                  {`${digest.runId} · ${digest.gate} · ${digest.completedTasks}/${digest.totalTasks}`}
                </Text>
              </View>
            ))
          : null}
      </View>
    );
  };

  const completedLabel = tKey(locale, "tasks.groupCompleted", {
    count: groups.completed.length,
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
          style={{
            color: dangerOnSurface2,
            fontSize: fontSm,
            fontWeight: "600",
          }}
        >
          {effectiveError.message}
        </Text>
        {effectiveError.hint ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
            {effectiveError.hint}
          </Text>
        ) : null}
        {effectiveError.nextSteps && effectiveError.nextSteps.length > 0 ? (
          <View style={{ gap: 2 }}>
            {effectiveError.nextSteps.map((step, idx) => (
              <Text
                key={`err-step-${idx}`}
                style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}
              >
                {`- ${step}`}
              </Text>
            ))}
          </View>
        ) : null}
        {!actionError && localError ? (
          <Pressable
            testID="orch-tasks-error-dismiss"
            accessibilityRole="button"
            accessibilityLabel={tKey(locale, "common.dismiss")}
            onPress={() => setLocalError(null)}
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
                color: theme.colors.foreground,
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

  if (totalTasks === 0 && pendingApprovals.length === 0) {
    return (
      <View testID="orch-tasks-view" style={{ padding: compact ? 12 : 16, gap: 10 }}>
        {renderErrorBanner()}
        <View style={{ gap: 6 }}>
          <Text
            style={{
              color: theme.colors.foreground,
              fontSize: fontBase,
              fontWeight: "700",
            }}
          >
            {tKey(locale, "tasks.emptyTitle")}
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
            {tKey(locale, "tasks.emptyDesc")}
          </Text>
        </View>
        {renderRecentClosedRuns(recentClosedRuns)}
      </View>
    );
  }

  return (
    <View testID="orch-tasks-view" style={{ gap: compact ? 8 : 10 }}>
      {renderErrorBanner()}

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

      {groups.attention.length > 0 ? (
        <View testID="orch-tasks-group-attention" style={{ gap: 6 }}>
          <Text
            style={{
              color: theme.colors.foreground,
              fontSize: fontBase,
              fontWeight: "700",
            }}
          >
            {tKey(locale, "tasks.groupAttention", {
              count: groups.attention.length,
            })}
          </Text>
          {groups.attention.map(renderCard)}
        </View>
      ) : null}

      {groups.active.length > 0 ? (
        <View testID="orch-tasks-group-active" style={{ gap: 6 }}>
          <Text
            style={{
              color: theme.colors.foreground,
              fontSize: fontBase,
              fontWeight: "700",
            }}
          >
            {tKey(locale, "tasks.groupActive", { count: groups.active.length })}
          </Text>
          {groups.active.map(renderCard)}
        </View>
      ) : null}

      {waitingTasks.length > 0 ? (
        <View testID="orch-tasks-group-waiting" style={{ gap: 6 }}>
          <Text
            style={{
              color: theme.colors.foreground,
              fontSize: fontBase,
              fontWeight: "700",
            }}
          >
            {tKey(locale, "tasks.groupWaiting", { count: waitingTasks.length })}
          </Text>
          {waitingTasks.map(renderCard)}
        </View>
      ) : null}

      {groups.queued.length > 0 ? (
        <View testID="orch-tasks-group-queued" style={{ gap: 6 }}>
          <Text
            style={{
              color: theme.colors.foreground,
              fontSize: fontBase,
              fontWeight: "700",
            }}
          >
            {tKey(locale, "tasks.groupQueued", { count: groups.queued.length })}
          </Text>
          {groups.queued.map(renderCard)}
        </View>
      ) : null}

      {groups.completed.length > 0 ? (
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
                color: theme.colors.foregroundMuted,
                fontSize: fontBase,
                fontWeight: "700",
              }}
            >
              {`${completedOpen ? "▾" : "▸"} ${completedLabel}`}
            </Text>
          </Pressable>
          {completedOpen ? groups.completed.map(renderCard) : null}
        </View>
      ) : null}

      {renderRecentClosedRuns(recentClosedRuns)}
    </View>
  );
}

export default TasksView;
