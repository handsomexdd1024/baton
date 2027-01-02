import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  useRpc,
  useTranslation,
  useWorkspace,
} from "@getpaseo/plugin/client";
import type { PluginWorkspaceSnapshot } from "@getpaseo/plugin";
import {
  isTerminalRunStatus,
  teamDisplayName,
  teamKey,
  type HumanGate,
  type MergeQueueEntry,
  type OrchEvent,
  type ReviewPolicy,
  type RunState,
  type TaskContract,
  type TeamRole,
  type TeamTopology,
  type WorkspaceTeamConfig,
} from "../../shared/contracts.js";
import {
  orchApprovalResolveRpc,
  orchCaptainCreateRpc,
  orchCatalogRpc,
  orchLogsListRpc,
  orchMergeActionRpc,
  orchNoteReadRpc,
  orchRunControlRpc,
  orchRunDetailRpc,
  orchRunsListRpc,
  orchSkillsListRpc,
  orchTaskActionRpc,
  orchTeamsReadRpc,
  orchWorkspaceTeamReadRpc,
  orchWorkspaceTeamSaveRpc,
  type CatalogProfile,
} from "../../shared/rpc.js";
import { DEFAULT_LOGICAL_TEAMS } from "../../shared/settings.js";
import {
  deriveNextAction,
  deriveStaticFinalReviewStatus,
  isOccConflictError,
  toSelectableEscalatorMode,
  type ActivitySeverity,
  type ActivityTimelineItem,
  type CaptainCardSummary,
  type CloseRunOptions,
  type CloseRunOutcome,
  type ClosedRunDigest,
  type DeliverErrorState,
  type DiscoveredSkillSummary,
  type HostAgentProfileSummary,
  type LogicalTeamSummary,
  type MemberCardItem,
  type MemberGroups,
  type MemberTaskBrief,
  type MergeQueueCardItem,
  type NextActionCommand,
  type OrchestratorActionError,
  type OrchestratorPanelParams,
  type OrchestratorPanelViewModel,
  type OrchestratorTabId,
  type PendingApprovalSummary,
  type RunSnapshotSummary,
  type SelectableEscalatorMode,
  type StandbyCaptainInfo,
  type TaskCardGroup,
  type TaskCardItem,
  type UpdateReviewPolicyOutcome,
  type WorkspaceBindingDraft,
  type WorkspaceRoleSkillOverrides,
  type WorkspaceRoleSkills,
} from "../../shared/ui-contracts.js";
import { messages, resolveUiLocale, tKey } from "../i18n.js";
import {
  catalogKey,
  logsKey,
  normalizeRoot,
  QUERY_SCOPE,
  runDetailKey,
  runsListKey,
  selectPreferredWorkspaceRun,
  sharedNoteKey,
  skillsKey,
  teamsKey,
  useRunEventsLive,
  useWorkspaceRoots,
  type RunEventsLiveStatus,
} from "../query-keys.js";

export function workspaceTeamKey(workspaceId: string) {
  return [QUERY_SCOPE, "workspace-team", workspaceId] as const;
}

export function standbyCaptainKey(workspaceId: string) {
  return [QUERY_SCOPE, "standby-captain", workspaceId] as const;
}

/** Flat role-domain option used by task role reassignment. */
export interface FlatRoleOption {
  readonly id: string;
}

function readFlatRoles(run: RunState): ReadonlyArray<TeamRole> {
  const topology = run.teamTopology;
  if (!Array.isArray(topology?.roles)) return [];
  if (run.mode === "none") return [];
  const enabledRoles = run.enabledRoles ?? [];
  const bounded = run.enabledRolesBounded === true || enabledRoles.length > 0;
  if (bounded) {
    // Bounded runs freeze their launch-time mask; never fall back to
    // `enabledInModes` (an explicit empty mask fails closed to no roles).
    const enabled = new Set(enabledRoles);
    return topology.roles.filter((role) => enabled.has(role.id));
  }
  // Legacy unbounded snapshots (pre-v1.5) derive roles from mode membership.
  return topology.roles.filter((role) => role.enabledInModes.includes(run.mode));
}

function findFlatRoleEntry(
  topology: TeamTopology | undefined,
  instanceRole: string,
): TeamTopology["roles"][number] | undefined {
  if (!topology) return undefined;
  const exact = topology.roles.find((role) => role.id === instanceRole);
  if (exact) return exact;
  return topology.roles
    .filter((role) => instanceRole.startsWith(`${role.id}-`))
    .sort((a, b) => b.id.length - a.id.length)[0];
}

/**
 * Resolve the flat role entry for an actual role instance: exact `role.id`
 * match, otherwise `role.id` prefix (`role.startsWith(role.id + "-")`).
 * Missing role/model data falls back to null so the UI renders an empty marker
 * instead of leaking tier/profile strings.
 */
export function resolveRoleModelFromRun(
  run: RunState | null | undefined,
  instanceRole: string,
): { readonly model: string | null; readonly thinking: TeamRole["thinking"] | null } {
  const match = run ? findFlatRoleEntry(run.teamTopology, instanceRole) : undefined;
  return {
    model: match?.model ?? match?.profileId ?? null,
    thinking: match?.thinking ?? null,
  };
}

/** Flat role reassignment domain, sourced from `run.teamTopology.roles`. */
export function resolveFlatRoleOptions(
  run: RunState | null | undefined,
): ReadonlyArray<FlatRoleOption> {
  return run ? readFlatRoles(run).map((role) => ({ id: role.id })) : [];
}

export interface StandbyAgentHandleLike {
  current?: () => unknown;
  refresh?: () => Promise<unknown>;
}

/** Minimal Paseo agents surface required to detect standby Captain sessions. */
export interface StandbyPaseoAgentsLike {
  ref?: (agentId: string) => StandbyAgentHandleLike | null | undefined;
  list?: (options?: {
    filter?: { workspaceId?: string; includeArchived?: boolean };
  }) => Promise<{ entries?: ReadonlyArray<unknown> }>;
  subscribe?: (handler: (update: unknown) => void) => (() => void) | void;
}

export interface OrchestratorPaseoApiLike {
  agents?: StandbyPaseoAgentsLike;
}

export interface StandbyCaptainCacheEntry {
  readonly captain: StandbyCaptainInfo;
  readonly cachedAt: number;
  /** True once an authoritative remote fetch observed this agentId as active. */
  readonly observedRemote?: boolean;
}

export const STANDBY_CACHE_REPLICATION_GRACE_MS = 10_000;

let registeredPaseoApi: OrchestratorPaseoApiLike | null = null;
const standbyCaptainCache = new Map<string, StandbyCaptainCacheEntry>();
const standbyListeners = new Set<() => void>();

function notifyStandbyListeners(): void {
  for (const listener of standbyListeners) {
    try {
      listener();
    } catch {
      // Ignore subscriber errors.
    }
  }
}

export function setOrchestratorPaseoApi(api: OrchestratorPaseoApiLike | null): void {
  registeredPaseoApi = api;
  notifyStandbyListeners();
}

export function getOrchestratorPaseoApi(): OrchestratorPaseoApiLike | null {
  return registeredPaseoApi;
}

export function setStandbyCaptainCache(
  workspaceId: string,
  captain: StandbyCaptainInfo | null,
  options?: { readonly cachedAt?: number; readonly observedRemote?: boolean },
): void {
  if (!workspaceId) return;
  if (captain) {
    const cachedAt =
      typeof options?.cachedAt === "number" && Number.isFinite(options.cachedAt)
        ? options.cachedAt
        : Date.now();
    standbyCaptainCache.set(workspaceId, {
      captain,
      cachedAt,
      observedRemote: options?.observedRemote === true,
    });
  } else {
    standbyCaptainCache.delete(workspaceId);
  }
  notifyStandbyListeners();
}

export function markStandbyCaptainObserved(
  workspaceId: string,
  agentId: string,
): void {
  if (!workspaceId || !agentId) return;
  const existing = standbyCaptainCache.get(workspaceId);
  if (!existing || existing.captain.agentId !== agentId || existing.observedRemote) {
    return;
  }
  standbyCaptainCache.set(workspaceId, {
    ...existing,
    observedRemote: true,
  });
}

export function getStandbyCaptainCacheEntry(
  workspaceId: string,
): StandbyCaptainCacheEntry | null {
  if (!workspaceId) return null;
  return standbyCaptainCache.get(workspaceId) ?? null;
}

export function getStandbyCaptainCache(
  workspaceId: string,
): StandbyCaptainInfo | null {
  if (!workspaceId) return null;
  return standbyCaptainCache.get(workspaceId)?.captain ?? null;
}

export function findStandbyCaptainByAgentId(
  agentId: string,
): {
  readonly workspaceId: string;
  readonly captain: StandbyCaptainInfo;
  readonly cachedAt: number;
  readonly observedRemote: boolean;
} | null {
  if (!agentId) return null;
  for (const [workspaceId, entry] of standbyCaptainCache.entries()) {
    if (entry.captain.agentId === agentId) {
      return {
        workspaceId,
        captain: entry.captain,
        cachedAt: entry.cachedAt,
        observedRemote: entry.observedRemote === true,
      };
    }
  }
  return null;
}

export function clearStandbyCaptainCache(workspaceId?: string): void {
  if (workspaceId === undefined) {
    standbyCaptainCache.clear();
  } else {
    standbyCaptainCache.delete(workspaceId);
  }
  notifyStandbyListeners();
}

export function subscribeStandbyCaptainCache(listener: () => void): () => void {
  standbyListeners.add(listener);
  return () => {
    standbyListeners.delete(listener);
  };
}

interface RawAgentCandidate {
  readonly id?: unknown;
  readonly workspaceId?: unknown;
  readonly status?: unknown;
  readonly archivedAt?: unknown;
  readonly title?: unknown;
  readonly metadata?: unknown;
  readonly labels?: unknown;
  readonly updatedAt?: unknown;
  readonly lastActivityAt?: unknown;
  readonly createdAt?: unknown;
}

function unwrapAgentEntry(entry: unknown): RawAgentCandidate | null {
  if (!entry || typeof entry !== "object") return null;
  const rec = entry as { agent?: unknown };
  const candidate =
    rec.agent && typeof rec.agent === "object"
      ? (rec.agent as RawAgentCandidate)
      : (entry as RawAgentCandidate);
  return typeof candidate.id === "string" && candidate.id.length > 0
    ? candidate
    : null;
}

function parseCandidateTimestamp(agent: RawAgentCandidate): number {
  for (const raw of [agent.lastActivityAt, agent.updatedAt, agent.createdAt]) {
    if (typeof raw === "number" && Number.isFinite(raw)) return raw;
    if (typeof raw === "string") {
      const parsed = Date.parse(raw);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return 0;
}

function isSelectableMode(value: unknown): value is SelectableEscalatorMode {
  return value === "delegation" || value === "team" || value === "contract";
}

function toStandbyStatus(
  status: unknown,
): StandbyCaptainInfo["status"] {
  if (
    status === "initializing" ||
    status === "idle" ||
    status === "running" ||
    status === "error"
  ) {
    return status;
  }
  return "idle";
}

export function extractStandbyCaptainInfo(
  agentLike: unknown,
  workspaceId?: string,
): StandbyCaptainInfo | null {
  const agent = unwrapAgentEntry(agentLike);
  if (!agent) return null;
  if (
    workspaceId &&
    typeof agent.workspaceId === "string" &&
    agent.workspaceId.length > 0 &&
    agent.workspaceId !== workspaceId
  ) {
    return null;
  }
  if (agent.status === "closed" || agent.archivedAt) return null;
  const meta =
    agent.metadata && typeof agent.metadata === "object"
      ? (agent.metadata as Record<string, unknown>)
      : null;
  const labels =
    agent.labels && typeof agent.labels === "object"
      ? (agent.labels as Record<string, unknown>)
      : null;
  const rawKind =
    typeof labels?.["orchestrator"] === "string"
      ? (labels["orchestrator"] as string).trim().toLowerCase()
      : "";
  const isKindLabel =
    rawKind === "conductor" || rawKind === "captain" || rawKind === "lead";
  const isCaptainMetadata =
    meta?.["orchestrator.captain"] === true ||
    (typeof meta?.["orchestrator.team"] === "string" &&
      (meta["orchestrator.team"] as string).trim().length > 0);
  if (!isCaptainMetadata && !isKindLabel) return null;
  const rawTeam = meta?.["orchestrator.team"];
  const teamName =
    typeof rawTeam === "string" && rawTeam.trim().length > 0
      ? rawTeam.trim()
      : undefined;
  const rawMode = meta?.["orchestrator.mode"];
  const mode = isSelectableMode(rawMode) ? rawMode : undefined;
  const rawEnabledRoles = meta?.["orchestrator.enabledRoles"];
  const enabledRoles =
    Array.isArray(rawEnabledRoles) &&
    rawEnabledRoles.every(
      (item) => typeof item === "string" && item.trim().length > 0,
    )
      ? rawEnabledRoles.map((item) => (item as string).trim())
      : undefined;
  return {
    agentId: agent.id as string,
    ...(teamName ? { teamName } : {}),
    ...(mode ? { mode } : {}),
    ...(enabledRoles !== undefined ? { enabledRoles } : {}),
    ...(typeof agent.title === "string" ? { title: agent.title } : {}),
    status: toStandbyStatus(agent.status),
  };
}

export interface StandbyCaptainEntriesResult {
  readonly standby: StandbyCaptainInfo | null;
  readonly activeCaptains?: ReadonlyArray<StandbyCaptainInfo>;
  readonly activeIds?: ReadonlySet<string>;
  readonly closedIds: ReadonlySet<string>;
  readonly fetchedAt?: number;
}

/**
 * Pick the most relevant active/idle Captain session in `workspaceId` from a
 * Paseo `agents.list()` entries array. Returns `null` when none are open.
 * Also returns every active standby Captain and active/closed id sets so
 * callers can accurately match per-tab Captain sessions and evict stale cache.
 */
export function extractStandbyCaptainFromEntries(
  entries: ReadonlyArray<unknown> | undefined,
  workspaceId: string,
  fetchedAt?: number,
): StandbyCaptainEntriesResult & {
  readonly activeCaptains: ReadonlyArray<StandbyCaptainInfo>;
  readonly activeIds: ReadonlySet<string>;
} {
  const closedIds = new Set<string>();
  const activeIds = new Set<string>();
  const candidates: Array<{ info: StandbyCaptainInfo; score: number }> = [];
  for (const entry of entries ?? []) {
    const raw = unwrapAgentEntry(entry);
    if (!raw) continue;
    if (
      typeof raw.workspaceId === "string" &&
      raw.workspaceId.length > 0 &&
      raw.workspaceId !== workspaceId
    ) {
      continue;
    }
    if (raw.status === "closed" || raw.archivedAt) {
      closedIds.add(raw.id as string);
      continue;
    }
    activeIds.add(raw.id as string);
    const info = extractStandbyCaptainInfo(raw, workspaceId);
    if (!info) continue;
    const statusBoost =
      info.status === "running" ? 2 : info.status === "idle" ? 1 : 0;
    candidates.push({
      info,
      score: statusBoost * 1e15 + parseCandidateTimestamp(raw),
    });
  }
  candidates.sort((a, b) => b.score - a.score);
  const activeCaptains = candidates.map((c) => c.info);
  return {
    standby: activeCaptains[0] ?? null,
    activeCaptains,
    activeIds,
    closedIds,
    ...(typeof fetchedAt === "number" ? { fetchedAt } : {}),
  };
}

/**
 * Pure helper reconciling a locally cached standby Captain with the latest
 * `agents.list` result. Handles:
 * - Archived/deleted agents omitted by `includeArchived: false` (cleared when
 *   an authoritative post-cache fetch omits the agentId after it was observed
 *   or once the short replication grace window expires)
 * - Newly launched Captains (`cachedAt > remoteFetchedAt`) preferred over
 *   stale pre-launch `remote.standby` until post-launch refetch completes
 * - Per-agent matching via `preferredAgentId` (for composer standby pills)
 */
export function resolveStandbyCaptain(input: {
  readonly entry: StandbyCaptainCacheEntry | null;
  readonly remote: StandbyCaptainEntriesResult | undefined;
  readonly dataUpdatedAt?: number;
  readonly preferredAgentId?: string;
  readonly graceMs?: number;
}): {
  readonly captain: StandbyCaptainInfo | null;
  readonly shouldClearCache: boolean;
  readonly observedRemoteMatch: boolean;
} {
  const {
    entry,
    remote,
    dataUpdatedAt = 0,
    preferredAgentId,
    graceMs = STANDBY_CACHE_REPLICATION_GRACE_MS,
  } = input;

  const remoteFetchedAt =
    typeof remote?.fetchedAt === "number" && Number.isFinite(remote.fetchedAt)
      ? remote.fetchedAt
      : dataUpdatedAt;
  const hasRemote = remote !== undefined;
  const activeCaptains: ReadonlyArray<StandbyCaptainInfo> =
    remote?.activeCaptains ?? (remote?.standby ? [remote.standby] : []);
  const activeIds: ReadonlySet<string> =
    remote?.activeIds ??
    new Set(activeCaptains.map((c) => c.agentId));

  const cachedId = entry?.captain.agentId ?? null;
  const observedRemoteMatch =
    hasRemote && cachedId !== null && activeIds.has(cachedId);
  const inClosedIds =
    hasRemote && cachedId !== null && remote.closedIds.has(cachedId);
  const isPostCacheFetch =
    hasRemote &&
    entry !== null &&
    remoteFetchedAt > 0 &&
    remoteFetchedAt >= entry.cachedAt;
  const isPreCacheFetch =
    hasRemote &&
    entry !== null &&
    remoteFetchedAt < entry.cachedAt;

  const missingAfterAuthoritativeFetch =
    isPostCacheFetch &&
    !observedRemoteMatch &&
    (entry.observedRemote === true || remoteFetchedAt >= entry.cachedAt + graceMs);

  const shouldClearCache =
    entry !== null && (inClosedIds || missingAfterAuthoritativeFetch);

  if (preferredAgentId !== undefined) {
    if (!preferredAgentId) {
      return { captain: null, shouldClearCache, observedRemoteMatch };
    }
    const remoteMatch = activeCaptains.find(
      (c) => c.agentId === preferredAgentId && !remote?.closedIds.has(c.agentId),
    );
    if (remoteMatch) {
      return { captain: remoteMatch, shouldClearCache, observedRemoteMatch };
    }
    if (
      entry &&
      entry.captain.agentId === preferredAgentId &&
      !shouldClearCache
    ) {
      return { captain: entry.captain, shouldClearCache, observedRemoteMatch };
    }
    return { captain: null, shouldClearCache, observedRemoteMatch };
  }

  if (entry && isPreCacheFetch && !shouldClearCache) {
    return { captain: entry.captain, shouldClearCache, observedRemoteMatch };
  }
  if (remote?.standby) {
    return { captain: remote.standby, shouldClearCache, observedRemoteMatch };
  }
  if (entry && !shouldClearCache) {
    return { captain: entry.captain, shouldClearCache, observedRemoteMatch };
  }
  return { captain: null, shouldClearCache, observedRemoteMatch };
}

const DEFAULT_ACTIVITY_LIMIT = 100;

function extractErrorInfo(error: unknown): { code: string; message: string; hint?: string } {
  if (error && typeof error === "object") {
    const rec = error as { code?: unknown; message?: unknown; hint?: unknown };
    return {
      code: typeof rec.code === "string" && rec.code.length > 0 ? rec.code : "ERR_UNKNOWN",
      message: typeof rec.message === "string" && rec.message.length > 0 ? rec.message : String(error),
      hint: typeof rec.hint === "string" && rec.hint.length > 0 ? rec.hint : undefined,
    };
  }
  return { code: "ERR_UNKNOWN", message: String(error) };
}

function classifyTaskGroup(
  task: TaskContract,
  stalled: boolean,
  waitingDependency = false,
): TaskCardGroup {
  if (task.status === "done" || task.status === "cancelled") return "completed";
  if (
    stalled ||
    task.status === "failed" ||
    task.status === "escalated" ||
    task.plan?.status === "pending" ||
    task.evidence?.allPassed === false ||
    task.verdict?.verdict === "needs_revision"
  ) {
    return "attention";
  }
  if (waitingDependency || task.status === "waiting_dependency") {
    return "waiting";
  }
  if (task.status === "doing") return "active";
  return "queued";
}

function toTaskCardItem(task: TaskContract, run: RunState): TaskCardItem {
  const lease = task.activeAttemptId ? run.leases[task.activeAttemptId] : undefined;
  const member = run.members[task.role];
  const waitingDependency =
    task.status === "waiting_dependency" ||
    lease?.status === "waiting_dependency";
  const stalled =
    !waitingDependency &&
    (lease?.status === "stalled" ||
      lease?.status === "host_offline" ||
      (task.status === "doing" && member?.state === "stalled"));
  const verificationPassed =
    task.evidence === null ? null : task.evidence.allPassed;
  const roleModel = resolveRoleModelFromRun(run, task.role);
  return {
    id: task.id,
    title: task.title,
    objective: task.objective,
    role: task.role,
    kind: task.kind,
    isolation: task.isolation,
    reviewScope: task.reviewScope ?? "task",
    riskGate: task.riskGate ?? false,
    model: roleModel.model,
    thinking: roleModel.thinking,
    status: waitingDependency ? "waiting_dependency" : task.status,
    group: classifyTaskGroup(task, stalled, waitingDependency),
    summary: task.summary,
    after: task.after,
    verifyCommands: task.verifyCommands,
    verificationPassed,
    verificationEvidence: task.evidence ?? null,
    reviewVerdict: task.verdict ?? null,
    stalled,
    verdict: task.verdict ? task.verdict.verdict : null,
    planStatus: task.plan ? task.plan.status : "none",
    planText: task.plan?.text,
    failureStreak: task.failureStreak,
    repairRound: task.repairRound,
    maxRepairRounds: task.maxRepairRounds,
    updatedAt: task.updatedAt,
  };
}

function toMergeQueueCardItem(entry: MergeQueueEntry, run: RunState): MergeQueueCardItem {
  const task = run.tasks[entry.taskId];
  return {
    id: entry.id,
    taskId: entry.taskId,
    taskTitle: task?.title ?? entry.taskId,
    attemptId: entry.attemptId,
    branchName: entry.branchName,
    status: entry.status,
    conflictFiles: entry.conflictFiles,
    error: entry.error,
    updatedAt: entry.updatedAt,
  };
}

function buildTeamSummary(topology: TeamTopology): LogicalTeamSummary {
  const roleIds = topology.roles.map((role) => role.id);
  return {
    id: teamKey(topology),
    name: teamDisplayName(topology),
    description: topology.description,
    defaultMode: toSelectableEscalatorMode(topology.defaultMode),
    defaultGate: topology.defaultGate,
    ...(topology.reviewPolicy ? { reviewPolicy: topology.reviewPolicy } : {}),
    ...(typeof topology.stallAlertsEnabled === "boolean"
      ? { stallAlertsEnabled: topology.stallAlertsEnabled }
      : {}),
    ...(typeof topology.skillMaskEnabled === "boolean"
      ? { skillMaskEnabled: topology.skillMaskEnabled }
      : {}),
    ...(topology.captainSkills ? { captainSkills: topology.captainSkills } : {}),
    roleIds,
    // Pass through flat TeamRole values untouched (no legacy tier/profile reshaping).
    roles: topology.roles,
  };
}

function findTopologyByName(
  topologies: ReadonlyArray<TeamTopology>,
  name: string | undefined,
): TeamTopology | undefined {
  if (!name) return undefined;
  return topologies.find((team) => teamKey(team) === name || team.name === name);
}

function buildProfileSummary(profile: CatalogProfile): HostAgentProfileSummary {
  return {
    id: profile.id,
    name: profile.name,
    provider: profile.provider,
    model: profile.model,
    thinkingOptionId: profile.thinkingOptionId,
    notes: profile.notes,
  };
}

function buildRunSnapshot(run: RunState): RunSnapshotSummary {
  const tasks = Object.values(run.tasks);
  const members = Object.values(run.members);
  const completedTaskCount = tasks.filter(
    (t) => t.status === "done" || t.status === "cancelled",
  ).length;
  const waitingTaskCount = tasks.filter((t) => {
    const lease = t.activeAttemptId ? run.leases[t.activeAttemptId] : undefined;
    return (
      t.status === "waiting_dependency" ||
      lease?.status === "waiting_dependency"
    );
  }).length;
  const stalledTaskCount = tasks.filter((t) => {
    const lease = t.activeAttemptId ? run.leases[t.activeAttemptId] : undefined;
    if (
      t.status === "waiting_dependency" ||
      lease?.status === "waiting_dependency"
    ) {
      return false;
    }
    return (
      t.status === "escalated" ||
      t.status === "failed" ||
      lease?.status === "stalled"
    );
  }).length;
  const pendingApprovals: PendingApprovalSummary[] = Object.values(run.approvals)
    .filter((a) => a.status === "pending")
    .sort((a, b) => a.createdAt - b.createdAt)
    .map((a) => ({
      id: a.id,
      kind: a.kind,
      taskId: a.taskId,
      role: a.role,
      summary: a.summary,
      createdAt: a.createdAt,
    }));

  return {
    runId: run.runId,
    teamName: run.teamName,
    displayName: run.displayName ?? run.teamName,
    customDisplayName: run.customDisplayName ?? false,
    mode: run.mode,
    modeLocked: run.modeLocked,
    gate: run.gate,
    status: run.status,
    repoRoot: run.repoRoot,
    baseBranch: run.baseBranch,
    integrationBranch: run.integrationBranch,
    memberCount: members.length,
    activeMemberCount: members.filter((m) => m.state !== "retired").length,
    taskCount: tasks.length,
    completedTaskCount,
    stalledTaskCount,
    waitingTaskCount,
    pendingApprovals,
    briefTitle: run.brief?.title ?? null,
    briefGoal: run.brief?.goal ?? null,
    brief: run.brief
      ? {
          title: run.brief.title,
          goal: run.brief.goal,
          acceptance: run.brief.acceptance,
          risks: run.brief.risks ?? [],
          estimatedRoles: run.brief.estimatedRoles ?? [],
        }
      : null,
    briefConfirmed: Boolean(run.brief?.confirmedAt),
    captainAgentId: run.captainRef.agentId,
    captainWakePaused: run.captainWakePaused,
    finalReviewStatus: deriveStaticFinalReviewStatus(run),
    ...(run.enabledRoles ? { enabledRoles: run.enabledRoles } : {}),
    ...(typeof run.enabledRolesBounded === "boolean"
      ? { enabledRolesBounded: run.enabledRolesBounded }
      : {}),
    ...(run.reviewPolicy ? { reviewPolicy: run.reviewPolicy } : {}),
    ...(run.closeReason ? { closeReason: run.closeReason } : {}),
    ...(run.closeWarnings && run.closeWarnings.length > 0
      ? { closeWarnings: run.closeWarnings }
      : {}),
    updatedAt: run.updatedAt,
    teamTopology: run.teamTopology,
  };
}

const NO_WORKSPACE_REF = "__orchestrator_no_workspace__";

function selectWorkspaceDirty(workspace: PluginWorkspaceSnapshot): boolean {
  return (
    workspace.diffStat !== null &&
    (workspace.diffStat.additions > 0 || workspace.diffStat.deletions > 0)
  );
}

function buildWorkspaceBindingDraft(
  config: WorkspaceTeamConfig | null,
  revision: string | null,
): WorkspaceBindingDraft | null {
  if (!config) return null;
  // The workspace keeps only its immutable team topology; no per-role/profile OCC binding.
  return {
    logicalTeamId: config.baseTemplate || teamKey(config.topology),
    defaultMode: toSelectableEscalatorMode(config.topology.defaultMode),
    revision,
  };
}

function toSeverity(level: string): ActivitySeverity {
  if (level === "error") return "error";
  if (level === "warn") return "warn";
  if (level === "debug") return "debug";
  return "info";
}

function safeTimestamp(ts: string): number {
  const parsed = Date.parse(ts);
  return Number.isFinite(parsed) ? parsed : 0;
}

interface FormattedOrchEvent {
  readonly severity: ActivitySeverity;
  readonly body: string;
  readonly taskId?: string;
  readonly role?: string;
  readonly details: Readonly<Record<string, unknown>>;
}

export function computeDeliverReadyCount(
  deliverState: Pick<
    OrchestratorPanelViewModel["deliverState"],
    "hiddenInL1" | "queueItems" | "aheadCommits"
  >,
): number {
  if (deliverState.hiddenInL1) return 0;
  const unresolvedCount = deliverState.queueItems.filter(
    (i) =>
      i.status === "conflict" ||
      i.status === "failed" ||
      i.status === "smoke_failed" ||
      i.status === "queued" ||
      i.status === "merging",
  ).length;
  return unresolvedCount + Math.max(0, deliverState.aheadCommits);
}

/**
 * Dynamically decide whether the Deliver tab should be shown.
 *
 * `engine.ts` stores a placeholder `orch/<runId>/main` string on L1/L2 runs
 * because `RunStateSchema.integrationBranch` requires a non-empty string, and
 * legacy/in-place runs may set `integrationBranch === baseBranch`. So we only
 * treat `integrationBranch` as enabling Deliver on non-contract runs when it
 * differs from both the placeholder and `baseBranch`, when
 * `allowMergeQueue === true`, or when merge queue items already exist.
 */
export function computeShowDeliverTab(
  activeRun: (Pick<RunSnapshotSummary, "runId" | "mode" | "integrationBranch"> & {
    readonly baseBranch?: string;
  }) | null,
  mergeItemsCount: number,
  allowMergeQueue?: boolean,
): boolean {
  if (!activeRun) return false;
  if (activeRun.mode === "contract" || allowMergeQueue === true) return true;
  if (mergeItemsCount > 0) return true;
  const branch = activeRun.integrationBranch?.trim();
  const baseBranch = activeRun.baseBranch?.trim();
  if (
    branch &&
    branch !== `orch/${activeRun.runId}/main` &&
    (!baseBranch || branch !== baseBranch)
  ) {
    return true;
  }
  return false;
}

interface MemberHostInfo {
  readonly id?: string;
  readonly hostId?: string;
  readonly label?: string;
  readonly online?: boolean;
}

function matchTopologyInstructions(
  role: string,
  topology: TeamTopology | undefined,
): string {
  if (!topology) return "";
  const raw = findFlatRoleEntry(topology, role)?.whenToUse ?? "";
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return "";
  return firstLine.length > 140 ? `${firstLine.slice(0, 139)}…` : firstLine;
}

/**
 * Kernel `parkLease` marks waiting_dependency members with `state = "attention"`.
 * Distinguish expected parked waiting from genuine anomalies so they sort behind
 * `working` and never trigger red/yellow alert badges.
 */
export function isParkedWaitingMember(member: MemberCardItem): boolean {
  return (
    member.state === "attention" &&
    member.activeTasks.length > 0 &&
    member.activeTasks.every((t) => t.status === "waiting_dependency")
  );
}

function activeMemberSortRank(member: MemberCardItem): number {
  if (isParkedWaitingMember(member)) return 2;
  if (
    member.state === "stalled" ||
    member.state === "offline" ||
    member.state === "attention"
  ) {
    return 0;
  }
  if (member.isRetired && member.hasOpenTasks) return 4;
  if (member.state === "working") return 1;
  if (
    member.activeTasks.length > 0 &&
    member.activeTasks.every((t) => t.status === "waiting_dependency")
  ) {
    return 2;
  }
  return 3;
}

function canUpgradeMemberTier(
  _role: string,
  _currentTier: string,
  _topology: TeamTopology | undefined,
): boolean {
  // Flat-role teams have no tier upgrade chain.
  return false;
}

/**
 * Project `RunState.members` into sorted `active` and `retired` groups using
 * `run.teamTopology ?? rawTopologies.find(t => t.name === run.teamName)` as
 * the fallback topology, enriched with `catalog.hosts` and `route.fallback`
 * events (zero additional RPCs).
 */
export function buildMemberGroups(
  run: RunState | null,
  rawTopologies: ReadonlyArray<TeamTopology>,
  catalogHosts: ReadonlyArray<MemberHostInfo>,
  events: ReadonlyArray<OrchEvent>,
): MemberGroups {
  if (!run) return { active: [], retired: [] };
  const resolvedTopology =
    run.teamTopology ?? findTopologyByName(rawTopologies, run.teamName);
  void events;

  const allTasks = Object.values(run.tasks);
  const active: MemberCardItem[] = [];
  const retired: MemberCardItem[] = [];

  for (const member of Object.values(run.members)) {
    const activeTasks: MemberTaskBrief[] = [];
    const pendingTasks: MemberTaskBrief[] = [];
    let completedTaskCount = 0;

    for (const task of allTasks) {
      if (task.role !== member.role) continue;
      if (task.status === "done" || task.status === "cancelled") {
        completedTaskCount += 1;
        continue;
      }
      const lease = task.activeAttemptId
        ? run.leases[task.activeAttemptId]
        : undefined;
      const waitingDependency =
        task.status === "waiting_dependency" ||
        lease?.status === "waiting_dependency";
      const stalled =
        !waitingDependency &&
        (lease?.status === "stalled" ||
          lease?.status === "host_offline" ||
          (task.status === "doing" && member.state === "stalled"));
      const brief: MemberTaskBrief = {
        id: task.id,
        title: task.title,
        status: waitingDependency ? "waiting_dependency" : task.status,
        kind: task.kind,
        stalled,
      };
      if (brief.status === "doing" || brief.status === "waiting_dependency") {
        activeTasks.push(brief);
      } else {
        pendingTasks.push(brief);
      }
    }

    const hostId = member.agentRef.hostId;
    const hostEntry = catalogHosts.find(
      (entry) => entry.hostId === hostId || entry.id === hostId,
    );
    const hasOpenTasks = activeTasks.length > 0 || pendingTasks.length > 0;
    const isRetired = member.state === "retired";
    const roleEntry = findFlatRoleEntry(resolvedTopology, member.role);
    const item: MemberCardItem = {
      role: member.role,
      roleInstructionsHeadline: matchTopologyInstructions(
        member.role,
        resolvedTopology,
      ),
      state: member.state,
      ...(roleEntry?.provider ?? member.provider
        ? { provider: roleEntry?.provider ?? member.provider }
        : {}),
      ...(roleEntry?.model ?? member.model
        ? { model: roleEntry?.model ?? member.model }
        : {}),
      ...(roleEntry?.thinking ?? member.reasoningEffort
        ? { reasoningEffort: roleEntry?.thinking ?? member.reasoningEffort }
        : {}),
      hostId,
      hostLabel: hostEntry?.label || hostId,
      ...(typeof hostEntry?.online === "boolean"
        ? { hostOnline: hostEntry.online }
        : {}),
      transportMode: member.transportMode,
      agentId: member.agentRef.agentId,
      degradedCapabilities: member.degradedCapabilities,
      activeTasks,
      pendingTasks,
      completedTaskCount,
      lastSeenAt: member.lastSeenAt,
      hasOpenTasks,
      isRetired,
    };

    if (!isRetired || hasOpenTasks) {
      active.push(item);
    } else {
      retired.push(item);
    }
  }

  active.sort((a, b) => {
    const rankDiff = activeMemberSortRank(a) - activeMemberSortRank(b);
    if (rankDiff !== 0) return rankDiff;
    if (b.lastSeenAt !== a.lastSeenAt) return b.lastSeenAt - a.lastSeenAt;
    return a.role.localeCompare(b.role);
  });
  retired.sort((a, b) => {
    if (b.lastSeenAt !== a.lastSeenAt) return b.lastSeenAt - a.lastSeenAt;
    return a.role.localeCompare(b.role);
  });

  return { active, retired };
}

export function formatOrchEvent(evt: OrchEvent): FormattedOrchEvent {
  const raw = evt as unknown as Record<string, unknown>;
  const { seq: _seq, runId: _runId, at: _at, type: _type, ...details } = raw;
  const taskId =
    typeof raw.taskId === "string"
      ? raw.taskId
      : typeof raw.reviewedTaskId === "string"
        ? raw.reviewedTaskId
        : typeof raw.repairTaskId === "string"
          ? raw.repairTaskId
          : undefined;
  const role =
    typeof raw.role === "string"
      ? raw.role
      : typeof raw.fromRole === "string"
        ? raw.fromRole
        : typeof raw.authorRole === "string"
          ? raw.authorRole
          : undefined;

  let severity: ActivitySeverity = "info";
  if (
    evt.type === "task.verification_failed" ||
    evt.type === "task.escalated" ||
    evt.type === "merge.conflict" ||
    evt.type === "lease.host_offline" ||
    evt.type === "lease.revoked" ||
    (evt.type === "review.verdict" && evt.verdict === "reject") ||
    (evt.type === "approval.resolved" && evt.status === "rejected")
  ) {
    severity = "error";
  } else if (
    evt.type === "lease.stalled" ||
    evt.type === "member.attention" ||
    evt.type === "captain.wake_paused" ||
    evt.type === "approval.requested" ||
    (evt.type === "review.verdict" && evt.verdict === "needs_revision")
  ) {
    severity = "warn";
  }

  let body: string = evt.type;
  switch (evt.type) {
    case "run.created":
      body = `${evt.teamName} (${evt.mode}, ${evt.gate})`;
      break;
    case "run.mode_changed":
    case "run.merge_strategy_changed":
      body = `${evt.from} -> ${evt.to}`;
      break;
    case "run.state_changed":
      body = `${evt.from} -> ${evt.to}${evt.reason ? `: ${evt.reason}` : ""}`;
      break;
    case "run.review_policy_changed":
      body = `review policy updated${evt.reason ? `: ${evt.reason}` : ""}`;
      break;
    case "brief.submitted":
      body = evt.title;
      break;
    case "brief.confirmed":
      body = evt.userConfirmation;
      break;
    case "task.added":
      body = evt.taskIds.join(", ");
      break;
    case "task.amended":
      body = `${evt.taskId} (rev ${evt.contractRevision})`;
      break;
    case "task.claimed":
      body = `${evt.taskId} claimed by ${evt.role} (epoch ${evt.leaseEpoch})`;
      break;
    case "task.completed":
      body = `${evt.taskId}${evt.evidenceKind ? ` (${evt.evidenceKind})` : ""}`;
      break;
    case "task.verification_failed":
      body = `${evt.taskId}: ${evt.reason} (streak ${evt.failureStreak})`;
      break;
    case "task.escalated":
      body = `${evt.taskId}: ${evt.reason}`;
      break;
    case "lease.revoked":
      body = `${evt.taskId}: ${evt.reason} (epoch ${evt.leaseEpoch})`;
      break;
    case "lease.stalled":
      body = `${evt.role} stalled on ${evt.taskId} (${evt.dirtyBytes}B)`;
      break;
    case "lease.host_offline":
      body = `${evt.taskId}: host ${evt.hostId} offline`;
      break;
    case "lease.parked": {
      const waiting =
        evt.waitingForTaskIds.length > 0
          ? ` [waiting for ${evt.waitingForTaskIds.join(", ")}]`
          : "";
      body = `${evt.role} parked on ${evt.taskId}: ${evt.reason}${waiting}`;
      break;
    }
    case "lease.resumed":
      body = `${evt.role} resumed on ${evt.taskId}${evt.reason ? `: ${evt.reason}` : ""}`;
      break;
    case "review.verdict":
      body = `${evt.reviewedTaskId}: ${evt.verdict}`;
      break;
    case "repair.spawned":
      body = `${evt.reviewedTaskId} -> ${evt.repairTaskId} (round ${evt.round})`;
      break;
    case "merge.enqueued":
      body = `${evt.taskId} (${evt.branchName})`;
      break;
    case "merge.succeeded":
      body = `${evt.taskId} (${evt.integrationCommit})`;
      break;
    case "merge.conflict":
      body = `${evt.taskId}: ${evt.conflictFiles.join(", ")}`;
      break;
    case "merge.delivered":
      body = `${evt.targetBranch} (${evt.commit})`;
      break;
    case "comm.logged":
      body = `${evt.fromRole} -> ${evt.toRole} [${evt.kind}]`;
      break;
    case "captain.wake_paused":
    case "captain.wake_resumed":
      body = evt.reason ?? evt.type;
      break;
    case "captain.batch_delivered":
      body = `${evt.count} delivered, ${evt.droppedCount} dropped`;
      break;
    case "note.updated":
      body = `${evt.key}: ${evt.title} (rev ${evt.revision})`;
      break;
    case "role.spawned":
      body = evt.role;
      break;
    case "role.retired":
      body = `${evt.role}${evt.reason ? `: ${evt.reason}` : ""}`;
      break;
    case "approval.requested":
      body = `[${evt.kind}] ${evt.summary}`;
      break;
    case "approval.resolved":
      body = `${evt.approvalId}: ${evt.status}`;
      break;
    case "member.attention":
      body = `${evt.role}: ${evt.reason}`;
      break;
  }

  return { severity, body, taskId, role, details };
}

export interface UseOrchestratorStateOptions {
  readonly workspaceId: string;
  readonly compact: boolean;
  readonly params?: OrchestratorPanelParams;
  readonly revision?: number;
  readonly onOpenCaptain?: () => void;
}

export interface UseOrchestratorStateResult {
  readonly vm: OrchestratorPanelViewModel;
  readonly liveStatus: RunEventsLiveStatus;
  readonly liveSubscriber: ReactElement;
  readonly focusedTaskId: string | null;
  readonly pendingTaskId: string | null;
  readonly pendingMergeItemId: string | null;
  readonly launching: boolean;
  readonly savingBinding: boolean;
  readonly delivering: boolean;
  readonly controlBusy: boolean;
  readonly actionError: OrchestratorActionError | null;
  readonly setActiveTab: (tab: OrchestratorTabId) => void;
  readonly setActivityFilter: (filter: "all" | "notes" | "errors") => void;
  readonly inspectActivityForTask: (taskId: string) => void;
  readonly clearTaskFocus: () => void;
  readonly clearActionError: () => void;
  readonly refreshAll: () => Promise<void>;
  readonly reloadWorkspaceTeam: () => Promise<void>;
  readonly readNote: (key: string) => Promise<string | null>;
  readonly startCaptain: (input: {
    teamId: string;
    mode: SelectableEscalatorMode;
    gate?: HumanGate;
    enabledRoles?: ReadonlyArray<string>;
    captainProfileId?: string;
    reviewPolicy?: ReviewPolicy;
    workspaceRoleSkills?: WorkspaceRoleSkills;
  }) => Promise<string | null>;
  readonly workspaceReviewPolicyOverrides: Readonly<Record<string, ReviewPolicy>>;
  readonly saveWorkspaceReviewPolicyOverride: (
    teamId: string,
    policy: ReviewPolicy | null,
  ) => Promise<void>;
  readonly workspaceRepoSkills: ReadonlyArray<DiscoveredSkillSummary>;
  readonly workspaceRoleSkillOverrides: Readonly<WorkspaceRoleSkillOverrides>;
  readonly saveWorkspaceRoleSkillOverride: (
    teamId: string,
    roleSkills: WorkspaceRoleSkills | null,
  ) => Promise<void>;
  readonly setReviewPolicy: (
    reviewPolicy: ReviewPolicy,
    reason?: string,
  ) => Promise<UpdateReviewPolicyOutcome>;
  readonly executeNextAction: (command: NextActionCommand) => Promise<void>;
  readonly pauseRun: (reason?: string) => Promise<void>;
  readonly resumeRun: (reason?: string) => Promise<void>;
  readonly closeRun: (
    options?: string | CloseRunOptions,
  ) => Promise<CloseRunOutcome>;
  readonly resumeCaptainWake: (reason?: string) => Promise<void>;
  readonly confirmRunBrief: (
    runIdOverride?: string,
    userConfirmation?: string,
  ) => Promise<void>;
  readonly setRunGate: (
    gate: HumanGate,
    reason?: string,
    runIdOverride?: string,
  ) => Promise<void>;
  readonly approveTaskPlan: (
    taskId: string,
    approved: boolean,
    feedback?: string,
  ) => Promise<void>;
  readonly resolvePendingApproval: (
    approvalId: string,
    approved: boolean,
    feedback?: string,
  ) => Promise<void>;
  readonly retryTask: (
    taskId: string,
    errorScope?: "tasks" | "members",
  ) => Promise<void>;
  readonly reassignTask: (taskId: string, targetRole: string) => Promise<void>;
  readonly roleOptions: ReadonlyArray<FlatRoleOption>;
  readonly cancelTask: (taskId: string) => Promise<void>;
  readonly retryMergeItem: (itemId: string) => Promise<void>;
  readonly resolveConflictWithIntegrator: (itemId: string) => Promise<void>;
  readonly deliverToTargetBranch: (targetBranch: string) => Promise<void>;
}

/**
 * Unified state & RPC orchestration hook for `OrchestratorPanel`.
 *
 * Connects:
 * - `orch.runs.list`
 * - `orch.run.detail`
 * - `orch.note.read`
 * - `orch.workspace-team.read` / `orch.workspace-team.save` (with string|null OCC revision)
 * - `orch.catalog`
 * - `orch.logs.list`
 * - `orch.run.events` live subscription (via `liveSubscriber`)
 */
export function useOrchestratorState({
  workspaceId,
  compact,
  params,
  revision,
  onOpenCaptain,
}: UseOrchestratorStateOptions): UseOrchestratorStateResult {
  const queryClient = useQueryClient();
  const { locale: rawLocale } = useTranslation(messages);
  const locale = resolveUiLocale(rawLocale);
  const workspaceRoots = useWorkspaceRoots(workspaceId);
  const hasWorkspaceId = typeof workspaceId === "string" && workspaceId.trim().length > 0;
  const selectedDirty = useWorkspace(
    hasWorkspaceId ? workspaceId : NO_WORKSPACE_REF,
    selectWorkspaceDirty,
  );
  const workspaceDirty = hasWorkspaceId && selectedDirty === true;

  const readRuns = useRpc(orchRunsListRpc);
  const readDetail = useRpc(orchRunDetailRpc);
  const readNoteRpc = useRpc(orchNoteReadRpc);
  const readWorkspaceTeam = useRpc(orchWorkspaceTeamReadRpc);
  const saveWorkspaceTeam = useRpc(orchWorkspaceTeamSaveRpc);
  const readTeams = useRpc(orchTeamsReadRpc);
  const readCatalog = useRpc(orchCatalogRpc);
  const readLogs = useRpc(orchLogsListRpc);
  const readSkills = useRpc(orchSkillsListRpc);
  const createCaptain = useRpc(orchCaptainCreateRpc);
  const controlRun = useRpc(orchRunControlRpc);
  const taskAction = useRpc(orchTaskActionRpc);
  const mergeAction = useRpc(orchMergeActionRpc);
  const resolveApproval = useRpc(orchApprovalResolveRpc);

  const [activeTab, setActiveTab] = useState<OrchestratorTabId>(params?.tab ?? "tasks");
  const [activityFilter, setActivityFilter] = useState<"all" | "notes" | "errors">("all");
  const [focusedTaskId, setFocusedTaskId] = useState<string | null>(params?.taskId ?? null);
  const [pendingTaskId, setPendingTaskId] = useState<string | null>(null);
  const [pendingMergeItemId, setPendingMergeItemId] = useState<string | null>(null);
  const [controlBusy, setControlBusy] = useState(false);
  const [occConflictDetected, setOccConflictDetected] = useState(false);
  const [lastDeliverError, setLastDeliverError] = useState<DeliverErrorState | null>(null);
  const [actionError, setActionError] = useState<OrchestratorActionError | null>(null);
  const [noteBodies, setNoteBodies] = useState<Readonly<Record<string, string>>>({});
  const [localStandbyEntry, setLocalStandbyEntry] =
    useState<StandbyCaptainCacheEntry | null>(() => getStandbyCaptainCacheEntry(workspaceId));

  // Sync standby cache updates (e.g. when Captain is launched or closed outside).
  useEffect(() => {
    setLocalStandbyEntry(getStandbyCaptainCacheEntry(workspaceId));
    return subscribeStandbyCaptainCache(() => {
      setLocalStandbyEntry(getStandbyCaptainCacheEntry(workspaceId));
    });
  }, [workspaceId]);

  // Sync panel retargeting params when `workspaceLayout.open` bumps `revision`.
  useEffect(() => {
    if (params?.tab) {
      setActiveTab(params.tab);
    }
    if (params?.taskId !== undefined) {
      setFocusedTaskId(params.taskId ?? null);
    }
  }, [params?.tab, params?.taskId, params?.runId, revision]);

  const runsQuery = useQuery({
    queryKey: runsListKey(true),
    queryFn: () => readRuns({ includeClosed: true }),
    refetchInterval: 8000,
  });

  const teamsQuery = useQuery({
    queryKey: teamsKey(),
    queryFn: () => readTeams({}),
  });

  const catalogQuery = useQuery({
    queryKey: catalogKey(),
    queryFn: () => readCatalog({}),
  });

  const workspaceTeamQuery = useQuery({
    queryKey: workspaceTeamKey(workspaceId),
    queryFn: () => readWorkspaceTeam({ workspaceId }),
    enabled: workspaceId.length > 0,
  });

  const workspaceSkillsQuery = useQuery({
    queryKey: skillsKey(workspaceId),
    queryFn: () => readSkills({ workspaceId }),
    enabled: workspaceId.length > 0,
  });

  const workspaceRepoSkills = useMemo<ReadonlyArray<DiscoveredSkillSummary>>(
    () =>
      (workspaceSkillsQuery.data?.skills ?? []).filter(
        (skill) => skill.scope === "repo",
      ),
    [workspaceSkillsQuery.data?.skills],
  );

  const workspaceRuns = useMemo(() => {
    const all = runsQuery.data?.runs ?? [];
    if (!workspaceRoots.ready || workspaceRoots.roots.length === 0) return [];
    const normalized = workspaceRoots.roots.map(normalizeRoot);
    return all.filter((run) => normalized.includes(normalizeRoot(run.repoRoot)));
  }, [runsQuery.data?.runs, workspaceRoots.ready, workspaceRoots.roots]);

  const selectedRunSummary = useMemo(() => {
    if (params?.runId) {
      const explicit = (runsQuery.data?.runs ?? []).find((r) => r.runId === params.runId);
      if (explicit) return explicit;
    }
    const preferred = selectPreferredWorkspaceRun(runsQuery.data?.runs ?? [], workspaceRoots);
    if (preferred && !isTerminalRunStatus(preferred.status)) return preferred;
    return undefined;
  }, [params?.runId, runsQuery.data?.runs, workspaceRoots]);

  const activeRunId = selectedRunSummary?.runId ?? null;
  const paseoApi = getOrchestratorPaseoApi();
  const canListAgents = typeof paseoApi?.agents?.list === "function";

  const standbyCaptainQuery = useQuery({
    queryKey: standbyCaptainKey(workspaceId),
    queryFn: async () => {
      const api = getOrchestratorPaseoApi();
      const fetchStartedAt = Date.now();
      if (!api?.agents?.list) {
        return {
          standby: null as StandbyCaptainInfo | null,
          activeCaptains: [] as StandbyCaptainInfo[],
          activeIds: new Set<string>(),
          closedIds: new Set<string>(),
          fetchedAt: fetchStartedAt,
        };
      }
      const result = await api.agents.list({
        filter: { workspaceId, includeArchived: false },
      });
      const extracted = extractStandbyCaptainFromEntries(
        result?.entries,
        workspaceId,
        fetchStartedAt,
      );
      const cachedEntry = getStandbyCaptainCacheEntry(workspaceId);
      if (cachedEntry && extracted.activeIds.has(cachedEntry.captain.agentId)) {
        markStandbyCaptainObserved(workspaceId, cachedEntry.captain.agentId);
      }
      return extracted;
    },
    enabled: hasWorkspaceId && activeRunId === null && canListAgents,
    refetchInterval: activeRunId === null && canListAgents ? 5000 : false,
  });

  const latestStandbyEntry = getStandbyCaptainCacheEntry(workspaceId);
  const standbyResolution = useMemo(() => {
    if (activeRunId !== null) {
      return {
        captain: null as StandbyCaptainInfo | null,
        shouldClearCache: false,
        observedRemoteMatch: false,
      };
    }
    return resolveStandbyCaptain({
      entry: latestStandbyEntry,
      remote: standbyCaptainQuery.data,
      dataUpdatedAt: standbyCaptainQuery.dataUpdatedAt,
    });
  }, [
    activeRunId,
    standbyCaptainQuery.data,
    standbyCaptainQuery.dataUpdatedAt,
    latestStandbyEntry,
    localStandbyEntry,
  ]);
  const standbyCaptain = standbyResolution.captain;

  useEffect(() => {
    if (activeRunId !== null && getStandbyCaptainCache(workspaceId) !== null) {
      clearStandbyCaptainCache(workspaceId);
    }
  }, [activeRunId, workspaceId]);

  useEffect(() => {
    const cached = getStandbyCaptainCacheEntry(workspaceId);
    if (!cached) return;
    if (standbyResolution.observedRemoteMatch) {
      markStandbyCaptainObserved(workspaceId, cached.captain.agentId);
    }
    if (standbyResolution.shouldClearCache) {
      clearStandbyCaptainCache(workspaceId);
    }
  }, [
    standbyResolution.observedRemoteMatch,
    standbyResolution.shouldClearCache,
    workspaceId,
  ]);

  const detailQuery = useQuery({
    queryKey: runDetailKey(activeRunId ?? "__none__"),
    queryFn: () => readDetail({ runId: activeRunId! }),
    enabled: activeRunId !== null,
  });

  const logsQuery = useQuery({
    queryKey: logsKey({ runId: activeRunId ?? undefined, limit: DEFAULT_ACTIVITY_LIMIT }),
    queryFn: () =>
      readLogs({
        runId: activeRunId ?? undefined,
        limit: DEFAULT_ACTIVITY_LIMIT,
      }),
    refetchInterval: 10000,
  });

  // Subscribe to `orch.run.events` for live incremental refresh.
  const live = useRunEventsLive(activeRunId, {
    debounceMs: 300,
    maxEvents: 120,
  });

  const rawTopologies = teamsQuery.data?.teams ?? DEFAULT_LOGICAL_TEAMS;
  const availableTeams = useMemo(
    () => rawTopologies.map(buildTeamSummary),
    [rawTopologies],
  );

  const rawProfiles = catalogQuery.data?.profiles ?? [];
  const availableProfiles = useMemo(
    () => rawProfiles.map(buildProfileSummary),
    [rawProfiles],
  );

  const workspaceTeam = useMemo(
    () =>
      buildWorkspaceBindingDraft(
        workspaceTeamQuery.data?.config ?? null,
        workspaceTeamQuery.data?.revision ?? null,
      ),
    [workspaceTeamQuery.data?.config, workspaceTeamQuery.data?.revision],
  );

  const runState = detailQuery.data?.run ?? null;
  const activeRun = useMemo(
    () => (runState ? buildRunSnapshot(runState) : null),
    [runState],
  );
  const roleOptions = useMemo<ReadonlyArray<FlatRoleOption>>(
    () => (runState ? resolveFlatRoleOptions(runState) : []),
    [runState],
  );

  const recentClosedRuns: ReadonlyArray<ClosedRunDigest> = useMemo(() => {
    const resolveDisplayTeamName = (rawName: string): string => {
      const match = rawTopologies.find(
        (team) => teamKey(team) === rawName || team.name === rawName,
      );
      return match ? teamDisplayName(match) : rawName;
    };
    return workspaceRuns
      .filter((r) => isTerminalRunStatus(r.status))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 5)
      .map((r) => {
        const teamDisplay = resolveDisplayTeamName(r.teamName);
        return {
          runId: r.runId,
          teamName: teamDisplay,
          displayName:
            r.displayName && r.displayName !== r.teamName
              ? r.displayName
              : teamDisplay,
          mode: toSelectableEscalatorMode(r.mode),
          gate: r.gate,
          completedTasks: Math.max(0, r.taskCount - r.activeTaskCount),
          totalTasks: r.taskCount,
          updatedAt: r.updatedAt,
        };
      });
  }, [workspaceRuns, rawTopologies]);

  const taskGroups = useMemo<OrchestratorPanelViewModel["taskGroups"]>(() => {
    if (!runState) {
      return { attention: [], active: [], waiting: [], queued: [], completed: [] };
    }
    const attention: TaskCardItem[] = [];
    const active: TaskCardItem[] = [];
    const waiting: TaskCardItem[] = [];
    const queued: TaskCardItem[] = [];
    const completed: TaskCardItem[] = [];
    const items = Object.values(runState.tasks)
      .map((t) => toTaskCardItem(t, runState))
      .sort((a, b) => b.updatedAt - a.updatedAt);
    for (const item of items) {
      if (item.group === "attention") attention.push(item);
      else if (item.group === "active") active.push(item);
      else if (item.group === "waiting") waiting.push(item);
      else if (item.group === "completed") completed.push(item);
      else queued.push(item);
    }
    return { attention, active, waiting, queued, completed };
  }, [runState]);

  const currentGitBranch = useMemo(() => {
    if (runState?.baseBranch) return runState.baseBranch;
    const catalogWs = (catalogQuery.data?.workspaces ?? []).find(
      (ws) => ws.id === workspaceId,
    );
    return catalogWs?.branch ?? "main";
  }, [runState?.baseBranch, catalogQuery.data?.workspaces, workspaceId]);

  const deliverState = useMemo<OrchestratorPanelViewModel["deliverState"]>(() => {
    const mode = activeRun?.mode ?? workspaceTeam?.defaultMode ?? "contract";
    const hiddenInL1 = mode === "delegation";
    const queueItems = runState
      ? runState.mergeQueue.map((entry) => toMergeQueueCardItem(entry, runState))
      : [];
    const latestDeliveredAt = (detailQuery.data?.events ?? []).reduce(
      (latest, evt) =>
        evt.type === "merge.delivered" ? Math.max(latest, evt.at) : latest,
      0,
    );
    const aheadCommits = queueItems.filter(
      (item) => item.status === "merged" && item.updatedAt > latestDeliveredAt,
    ).length;
    return {
      hiddenInL1,
      integrationBranch: runState?.integrationBranch ?? null,
      targetBranch: runState?.baseBranch ?? currentGitBranch,
      aheadCommits,
      queueItems,
      lastDeliverError,
    };
  }, [
    activeRun?.mode,
    workspaceTeam?.defaultMode,
    runState,
    detailQuery.data?.events,
    currentGitBranch,
    lastDeliverError,
  ]);

  const activityItems = useMemo<ReadonlyArray<ActivityTimelineItem>>(() => {
    const items: ActivityTimelineItem[] = [];

    for (const evt of detailQuery.data?.events ?? []) {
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
        body: noteBodies[note.key] ?? note.title,
        noteKey: note.key,
        role: note.updatedByRole,
      });
    }

    for (let idx = 0; idx < (logsQuery.data?.entries ?? []).length; idx += 1) {
      const log = logsQuery.data!.entries[idx]!;
      items.push({
        id: `log-${log.ts}-${idx}`,
        category: "log",
        severity: toSeverity(log.level),
        timestamp: safeTimestamp(log.ts),
        title: `${log.scope}:${log.event}`,
        body: log.message,
        taskId: log.taskId,
        role: log.role,
        details: log.details,
      });
    }

    // Pass the full merged timeline (newest first) without pre-filtering by
    // activityFilter or focusedTaskId or truncating at DEFAULT_ACTIVITY_LIMIT:
    // ActivityView filters locally, computes accurate All/Notes/Errors pill
    // counts, and paginates by ACTIVITY_PAGE_SIZE.
    return items.sort((a, b) => b.timestamp - a.timestamp);
  }, [detailQuery.data, logsQuery.data?.entries, noteBodies]);

  const memberGroups = useMemo<MemberGroups>(
    () =>
      buildMemberGroups(
        runState,
        rawTopologies,
        catalogQuery.data?.hosts ?? [],
        detailQuery.data?.events ?? [],
      ),
    [runState, rawTopologies, catalogQuery.data?.hosts, detailQuery.data?.events],
  );

  const showDeliverTab = useMemo(
    () => computeShowDeliverTab(activeRun, deliverState.queueItems.length),
    [activeRun, deliverState.queueItems.length],
  );

  const badges = useMemo(() => {
    const tasksAttentionCount =
      taskGroups.attention.length + (activeRun?.pendingApprovals.length ?? 0);
    const membersAttentionCount = memberGroups.active.filter(
      (m) =>
        m.state === "stalled" ||
        m.state === "offline" ||
        (m.state === "attention" && !isParkedWaitingMember(m)) ||
        (m.isRetired && m.hasOpenTasks),
    ).length;
    const deliverReadyCount = computeDeliverReadyCount(deliverState);
    // Align 100% with ActivityView's Errors pill filter (severity error|warn).
    const unreadErrorCount = activityItems.filter(
      (item) => item.severity === "error" || item.severity === "warn",
    ).length;
    return {
      tasksAttentionCount,
      membersAttentionCount,
      deliverReadyCount,
      unreadErrorCount,
    };
  }, [
    taskGroups.attention.length,
    activeRun?.pendingApprovals.length,
    memberGroups.active,
    deliverState,
    activityItems,
  ]);

  const changedFileCount = useMemo(() => {
    if (!runState) return 0;
    const changed = new Set<string>();
    for (const task of Object.values(runState.tasks)) {
      const ev = task.evidence;
      if (ev && ev.kind === "git-diff") {
        for (const p of ev.actualChangedPaths) {
          if (p) changed.add(p);
        }
      }
    }
    return changed.size;
  }, [runState]);

  const captainSummary = useMemo<CaptainCardSummary | null>(() => {
    if (!activeRun) return null;
    const resolvedTopology =
      runState?.teamTopology ?? findTopologyByName(rawTopologies, runState?.teamName);
    const captainRef = runState?.captainRef;
    const hostId = captainRef?.hostId || "local";
    const hostEntry = (catalogQuery.data?.hosts ?? []).find(
      (entry) => entry.hostId === hostId,
    );
    const captainBindingId = resolvedTopology?.defaultCaptainProfileId;
    const captainProfile = availableProfiles.find((p) => p.id === captainBindingId);
    const captainRole = findFlatRoleEntry(resolvedTopology, "captain");
    return {
      agentId: activeRun.captainAgentId,
      hostId,
      hostLabel: hostEntry?.label || hostId,
      ...(captainRole?.provider ?? captainProfile?.provider
        ? { provider: captainRole?.provider ?? captainProfile?.provider }
        : {}),
      ...(captainRole?.model ?? captainProfile?.model
        ? { model: captainRole?.model ?? captainProfile?.model }
        : {}),
      wakePaused: activeRun.captainWakePaused,
    };
  }, [
    activeRun,
    runState,
    rawTopologies,
    catalogQuery.data?.hosts,
    runState?.teamTopology?.defaultCaptainProfileId,
    availableProfiles,
  ]);

  const nextAction = useMemo(
    () =>
      deriveNextAction({
        activeRun,
        availableTeams,
        workspaceTeam,
        taskGroups,
        deliverState,
        showDeliverTab,
        changedFileCount,
        currentGitBranch,
      }),
    [
      activeRun,
      availableTeams,
      workspaceTeam,
      taskGroups,
      deliverState,
      showDeliverTab,
      changedFileCount,
      currentGitBranch,
    ],
  );

  const invalidateRunQueries = useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey: [QUERY_SCOPE, "runs"] });
    if (activeRunId) {
      await queryClient.invalidateQueries({ queryKey: runDetailKey(activeRunId) });
    }
    await queryClient.invalidateQueries({ queryKey: [QUERY_SCOPE, "logs"] });
  }, [queryClient, activeRunId]);

  const prevLiveStatusRef = useRef<RunEventsLiveStatus>(live.status);
  const hadLiveDisruptionRef = useRef(false);
  useEffect(() => {
    const prev = prevLiveStatusRef.current;
    prevLiveStatusRef.current = live.status;
    if (live.status === "error" || live.status === "closed") {
      hadLiveDisruptionRef.current = true;
      return;
    }
    if (
      live.status === "live" &&
      (hadLiveDisruptionRef.current || prev === "error" || prev === "closed")
    ) {
      hadLiveDisruptionRef.current = false;
      void invalidateRunQueries();
    }
  }, [live.status, invalidateRunQueries]);

  const reloadWorkspaceTeam = useCallback(async () => {
    setOccConflictDetected(false);
    setActionError(null);
    await workspaceTeamQuery.refetch();
  }, [workspaceTeamQuery]);

  const refreshAll = useCallback(async () => {
    await Promise.all([
      runsQuery.refetch(),
      teamsQuery.refetch(),
      catalogQuery.refetch(),
      workspaceTeamQuery.refetch(),
      logsQuery.refetch(),
      activeRunId ? detailQuery.refetch() : Promise.resolve(),
    ]);
  }, [runsQuery, teamsQuery, catalogQuery, workspaceTeamQuery, logsQuery, detailQuery, activeRunId]);

  const readNote = useCallback(
    async (key: string): Promise<string | null> => {
      if (!activeRunId) return null;
      const result = await queryClient.fetchQuery({
        queryKey: sharedNoteKey(activeRunId, key),
        queryFn: () => readNoteRpc({ runId: activeRunId, key }),
      });
      setNoteBodies((prev) => ({ ...prev, [key]: result.body }));
      return result.body;
    },
    [activeRunId, queryClient, readNoteRpc],
  );

  const workspaceReviewPolicyOverrides = useMemo<Readonly<Record<string, ReviewPolicy>>>(
    () => workspaceTeamQuery.data?.reviewPolicyOverrides ?? {},
    [workspaceTeamQuery.data?.reviewPolicyOverrides],
  );

  const workspaceRoleSkillOverrides = useMemo<
    Readonly<WorkspaceRoleSkillOverrides>
  >(
    () => workspaceTeamQuery.data?.workspaceRoleSkillOverrides ?? {},
    [workspaceTeamQuery.data?.workspaceRoleSkillOverrides],
  );

  const saveWorkspaceRoleSkillOverride = useCallback(
    async (teamId: string, roleSkills: WorkspaceRoleSkills | null) => {
      if (!workspaceId || !teamId) return;
      const nextOverrides: Record<string, WorkspaceRoleSkills> = {
        ...(workspaceTeamQuery.data?.workspaceRoleSkillOverrides ?? {}),
      };
      if (roleSkills === null) {
        delete nextOverrides[teamId];
      } else {
        nextOverrides[teamId] = roleSkills;
      }
      try {
        await saveWorkspaceTeam({
          workspaceId,
          config: workspaceTeamQuery.data?.config ?? null,
          revision: workspaceTeamQuery.data?.revision ?? null,
          workspaceRoleSkillOverrides: nextOverrides,
        });
        await queryClient.invalidateQueries({
          queryKey: workspaceTeamKey(workspaceId),
        });
      } catch {
        // Local persistence in LaunchWizardCard still keeps the preference alive.
      }
    },
    [workspaceId, workspaceTeamQuery.data, saveWorkspaceTeam, queryClient],
  );

  const saveWorkspaceReviewPolicyOverride = useCallback(
    async (teamId: string, policy: ReviewPolicy | null) => {
      if (!workspaceId || !teamId) return;
      const nextOverrides: Record<string, ReviewPolicy> = {
        ...(workspaceTeamQuery.data?.reviewPolicyOverrides ?? {}),
      };
      if (policy === null) {
        delete nextOverrides[teamId];
      } else {
        nextOverrides[teamId] = policy;
      }
      try {
        await saveWorkspaceTeam({
          workspaceId,
          config: workspaceTeamQuery.data?.config ?? null,
          revision: workspaceTeamQuery.data?.revision ?? null,
          reviewPolicyOverrides: nextOverrides,
        });
        await queryClient.invalidateQueries({
          queryKey: workspaceTeamKey(workspaceId),
        });
      } catch {
        // Local persistence in LaunchWizardCard still keeps the preference alive.
      }
    },
    [workspaceId, workspaceTeamQuery.data, saveWorkspaceTeam, queryClient],
  );

  const launchMutation = useMutation({
    mutationFn: async (input: {
      teamId: string;
      mode: SelectableEscalatorMode;
      gate?: HumanGate;
      enabledRoles?: ReadonlyArray<string>;
      captainProfileId?: string;
      reviewPolicy?: ReviewPolicy;
      workspaceRoleSkills?: WorkspaceRoleSkills;
    }) => {
      const selectedTeam = availableTeams.find((t) => t.id === input.teamId);
      const gate: HumanGate =
        input.mode === "delegation"
          ? "auto"
          : (input.gate ?? selectedTeam?.defaultGate ?? "brief-confirm");
      const created = await createCaptain({
        workspaceId,
        teamName: input.teamId || undefined,
        mode: input.mode,
        gate,
        ...(input.enabledRoles !== undefined
          ? { enabledRoles: [...input.enabledRoles] }
          : {}),
        ...(input.reviewPolicy ? { reviewPolicy: input.reviewPolicy } : {}),
        ...(input.captainProfileId ? { profileId: input.captainProfileId } : {}),
        ...(input.workspaceRoleSkills
          ? { workspaceRoleSkills: input.workspaceRoleSkills }
          : {}),
      });
      const cachedStandby: StandbyCaptainInfo = {
        agentId: created.agentId,
        ...(input.teamId ? { teamName: input.teamId } : {}),
        mode: input.mode,
        ...(input.enabledRoles !== undefined
          ? { enabledRoles: [...input.enabledRoles] }
          : {}),
        ...(created.title ? { title: created.title } : {}),
        status: "idle",
      };
      setStandbyCaptainCache(workspaceId, cachedStandby);
      setLocalStandbyEntry(getStandbyCaptainCacheEntry(workspaceId));
      await queryClient.invalidateQueries({ queryKey: standbyCaptainKey(workspaceId) });
      await invalidateRunQueries();
      return created.agentId;
    },
    onError: (error) => {
      const info = extractErrorInfo(error);
      setActionError({ scope: "wizard", code: info.code, message: info.message, hint: info.hint });
    },
  });

  const startCaptain = useCallback(
    async (input: {
      teamId: string;
      mode: SelectableEscalatorMode;
      gate?: HumanGate;
      enabledRoles?: ReadonlyArray<string>;
      captainProfileId?: string;
      reviewPolicy?: ReviewPolicy;
      workspaceRoleSkills?: WorkspaceRoleSkills;
    }): Promise<string | null> => {
      setActionError(null);
      try {
        return await launchMutation.mutateAsync(input);
      } catch {
        return null;
      }
    },
    [launchMutation],
  );

  const resolvePendingApproval = useCallback(
    async (approvalId: string, approved: boolean, feedback?: string) => {
      if (!activeRunId) return;
      setActionError(null);
      try {
        await resolveApproval({
          runId: activeRunId,
          approvalId,
          status: approved ? "approved" : "rejected",
          feedback,
        });
        await invalidateRunQueries();
      } catch (error) {
        const info = extractErrorInfo(error);
        setActionError({ scope: "tasks", code: info.code, message: info.message, hint: info.hint });
      }
    },
    [activeRunId, resolveApproval, invalidateRunQueries],
  );

  const approveTaskPlan = useCallback(
    async (taskId: string, approved: boolean, feedback?: string) => {
      if (!activeRunId || !runState) return;
      const approval = Object.values(runState.approvals).find(
        (a) => a.status === "pending" && a.taskId === taskId && a.kind === "plan",
      );
      if (!approval) return;
      setPendingTaskId(taskId);
      try {
        await resolvePendingApproval(approval.id, approved, feedback);
      } finally {
        setPendingTaskId(null);
      }
    },
    [activeRunId, runState, resolvePendingApproval],
  );

  const retryTask = useCallback(
    async (taskId: string, errorScope: "tasks" | "members" = "tasks") => {
      if (!activeRunId || !runState) return;
      const task = runState.tasks[taskId];
      if (!task) return;
      setPendingTaskId(taskId);
      setActionError(null);
      try {
        await taskAction({
          action: "reassign",
          runId: activeRunId,
          taskId,
          targetRole: task.role,
          reason: "User requested retry from OrchestratorPanel",
        });
        await invalidateRunQueries();
      } catch (error) {
        const info = extractErrorInfo(error);
        setActionError({ scope: errorScope, code: info.code, message: info.message, hint: info.hint });
      } finally {
        setPendingTaskId(null);
      }
    },
    [activeRunId, runState, locale, taskAction, invalidateRunQueries],
  );

  const reassignTask = useCallback(
    async (taskId: string, targetRole: string) => {
      if (!activeRunId || !runState) return;
      const task = runState.tasks[taskId];
      if (!task || !targetRole) return;
      setPendingTaskId(taskId);
      setActionError(null);
      try {
        // Reassign keeps the same task/worktree; it never mutates route models or
        // creates a profile/upgrade path.
        await taskAction({
          action: "reassign",
          runId: activeRunId,
          taskId,
          targetRole,
          reason: "User requested role reassignment from OrchestratorPanel",
        });
        await invalidateRunQueries();
      } catch (error) {
        const info = extractErrorInfo(error);
        setActionError({
          scope: "tasks",
          code: info.code,
          message: info.message,
          hint: info.hint,
        });
      } finally {
        setPendingTaskId(null);
      }
    },
    [activeRunId, runState, taskAction, invalidateRunQueries],
  );

  const cancelTask = useCallback(
    async (taskId: string) => {
      if (!activeRunId) return;
      setPendingTaskId(taskId);
      setActionError(null);
      try {
        await taskAction({
          action: "cancel",
          runId: activeRunId,
          taskId,
          reason: "Cancelled by user from OrchestratorPanel",
        });
        await invalidateRunQueries();
      } catch (error) {
        const info = extractErrorInfo(error);
        setActionError({ scope: "tasks", code: info.code, message: info.message, hint: info.hint });
      } finally {
        setPendingTaskId(null);
      }
    },
    [activeRunId, taskAction, invalidateRunQueries],
  );

  const retryMergeItem = useCallback(
    async (itemId: string) => {
      if (!activeRunId) return;
      setPendingMergeItemId(itemId);
      setLastDeliverError(null);
      try {
        await mergeAction({ action: "retry", runId: activeRunId, entryId: itemId });
        await invalidateRunQueries();
      } catch (error) {
        setLastDeliverError(extractErrorInfo(error));
      } finally {
        setPendingMergeItemId(null);
      }
    },
    [activeRunId, mergeAction, invalidateRunQueries],
  );

  const resolveConflictWithIntegrator = useCallback(
    async (itemId: string) => {
      if (!activeRunId) return;
      setPendingMergeItemId(itemId);
      setLastDeliverError(null);
      try {
        await mergeAction({ action: "resolve", runId: activeRunId, entryId: itemId });
        await invalidateRunQueries();
      } catch (error) {
        setLastDeliverError(extractErrorInfo(error));
      } finally {
        setPendingMergeItemId(null);
      }
    },
    [activeRunId, mergeAction, invalidateRunQueries],
  );

  const [delivering, setDelivering] = useState(false);
  const deliverToTargetBranch = useCallback(
    async (targetBranch: string) => {
      if (!activeRunId) return;
      setDelivering(true);
      setLastDeliverError(null);
      try {
        const result = await mergeAction({
          action: "deliver",
          runId: activeRunId,
          targetBranch,
          requireClean: true,
        });
        if (result.action === "deliver" && !result.delivery.ok) {
          setLastDeliverError({
            code: "ERR_DELIVER_FAILED",
            message: result.delivery.error ?? "Delivery rejected",
          });
        }
        await invalidateRunQueries();
      } catch (error) {
        setLastDeliverError(extractErrorInfo(error));
      } finally {
        setDelivering(false);
      }
    },
    [activeRunId, mergeAction, invalidateRunQueries],
  );

  const applyControlResult = useCallback(
    async (
      result: Awaited<ReturnType<typeof controlRun>>,
      fallbackRunId?: string,
    ): Promise<boolean> => {
      if (result && "ok" in result && result.ok === false) {
        setActionError({
          scope: "header",
          code: result.code ?? "ERR_RUN_CONTROL_FAILED",
          message: result.message,
          ...(result.hint ? { hint: result.hint } : {}),
        });
        return false;
      }
      if (result && "run" in result && result.run) {
        queryClient.setQueryData(runDetailKey(result.run.runId), {
          run: result.run,
        });
      } else if (fallbackRunId) {
        await queryClient.invalidateQueries({
          queryKey: runDetailKey(fallbackRunId),
        });
      }
      await invalidateRunQueries();
      return true;
    },
    [queryClient, invalidateRunQueries],
  );

  const runLifecycleControl = useCallback(
    async (
      action: "pause" | "resume" | "close" | "resume_captain_wake",
      reason?: string,
      runIdOverride?: string,
    ) => {
      const targetRunId = runIdOverride ?? activeRunId;
      if (!targetRunId) return;
      setControlBusy(true);
      setActionError(null);
      try {
        const result = await controlRun({
          action,
          runId: targetRunId,
          ...(reason ? { reason } : {}),
        });
        await applyControlResult(result, targetRunId);
      } catch (error) {
        const info = extractErrorInfo(error);
        setActionError({
          scope: "header",
          code: info.code,
          message: info.message,
          hint: info.hint,
        });
      } finally {
        setControlBusy(false);
      }
    },
    [activeRunId, controlRun, applyControlResult],
  );

  const confirmRunBrief = useCallback(
    async (runIdOverride?: string, userConfirmation?: string) => {
      const targetRunId = runIdOverride ?? activeRunId;
      if (!targetRunId) return;
      setControlBusy(true);
      setActionError(null);
      try {
        const result = await controlRun({
          action: "kickoff",
          runId: targetRunId,
          ...(userConfirmation ? { userConfirmation } : {}),
        });
        await applyControlResult(result, targetRunId);
      } catch (error) {
        const info = extractErrorInfo(error);
        setActionError({
          scope: "header",
          code: info.code,
          message: info.message,
          hint: info.hint,
        });
      } finally {
        setControlBusy(false);
      }
    },
    [activeRunId, controlRun, applyControlResult],
  );

  const setRunGate = useCallback(
    async (gate: HumanGate, reason?: string, runIdOverride?: string) => {
      const targetRunId = runIdOverride ?? activeRunId;
      if (!targetRunId) return;
      setControlBusy(true);
      setActionError(null);
      try {
        const result = await controlRun({
          action: "set_gate",
          runId: targetRunId,
          gate,
          ...(reason ? { reason } : {}),
        });
        await applyControlResult(result, targetRunId);
      } catch (error) {
        const info = extractErrorInfo(error);
        setActionError({
          scope: "header",
          code: info.code,
          message: info.message,
          hint: info.hint,
        });
      } finally {
        setControlBusy(false);
      }
    },
    [activeRunId, controlRun, applyControlResult],
  );

  const setReviewPolicy = useCallback(
    async (
      reviewPolicy: ReviewPolicy,
      reason?: string,
      runIdOverride?: string,
    ): Promise<UpdateReviewPolicyOutcome> => {
      const targetRunId = runIdOverride ?? activeRunId;
      if (!targetRunId) return { ok: false, message: "No active run" };
      setControlBusy(true);
      setActionError(null);
      try {
        const result = await controlRun({
          action: "set_review_policy",
          runId: targetRunId,
          reviewPolicy,
          ...(reason ? { reason } : {}),
        });
        const ok = await applyControlResult(result, targetRunId);
        if (!ok) {
          return {
            ok: false,
            message:
              result && "message" in result && typeof result.message === "string"
                ? result.message
                : "Failed to update review policy",
          };
        }
        return {
          ok: true,
          ...(result && "finalGateReleased" in result && typeof result.finalGateReleased === "boolean"
            ? { finalGateReleased: result.finalGateReleased }
            : {}),
          ...(result && "addedAllowedRoles" in result && Array.isArray(result.addedAllowedRoles)
            ? { addedAllowedRoles: result.addedAllowedRoles }
            : {}),
        };
      } catch (error) {
        const info = extractErrorInfo(error);
        setActionError({
          scope: "header",
          code: info.code,
          message: info.message,
          hint: info.hint,
        });
        return { ok: false, message: info.message };
      } finally {
        setControlBusy(false);
      }
    },
    [activeRunId, controlRun, applyControlResult],
  );

  const pauseRun = useCallback(
    (reason?: string) => runLifecycleControl("pause", reason),
    [runLifecycleControl],
  );
  const resumeRun = useCallback(
    (reason?: string) => runLifecycleControl("resume", reason),
    [runLifecycleControl],
  );
  const closeRun = useCallback(
    async (
      options?: string | CloseRunOptions,
    ): Promise<CloseRunOutcome> => {
      const normalized =
        typeof options === "string" ? { reason: options } : options ?? {};
      if (!activeRunId) return { ok: false };
      setControlBusy(true);
      setActionError(null);
      try {
        const result = await controlRun(
          normalized.force
            ? {
                action: "force_close",
                runId: activeRunId,
                ...(normalized.reason ? { reason: normalized.reason } : {}),
              }
            : {
                action: "close",
                runId: activeRunId,
                ...(normalized.reason ? { reason: normalized.reason } : {}),
              },
        );
        const ok = await applyControlResult(result, activeRunId);
        return {
          ok,
          ...(result && "warnings" in result && Array.isArray(result.warnings)
            ? { warnings: result.warnings }
            : {}),
        };
      } catch (error) {
        const info = extractErrorInfo(error);
        setActionError({
          scope: "header",
          code: info.code,
          message: info.message,
          hint: info.hint,
        });
        return { ok: false, message: info.message };
      } finally {
        setControlBusy(false);
      }
    },
    [activeRunId, controlRun, applyControlResult],
  );
  const resumeCaptainWake = useCallback(
    (reason?: string) => runLifecycleControl("resume_captain_wake", reason),
    [runLifecycleControl],
  );

  const executeNextAction = useCallback(
    async (command: NextActionCommand) => {
      try {
        if (command.type === "start_captain") {
          await startCaptain({
            teamId: command.teamId,
            mode: command.mode,
            ...(command.gate ? { gate: command.gate } : {}),
            ...(command.enabledRoles !== undefined
              ? { enabledRoles: [...command.enabledRoles] }
              : {}),
          });
          return;
        }
        if (command.type === "resume_run") {
          await runLifecycleControl("resume", undefined, command.runId);
          return;
        }
        if (command.type === "kickoff_run") {
          await confirmRunBrief(command.runId);
          return;
        }
        if (command.type === "set_gate") {
          await setRunGate(command.gate, undefined, command.runId);
          return;
        }
        if (command.type === "open_approval") {
          setActiveTab("tasks");
          return;
        }
        if (command.type === "focus_tab") {
          setActiveTab(command.tab);
          return;
        }
        if (command.type === "deliver_branch") {
          setActiveTab("deliver");
          await deliverToTargetBranch(command.targetBranch);
        }
      } catch (error) {
        const info = extractErrorInfo(error);
        setActionError({
          scope: command.type === "deliver_branch" ? "deliver" : "header",
          code: info.code,
          message: info.message,
          hint: info.hint,
        });
      }
    },
    [
      startCaptain,
      runLifecycleControl,
      confirmRunBrief,
      setRunGate,
      deliverToTargetBranch,
    ],
  );

  const inspectActivityForTask = useCallback((taskId: string) => {
    setFocusedTaskId(taskId);
    setActiveTab("activity");
  }, []);

  const clearTaskFocus = useCallback(() => {
    setFocusedTaskId(null);
  }, []);

  const vm: OrchestratorPanelViewModel = {
    loading:
      runsQuery.isLoading ||
      teamsQuery.isLoading ||
      workspaceTeamQuery.isLoading ||
      (activeRunId !== null && detailQuery.isLoading),
    compact,
    locale,
    workspaceId,
    currentGitBranch,
    workspaceDirty,
    availableTeams,
    availableProfiles,
    workspaceTeam,
    occConflictDetected,
    activeRun,
    standbyCaptain,
    recentClosedRuns,
    nextAction,
    activeTab,
    showDeliverTab,
    captainSummary,
    badges,
    memberGroups,
    taskGroups,
    deliverState,
    activityState: {
      filter: activityFilter,
      items: activityItems,
    },
  };

  return {
    vm,
    liveStatus: live.status,
    liveSubscriber: live.subscriber,
    focusedTaskId,
    pendingTaskId,
    pendingMergeItemId,
    launching: launchMutation.isPending,
    savingBinding: false,
    delivering,
    controlBusy,
    actionError,
    setActiveTab,
    setActivityFilter,
    inspectActivityForTask,
    clearTaskFocus,
    clearActionError: () => setActionError(null),
    refreshAll,
    reloadWorkspaceTeam,
    readNote,
    workspaceReviewPolicyOverrides,
    saveWorkspaceReviewPolicyOverride,
    workspaceRepoSkills,
    workspaceRoleSkillOverrides,
    saveWorkspaceRoleSkillOverride,
    startCaptain,
    executeNextAction,
    pauseRun,
    resumeRun,
    closeRun,
    resumeCaptainWake,
    confirmRunBrief,
    setRunGate,
    setReviewPolicy,
    approveTaskPlan,
    resolvePendingApproval,
    retryTask,
    reassignTask,
    roleOptions,
    cancelTask,
    retryMergeItem,
    resolveConflictWithIntegrator,
    deliverToTargetBranch,
  };
}
