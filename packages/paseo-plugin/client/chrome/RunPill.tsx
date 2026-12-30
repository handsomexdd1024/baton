import { useEffect, useState, type ComponentType } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Pressable, Text, View } from "react-native";
import {
  useRpc,
  useTranslation,
  type PluginChatFooterItemProps,
  type PluginComposerPillItemProps,
  type PluginComposerPillPopoverProps,
} from "@getpaseo/plugin/client";
import { ComposerPill } from "@getpaseo/plugin/client/ui";
import {
  resolveReadableTextOnSurface,
  resolveSolidButtonForeground,
  type UiTheme,
} from "../ui-kit.js";
import {
  orchRunControlRpc,
  orchRunDetailRpc,
  orchRunsListRpc,
  RunSummarySchema,
} from "../../shared/rpc.js";
import type {
  ApprovalKind,
  ApprovalRequest,
  RunMode,
  RunStatus,
} from "../../shared/contracts.js";
import type {
  OrchestratorPanelParams,
  OrchestratorTabId,
  SelectableEscalatorMode,
  StandbyCaptainInfo,
} from "../../shared/ui-contracts.js";
import type { z } from "zod";
import { messages, type I18nKey } from "../i18n.js";
import { RUNS_SCREEN_ID } from "./SidebarEntry.js";
import {
  STANDBY_CACHE_REPLICATION_GRACE_MS,
  clearStandbyCaptainCache,
  extractStandbyCaptainFromEntries,
  extractStandbyCaptainInfo,
  findStandbyCaptainByAgentId,
  formatOrchEvent,
  getOrchestratorPaseoApi,
  getStandbyCaptainCache,
  getStandbyCaptainCacheEntry,
  markStandbyCaptainObserved,
  resolveStandbyCaptain,
  standbyCaptainKey,
  subscribeStandbyCaptainCache,
  type StandbyCaptainCacheEntry,
} from "../hooks/useOrchestratorState.js";
import {
  normalizeRoot,
  QUERY_SCOPE,
  runDetailKey,
  runsListKey,
  selectPreferredWorkspaceRun,
  useWorkspaceRoots,
} from "../query-keys.js";

type RunSummary = z.infer<typeof RunSummarySchema>;

const MERGE_STRATEGY_LABEL = {
  rebase: "Rebase",
  merge: "Merge",
} as const;

function tierCodeForMode(mode: RunMode): string {
  if (mode === "delegation") return "L1";
  if (mode === "team") return "L2";
  if (mode === "contract") return "L3";
  return "L0";
}

function approvalKindLabel(t: (key: I18nKey) => string, kind: ApprovalKind): string {
  if (kind === "plan") return t("approvalKind.plan");
  if (kind === "risk_action") return t("approvalKind.risk_action");
  return t("approvalKind.user_confirm");
}

function modeLabel(t: (key: I18nKey) => string, mode: RunMode): string {
  if (mode === "none") return t("mode.none");
  if (mode === "delegation") return t("mode.delegation");
  if (mode === "team") return t("mode.team");
  return t("mode.contract");
}

function statusLabel(t: (key: I18nKey) => string, status: RunStatus): string {
  if (status === "draft") return t("runs.statusDraft");
  if (status === "awaiting_brief") return t("runs.statusAwaitingBrief");
  if (status === "active") return t("runs.statusActive");
  if (status === "paused") return t("runs.statusPaused");
  return t("runs.statusClosed");
}

function fs(
  theme: UiTheme,
  key: keyof NonNullable<UiTheme["fontSize"]>,
  fallback: number,
): number {
  return theme.fontSize?.[key] ?? fallback;
}

function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function statusDotColor(theme: UiTheme, status: RunStatus): string {
  if (status === "active") return theme.colors.statusSuccess;
  if (status === "paused") return theme.colors.statusWarning;
  if (status === "awaiting_brief") return theme.colors.accent;
  return theme.colors.foregroundMuted;
}

export interface RunPillDeliverContext {
  readyToDeliver?: boolean;
  mergeIssueCount?: number;
  offlineOrAttentionMemberCount?: number;
  unreadErrorCount?: number;
}

/**
 * Resolve the target OrchestratorPanel tab when clicking the composer RunPill / popover CTA:
 * - Blocked / paused / awaiting brief / pending approval / stalled tasks -> `"tasks"`
 * - Active L2/L3 run when run detail confirms deliver readiness or merge-queue issues -> `"deliver"`
 * - Active run with offline/attention members -> `"members"`
 * - Active run with unread error signals -> `"activity"`
 * - Otherwise (including active runs with 0 active leases whose completion state is unknown) -> `"tasks"`
 */
export function resolveRunPillTargetTab(
  run: Pick<
    RunSummary,
    | "status"
    | "mode"
    | "taskCount"
    | "activeTaskCount"
    | "stalledTaskCount"
    | "pendingApprovalCount"
  >,
  detail?: RunPillDeliverContext,
): OrchestratorTabId {
  if (
    run.status === "paused" ||
    run.status === "awaiting_brief" ||
    run.pendingApprovalCount > 0 ||
    run.stalledTaskCount > 0
  ) {
    return "tasks";
  }
  if (
    run.status === "active" &&
    run.mode !== "delegation" &&
    run.mode !== "none" &&
    detail &&
    (detail.readyToDeliver === true || (detail.mergeIssueCount ?? 0) > 0)
  ) {
    return "deliver";
  }
  if (
    run.status === "active" &&
    detail &&
    (detail.offlineOrAttentionMemberCount ?? 0) > 0
  ) {
    return "members";
  }
  if (
    run.status === "active" &&
    detail &&
    (detail.unreadErrorCount ?? 0) > 0
  ) {
    return "activity";
  }
  return "tasks";
}

function useWorkspaceRun(workspaceId: string) {
  const workspaceRoots = useWorkspaceRoots(workspaceId);
  const readRuns = useRpc(orchRunsListRpc);
  const query = useQuery({
    queryKey: runsListKey(true),
    queryFn: () => readRuns({ includeClosed: true }),
    refetchInterval: 5000,
  });
  return {
    run: selectPreferredWorkspaceRun<RunSummary>(
      (query.data?.runs ?? []) as RunSummary[],
      workspaceRoots,
    ),
    query,
    workspaceRoots,
  };
}

type RunControlInput =
  | { action: "resume"; runId: string; reason?: string }
  | { action: "resume_captain_wake"; runId: string; reason?: string };

export interface RunPillActions {
  openOrchestratorPanel?: (
    workspaceId: string,
    params?: OrchestratorPanelParams,
  ) => void;
  openTeamPanel?: (workspaceId: string) => void;
  openAgent?: (input: { agentId: string; serverId?: string }) => void;
}

interface RunPillViewProps extends PluginComposerPillItemProps {
  actions?: RunPillActions;
  popover?: ComponentType<PluginComposerPillPopoverProps>;
}

/**
 * Composer pill showing the current workspace Run status and counts.
 * Clicking a Run pill opens the compact 4-row Quick Peek popover first;
 * pure standby Captain pills keep the direct jump into the wizard.
 */
function useWorkspaceStandbyCaptain(
  workspaceId: string,
  agentId: string | undefined,
  enabled: boolean,
): StandbyCaptainInfo | null {
  const [cachedEntry, setCachedEntry] = useState<StandbyCaptainCacheEntry | null>(() =>
    getStandbyCaptainCacheEntry(workspaceId),
  );
  useEffect(() => {
    setCachedEntry(getStandbyCaptainCacheEntry(workspaceId));
    return subscribeStandbyCaptainCache(() => {
      setCachedEntry(getStandbyCaptainCacheEntry(workspaceId));
    });
  }, [workspaceId]);

  const api = getOrchestratorPaseoApi();
  const canList = typeof api?.agents?.list === "function";
  const hasAgentId = typeof agentId === "string" && agentId.length > 0;
  const query = useQuery({
    queryKey: standbyCaptainKey(workspaceId),
    queryFn: async () => {
      const currentApi = getOrchestratorPaseoApi();
      const fetchStartedAt = Date.now();
      if (!currentApi?.agents?.list) {
        return {
          standby: null as StandbyCaptainInfo | null,
          activeCaptains: [] as StandbyCaptainInfo[],
          activeIds: new Set<string>(),
          closedIds: new Set<string>(),
          fetchedAt: fetchStartedAt,
        };
      }
      const result = await currentApi.agents.list({
        filter: { workspaceId, includeArchived: false },
      });
      const extracted = extractStandbyCaptainFromEntries(
        result?.entries,
        workspaceId,
        fetchStartedAt,
      );
      const existing = getStandbyCaptainCacheEntry(workspaceId);
      if (existing && extracted.activeIds.has(existing.captain.agentId)) {
        markStandbyCaptainObserved(workspaceId, existing.captain.agentId);
      }
      return extracted;
    },
    enabled: enabled && hasAgentId && workspaceId.length > 0 && canList,
    refetchInterval:
      enabled && hasAgentId && workspaceId.length > 0 && canList ? 5000 : false,
  });

  const resolution = resolveStandbyCaptain({
    entry: getStandbyCaptainCacheEntry(workspaceId),
    remote: query.data,
    dataUpdatedAt: (query as { dataUpdatedAt?: number }).dataUpdatedAt ?? 0,
    preferredAgentId: hasAgentId ? agentId : "",
  });
  void cachedEntry;

  useEffect(() => {
    if (!enabled) return;
    const cached = getStandbyCaptainCacheEntry(workspaceId);
    if (!cached) return;
    if (resolution.observedRemoteMatch) {
      markStandbyCaptainObserved(workspaceId, cached.captain.agentId);
    }
    if (resolution.shouldClearCache) {
      clearStandbyCaptainCache(workspaceId);
    }
  }, [
    enabled,
    resolution.observedRemoteMatch,
    resolution.shouldClearCache,
    workspaceId,
  ]);

  if (!enabled || !hasAgentId) return null;
  return resolution.captain;
}

function RunPillView({
  workspaceId,
  agentId,
  openPopover,
  actions,
  popover,
}: RunPillViewProps) {
  const { t } = useTranslation(messages);
  const { run } = useWorkspaceRun(workspaceId);
  const hasActiveRun = run !== undefined && run.status !== "closed";
  const standbyCaptain = useWorkspaceStandbyCaptain(
    workspaceId,
    agentId,
    !hasActiveRun,
  );

  useEffect(() => {
    if (hasActiveRun && getStandbyCaptainCache(workspaceId) !== null) {
      clearStandbyCaptainCache(workspaceId);
    }
  }, [hasActiveRun, workspaceId]);

  const shouldShowStandby =
    !hasActiveRun &&
    typeof agentId === "string" &&
    agentId.length > 0 &&
    standbyCaptain !== null &&
    standbyCaptain.agentId === agentId;

  if (shouldShowStandby && standbyCaptain) {
    const standbyMode = standbyCaptain.mode ?? "contract";
    const standbyTier = modeLabel(t, standbyMode);
    const tierCode =
      standbyMode === "delegation"
        ? "L1"
        : standbyMode === "team"
          ? "L2"
          : standbyMode === "contract"
            ? "L3"
            : "L0";
    const standbyLabel = t("standby.pillCompact", { tier: tierCode });
    const standbyTitle = standbyCaptain.teamName
      ? t("standby.pillLabel", { team: standbyCaptain.teamName, tier: standbyTier })
      : t("standby.pillLabelNoTeam", { tier: standbyTier });
    const popoverComponent: ComponentType<PluginComposerPillPopoverProps> =
      popover ??
      (actions
        ? (props: PluginComposerPillPopoverProps) =>
            RunPillPopover({ ...props, actions })
        : RunPillPopover);

    const handleStandbyPress = (): void => {
      if (actions?.openOrchestratorPanel) {
        actions.openOrchestratorPanel(workspaceId, { tab: "tasks" });
        return;
      }
      openPopover(popoverComponent);
    };

    return (
      <View
        testID="orch-captain-standby-pill"
        accessibilityRole="button"
        accessibilityLabel={t("standby.pillA11y")}
      >
        <ComposerPill
          icon="Clock"
          label={standbyLabel}
          title={standbyTitle}
          onPress={handleStandbyPress}
        />
      </View>
    );
  }

  if (!run) return null;

  const closed = run.status === "closed";
  const attention =
    run.status === "paused" ||
    run.status === "awaiting_brief" ||
    run.pendingApprovalCount > 0 ||
    run.stalledTaskCount > 0;
  const currentStatusLabel = statusLabel(t, run.status);
  const currentModeLabel = modeLabel(t, run.mode);
  const strategyLabel = MERGE_STRATEGY_LABEL[run.mergeStrategy ?? "rebase"];

  const parts = [
    currentModeLabel,
    t("pill.subagentsShort", {
      members: run.activeMemberCount,
    }),
    strategyLabel,
  ];
  if (run.status === "paused" || run.status === "awaiting_brief" || closed) {
    parts.push(currentStatusLabel);
  }
  if (run.pendingApprovalCount > 0) {
    parts.push(
      t("tasks.pendingApprovalsTitle", { count: run.pendingApprovalCount }),
    );
  }
  if (run.stalledTaskCount > 0) {
    parts.push(
      t("tasks.groupAttention", { count: run.stalledTaskCount }),
    );
  }
  const label = `${attention ? "● " : ""}${parts.join(" · ")}`;
  const title = `${t("pills.runLabel", { status: currentStatusLabel })} · ${run.runId} · ${run.teamName} · ${strategyLabel}`;
  const a11yLabel = t("pills.runA11y", { status: currentStatusLabel });

  const popoverComponent: ComponentType<PluginComposerPillPopoverProps> =
    popover ??
    (actions
      ? (props: PluginComposerPillPopoverProps) =>
          RunPillPopover({ ...props, actions })
      : RunPillPopover);

  const handlePress = (): void => {
    openPopover(popoverComponent);
  };

  return (
    <View
      testID="orch-run-status-pill"
      accessibilityRole="button"
      accessibilityLabel={a11yLabel}
    >
      <ComposerPill
        icon={attention ? "ShieldAlert" : "GitBranch"}
        label={label}
        title={title}
        onPress={handlePress}
      />
    </View>
  );
}

export function RunPill(props: PluginComposerPillItemProps) {
  return RunPillView(props);
}

/**
 * Factory creating a composer Run pill carrying host actions:
 * - `openOrchestratorPanel(workspaceId, params)`: used by popover CTA and standby direct jump
 * - `openTeamPanel(workspaceId)`: fallback action for popover CTA
 * - `openAgent(input)`: optional navigation to the Captain chat from popover
 */
export function createRunPill(
  actions?: RunPillActions,
): ComponentType<PluginComposerPillItemProps> {
  function BoundRunPillPopover(props: PluginComposerPillPopoverProps) {
    return RunPillPopover({ ...props, actions });
  }
  return function BoundRunPill(props: PluginComposerPillItemProps) {
    return RunPillView({ ...props, actions, popover: BoundRunPillPopover });
  };
}

interface StandbyFooterMatch {
  readonly workspaceId: string;
  readonly cwd: string | null;
  readonly captain: StandbyCaptainInfo;
}

interface FooterAgentLookupResult {
  readonly match: StandbyFooterMatch | null;
  readonly fetchedAt: number;
  readonly source: "ref" | "list";
  /** True when the remote snapshot explicitly proved the agent is closed/archived/non-Captain. */
  readonly confirmedDead: boolean;
}

function inspectAgentSnapshot(
  snapshot: unknown,
  agentId: string,
): { readonly match: StandbyFooterMatch | null; readonly confirmedDead: boolean } {
  if (!snapshot || typeof snapshot !== "object") {
    return { match: null, confirmedDead: false };
  }
  const raw =
    "agent" in snapshot && snapshot.agent && typeof snapshot.agent === "object"
      ? (snapshot.agent as Record<string, unknown>)
      : (snapshot as Record<string, unknown>);
  if (raw.id !== agentId) {
    return { match: null, confirmedDead: false };
  }
  const info = extractStandbyCaptainInfo(raw);
  if (!info) {
    return { match: null, confirmedDead: true };
  }
  const wsId = typeof raw.workspaceId === "string" ? raw.workspaceId : "";
  const cwd = typeof raw.cwd === "string" ? raw.cwd : null;
  return { match: { workspaceId: wsId, cwd, captain: info }, confirmedDead: false };
}

function resolveAgentMatchFromEntries(
  entries: ReadonlyArray<unknown> | undefined,
  agentId: string,
): { readonly match: StandbyFooterMatch | null; readonly confirmedDead: boolean } {
  for (const entry of entries ?? []) {
    const inspected = inspectAgentSnapshot(entry, agentId);
    if (inspected.match || inspected.confirmedDead) {
      return inspected;
    }
  }
  return { match: null, confirmedDead: false };
}

export interface CaptainStandbyFooterViewProps extends PluginChatFooterItemProps {
  readonly actions?: RunPillActions;
  /** Optional override for unit tests. */
  readonly standbyOverride?: StandbyCaptainInfo | null;
  readonly workspaceIdOverride?: string;
}

/**
 * Per-agent chat footer card shown inside a freshly launched Captain session
 * before any Run exists, eliminating the blank-chat dead end.
 */
export function CaptainStandbyFooterView({
  agentId,
  theme,
  layout,
  openScreen,
  actions,
  standbyOverride,
  workspaceIdOverride,
}: CaptainStandbyFooterViewProps) {
  const { t } = useTranslation(messages);
  const readRuns = useRpc(orchRunsListRpc);
  const [cachedMatchState, setCachedMatchState] = useState(() =>
    findStandbyCaptainByAgentId(agentId),
  );
  void cachedMatchState;
  const cachedMatch = findStandbyCaptainByAgentId(agentId);

  useEffect(() => {
    setCachedMatchState(findStandbyCaptainByAgentId(agentId));
    return subscribeStandbyCaptainCache(() => {
      setCachedMatchState(findStandbyCaptainByAgentId(agentId));
    });
  }, [agentId]);

  const api = getOrchestratorPaseoApi();
  const canRef = typeof api?.agents?.ref === "function";
  const canList = typeof api?.agents?.list === "function";
  const canQueryAgent = canRef || canList;
  const hintWorkspaceId = workspaceIdOverride ?? cachedMatch?.workspaceId ?? "";

  const agentQuery = useQuery({
    queryKey: [QUERY_SCOPE, "captain-footer-agent", agentId] as const,
    queryFn: async (): Promise<FooterAgentLookupResult | null> => {
      const currentApi = getOrchestratorPaseoApi();
      const fetchStartedAt = Date.now();
      if (typeof currentApi?.agents?.ref === "function") {
        const handle = currentApi.agents.ref(agentId);
        const refreshed =
          typeof handle?.refresh === "function"
            ? await handle.refresh()
            : handle?.current?.();
        const inspected = inspectAgentSnapshot(refreshed, agentId);
        if (inspected.match && cachedMatch?.workspaceId) {
          markStandbyCaptainObserved(cachedMatch.workspaceId, agentId);
        }
        return {
          match: inspected.match,
          fetchedAt: fetchStartedAt,
          source: "ref",
          confirmedDead: inspected.confirmedDead,
        };
      }
      if (typeof currentApi?.agents?.list === "function") {
        const wsFilter = workspaceIdOverride ?? cachedMatch?.workspaceId;
        const result = await currentApi.agents.list({
          filter: wsFilter
            ? { workspaceId: wsFilter, includeArchived: false }
            : { includeArchived: false },
        });
        const inspected = resolveAgentMatchFromEntries(result?.entries, agentId);
        if (inspected.match && cachedMatch?.workspaceId) {
          markStandbyCaptainObserved(cachedMatch.workspaceId, agentId);
        }
        return {
          match: inspected.match,
          fetchedAt: fetchStartedAt,
          source: "list",
          confirmedDead: inspected.confirmedDead,
        };
      }
      return null;
    },
    enabled: standbyOverride === undefined && agentId.length > 0 && canQueryAgent,
    refetchInterval:
      standbyOverride === undefined && canQueryAgent ? 5000 : false,
  });

  const rawAgentData = agentQuery.data as
    | FooterAgentLookupResult
    | StandbyFooterMatch
    | null
    | undefined;
  const isWrapped =
    rawAgentData !== null &&
    rawAgentData !== undefined &&
    typeof rawAgentData === "object" &&
    "match" in rawAgentData;
  const remoteMatch: StandbyFooterMatch | null =
    rawAgentData == null
      ? null
      : isWrapped
        ? rawAgentData.match
        : rawAgentData;
  const remoteFetchedAt =
    rawAgentData && isWrapped && typeof rawAgentData.fetchedAt === "number"
      ? rawAgentData.fetchedAt
      : ((agentQuery as { dataUpdatedAt?: number }).dataUpdatedAt ?? 0);
  const remoteConfirmedDead =
    rawAgentData !== null && isWrapped && rawAgentData.confirmedDead === true;
  const hasRemoteResult = rawAgentData !== undefined && rawAgentData !== null;

  const isPostCacheRemote =
    hasRemoteResult &&
    cachedMatch !== null &&
    remoteFetchedAt > 0 &&
    remoteFetchedAt >= cachedMatch.cachedAt;
  const isCacheStale =
    standbyOverride === undefined &&
    cachedMatch !== null &&
    hasRemoteResult &&
    remoteMatch === null &&
    (remoteConfirmedDead ||
      (isPostCacheRemote &&
        (cachedMatch.observedRemote ||
          remoteFetchedAt >= cachedMatch.cachedAt + STANDBY_CACHE_REPLICATION_GRACE_MS)));

  const effectiveCaptain: StandbyCaptainInfo | null =
    standbyOverride !== undefined
      ? standbyOverride
      : remoteMatch?.captain ?? (isCacheStale ? null : cachedMatch?.captain ?? null);
  const effectiveWorkspaceId =
    workspaceIdOverride ?? remoteMatch?.workspaceId ?? cachedMatch?.workspaceId ?? hintWorkspaceId;

  const workspaceRoots = useWorkspaceRoots(effectiveWorkspaceId);
  const runsQuery = useQuery({
    queryKey: runsListKey(true),
    queryFn: () => readRuns({ includeClosed: true }),
    enabled: effectiveCaptain !== null,
    refetchInterval: effectiveCaptain !== null ? 5000 : false,
  });

  const runs = (runsQuery.data?.runs ?? []) as RunSummary[];
  const preferredWorkspaceRun = workspaceRoots.ready
    ? selectPreferredWorkspaceRun<RunSummary>(runs, workspaceRoots)
    : undefined;
  const hasActiveRunByWorkspace =
    preferredWorkspaceRun !== undefined && preferredWorkspaceRun.status !== "closed";
  const hasActiveRunByCwd =
    (!workspaceRoots.ready || workspaceRoots.roots.length === 0) && remoteMatch?.cwd
      ? runs.some(
          (r) =>
            r.status !== "closed" &&
            normalizeRoot(r.repoRoot) === normalizeRoot(remoteMatch.cwd!),
        )
      : false;
  const hasActiveRun = hasActiveRunByWorkspace || hasActiveRunByCwd;

  useEffect(() => {
    if (standbyOverride !== undefined) return;
    if (cachedMatch && remoteMatch && remoteMatch.captain.agentId === cachedMatch.captain.agentId) {
      markStandbyCaptainObserved(cachedMatch.workspaceId, cachedMatch.captain.agentId);
    }
    if (isCacheStale && cachedMatch) {
      clearStandbyCaptainCache(cachedMatch.workspaceId);
      return;
    }
    if (
      hasActiveRun &&
      effectiveWorkspaceId &&
      getStandbyCaptainCache(effectiveWorkspaceId) !== null
    ) {
      clearStandbyCaptainCache(effectiveWorkspaceId);
    }
  }, [
    standbyOverride,
    cachedMatch,
    remoteMatch,
    isCacheStale,
    hasActiveRun,
    effectiveWorkspaceId,
  ]);

  if (!effectiveCaptain || hasActiveRun) return null;

  const compact = layout.compact;
  const tier = modeLabel(t, (effectiveCaptain.mode ?? "contract") as SelectableEscalatorMode);
  const team = effectiveCaptain.teamName ?? t("wizard.standbyDefaultTeam");
  const titleText = t("standby.footerTitle", { team, tier });
  const accentText = resolveReadableTextOnSurface(theme.colors.accent, theme.colors.surface1);
  const openBtnFg = resolveSolidButtonForeground(
    theme.colors.accent,
    theme.colors.accentForeground,
  );
  const fontSm = fs(theme, "sm", 12);
  const fontBase = fs(theme, "base", 14);

  const handleOpenPanel = (): void => {
    if (effectiveWorkspaceId && actions?.openOrchestratorPanel) {
      actions.openOrchestratorPanel(effectiveWorkspaceId, { tab: "tasks" });
      return;
    }
    openScreen({ screenId: RUNS_SCREEN_ID });
  };

  return (
    <View
      testID="orch-captain-standby-footer"
      accessibilityRole="summary"
      accessibilityLabel={titleText}
      style={{
        marginTop: 8,
        padding: compact ? 10 : 12,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.accent,
        backgroundColor: theme.colors.surface1,
        gap: 6,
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
          <Text
            style={{
              color: accentText,
              fontSize: fontBase,
              fontWeight: "700",
            }}
          >
            {titleText}
          </Text>
          <Text
            style={{
              color: theme.colors.foregroundMuted,
              fontSize: fontSm,
              lineHeight: Math.round(fontSm * 1.4),
            }}
          >
            {t("standby.footerHint")}
          </Text>
        </View>
        <Pressable
          testID="orch-standby-footer-open-btn"
          accessibilityRole="button"
          accessibilityLabel={t("standby.openPanelBtn")}
          onPress={handleOpenPanel}
          style={({ pressed }) => ({
            minHeight: 44,
            paddingHorizontal: 14,
            paddingVertical: 10,
            borderRadius: 8,
            backgroundColor: theme.colors.accent,
            alignItems: "center",
            justifyContent: "center",
            opacity: pressed ? 0.85 : 1,
          })}
        >
          <Text
            style={{
              color: openBtnFg,
              fontSize: fontSm,
              fontWeight: "600",
            }}
          >
            {t("standby.openPanelBtn")}
          </Text>
        </Pressable>
      </View>
    </View>
  );
}

export function createCaptainStandbyFooter(
  actions?: RunPillActions,
): ComponentType<PluginChatFooterItemProps> {
  return function BoundCaptainStandbyFooter(props: PluginChatFooterItemProps) {
    return CaptainStandbyFooterView({ ...props, actions });
  };
}

const MEMBER_SORT_PRIORITY: Record<string, number> = {
  stalled: 0,
  offline: 1,
  attention: 2,
  working: 3,
  idle: 4,
};

/**
 * Strict 4-row Quick Peek popover (280–320px wide, <=220px tall, zero scroll, zero forms):
 * - Row 1: Run title + tier badge (L1/L2/L3) + status dot
 * - Row 2: Compact progress bar + done/total + up to 2 active role capsules
 * - Row 3 (conditional): Hidden when healthy; 1-line blocker summary + at most 1 inline rescue button
 * - Row 4: [Go to Captain chat] (hidden when already in Captain chat) + [Open command center ->]
 */
export function RunPillPopover({
  theme,
  layout,
  workspaceId,
  agentId,
  close,
  openScreen,
  actions,
}: PluginComposerPillPopoverProps & { actions?: RunPillActions }) {
  const { t } = useTranslation(messages);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(
    null,
  );
  const compact = layout.compact;
  const { run, query: runsQuery, workspaceRoots } = useWorkspaceRun(workspaceId);
  const runId = run?.runId;
  const readDetail = useRpc(orchRunDetailRpc);
  const controlRpc = useRpc(orchRunControlRpc);
  const detailQuery = useQuery({
    queryKey: runDetailKey(runId ?? ""),
    queryFn: () => {
      if (!runId) return Promise.reject(new Error("No run selected"));
      return readDetail({ runId });
    },
    enabled: runId !== undefined,
    refetchInterval: 5000,
  });
  const controlRun = useMutation({
    mutationFn: (input: RunControlInput) => controlRpc(input),
    onSuccess: () => {
      setFeedback(null);
      void detailQuery.refetch();
      void runsQuery.refetch();
    },
    onError: (error) =>
      setFeedback({ ok: false, text: `${t("common.error")}: ${errText(error)}` }),
  });

  const detail = detailQuery.data?.run ?? null;
  const status = detail?.status ?? run?.status ?? "draft";
  const closed = status === "closed";
  const mode = detail?.mode ?? run?.mode ?? "none";
  const tierCode = tierCodeForMode(mode);
  const displayTitle =
    detail?.displayName || run?.displayName || run?.teamName || t("pill.run");

  const approvals: ApprovalRequest[] = detail
    ? Object.values(detail.approvals)
        .filter((approval) => approval.status === "pending")
        .sort((a, b) => a.createdAt - b.createdAt)
    : [];
  const pendingCount = detail ? approvals.length : (run?.pendingApprovalCount ?? 0);
  const stalledCount = detail
    ? Object.values(detail.leases).filter(
        (lease) => lease.status === "stalled" || lease.status === "host_offline",
      ).length
    : (run?.stalledTaskCount ?? 0);
  const wakePaused = detail?.captainWakePaused === true;
  const mergeIssueCount = detail
    ? detail.mergeQueue.filter(
        (item) =>
          item.status === "conflict" ||
          item.status === "smoke_failed" ||
          item.status === "failed",
      ).length
    : 0;
  const hasActiveMergeItem = detail
    ? detail.mergeQueue.some(
        (item) => item.status === "queued" || item.status === "merging",
      )
    : false;
  const latestDeliveredAt = (detailQuery.data?.events ?? []).reduce(
    (latest, evt) =>
      evt.type === "merge.delivered" ? Math.max(latest, evt.at) : latest,
    0,
  );
  const aheadCommits = detail
    ? detail.mergeQueue.filter(
        (item) => item.status === "merged" && item.updatedAt > latestDeliveredAt,
      ).length
    : 0;
  const tasksList = detail ? Object.values(detail.tasks) : [];
  const totalTasks = detail ? tasksList.length : (run?.taskCount ?? 0);
  const doneTasks = detail
    ? tasksList.filter((task) => task.status === "done").length
    : 0;
  const allTasksDone =
    tasksList.length > 0 &&
    tasksList.every((task) => task.status === "done" || task.status === "cancelled");
  const isDeliverMode =
    mode === "contract" || (detail ? detail.mergeQueue.length > 0 : false);
  const readyToDeliver =
    status === "active" &&
    isDeliverMode &&
    !hasActiveMergeItem &&
    mergeIssueCount === 0 &&
    allTasksDone &&
    aheadCommits > 0;

  // Distinguish kernel parkLease expected waiting_dependency ("attention" with all active tasks waiting)
  // from true anomalies requiring user attention.
  const isParkedMember = (member: { role: string; state: string }): boolean => {
    if (member.state !== "attention") return false;
    const activeTasks = tasksList.filter(
      (task) =>
        task.role === member.role &&
        (task.status === "doing" || task.status === "waiting_dependency"),
    );
    return (
      activeTasks.length > 0 &&
      activeTasks.every((task) => task.status === "waiting_dependency")
    );
  };

  const memberSortRank = (member: { role: string; state: string }): number => {
    if (member.state === "stalled") return 0;
    if (member.state === "offline") return 1;
    if (member.state === "attention") return isParkedMember(member) ? 4 : 2;
    if (member.state === "working") return 3;
    return 5;
  };

  const offlineOrAttentionMemberCount = detail
    ? Object.values(detail.members).filter((member) => {
        if (member.state === "offline" || member.state === "stalled") return true;
        if (member.state === "attention") return !isParkedMember(member);
        return false;
      }).length
    : 0;

  const unreadErrorCount =
    (detailQuery.data?.events ?? []).reduce((count, evt) => {
      const formatted = formatOrchEvent(evt);
      return formatted.severity === "error" ? count + 1 : count;
    }, 0) +
    (detailQuery.data?.commLog ?? []).filter(
      (comm) => comm.deliveryStatus === "dropped" || comm.deliveryStatus === "stale",
    ).length;

  const activeRoleCapsules = detail
    ? Object.values(detail.members)
        .filter((member) => member.state !== "retired")
        .sort((a, b) => memberSortRank(a) - memberSortRank(b))
        .slice(0, 2)
    : [];

  const deliverContext: RunPillDeliverContext | undefined = detail
    ? {
        readyToDeliver,
        mergeIssueCount,
        offlineOrAttentionMemberCount,
        unreadErrorCount,
      }
    : undefined;

  const resolvedTargetTab: OrchestratorTabId =
    !closed && run ? resolveRunPillTargetTab(run, deliverContext) : "tasks";

  const captainAgentId = detail?.captainRef?.agentId ?? "";
  const inCaptainChat = Boolean(
    agentId && captainAgentId && agentId === captainAgentId,
  );
  const showGoToCaptain = Boolean(
    captainAgentId && !inCaptainChat && actions?.openAgent,
  );

  const openPanelAt = (tab: OrchestratorTabId): void => {
    close();
    if (actions?.openOrchestratorPanel) {
      actions.openOrchestratorPanel(workspaceId, {
        tab,
        ...(!closed && runId ? { runId } : {}),
      });
    } else if (actions?.openTeamPanel) {
      actions.openTeamPanel(workspaceId);
    } else {
      openScreen({
        screenId: RUNS_SCREEN_ID,
        ...(runId ? { params: { runId } } : {}),
      });
    }
  };

  const openCaptainChat = (): void => {
    if (!captainAgentId || !actions?.openAgent) return;
    close();
    actions.openAgent({ agentId: captainAgentId });
  };

  const openRuns = (): void => {
    close();
    openScreen({
      screenId: RUNS_SCREEN_ID,
      ...(runId ? { params: { runId } } : {}),
    });
  };

  // Row 3 conditional blocker descriptor (strictly null when healthy or closed)
  type BlockerSlot = {
    summary: string;
    actionLabel: string;
    actionTestID: string;
    tone: "warning" | "danger" | "accent";
    onAction: () => void;
    disabled?: boolean;
  };
  let blocker: BlockerSlot | null = null;
  if (feedback && !feedback.ok) {
    blocker = {
      summary: feedback.text,
      actionLabel: t("common.dismiss"),
      actionTestID: "run-pill-blocker-action",
      tone: "danger",
      onAction: () => setFeedback(null),
    };
  } else if (runId && !closed) {
    if (pendingCount > 0) {
      const firstKind = approvals[0]?.kind;
      const kindSuffix = firstKind ? ` · ${approvalKindLabel(t, firstKind)}` : "";
      blocker = {
        summary: `${t("runPill.pendingApprovalAlert", { count: pendingCount })}${kindSuffix}`,
        actionLabel: t("runPill.reviewNowBtn"),
        actionTestID: "run-pill-blocker-action",
        tone: "warning",
        onAction: () => openPanelAt("tasks"),
      };
    } else if (wakePaused) {
      blocker = {
        summary: t("live.wakePaused"),
        actionLabel: t("live.resumeWake"),
        actionTestID: "run-pill-resume-wake",
        tone: "warning",
        disabled: controlRun.isPending,
        onAction: () =>
          controlRun.mutate({
            action: "resume_captain_wake",
            runId,
            reason: "resumed from RunPill",
          }),
      };
    } else if (status === "awaiting_brief") {
      blocker = {
        summary: t("runPill.awaitingBriefBadge"),
        actionLabel: t("runPill.reviewNowBtn"),
        actionTestID: "run-pill-blocker-action",
        tone: "warning",
        onAction: () => openPanelAt("tasks"),
      };
    } else if (status === "paused") {
      blocker = {
        summary: t("runPill.pausedBadge"),
        actionLabel: t("runPill.resumeBtn"),
        actionTestID: "run-pill-resume",
        tone: "warning",
        disabled: controlRun.isPending,
        onAction: () =>
          controlRun.mutate({
            action: "resume",
            runId,
            reason: "resumed from RunPill",
          }),
      };
    } else if (mergeIssueCount > 0) {
      blocker = {
        summary: t("runPill.conflictAlert", { count: mergeIssueCount }),
        actionLabel: t("runPill.reviewNowBtn"),
        actionTestID: "run-pill-blocker-action",
        tone: "danger",
        onAction: () => openPanelAt("deliver"),
      };
    } else if (stalledCount > 0) {
      blocker = {
        summary: t("runPill.stalledAlert", { count: stalledCount }),
        actionLabel: t("runPill.reviewNowBtn"),
        actionTestID: "run-pill-blocker-action",
        tone: "danger",
        onAction: () => openPanelAt("tasks"),
      };
    } else if (readyToDeliver) {
      blocker = {
        summary: t("runPill.readyToDeliverAlert"),
        actionLabel: t("runPill.deliverBtn"),
        actionTestID: "run-pill-blocker-action",
        tone: "accent",
        onAction: () => openPanelAt("deliver"),
      };
    }
  }

  const smallFs = fs(theme, "sm", 12);
  const baseFs = fs(theme, "base", 14);
  const titleFg = resolveReadableTextOnSurface(
    theme.colors.foreground,
    theme.colors.surface0,
  );
  const mutedFg = resolveReadableTextOnSurface(
    theme.colors.foregroundMuted,
    theme.colors.surface0,
  );
  const tierFg = resolveReadableTextOnSurface(
    theme.colors.accent,
    theme.colors.surface2,
  );
  const capsuleFg = resolveReadableTextOnSurface(
    theme.colors.foreground,
    theme.colors.surface2,
  );
  const primaryFg = resolveSolidButtonForeground(
    theme.colors.accent,
    theme.colors.accentForeground,
  );
  const secondaryFg = resolveReadableTextOnSurface(
    theme.colors.foreground,
    theme.colors.surface2,
  );
  const progressPct =
    totalTasks > 0 ? Math.min(100, Math.round((doneTasks / totalTasks) * 100)) : 0;

  const blockerColorRaw =
    blocker?.tone === "danger"
      ? theme.colors.statusDanger
      : blocker?.tone === "warning"
        ? theme.colors.statusWarning
        : theme.colors.accent;
  const blockerTextFg = resolveReadableTextOnSurface(
    blockerColorRaw,
    theme.colors.surface1,
  );
  const blockerBtnFg = resolveSolidButtonForeground(blockerColorRaw);
  const currentStatusText = statusLabel(t, status);

  return (
    <View
      testID="run-pill-popover"
      style={{
        width: compact ? "100%" : 304,
        ...(compact ? {} : { minWidth: 280 }),
        maxWidth: 320,
        maxHeight: 220,
        overflow: "hidden",
        backgroundColor: theme.colors.surface0,
        borderRadius: 10,
        paddingHorizontal: 12,
        paddingVertical: 10,
        gap: 8,
      }}
    >
      {/* Row 1: Title + Tier badge (L1/L2/L3) + Status dot */}
      <View
        testID="run-pill-row-1"
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          minHeight: 24,
        }}
      >
        <Text
          numberOfLines={1}
          style={{
            flex: 1,
            minWidth: 0,
            color: titleFg,
            fontSize: baseFs,
            lineHeight: Math.round(baseFs * 1.3),
            fontWeight: "700",
          }}
        >
          {runId ? displayTitle : t("pill.run")}
        </Text>
        {runId ? (
          <View
            testID="run-pill-tier-badge"
            style={{
              paddingHorizontal: 6,
              paddingVertical: 2,
              borderRadius: 6,
              backgroundColor: theme.colors.surface2,
              borderWidth: 1,
              borderColor: theme.colors.border,
            }}
          >
            <Text
              numberOfLines={1}
              style={{
                color: tierFg,
                fontSize: smallFs,
                lineHeight: Math.round(smallFs * 1.2),
                fontWeight: "700",
              }}
            >
              {t("runPill.tierBadge", { tier: tierCode })}
            </Text>
          </View>
        ) : null}
        {runId ? (
          <View
            testID="run-pill-status-dot"
            accessibilityLabel={currentStatusText}
            style={{
              width: 8,
              height: 8,
              borderRadius: 4,
              backgroundColor: statusDotColor(theme, status),
              flexShrink: 0,
            }}
          />
        ) : null}
      </View>

      {/* Row 2: Compact progress bar + done/total + up to 2 active role capsules */}
      <View
        testID="run-pill-row-2"
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          minHeight: 22,
        }}
      >
        {!runId ? (
          <Text
            numberOfLines={1}
            style={{ flex: 1, color: mutedFg, fontSize: smallFs }}
          >
            {runsQuery.isPending || !workspaceRoots.ready
              ? t("runs.loadingList")
              : runsQuery.isError
                ? t("runs.errorRuns")
                : t("runs.emptyAllTitle")}
          </Text>
        ) : (
          <>
            <View
              testID="run-pill-progress-bar"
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
                  backgroundColor: closed
                    ? theme.colors.foregroundMuted
                    : theme.colors.accent,
                }}
              />
            </View>
            <Text
              testID="run-pill-progress-count"
              numberOfLines={1}
              style={{
                color: mutedFg,
                fontSize: smallFs,
                fontWeight: "600",
                flexShrink: 0,
              }}
            >
              {t("runPill.progressSummary", { done: doneTasks, total: totalTasks })}
            </Text>
            {activeRoleCapsules.map((member) => (
              <View
                key={member.role}
                testID={`run-pill-role-capsule-${member.role}`}
                style={{
                  maxWidth: 74,
                  paddingHorizontal: 6,
                  paddingVertical: 2,
                  borderRadius: 999,
                  backgroundColor: theme.colors.surface2,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  flexShrink: 1,
                }}
              >
                <Text
                  numberOfLines={1}
                  style={{
                    color: capsuleFg,
                    fontSize: smallFs,
                    lineHeight: Math.round(smallFs * 1.15),
                    fontWeight: "500",
                  }}
                >
                  {member.role}
                </Text>
              </View>
            ))}
          </>
        )}
      </View>

      {/* Row 3: Conditional blocker slot (hidden entirely when healthy) */}
      {blocker ? (
        <View
          testID="run-pill-row-3"
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            minHeight: 44,
            paddingHorizontal: 8,
            borderRadius: 8,
            backgroundColor: theme.colors.surface1,
            borderWidth: 1,
            borderColor: blockerColorRaw,
          }}
        >
          <Text
            numberOfLines={1}
            style={{
              flex: 1,
              minWidth: 0,
              color: blockerTextFg,
              fontSize: smallFs,
              lineHeight: Math.round(smallFs * 1.3),
              fontWeight: "600",
            }}
          >
            {blocker.summary}
          </Text>
          <Pressable
            testID={blocker.actionTestID}
            accessibilityRole="button"
            accessibilityLabel={blocker.actionLabel}
            accessibilityState={{ disabled: Boolean(blocker.disabled) }}
            disabled={blocker.disabled}
            onPress={blocker.onAction}
            style={({ pressed }) => ({
              minHeight: 44,
              paddingHorizontal: 10,
              borderRadius: 6,
              backgroundColor: blockerColorRaw,
              alignItems: "center",
              justifyContent: "center",
              flexShrink: 0,
              opacity: blocker.disabled ? 0.5 : pressed ? 0.8 : 1,
            })}
          >
            <Text
              numberOfLines={1}
              style={{
                color: blockerBtnFg,
                fontSize: smallFs,
                fontWeight: "700",
              }}
            >
              {blocker.actionLabel}
            </Text>
          </Pressable>
        </View>
      ) : null}

      {/* Row 4: Footer dual entry */}
      <View
        testID="run-pill-row-4"
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          minHeight: 44,
        }}
      >
        {showGoToCaptain ? (
          <Pressable
            testID="run-pill-go-captain"
            accessibilityRole="button"
            accessibilityLabel={t("runPill.goToCaptain")}
            onPress={openCaptainChat}
            style={({ pressed }) => ({
              flex: 1,
              minWidth: 0,
              minHeight: 44,
              paddingHorizontal: 8,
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
              numberOfLines={1}
              style={{
                color: secondaryFg,
                fontSize: smallFs,
                fontWeight: "600",
              }}
            >
              {t("runPill.goToCaptain")}
            </Text>
          </Pressable>
        ) : null}
        <Pressable
          testID="run-pill-open-command-center"
          accessibilityRole="button"
          accessibilityLabel={
            runId ? t("runPill.openCommandCenter") : t("cmd.openRuns")
          }
          onPress={runId ? () => openPanelAt(resolvedTargetTab) : openRuns}
          style={({ pressed }) => ({
            flex: 1,
            minWidth: 0,
            minHeight: 44,
            paddingHorizontal: 10,
            borderRadius: 8,
            backgroundColor: theme.colors.accent,
            alignItems: "center",
            justifyContent: "center",
            opacity: pressed ? 0.85 : 1,
          })}
        >
          <Text
            numberOfLines={1}
            style={{
              color: primaryFg,
              fontSize: smallFs,
              fontWeight: "700",
            }}
          >
            {runId ? t("runPill.openCommandCenter") : t("cmd.openRuns")}
          </Text>
        </Pressable>
      </View>
    </View>
  );
}

export default RunPill;
