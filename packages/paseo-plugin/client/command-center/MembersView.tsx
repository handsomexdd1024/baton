import { useRef, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { useTranslation } from "@getpaseo/plugin/client";
import type {
  MemberCardItem,
  MembersViewProps,
} from "../../shared/ui-contracts.js";
import { messages, tKey } from "../i18n.js";
import {
  formatMemberModel,
  MemberStateNode,
  resolveReadableTextOnSurface,
  resolveSolidButtonForeground,
} from "../ui-kit.js";

/**
 * Command Center Members tab (`MembersView`).
 *
 * - Pinned Captain summary card at the top
 * - Primary group: active & retired-with-open-tasks members in compact 3-row cards
 *   (Row 1: role + tier + MemberStateNode; Row 2: model + instructions + fallback;
 *    Row 3: quick action bar with >= 44px touch targets)
 * - Default-collapsed archived section for pure retired members
 * - Supports highlighting a member card when jumped from TasksView role badges
 */
export function MembersView({
  theme,
  compact,
  locale,
  captain = null,
  groups,
  focusedRole = null,
  pendingRole = null,
  actionError = null,
  onDismissActionError,
  onClearFocusedRole,
  onOpenSession,
  onJumpToTask,
  onFilterTasksByRole,
  onUpgradeMember,
  onResumeCaptainWake,
}: MembersViewProps) {
  useTranslation(messages);
  const [retiredOpen, setRetiredOpen] = useState(false);
  const [localUpgradingRoles, setLocalUpgradingRoles] = useState<
    Readonly<Record<string, true>>
  >({});
  const upgradingRef = useRef<Set<string>>(new Set());

  const layout = { compact, platform: "web" as const };
  const fontSm = theme.fontSize?.sm ?? 12;
  const fontBase = theme.fontSize?.base ?? 14;

  const accentOnSurface1 = resolveReadableTextOnSurface(
    theme.colors.accent,
    theme.colors.surface1,
  );
  const accentOnSurface2 = resolveReadableTextOnSurface(
    theme.colors.accent,
    theme.colors.surface2,
  );
  const warningOnSurface2 = resolveReadableTextOnSurface(
    theme.colors.statusWarning,
    theme.colors.surface2,
  );
  const dangerOnSurface2 = resolveReadableTextOnSurface(
    theme.colors.statusDanger,
    theme.colors.surface2,
  );
  const mutedOnSurface1 = resolveReadableTextOnSurface(
    theme.colors.foregroundMuted,
    theme.colors.surface1,
  );
  const mutedOnSurface2 = resolveReadableTextOnSurface(
    theme.colors.foregroundMuted,
    theme.colors.surface2,
  );
  const fgOnSurface1 = resolveReadableTextOnSurface(
    theme.colors.foreground,
    theme.colors.surface1,
  );
  const fgOnSurface2 = resolveReadableTextOnSurface(
    theme.colors.foreground,
    theme.colors.surface2,
  );
  const warningSolidFg = resolveSolidButtonForeground(
    theme.colors.statusWarning,
    theme.colors.accentForeground,
  );

  const handleUpgrade = async (role: string, sampleTaskId: string): Promise<void> => {
    if (!onUpgradeMember || upgradingRef.current.has(role) || pendingRole === role) {
      return;
    }
    upgradingRef.current.add(role);
    setLocalUpgradingRoles((prev) => ({ ...prev, [role]: true }));
    try {
      await onUpgradeMember(role, sampleTaskId);
    } finally {
      upgradingRef.current.delete(role);
      setLocalUpgradingRoles((prev) => {
        if (!(role in prev)) return prev;
        const next = { ...prev };
        delete next[role];
        return next;
      });
    }
  };

  const renderMemberCard = (member: MemberCardItem) => {
    const isHighlighted = focusedRole !== null && focusedRole === member.role;
    const topTask = member.activeTasks[0] ?? member.pendingTasks[0] ?? null;
    const openTaskCount = member.activeTasks.length + member.pendingTasks.length;
    const isBusy =
      pendingRole === member.role || localUpgradingRoles[member.role] === true;
    const needsAttention =
      member.state === "stalled" ||
      member.state === "offline" ||
      member.state === "attention" ||
      (member.isRetired && member.hasOpenTasks);
    const borderColor = isHighlighted
      ? theme.colors.accent
      : member.state === "stalled" || member.state === "offline"
        ? theme.colors.statusDanger
        : needsAttention
          ? theme.colors.statusWarning
          : theme.colors.border;

    const headline =
      member.roleInstructionsHeadline.trim() ||
      member.tierSummary.trim() ||
      tKey(locale, "members.noInstructions");

    const modelText = formatMemberModel(member, locale);
    const showOfflineHost = member.hostOnline === false;
    const hostSuffix =
      member.hostLabel && member.hostLabel !== "local"
        ? ` · ${member.hostLabel}`
        : "";
    const degradedText =
      member.degradedCapabilities.length > 0
        ? tKey(locale, "members.degradedBadge", {
            caps: member.degradedCapabilities.join(", "),
          })
        : null;

    const actionBtnStyle = (
      border: string,
      disabled: boolean,
      flexGrow = false,
    ) => ({
      minHeight: 44,
      paddingHorizontal: compact ? 8 : 10,
      paddingVertical: 6,
      borderRadius: 8,
      borderWidth: 1,
      borderColor: border,
      backgroundColor: theme.colors.surface2,
      flexDirection: "row" as const,
      alignItems: "center" as const,
      justifyContent: "center" as const,
      gap: 4,
      opacity: disabled ? 0.5 : 1,
      ...(flexGrow ? { flexGrow: 1 } : {}),
    });

    return (
      <View
        key={member.role}
        testID={`orch-member-card-${member.role}`}
        accessibilityRole="summary"
        accessibilityLabel={`${member.role} (${member.tier})`}
        style={{
          borderWidth: isHighlighted ? 2 : 1,
          borderColor,
          backgroundColor: theme.colors.surface1,
          borderRadius: 8,
          padding: compact ? 10 : 12,
          gap: 6,
        }}
      >
        {/* Row 1: role + tier + MemberStateNode (+ retired/offline badges) */}
        <View
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 6,
          }}
        >
          <View
            style={{
              flexDirection: "row",
              flexWrap: "wrap",
              alignItems: "center",
              gap: 6,
              flexShrink: 1,
              minWidth: 0,
            }}
          >
            <Text
              numberOfLines={1}
              style={{
                color: fgOnSurface1,
                fontSize: fontBase,
                fontWeight: "700",
              }}
            >
              {member.role}
            </Text>
            <View
              style={{
                paddingHorizontal: 7,
                paddingVertical: 2,
                borderRadius: 6,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface2,
              }}
            >
              <Text
                style={{
                  color: fgOnSurface2,
                  fontSize: fontSm,
                  fontWeight: "600",
                }}
              >
                {member.tier}
              </Text>
            </View>
            {member.isRetired && member.hasOpenTasks ? (
              <View
                testID={`orch-member-retired-open-${member.role}`}
                style={{
                  paddingHorizontal: 7,
                  paddingVertical: 2,
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: theme.colors.statusWarning,
                  backgroundColor: theme.colors.surface2,
                }}
              >
                <Text
                  style={{
                    color: warningOnSurface2,
                    fontSize: fontSm,
                    fontWeight: "600",
                  }}
                >
                  {tKey(locale, "members.retiredWithOpenTasks")}
                </Text>
              </View>
            ) : null}
            {showOfflineHost ? (
              <View
                style={{
                  paddingHorizontal: 7,
                  paddingVertical: 2,
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: theme.colors.statusDanger,
                  backgroundColor: theme.colors.surface2,
                }}
              >
                <Text
                  style={{
                    color: dangerOnSurface2,
                    fontSize: fontSm,
                    fontWeight: "600",
                  }}
                >
                  {tKey(locale, "members.hostOffline")}
                </Text>
              </View>
            ) : null}
          </View>
          <MemberStateNode
            theme={theme}
            layout={layout}
            state={member.state}
            locale={locale}
            testID={`orch-member-state-${member.role}`}
          />
        </View>

        {/* Row 2: formatMemberModel + role headline + optional Fallback/degraded note */}
        <View style={{ gap: 2 }}>
          <Text
            selectable
            numberOfLines={2}
            style={{
              color: mutedOnSurface1,
              fontSize: fontSm,
              lineHeight: fontSm * 1.35,
            }}
          >
            {`${modelText}${hostSuffix} · ${headline}`}
          </Text>
          {member.lastFallbackNote || degradedText ? (
            <View
              style={{
                flexDirection: "row",
                flexWrap: "wrap",
                alignItems: "center",
                gap: 6,
              }}
            >
              {member.lastFallbackNote ? (
                <Text
                  testID={`orch-member-fallback-${member.role}`}
                  selectable
                  style={{
                    color: warningOnSurface2,
                    backgroundColor: theme.colors.surface2,
                    borderWidth: 1,
                    borderColor: theme.colors.statusWarning,
                    borderRadius: 6,
                    paddingHorizontal: 6,
                    paddingVertical: 1,
                    fontSize: fontSm,
                    fontWeight: "600",
                  }}
                >
                  {tKey(locale, "members.fallbackBadge", {
                    note: member.lastFallbackNote,
                  })}
                </Text>
              ) : null}
              {degradedText ? (
                <Text
                  style={{
                    color: dangerOnSurface2,
                    backgroundColor: theme.colors.surface2,
                    borderWidth: 1,
                    borderColor: theme.colors.statusDanger,
                    borderRadius: 6,
                    paddingHorizontal: 6,
                    paddingVertical: 1,
                    fontSize: fontSm,
                    fontWeight: "600",
                  }}
                >
                  {degradedText}
                </Text>
              ) : null}
            </View>
          ) : null}
        </View>

        {/* Row 3: Quick action bar (>= 44px touch targets) */}
        <View
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            gap: 6,
          }}
        >
          {onJumpToTask ? (
            <Pressable
              testID={`orch-member-jump-task-${member.role}`}
              accessibilityRole="button"
              accessibilityLabel={
                topTask
                  ? `${tKey(locale, "members.jumpTaskBtn")}: ${topTask.title}`
                  : tKey(locale, "members.noTasks")
              }
              accessibilityState={{ disabled: topTask === null }}
              disabled={topTask === null}
              onPress={() => {
                if (topTask) onJumpToTask(topTask.id);
              }}
              style={actionBtnStyle(theme.colors.border, topTask === null, compact)}
            >
              <Text
                numberOfLines={1}
                style={{
                  color: topTask ? accentOnSurface2 : mutedOnSurface2,
                  fontSize: fontSm,
                  fontWeight: "600",
                }}
              >
                {tKey(locale, "members.jumpTaskBtn")}
              </Text>
            </Pressable>
          ) : null}

          {onOpenSession ? (
            <Pressable
              testID={`orch-member-open-session-${member.role}`}
              accessibilityRole="button"
              accessibilityLabel={`${tKey(locale, "members.openSessionBtn")} ${member.role}`}
              onPress={() => onOpenSession(member.agentId, member.hostId)}
              style={actionBtnStyle(theme.colors.border, false, compact)}
            >
              <Text
                numberOfLines={1}
                style={{
                  color: fgOnSurface2,
                  fontSize: fontSm,
                  fontWeight: "600",
                }}
              >
                {tKey(locale, "members.openSessionBtn")}
              </Text>
            </Pressable>
          ) : null}

          {onFilterTasksByRole ? (
            <Pressable
              testID={`orch-member-view-tasks-${member.role}`}
              accessibilityRole="button"
              accessibilityLabel={tKey(locale, "members.viewTasksBtn", {
                count: openTaskCount,
              })}
              onPress={() => onFilterTasksByRole(member.role)}
              style={actionBtnStyle(theme.colors.border, false, compact)}
            >
              <Text
                numberOfLines={1}
                style={{
                  color: accentOnSurface2,
                  fontSize: fontSm,
                  fontWeight: "600",
                }}
              >
                {tKey(locale, "members.viewTasksBtn", { count: openTaskCount })}
              </Text>
            </Pressable>
          ) : null}

          {onUpgradeMember && topTask && !member.isRetired ? (
            <Pressable
              testID={`orch-member-upgrade-${member.role}`}
              accessibilityRole="button"
              accessibilityLabel={
                member.canUpgrade === false
                  ? tKey(locale, "members.upgradeUnavailableHint")
                  : `${tKey(locale, "members.upgradeBtn")} ${member.role}`
              }
              accessibilityState={{
                disabled: isBusy || member.canUpgrade === false,
                busy: isBusy,
              }}
              disabled={isBusy || member.canUpgrade === false}
              onPress={() => {
                if (member.canUpgrade !== false) {
                  void handleUpgrade(member.role, topTask.id);
                }
              }}
              style={actionBtnStyle(
                member.canUpgrade === false
                  ? theme.colors.border
                  : theme.colors.statusWarning,
                isBusy || member.canUpgrade === false,
                compact,
              )}
            >
              {isBusy ? (
                <ActivityIndicator size="small" color={warningOnSurface2} />
              ) : null}
              <Text
                numberOfLines={1}
                style={{
                  color:
                    member.canUpgrade === false
                      ? mutedOnSurface2
                      : warningOnSurface2,
                  fontSize: fontSm,
                  fontWeight: "600",
                }}
              >
                {tKey(locale, "members.upgradeBtn")}
              </Text>
            </Pressable>
          ) : null}
        </View>
      </View>
    );
  };

  const hasAnyMember = groups.active.length > 0 || groups.retired.length > 0;

  return (
    <View testID="orch-members-view" style={{ gap: compact ? 8 : 10 }}>
      {actionError ? (
        <View
          testID="orch-members-error-banner"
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
            {actionError.message}
          </Text>
          {actionError.hint ? (
            <Text selectable style={{ color: mutedOnSurface2, fontSize: fontSm }}>
              {actionError.hint}
            </Text>
          ) : null}
          {onDismissActionError ? (
            <Pressable
              testID="orch-members-error-dismiss"
              accessibilityRole="button"
              accessibilityLabel={tKey(locale, "common.dismiss")}
              onPress={onDismissActionError}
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
      ) : null}

      {/* Pinned Captain summary bar */}
      {captain ? (
        <View
          testID="orch-members-captain-card"
          accessibilityRole="summary"
          accessibilityLabel={tKey(locale, "members.captainCardTitle")}
          style={{
            borderWidth: 1,
            borderColor: captain.wakePaused
              ? theme.colors.statusWarning
              : theme.colors.accent,
            backgroundColor: theme.colors.surface1,
            borderRadius: 10,
            padding: compact ? 10 : 12,
            gap: 8,
          }}
        >
          <View
            style={{
              flexDirection: compact ? "column" : "row",
              alignItems: compact ? "stretch" : "center",
              justifyContent: "space-between",
              gap: 8,
            }}
          >
            <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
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
                    color: fgOnSurface1,
                    fontSize: fontBase,
                    fontWeight: "700",
                  }}
                >
                  {tKey(locale, "members.captainCardTitle")}
                </Text>
                <View
                  style={{
                    paddingHorizontal: 7,
                    paddingVertical: 1,
                    borderRadius: 6,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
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
                    {captain.tier}
                  </Text>
                </View>
                {captain.wakePaused ? (
                  <View
                    testID="orch-members-captain-wake-badge"
                    style={{
                      paddingHorizontal: 7,
                      paddingVertical: 1,
                      borderRadius: 6,
                      borderWidth: 1,
                      borderColor: theme.colors.statusWarning,
                      backgroundColor: theme.colors.surface2,
                    }}
                  >
                    <Text
                      style={{
                        color: warningOnSurface2,
                        fontSize: fontSm,
                        fontWeight: "600",
                      }}
                    >
                      {tKey(locale, "members.captainWakePaused")}
                    </Text>
                  </View>
                ) : null}
              </View>
              <Text
                selectable
                numberOfLines={1}
                style={{ color: mutedOnSurface1, fontSize: fontSm }}
              >
                {`${formatMemberModel(captain, locale)} · ${captain.hostLabel}`}
              </Text>
            </View>

            <View
              style={{
                flexDirection: "row",
                flexWrap: "wrap",
                alignItems: "center",
                gap: 6,
              }}
            >
              {captain.wakePaused && onResumeCaptainWake ? (
                <Pressable
                  testID="orch-members-captain-resume-wake-btn"
                  accessibilityRole="button"
                  accessibilityLabel={tKey(locale, "header.resumeWakeBtn")}
                  onPress={() => {
                    void onResumeCaptainWake();
                  }}
                  style={{
                    minHeight: 44,
                    paddingHorizontal: 10,
                    paddingVertical: 6,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: theme.colors.statusWarning,
                    backgroundColor: theme.colors.statusWarning,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <Text
                    style={{
                      color: warningSolidFg,
                      fontSize: fontSm,
                      fontWeight: "700",
                    }}
                  >
                    {tKey(locale, "header.resumeWakeBtn")}
                  </Text>
                </Pressable>
              ) : null}
              {onOpenSession ? (
                <Pressable
                  testID="orch-members-captain-open-btn"
                  accessibilityRole="button"
                  accessibilityLabel={`${tKey(locale, "members.openSessionBtn")} ${tKey(locale, "members.captainCardTitle")}`}
                  onPress={() => onOpenSession(captain.agentId, captain.hostId)}
                  style={{
                    minHeight: 44,
                    paddingHorizontal: 12,
                    paddingVertical: 6,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface2,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <Text
                    style={{
                      color: fgOnSurface2,
                      fontSize: fontSm,
                      fontWeight: "600",
                    }}
                  >
                    {tKey(locale, "members.openSessionBtn")}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          </View>
        </View>
      ) : null}

      {/* Highlighted role focus chip */}
      {focusedRole ? (
        <View
          testID="orch-members-focused-role-banner"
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
              testID="orch-members-clear-focus-btn"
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
              <Text
                style={{
                  color: fgOnSurface1,
                  fontSize: fontSm,
                  fontWeight: "600",
                }}
              >
                {tKey(locale, "tasks.clearRoleFocus")}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      {!hasAnyMember ? (
        <View
          testID="orch-members-empty"
          style={{
            padding: compact ? 14 : 18,
            borderRadius: 10,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface1,
            gap: 4,
          }}
        >
          <Text
            style={{
              color: fgOnSurface1,
              fontSize: fontBase,
              fontWeight: "700",
            }}
          >
            {tKey(locale, "members.emptyTitle")}
          </Text>
          <Text style={{ color: mutedOnSurface1, fontSize: fontSm }}>
            {tKey(locale, "members.emptyDesc")}
          </Text>
        </View>
      ) : null}

      {/* Primary group: active + retired-with-open-tasks */}
      {groups.active.length > 0 ? (
        <View testID="orch-members-group-active" style={{ gap: 6 }}>
          <Text
            style={{
              color: fgOnSurface1,
              fontSize: fontBase,
              fontWeight: "700",
            }}
          >
            {tKey(locale, "members.activeGroupTitle", {
              count: groups.active.length,
            })}
          </Text>
          {groups.active.map(renderMemberCard)}
        </View>
      ) : null}

      {/* Default-collapsed archived section for pure retired members */}
      {groups.retired.length > 0 ? (
        <View testID="orch-members-group-retired" style={{ gap: 6 }}>
          <Pressable
            testID="orch-members-retired-toggle"
            accessibilityRole="button"
            accessibilityLabel={tKey(locale, "members.retiredGroupTitle", {
              count: groups.retired.length,
            })}
            accessibilityState={{ expanded: retiredOpen }}
            onPress={() => setRetiredOpen((prev) => !prev)}
            style={{
              minHeight: 44,
              justifyContent: "center",
              paddingHorizontal: 10,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
            }}
          >
            <Text
              style={{
                color: accentOnSurface1,
                fontSize: fontBase,
                fontWeight: "700",
              }}
            >
              {`${retiredOpen ? "▾" : "▸"} ${tKey(locale, "members.retiredGroupTitle", {
                count: groups.retired.length,
              })}`}
            </Text>
          </Pressable>
          {retiredOpen ? groups.retired.map(renderMemberCard) : null}
        </View>
      ) : null}
    </View>
  );
}

export default MembersView;
