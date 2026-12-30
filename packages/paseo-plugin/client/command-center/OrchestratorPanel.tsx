import { useRef } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import {
  useTranslation,
  type PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import type {
  OrchestratorPanelParams,
  OrchestratorTabId,
} from "../../shared/ui-contracts.js";
import { toSelectableEscalatorMode } from "../../shared/ui-contracts.js";
import { TEAMS_SCREEN_ID } from "../chrome/SidebarEntry.js";
import { useOrchestratorState } from "../hooks/useOrchestratorState.js";
import { messages } from "../i18n.js";
import { resolveReadableTextOnSurface } from "../ui-kit.js";
import { ActivityView } from "./ActivityView.js";
import { CompactTeamHeader } from "./CompactTeamHeader.js";
import { DeliverView } from "./DeliverView.js";
import { LaunchWizardCard } from "./LaunchWizardCard.js";
import { NextActionBanner } from "./NextActionBanner.js";
import { TasksView } from "./TasksView.js";

/**
 * Unified 5-in-1 Orchestrator Command Center panel.
 *
 * - Empty state (no active Run): renders `LaunchWizardCard`
 * - Active run state: renders `CompactTeamHeader` + `NextActionBanner` + 3-Tab router
 *   (`Tasks` / `Deliver` / `Activity`)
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
  const compact = layout.compact;

  const activeRunCaptainIdRef = useRef<string | null>(null);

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

  const tabs: ReadonlyArray<{
    readonly id: OrchestratorTabId;
    readonly label: string;
    readonly testID: string;
    readonly badge: number;
    readonly disabled: boolean;
  }> = [
    {
      id: "tasks",
      label: t("header.tabTasks"),
      testID: "orch-tab-tasks",
      badge: vm.badges.tasksAttentionCount,
      disabled: false,
    },
    {
      id: "deliver",
      label: t("header.tabDeliver"),
      testID: "orch-tab-deliver",
      badge: vm.badges.deliverReadyCount,
      disabled: vm.deliverState.hiddenInL1,
    },
    {
      id: "activity",
      label: t("header.tabActivity"),
      testID: "orch-tab-activity",
      badge: vm.badges.unreadErrorCount,
      disabled: false,
    },
  ];

  const effectiveTab: OrchestratorTabId =
    vm.activeTab === "deliver" && vm.deliverState.hiddenInL1 ? "tasks" : vm.activeTab;
  const tabAccentText = resolveReadableTextOnSurface(theme.colors.accent, theme.colors.surface0);
  const tabBadgeAccentText = resolveReadableTextOnSurface(theme.colors.accent, theme.colors.surface2);
  const dangerOnSurface2 = resolveReadableTextOnSurface(theme.colors.statusDanger, theme.colors.surface2);

  return (
    <View
      testID="orch-panel-root"
      accessibilityRole="summary"
      accessibilityLabel={t("header.panelLabel")}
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
            standbyCaptain={vm.standbyCaptain ?? null}
            initialTeamId={vm.workspaceTeam?.logicalTeamId}
            initialMode={vm.workspaceTeam?.defaultMode}
            recentClosedRuns={vm.recentClosedRuns}
            launching={state.launching}
            errorMessage={state.actionError?.scope === "wizard" ? state.actionError.message : null}
            onLaunch={async (input) => {
              const agentId = await state.startCaptain(input);
              if (agentId && navigation) {
                navigation.openAgent({ agentId });
              }
            }}
            onOpenStandbyCaptain={
              navigation
                ? (agentId) => {
                    navigation.openAgent({ agentId });
                  }
                : undefined
            }
            onOpenGlobalTeams={handleOpenGlobalTeams}
          />
        ) : (
          <>
            <CompactTeamHeader
              theme={theme}
              layout={layout}
              activeRun={vm.activeRun}
              workspaceTeam={vm.workspaceTeam}
              availableTeams={vm.availableTeams}
              availableProfiles={vm.availableProfiles}
              occConflictDetected={vm.occConflictDetected}
              saving={state.savingBinding}
              onRebindRoleProfile={state.rebindRoleProfile}
              onReloadWorkspaceTeam={state.reloadWorkspaceTeam}
              onOpenCaptain={navigation ? handleOpenCaptain : undefined}
            />

            <NextActionBanner
              theme={theme}
              layout={layout}
              descriptor={vm.nextAction}
              locale={vm.locale}
              busy={state.delivering || state.launching}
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
                      style={{
                        color: theme.colors.foregroundMuted,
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

            {/* 3-Tab segmented bar */}
            <View
              testID="orch-tab-bar"
              role="tablist"
              accessibilityRole="tablist"
              style={{
                flexDirection: "row",
                alignItems: "center",
                borderBottomWidth: 1,
                borderBottomColor: theme.colors.border,
                gap: compact ? 4 : 8,
              }}
            >
              {tabs.map((tab) => {
                const selected = effectiveTab === tab.id;
                return (
                  <Pressable
                    key={tab.id}
                    testID={tab.testID}
                    accessibilityRole="tab"
                    accessibilityLabel={
                      tab.disabled
                        ? `${tab.label} — ${t("header.tabDeliverDisabledHint")}`
                        : tab.label
                    }
                    accessibilityState={{ selected, disabled: tab.disabled }}
                    aria-selected={selected}
                    disabled={tab.disabled}
                    onPress={() => state.setActiveTab(tab.id)}
                    style={{
                      flex: 1,
                      minHeight: 44,
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "center",
                      gap: 6,
                      borderBottomWidth: 2,
                      borderBottomColor: selected ? tabAccentText : "transparent",
                      opacity: tab.disabled ? 0.45 : 1,
                    }}
                  >
                    <Text
                      numberOfLines={1}
                      style={{
                        color: selected ? tabAccentText : theme.colors.foregroundMuted,
                        fontSize: theme.fontSize?.base ?? 14,
                        fontWeight: selected ? "700" : "500",
                      }}
                    >
                      {tab.label}
                    </Text>
                    {tab.badge > 0 ? (
                      <View
                        style={{
                          paddingHorizontal: 6,
                          paddingVertical: 1,
                          borderRadius: 999,
                          backgroundColor: theme.colors.surface2,
                          borderWidth: 1,
                          borderColor: selected ? tabBadgeAccentText : theme.colors.border,
                        }}
                      >
                        <Text
                          style={{
                            color: selected ? tabBadgeAccentText : theme.colors.foregroundMuted,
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
                actionError={state.actionError?.scope === "tasks" ? state.actionError : null}
                onApproveTaskPlan={state.approveTaskPlan}
                onResolveApproval={state.resolvePendingApproval}
                onRetryOrUpgradeTask={state.retryOrUpgradeTask}
                onCancelTask={state.cancelTask}
                onInspectActivityForTask={state.inspectActivityForTask}
              />
            ) : effectiveTab === "deliver" ? (
              <DeliverView
                theme={theme}
                compact={compact}
                locale={vm.locale}
                runId={vm.activeRun.runId}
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
