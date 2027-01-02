import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Pressable, Text, View } from "react-native";
import { Modal } from "@getpaseo/plugin/client/ui";
import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import {
  isTerminalRunStatus,
  resolveEffectiveReviewPolicy,
  teamDisplayName,
  teamKey,
  validateReviewPolicyForTopology,
  type ReviewPolicy,
} from "../../shared/contracts.js";
import { orchTeamsReadRpc } from "../../shared/rpc.js";
import { teamsKey } from "../query-keys.js";
import type { CompactTeamHeaderProps } from "../../shared/ui-contracts.js";
import { ConfirmModal } from "../components/ConfirmModal.js";
import { ReviewPolicyEditor } from "./ReviewPolicyEditor.js";
import { messages } from "../i18n.js";
import {
  ActionButton,
  resolveReadableTextOnSurface,
  resolveSolidButtonForeground,
} from "../ui-kit.js";

export type { CompactTeamHeaderProps };

type CompactTeamHeaderViewProps = Pick<
  CompactTeamHeaderProps,
  | "theme"
  | "layout"
  | "activeRun"
  | "controlBusy"
  | "onOpenCaptain"
  | "onPauseRun"
  | "onCloseRun"
  | "onResumeCaptainWake"
  | "onSetGate"
  | "onSetReviewPolicy"
  | "onReassignTask"
  | "failedReviewTasks"
  | "activeTaskCount"
  | "aheadCommits"
>;

/**
 * Compact run header (at most two rows):
 * - Row 1: full run title + overall progress count + top-right [⋯] actions menu.
 * - Row 2: overall progress bar + member summary.
 * Secondary actions (Captain, resume wake, pause, close) live in the [⋯] menu.
 * Paused runs expose their single Resume CTA only in NextActionBanner, never here.
 * Profile rebinding, OCC profile config and tier labels are intentionally absent.
 */
export function CompactTeamHeader({
  theme,
  layout,
  activeRun,
  controlBusy = false,
  onOpenCaptain,
  onPauseRun,
  onCloseRun,
  onResumeCaptainWake,
  onSetGate,
  onSetReviewPolicy,
  onReassignTask,
  failedReviewTasks = [],
  activeTaskCount = 0,
  aheadCommits = 0,
}: CompactTeamHeaderViewProps) {
  const { t } = useTranslation(messages);
  const readTeams = useRpc(orchTeamsReadRpc);
  const teamsQuery = useQuery({
    queryKey: teamsKey(),
    queryFn: () => readTeams({}),
    staleTime: 30_000,
  });
  const compact = layout.compact;
  const [menuOpen, setMenuOpen] = useState(false);
  const [closeConfirmOpen, setCloseConfirmOpen] = useState(false);
  const [closeForceChecked, setCloseForceChecked] = useState(false);
  const [reviewPolicyModalOpen, setReviewPolicyModalOpen] = useState(false);
  const [draftReviewPolicy, setDraftReviewPolicy] = useState<ReviewPolicy | null>(null);
  const [policyError, setPolicyError] = useState<string | null>(null);

  const accentOnSurface2 = resolveReadableTextOnSurface(
    theme.colors.accent,
    theme.colors.surface2,
  );
  const warningSolidFg = resolveSolidButtonForeground(
    theme.colors.statusWarning,
    theme.colors.accentForeground,
  );
  const mutedFg = resolveReadableTextOnSurface(
    theme.colors.foregroundMuted,
    theme.colors.surface1,
  );
  const progressPct =
    activeRun.taskCount > 0
      ? Math.min(
          100,
          Math.round((activeRun.completedTaskCount / activeRun.taskCount) * 100),
        )
      : 0;
  const smallFs = theme.fontSize?.sm ?? 12;
  const baseFs = theme.fontSize?.base ?? 14;
  const normalizedLayout = {
    compact: layout.compact,
    platform:
      (layout as { platform?: "ios" | "android" | "web" }).platform ?? "web",
  } as const;
  const resolveTeamDisplay = (rawName: string): string => {
    const match = (teamsQuery.data?.teams ?? []).find(
      (team) => teamKey(team) === rawName || team.name === rawName,
    );
    return match ? teamDisplayName(match) : rawName;
  };
  const headerDisplayName =
    activeRun.displayName && activeRun.displayName !== activeRun.teamName
      ? activeRun.displayName
      : (resolveTeamDisplay(activeRun.teamName) ?? activeRun.teamName);
  const runIsTerminal = isTerminalRunStatus(activeRun.status);
  const showClose = !runIsTerminal && onCloseRun !== undefined;
  const supportsReviewPolicy =
    !runIsTerminal &&
    (activeRun.mode === "team" || activeRun.mode === "contract") &&
    onSetReviewPolicy !== undefined;
  const topologyRoles = activeRun.teamTopology?.roles ?? [];
  const currentReviewPolicy = resolveEffectiveReviewPolicy(
    activeRun.reviewPolicy ?? activeRun.teamTopology?.reviewPolicy,
    topologyRoles,
  );
  const openReviewPolicyModal = () => {
    setMenuOpen(false);
    setPolicyError(null);
    setDraftReviewPolicy(currentReviewPolicy);
    setReviewPolicyModalOpen(true);
  };
  const openCloseModal = () => {
    setMenuOpen(false);
    const hasRisk =
      activeTaskCount > 0 ||
      aheadCommits > 0 ||
      activeRun.finalReviewStatus === "pending";
    setCloseForceChecked(hasRisk);
    setCloseConfirmOpen(true);
  };

  const menuItems: Array<{
    testID: string;
    label: string;
    onPress: () => void;
  }> = [];
  if (onOpenCaptain) {
    menuItems.push({
      testID: "orch-header-open-captain-btn",
      label: t("header.openCaptainBtn"),
      onPress: () => {
        setMenuOpen(false);
        onOpenCaptain();
      },
    });
  }
  if (activeRun.captainWakePaused && onResumeCaptainWake) {
    menuItems.push({
      testID: "orch-header-resume-wake-btn",
      label: t("header.resumeWakeBtn"),
      onPress: () => {
        setMenuOpen(false);
        void onResumeCaptainWake();
      },
    });
  }
  if (
    !runIsTerminal &&
    activeRun.mode !== "delegation" &&
    activeRun.gate !== "auto" &&
    onSetGate
  ) {
    menuItems.push({
      testID: "orch-header-switch-auto-gate-btn",
      label: t("header.switchToAutoGateBtn"),
      onPress: () => {
        setMenuOpen(false);
        void onSetGate("auto", "ui_header_switch_auto");
      },
    });
  }
  if (supportsReviewPolicy) {
    menuItems.push({
      testID: "orch-header-review-policy-btn",
      label: t("header.reviewPolicyBtn"),
      onPress: openReviewPolicyModal,
    });
  }
  if (activeRun.status === "active" && onPauseRun) {
    menuItems.push({
      testID: "orch-header-pause-btn",
      label: t("header.pauseRunBtn"),
      onPress: () => {
        setMenuOpen(false);
        void onPauseRun();
      },
    });
  }
  if (showClose) {
    menuItems.push({
      testID: "orch-header-close-btn",
      label: t("header.closeRunBtn"),
      onPress: openCloseModal,
    });
  }

  return (
    <View
      testID="orch-compact-team-header"
      style={{
        backgroundColor: theme.colors.surface1,
        borderColor: theme.colors.border,
        borderWidth: 1,
        borderRadius: 10,
        position: "relative",
        zIndex: 20,
        padding: compact ? 10 : 12,
        gap: 8,
      }}
    >
      {/* Row 1: full readable title + overall progress + top-right [⋯] menu */}
      <View
        testID="orch-header-row-1"
        style={{
          flexDirection: "row",
          alignItems: "flex-start",
          gap: 8,
        }}
      >
        <Text
          testID="orch-header-display-name"
          selectable
          style={{
            flex: 1,
            minWidth: 0,
            color: theme.colors.foreground,
            fontSize: baseFs,
            lineHeight: Math.round(baseFs * 1.35),
            fontWeight: "700",
          }}
        >
          {headerDisplayName}
        </Text>
        <Text
          testID="orch-header-progress-count"
          style={{
            color: accentOnSurface2,
            fontSize: smallFs,
            lineHeight: Math.round(smallFs * 1.35),
            fontWeight: "700",
            flexShrink: 0,
          }}
        >
          {t("header.taskSummary", {
            done: activeRun.completedTaskCount,
            total: activeRun.taskCount,
          })}
        </Text>
        <Pressable
          testID="orch-header-more-btn"
          accessibilityRole="button"
          accessibilityLabel={t("header.moreActionsBtn" as never)}
          accessibilityState={{ expanded: menuOpen, disabled: controlBusy }}
          onPress={() => setMenuOpen((open) => !open)}
          style={({ pressed }) => ({
                width: 44,
                height: 44,
            borderRadius: 8,
            backgroundColor: theme.colors.surface2,
            alignItems: "center",
            justifyContent: "center",
            flexShrink: 0,
            opacity: pressed ? 0.8 : 1,
          })}
        >
          <Text
            style={{
              color: theme.colors.foreground,
              fontSize: 18,
              lineHeight: 20,
              fontWeight: "700",
            }}
          >
            ⋯
          </Text>
        </Pressable>
      </View>

      {/* Row 2: overall progress bar + member summary */}
      <View
        testID="orch-header-row-2"
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          minHeight: 18,
        }}
      >
        <View
          testID="orch-header-progress-bar"
          accessibilityLabel={t("header.taskSummary", {
            done: activeRun.completedTaskCount,
            total: activeRun.taskCount,
          })}
          style={{
            flex: 1,
            minWidth: 36,
            height: 6,
            borderRadius: 3,
            backgroundColor: theme.colors.surface2,
            overflow: "hidden",
          }}
        >
          <View
            style={{
              width: `${progressPct}%`,
              height: 6,
              borderRadius: 3,
              backgroundColor:
                activeRun.status === "paused"
                  ? theme.colors.statusWarning
                  : runIsTerminal
                    ? theme.colors.foregroundMuted
                    : theme.colors.accent,
            }}
          />
        </View>
        <Text
          testID="orch-header-members-summary"
          numberOfLines={1}
          style={{
            color: mutedFg,
            fontSize: smallFs,
            fontWeight: "500",
            flexShrink: 0,
          }}
        >
          {t("header.memberSummary", {
            active: activeRun.activeMemberCount,
            total: activeRun.memberCount,
          })}
        </Text>
        {(activeRun.waitingTaskCount ?? 0) > 0 ? (
          <Text
            testID="orch-header-waiting-summary"
            numberOfLines={1}
            style={{
              color: mutedFg,
              fontSize: smallFs,
              fontWeight: "500",
              flexShrink: 0,
            }}
          >
            {t("tasks.groupWaiting", { count: activeRun.waitingTaskCount ?? 0 })}
          </Text>
        ) : null}
      </View>

      {!runIsTerminal && failedReviewTasks.length > 0 && (supportsReviewPolicy || showClose) ? (
        <View
          testID="orch-header-review-blocked-strip"
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            gap: 6,
            paddingTop: 2,
          }}
        >
          {supportsReviewPolicy ? (
            <ActionButton
              theme={theme}
              layout={normalizedLayout}
              testID="orch-header-review-blocked-policy-btn"
              label={t("header.reviewPolicyBtn")}
              variant="secondary"
              disabled={controlBusy}
              onPress={openReviewPolicyModal}
            />
          ) : null}
          {showClose ? (
            <ActionButton
              theme={theme}
              layout={normalizedLayout}
              testID="orch-header-review-blocked-close-btn"
              label={t("header.closeRunBtn")}
              variant="danger"
              disabled={controlBusy}
              onPress={openCloseModal}
            />
          ) : null}
        </View>
      ) : null}

      {/* Secondary actions menu anchored to the top-right [⋯] button (no extra row) */}
      {menuOpen ? (
        <View
          testID="orch-header-more-menu"
          style={{
            position: "absolute",
            top: compact ? 42 : 44,
            right: compact ? 8 : 10,
            minWidth: 168,
            padding: 6,
            gap: 4,
            borderRadius: 10,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface0,
            zIndex: 20,
            elevation: 6,
          }}
        >
          {menuItems.map((item) => (
            <Pressable
              key={item.testID}
              testID={item.testID}
              accessibilityRole="button"
              accessibilityLabel={item.label}
              accessibilityState={{ disabled: controlBusy }}
              disabled={controlBusy}
              onPress={item.onPress}
              style={({ pressed }) => ({
                minHeight: 44,
                paddingHorizontal: 10,
                paddingVertical: 8,
                borderRadius: 8,
                backgroundColor: theme.colors.surface1,
                justifyContent: "center",
                opacity: controlBusy ? 0.5 : pressed ? 0.8 : 1,
              })}
            >
              <Text
                style={{
                  color:
                    item.testID === "orch-header-close-btn"
                      ? resolveReadableTextOnSurface(
                          theme.colors.statusDanger,
                          theme.colors.surface1,
                        )
                      : item.testID === "orch-header-resume-wake-btn"
                        ? warningSolidFg
                        : theme.colors.foreground,
                  fontSize: baseFs,
                  fontWeight: "600",
                }}
              >
                {item.label}
              </Text>
            </Pressable>
          ))}
        </View>
      ) : null}

      {onCloseRun && closeConfirmOpen ? (
        <ConfirmModal
          theme={theme}
          layout={{
            compact: layout.compact,
            platform:
              (layout as { platform?: "ios" | "android" | "web" }).platform ??
              "web",
          }}
          open={true}
          title={
            closeForceChecked
              ? t("header.forceCloseRunConfirmTitle")
              : t("header.closeRunConfirmTitle")
          }
          message={
            closeForceChecked
              ? t("header.forceCloseRunConfirmMessage", {
                  mode:
                    activeRun.mode === "team"
                      ? t("teamWorkbench.modeLabelTeam")
                      : t("teamWorkbench.modeLabelContract"),
                })
              : t("header.closeRunConfirmMessage")
          }
          detailLines={[
            `${headerDisplayName} (${activeRun.runId})`,
            ...(activeTaskCount > 0
              ? [t("header.closeInFlightWarning", { count: activeTaskCount })]
              : []),
            ...(aheadCommits > 0
              ? [t("header.closeAheadCommitsWarning", { count: aheadCommits })]
              : []),
            ...(activeRun.finalReviewStatus === "pending"
              ? [t("header.forceCloseRunWarningDetail")]
              : []),
            t("header.memberSummary", {
              active: activeRun.activeMemberCount,
              total: activeRun.memberCount,
            }),
          ]}
          extraContent={
            <Pressable
              testID="orch-header-close-force-toggle"
              accessibilityRole="checkbox"
              accessibilityState={{ checked: closeForceChecked }}
              accessibilityLabel={t("header.closeForceCheckbox")}
              onPress={() => setCloseForceChecked((v) => !v)}
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 8,
                minHeight: 40,
                paddingHorizontal: 10,
                paddingVertical: 6,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: closeForceChecked
                  ? theme.colors.statusDanger
                  : theme.colors.border,
                backgroundColor: theme.colors.surface2,
              }}
            >
              <View
                style={{
                  width: 18,
                  height: 18,
                  borderRadius: 4,
                  borderWidth: 1.5,
                  borderColor: closeForceChecked
                    ? theme.colors.statusDanger
                    : theme.colors.border,
                  backgroundColor: closeForceChecked
                    ? theme.colors.statusDanger
                    : "transparent",
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                {closeForceChecked ? (
                  <Text
                    style={{
                      color: resolveSolidButtonForeground(theme.colors.statusDanger),
                      fontSize: 11,
                      fontWeight: "700",
                    }}
                  >
                    ✓
                  </Text>
                ) : null}
              </View>
              <Text
                style={{
                  color: theme.colors.foreground,
                  fontSize: smallFs,
                  fontWeight: "600",
                  flex: 1,
                }}
              >
                {t("header.closeForceCheckbox")}
              </Text>
            </Pressable>
          }
          confirmLabel={
            closeForceChecked
              ? t("header.forceCloseRunConfirmBtn")
              : t("header.closeRunConfirmBtn")
          }
          cancelLabel={t("common.cancel")}
          tone="danger"
          busy={controlBusy}
          testID="orch-header-close-confirm-modal"
          confirmTestID="orch-header-close-confirm-btn"
          cancelTestID="orch-header-close-cancel-btn"
          onCancel={() => setCloseConfirmOpen(false)}
          onConfirm={async () => {
            try {
              await onCloseRun({ force: closeForceChecked });
            } finally {
              setCloseConfirmOpen(false);
            }
          }}
        />
      ) : null}

      {supportsReviewPolicy && reviewPolicyModalOpen && draftReviewPolicy ? (
        <Modal
          title={t("header.reviewPolicyModalTitle")}
          open={true}
          onOpenChange={(nextOpen) => {
            if (!nextOpen && !controlBusy) {
              setReviewPolicyModalOpen(false);
            }
          }}
        >
          <Modal.Content contentContainerStyle={{ gap: 12, padding: compact ? 16 : 20 }}>
            <View testID="orch-review-policy-modal" style={{ gap: 12 }}>
              <ReviewPolicyEditor
                theme={theme}
                layout={normalizedLayout}
                roles={topologyRoles}
                value={draftReviewPolicy}
                modeScope={activeRun.mode === "team" ? "team" : "contract"}
                testIDPrefix="orch-run-review-policy"
                onChange={(next) => {
                  setDraftReviewPolicy(next);
                  setPolicyError(null);
                }}
              />
              {policyError ? (
                <Text
                  testID="orch-review-policy-error"
                  accessibilityRole="alert"
                  style={{
                    color: resolveReadableTextOnSurface(
                      theme.colors.statusDanger,
                      theme.colors.surface0,
                    ),
                    fontSize: smallFs,
                    fontWeight: "600",
                  }}
                >
                  {policyError}
                </Text>
              ) : null}
              {failedReviewTasks.length > 0 && onReassignTask ? (
                <View
                  testID="orch-review-policy-quick-reassign"
                  style={{
                    gap: 6,
                    paddingTop: 8,
                    borderTopWidth: 1,
                    borderTopColor: theme.colors.border,
                  }}
                >
                  <Text
                    style={{
                      color: theme.colors.foreground,
                      fontSize: smallFs,
                      fontWeight: "600",
                    }}
                  >
                    {t("header.reviewPolicyQuickReassignTitle")}
                  </Text>
                  {failedReviewTasks.map((task) => {
                    const gateAllowed =
                      activeRun.mode === "team"
                        ? draftReviewPolicy.l2.finalReview.allowedRoles
                        : task.reviewScope === "delivery"
                          ? draftReviewPolicy.l3.finalReview.allowedRoles
                          : draftReviewPolicy.l3.sliceReview.allowedRoles;
                    const candidates = gateAllowed.filter((r) => r !== task.role);
                    return (
                      <View key={task.id} style={{ gap: 4 }}>
                        <Text
                          numberOfLines={1}
                          style={{
                            color: mutedFg,
                            fontSize: smallFs,
                          }}
                        >
                          {task.title}
                        </Text>
                        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                          {candidates.map((roleId) => (
                            <ActionButton
                              key={`${task.id}-${roleId}`}
                              theme={theme}
                              layout={normalizedLayout}
                              testID={`orch-review-policy-reassign-${task.id}-${roleId}`}
                              label={t("header.reviewPolicyReassignTo", { role: roleId })}
                              variant="secondary"
                              disabled={controlBusy}
                              onPress={async () => {
                                await onReassignTask(task.id, roleId);
                                setReviewPolicyModalOpen(false);
                              }}
                            />
                          ))}
                        </View>
                      </View>
                    );
                  })}
                </View>
              ) : null}
              <View
                style={{
                  flexDirection: "row",
                  justifyContent: "flex-end",
                  gap: 8,
                  paddingTop: 4,
                }}
              >
                <ActionButton
                  theme={theme}
                  layout={normalizedLayout}
                  testID="orch-review-policy-cancel-btn"
                  label={t("common.cancel")}
                  variant="secondary"
                  disabled={controlBusy}
                  onPress={() => setReviewPolicyModalOpen(false)}
                />
                <ActionButton
                  theme={theme}
                  layout={normalizedLayout}
                  testID="orch-review-policy-save-btn"
                  label={t("header.reviewPolicySaveBtn")}
                  variant="primary"
                  disabled={
                    controlBusy ||
                    validateReviewPolicyForTopology(
                      draftReviewPolicy,
                      { roles: topologyRoles },
                      { modes: [activeRun.mode === "team" ? "team" : "contract"] },
                    ).length > 0
                  }
                  onPress={async () => {
                    const outcome = await onSetReviewPolicy(
                      draftReviewPolicy,
                      "ui_header_review_policy",
                    );
                    if (outcome && outcome.ok === false) {
                      setPolicyError(
                        outcome.message || t("reviewPolicy.errAllowedRolesEmpty"),
                      );
                      return;
                    }
                    setReviewPolicyModalOpen(false);
                  }}
                />
              </View>
            </View>
          </Modal.Content>
        </Modal>
      ) : null}
    </View>
  );
}

export default CompactTeamHeader;
