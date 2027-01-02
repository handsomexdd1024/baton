import { useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { useTranslation } from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import {
  resolveEffectiveReviewPolicy,
  teamDisplayName,
  teamKey,
  validateReviewPolicyForTopology,
  type ReviewPolicy,
} from "../../shared/contracts.js";
import type {
  ClosedRunDigest,
  DiscoveredSkillSummary,
  HostAgentProfileSummary,
  HumanGate,
  LogicalTeamSummary,
  SelectableEscalatorMode,
  StandbyCaptainInfo,
  WorkspaceRoleSkillOverrides,
  WorkspaceRoleSkills,
} from "../../shared/ui-contracts.js";
import { messages } from "../i18n.js";
import { resolveLaunchRolePreset, ROLE_PRESET_MODES } from "../role-presets.js";
import {
  areReviewPoliciesEqual,
  formatReviewPolicySummary,
  ReviewPolicyEditor,
} from "./ReviewPolicyEditor.js";
import {
  resolveReadableTextOnSurface,
  resolveSolidButtonForeground,
  StatusBadge,
  type UiLayout,
  type UiTheme,
} from "../ui-kit.js";

const workspaceReviewPolicyMemoryCache = new Map<string, ReviewPolicy>();
const workspaceRoleSkillMemoryCache = new Map<string, WorkspaceRoleSkills>();

function reviewPolicyStorageKey(workspaceId: string, teamId: string): string {
  return `${workspaceId}::${teamId}`;
}

function readLocalWorkspaceRoleSkills(
  workspaceId: string | undefined,
  teamId: string,
): WorkspaceRoleSkills | null {
  if (!workspaceId || !teamId) return null;
  return workspaceRoleSkillMemoryCache.get(reviewPolicyStorageKey(workspaceId, teamId)) ?? null;
}

function writeLocalWorkspaceRoleSkills(
  workspaceId: string | undefined,
  teamId: string,
  roleSkills: WorkspaceRoleSkills | null,
): void {
  if (!workspaceId || !teamId) return;
  const key = reviewPolicyStorageKey(workspaceId, teamId);
  if (roleSkills === null) {
    workspaceRoleSkillMemoryCache.delete(key);
  } else {
    workspaceRoleSkillMemoryCache.set(key, roleSkills);
  }
}

function readLocalWorkspaceReviewPolicy(
  workspaceId: string | undefined,
  teamId: string,
): ReviewPolicy | null {
  if (!workspaceId || !teamId) return null;
  return workspaceReviewPolicyMemoryCache.get(reviewPolicyStorageKey(workspaceId, teamId)) ?? null;
}

function writeLocalWorkspaceReviewPolicy(
  workspaceId: string | undefined,
  teamId: string,
  policy: ReviewPolicy | null,
): void {
  if (!workspaceId || !teamId) return;
  const key = reviewPolicyStorageKey(workspaceId, teamId);
  if (policy === null) {
    workspaceReviewPolicyMemoryCache.delete(key);
  } else {
    workspaceReviewPolicyMemoryCache.set(key, policy);
  }
}

const TIER_ORDER: readonly SelectableEscalatorMode[] = ROLE_PRESET_MODES;
const GATE_ORDER: readonly HumanGate[] = ["auto", "brief-confirm", "risk-gate"];

function gateLabelKey(gate: HumanGate): "gate.auto" | "gate.briefConfirm" | "gate.riskGate" {
  if (gate === "auto") return "gate.auto";
  if (gate === "risk-gate") return "gate.riskGate";
  return "gate.briefConfirm";
}

function gateDescKey(gate: HumanGate): "gateDesc.auto" | "gateDesc.briefConfirm" | "gateDesc.riskGate" {
  if (gate === "auto") return "gateDesc.auto";
  if (gate === "risk-gate") return "gateDesc.riskGate";
  return "gateDesc.briefConfirm";
}

export interface LaunchWizardCardProps {
  readonly theme: UiTheme;
  readonly layout: UiLayout;
  readonly workspaceId?: string;
  readonly teams: ReadonlyArray<LogicalTeamSummary>;
  readonly profiles?: ReadonlyArray<HostAgentProfileSummary>;
  readonly standbyCaptain?: StandbyCaptainInfo | null;
  readonly initialTeamId?: string;
  readonly initialMode?: SelectableEscalatorMode;
  readonly workspaceReviewPolicyOverrides?: Readonly<Record<string, ReviewPolicy>>;
  readonly workspaceRepoSkills?: ReadonlyArray<DiscoveredSkillSummary>;
  readonly workspaceRoleSkillOverrides?: Readonly<WorkspaceRoleSkillOverrides>;
  readonly recentClosedRuns?: ReadonlyArray<ClosedRunDigest>;
  readonly launching?: boolean;
  readonly errorMessage?: string | null;
  readonly onLaunch: (input: {
    teamId: string;
    mode: SelectableEscalatorMode;
    gate?: HumanGate;
    enabledRoles?: ReadonlyArray<string>;
    captainProfileId?: string;
    reviewPolicy?: ReviewPolicy;
    workspaceRoleSkills?: WorkspaceRoleSkills;
  }) => void | Promise<unknown>;
  readonly onSaveWorkspaceReviewPolicyOverride?: (
    teamId: string,
    policy: ReviewPolicy | null,
  ) => void | Promise<unknown>;
  readonly onSaveWorkspaceRoleSkillOverride?: (
    teamId: string,
    roleSkills: WorkspaceRoleSkills | null,
  ) => void | Promise<unknown>;
  readonly onOpenStandbyCaptain?: (agentId: string) => void;
  readonly onOpenGlobalTeams?: () => void;
  readonly onOpenClosedRun?: (runId: string) => void;
}

export function LaunchWizardCard({
  theme,
  layout,
  workspaceId,
  teams,
  profiles = [],
  standbyCaptain = null,
  initialTeamId,
  initialMode,
  workspaceReviewPolicyOverrides,
  workspaceRepoSkills = [],
  workspaceRoleSkillOverrides,
  recentClosedRuns = [],
  launching = false,
  errorMessage = null,
  onLaunch,
  onSaveWorkspaceReviewPolicyOverride,
  onSaveWorkspaceRoleSkillOverride,
  onOpenStandbyCaptain,
  onOpenGlobalTeams,
  onOpenClosedRun,
}: LaunchWizardCardProps) {
  const { t } = useTranslation(messages);
  const compact = layout.compact;

  const [selectedTeamId, setSelectedTeamId] = useState<string>(
    initialTeamId || teams[0]?.id || "",
  );
  const [selectedMode, setSelectedMode] = useState<SelectableEscalatorMode>(
    initialMode || teams[0]?.defaultMode || "contract",
  );
  const [teamTouched, setTeamTouched] = useState(false);
  const [modeTouched, setModeTouched] = useState(false);
  const [teamPickerOpen, setTeamPickerOpen] = useState(false);
  const [recentRunsOpen, setRecentRunsOpen] = useState(false);
  const [showWizardOverride, setShowWizardOverride] = useState(false);
  const [containerWidth, setContainerWidth] = useState<number | null>(null);
  const [selectedProfileId, setSelectedProfileId] = useState<string>("");
  const [profileTouched, setProfileTouched] = useState(false);
  const [selectedGate, setSelectedGate] = useState<HumanGate>(
    teams[0]?.defaultGate ?? "brief-confirm",
  );
  const [gateTouched, setGateTouched] = useState(false);
  const [reviewPolicyExpanded, setReviewPolicyExpanded] = useState(false);
  const [repoSkillsOpen, setRepoSkillsOpen] = useState(false);
  const [localReviewPolicyOverrides, setLocalReviewPolicyOverrides] = useState<
    Record<string, ReviewPolicy | null>
  >({});
  const [localRoleSkillOverrides, setLocalRoleSkillOverrides] = useState<
    Record<string, WorkspaceRoleSkills | null>
  >({});
  const stackTiers = compact || (containerWidth !== null && containerWidth < 520);

  // Reset override whenever a different standby Captain session becomes active.
  useEffect(() => {
    setShowWizardOverride(false);
  }, [standbyCaptain?.agentId]);

  // Sync untouched defaults if workspaceTeam resolves asynchronously after mount.
  useEffect(() => {
    if (!teamTouched && initialTeamId) {
      setSelectedTeamId(initialTeamId);
    }
  }, [teamTouched, initialTeamId]);

  useEffect(() => {
    if (!modeTouched && initialMode) {
      setSelectedMode(initialMode);
    }
  }, [modeTouched, initialMode]);

  const effectiveTeamId = selectedTeamId || teams[0]?.id || "";
  const selectedTeam = teams.find((item) => item.id === effectiveTeamId) ?? teams[0];
  const teamDefaultCaptainProfileId = (() => {
    const raw = (
      selectedTeam as
        | (LogicalTeamSummary & { defaultCaptainProfileId?: string })
        | undefined
    )?.defaultCaptainProfileId;
    return typeof raw === "string" ? raw.trim() : "";
  })();
  useEffect(() => {
    if (!profileTouched) {
      setSelectedProfileId(teamDefaultCaptainProfileId);
    }
  }, [profileTouched, effectiveTeamId, teamDefaultCaptainProfileId]);
  const teamDefaultGate: HumanGate = selectedTeam?.defaultGate ?? "brief-confirm";
  useEffect(() => {
    if (!gateTouched) {
      setSelectedGate(teamDefaultGate);
    }
  }, [gateTouched, effectiveTeamId, teamDefaultGate]);
  const showGateSelector = selectedMode === "team" || selectedMode === "contract";
  const effectiveGate: HumanGate =
    selectedMode === "delegation" ? "auto" : selectedGate;
  const selectedTeamRoles = selectedTeam?.roles ?? [];
  const launchRolePreset = selectedTeam
    ? resolveLaunchRolePreset(selectedTeam, selectedMode)
    : null;
  const rolePresetKey = `${selectedTeam?.id ?? ""}::${selectedMode}`;
  const presetRoleIds = launchRolePreset ? [...launchRolePreset.roles] : [];
  const [roleSelection, setRoleSelection] = useState<{
    readonly key: string;
    readonly ids: readonly string[];
  }>({ key: rolePresetKey, ids: presetRoleIds });
  const [roleSelectionError, setRoleSelectionError] = useState<{
    readonly key: string;
    readonly message: string;
  } | null>(null);
  // Switching team or mode synchronously resets the pre-selection to
  // `enabledInModes` (keyed state avoids stale selection + effect timing).
  const enabledRoleIds =
    roleSelection.key === rolePresetKey ? roleSelection.ids : presetRoleIds;
  const activeRoleSelectionError =
    roleSelectionError && roleSelectionError.key === rolePresetKey
      ? roleSelectionError.message
      : null;
  const effectiveEnabledRoles = useMemo(() => {
    const roles = selectedTeam?.roles ?? [];
    const enabled = new Set(enabledRoleIds);
    return roles
      .filter((role) => enabled.has(role.id))
      .map((role) => role.id);
  }, [selectedTeam, enabledRoleIds]);
  const hasTeamRoles = selectedTeamRoles.length > 0;
  const roleSelectionInvalid =
    hasTeamRoles && effectiveEnabledRoles.length === 0;
  const handleToggleRole = (roleId: string): void => {
    const isSelected = effectiveEnabledRoles.includes(roleId);
    if (isSelected) {
      if (hasTeamRoles && effectiveEnabledRoles.length <= 1) {
        setRoleSelectionError({
          key: rolePresetKey,
          message: t("wizard.atLeastOneRoleRequired"),
        });
        return;
      }
      setRoleSelectionError(null);
      setRoleSelection({
        key: rolePresetKey,
        ids: effectiveEnabledRoles.filter((id) => id !== roleId),
      });
      return;
    }
    setRoleSelectionError(null);
    const next = new Set([...effectiveEnabledRoles, roleId]);
    setRoleSelection({
      key: rolePresetKey,
      ids: selectedTeamRoles
        .filter((role) => next.has(role.id))
        .map((role) => role.id),
    });
  };
  const teamDefaultReviewPolicy = useMemo(
    () => resolveEffectiveReviewPolicy(selectedTeam?.reviewPolicy, selectedTeamRoles),
    [selectedTeam?.reviewPolicy, selectedTeamRoles],
  );
  const storedReviewPolicyOverride = useMemo(() => {
    if (!effectiveTeamId) return null;
    if (Object.prototype.hasOwnProperty.call(localReviewPolicyOverrides, effectiveTeamId)) {
      return localReviewPolicyOverrides[effectiveTeamId] ?? null;
    }
    const serverOverride = workspaceReviewPolicyOverrides?.[effectiveTeamId];
    if (serverOverride) return serverOverride;
    return readLocalWorkspaceReviewPolicy(workspaceId, effectiveTeamId);
  }, [
    effectiveTeamId,
    localReviewPolicyOverrides,
    workspaceReviewPolicyOverrides,
    workspaceId,
  ]);
  const effectiveReviewPolicy = useMemo(
    () =>
      resolveEffectiveReviewPolicy(
        storedReviewPolicyOverride ?? teamDefaultReviewPolicy,
        selectedTeamRoles,
      ),
    [storedReviewPolicyOverride, teamDefaultReviewPolicy, selectedTeamRoles],
  );
  const isReviewPolicyCustomized = useMemo(
    () =>
      storedReviewPolicyOverride !== null &&
      !areReviewPoliciesEqual(effectiveReviewPolicy, teamDefaultReviewPolicy),
    [storedReviewPolicyOverride, effectiveReviewPolicy, teamDefaultReviewPolicy],
  );
  const reviewPolicyIssues = useMemo(() => {
    if (!showGateSelector || !selectedTeam) return [];
    return validateReviewPolicyForTopology(
      effectiveReviewPolicy,
      { roles: [...selectedTeamRoles] },
      {
        modes: [selectedMode === "team" ? "team" : "contract"],
        enabledRolesMask: effectiveEnabledRoles,
      },
    );
  }, [
    showGateSelector,
    selectedTeam,
    effectiveReviewPolicy,
    selectedTeamRoles,
    selectedMode,
    effectiveEnabledRoles,
  ]);
  const handleReviewPolicyChange = (next: ReviewPolicy) => {
    if (!effectiveTeamId) return;
    const isSameAsDefault = areReviewPoliciesEqual(next, teamDefaultReviewPolicy);
    const overrideValue = isSameAsDefault ? null : next;
    setLocalReviewPolicyOverrides((prev) => ({
      ...prev,
      [effectiveTeamId]: overrideValue,
    }));
    writeLocalWorkspaceReviewPolicy(workspaceId, effectiveTeamId, overrideValue);
    void onSaveWorkspaceReviewPolicyOverride?.(effectiveTeamId, overrideValue);
  };
  const handleResetReviewPolicy = () => {
    if (!effectiveTeamId) return;
    setLocalReviewPolicyOverrides((prev) => ({
      ...prev,
      [effectiveTeamId]: null,
    }));
    writeLocalWorkspaceReviewPolicy(workspaceId, effectiveTeamId, null);
    void onSaveWorkspaceReviewPolicyOverride?.(effectiveTeamId, null);
  };
  const storedWorkspaceRoleSkills = useMemo<WorkspaceRoleSkills>(() => {
    if (!effectiveTeamId) return {};
    if (
      Object.prototype.hasOwnProperty.call(
        localRoleSkillOverrides,
        effectiveTeamId,
      )
    ) {
      return localRoleSkillOverrides[effectiveTeamId] ?? {};
    }
    const serverOverride = workspaceRoleSkillOverrides?.[effectiveTeamId];
    if (serverOverride) return serverOverride;
    return readLocalWorkspaceRoleSkills(workspaceId, effectiveTeamId) ?? {};
  }, [
    effectiveTeamId,
    localRoleSkillOverrides,
    workspaceRoleSkillOverrides,
    workspaceId,
  ]);
  const hasWorkspaceRoleSkillOverride = useMemo(
    () =>
      Object.values(storedWorkspaceRoleSkills).some(
        (skillIds) => Array.isArray(skillIds) && skillIds.length > 0,
      ),
    [storedWorkspaceRoleSkills],
  );
  const handleToggleWorkspaceRoleSkill = (
    roleKey: string,
    skillId: string,
  ) => {
    if (!effectiveTeamId) return;
    const next: WorkspaceRoleSkills = { ...storedWorkspaceRoleSkills };
    const current = Array.isArray(next[roleKey]) ? [...next[roleKey]] : [];
    const nextList = current.includes(skillId)
      ? current.filter((id) => id !== skillId)
      : [...current, skillId];
    if (nextList.length > 0) {
      next[roleKey] = nextList;
    } else {
      delete next[roleKey];
    }
    const overrideValue =
      Object.keys(next).length > 0 ? next : null;
    setLocalRoleSkillOverrides((prev) => ({
      ...prev,
      [effectiveTeamId]: overrideValue,
    }));
    writeLocalWorkspaceRoleSkills(workspaceId, effectiveTeamId, overrideValue);
    void onSaveWorkspaceRoleSkillOverride?.(effectiveTeamId, overrideValue);
  };
  const handleResetWorkspaceRoleSkills = () => {
    if (!effectiveTeamId) return;
    setLocalRoleSkillOverrides((prev) => ({
      ...prev,
      [effectiveTeamId]: null,
    }));
    writeLocalWorkspaceRoleSkills(workspaceId, effectiveTeamId, null);
    void onSaveWorkspaceRoleSkillOverride?.(effectiveTeamId, null);
  };
  const repoSkillRoles: Array<{ readonly key: string; readonly label: string }> = [
    { key: "captain", label: t("wizard.repoSkillsCaptain") },
    ...selectedTeamRoles.map((role) => ({ key: role.id, label: role.id })),
  ];
  const selectedProfile =
    selectedProfileId.length > 0
      ? (profiles.find((profile) => profile.id === selectedProfileId) ?? null)
      : null;
  const effectiveProfileId = selectedProfile?.id ?? "";
  const selectedTierLabel = t(`tier.${selectedMode}.name` as "tier.delegation.name");
  const launchDisabled =
    launching ||
    teams.length === 0 ||
    reviewPolicyIssues.length > 0 ||
    roleSelectionInvalid;

  const selectedTierTextColor = resolveReadableTextOnSurface(
    theme.colors.accent,
    theme.colors.surface2,
  );
  const mutedOnSurface2 = resolveReadableTextOnSurface(
    theme.colors.foregroundMuted,
    theme.colors.surface2,
    { fallback: theme.colors.foreground },
  );
  const dangerTextColor = resolveReadableTextOnSurface(
    theme.colors.statusDanger,
    theme.colors.surface2,
  );
  const launchFgColor = resolveSolidButtonForeground(
    theme.colors.accent,
    theme.colors.accentForeground,
  );
  const standbyBackFgColor = resolveReadableTextOnSurface(
    theme.colors.foreground,
    theme.colors.surface1,
    { minRatio: 7 },
  );
  const cardConstraintStyle = compact
    ? undefined
    : { maxWidth: 840, width: "100%" as const, alignSelf: "center" as const };

  const renderRecentClosedRunsSection = () =>
    recentClosedRuns.length > 0 ? (
      <View style={{ paddingTop: 4, borderTopWidth: 1, borderTopColor: theme.colors.border, gap: 4 }}>
        <Pressable
          testID="orch-wizard-recent-runs-toggle"
          accessibilityRole="button"
          accessibilityLabel={t("wizard.recentRunsTitle", { count: recentClosedRuns.length })}
          accessibilityState={{ expanded: recentRunsOpen }}
          onPress={() => setRecentRunsOpen((open) => !open)}
          style={{
            minHeight: 44,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
          }}
        >
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }}>
            {t("wizard.recentRunsTitle", { count: recentClosedRuns.length })}
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }}>
            {recentRunsOpen ? t("common.collapse") : t("common.expand")}
          </Text>
        </Pressable>
        {recentRunsOpen
          ? recentClosedRuns.slice(0, 3).map((digest) => {
              const name = digest.displayName || digest.teamName;
              const modeLabel = t(`mode.${digest.mode}` as "mode.contract");
              const line = `${name} · ${modeLabel} · ${digest.completedTasks}/${digest.totalTasks}`;
              if (!onOpenClosedRun) {
                return (
                  <Text
                    key={digest.runId}
                    testID={`orch-wizard-recent-run-${digest.runId}`}
                    numberOfLines={1}
                    style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }}
                  >
                    {line}
                  </Text>
                );
              }
              return (
                <Pressable
                  key={digest.runId}
                  testID={`orch-wizard-recent-run-${digest.runId}`}
                  accessibilityRole="button"
                  accessibilityLabel={t("tasks.openClosedRunA11y", { name })}
                  onPress={() => onOpenClosedRun(digest.runId)}
                  style={({ pressed }) => ({
                    minHeight: 44,
                    paddingHorizontal: 10,
                    paddingVertical: 8,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface2,
                    justifyContent: "center",
                    opacity: pressed ? 0.8 : 1,
                  })}
                >
                  <Text
                    numberOfLines={1}
                    style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.sm ?? 12 }}
                  >
                    {line}
                  </Text>
                </Pressable>
              );
            })
          : null}
      </View>
    ) : null;

  if (standbyCaptain && !showWizardOverride) {
    const rawStandbyTeam = standbyCaptain.teamName?.trim() ?? "";
    const matchedStandbyTeam = rawStandbyTeam
      ? teams.find(
          (team) =>
            teamKey(team) === rawStandbyTeam || team.name === rawStandbyTeam,
        )
      : undefined;
    const standbyTeamName =
      (matchedStandbyTeam ? teamDisplayName(matchedStandbyTeam) : rawStandbyTeam) ||
      (selectedTeam ? teamDisplayName(selectedTeam) : "") ||
      t("wizard.standbyDefaultTeam");
    const standbyMode: SelectableEscalatorMode =
      standbyCaptain.mode ?? selectedMode;
    const standbyTierLabel = t(`tier.${standbyMode}.name` as "tier.delegation.name");
    const standbyMetaText = t("wizard.standbyMeta", {
      team: standbyTeamName,
      tier: standbyTierLabel,
    });
    const standbyStatusKey =
      standbyCaptain.status === "running"
        ? "wizard.standbyStatusRunning"
        : standbyCaptain.status === "initializing"
          ? "wizard.standbyStatusInitializing"
          : standbyCaptain.status === "error"
            ? "wizard.standbyStatusError"
            : "wizard.standbyStatusIdle";
    const statusTone =
      standbyCaptain.status === "error"
        ? theme.colors.statusWarning
        : theme.colors.statusSuccess;
    const statusTextColor = resolveReadableTextOnSurface(
      statusTone,
      theme.colors.surface2,
    );

    return (
      <View
        testID="orch-captain-standby-card"
        style={{
          ...cardConstraintStyle,
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.accent,
          borderWidth: 1,
          borderRadius: compact ? 10 : 12,
          padding: compact ? 12 : 16,
          gap: compact ? 10 : 14,
        }}
      >
        <View style={{ gap: 6 }}>
          <View
            style={{
              flexDirection: "row",
              flexWrap: "wrap",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
            }}
          >
            <Text
              style={{
                flexShrink: 1,
                color: theme.colors.foreground,
                fontSize: theme.fontSize?.lg ?? 16,
                fontWeight: "700",
              }}
            >
              {t("wizard.standbyTitle")}
            </Text>
            <View
              style={{
                paddingHorizontal: 8,
                paddingVertical: 3,
                borderRadius: 999,
                borderWidth: 1,
                borderColor: statusTone,
                backgroundColor: theme.colors.surface2,
              }}
            >
              <Text
                style={{
                  color: statusTextColor,
                  fontSize: theme.fontSize?.sm ?? 12,
                  fontWeight: "600",
                }}
              >
                {t(standbyStatusKey)}
              </Text>
            </View>
          </View>
          <View
            style={{
              alignSelf: "flex-start",
              paddingHorizontal: 10,
              paddingVertical: 4,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface2,
            }}
          >
            <Text
              style={{
                color: selectedTierTextColor,
                fontSize: theme.fontSize?.sm ?? 12,
                fontWeight: "600",
              }}
            >
              {standbyMetaText}
            </Text>
          </View>
          <Text
            style={{
              color: theme.colors.foregroundMuted,
              fontSize: theme.fontSize?.sm ?? 12,
              lineHeight: (theme.fontSize?.sm ?? 12) * 1.45,
            }}
          >
            {t("wizard.standbySubtitle")}
          </Text>
        </View>

        <View
          style={{
            flexDirection: compact ? "column" : "row",
            gap: 8,
            alignItems: compact ? "stretch" : "center",
          }}
        >
          <Pressable
            testID="orch-standby-open-captain-btn"
            accessibilityRole="button"
            accessibilityLabel={t("wizard.standbyOpenCaptainBtn")}
            accessibilityState={{ disabled: !onOpenStandbyCaptain }}
            disabled={!onOpenStandbyCaptain}
            onPress={() => {
              onOpenStandbyCaptain?.(standbyCaptain.agentId);
            }}
            style={({ pressed }) => ({
              minHeight: 44,
              paddingHorizontal: 16,
              paddingVertical: 10,
              borderRadius: 8,
              backgroundColor: theme.colors.accent,
              alignItems: "center",
              justifyContent: "center",
              flex: compact ? undefined : 1,
              opacity: !onOpenStandbyCaptain ? 0.5 : pressed ? 0.8 : 1,
            })}
          >
            <Text
              style={{
                color: launchFgColor,
                fontSize: theme.fontSize?.base ?? 14,
                fontWeight: "700",
              }}
            >
              {t("wizard.standbyOpenCaptainBtn")}
            </Text>
          </Pressable>

          <Pressable
            testID="orch-standby-new-wizard-btn"
            accessibilityRole="button"
            accessibilityLabel={t("wizard.standbyNewWizardBtn")}
            onPress={() => setShowWizardOverride(true)}
            style={({ pressed }) => ({
              minHeight: 44,
              paddingHorizontal: 14,
              paddingVertical: 10,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface2,
              alignItems: "center",
              justifyContent: "center",
              opacity: pressed ? 0.8 : 1,
            })}
          >
            <Text
              style={{
                color: theme.colors.foreground,
                fontSize: theme.fontSize?.base ?? 14,
                fontWeight: "600",
              }}
            >
              {t("wizard.standbyNewWizardBtn")}
            </Text>
          </Pressable>
        </View>

        {renderRecentClosedRunsSection()}
      </View>
    );
  }

  return (
    <View
      testID="orch-wizard-card"
      onLayout={(event) => {
        const nextWidth = event?.nativeEvent?.layout?.width;
        if (typeof nextWidth === "number" && Number.isFinite(nextWidth) && nextWidth > 0) {
          setContainerWidth(nextWidth);
        }
      }}
      style={{
        ...cardConstraintStyle,
        backgroundColor: theme.colors.surface1,
        borderColor: theme.colors.border,
        borderWidth: 1,
        borderRadius: compact ? 10 : 12,
        padding: compact ? 12 : 16,
        gap: compact ? 10 : 14,
      }}
    >
      <View
        style={{
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <View style={{ flex: 1, minWidth: 180, gap: 2 }}>
          <Text
            style={{
              color: theme.colors.foreground,
              fontSize: theme.fontSize?.lg ?? 16,
              fontWeight: "700",
            }}
          >
            {t("wizard.title")}
          </Text>
          <Text
            style={{
              color: theme.colors.foregroundMuted,
              fontSize: theme.fontSize?.sm ?? 12,
            }}
          >
            {t("wizard.subtitle")}
          </Text>
        </View>
        {standbyCaptain ? (
          <Pressable
            testID="orch-standby-back-btn"
            accessibilityRole="button"
            accessibilityLabel={t("wizard.standbyBackBtn")}
            onPress={() => setShowWizardOverride(false)}
            style={({ pressed }) => ({
              minHeight: 44,
              justifyContent: "center",
              paddingHorizontal: 12,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
              opacity: pressed ? 0.8 : 1,
            })}
          >
            <Text
              style={{
                color: standbyBackFgColor,
                fontSize: theme.fontSize?.sm ?? 12,
                fontWeight: "600",
              }}
            >
              {t("wizard.standbyBackBtn")}
            </Text>
          </Pressable>
        ) : null}
      </View>

      {/* Team selector */}
      <View style={{ gap: 6 }}>
        <Text
          style={{
            color: theme.colors.foregroundMuted,
            fontSize: theme.fontSize?.sm ?? 12,
            fontWeight: "600",
          }}
        >
          {t("wizard.teamLabel")}
        </Text>
        <Pressable
          testID="orch-wizard-team-select"
          accessibilityRole="button"
          accessibilityLabel={t("wizard.teamLabel")}
          accessibilityState={{ expanded: teamPickerOpen, disabled: teams.length === 0 }}
          disabled={teams.length === 0}
          onPress={() => setTeamPickerOpen((open) => !open)}
          style={({ pressed }) => ({
            minHeight: 44,
            paddingHorizontal: 12,
            paddingVertical: 10,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: teamPickerOpen ? theme.colors.accent : theme.colors.border,
            backgroundColor: theme.colors.surface2,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            opacity: pressed ? 0.8 : 1,
          })}
        >
          <Text
            numberOfLines={1}
            style={{
              flex: 1,
              color: selectedTeam ? theme.colors.foreground : mutedOnSurface2,
              fontSize: theme.fontSize?.base ?? 14,
              fontWeight: "500",
            }}
          >
            {selectedTeam ? teamDisplayName(selectedTeam) : t("wizard.noTeams")}
          </Text>
          <Text style={{ color: mutedOnSurface2, fontSize: theme.fontSize?.sm ?? 12 }}>
            {teamPickerOpen ? t("common.collapse") : t("common.expand")}
          </Text>
        </Pressable>

        {teamPickerOpen && teams.length > 0 ? (
          <ScrollView
            style={{ maxHeight: 200 }}
            keyboardShouldPersistTaps="handled"
            nestedScrollEnabled
            contentContainerStyle={{ gap: 6 }}
          >
            {teams.map((team) => {
              const active = team.id === selectedTeam?.id;
              return (
                <Pressable
                  key={team.id}
                  testID={`orch-wizard-team-option-${team.id}`}
                  accessibilityRole="button"
                  accessibilityLabel={teamDisplayName(team)}
                  accessibilityState={{ selected: active }}
                  aria-pressed={active}
                  onPress={() => {
                    setTeamTouched(true);
                    setModeTouched(true);
                    setSelectedTeamId(team.id);
                    setSelectedMode(team.defaultMode);
                    setSelectedGate(team.defaultGate);
                    setGateTouched(false);
                    setSelectedProfileId(
                      (() => {
                        const raw = (
                          team as LogicalTeamSummary & {
                            defaultCaptainProfileId?: string;
                          }
                        ).defaultCaptainProfileId;
                        return typeof raw === "string" ? raw.trim() : "";
                      })(),
                    );
                    setProfileTouched(false);
                    setTeamPickerOpen(false);
                  }}
                  style={{
                    minHeight: 44,
                    paddingHorizontal: 12,
                    paddingVertical: 8,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: active ? theme.colors.accent : theme.colors.border,
                    backgroundColor: active ? theme.colors.surface2 : theme.colors.surface0,
                    justifyContent: "center",
                    gap: 2,
                  }}
                >
                  <Text
                    style={{
                      color: theme.colors.foreground,
                      fontSize: theme.fontSize?.base ?? 14,
                      fontWeight: active ? "700" : "500",
                    }}
                  >
                    {teamDisplayName(team)}
                  </Text>
                  {team.description ? (
                    <Text
                      numberOfLines={2}
                      style={{
                        color: mutedOnSurface2,
                        fontSize: theme.fontSize?.sm ?? 12,
                      }}
                    >
                      {team.description}
                    </Text>
                  ) : null}
                </Pressable>
              );
            })}
          </ScrollView>
        ) : null}
      </View>

      {/* Profile preset selector */}
      <View testID="orch-wizard-profile-section" style={{ gap: 6 }}>
        <Text
          style={{
            color: theme.colors.foregroundMuted,
            fontSize: theme.fontSize?.sm ?? 12,
            fontWeight: "600",
          }}
        >
          {t("wizard.launchProfileLabel")}
        </Text>
        <View
          testID="orch-wizard-profile-options"
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            gap: 6,
          }}
        >
          <Pressable
            testID="orch-wizard-profile-option-auto"
            accessibilityRole="radio"
            accessibilityLabel={t("wizard.launchProfileAuto")}
            accessibilityState={{
              selected: selectedProfile === null,
              checked: selectedProfile === null,
            }}
            onPress={() => {
              setProfileTouched(true);
              setSelectedProfileId("");
            }}
            style={({ pressed }) => ({
              minHeight: 44,
              paddingHorizontal: 12,
              paddingVertical: 8,
              borderRadius: 8,
              borderWidth: 1,
              borderColor:
                selectedProfile === null
                  ? theme.colors.accent
                  : theme.colors.border,
              backgroundColor:
                selectedProfile === null
                  ? theme.colors.surface2
                  : theme.colors.surface0,
              justifyContent: "center",
              opacity: pressed ? 0.8 : 1,
            })}
          >
            <Text
              style={{
                color:
                  selectedProfile === null
                    ? selectedTierTextColor
                    : theme.colors.foreground,
                fontSize: theme.fontSize?.sm ?? 12,
                fontWeight: "600",
              }}
            >
              {t("wizard.launchProfileAuto")}
            </Text>
          </Pressable>
          {profiles.map((profile) => {
            const active = selectedProfile?.id === profile.id;
            return (
              <Pressable
                key={profile.id}
                testID={`orch-wizard-profile-option-${profile.id}`}
                accessibilityRole="radio"
                accessibilityLabel={profile.name || profile.id}
                accessibilityState={{ selected: active, checked: active }}
                onPress={() => {
                  setProfileTouched(true);
                  setSelectedProfileId(profile.id);
                }}
                style={({ pressed }) => ({
                  minHeight: 44,
                  paddingHorizontal: 12,
                  paddingVertical: 8,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: active ? theme.colors.accent : theme.colors.border,
                  backgroundColor: active
                    ? theme.colors.surface2
                    : theme.colors.surface0,
                  gap: 2,
                  justifyContent: "center",
                  opacity: pressed ? 0.8 : 1,
                })}
              >
                <Text
                  style={{
                    color: active
                      ? selectedTierTextColor
                      : theme.colors.foreground,
                    fontSize: theme.fontSize?.sm ?? 12,
                    fontWeight: active ? "700" : "600",
                  }}
                >
                  {profile.name || profile.id}
                </Text>
              </Pressable>
            );
          })}
        </View>
        {selectedProfile ? (
          <View
            testID="orch-wizard-profile-inherited"
            style={{
              gap: 2,
              padding: 8,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface2,
            }}
          >
            <Text
              testID="orch-wizard-profile-inherited-line"
              style={{
                color: theme.colors.foreground,
                fontSize: theme.fontSize?.sm ?? 12,
                fontWeight: "600",
                flexShrink: 1,
              }}
            >
              {t("wizard.launchProfileInheritedLine", {
                provider: selectedProfile.provider || t("teamWorkbench.emptyValue"),
                model: selectedProfile.model || t("teamWorkbench.emptyValue"),
                thinking:
                  selectedProfile.thinkingOptionId || t("teamWorkbench.thinkingDefault"),
              })}
            </Text>
            <Text
              style={{
                color: mutedOnSurface2,
                fontSize: theme.fontSize?.sm ?? 12,
                lineHeight: (theme.fontSize?.sm ?? 12) * 1.35,
                flexShrink: 1,
              }}
            >
              {t("wizard.launchProfileInheritedHint")}
            </Text>
          </View>
        ) : null}
      </View>

      {/* Tier selector cards (stacked column in compact mode) */}
      <View style={{ gap: 6 }}>
        <Text
          style={{
            color: theme.colors.foregroundMuted,
            fontSize: theme.fontSize?.sm ?? 12,
            fontWeight: "600",
          }}
        >
          {t("wizard.tierLabel")}
        </Text>
        <View
          testID="orch-wizard-tier-group"
          role="radiogroup"
          accessibilityRole="radiogroup"
          accessibilityLabel={t("wizard.tierLabel")}
          style={{
            flexDirection: stackTiers ? "column" : "row",
            gap: 8,
          }}
        >
          {TIER_ORDER.map((mode) => {
            const selected = selectedMode === mode;
            const label = t(`tier.${mode}.name` as "tier.delegation.name");
            const tagline = t(`tier.${mode}.tagline` as "tier.delegation.tagline");
            return (
              <Pressable
                key={mode}
                testID={`orch-wizard-tier-${mode}`}
                accessibilityRole="radio"
                accessibilityLabel={label}
                accessibilityState={{ selected, checked: selected }}
                aria-checked={selected}
                aria-selected={selected}
                onPress={() => {
                  setModeTouched(true);
                  setSelectedMode(mode);
                }}
                style={({ pressed }) => ({
                  flex: stackTiers ? undefined : 1,
                  minHeight: 44,
                  paddingHorizontal: 10,
                  paddingVertical: 10,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: selected ? theme.colors.accent : theme.colors.border,
                  backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface0,
                  gap: 4,
                  opacity: pressed ? 0.8 : 1,
                })}
              >
                <Text
                  style={{
                    color: selected ? selectedTierTextColor : theme.colors.foreground,
                    fontSize: theme.fontSize?.base ?? 14,
                    fontWeight: "700",
                  }}
                >
                  {label}
                </Text>
                <Text
                  style={{
                    color: mutedOnSurface2,
                    fontSize: theme.fontSize?.sm ?? 12,
                    lineHeight: (theme.fontSize?.sm ?? 12) * 1.35,
                  }}
                >
                  {tagline}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      {selectedTeam && launchRolePreset ? (
        <View
          testID="orch-wizard-role-preset"
          style={{
            gap: 8,
            padding: 10,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface2,
          }}
        >
          <Text
            style={{
              color: theme.colors.foreground,
              fontSize: theme.fontSize?.sm ?? 12,
              fontWeight: "600",
            }}
          >
            {t("wizard.enabledRolesLabel", { tier: selectedTierLabel })}
          </Text>
          <Text
            testID="orch-wizard-role-mask-hint"
            style={{ color: mutedOnSurface2, fontSize: theme.fontSize?.sm ?? 12 }}
          >
            {t("wizard.enabledRolesHint")}
          </Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {selectedTeam.roles.map((role) => {
              const enabled = effectiveEnabledRoles.includes(role.id);
              return (
                <Pressable
                  key={role.id}
                  testID={
                    enabled
                      ? `orch-wizard-enabled-role-${role.id}`
                      : `orch-wizard-role-chip-${role.id}`
                  }
                  accessibilityRole="button"
                  accessibilityLabel={t("wizard.roleToggleA11y", {
                    role: role.id,
                  })}
                  accessibilityState={{ selected: enabled, checked: enabled }}
                  onPress={() => handleToggleRole(role.id)}
                  style={({ pressed }) => ({
                    minHeight: 36,
                    paddingHorizontal: 10,
                    paddingVertical: 6,
                    borderRadius: 999,
                    borderWidth: 1,
                    borderColor: enabled
                      ? theme.colors.accent
                      : theme.colors.border,
                    backgroundColor: enabled
                      ? theme.colors.surface1
                      : theme.colors.surface2,
                    alignItems: "center",
                    justifyContent: "center",
                    opacity: pressed ? 0.75 : 1,
                  })}
                >
                  <Text
                    style={{
                      color: enabled
                        ? selectedTierTextColor
                        : mutedOnSurface2,
                      fontSize: theme.fontSize?.sm ?? 12,
                      fontWeight: enabled ? "700" : "500",
                    }}
                  >
                    {role.id}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          {effectiveEnabledRoles.length === 0 ? (
            <Text
              testID="orch-wizard-no-enabled-roles"
              style={{ color: mutedOnSurface2, fontSize: theme.fontSize?.sm ?? 12 }}
            >
              {t("wizard.noRolesEnabled")}
            </Text>
          ) : null}
          {activeRoleSelectionError || roleSelectionInvalid ? (
            <Text
              testID="orch-wizard-role-mask-warning"
              accessibilityRole="alert"
              style={{ color: dangerTextColor, fontSize: theme.fontSize?.sm ?? 12 }}
            >
              {t("wizard.atLeastOneRoleRequired")}
            </Text>
          ) : null}

        </View>
      ) : null}

      <View
        testID="orch-wizard-mode-lock-hint"
        style={{
          gap: 4,
          padding: 10,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.accent,
          backgroundColor: theme.colors.surface2,
        }}
      >
        <Text
          style={{
            color: selectedTierTextColor,
            fontSize: theme.fontSize?.sm ?? 12,
            fontWeight: "700",
          }}
        >
          {t("wizard.modeLockTitle")}
        </Text>
        <Text
          style={{
            color: mutedOnSurface2,
            fontSize: theme.fontSize?.sm ?? 12,
            lineHeight: (theme.fontSize?.sm ?? 12) * 1.35,
          }}
        >
          {t("wizard.modeLockHint", { tier: selectedTierLabel })}
        </Text>
      </View>

      {errorMessage ? (
        <View
          accessibilityRole="alert"
          style={{
            borderColor: theme.colors.statusDanger,
            borderWidth: 1,
            borderRadius: 8,
            padding: 10,
            backgroundColor: theme.colors.surface2,
          }}
        >
          <Text style={{ color: dangerTextColor, fontSize: theme.fontSize?.sm ?? 12 }}>
            {errorMessage}
          </Text>
        </View>
      ) : null}

      {showGateSelector ? (
        <View
          testID="orch-wizard-gate-selector"
          style={{
            gap: 6,
            padding: 10,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface2,
          }}
        >
          <Text
            style={{
              color: theme.colors.foreground,
              fontSize: theme.fontSize?.sm ?? 12,
              fontWeight: "600",
            }}
          >
            {t("wizard.gateLabel")}
          </Text>
          <View
            accessibilityRole="radiogroup"
            accessibilityLabel={t("wizard.gateLabel")}
            style={{
              flexDirection: "row",
              flexWrap: "wrap",
              gap: 6,
            }}
          >
            {GATE_ORDER.map((gate) => {
              const selected = selectedGate === gate;
              const label = t(gateLabelKey(gate));
              return (
                <Pressable
                  key={gate}
                  testID={`orch-wizard-gate-${gate}`}
                  accessibilityRole="radio"
                  accessibilityLabel={label}
                  accessibilityState={{ checked: selected }}
                  onPress={() => {
                    setSelectedGate(gate);
                    setGateTouched(true);
                  }}
                  style={({ pressed }) => ({
                    flex: 1,
                    minWidth: 92,
                    minHeight: 44,
                    paddingHorizontal: 10,
                    paddingVertical: 8,
                    borderRadius: 8,
                    borderWidth: selected ? 2 : 1,
                    borderColor: selected
                      ? theme.colors.accent
                      : theme.colors.border,
                    backgroundColor: selected
                      ? theme.colors.surface1
                      : theme.colors.surface2,
                    alignItems: "center",
                    justifyContent: "center",
                    opacity: pressed ? 0.85 : 1,
                  })}
                >
                  <Text
                    numberOfLines={1}
                    style={{
                      color: selected
                        ? selectedTierTextColor
                        : theme.colors.foreground,
                      fontSize: theme.fontSize?.sm ?? 12,
                      fontWeight: selected ? "700" : "500",
                    }}
                  >
                    {label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          <Text
            testID="orch-wizard-gate-desc"
            style={{
              color: mutedOnSurface2,
              fontSize: theme.fontSize?.sm ?? 12,
              lineHeight: (theme.fontSize?.sm ?? 12) * 1.35,
            }}
          >
            {selectedGate === "auto"
              ? t("wizard.gateAutoHint")
              : t(gateDescKey(selectedGate))}
          </Text>
        </View>
      ) : null}

      {showGateSelector && selectedTeam ? (
        <View
          testID="orch-wizard-review-policy-bar"
          style={{
            gap: 8,
            padding: 10,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface2,
          }}
        >
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              flexWrap: "wrap",
              justifyContent: "space-between",
              gap: 6,
            }}
          >
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                flexWrap: "wrap",
                gap: 6,
                flex: 1,
                minWidth: 0,
              }}
            >
              <Text
                testID="orch-wizard-review-policy-summary"
                style={{
                  color: theme.colors.foreground,
                  fontSize: theme.fontSize?.sm ?? 12,
                  fontWeight: "600",
                  flexShrink: 1,
                }}
              >
                {t("reviewPolicy.summaryPrefix", {
                  summary: formatReviewPolicySummary(
                    effectiveReviewPolicy,
                    selectedMode === "team" ? "team" : "contract",
                    t as (key: string, vars?: Record<string, string | number>) => string,
                  ),
                })}
              </Text>
              {isReviewPolicyCustomized ? (
                <StatusBadge
                  theme={theme}
                  layout={layout}
                  tone="info"
                  testID="orch-wizard-review-policy-customized"
                  label={t("reviewPolicy.workspaceCustomizedBadge")}
                />
              ) : null}
            </View>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              {isReviewPolicyCustomized ? (
                <Pressable
                  testID="orch-wizard-review-policy-reset"
                  accessibilityRole="button"
                  accessibilityLabel={t("reviewPolicy.resetToTeamDefaultBtn")}
                  onPress={handleResetReviewPolicy}
                  style={({ pressed }) => ({
                    minHeight: 36,
                    paddingHorizontal: 8,
                    paddingVertical: 4,
                    borderRadius: 6,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface1,
                    justifyContent: "center",
                    opacity: pressed ? 0.8 : 1,
                  })}
                >
                  <Text
                    style={{
                      color: mutedOnSurface2,
                      fontSize: theme.fontSize?.sm ?? 12,
                      fontWeight: "600",
                    }}
                  >
                    {t("reviewPolicy.resetToTeamDefaultBtn")}
                  </Text>
                </Pressable>
              ) : null}
              <Pressable
                testID="orch-wizard-review-policy-toggle"
                accessibilityRole="button"
                accessibilityLabel={
                  reviewPolicyExpanded
                    ? t("reviewPolicy.collapseBtn")
                    : t("reviewPolicy.customizeBtn")
                }
                accessibilityState={{ expanded: reviewPolicyExpanded }}
                onPress={() => setReviewPolicyExpanded((open) => !open)}
                style={({ pressed }) => ({
                  minHeight: 36,
                  paddingHorizontal: 10,
                  paddingVertical: 4,
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                  justifyContent: "center",
                  opacity: pressed ? 0.8 : 1,
                })}
              >
                <Text
                  style={{
                    color: selectedTierTextColor,
                    fontSize: theme.fontSize?.sm ?? 12,
                    fontWeight: "600",
                  }}
                >
                  {reviewPolicyExpanded
                    ? t("reviewPolicy.collapseBtn")
                    : t("reviewPolicy.customizeBtn")}
                </Text>
              </Pressable>
            </View>
          </View>
          {reviewPolicyExpanded ? (
            <View testID="orch-wizard-review-policy-panel">
              <ReviewPolicyEditor
                theme={theme}
                layout={layout}
                roles={selectedTeamRoles}
                value={effectiveReviewPolicy}
                modeScope={selectedMode === "team" ? "team" : "contract"}
                enabledRolesMask={effectiveEnabledRoles}
                testIDPrefix="orch-wizard-review-policy"
                onChange={handleReviewPolicyChange}
              />
            </View>
          ) : null}
        </View>
      ) : null}

      {workspaceRepoSkills.length > 0 ? (
        <View
          testID="orch-wizard-repo-skills"
          style={{
            gap: 8,
            padding: 10,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface2,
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
            <Pressable
              testID="orch-wizard-repo-skills-toggle"
              accessibilityRole="button"
              accessibilityLabel={t("wizard.repoSkillsToggleA11y")}
              accessibilityState={{ expanded: repoSkillsOpen }}
              onPress={() => setRepoSkillsOpen((open) => !open)}
              style={{
                minHeight: 36,
                flex: 1,
                minWidth: 0,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 6,
              }}
            >
              <Text
                style={{
                  color: theme.colors.foreground,
                  fontSize: theme.fontSize?.sm ?? 12,
                  fontWeight: "600",
                  flexShrink: 1,
                }}
              >
                {t("wizard.repoSkillsToggle", {
                  count: workspaceRepoSkills.length,
                })}
              </Text>
              <Text
                style={{
                  color: mutedOnSurface2,
                  fontSize: theme.fontSize?.sm ?? 12,
                }}
              >
                {repoSkillsOpen ? t("common.collapse") : t("common.expand")}
              </Text>
            </Pressable>
            {hasWorkspaceRoleSkillOverride ? (
              <Pressable
                testID="orch-wizard-repo-skills-reset"
                accessibilityRole="button"
                accessibilityLabel={t("wizard.repoSkillsResetA11y")}
                onPress={handleResetWorkspaceRoleSkills}
                style={({ pressed }) => ({
                  minHeight: 36,
                  paddingHorizontal: 8,
                  paddingVertical: 4,
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                  justifyContent: "center",
                  opacity: pressed ? 0.8 : 1,
                })}
              >
                <Text
                  style={{
                    color: mutedOnSurface2,
                    fontSize: theme.fontSize?.sm ?? 12,
                    fontWeight: "600",
                  }}
                >
                  {t("wizard.repoSkillsReset")}
                </Text>
              </Pressable>
            ) : null}
          </View>
          {repoSkillsOpen ? (
            <View testID="orch-wizard-repo-skills-panel" style={{ gap: 8, minWidth: 0 }}>
              <Text
                style={{
                  color: mutedOnSurface2,
                  fontSize: theme.fontSize?.sm ?? 12,
                  lineHeight: (theme.fontSize?.sm ?? 12) * 1.35,
                  flexShrink: 1,
                }}
              >
                {t("wizard.repoSkillsHint")}
              </Text>
              {repoSkillRoles.map(({ key, label }) => {
                const mounted = storedWorkspaceRoleSkills[key] ?? [];
                return (
                  <View
                    key={key}
                    testID={`orch-wizard-repo-skills-role-${key}`}
                    style={{ gap: 4, minWidth: 0 }}
                  >
                    <Text
                      style={{
                        color: theme.colors.foreground,
                        fontSize: theme.fontSize?.sm ?? 12,
                        fontWeight: "600",
                        flexShrink: 1,
                      }}
                    >
                      {label}
                    </Text>
                    <View
                      style={{
                        flexDirection: "row",
                        flexWrap: "wrap",
                        gap: 6,
                        minWidth: 0,
                      }}
                    >
                      {workspaceRepoSkills.map((skill) => {
                        const active = mounted.includes(skill.id);
                        const foreground = resolveReadableTextOnSurface(
                          active
                            ? theme.colors.accent
                            : theme.colors.foreground,
                          active
                            ? theme.colors.surface2
                            : theme.colors.surface0,
                          { fallback: theme.colors.foreground },
                        );
                        return (
                          <Pressable
                            key={skill.id}
                            testID={`orch-wizard-repo-skill-${key}-${skill.id}`}
                            accessibilityRole="checkbox"
                            accessibilityLabel={t(
                              "wizard.repoSkillsSkillA11y",
                              { role: label, name: skill.name },
                            )}
                            accessibilityState={{ checked: active }}
                            onPress={() =>
                              handleToggleWorkspaceRoleSkill(key, skill.id)
                            }
                            style={({ pressed }) => ({
                              minHeight: 36,
                              maxWidth: "100%",
                              minWidth: 0,
                              flexShrink: 1,
                              flexDirection: "row",
                              alignItems: "center",
                              gap: 4,
                              paddingHorizontal: 8,
                              paddingVertical: 4,
                              borderRadius: 999,
                              borderWidth: 1,
                              borderColor: active
                                ? theme.colors.accent
                                : theme.colors.border,
                              backgroundColor: active
                                ? theme.colors.surface2
                                : theme.colors.surface0,
                              opacity: pressed ? 0.8 : 1,
                            })}
                          >
                            <Text
                              style={{
                                color: foreground,
                                fontSize: theme.fontSize?.sm ?? 12,
                                fontWeight: active ? "700" : "500",
                                flexShrink: 1,
                              }}
                            >
                              {`${active ? "✓ " : ""}${skill.name}`}
                            </Text>
                            <Text
                              style={{
                                color: mutedOnSurface2,
                                fontSize: theme.fontSize?.sm ?? 12,
                              }}
                            >
                              {t("teamWorkbench.skillsScopeRepo")}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                  </View>
                );
              })}
            </View>
          ) : null}
        </View>
      ) : null}

      <View
        style={{
          flexDirection: compact ? "column" : "row",
          gap: 8,
          alignItems: compact ? "stretch" : "center",
        }}
      >
        <Pressable
          testID="orch-wizard-launch-btn"
          accessibilityRole="button"
          accessibilityLabel={t("wizard.launchBtn")}
          accessibilityState={{ disabled: launchDisabled, busy: launching }}
          disabled={launchDisabled}
          onPress={() => {
            void onLaunch({
              teamId: effectiveTeamId,
              mode: selectedMode,
              gate: effectiveGate,
              enabledRoles: effectiveEnabledRoles,
              ...(showGateSelector ? { reviewPolicy: effectiveReviewPolicy } : {}),
              ...(effectiveProfileId
                ? { captainProfileId: effectiveProfileId }
                : {}),
              workspaceRoleSkills: storedWorkspaceRoleSkills,
            });
          }}
          style={({ pressed }) => ({
            minHeight: 44,
            paddingHorizontal: 16,
            paddingVertical: 10,
            borderRadius: 8,
            backgroundColor: theme.colors.accent,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "center",
            gap: 8,
            flex: compact ? undefined : 1,
            opacity: launchDisabled ? 0.5 : pressed ? 0.8 : 1,
          })}
        >
          {launching ? <ActivityIndicator size="small" color={launchFgColor} /> : null}
          <Text
            style={{
              color: launchFgColor,
              fontSize: theme.fontSize?.base ?? 14,
              fontWeight: "700",
            }}
          >
            {launching ? t("wizard.launching") : t("wizard.launchBtn")}
          </Text>
        </Pressable>

        {onOpenGlobalTeams ? (
          <Pressable
            testID="orch-wizard-open-teams-btn"
            accessibilityRole="button"
            accessibilityLabel={t("wizard.openTeamsCta")}
            onPress={onOpenGlobalTeams}
            style={{
              minHeight: 44,
              paddingHorizontal: 14,
              paddingVertical: 10,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface2,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.base ?? 14, fontWeight: "600" }}>
              {t("wizard.openTeamsCta")}
            </Text>
          </Pressable>
        ) : null}
      </View>

      {renderRecentClosedRunsSection()}
    </View>
  );
}

export default LaunchWizardCard;
