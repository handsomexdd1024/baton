import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useTranslation } from "@getpaseo/plugin/client";
import type { CompactTeamHeaderProps } from "../../shared/ui-contracts.js";
import { ConfirmModal } from "../components/ConfirmModal.js";
import { messages } from "../i18n.js";
import {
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
}: CompactTeamHeaderViewProps) {
  const { t } = useTranslation(messages);
  const compact = layout.compact;
  const [menuOpen, setMenuOpen] = useState(false);
  const [closeConfirmOpen, setCloseConfirmOpen] = useState(false);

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
  const showClose = activeRun.status !== "closed" && onCloseRun !== undefined;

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
      onPress: () => {
        setMenuOpen(false);
        setCloseConfirmOpen(true);
      },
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
          {activeRun.displayName || activeRun.teamName}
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
                  : activeRun.status === "closed"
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
          title={t("header.closeRunConfirmTitle")}
          message={t("header.closeRunConfirmMessage")}
          detailLines={[
            `${activeRun.displayName || activeRun.teamName} (${activeRun.runId})`,
            t("header.memberSummary", {
              active: activeRun.activeMemberCount,
              total: activeRun.memberCount,
            }),
          ]}
          confirmLabel={t("header.closeRunConfirmBtn")}
          cancelLabel={t("common.cancel")}
          tone="danger"
          busy={controlBusy}
          testID="orch-header-close-confirm-modal"
          confirmTestID="orch-header-close-confirm-btn"
          cancelTestID="orch-header-close-cancel-btn"
          onCancel={() => setCloseConfirmOpen(false)}
          onConfirm={async () => {
            try {
              await onCloseRun();
            } finally {
              setCloseConfirmOpen(false);
            }
          }}
        />
      ) : null}
    </View>
  );
}

export default CompactTeamHeader;
