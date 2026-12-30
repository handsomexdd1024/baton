import { useEffect, useState, type ComponentType } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Pressable, Text, View, type ViewStyle } from "react-native";
import {
  useRpc,
  useTranslation,
  type PluginChatFooterItemProps,
  type PluginComposerPillItemProps,
  type PluginComposerPillPopoverProps,
} from "@getpaseo/plugin/client";
import { ComposerPill, ScrollView } from "@getpaseo/plugin/client/ui";
import {
  ActionButton,
  EmptyState,
  ErrorBanner,
  SectionCard,
  StatusBadge,
  resolveReadableTextOnSurface,
  resolveSolidButtonForeground,
  type BadgeTone,
  type UiTheme,
} from "../ui-kit.js";
import {
  orchApprovalResolveRpc,
  orchRunControlRpc,
  orchRunDetailRpc,
  orchRunsListRpc,
  RunSummarySchema,
} from "../../shared/rpc.js";
import type {
  ApprovalRequest,
  MergeStrategy,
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

const MODE_ORDER: readonly RunMode[] = ["none", "delegation", "team", "contract"];
const MERGE_STRATEGY_ORDER: readonly MergeStrategy[] = ["rebase", "merge"];
const MERGE_STRATEGY_LABEL: Record<MergeStrategy, string> = {
  rebase: "Rebase",
  merge: "Merge",
};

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

function statusTone(status: RunStatus): BadgeTone {
  if (status === "active") return "success";
  if (status === "paused") return "warning";
  if (status === "awaiting_brief") return "info";
  return "neutral";
}

export interface RunPillDeliverContext {
  readyToDeliver?: boolean;
  mergeIssueCount?: number;
}

/**
 * Resolve the target OrchestratorPanel tab when clicking the composer RunPill:
 * - Blocked / paused / awaiting brief / pending approval / stalled tasks -> `"tasks"`
 * - Active L2/L3 run when run detail confirms deliver readiness or merge-queue issues -> `"deliver"`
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

interface ResolveApprovalInput {
  runId: string;
  approvalId: string;
  status: "approved" | "rejected";
}

type RunControlInput =
  | { action: "pause"; runId: string; reason?: string }
  | { action: "resume"; runId: string; reason?: string }
  | { action: "resume_captain_wake"; runId: string; reason?: string }
  | { action: "set_mode"; runId: string; mode: RunMode }
  | { action: "set_merge_strategy"; runId: string; mergeStrategy: MergeStrategy };

export interface RunPillActions {
  openOrchestratorPanel?: (
    workspaceId: string,
    params?: OrchestratorPanelParams,
  ) => void;
  openTeamPanel?: (workspaceId: string) => void;
}

interface RunPillViewProps extends PluginComposerPillItemProps {
  actions?: RunPillActions;
  popover?: ComponentType<PluginComposerPillPopoverProps>;
}

/**
 * Composer pill showing the current workspace Run status and counts.
 * When `actions.openOrchestratorPanel` is wired, pressing jumps directly to the
 * unified `orchestrator` panel at the relevant blocked or active tab.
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
  const targetTab = resolveRunPillTargetTab(run);

  const popoverComponent: ComponentType<PluginComposerPillPopoverProps> =
    popover ??
    (actions
      ? (props: PluginComposerPillPopoverProps) =>
          RunPillPopover({ ...props, actions })
      : RunPillPopover);

  const handlePress = (): void => {
    if (actions?.openOrchestratorPanel) {
      if (closed) {
        actions.openOrchestratorPanel(workspaceId, { tab: "tasks" });
      } else {
        actions.openOrchestratorPanel(workspaceId, {
          tab: targetTab,
          runId: run.runId,
        });
      }
      return;
    }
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
 * - `openOrchestratorPanel(workspaceId, params)`: direct jump on click
 * - `openTeamPanel(workspaceId)`: fallback action for popover CTA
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

/** Scrollable fallback popover with quick approval, pause/resume and RunMode switching. */
export function RunPillPopover({
  theme,
  layout,
  workspaceId,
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
  const resolveApprovalRpc = useRpc(orchApprovalResolveRpc);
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
  const resolveApproval = useMutation({
    mutationFn: (input: ResolveApprovalInput) =>
      resolveApprovalRpc({
        runId: input.runId,
        approvalId: input.approvalId,
        status: input.status,
        feedback:
          input.status === "approved"
            ? "approved from RunPill"
            : "rejected from RunPill",
      }),
    onSuccess: (_result, input) => {
      setFeedback({
        ok: true,
        text: `${t("workspaceTeam.approvalSubmitted")} (${input.approvalId}: ${input.status})`,
      });
      void detailQuery.refetch();
      void runsQuery.refetch();
    },
    onError: (error) =>
      setFeedback({
        ok: false,
        text: `${t("workspaceTeam.approvalFailed")}: ${errText(error)}`,
      }),
  });
  const controlRun = useMutation({
    mutationFn: (input: RunControlInput) => controlRpc(input),
    onSuccess: (result, input) => {
      if (result.action === "gc") {
        setFeedback({
          ok: true,
          text: `GC: -${result.removedPaths.length} worktrees, -${result.removedBranches.length} branches`,
        });
      } else {
        const label =
          input.action === "pause"
            ? t("workspaceTeam.pausedInfo")
            : input.action === "resume"
              ? t("workspaceTeam.resumedInfo")
              : input.action === "resume_captain_wake"
                ? t("live.wakeResumedInfo")
                : input.action === "set_mode"
                  ? `${t("workspaceTeam.mode")}: ${modeLabel(t, input.mode)}`
                  : `${t("workspaceTeam.mergeStrategy")}: ${MERGE_STRATEGY_LABEL[input.mergeStrategy]}`;
        setFeedback({ ok: true, text: `${label}: ${result.run.runId}` });
      }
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
  const mergeStrategy = detail?.mergeStrategy ?? run?.mergeStrategy ?? "rebase";
  const approvals: ApprovalRequest[] = detail
    ? Object.values(detail.approvals)
        .filter((approval) => approval.status === "pending")
        .sort((a, b) => a.createdAt - b.createdAt)
    : [];
  const pendingCount = detail ? approvals.length : (run?.pendingApprovalCount ?? 0);
  const stalledCount = run?.stalledTaskCount ?? 0;
  const wakePaused = detail?.captainWakePaused === true;
  const pendingOutbox = detail
    ? detail.captainOutbox.filter(
        (item) => item.status === "pending" || item.status === "inflight",
      ).length
    : 0;
  const sharedNotesCount =
    detailQuery.data?.sharedNotes?.length ??
    (detail ? Object.keys(detail.sharedNotes).length : 0);

  const smallFs = fs(theme, "sm", 12);
  const baseFs = fs(theme, "base", 14);
  const titleFs = fs(theme, "lg", 16);
  const small = {
    color: theme.colors.foregroundMuted,
    fontSize: smallFs,
    lineHeight: Math.round(smallFs * 1.4),
  };
  const base = {
    color: theme.colors.foreground,
    fontSize: baseFs,
    lineHeight: Math.round(baseFs * 1.4),
  };
  const title = {
    color: theme.colors.foreground,
    fontSize: titleFs,
    lineHeight: Math.round(titleFs * 1.35),
    fontWeight: "700" as const,
  };
  const row: ViewStyle = {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: compact ? 6 : 8,
  };
  const openRuns = (): void => {
    openScreen({ screenId: RUNS_SCREEN_ID, ...(runId ? { params: { runId } } : {}) });
    close();
  };
  const openTeamPanel = (): void => {
    if (actions?.openOrchestratorPanel) {
      actions.openOrchestratorPanel(workspaceId, {
        tab: !closed && run ? resolveRunPillTargetTab(run) : "tasks",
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
    close();
  };

  return (
    <ScrollView
      testID="run-pill-popover"
      style={{
        flex: 1,
        minHeight: 0,
        ...(!compact ? { maxHeight: 420 } : {}),
        backgroundColor: theme.colors.surface0,
      }}
      contentContainerStyle={{
        paddingHorizontal: 14,
        paddingTop: compact ? 6 : 14,
        paddingBottom: compact ? 20 : 14,
        gap: compact ? 10 : 12,
      }}
      keyboardShouldPersistTaps="handled"
      showsVerticalScrollIndicator
    >
      <View style={{ gap: compact ? 8 : 12 }}>
        <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <Text style={{ ...title, flexShrink: 1 }}>
              {run?.teamName ?? t("pill.run")}
            </Text>
            <Text style={{ ...small, flexShrink: 1 }}>
              {runId ? `${runId} · ${run?.repoRoot ?? ""}` : t("pill.run")}
            </Text>
          </View>
          {runId ? (
            <StatusBadge
              theme={theme}
              layout={layout}
              label={statusLabel(t, status)}
              tone={statusTone(status)}
            />
          ) : null}
        </View>

        {runId &&
        (pendingCount > 0 || stalledCount > 0 || wakePaused || sharedNotesCount > 0) ? (
          <View style={row}>
            {wakePaused ? (
              <StatusBadge
                theme={theme}
                layout={layout}
                label={`${t("live.wakePaused")} (${pendingOutbox})`}
                tone="warning"
                testID="run-pill-wake-paused"
              />
            ) : null}
            {pendingCount > 0 ? (
              <StatusBadge
                theme={theme}
                layout={layout}
                label={t("tasks.pendingApprovalsTitle", { count: pendingCount })}
                tone="warning"
              />
            ) : null}
            {stalledCount > 0 ? (
              <StatusBadge
                theme={theme}
                layout={layout}
                label={t("tasks.groupAttention", { count: stalledCount })}
                tone="danger"
              />
            ) : null}
            {sharedNotesCount > 0 ? (
              <StatusBadge
                theme={theme}
                layout={layout}
                label={t("live.sharedNotes", { count: sharedNotesCount })}
                tone="accent"
              />
            ) : null}
          </View>
        ) : null}

        {runId && !closed && wakePaused ? (
          <View style={row}>
            <ActionButton
              theme={theme}
              layout={layout}
              label={t("live.resumeWake")}
              variant="primary"
              disabled={controlRun.isPending}
              testID="run-pill-resume-wake"
              onPress={() =>
                controlRun.mutate({
                  action: "resume_captain_wake",
                  runId,
                  reason: "resumed from RunPill",
                })
              }
            />
          </View>
        ) : null}

        {feedback ? (
          feedback.ok ? (
            <Text style={{ color: theme.colors.statusSuccess, fontSize: fs(theme, "sm", 12) }}>
              {feedback.text}
            </Text>
          ) : (
            <ErrorBanner
              theme={theme}
              layout={layout}
              message={feedback.text}
              onDismiss={() => setFeedback(null)}
            />
          )
        ) : null}

        {!runId ? (
          runsQuery.isPending || !workspaceRoots.ready ? (
            <Text style={small}>{t("runs.loadingList")}</Text>
          ) : runsQuery.isError ? (
            <ErrorBanner
              theme={theme}
              layout={layout}
              title={t("runs.errorRuns")}
              message={errText(runsQuery.error)}
              onRetry={() => void runsQuery.refetch()}
            />
          ) : (
            <EmptyState
              theme={theme}
              layout={layout}
              title={t("runs.emptyAllTitle")}
              description={t("runs.emptyAllDesc")}
              actionLabel={t("cmd.openRuns")}
              onAction={openRuns}
            />
          )
        ) : closed ? (
          <>
            <SectionCard
              theme={theme}
              layout={layout}
              title={t("runs.statusClosed")}
              subtitle={`${runId} · ${statusLabel(t, status)}`}
            >
              <View testID="run-pill-closed-notice" style={{ gap: 6 }}>
                <Text style={base}>{t("banner.closedSubtitle")}</Text>
              </View>
              <View style={row}>
                <ActionButton
                  theme={theme}
                  layout={layout}
                  label={t("subagents.openTeamPanel")}
                  variant="primary"
                  testID="run-pill-open-team-panel"
                  onPress={openTeamPanel}
                />
                <ActionButton
                  theme={theme}
                  layout={layout}
                  label={t("cmd.openRuns")}
                  variant="secondary"
                  testID="run-pill-open-runs"
                  onPress={openRuns}
                />
              </View>
            </SectionCard>

            {detailQuery.isPending ? (
              <Text style={small}>{t("runs.loadingDetail")}</Text>
            ) : null}
            {detailQuery.isError ? (
              <ErrorBanner
                theme={theme}
                layout={layout}
                message={`${t("runs.errorDetail")}: ${errText(detailQuery.error)}`}
                onRetry={() => void detailQuery.refetch()}
              />
            ) : null}
            {detail ? (
              <SectionCard
                theme={theme}
                layout={layout}
                title={t("workspaceTeam.pendingApprovalsTitle", {
                  count: approvals.length,
                })}
                subtitle={`${statusLabel(t, status)} · ${modeLabel(t, mode)} · ${MERGE_STRATEGY_LABEL[mergeStrategy]}`}
              >
                {approvals.length === 0 ? (
                  <Text style={small}>{t("common.empty")}</Text>
                ) : null}
                {approvals.map((approval) => (
                  <View
                    key={approval.id}
                    style={{
                      backgroundColor: theme.colors.surface2,
                      borderColor: theme.colors.border,
                      borderWidth: 1,
                      borderRadius: 8,
                      padding: compact ? 8 : 10,
                      gap: 6,
                    }}
                  >
                    <Text style={base}>{approval.summary}</Text>
                    <Text style={small}>
                      {approval.kind}
                      {approval.role ? ` · ${approval.role}` : ""}
                      {approval.taskId ? ` · ${approval.taskId}` : ""}
                    </Text>
                  </View>
                ))}
              </SectionCard>
            ) : null}
          </>
        ) : (
          <>
            <SectionCard
              theme={theme}
              layout={layout}
              title={t("pill.run")}
              subtitle={`${modeLabel(t, mode)} · ${statusLabel(t, status)} · ${MERGE_STRATEGY_LABEL[mergeStrategy]}`}
              headerRight={
                status === "active" ? (
                  <ActionButton
                    theme={theme}
                    layout={layout}
                    label={t("workspaceTeam.pause")}
                    variant="secondary"
                    disabled={controlRun.isPending}
                    testID="run-pill-pause"
                    onPress={() =>
                      controlRun.mutate({
                        action: "pause",
                        runId,
                        reason: "paused from RunPill",
                      })
                    }
                  />
                ) : status === "paused" ? (
                  <ActionButton
                    theme={theme}
                    layout={layout}
                    label={t("workspaceTeam.resume")}
                    variant="primary"
                    disabled={controlRun.isPending}
                    testID="run-pill-resume"
                    onPress={() =>
                      controlRun.mutate({
                        action: "resume",
                        runId,
                        reason: "resumed from RunPill",
                      })
                    }
                  />
                ) : undefined
              }
            >
              <Text style={small}>{t("workspaceTeam.mode")}</Text>
              <View style={{ gap: 6 }}>
                {[MODE_ORDER.slice(0, 2), MODE_ORDER.slice(2, 4)].map(
                  (pair, pairIdx) => (
                    <View key={pairIdx} style={{ flexDirection: "row", gap: 6 }}>
                      {pair.map((item) => {
                        const active = mode === item;
                        return (
                          <Pressable
                            key={item}
                            disabled={controlRun.isPending}
                            accessibilityRole="button"
                            accessibilityLabel={modeLabel(t, item)}
                            accessibilityState={{
                              selected: active,
                              disabled: controlRun.isPending,
                            }}
                            aria-pressed={active}
                            testID={`run-pill-mode-${item}`}
                            onPress={() =>
                              controlRun.mutate({
                                action: "set_mode",
                                runId,
                                mode: item,
                              })
                            }
                            style={({ pressed }) => ({
                              flex: 1,
                              minHeight: 44,
                              paddingHorizontal: 8,
                              paddingVertical: 6,
                              borderRadius: 8,
                              borderWidth: 1,
                              borderColor: active
                                ? theme.colors.accent
                                : theme.colors.border,
                              backgroundColor: active
                                ? theme.colors.accent
                                : theme.colors.surface2,
                              alignItems: "center",
                              justifyContent: "center",
                              opacity: controlRun.isPending ? 0.5 : pressed ? 0.85 : 1,
                            })}
                          >
                            <Text
                              numberOfLines={1}
                              style={{
                                color: active
                                  ? theme.colors.accentForeground
                                  : theme.colors.foreground,
                                fontSize: fs(theme, "sm", 12),
                                fontWeight: active ? "700" : "500",
                              }}
                            >
                              {modeLabel(t, item)}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                  ),
                )}
              </View>
              <Text style={small}>{t("workspaceTeam.mergeStrategy")}</Text>
              <View style={{ flexDirection: "row", gap: 6 }}>
                {MERGE_STRATEGY_ORDER.map((item) => {
                  const active = mergeStrategy === item;
                  return (
                    <Pressable
                      key={item}
                      disabled={controlRun.isPending}
                      accessibilityRole="button"
                      accessibilityLabel={MERGE_STRATEGY_LABEL[item]}
                      accessibilityState={{
                        selected: active,
                        disabled: controlRun.isPending,
                      }}
                      aria-pressed={active}
                      testID={`run-pill-merge-${item}`}
                      onPress={() =>
                        controlRun.mutate({
                          action: "set_merge_strategy",
                          runId,
                          mergeStrategy: item,
                        })
                      }
                      style={({ pressed }) => ({
                        flex: 1,
                        minHeight: 44,
                        paddingHorizontal: 8,
                        paddingVertical: 6,
                        borderRadius: 8,
                        borderWidth: 1,
                        borderColor: active
                          ? theme.colors.accent
                          : theme.colors.border,
                        backgroundColor: active
                          ? theme.colors.accent
                          : theme.colors.surface2,
                        alignItems: "center",
                        justifyContent: "center",
                        opacity: controlRun.isPending ? 0.5 : pressed ? 0.85 : 1,
                      })}
                    >
                      <Text
                        numberOfLines={1}
                        style={{
                          color: active
                            ? theme.colors.accentForeground
                            : theme.colors.foreground,
                          fontSize: fs(theme, "sm", 12),
                          fontWeight: active ? "700" : "500",
                        }}
                      >
                        {MERGE_STRATEGY_LABEL[item]}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </SectionCard>

            <SectionCard
              theme={theme}
              layout={layout}
              title={t("workspaceTeam.pendingApprovalsTitle", {
                count: approvals.length,
              })}
              subtitle={t("workspaceTeam.pendingApprovalsSubtitle")}
            >
              {detailQuery.isPending ? (
                <Text style={small}>{t("runs.loadingDetail")}</Text>
              ) : null}
              {detailQuery.isError ? (
                <ErrorBanner
                  theme={theme}
                  layout={layout}
                  message={`${t("runs.errorDetail")}: ${errText(detailQuery.error)}`}
                  onRetry={() => void detailQuery.refetch()}
                />
              ) : null}
              {!detailQuery.isPending &&
              !detailQuery.isError &&
              approvals.length === 0 ? (
                <Text style={small}>{t("common.empty")}</Text>
              ) : null}
              {approvals.map((approval) => (
                <View
                  key={approval.id}
                  style={{
                    backgroundColor: theme.colors.surface2,
                    borderColor: theme.colors.border,
                    borderWidth: 1,
                    borderRadius: 8,
                    padding: compact ? 8 : 10,
                    gap: 6,
                  }}
                >
                  <Text style={base}>{approval.summary}</Text>
                  <Text style={small}>
                    {approval.kind}
                    {approval.role ? ` · ${approval.role}` : ""}
                    {approval.taskId ? ` · ${approval.taskId}` : ""}
                  </Text>
                  <View style={row}>
                    <ActionButton
                      theme={theme}
                      layout={layout}
                      label={t("workspaceTeam.approve")}
                      variant="primary"
                      disabled={resolveApproval.isPending}
                      testID={`run-pill-approve-${approval.id}`}
                      onPress={() =>
                        resolveApproval.mutate({
                          runId,
                          approvalId: approval.id,
                          status: "approved",
                        })
                      }
                    />
                    <ActionButton
                      theme={theme}
                      layout={layout}
                      label={t("workspaceTeam.reject")}
                      variant="danger"
                      disabled={resolveApproval.isPending}
                      testID={`run-pill-reject-${approval.id}`}
                      onPress={() =>
                        resolveApproval.mutate({
                          runId,
                          approvalId: approval.id,
                          status: "rejected",
                        })
                      }
                    />
                  </View>
                </View>
              ))}
            </SectionCard>
          </>
        )}

        {runId && !closed ? (
          <ActionButton
            theme={theme}
            layout={layout}
            label={t("cmd.openRuns")}
            variant="ghost"
            onPress={openRuns}
          />
        ) : null}
      </View>
    </ScrollView>
  );
}

export default RunPill;
