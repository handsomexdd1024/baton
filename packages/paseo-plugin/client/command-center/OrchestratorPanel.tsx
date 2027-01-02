import { useRef, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { useQueryClient } from "@tanstack/react-query";
import {
  useTranslation,
  type PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import type {
  CaptainCardSummary,
  OrchestratorPanelParams,
  OrchestratorTabId,
} from "../../shared/ui-contracts.js";
import { toSelectableEscalatorMode } from "../../shared/ui-contracts.js";
import { RUNS_SCREEN_ID, TEAMS_SCREEN_ID } from "../chrome/SidebarEntry.js";
import { useOrchestratorState } from "../hooks/useOrchestratorState.js";
import { messages } from "../i18n.js";
import { catalogKey, resolveServerId, type CatalogHostLike } from "../query-keys.js";
import { resolveReadableTextOnSurface } from "../ui-kit.js";
import { ActivityView } from "./ActivityView.js";
import { CompactTeamHeader } from "./CompactTeamHeader.js";
import { DeliverView } from "./DeliverView.js";
import { LaunchWizardCard } from "./LaunchWizardCard.js";
import { MembersView } from "./MembersView.js";
import { NextActionBanner } from "./NextActionBanner.js";
import { TasksView } from "./TasksView.js";

const NARROW_TAB_BREAKPOINT = 420;

/**
 * Unified Orchestrator Command Center panel.
 *
 * - Empty state (no active Run): renders `LaunchWizardCard`
 * - Active run state: renders `CompactTeamHeader` + `NextActionBanner` +
 *   dynamic Tab bar (`Tasks` / `Members` / [`Deliver`] / `Activity`)
 */
export function OrchestratorPanel({
  theme,
  layout,
  workspaceId,
  params,
  revision,
  openScreen,
  navigation,
}: PluginWorkspacePanelProps<OrchestratorPanelParams>) {
  const { t } = useTranslation(messages);
  const queryClient = useQueryClient();
  const compact = layout.compact;

  const activeRunCaptainIdRef = useRef<string | null>(null);
  const [containerWidth, setContainerWidth] = useState<number | null>(null);
  const [focusedTaskRole, setFocusedTaskRole] = useState<string | null>(null);
  const [focusedTaskId, setFocusedTaskId] = useState<string | null>(null);
  const [highlightedMemberRole, setHighlightedMemberRole] = useState<string | null>(null);

  const handleOpenCaptain = () => {
    const captainAgentId = activeRunCaptainIdRef.current;
    if (!captainAgentId || !navigation) return;
    navigation.openAgent({ agentId: captainAgentId });
  };

  const state = useOrchestratorState({
    workspaceId,
    compact,
    params,
    revision,
    onOpenCaptain: navigation ? handleOpenCaptain : undefined,
  });
  const { vm } = state;
  activeRunCaptainIdRef.current = vm.activeRun?.captainAgentId ?? null;

  const handleOpenGlobalTeams = () => {
    openScreen({ screenId: TEAMS_SCREEN_ID });
  };

  const handleOpenClosedRun = (runId: string) => {
    openScreen({ screenId: RUNS_SCREEN_ID, params: { runId } });
  };

  const readCachedHosts = (): readonly CatalogHostLike[] => {
    if (typeof queryClient?.getQueryData !== "function") return [];
    const data = queryClient.getQueryData(catalogKey()) as
      | { hosts?: readonly CatalogHostLike[] }
      | undefined;
    return Array.isArray(data?.hosts) ? data.hosts : [];
  };

  const handleOpenSession = (agentId: string, hostId: string) => {
    if (!navigation) return;
    const serverId = resolveServerId(hostId, readCachedHosts());
    navigation.openAgent({
      agentId,
      ...(serverId ? { serverId } : {}),
    });
  };

  const findTaskRole = (taskId: string): string | null => {
    const allTasks = [
      ...vm.taskGroups.attention,
      ...vm.taskGroups.active,
      ...(vm.taskGroups.waiting ?? []),
      ...vm.taskGroups.queued,
      ...vm.taskGroups.completed,
    ];
    return allTasks.find((task) => task.id === taskId)?.role ?? null;
  };

  const showDeliverTab = vm.showDeliverTab ?? !vm.deliverState.hiddenInL1;
  const isNarrowTabBar =
    compact || (containerWidth !== null && containerWidth < NARROW_TAB_BREAKPOINT);

  const tabs: ReadonlyArray<{
    readonly id: OrchestratorTabId;
    readonly icon: string;
    readonly label: string;
    readonly testID: string;
    readonly badge: number;
  }> = [
    {
      id: "tasks",
      icon: "☐",
      label: t("header.tabTasks"),
      testID: "orch-tab-tasks",
      badge: vm.badges.tasksAttentionCount,
    },
    {
      id: "members",
      icon: "◎",
      label: t("header.tabMembers"),
      testID: "orch-tab-members",
      badge: vm.badges.membersAttentionCount ?? 0,
    },
    ...(showDeliverTab
      ? [
          {
            id: "deliver" as const,
            icon: "⇅",
            label: t("header.tabDeliver"),
            testID: "orch-tab-deliver",
            badge: vm.badges.deliverReadyCount,
          },
        ]
      : []),
    {
      id: "activity",
      icon: "≡",
      label: t("header.tabActivity"),
      testID: "orch-tab-activity",
      badge: vm.badges.unreadErrorCount,
    },
  ];

  const effectiveTab: OrchestratorTabId =
    vm.activeTab === "deliver" && !showDeliverTab ? "tasks" : vm.activeTab;

  const captainSummary: CaptainCardSummary | null =
    vm.captainSummary ??
    (vm.activeRun
      ? {
          agentId: vm.activeRun.captainAgentId,
          hostId: "local",
          hostLabel: "local",
          wakePaused: vm.activeRun.captainWakePaused,
        }
      : null);

  const tabAccentText = resolveReadableTextOnSurface(theme.colors.accent, theme.colors.surface0);
  const tabBadgeAccentText = resolveReadableTextOnSurface(theme.colors.accent, theme.colors.surface2);
  const tabMutedText = resolveReadableTextOnSurface(theme.colors.foregroundMuted, theme.colors.surface0);
  const tabBadgeMutedText = resolveReadableTextOnSurface(theme.colors.foregroundMuted, theme.colors.surface2);
  const dangerOnSurface2 = resolveReadableTextOnSurface(theme.colors.statusDanger, theme.colors.surface2);

  return (
    <View
      testID="orch-panel-root"
      accessibilityRole="summary"
      accessibilityLabel={t("header.panelLabel")}
      onLayout={(event) => {
        const nextWidth = event?.nativeEvent?.layout?.width;
        if (typeof nextWidth === "number" && Number.isFinite(nextWidth) && nextWidth > 0) {
          setContainerWidth(nextWidth);
        }
      }}
      style={{
        flex: 1,
        backgroundColor: theme.colors.surface0,
      }}
    >
      {state.liveSubscriber}

      <ScrollView
        style={{ flex: 1 }}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{
          padding: compact ? 10 : 14,
          gap: compact ? 10 : 12,
        }}
      >
        {vm.loading && !vm.activeRun ? (
          <View
            testID="orch-panel-loading"
            style={{
              paddingVertical: 24,
              alignItems: "center",
              justifyContent: "center",
              gap: 8,
            }}
          >
            <ActivityIndicator size="small" color={theme.colors.accent} />
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }}>
              {t("common.loading")}
            </Text>
          </View>
        ) : !vm.activeRun ? (
          <LaunchWizardCard
            theme={theme}
            layout={layout}
            teams={vm.availableTeams}
            profiles={vm.availableProfiles}
            workspaceId={vm.workspaceId}
            standbyCaptain={vm.standbyCaptain ?? null}
            initialTeamId={vm.workspaceTeam?.logicalTeamId}
            initialMode={vm.workspaceTeam?.defaultMode}
            workspaceReviewPolicyOverrides={state.workspaceReviewPolicyOverrides}
            workspaceRepoSkills={state.workspaceRepoSkills}
            workspaceRoleSkillOverrides={state.workspaceRoleSkillOverrides}
            recentClosedRuns={vm.recentClosedRuns}
            launching={state.launching}
            errorMessage={state.actionError?.scope === "wizard" ? state.actionError.message : null}
            onLaunch={async (input) => {
              const agentId = await state.startCaptain(input);
              if (agentId && navigation) {
                navigation.openAgent({ agentId });
              }
            }}
            onSaveWorkspaceReviewPolicyOverride={state.saveWorkspaceReviewPolicyOverride}
            onSaveWorkspaceRoleSkillOverride={state.saveWorkspaceRoleSkillOverride}
            onOpenStandbyCaptain={
              navigation
                ? (agentId) => {
                    navigation.openAgent({ agentId });
                  }
                : undefined
            }
            onOpenGlobalTeams={handleOpenGlobalTeams}
            onOpenClosedRun={handleOpenClosedRun}
          />
        ) : (
          <>
            <CompactTeamHeader
              theme={theme}
              layout={layout}
              activeRun={vm.activeRun}
              controlBusy={state.controlBusy}
              onOpenCaptain={navigation ? handleOpenCaptain : undefined}
              onPauseRun={state.pauseRun}
              onCloseRun={state.closeRun}
              onResumeCaptainWake={state.resumeCaptainWake}
              onSetGate={state.setRunGate}
              onSetReviewPolicy={state.setReviewPolicy}
              onReassignTask={state.reassignTask}
              failedReviewTasks={vm.taskGroups.attention
                .filter((task) => task.kind === "review")
                .map((task) => ({
                  id: task.id,
                  title: task.title,
                  role: task.role,
                  reviewScope: task.reviewScope,
                }))}
              activeTaskCount={
                vm.taskGroups.active.length +
                vm.taskGroups.attention.length +
                (vm.taskGroups.waiting?.length ?? 0) +
                vm.taskGroups.queued.length
              }
              aheadCommits={vm.deliverState.aheadCommits}
            />

            <NextActionBanner
              theme={theme}
              layout={layout}
              descriptor={vm.nextAction}
              locale={vm.locale}
              busy={state.delivering || state.launching || state.controlBusy}
              brief={
                vm.activeRun.brief ??
                (vm.activeRun.briefTitle || vm.activeRun.briefGoal
                  ? {
                      title: vm.activeRun.briefTitle ?? "",
                      goal: vm.activeRun.briefGoal ?? "",
                      acceptance: [],
                      risks: [],
                    }
                  : null)
              }
              onOpenCaptain={navigation ? handleOpenCaptain : undefined}
              onPrimaryAction={
                vm.nextAction.primaryCta
                  ? () => state.executeNextAction(vm.nextAction.primaryCta!.action)
                  : undefined
              }
              onSwitchToAutoGate={
                vm.activeRun.mode !== "delegation" &&
                vm.activeRun.gate !== "auto" &&
                (vm.nextAction.kind === "confirm_brief" ||
                  vm.nextAction.kind === "approve_gate")
                  ? () => state.setRunGate("auto", "ui_banner_switch_auto")
                  : undefined
              }
            />

            {state.actionError?.scope === "header" ? (
              <View
                testID="orch-header-error-banner"
                accessibilityRole="alert"
                style={{
                  padding: compact ? 10 : 12,
                  borderWidth: 1,
                  borderColor: theme.colors.statusDanger,
                  backgroundColor: theme.colors.surface2,
                  borderRadius: 8,
                  gap: 6,
                }}
              >
                <View style={{ flex: 1, gap: 4 }}>
                  <Text
                    selectable
                    style={{
                      color: dangerOnSurface2,
                      fontSize: theme.fontSize?.base ?? 14,
                      fontWeight: "600",
                    }}
                  >
                    {state.actionError.message}
                  </Text>
                  {state.actionError.hint ? (
                    <Text
                      selectable
                      style={{
                        color: resolveReadableTextOnSurface(
                          theme.colors.foregroundMuted,
                          theme.colors.surface2,
                          { fallback: theme.colors.foreground },
                        ),
                        fontSize: theme.fontSize?.sm ?? 12,
                      }}
                    >
                      {state.actionError.hint}
                    </Text>
                  ) : null}
                </View>
                <Pressable
                  testID="orch-header-error-dismiss"
                  accessibilityRole="button"
                  accessibilityLabel={t("common.dismiss")}
                  onPress={state.clearActionError}
                  style={{
                    minHeight: 44,
                    alignSelf: compact ? "stretch" : "flex-end",
                    justifyContent: "center",
                    alignItems: "center",
                    paddingHorizontal: 12,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface1,
                  }}
                >
                  <Text
                    style={{
                      color: theme.colors.foreground,
                      fontSize: theme.fontSize?.sm ?? 12,
                      fontWeight: "600",
                    }}
                  >
                    {t("common.dismiss")}
                  </Text>
                </Pressable>
              </View>
            ) : null}

            {/* Dynamic 3- or 4-Tab segmented bar */}
            <View
              testID="orch-tab-bar"
              role="tablist"
              accessibilityRole="tablist"
              style={{
                flexDirection: "row",
                alignItems: "center",
                borderBottomWidth: 1,
                borderBottomColor: theme.colors.border,
                gap: isNarrowTabBar ? 2 : 8,
              }}
            >
              {tabs.map((tab) => {
                const selected = effectiveTab === tab.id;
                return (
                  <Pressable
                    key={tab.id}
                    testID={tab.testID}
                    accessibilityRole="tab"
                    accessibilityLabel={tab.label}
                    accessibilityState={{ selected, disabled: false }}
                    aria-selected={selected}
                    onPress={() => state.setActiveTab(tab.id)}
                    style={{
                      flex: 1,
                      minWidth: 0,
                      minHeight: 44,
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "center",
                      paddingHorizontal: isNarrowTabBar ? 4 : 8,
                      gap: isNarrowTabBar ? 4 : 6,
                      borderBottomWidth: 2,
                      borderBottomColor: selected ? tabAccentText : "transparent",
                    }}
                  >
                    <Text
                      numberOfLines={1}
                      style={{
                        color: selected ? tabAccentText : tabMutedText,
                        fontSize: isNarrowTabBar
                          ? (theme.fontSize?.sm ?? 12)
                          : (theme.fontSize?.base ?? 14),
                        fontWeight: selected ? "700" : "500",
                        flexShrink: 1,
                      }}
                    >
                      {isNarrowTabBar ? tab.label : `${tab.icon} ${tab.label}`}
                    </Text>
                    {tab.badge > 0 ? (
                      <View
                        testID={`${tab.testID}-badge`}
                        style={{
                          minWidth: 18,
                          alignItems: "center",
                          paddingHorizontal: isNarrowTabBar ? 4 : 6,
                          paddingVertical: 1,
                          borderRadius: 999,
                          backgroundColor: theme.colors.surface2,
                          borderWidth: 1,
                          borderColor: selected ? tabBadgeAccentText : theme.colors.border,
                        }}
                      >
                        <Text
                          numberOfLines={1}
                          style={{
                            color: selected ? tabBadgeAccentText : tabBadgeMutedText,
                            fontSize: theme.fontSize?.sm ?? 12,
                            fontWeight: "600",
                          }}
                        >
                          {String(tab.badge)}
                        </Text>
                      </View>
                    ) : null}
                  </Pressable>
                );
              })}
            </View>

            {effectiveTab === "tasks" ? (
              <TasksView
                theme={theme}
                compact={compact}
                locale={vm.locale}
                runId={vm.activeRun.runId}
                mode={toSelectableEscalatorMode(vm.activeRun.mode)}
                groups={vm.taskGroups}
                recentClosedRuns={vm.recentClosedRuns}
                pendingApprovals={vm.activeRun.pendingApprovals}
                pendingTaskId={state.pendingTaskId}
                focusedRole={focusedTaskRole}
                focusedTaskId={focusedTaskId}
                actionError={state.actionError?.scope === "tasks" ? state.actionError : null}
                onDismissActionError={state.clearActionError}
                onOpenClosedRun={handleOpenClosedRun}
                onFocusMember={(role) => {
                  setHighlightedMemberRole(role);
                  state.setActiveTab("members");
                }}
                onClearFocusedRole={() => setFocusedTaskRole(null)}
                onClearFocusedTask={() => setFocusedTaskId(null)}
                onApproveTaskPlan={state.approveTaskPlan}
                onResolveApproval={state.resolvePendingApproval}
                onRetryTask={async (taskId) => {
                  await state.retryTask(taskId);
                }}
                onReassignTask={state.reassignTask}
                roleOptions={state.roleOptions}
                onCancelTask={state.cancelTask}
                onInspectActivityForTask={state.inspectActivityForTask}
              />
            ) : effectiveTab === "members" ? (
              <MembersView
                theme={theme}
                compact={compact}
                locale={vm.locale}
                runId={vm.activeRun.runId}
                captain={captainSummary}
                groups={vm.memberGroups ?? { active: [], retired: [] }}
                focusedRole={highlightedMemberRole}
                pendingRole={null}
                actionError={state.actionError?.scope === "members" ? state.actionError : null}
                onDismissActionError={state.clearActionError}
                onClearFocusedRole={() => setHighlightedMemberRole(null)}
                onOpenSession={navigation ? handleOpenSession : undefined}
                onJumpToTask={(taskId) => {
                  setFocusedTaskRole(null);
                  setFocusedTaskId(taskId);
                  state.setActiveTab("tasks");
                }}
                onFilterTasksByRole={(role) => {
                  setFocusedTaskId(null);
                  setFocusedTaskRole(role);
                  state.setActiveTab("tasks");
                }}
                onResumeCaptainWake={state.resumeCaptainWake}
              />
            ) : effectiveTab === "deliver" ? (
              <DeliverView
                theme={theme}
                compact={compact}
                locale={vm.locale}
                runId={vm.activeRun.runId}
                runStatus={vm.activeRun.status}
                workspaceDirty={vm.workspaceDirty}
                state={vm.deliverState}
                pendingItemId={state.pendingMergeItemId}
                delivering={state.delivering}
                onRetryMergeItem={state.retryMergeItem}
                onResolveConflictWithIntegrator={state.resolveConflictWithIntegrator}
                onDeliverToTargetBranch={state.deliverToTargetBranch}
              />
            ) : (
              <ActivityView
                theme={theme}
                compact={compact}
                locale={vm.locale}
                runId={vm.activeRun.runId}
                focusedTaskId={state.focusedTaskId}
                filter={vm.activityState.filter}
                items={vm.activityState.items}
                onChangeFilter={state.setActivityFilter}
                onClearTaskFocus={state.clearTaskFocus}
                onReadNote={state.readNote}
              />
            )}
          </>
        )}
      </ScrollView>
    </View>
  );
}

export default OrchestratorPanel;
