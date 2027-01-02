import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Pressable, Text, View, type LayoutChangeEvent, type ViewStyle } from "react-native";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { useRpc, useTranslation, type PluginScreenProps } from "@getpaseo/plugin/client";
import type { z } from "zod";
import { messages, resolveUiLocale, type I18nKey } from "../i18n.js";
import {
  ActionButton,
  EmptyState,
  ErrorBanner,
  KeyValueRow,
  SectionCard,
  StatusBadge,
  TabBar,
  TierChip,
  resolveReadableTextOnSurface,
  resolveSolidButtonForeground,
  type BadgeTone,
  type UiLayout,
  type UiTheme,
} from "../ui-kit.js";
import { ConfirmModal } from "../components/ConfirmModal.js";
import {
  orchCaptainCreateRpc,
  orchCatalogRpc,
  orchLogsListRpc,
  orchNoteReadRpc,
  orchRunControlRpc,
  orchRunDetailRpc,
  orchRunsListRpc,
  orchTeamsReadRpc,
  type OrchCaptainCreateInputSchema,
  type OrchRunDetailOutputSchema,
  type RunSummarySchema,
} from "../../shared/rpc.js";
import { DEFAULT_LOGICAL_TEAMS } from "../../shared/settings.js";
import {
  catalogKey,
  logsKey,
  resolveServerId,
  runDetailKey,
  runsListKey,
  teamsKey,
  useRunEventsLive,
} from "../query-keys.js";
import { ActivityView } from "../command-center/ActivityView.js";
import { formatOrchEvent } from "../hooks/useOrchestratorState.js";
import type { ActivitySeverity, ActivityTimelineItem } from "../../shared/ui-contracts.js";
import { teamDisplayName, teamKey, type HumanGate, type OrchEvent, type RunMode } from "../../shared/contracts.js";

type FilterId = "all" | "active" | "paused" | "review" | "closed";

type RunSummary = z.infer<typeof RunSummarySchema>;
type RunStatus = RunSummary["status"];
type RunDetailView = z.infer<typeof OrchRunDetailOutputSchema>["run"];
type CaptainCreateInput = z.infer<typeof OrchCaptainCreateInputSchema>;

type RunControlInput =
  | { action: "pause"; runId: string; reason?: string }
  | { action: "resume"; runId: string; reason?: string }
  | { action: "close"; runId: string; reason?: string; force?: boolean }
  | { action: "force_close"; runId: string; reason?: string }
  | { action: "gc"; runId?: string };

interface Feedback {
  ok: boolean;
  text: string;
}

const RUN_LOGS_LIMIT = 200;

const STATUS_KEY: Record<
  RunStatus,
  | "runs.statusDraft"
  | "runs.statusAwaitingBrief"
  | "runs.statusActive"
  | "runs.statusPaused"
  | "runs.statusClosed"
  | "runs.statusAborted"
> = {
  draft: "runs.statusDraft",
  awaiting_brief: "runs.statusAwaitingBrief",
  active: "runs.statusActive",
  paused: "runs.statusPaused",
  closed: "runs.statusClosed",
  aborted: "runs.statusAborted",
};

function toActivitySeverity(level: string): ActivitySeverity {
  if (level === "error") return "error";
  if (level === "warn") return "warn";
  if (level === "debug") return "debug";
  return "info";
}

function safeTimestamp(ts: string): number {
  const parsed = Date.parse(ts);
  return Number.isFinite(parsed) ? parsed : 0;
}

function statusTone(status: RunStatus): BadgeTone {
  if (status === "active") return "success";
  if (status === "paused") return "warning";
  if (status === "closed" || status === "aborted") return "neutral";
  return "info";
}

function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatTime(ms: number): string {
  const date = new Date(ms);
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function matchesFilter(run: RunSummary, filter: FilterId): boolean {
  if (filter === "all") return true;
  if (filter === "active") return run.status === "active";
  if (filter === "paused") return run.status === "paused";
  if (filter === "closed") return run.status === "closed" || run.status === "aborted";
  return run.status === "draft" || run.status === "awaiting_brief" || run.pendingApprovalCount > 0;
}

const TASK_STATUS_ORDER = [
  "doing",
  "waiting_dependency",
  "todo",
  "pending",
  "escalated",
  "done",
  "failed",
  "cancelled",
] as const;

const TASK_STATUS_KEY: Record<(typeof TASK_STATUS_ORDER)[number], I18nKey> = {
  doing: "taskStatus.doing",
  waiting_dependency: "taskStatus.waiting_dependency",
  todo: "taskStatus.todo",
  pending: "taskStatus.pending",
  escalated: "taskStatus.escalated",
  done: "taskStatus.done",
  failed: "taskStatus.failed",
  cancelled: "taskStatus.cancelled",
};

function taskSummary(
  detail: RunDetailView,
  emptyLabel: string,
  t: (key: I18nKey) => string,
): string {
  const counts: Record<string, number> = {};
  for (const task of Object.values(detail.tasks)) {
    counts[task.status] = (counts[task.status] ?? 0) + 1;
  }
  return (
    TASK_STATUS_ORDER.filter((status) => counts[status])
      .map((status) => `${t(TASK_STATUS_KEY[status])} ${counts[status]}`)
      .join(" · ") || emptyLabel
  );
}

function waitingTaskCountOf(detail: RunDetailView): number {
  return Object.values(detail.tasks).filter((task) => {
    if (task.status === "waiting_dependency") return true;
    const lease = task.activeAttemptId ? detail.leases[task.activeAttemptId] : undefined;
    return lease?.status === "waiting_dependency";
  }).length;
}

function stalledLeaseCount(detail: RunDetailView): number {
  return Object.values(detail.leases).filter((lease) => {
    if (lease.status !== "stalled" && lease.status !== "host_offline") return false;
    const task = detail.tasks[lease.taskId];
    return (
      task !== undefined &&
      task.activeAttemptId === lease.attemptId &&
      task.status !== "done" &&
      task.status !== "cancelled"
    );
  }).length;
}

function pendingApprovalCount(detail: RunDetailView): number {
  return Object.values(detail.approvals).filter((approval) => approval.status === "pending").length;
}

const rowBetween: ViewStyle = { flexDirection: "row", justifyContent: "space-between", alignItems: "flex-start", gap: 8 };
const chipRow: ViewStyle = { flexDirection: "row", flexWrap: "wrap", gap: 6, alignItems: "center" };
const fill: ViewStyle = { flex: 1, minWidth: 0, gap: 4 };

function liveStatusTone(status: string): BadgeTone {
  return status === "live"
    ? "success"
    : status === "connecting"
      ? "info"
      : status === "error"
        ? "warning"
        : "neutral";
}

export function RunsScreen({ theme, layout, params, navigation }: PluginScreenProps) {
  const { t, locale: rawLocale } = useTranslation(messages);
  const locale = resolveUiLocale(rawLocale);
  const [filter, setFilter] = useState<FilterId>("all");
  const [selectedRunId, setSelectedRunId] = useState<string | null>(params.runId ?? null);
  const [detailTab, setDetailTab] = useState<"feed" | "overview" | "logs">("feed");
  const [feedFilter, setFeedFilter] = useState<"all" | "notes" | "errors">("all");
  const [logsFilter, setLogsFilter] = useState<"all" | "notes" | "errors">("all");
  const [focusedTaskId, setFocusedTaskId] = useState<string | null>(null);
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string | null>(null);
  const [captainTeamName, setCaptainTeamName] = useState<string | null>(null);
  const [captainModeOverride, setCaptainModeOverride] = useState<RunMode | null>(null);
  const [captainGateOverride, setCaptainGateOverride] = useState<HumanGate | null>(null);
  const [newCaptainOpen, setNewCaptainOpen] = useState(false);
  const [feedback, setFeedback] = useState<Feedback | null>(() =>
    params.gcFeedback
      ? { ok: params.gcOk !== "false", text: params.gcFeedback }
      : null,
  );
  const [confirmAction, setConfirmAction] = useState<
    | { kind: "close"; run: RunSummary; force: boolean }
    | { kind: "gc_global" }
    | { kind: "gc_run"; run: RunSummary }
    | null
  >(null);
  const scrollRef = useRef<{ scrollTo?: (opts: { y: number; animated?: boolean }) => void } | null>(null);
  const detailOffsetYRef = useRef<number | null>(null);
  const pendingScrollToDetailRef = useRef(false);
  const consumedGcFeedbackRef = useRef<string | null>(
    params.gcFeedback ? `${params.gcOk ?? ""}:${params.gcFeedback}` : null,
  );

  useEffect(() => {
    if (!params.gcFeedback) return;
    const token = `${params.gcOk ?? ""}:${params.gcFeedback}`;
    if (consumedGcFeedbackRef.current === token) return;
    consumedGcFeedbackRef.current = token;
    setFeedback({ ok: params.gcOk !== "false", text: params.gcFeedback });
  }, [params.gcFeedback, params.gcOk]);
  const readRuns = useRpc(orchRunsListRpc);
  const readDetail = useRpc(orchRunDetailRpc);
  const readLogs = useRpc(orchLogsListRpc);
  const readNoteRpc = useRpc(orchNoteReadRpc);
  const readCatalog = useRpc(orchCatalogRpc);
  const readTeams = useRpc(orchTeamsReadRpc);
  const controlRpc = useRpc(orchRunControlRpc);
  const createCaptainRpc = useRpc(orchCaptainCreateRpc);
  const compact = layout.compact;
  const small = { color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 };
  const title = { color: theme.colors.foreground, fontSize: theme.fontSize?.lg ?? 16, fontWeight: "700" as const };
  const runsQuery = useQuery({
    queryKey: runsListKey(true),
    queryFn: () => readRuns({ includeClosed: true }),
    refetchInterval: 5000,
  });
  const catalogQuery = useQuery({
    queryKey: catalogKey(),
    queryFn: () => readCatalog({}),
  });
  const detailQuery = useQuery({
    queryKey: runDetailKey(selectedRunId ?? ""),
    queryFn: () => readDetail({ runId: selectedRunId ?? "" }),
    enabled: selectedRunId !== null,
  });
  const logsQuery = useQuery({
    queryKey: logsKey({ runId: selectedRunId ?? undefined, limit: RUN_LOGS_LIMIT }),
    queryFn: () => readLogs({ runId: selectedRunId ?? undefined, limit: RUN_LOGS_LIMIT }),
    enabled: selectedRunId !== null && detailTab === "logs",
    refetchInterval: 10000,
  });
  const teamsQuery = useQuery({
    queryKey: teamsKey(),
    queryFn: () => readTeams({}),
    staleTime: 30_000,
  });
  const live = useRunEventsLive(selectedRunId, { maxEvents: 200 });

  const workspaces = catalogQuery.data?.workspaces ?? [];
  const catalogHosts = catalogQuery.data?.hosts ?? [];
  const activeWorkspaceId =
    (selectedWorkspaceId && workspaces.some((ws) => ws.id === selectedWorkspaceId)
      ? selectedWorkspaceId
      : workspaces[0]?.id) ?? undefined;
  const runs = runsQuery.data?.runs ?? [];
  const visibleRuns = [...runs].filter((run) => matchesFilter(run, filter)).sort((a, b) => b.updatedAt - a.updatedAt);
  const counts = {
    all: runs.length,
    active: runs.filter((run) => matchesFilter(run, "active")).length,
    paused: runs.filter((run) => matchesFilter(run, "paused")).length,
    review: runs.filter((run) => matchesFilter(run, "review")).length,
    closed: runs.filter((run) => matchesFilter(run, "closed")).length,
  };
  const detail = detailQuery.data?.run ?? null;
  const tabs = [
    { id: "all", label: t("runs.filterAll"), badge: counts.all },
    { id: "active", label: t("runs.filterActive"), badge: counts.active },
    { id: "paused", label: t("runs.filterPaused"), badge: counts.paused },
    { id: "review", label: t("runs.filterReview"), badge: counts.review },
    { id: "closed", label: t("runs.filterClosed"), badge: counts.closed },
  ] as const;

  const teams = teamsQuery.data?.teams ?? DEFAULT_LOGICAL_TEAMS;
  const teamMatches = (team: (typeof teams)[number], name: string) =>
    teamKey(team) === name || team.name === name;
  const effectiveTeamName =
    captainTeamName && teams.some((team) => teamMatches(team, captainTeamName))
      ? captainTeamName
      : teams[0]
        ? teamKey(teams[0]) || null
        : null;
  const selectedTeam = teams.find(
    (team) => effectiveTeamName !== null && teamMatches(team, effectiveTeamName),
  );
  const resolveTeamDisplayName = (rawName: string): string => {
    const match = teams.find((team) => teamMatches(team, rawName));
    return match ? teamDisplayName(match) : rawName;
  };
  const resolveRunTeamName = (run: RunSummary): string =>
    resolveTeamDisplayName(run.teamName);
  const resolveRunDisplayName = (run: RunSummary): string => {
    if (run.displayName && run.displayName !== run.teamName) {
      return run.displayName;
    }
    return resolveRunTeamName(run);
  };
  const effectiveMode = captainModeOverride ?? selectedTeam?.defaultMode ?? "contract";
  const effectiveGate = captainGateOverride ?? selectedTeam?.defaultGate ?? "brief-confirm";
  const captainInput = (): CaptainCreateInput => ({
    ...(activeWorkspaceId ? { workspaceId: activeWorkspaceId } : {}),
    ...(effectiveTeamName ? { teamName: effectiveTeamName } : {}),
    mode: effectiveMode,
    gate: effectiveGate,
  });

  const createCaptain = useMutation({
    mutationFn: (input: CaptainCreateInput) => createCaptainRpc(input),
    onSuccess: (created) => {
      const model = `${created.provider}${created.model ? `/${created.model}` : ""}`;
      setFeedback({
        ok: true,
        text: t("runs.captainCreated", { model }),
      });
      setNewCaptainOpen(false);
      if (navigation) {
        const serverId = resolveServerId("local", catalogHosts);
        navigation.openAgent({
          agentId: created.agentId,
          ...(serverId ? { serverId } : {}),
        });
      }
    },
    onError: (error) =>
      setFeedback({ ok: false, text: t("runs.createCaptainFailed", { error: errText(error) }) }),
  });
  const controlRun = useMutation({
    mutationFn: (input: RunControlInput) => controlRpc(input),
    onSuccess: (result, input) => {
      if (result.action === "gc") {
        setFeedback({
          ok: true,
          text: t("runs.gcDone", {
            paths: result.removedPaths.length,
            branches: result.removedBranches.length,
          }),
        });
      } else if ("ok" in result && result.ok === false) {
        if (!result.requiresForce) {
          setFeedback({
            ok: false,
            text: t("runs.controlFailed", { error: result.message }),
          });
        }
      } else {
        const action =
          input.action === "pause"
            ? t("runs.actionPaused")
            : input.action === "resume"
              ? t("runs.actionResumed")
              : t("runs.actionClosed");
        setFeedback({
          ok: true,
          text: t("runs.controlDone", {
            action,
            runId: result.run.runId,
            status: t(STATUS_KEY[result.run.status]),
          }),
        });
      }
      void runsQuery.refetch();
      if (selectedRunId) void detailQuery.refetch();
    },
    onError: (error) =>
      setFeedback({ ok: false, text: t("runs.controlFailed", { error: errText(error) }) }),
  });

  const refreshAll = (): void => {
    void runsQuery.refetch();
    if (selectedRunId) void detailQuery.refetch();
  };
  const selectRun = (runId: string): void => {
    if (selectedRunId === runId) {
      pendingScrollToDetailRef.current = false;
      setSelectedRunId(null);
      return;
    }
    setSelectedRunId(runId);
    setDetailTab("feed");
    setFeedFilter("all");
    setLogsFilter("all");
    setFocusedTaskId(null);
    setFeedback(null);
    if (detailOffsetYRef.current !== null && typeof scrollRef.current?.scrollTo === "function") {
      pendingScrollToDetailRef.current = false;
      scrollRef.current.scrollTo({ y: Math.max(0, detailOffsetYRef.current - 12), animated: true });
    } else {
      pendingScrollToDetailRef.current = true;
    }
  };
  const handleDetailLayout = (event: LayoutChangeEvent): void => {
    const nextY = event.nativeEvent.layout.y;
    detailOffsetYRef.current = nextY;
    if (pendingScrollToDetailRef.current && typeof scrollRef.current?.scrollTo === "function") {
      pendingScrollToDetailRef.current = false;
      scrollRef.current.scrollTo({ y: Math.max(0, nextY - 12), animated: true });
    }
  };
  const handleReadNote = async (key: string): Promise<string | null> => {
    if (!selectedRunId) return null;
    const result = await readNoteRpc({ runId: selectedRunId, key });
    return result.body;
  };
  const modeLabel = (mode: RunMode): string => {
    if (mode === "none") return t("mode.none");
    if (mode === "delegation") return t("mode.delegation");
    if (mode === "team") return t("mode.team");
    return t("mode.contract");
  };
  const gateLabel = (gate: HumanGate): string => {
    if (gate === "auto") return t("gate.auto");
    if (gate === "brief-confirm") return t("gate.briefConfirm");
    return t("gate.riskGate");
  };
  const mergedDetailEvents = (() => {
    const base = detailQuery.data?.events ?? [];
    if (live.events.length === 0) return base;
    const bySeq = new Map<number, OrchEvent>();
    for (const ev of base) bySeq.set(ev.seq, ev);
    for (const ev of live.events) bySeq.set(ev.seq, ev);
    return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  })();
  const activityItems: ActivityTimelineItem[] = (() => {
    const items: ActivityTimelineItem[] = [];
    for (const evt of mergedDetailEvents) {
      const formatted = formatOrchEvent(evt);
      items.push({
        id: `evt-${evt.seq}`,
        category: "event",
        severity: formatted.severity,
        timestamp: evt.at,
        title: evt.type,
        body: formatted.body,
        taskId: formatted.taskId,
        role: formatted.role,
        eventType: evt.type,
        details: formatted.details,
      });
    }
    for (const comm of detailQuery.data?.commLog ?? []) {
      items.push({
        id: `comm-${comm.seq}`,
        category: "comm",
        severity: comm.deliveryStatus === "dropped" || comm.deliveryStatus === "stale" ? "warn" : "info",
        timestamp: comm.at,
        title: `${comm.fromRole} -> ${comm.toRole}`,
        body: comm.text,
        taskId: comm.taskId ?? undefined,
        role: comm.fromRole,
      });
    }
    for (const note of detailQuery.data?.sharedNotes ?? []) {
      items.push({
        id: `note-${note.key}`,
        category: "note",
        severity: "info",
        timestamp: note.updatedAt,
        title: note.title,
        body: note.title,
        noteKey: note.key,
        role: note.updatedByRole,
      });
    }
    return items;
  })();
  const logActivityItems: ActivityTimelineItem[] = (logsQuery.data?.entries ?? []).map((log, idx) => ({
    id: `log-${log.ts}-${idx}`,
    category: "log",
    severity: toActivitySeverity(log.level),
    timestamp: safeTimestamp(log.ts),
    title: `${log.scope}:${log.event}`,
    body: log.message,
    taskId: log.taskId,
    role: log.role,
    details: log.details,
  }));
  const openCaptainWorkspace = (): void => {
    if (!detail || !navigation) return;
    const ref = detail.captainRef;
    const serverId = resolveServerId(ref.hostId, catalogHosts);
    navigation.openWorkspace({
      workspaceId: ref.workspaceId,
      ...(serverId ? { serverId } : {}),
    });
  };

  const metricCell: ViewStyle = { flex: 1, minWidth: 0, gap: 2 };
  const metricRow: ViewStyle = { flexDirection: "row", gap: compact ? 8 : 12, alignItems: "flex-start" };
  const metricLabel = { color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12, lineHeight: Math.round((theme.fontSize?.sm ?? 12) * 1.3) };
  const metricValue = { color: theme.colors.foreground, fontSize: theme.fontSize?.sm ?? 12, lineHeight: Math.round((theme.fontSize?.sm ?? 12) * 1.35), fontWeight: "600" as const };
  const metricMono = { color: theme.colors.foreground, fontSize: theme.fontSize?.code ?? 12, lineHeight: Math.round((theme.fontSize?.code ?? 12) * 1.35), fontWeight: "500" as const };
  const newCaptainToggleFg = newCaptainOpen
    ? theme.colors.foreground
    : resolveSolidButtonForeground(theme.colors.accent, theme.colors.accentForeground);

  return (
    <>
      {live.subscriber}
      <ScrollView
        ref={scrollRef as never}
        style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
        contentContainerStyle={{ padding: compact ? 12 : 20, gap: compact ? 12 : 16 }}
        keyboardShouldPersistTaps="handled"
        testID="runs-screen"
      >
      <View style={{ flexDirection: compact ? "column" : "row", justifyContent: "space-between", gap: 10, alignItems: compact ? "stretch" : "flex-start" }}>
        <View style={compact ? { gap: 4 } : { flex: 1, minWidth: 0, gap: 4 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.["2xl"] ?? 20, fontWeight: "700" }}>
            {t("runs.title")}
          </Text>
          <Text style={small}>
            {t("runs.subtitle")}
          </Text>
        </View>
        <View style={chipRow}>
          <Pressable
            testID="runs-new-captain-toggle"
            accessibilityRole="button"
            accessibilityLabel={t("runs.newCaptain")}
            accessibilityState={{ expanded: newCaptainOpen }}
            onPress={() => setNewCaptainOpen((open) => !open)}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              gap: 6,
              minHeight: 44,
              paddingHorizontal: compact ? 12 : 14,
              paddingVertical: 8,
              borderRadius: 8,
              borderWidth: 1,
              backgroundColor: newCaptainOpen ? theme.colors.surface2 : theme.colors.accent,
              borderColor: newCaptainOpen ? theme.colors.border : theme.colors.accent,
              opacity: pressed ? 0.78 : 1,
            })}
          >
            <Text style={{ color: newCaptainToggleFg, fontSize: theme.fontSize?.base ?? 14, fontWeight: "600" }}>
              {newCaptainOpen ? `${t("runs.newCaptain")} ▴` : `${t("runs.newCaptain")} ▾`}
            </Text>
          </Pressable>
          <ActionButton theme={theme} layout={layout} label={t("runs.refresh")} variant="ghost" onPress={refreshAll} />
          <ActionButton
            theme={theme}
            layout={layout}
            label={t("runs.worktreeGcBtn")}
            variant="secondary"
            disabled={controlRun.isPending}
            testID="runs-global-gc-btn"
            onPress={() => setConfirmAction({ kind: "gc_global" })}
          />
        </View>
      </View>

      {newCaptainOpen ? (
        <SectionCard theme={theme} layout={layout} testID="runs-new-captain-drawer">
          {workspaces.length > 1 ? (
            <View style={chipRow} testID="runs-captain-workspace-row">
              <Text style={small}>{t("runs.workspaceLabel")}</Text>
              {workspaces.map((ws) => {
                const selected = ws.id === activeWorkspaceId;
                return (
                  <TierChip
                    key={ws.id}
                    theme={theme}
                    layout={layout}
                    label={ws.title || ws.name || ws.id}
                    selected={selected}
                    onPress={() => setSelectedWorkspaceId(ws.id)}
                  />
                );
              })}
            </View>
          ) : null}

          {teamsQuery.isError ? (
            <ErrorBanner
              theme={theme}
              layout={layout}
              title={t("runs.errorTeams")}
              message={errText(teamsQuery.error)}
              onRetry={() => void teamsQuery.refetch()}
            />
          ) : null}
          <View style={chipRow} testID="runs-captain-team-row">
            <Text style={small}>{t("runs.teamLabel")}</Text>
            {teams.map((team) => (
              <TierChip
                key={teamKey(team)}
                theme={theme}
                layout={layout}
                label={teamDisplayName(team)}
                selected={teamKey(team) === effectiveTeamName}
                onPress={() => {
                  setCaptainTeamName(teamKey(team));
                  setCaptainModeOverride(null);
                  setCaptainGateOverride(null);
                }}
                testID={`captain-team-${teamDisplayName(team)}`}
              />
            ))}
          </View>
          <View style={chipRow} testID="runs-captain-mode-row">
            <Text style={small}>{t("runs.modeLabel")}</Text>
            {(["none", "delegation", "team", "contract"] as const).map((mode) => (
              <TierChip
                key={mode}
                theme={theme}
                layout={layout}
                label={modeLabel(mode)}
                selected={mode === effectiveMode}
                onPress={() => setCaptainModeOverride(mode)}
                testID={`captain-mode-${mode}`}
              />
            ))}
          </View>
          <View style={chipRow} testID="runs-captain-gate-row">
            <Text style={small}>{t("runs.gateLabel")}</Text>
            {(["auto", "brief-confirm", "risk-gate"] as const).map((gate) => (
              <TierChip
                key={gate}
                theme={theme}
                layout={layout}
                label={gateLabel(gate)}
                selected={gate === effectiveGate}
                onPress={() => setCaptainGateOverride(gate)}
                testID={`captain-gate-${gate}`}
              />
            ))}
          </View>
          <View style={chipRow}>
            <ActionButton
              theme={theme}
              layout={layout}
              label={t("runs.createCaptainAction")}
              variant="primary"
              loading={createCaptain.isPending}
              onPress={() => createCaptain.mutate(captainInput())}
              testID="runs-new-captain-submit"
            />
            <ActionButton
              theme={theme}
              layout={layout}
              label={t("common.collapse")}
              variant="ghost"
              onPress={() => setNewCaptainOpen(false)}
            />
          </View>
        </SectionCard>
      ) : null}

      <TabBar theme={theme} layout={layout} tabs={tabs} activeId={filter} onChange={setFilter} testID="runs-screen-tabs" />

      {feedback ? (
        feedback.ok ? (
          <View
            testID="runs-feedback-banner"
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              paddingHorizontal: 12,
              paddingVertical: 8,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: theme.colors.statusSuccess,
              backgroundColor: theme.colors.surface1,
            }}
          >
            <Text
              selectable
              style={{
                flex: 1,
                minWidth: 0,
                color: resolveReadableTextOnSurface(
                  theme.colors.statusSuccess,
                  theme.colors.surface1,
                ),
                fontSize: theme.fontSize?.sm ?? 12,
              }}
            >
              {feedback.text}
            </Text>
            <ActionButton
              theme={theme}
              layout={layout}
              label={t("common.dismiss")}
              variant="ghost"
              testID="runs-feedback-dismiss"
              onPress={() => setFeedback(null)}
            />
          </View>
        ) : (
          <ErrorBanner theme={theme} layout={layout} message={feedback.text} onDismiss={() => setFeedback(null)} />
        )
      ) : null}

      {runsQuery.isError ? (
        <ErrorBanner
          theme={theme}
          layout={layout}
          title={t("runs.errorRuns")}
          message={errText(runsQuery.error)}
          onRetry={() => void runsQuery.refetch()}
        />
      ) : null}
      {runsQuery.isPending ? <Text style={small}>{t("runs.loadingList")}</Text> : null}

      {!runsQuery.isPending && !runsQuery.isError && visibleRuns.length === 0 ? (
        <EmptyState
          theme={theme}
          layout={layout}
          title={filter === "all" ? t("runs.emptyAllTitle") : t("runs.emptyFilterTitle")}
          description={filter === "all" ? t("runs.emptyAllDesc") : filter === "paused" ? t("runs.pausedHint") : t("runs.emptyFilterDesc")}
          actionLabel={t("runs.refresh")}
          onAction={refreshAll}
        />
      ) : null}

      {visibleRuns.map((run) => {
        const isSelected = selectedRunId === run.runId;
        return (
        <SectionCard
          key={run.runId}
          theme={theme}
          layout={layout}
          testID={`run-card-${run.runId}`}
          style={
            isSelected
              ? { borderColor: theme.colors.accent, borderWidth: 2 }
              : undefined
          }
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("runs.viewDetail", { runId: run.runId })}
            accessibilityState={{ selected: isSelected }}
            onPress={() => selectRun(run.runId)}
            style={{ gap: 4 }}
          >
            <View style={rowBetween}>
              <View style={fill}>
                <Text style={title} testID={`run-title-${run.runId}`}>
                  {resolveRunDisplayName(run)}
                </Text>
                <Text style={small}>
                  {resolveRunDisplayName(run) !== resolveRunTeamName(run)
                    ? `${resolveRunTeamName(run)} · ${run.runId}`
                    : run.runId}
                </Text>
              </View>
              <View style={chipRow}>
                {isSelected ? (
                  <StatusBadge
                    theme={theme}
                    layout={layout}
                    label={t("runs.selectedBadge")}
                    tone="accent"
                    testID={`run-selected-badge-${run.runId}`}
                  />
                ) : null}
                <StatusBadge theme={theme} layout={layout} label={t(STATUS_KEY[run.status])} tone={statusTone(run.status)} />
              </View>
            </View>
            <Text style={small}>{run.repoRoot}</Text>
          </Pressable>

          <View style={chipRow}>
            <StatusBadge theme={theme} layout={layout} label={modeLabel(run.mode)} tone="info" />
            <StatusBadge theme={theme} layout={layout} label={gateLabel(run.gate)} tone={run.gate === "auto" ? "neutral" : "warning"} />
            {run.customDisplayName ? (
              <StatusBadge theme={theme} layout={layout} label={t("naming.customLabel")} tone="neutral" />
            ) : run.displayName && run.displayName !== run.teamName ? (
              <StatusBadge theme={theme} layout={layout} label={t("naming.autoLabel")} tone="neutral" />
            ) : null}
            {run.status === "paused" ? <StatusBadge theme={theme} layout={layout} label={t("runs.pausedResumeBadge")} tone="warning" /> : null}
            {(run.waitingTaskCount ?? 0) > 0 ? <StatusBadge theme={theme} layout={layout} label={t("tasks.groupWaiting", { count: run.waitingTaskCount ?? 0 })} tone="info" /> : null}
            {run.stalledTaskCount > 0 ? <StatusBadge theme={theme} layout={layout} label={t("runs.stalledBadge", { count: run.stalledTaskCount })} tone="danger" /> : null}
            {run.pendingApprovalCount > 0 ? <StatusBadge theme={theme} layout={layout} label={t("runs.pendingApprovalBadge", { count: run.pendingApprovalCount })} tone="warning" /> : null}
          </View>

          <View
            testID={`run-metrics-${run.runId}`}
            style={{
              gap: compact ? 6 : 8,
              paddingTop: 6,
              borderTopWidth: 1,
              borderTopColor: theme.colors.border,
            }}
          >
            <View style={metricRow}>
              <View style={metricCell}>
                <Text style={metricLabel}>{t("runs.labelTasks")}</Text>
                <Text numberOfLines={1} style={metricValue}>
                  {t("runs.tasksValue", { active: run.activeTaskCount, total: run.taskCount })}
                </Text>
              </View>
              <View style={metricCell}>
                <Text style={metricLabel}>{t("runs.labelMembers")}</Text>
                <Text numberOfLines={1} style={metricValue}>
                  {t("runs.membersValue", { active: run.activeMemberCount, pending: run.pendingApprovalCount })}
                </Text>
              </View>
            </View>
            <View style={metricRow}>
              <View style={metricCell}>
                <Text style={metricLabel}>{t("runs.labelBranch")}</Text>
                <Text numberOfLines={1} selectable style={metricMono}>
                  {`${run.baseBranch} → ${run.integrationBranch}`}
                </Text>
              </View>
              <View style={metricCell}>
                <Text style={metricLabel}>{t("runs.labelUpdatedAt")}</Text>
                <Text numberOfLines={1} style={metricValue}>
                  {formatTime(run.updatedAt)}
                </Text>
              </View>
            </View>
          </View>

          <View style={chipRow}>
            {run.status === "active" ? (
              <ActionButton
                theme={theme}
                layout={layout}
                label={t("workspaceTeam.pause")}
                variant="secondary"
                disabled={controlRun.isPending}
                onPress={() => controlRun.mutate({ action: "pause", runId: run.runId, reason: "paused from Runs screen" })}
              />
            ) : null}
            {run.status === "paused" ? (
              <ActionButton
                theme={theme}
                layout={layout}
                label={t("workspaceTeam.resume")}
                variant="primary"
                disabled={controlRun.isPending}
                onPress={() => controlRun.mutate({ action: "resume", runId: run.runId, reason: "resumed from Runs screen" })}
              />
            ) : null}
            {run.status !== "closed" && run.status !== "aborted" ? (
              <ActionButton
                theme={theme}
                layout={layout}
                label={t("common.close")}
                variant="danger"
                disabled={controlRun.isPending}
                testID={`run-close-btn-${run.runId}`}
                onPress={() => {
                  const force =
                    (run.mode === "team" || run.mode === "contract") &&
                    run.finalReviewStatus === "pending";
                  setConfirmAction({ kind: "close", run, force });
                }}
              />
            ) : null}
            {run.status === "closed" || run.status === "aborted" ? (
              <ActionButton
                theme={theme}
                layout={layout}
                label={t("runs.worktreeGcBtn")}
                variant="ghost"
                disabled={controlRun.isPending}
                testID={`run-gc-btn-${run.runId}`}
                onPress={() => setConfirmAction({ kind: "gc_run", run })}
              />
            ) : null}
            <ActionButton
              theme={theme}
              layout={layout}
              label={isSelected ? t("runs.collapsed") : t("runs.detail")}
              variant={isSelected ? "primary" : "secondary"}
              testID={`run-detail-btn-${run.runId}`}
              onPress={() => selectRun(run.runId)}
            />
          </View>
        </SectionCard>
        );
      })}

      {selectedRunId ? (
        <View onLayout={handleDetailLayout}>
        <SectionCard
          theme={theme}
          layout={layout}
          title={t("runs.detailTitle")}
          subtitle={detail?.displayName ? `${detail.displayName} · ${selectedRunId}` : selectedRunId}
          headerRight={
            <View style={chipRow}>
              <StatusBadge
                theme={theme}
                layout={layout}
                label={t("runs.liveStatus", { status: live.status })}
                tone={liveStatusTone(live.status)}
                testID="runs-live-status"
              />
              <ActionButton
                theme={theme}
                layout={layout}
                label={t("runs.collapsed")}
                variant="ghost"
                onPress={() => setSelectedRunId(null)}
              />
            </View>
          }
          testID="run-detail"
        >
          {detailQuery.isPending ? <Text style={small}>{t("runs.loadingDetail")}</Text> : null}
          {detailQuery.isError ? (
            <ErrorBanner
              theme={theme}
              layout={layout}
              message={t("runs.errorDetailWithMsg", { error: errText(detailQuery.error) })}
              onRetry={() => void detailQuery.refetch()}
            />
          ) : null}
          {detailQuery.data?.eventsTruncated ? (
            <Text style={small}>
              {t("runs.truncated", { total: detailQuery.data.totalEvents })}
            </Text>
          ) : null}
          {detail ? (
            <>
              <TabBar
                theme={theme}
                layout={layout}
                tabs={[
                  { id: "feed", label: t("runs.tabFeed") },
                  { id: "overview", label: t("runs.tabOverview") },
                  { id: "logs", label: t("runs.tabLogs") },
                ] as const}
                activeId={detailTab}
                onChange={setDetailTab}
                testID="run-detail-tabs"
              />

              {detailTab === "feed" ? (
                <ActivityView
                  key="feed"
                  theme={theme}
                  compact={compact}
                  locale={locale}
                  runId={selectedRunId}
                  focusedTaskId={focusedTaskId}
                  filter={feedFilter}
                  items={activityItems}
                  onChangeFilter={setFeedFilter}
                  onClearTaskFocus={() => setFocusedTaskId(null)}
                  onReadNote={handleReadNote}
                />
              ) : detailTab === "logs" ? (
                logsQuery.isPending ? (
                  <Text style={small}>{t("logs.loading")}</Text>
                ) : logsQuery.isError ? (
                  <ErrorBanner
                    theme={theme}
                    layout={layout}
                    message={t("logs.loadFailed", { error: errText(logsQuery.error) })}
                    onRetry={() => void logsQuery.refetch()}
                  />
                ) : (
                  <ActivityView
                    key="logs"
                    theme={theme}
                    compact={compact}
                    locale={locale}
                    runId={selectedRunId}
                    focusedTaskId={focusedTaskId}
                    filter={logsFilter}
                    items={logActivityItems}
                    onChangeFilter={setLogsFilter}
                    onClearTaskFocus={() => setFocusedTaskId(null)}
                  />
                )
              ) : (
                <>
                  <View style={chipRow}>
                    <StatusBadge theme={theme} layout={layout} label={t(STATUS_KEY[detail.status])} tone={statusTone(detail.status)} />
                    <StatusBadge theme={theme} layout={layout} label={modeLabel(detail.mode)} tone="info" />
                    <StatusBadge theme={theme} layout={layout} label={gateLabel(detail.gate)} tone={detail.gate === "auto" ? "neutral" : "warning"} />
                    {waitingTaskCountOf(detail) > 0 ? <StatusBadge theme={theme} layout={layout} label={t("tasks.groupWaiting", { count: waitingTaskCountOf(detail) })} tone="info" /> : null}
                    {detail.status === "paused" ? <StatusBadge theme={theme} layout={layout} label={t("runs.pausedResumeDetailBadge")} tone="warning" /> : null}
                  </View>
                  <KeyValueRow theme={theme} layout={layout} label={t("runs.labelTasks")} value={taskSummary(detail, t("runs.noTasks"), t)} />
                  <KeyValueRow theme={theme} layout={layout} label={t("runs.labelLeases")} value={t("runs.leasesValue", { total: Object.keys(detail.leases).length, stalled: stalledLeaseCount(detail) })} />
                  <KeyValueRow theme={theme} layout={layout} label={t("runs.labelMergeQueue")} value={t("runs.mergeQueueValue", { count: detail.mergeQueue.length })} />
                  <KeyValueRow theme={theme} layout={layout} label={t("runs.labelPendingApprovals")} value={t("runs.pendingApprovalsValue", { count: pendingApprovalCount(detail) })} />
                  <KeyValueRow theme={theme} layout={layout} label={t("runs.labelUpdatedAt")} value={formatTime(detail.updatedAt)} />
                  <View style={chipRow}>
                    <ActionButton
                      theme={theme}
                      layout={layout}
                      label={t("runs.openWorkspace")}
                      variant="secondary"
                      disabled={!navigation}
                      onPress={openCaptainWorkspace}
                    />
                    <ActionButton
                      theme={theme}
                      layout={layout}
                      label={t("runs.refreshDetail")}
                      variant="ghost"
                      onPress={() => void detailQuery.refetch()}
                    />
                  </View>
                </>
              )}
            </>
          ) : null}
        </SectionCard>
        </View>
      ) : null}
      </ScrollView>

      {confirmAction ? (
        <ConfirmModal
          theme={theme}
          layout={layout}
          open
          tone={confirmAction.kind === "close" ? "danger" : "warning"}
          busy={controlRun.isPending}
          title={
            confirmAction.kind === "close"
              ? confirmAction.force
                ? t("runsScreen.confirmForceCloseTitle")
                : t("runsScreen.confirmCloseTitle")
              : t("runsScreen.gcConfirmTitle")
          }
          message={
            confirmAction.kind === "close"
              ? confirmAction.force
                ? t("runsScreen.confirmForceCloseMessage", {
                    mode:
                      confirmAction.run.mode === "team"
                        ? t("teamWorkbench.modeLabelTeam")
                        : t("teamWorkbench.modeLabelContract"),
                  })
                : t("runsScreen.confirmCloseMessage")
              : t("runsScreen.gcConfirmMessage")
          }
          detailLines={
            confirmAction.kind === "close"
              ? confirmAction.force
                ? [
                    `${resolveRunDisplayName(confirmAction.run)} (${confirmAction.run.runId})`,
                    t("runsScreen.confirmForceCloseWarningDetail"),
                    `${t("runs.labelMembers")}: ${t("runs.membersValue", { active: confirmAction.run.activeMemberCount, pending: confirmAction.run.pendingApprovalCount })}`,
                  ]
                : [
                    `${resolveRunDisplayName(confirmAction.run)} (${confirmAction.run.runId})`,
                    `${t("runs.labelMembers")}: ${t("runs.membersValue", { active: confirmAction.run.activeMemberCount, pending: confirmAction.run.pendingApprovalCount })}`,
                  ]
              : confirmAction.kind === "gc_run"
                ? [
                    `${resolveRunDisplayName(confirmAction.run)} (${confirmAction.run.runId})`,
                  ]
                : undefined
          }
          confirmLabel={
            confirmAction.kind === "close"
              ? confirmAction.force
                ? t("runs.forceCloseConfirmBtn")
                : t("runs.closeConfirmBtn")
              : t("runs.gcConfirmBtn")
          }
          cancelLabel={t("common.cancel")}
          onCancel={() => {
            if (!controlRun.isPending) setConfirmAction(null);
          }}
          onConfirm={async () => {
            if (controlRun.isPending) return;
            const target = confirmAction;
            if (target.kind === "close") {
              try {
                await controlRun.mutateAsync(
                  target.force
                    ? {
                        action: "force_close",
                        runId: target.run.runId,
                        reason: "closed from Runs screen",
                      }
                    : {
                        action: "close",
                        runId: target.run.runId,
                        reason: "closed from Runs screen",
                      },
                );
                setConfirmAction(null);
              } catch {
                setConfirmAction(null);
                // Error already surfaced via controlRun.onError feedback state.
              }
              return;
            }
            setConfirmAction(null);
            try {
              if (target.kind === "gc_run") {
                await controlRun.mutateAsync({ action: "gc", runId: target.run.runId });
              } else {
                await controlRun.mutateAsync({ action: "gc" });
              }
            } catch {
              // Error already surfaced via controlRun.onError feedback state.
            }
          }}
        />
      ) : null}
    </>
  );
}
