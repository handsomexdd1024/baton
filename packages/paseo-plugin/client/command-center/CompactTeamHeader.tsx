import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useTranslation } from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import type {
  HostAgentProfileSummary,
  LogicalTeamSummary,
  RunSnapshotSummary,
  WorkspaceBindingDraft,
} from "../../shared/ui-contracts.js";
import { messages } from "../i18n.js";
import {
  resolveReadableTextOnSurface,
  type UiLayout,
  type UiTheme,
} from "../ui-kit.js";

export interface CompactTeamHeaderProps {
  readonly theme: UiTheme;
  readonly layout: UiLayout;
  readonly activeRun: RunSnapshotSummary;
  readonly workspaceTeam: WorkspaceBindingDraft | null;
  readonly availableTeams: ReadonlyArray<LogicalTeamSummary>;
  readonly availableProfiles: ReadonlyArray<HostAgentProfileSummary>;
  readonly occConflictDetected: boolean;
  readonly saving?: boolean;
  readonly onRebindRoleProfile: (roleId: string, profileId: string) => void | Promise<void>;
  readonly onReloadWorkspaceTeam: () => void | Promise<void>;
  readonly onOpenCaptain?: () => void;
}

export function CompactTeamHeader({
  theme,
  layout,
  activeRun,
  workspaceTeam,
  availableTeams,
  availableProfiles,
  occConflictDetected,
  saving = false,
  onRebindRoleProfile,
  onReloadWorkspaceTeam,
  onOpenCaptain,
}: CompactTeamHeaderProps) {
  const { t } = useTranslation(messages);
  const compact = layout.compact;
  const [drawerOpen, setDrawerOpen] = useState(false);

  const captainProfileId = workspaceTeam?.roleBindings.captain;
  const boundCaptainProfile = availableProfiles.find((p) => p.id === captainProfileId);
  const accentOnSurface2 = resolveReadableTextOnSurface(theme.colors.accent, theme.colors.surface2);
  const dangerOnSurface2 = resolveReadableTextOnSurface(theme.colors.statusDanger, theme.colors.surface2);
  const dangerOnSurface1 = resolveReadableTextOnSurface(theme.colors.statusDanger, theme.colors.surface1);
  void availableTeams;

  return (
    <View
      testID="orch-compact-team-header"
      style={{
        backgroundColor: theme.colors.surface1,
        borderColor: occConflictDetected ? theme.colors.statusDanger : theme.colors.border,
        borderWidth: 1,
        borderRadius: 10,
        padding: compact ? 10 : 12,
        gap: 8,
      }}
    >
      {/* Single-line active run header */}
      <View
        style={{
          flexDirection: compact ? "column" : "row",
          alignItems: compact ? "stretch" : "center",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text
            testID="orch-header-display-name"
            numberOfLines={1}
            style={{
              color: theme.colors.foreground,
              fontSize: theme.fontSize?.base ?? 14,
              fontWeight: "700",
            }}
          >
            {`${activeRun.displayName || activeRun.teamName} · ${activeRun.mode}`}
          </Text>
          <Text
            numberOfLines={1}
            style={{
              color: theme.colors.foregroundMuted,
              fontSize: theme.fontSize?.sm ?? 12,
            }}
          >
            {[
              t("header.memberSummary", {
                active: activeRun.activeMemberCount,
                total: activeRun.memberCount,
              }),
              t("header.taskSummary", {
                done: activeRun.completedTaskCount,
                total: activeRun.taskCount,
              }),
              ...((activeRun.waitingTaskCount ?? 0) > 0
                ? [t("tasks.groupWaiting", { count: activeRun.waitingTaskCount ?? 0 })]
                : []),
              ...(activeRun.customDisplayName
                ? [t("naming.customLabel")]
                : activeRun.displayName && activeRun.displayName !== activeRun.teamName
                  ? [t("naming.autoLabel")]
                  : []),
            ].join(" · ")}
          </Text>
        </View>

        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            flexWrap: "wrap",
          }}
        >
          {onOpenCaptain ? (
            <Pressable
              testID="orch-header-open-captain-btn"
              accessibilityRole="button"
              accessibilityLabel={t("header.openCaptainBtn")}
              onPress={onOpenCaptain}
              style={{
                minHeight: compact ? 44 : 36,
                paddingHorizontal: 10,
                paddingVertical: 6,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface2,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.sm ?? 12, fontWeight: "600" }}>
                {t("header.openCaptainBtn")}
              </Text>
            </Pressable>
          ) : null}

          <Pressable
            testID="orch-team-rebind-toggle"
            accessibilityRole="button"
            accessibilityLabel={drawerOpen ? t("header.rebindClose") : t("header.rebindToggle")}
            accessibilityState={{ expanded: drawerOpen }}
            onPress={() => setDrawerOpen((prev) => !prev)}
            style={({ pressed }) => ({
              minHeight: compact ? 44 : 36,
              paddingHorizontal: 10,
              paddingVertical: 6,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: drawerOpen ? theme.colors.accent : theme.colors.border,
              backgroundColor: theme.colors.surface2,
              alignItems: "center",
              justifyContent: "center",
              opacity: pressed ? 0.8 : 1,
            })}
          >
            <Text
              style={{
                color: drawerOpen ? accentOnSurface2 : theme.colors.foreground,
                fontSize: theme.fontSize?.sm ?? 12,
                fontWeight: "600",
              }}
            >
              {drawerOpen ? t("header.rebindClose") : t("header.rebindToggle")}
            </Text>
          </Pressable>
        </View>
      </View>

      {/* OCC conflict banner */}
      {occConflictDetected ? (
        <View
          accessibilityRole="alert"
          style={{
            borderColor: theme.colors.statusDanger,
            borderWidth: 1,
            borderRadius: 8,
            padding: 10,
            backgroundColor: theme.colors.surface2,
            gap: 8,
          }}
        >
          <View style={{ gap: 2 }}>
            <Text
              style={{
                color: dangerOnSurface2,
                fontSize: theme.fontSize?.base ?? 14,
                fontWeight: "700",
              }}
            >
              {t("header.occTitle")}
            </Text>
            <Text
              style={{
                color: theme.colors.foreground,
                fontSize: theme.fontSize?.sm ?? 12,
              }}
            >
              {t("header.occMessage")}
            </Text>
          </View>
          <Pressable
            testID="orch-occ-reload-btn"
            accessibilityRole="button"
            accessibilityLabel={t("header.occReloadBtn")}
            onPress={() => {
              void onReloadWorkspaceTeam();
            }}
            style={{
              minHeight: 44,
              paddingHorizontal: 14,
              paddingVertical: 10,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: theme.colors.statusDanger,
              backgroundColor: theme.colors.surface1,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Text
              style={{
                color: dangerOnSurface1,
                fontSize: theme.fontSize?.base ?? 14,
                fontWeight: "600",
              }}
            >
              {t("header.occReloadBtn")}
            </Text>
          </Pressable>
        </View>
      ) : null}

      {/* Single-column ScrollView Captain Profile rebind drawer */}
      {drawerOpen ? (
        <ScrollView
          testID="orch-team-rebind-drawer"
          style={{ maxHeight: compact ? 280 : 340 }}
          keyboardShouldPersistTaps="handled"
          nestedScrollEnabled
          contentContainerStyle={{ gap: 10, paddingTop: 4 }}
        >
          <View style={{ gap: 2 }}>
            <Text
              style={{
                color: theme.colors.foreground,
                fontSize: theme.fontSize?.base ?? 14,
                fontWeight: "700",
              }}
            >
              {t("header.drawerTitle")}
            </Text>
            <Text
              style={{
                color: theme.colors.foregroundMuted,
                fontSize: theme.fontSize?.sm ?? 12,
              }}
            >
              {saving ? t("header.savingProfile") : t("header.drawerSubtitle")}
            </Text>
          </View>

          {availableProfiles.length === 0 ? (
            <Text
              style={{
                color: theme.colors.foregroundMuted,
                fontSize: theme.fontSize?.sm ?? 12,
              }}
            >
              {t("header.noProfilesAvailable")}
            </Text>
          ) : (
            <View
              testID="orch-role-profile-select-captain"
              accessibilityRole="radiogroup"
              accessibilityLabel={t("header.roleProfileLabel", { role: "captain" })}
              style={{
                flexDirection: "column",
                gap: 6,
                padding: 8,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface0,
              }}
            >
              <Text
                style={{
                  color: theme.colors.foreground,
                  fontSize: theme.fontSize?.sm ?? 12,
                  fontWeight: "700",
                }}
              >
                {`${t("header.roleProfileLabel", { role: "captain" })}: ${
                  boundCaptainProfile ? boundCaptainProfile.name : t("header.unboundProfile")
                }`}
              </Text>
              <Text
                style={{
                  color: theme.colors.foregroundMuted,
                  fontSize: theme.fontSize?.sm ?? 12,
                }}
              >
                {t("header.selectProfileHint")}
              </Text>
              {availableProfiles.map((profile) => {
                const selected = profile.id === captainProfileId;
                return (
                  <Pressable
                    key={profile.id}
                    testID={`orch-role-profile-option-captain-${profile.id}`}
                    accessibilityRole="radio"
                    accessibilityLabel={`${profile.name} (${profile.provider})`}
                    accessibilityState={{ checked: selected, disabled: saving }}
                    disabled={saving}
                    onPress={() => {
                      void onRebindRoleProfile("captain", profile.id);
                    }}
                    style={({ pressed }) => ({
                      minHeight: 44,
                      paddingHorizontal: 10,
                      paddingVertical: 8,
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor: selected ? theme.colors.accent : theme.colors.border,
                      backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface1,
                      justifyContent: "center",
                      opacity: saving ? 0.5 : pressed ? 0.8 : 1,
                    })}
                  >
                    <Text
                      numberOfLines={1}
                      style={{
                        color: selected ? accentOnSurface2 : theme.colors.foreground,
                        fontSize: theme.fontSize?.base ?? 14,
                        fontWeight: selected ? "700" : "500",
                      }}
                    >
                      {`${profile.name} (${profile.provider}${profile.model ? `/${profile.model}` : ""})`}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          )}
        </ScrollView>
      ) : null}
    </View>
  );
}

export default CompactTeamHeader;
