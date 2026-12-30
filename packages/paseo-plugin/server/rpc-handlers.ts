import { createHash, randomUUID } from "node:crypto";
import type {
  PluginServerContext,
  PluginSettings,
} from "@getpaseo/plugin/server";
import {
  buildRecipePatchOps,
  type OrchestratorLogStore,
  type OrchestratorLogger,
  type RecipeProviderCatalogEntry,
} from "@baton/core";
import {
  FOLLOW_SESSION_TIER,
  teamKey,
  validateTeamName,
  type ConfigPatchOp,
  type ConfigProposePatchInput,
  type DryRunValidation,
  type HostRouteProfile,
  type OrchEvent,
  type RunState,
  type SemanticDiffEntry,
  type TeamTopology,
  type ToolCallResult,
  type WorkspaceTeamConfig,
} from "@baton/protocol";
import {
  ConfigAssistAbortError,
  executeDeliverWithGate,
  runConfigAssistDryRun,
  type HostInfo,
  type OrchestratorEngine,
  type ProviderCatalogEntry,
} from "@baton/server";
import {
  adaptDefaultRouteProfileToHosts,
  DEFAULT_HOST_ROUTE_PROFILE,
  DEFAULT_LOGICAL_TEAMS,
  HostRoutesSettingsSchema,
  LogicalTeamsSettingsSchema,
  mergeCatalogHostsWithProviders,
  parseWorkspaceTeamMetadata,
  WORKSPACE_TEAM_METADATA_KEY,
  type HostRoutesSettings,
  type LogicalTeamsSettings,
  type WorkspaceTeamReadResult,
  type WorkspaceTeamSaveResult,
} from "../shared/settings.js";
import {
  CatalogProfileSchema,
  orchApprovalResolveRpc,
  orchCaptainCreateRpc,
  orchCatalogRpc,
  orchLogsClearRpc,
  orchLogsListRpc,
  orchMergeActionRpc,
  orchNoteReadRpc,
  orchRoleActionRpc,
  orchRoutesReadRpc,
  orchRoutesSaveRpc,
  orchRunControlRpc,
  orchRunDetailRpc,
  orchRunEventsSubscription,
  orchRunsListRpc,
  orchTaskActionRpc,
  orchTeamsAssistApplyRpc,
  orchTeamsAssistRpc,
  orchTeamsAssistStatusRpc,
  orchTeamsReadRpc,
  orchTeamsRenameRpc,
  orchTeamsSaveRpc,
  orchWakeRpc,
  orchWorkspaceTeamReadRpc,
  orchWorkspaceTeamSaveRpc,
  type CatalogProfile,
  type CatalogMcpStatus,
  type OrchTeamsAssistApplyOutput,
  type OrchTeamsAssistMode,
  type OrchTeamsAssistOutput,
  type OrchTeamsAssistStatus,
  type OrchTeamsAssistTurnStatus,
} from "../shared/rpc.js";
import { capturing, tryLivePaseo, type PaseoApi } from "./live-paseo.js";
import {
  buildThinkingCatalogFromSnapshot,
  sanitizeThinkingOption,
  type ThinkingCatalog,
} from "./thinking-options.js";

type TeamsRead = {
  teams: TeamTopology[];
  revision: string | null;
  source: "settings" | "defaults";
};
type RoutesRead = {
  profile: HostRouteProfile;
  revision: string | null;
  source: "settings" | "defaults";
};
type SettingsOverlay = { teams?: TeamsRead; routes?: RoutesRead };

export interface OrchestratorRpcDeps {
  engine: OrchestratorEngine;
  /** Optional structured logger for RPC diagnostics. */
  logger?: OrchestratorLogger;
  /** Optional readable ring-buffer log store backing `orch.logs.list` / `orch.logs.clear`. */
  logStore?: OrchestratorLogStore;
  /**
   * Handles returned by `server.registerSettings(logicalTeamsSettings)` and
   * `server.registerSettings(hostRoutesSettings)` in `index.server.ts`.
   * They are read-only Paseo settings documents; saves are kept in the plugin
   * session overlay until a host settings write API is available.
   */
  teamsSettings?: PluginSettings<typeof LogicalTeamsSettingsSchema>;
  routesSettings?: PluginSettings<typeof HostRoutesSettingsSchema>;
  /** Optional hooks so the engine/integrator can react to accepted saves. */
  loadSavedTeams?: () => Promise<TeamTopology[] | null>;
  loadSavedRoutes?: () => Promise<HostRouteProfile | null>;
  onTeamsChanged?: (settings: LogicalTeamsSettings) => void | Promise<void>;
  onRoutesChanged?: (profile: HostRoutesSettings) => void | Promise<void>;
  /** MCP HTTP server health snapshot surfaced by `orch.catalog` (AUD-45). */
  getMcpStatus?: () => CatalogMcpStatus;
  /** Read a workspace's authoritative team config (metadata + cache fallback). */
  loadWorkspaceTeam?: (
    workspaceId: string,
    paseo?: PaseoApi,
  ) => Promise<WorkspaceTeamReadResult>;
  /** Save/clear a workspace team config in Paseo metadata and the local cache. */
  saveWorkspaceTeam?: (
    workspaceId: string,
    config: WorkspaceTeamConfig | null,
    paseo?: PaseoApi,
    expectedRevision?: string | null,
  ) => Promise<WorkspaceTeamSaveResult>;
  /** Wait for an agent turn to settle (wired from `hooks.waitForTurn`). */
  waitForTurn?: (
    agentId: string,
    timeoutMs: number,
  ) => Promise<"completed" | "failed" | "canceled" | "timeout">;
  /** Optional TTL (ms) for terminal Designer assist jobs (default: 30 min). */
  assistJobTtlMs?: number;
  /** Optional max number of retained Designer assist jobs (default: 100). */
  assistJobMaxEntries?: number;
  /** Optional clock override (ms) for deterministic TTL checks in tests. */
  now?: () => number;
}

export interface OrchestratorRpcHandle {
  /** Read the current logical-team catalog (host setting, then session overlay). */
  readTeams(): Promise<TeamsRead>;
  /** Read the current host route profile (host setting, then session overlay). */
  readRoutes(): Promise<RoutesRead>;
  /** Save logical teams (used by both UI RPC and Team Designer agent tool). */
  saveTeams(teams: TeamTopology[]): Promise<TeamTopology[]>;
  /** Save host routes + sync remote host capabilities to Paseo native metadata. */
  saveRoutes(profile: HostRouteProfile, paseo?: PaseoApi): Promise<HostRouteProfile>;
  /** Returns true when the given Team Designer agent is inside an active `mode="patch"` turn. */
  isPatchTurnActive(agentId: string): boolean;
  /** Record proposed patch ops into the agent's active patch-mode draft slot (never writes disk). */
  proposePatch(
    agentId: string,
    input: ConfigProposePatchInput,
  ): { ok: boolean; error?: string };
  /**
   * Release an expired patch-turn guard when `agent.turn.after` settles (`force=false`)
   * or unconditionally when the agent is closed/archived (`force=true`).
   */
  settlePatchTurn(agentId: string, force?: boolean): void;
  /** Release settings subscriptions created by the handlers. */
  dispose(): void;
}

function rpcError(code: string, message: string): Error {
  return Object.assign(new Error(`${code}: ${message}`), { code });
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    const source = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      sorted[key] = canonicalize(source[key]);
    }
    return sorted;
  }
  return value;
}

/** Stable content hash (short SHA-256) used as the optimistic config revision. */
export function configRevision(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(canonicalize(value)) ?? "null")
    .digest("hex")
    .slice(0, 16);
}

const CAPTAIN_TIER_CODES: Readonly<Record<string, string>> = {
  none: "L0",
  delegation: "L1",
  team: "L2",
  contract: "L3",
};

export interface ExistingCaptainLike {
  readonly workspaceId?: unknown;
  readonly title?: unknown;
  readonly status?: unknown;
  readonly archivedAt?: unknown;
  readonly metadata?: unknown;
}

/**
 * Build a compact, tab-distinguishable Captain session title with tier and
 * sequence placed before the team name so Paseo's ~16-17 char tab truncation
 * window keeps them visible:
 * - Single session: `Captain <L1|L2|L3> · <teamId>` (or `Captain <L1|L2|L3>`)
 * - Duplicate active/standby Captain for the same team in the workspace (or
 *   when the base title is already taken): `Captain <L1|L2|L3> #<n> · <teamId>`
 */
export function formatCaptainSessionTitle(input: {
  readonly teamName?: string;
  readonly mode: string;
  readonly workspaceId?: string;
  readonly existingAgents?: ReadonlyArray<ExistingCaptainLike>;
}): string {
  const tierCode = CAPTAIN_TIER_CODES[input.mode] ?? "L3";
  const team = input.teamName?.trim() || "";
  const targetWorkspaceId =
    typeof input.workspaceId === "string" ? input.workspaceId.trim() : "";
  const formatWithSeq = (seq?: number) => {
    const head = seq !== undefined ? `Captain ${tierCode} #${seq}` : `Captain ${tierCode}`;
    return team ? `${head} · ${team}` : head;
  };
  const base = formatWithSeq();

  const usedTitles = new Set<string>();
  let sameTeamCount = 0;

  const agents = Array.isArray(input.existingAgents) ? input.existingAgents : [];
  for (const raw of agents) {
    if (!raw || typeof raw !== "object") continue;
    const candidate =
      "agent" in raw &&
      raw.agent &&
      typeof (raw as { agent?: unknown }).agent === "object"
        ? (raw as { agent: ExistingCaptainLike }).agent
        : raw;
    const candidateWorkspaceId =
      typeof candidate.workspaceId === "string" && candidate.workspaceId.trim().length > 0
        ? candidate.workspaceId.trim()
        : typeof raw.workspaceId === "string" && raw.workspaceId.trim().length > 0
          ? raw.workspaceId.trim()
          : "";
    if (
      targetWorkspaceId &&
      candidateWorkspaceId &&
      candidateWorkspaceId !== targetWorkspaceId
    ) {
      continue;
    }
    if (candidate.status === "closed" || candidate.archivedAt) continue;
    const meta =
      candidate.metadata && typeof candidate.metadata === "object"
        ? (candidate.metadata as Record<string, unknown>)
        : null;
    if (meta?.["orchestrator.captain"] !== true) continue;
    if (
      typeof candidate.title === "string" &&
      candidate.title.trim().length > 0
    ) {
      usedTitles.add(candidate.title.trim());
    }
    const existingTeam =
      typeof meta["orchestrator.team"] === "string"
        ? meta["orchestrator.team"].trim()
        : "";
    if (existingTeam === team) {
      sameTeamCount += 1;
    }
  }

  if (sameTeamCount === 0 && !usedTitles.has(base)) {
    return base;
  }

  let seq = Math.max(2, sameTeamCount + 1);
  while (usedTitles.has(formatWithSeq(seq))) {
    seq += 1;
  }
  return formatWithSeq(seq);
}

function rethrowAsRpcError(error: unknown): never {
  if (
    error instanceof Error &&
    typeof (error as { code?: unknown }).code === "string"
  ) {
    const code = (error as unknown as { code: string }).code;
    const prefix = `${code}: `;
    const message = error.message.startsWith(prefix)
      ? error.message.slice(prefix.length)
      : error.message;
    throw rpcError(code, message);
  }
  throw rpcError("ERR_INTERNAL", errorText(error));
}

async function readWorkspaceMetadataForRpc(
  paseo: PaseoApi | undefined,
  workspaceId: string,
): Promise<{ available: boolean; metadata: Record<string, unknown> | null }> {
  const wsApi = paseo?.workspaces;
  if (!wsApi) return { available: false, metadata: null };
  try {
    if (typeof wsApi.ref === "function") {
      const handle = wsApi.ref(workspaceId);
      if (handle) {
        let snapshot =
          typeof handle.current === "function" ? handle.current() : null;
        if (typeof handle.refresh === "function") {
          try {
            const refreshed = await handle.refresh();
            if (refreshed) snapshot = refreshed;
          } catch {
            // Fall back to the cached handle snapshot below.
          }
        }
        const metadata = (snapshot !== null
          ? (snapshot.metadata ?? null)
          : (handle.metadata ?? null)) as Record<string, unknown> | null;
        if (snapshot !== null || metadata !== null) {
          return { available: true, metadata };
        }
      }
    }
  } catch {
    // Fall through to list metadata.
  }
  try {
    if (typeof wsApi.list === "function") {
      const listed = await wsApi.list();
      const entry = (listed.entries ?? []).find(
        (workspace) => workspace.id === workspaceId,
      );
      if (entry) {
        return {
          available: true,
          metadata: (entry.metadata ?? null) as Record<string, unknown> | null,
        };
      }
    }
  } catch {
    // No authoritative metadata available.
  }
  return { available: false, metadata: null };
}

async function readWorkspaceConfigForRpc(
  deps: OrchestratorRpcDeps,
  workspaceId: string,
  paseo: PaseoApi | undefined,
): Promise<WorkspaceTeamConfig | null> {
  if (deps.loadWorkspaceTeam) {
    try {
      const read = await deps.loadWorkspaceTeam(workspaceId, paseo);
      return read.config;
    } catch {
      return null;
    }
  }
  const authoritative = await readWorkspaceMetadataForRpc(paseo, workspaceId);
  return authoritative.available
    ? parseWorkspaceTeamMetadata(authoritative.metadata)
    : null;
}

async function saveWorkspaceTeamDirect(
  paseo: PaseoApi | undefined,
  workspaceId: string,
  config: WorkspaceTeamConfig | null,
  expectedRevision?: string | null,
): Promise<WorkspaceTeamSaveResult> {
  const wsApi = paseo?.workspaces;
  if (!wsApi || typeof wsApi.ref !== "function") {
    throw rpcError(
      "ERR_UNAVAILABLE",
      "Paseo workspace API is unavailable on this host",
    );
  }
  const handle = wsApi.ref(workspaceId);
  if (!handle) {
    throw rpcError(
      "ERR_NOT_FOUND",
      `Workspace "${workspaceId}" not found on this host`,
    );
  }
  if (typeof handle.setMetadata !== "function") {
    throw rpcError(
      "ERR_UNAVAILABLE",
      "Paseo workspace metadata API is unavailable on this host",
    );
  }
  const authoritative = await readWorkspaceMetadataForRpc(paseo, workspaceId);
  if (!authoritative.available && expectedRevision !== undefined) {
    throw rpcError(
      "ERR_UNAVAILABLE",
      `Workspace "${workspaceId}" metadata is unavailable; cannot enforce expected revision "${expectedRevision ?? "null"}".`,
    );
  }
  const currentConfig = parseWorkspaceTeamMetadata(authoritative.metadata);
  const currentRevision = currentConfig ? configRevision(currentConfig) : null;
  if (
    expectedRevision !== undefined &&
    expectedRevision !== currentRevision
  ) {
    throw rpcError(
      "ERR_CONFLICT",
      `Workspace team revision conflict: expected "${expectedRevision}", current is "${currentRevision}". Reload and retry.`,
    );
  }
  try {
    await handle.setMetadata({
      [WORKSPACE_TEAM_METADATA_KEY]: config,
    } as never);
  } catch (error) {
    throw rpcError(
      "ERR_METADATA_WRITE_FAILED",
      `Failed to write workspace team metadata for "${workspaceId}": ${errorText(error)}`,
    );
  }
  return {
    config,
    revision: config ? configRevision(config) : null,
  };
}

type LaunchCandidate = {
  provider: string;
  ready: boolean;
  models: Array<{ id: string; label?: string }>;
  capabilities?: { supportsReasoningEffort?: boolean };
};

async function readProviderSnapshot(
  paseo: PaseoApi | undefined,
): Promise<{
  available: boolean;
  candidates: LaunchCandidate[];
  thinking: ThinkingCatalog;
}> {
  const providersApi = paseo?.providers;
  if (!providersApi || typeof providersApi.snapshot !== "function") {
    return { available: false, candidates: [], thinking: new Map() };
  }
  try {
    const snapshot = await providersApi.snapshot();
    const candidates: LaunchCandidate[] = [];
    const thinking = buildThinkingCatalogFromSnapshot(snapshot.entries);
    for (const entry of snapshot.entries ?? []) {
      if (entry.enabled === false || entry.status === "unavailable") continue;
      const models = (entry.models ?? []).filter(
        (model) => model.isSelectable !== false,
      );
      candidates.push({
        provider: entry.provider,
        ready: entry.status === "ready",
        models: models.map((model) => ({
          id: model.id,
          label: model.label?.trim() ? model.label : model.id,
        })),
        capabilities: {
          supportsReasoningEffort:
            models.length === 0 ||
            models.some(
              (model) =>
                (model.thinkingOptions?.length ?? 0) > 0 ||
                (model.defaultThinkingOptionId !== undefined &&
                  model.defaultThinkingOptionId !== null),
            ),
        },
      });
    }
    return { available: true, candidates, thinking };
  } catch (error) {
    console.warn(
      "[orchestrator] provider snapshot failed during agent creation:",
      errorText(error),
    );
    return { available: true, candidates: [], thinking: new Map() };
  }
}

type TimelineCursor = { seq: number; messageId?: string };

async function captureTimelineCursor(
  paseo: PaseoApi,
  agentId: string,
): Promise<TimelineCursor | null> {
  try {
    const payload = await paseo.agents.ref(agentId).timeline.refetch({
      direction: "tail",
      limit: 30,
      projection: "projected",
    });
    let seq = 0;
    let messageId: string | undefined;
    for (const entry of payload.entries) {
      if (entry.seqEnd > seq) seq = entry.seqEnd;
      if (entry.item.type === "assistant_message" && entry.item.messageId) {
        messageId = entry.item.messageId;
      }
    }
    return { seq, ...(messageId ? { messageId } : {}) };
  } catch (error) {
    console.warn(
      `[orchestrator] failed to capture Designer timeline cursor for ${agentId}:`,
      errorText(error),
    );
    return null;
  }
}

async function readReplyAfterCursor(
  paseo: PaseoApi,
  agentId: string,
  cursor: TimelineCursor | null,
  turnStatus: "completed" | "failed" | "canceled" | "timeout",
): Promise<string> {
  if (turnStatus !== "completed" || cursor === null) return "";
  try {
    const payload = await paseo.agents.ref(agentId).timeline.refetch({
      direction: "tail",
      limit: 30,
      projection: "projected",
    });
    for (let i = payload.entries.length - 1; i >= 0; i -= 1) {
      const entry = payload.entries[i];
      if (!entry) continue;
      if (entry.item.type !== "assistant_message") continue;
      if (entry.seqEnd <= cursor.seq) continue;
      if (cursor.messageId && entry.item.messageId === cursor.messageId) continue;
      const text = entry.item.text.trim();
      if (text.length > 0) return text;
    }
  } catch (error) {
    console.warn(
      `[orchestrator] failed to read Designer timeline reply for ${agentId}:`,
      errorText(error),
    );
  }
  return "";
}

function unwrapToolResult(result: ToolCallResult): Record<string, unknown> {
  const data = result.data as Record<string, unknown> | undefined;
  if (result.isError || !data || data.ok === false) {
    const code = typeof data?.code === "string" ? data.code : "ERR_INTERNAL";
    const message = typeof data?.message === "string" ? data.message : result.text;
    throw rpcError(code, message);
  }
  return data;
}

async function requireRun(engine: OrchestratorEngine, runId: string): Promise<RunState> {
  const state = await engine.getRun(runId);
  if (!state) throw rpcError("ERR_NOT_FOUND", `Run "${runId}" not found`);
  return state;
}

async function callCaptainTool(
  engine: OrchestratorEngine,
  runId: string,
  tool: string,
  input: unknown,
): Promise<Record<string, unknown>> {
  const state = await requireRun(engine, runId);
  const result = await engine.handleCaptainTool(tool, input, state.captainRef);
  return unwrapToolResult(result);
}

function summarizeRun(state: RunState) {
  const tasks = Object.values(state.tasks);
  const activeTaskIds = new Set(
    Object.values(state.leases)
      .filter((lease) => lease.status === "active")
      .map((lease) => lease.taskId),
  );
  const stalledTaskIds = new Set(
    Object.values(state.leases)
      .filter((lease) => lease.status === "stalled")
      .map((lease) => lease.taskId),
  );
  const waitingTaskIds = new Set(
    tasks
      .filter((task) => {
        if (task.status === "waiting_dependency") return true;
        const lease = task.activeAttemptId
          ? state.leases[task.activeAttemptId]
          : undefined;
        return lease?.status === "waiting_dependency";
      })
      .map((task) => task.id),
  );
  return {
    runId: state.runId,
    teamName: state.teamName,
    displayName: state.displayName ?? state.teamName,
    customDisplayName: state.customDisplayName ?? false,
    mode: state.mode,
    gate: state.gate,
    mergeStrategy: state.mergeStrategy,
    status: state.status,
    repoRoot: state.repoRoot,
    baseBranch: state.baseBranch,
    integrationBranch: state.integrationBranch,
    taskCount: tasks.length,
    activeTaskCount: activeTaskIds.size,
    stalledTaskCount: stalledTaskIds.size,
    waitingTaskCount: waitingTaskIds.size,
    activeMemberCount: Object.values(state.members).filter(
      (member) => member.state === "working" || member.state === "attention",
    ).length,
    pendingApprovalCount: Object.values(state.approvals).filter(
      (approval) => approval.status === "pending",
    ).length,
    updatedAt: state.updatedAt,
  };
}

/**
 * Registers every RPC and the live `orch.run.events` subscription in
 * `packages/paseo-plugin/shared/rpc.ts` on a Paseo plugin server.
 *
 * The subscription handler is synchronous and returns its cleanup function: it
 * stays open until the subscriber aborts, and an abort listener makes teardown
 * idempotent. All other handlers bridge the Paseo UI to `OrchestratorEngine`.
 */
const DEFAULT_ASSIST_JOB_TTL_MS = 30 * 60 * 1000;
const DEFAULT_ASSIST_JOB_MAX_ENTRIES = 100;
const MAX_ASSIST_FAST_WAIT_MS = 15_000;
const ASSIST_TURN_TIMEOUT_MS = 90_000;

interface AssistJobRecord {
  jobId: string;
  status: OrchTeamsAssistStatus;
  agentId?: string;
  workspaceId?: string;
  mode?: OrchTeamsAssistMode;
  patchOps?: ConfigPatchOp[];
  diffSummary?: SemanticDiffEntry[];
  validation?: DryRunValidation;
  requiresApply?: boolean;
  candidateTeams?: TeamTopology[];
  candidateProfile?: HostRouteProfile;
  /** Immutable snapshot revisions read when generating the candidate patch. Never overwritten on apply. */
  baseTeamsRevision?: string | null;
  baseRoutesRevision?: string | null;
  teamsRevision?: string | null;
  routesRevision?: string | null;
  reply?: string;
  teams?: TeamTopology[];
  profile?: HostRouteProfile;
  updated?: boolean;
  turnStatus?: OrchTeamsAssistTurnStatus;
  error?: string;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
  done: Promise<void>;
}

function toAssistOutput(job: AssistJobRecord): OrchTeamsAssistOutput {
  return {
    ok: true,
    jobId: job.jobId,
    status: job.status,
    ...(job.agentId !== undefined ? { agentId: job.agentId } : {}),
    ...(job.workspaceId !== undefined ? { workspaceId: job.workspaceId } : {}),
    ...(job.mode !== undefined ? { mode: job.mode } : {}),
    ...(job.patchOps !== undefined ? { patchOps: job.patchOps } : {}),
    ...(job.diffSummary !== undefined ? { diffSummary: job.diffSummary } : {}),
    ...(job.validation !== undefined ? { validation: job.validation } : {}),
    ...(job.requiresApply !== undefined ? { requiresApply: job.requiresApply } : {}),
    ...(job.candidateTeams !== undefined ? { candidateTeams: job.candidateTeams } : {}),
    ...(job.candidateProfile !== undefined ? { candidateProfile: job.candidateProfile } : {}),
    ...(job.teamsRevision !== undefined ? { teamsRevision: job.teamsRevision } : {}),
    ...(job.routesRevision !== undefined ? { routesRevision: job.routesRevision } : {}),
    ...(job.reply !== undefined ? { reply: job.reply } : {}),
    ...(job.teams !== undefined ? { teams: job.teams } : {}),
    ...(job.profile !== undefined ? { profile: job.profile } : {}),
    ...(job.updated !== undefined ? { updated: job.updated } : {}),
    ...(job.turnStatus !== undefined ? { turnStatus: job.turnStatus } : {}),
    ...(job.error !== undefined ? { error: job.error } : {}),
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    ...(job.completedAt !== undefined ? { completedAt: job.completedAt } : {}),
  };
}

interface PatchDraftSlot {
  ops: ConfigPatchOp[] | null;
  rationale?: string;
  expired: boolean;
}

function normalizeClientRevision(
  value: string | null | undefined,
): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function isBusyAgentStatus(status: string | undefined): boolean {
  return (
    status === "running" ||
    status === "initializing" ||
    status === "busy" ||
    status === "queued"
  );
}

function isAgentSnapshotBusy(
  snap: { status?: string; activeTurn?: unknown } | null | undefined,
): boolean {
  if (!snap) return false;
  return (
    isBusyAgentStatus(snap.status) ||
    (snap.activeTurn !== undefined && snap.activeTurn !== null)
  );
}

async function readFreshAgentSnapshot(
  handle: {
    current: () => { status?: string; archivedAt?: unknown; activeTurn?: unknown } | null;
    refresh?: () => Promise<{
      agent?: { status?: string; archivedAt?: unknown; activeTurn?: unknown } | null;
    } | null>;
  },
  agentId: string,
  preferRefresh: boolean,
): Promise<{ status?: string; archivedAt?: unknown; activeTurn?: unknown } | null> {
  if (preferRefresh && typeof handle.refresh === "function") {
    try {
      const refreshed = (await handle.refresh())?.agent ?? null;
      if (refreshed) return refreshed;
    } catch (error) {
      throw rpcError(
        "ERR_NOT_FOUND",
        `Designer agent "${agentId}" could not be refreshed: ${errorText(error)}`,
      );
    }
    return handle.current();
  }
  let snap = handle.current();
  if (!snap && typeof handle.refresh === "function") {
    try {
      snap = (await handle.refresh())?.agent ?? null;
    } catch (error) {
      throw rpcError(
        "ERR_NOT_FOUND",
        `Designer agent "${agentId}" could not be refreshed: ${errorText(error)}`,
      );
    }
  }
  return snap;
}

async function tryCancelAgentTurn(handle: unknown): Promise<void> {
  if (!handle || typeof handle !== "object") return;
  const candidate = handle as {
    cancel?: () => unknown;
    interrupt?: () => unknown;
  };
  if (typeof candidate.cancel === "function") {
    await Promise.resolve(candidate.cancel()).catch(() => undefined);
  } else if (typeof candidate.interrupt === "function") {
    await Promise.resolve(candidate.interrupt()).catch(() => undefined);
  }
}

function resolveRecipeTargetHosts(
  hosts: readonly HostInfo[],
  profile?: HostRouteProfile,
  teams?: readonly TeamTopology[],
  teamName?: string,
  recipeId?: string,
): Set<string> | null {
  const onlineHosts =
    hosts.length > 0
      ? new Set(hosts.filter((h) => h.online).map((h) => h.hostId))
      : null;

  const isOnline = (hostId: string): boolean =>
    !onlineHosts || onlineHosts.has(hostId);

  if (profile) {
    // Prefer the host of the key tier(s) affected by the recipe so multi-host
    // setups never propose a remote-only provider for a "local" tier.
    if (recipeId === "enable_hetero_review") {
      const reviewHost = profile.tiers["hetero-reviewer"]?.host;
      if (reviewHost && isOnline(reviewHost)) {
        return new Set([reviewHost]);
      }
      const builderHost = profile.tiers["core-builder"]?.host;
      if (builderHost && isOnline(builderHost)) {
        return new Set([builderHost]);
      }
    }

    const candidateHosts = new Set<string>();
    const targetTeams =
      teamName && teams
        ? teams.filter((t) => teamKey(t) === teamName || t.name === teamName)
        : (teams ?? []);
    const tierKeys = new Set<string>([
      "fast-coder",
      "planner-fast",
      "core-builder",
      "architect-brain",
      "hetero-reviewer",
    ]);
    if (profile.stallTriage?.tier) {
      tierKeys.add(profile.stallTriage.tier);
    }
    for (const team of targetTeams) {
      for (const tierKey of Object.keys(team.tiers)) {
        tierKeys.add(tierKey);
      }
    }
    for (const tierKey of tierKeys) {
      const hostId = profile.tiers[tierKey]?.host;
      if (hostId && isOnline(hostId)) {
        candidateHosts.add(hostId);
      }
    }
    if (candidateHosts.size === 1) {
      return candidateHosts;
    }
    if (candidateHosts.size > 1) {
      const primaryHost = profile.tiers["core-builder"]?.host;
      if (primaryHost && candidateHosts.has(primaryHost)) {
        return new Set([primaryHost]);
      }
      if (candidateHosts.has("local")) {
        return new Set(["local"]);
      }
      return candidateHosts;
    }
  }

  if (onlineHosts) {
    if (onlineHosts.has("local")) {
      return new Set(["local"]);
    }
    return onlineHosts;
  }
  return null;
}

function toRecipeProviders(
  providers: readonly ProviderCatalogEntry[],
  hosts: readonly HostInfo[],
  profile?: HostRouteProfile,
  teams?: readonly TeamTopology[],
  teamName?: string,
  recipeId?: string,
): RecipeProviderCatalogEntry[] {
  const targetHosts = resolveRecipeTargetHosts(
    hosts,
    profile,
    teams,
    teamName,
    recipeId,
  );
  const byProvider = new Map<string, RecipeProviderCatalogEntry>();
  for (const entry of providers) {
    if (targetHosts && !targetHosts.has(entry.hostId)) continue;
    const candidate: RecipeProviderCatalogEntry = {
      id: entry.provider,
      ready: entry.ready,
      supportsReasoningEffort: entry.capabilities.supportsReasoningEffort,
      models: entry.models.map((m) => ({ id: m.id })),
    };
    const existing = byProvider.get(entry.provider);
    if (!existing) {
      byProvider.set(entry.provider, candidate);
    } else if (!existing.ready && candidate.ready) {
      byProvider.set(entry.provider, candidate);
    } else if (
      existing.ready === candidate.ready &&
      (existing.models?.length ?? 0) === 0 &&
      (candidate.models?.length ?? 0) > 0
    ) {
      byProvider.set(entry.provider, candidate);
    }
  }
  return [...byProvider.values()];
}

export function registerOrchestratorRpcHandlers(
  server: PluginServerContext,
  deps: OrchestratorRpcDeps,
): OrchestratorRpcHandle {
  const { engine } = deps;
  let overlay: SettingsOverlay = {};
  let configWriteChain: Promise<void> = Promise.resolve();
  const subscriptionCleanups: Array<() => void> = [];
  const assistLocks = new Map<string, Promise<void>>();
  const assistJobs = new Map<string, AssistJobRecord>();
  const activePatchTurns = new Map<string, PatchDraftSlot>();
  const assistJobTtlMs = deps.assistJobTtlMs ?? DEFAULT_ASSIST_JOB_TTL_MS;
  const assistJobMaxEntries = Math.max(
    1,
    deps.assistJobMaxEntries ?? DEFAULT_ASSIST_JOB_MAX_ENTRIES,
  );
  const nowMs = (): number => deps.now?.() ?? engine.now();
  let disposed = false;

  const withConfigWriteLock = async <T>(fn: () => Promise<T>): Promise<T> => {
    const previous = configWriteChain;
    let release!: () => void;
    configWriteChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  };

  const isPatchTurnActive = (agentId: string): boolean =>
    activePatchTurns.has(agentId);

  const proposePatch = (
    agentId: string,
    input: ConfigProposePatchInput,
  ): { ok: boolean; error?: string } => {
    const slot = activePatchTurns.get(agentId);
    if (!slot) {
      return {
        ok: false,
        error:
          "ERR_CONTRACT_VIOLATION: No active patch-mode turn for this agent; orch_config_propose_patch is only allowed during an active patch-mode assist turn.",
      };
    }
    if (slot.expired) {
      return {
        ok: false,
        error:
          "ERR_CONTRACT_VIOLATION: Patch-mode turn has timed out and expired; late orch_config_propose_patch is rejected. Retry in a new turn.",
      };
    }
    slot.ops = structuredClone(input.ops);
    if (input.rationale !== undefined) {
      slot.rationale = input.rationale;
    }
    return { ok: true };
  };

  const settlePatchTurn = (agentId: string, force = false): void => {
    const slot = activePatchTurns.get(agentId);
    if (!slot) return;
    if (force || slot.expired) {
      activePatchTurns.delete(agentId);
    }
  };

  const pruneAssistJobs = (now = nowMs()): void => {
    for (const [jobId, job] of assistJobs) {
      if (job.status === "running") continue;
      const finishedAt = job.completedAt ?? job.updatedAt;
      if (now - finishedAt >= assistJobTtlMs) {
        assistJobs.delete(jobId);
      }
    }
    if (assistJobs.size <= assistJobMaxEntries) return;
    // First evict terminal jobs in ascending completion order (completedAt ?? updatedAt);
    // fall back to oldest overall only if all remaining entries are still running.
    const terminalJobs = [...assistJobs.entries()]
      .filter(([, job]) => job.status !== "running")
      .sort(
        ([, a], [, b]) =>
          (a.completedAt ?? a.updatedAt) - (b.completedAt ?? b.updatedAt),
      );
    for (const [jobId] of terminalJobs) {
      if (assistJobs.size <= assistJobMaxEntries) break;
      assistJobs.delete(jobId);
    }
    for (const jobId of assistJobs.keys()) {
      if (assistJobs.size <= assistJobMaxEntries) break;
      assistJobs.delete(jobId);
    }
  };

  const subscribeSettings = (
    settings:
      | { subscribe?: (listener: (state: unknown) => void | Promise<void>) => (() => void) | void }
      | undefined,
    onStateChange: () => void,
  ): void => {
    if (!settings || typeof settings.subscribe !== "function") return;
    try {
      const cleanup = settings.subscribe(() => {
        onStateChange();
      });
      if (typeof cleanup === "function") subscriptionCleanups.push(cleanup);
    } catch (error) {
      console.warn("[orchestrator] settings subscription failed:", errorText(error));
    }
  };

  subscribeSettings(deps.teamsSettings, () => {
    const { teams: _teams, ...rest } = overlay;
    overlay = rest;
  });
  subscribeSettings(deps.routesSettings, () => {
    const { routes: _routes, ...rest } = overlay;
    overlay = rest;
  });

  const readTeams = async (): Promise<TeamsRead> => {
    if (overlay.teams) return overlay.teams;
    if (deps.loadSavedTeams) {
      try {
        const persisted = await deps.loadSavedTeams();
        if (persisted && persisted.length > 0) {
          return {
            teams: persisted,
            revision: configRevision(persisted),
            source: "settings",
          };
        }
      } catch {
        // Fall through to host settings / defaults.
      }
    }
    if (deps.teamsSettings) {
      try {
        const state = await deps.teamsSettings.read();
        if (state.status === "ready") {
          return {
            teams: state.values.teams,
            revision: configRevision(state.values.teams),
            source: "settings",
          };
        }
      } catch {
        // An unreadable settings document falls back to built-in defaults.
      }
    }
    return {
      teams: DEFAULT_LOGICAL_TEAMS,
      revision: configRevision(DEFAULT_LOGICAL_TEAMS),
      source: "defaults",
    };
  };

  const readRoutes = async (): Promise<RoutesRead> => {
    if (overlay.routes) return overlay.routes;
    if (deps.loadSavedRoutes) {
      try {
        const persisted = await deps.loadSavedRoutes();
        if (persisted) {
          return {
            profile: persisted,
            revision: configRevision(persisted),
            source: "settings",
          };
        }
      } catch {
        // Fall through to host settings / defaults.
      }
    }
    if (deps.routesSettings) {
      try {
        const state = await deps.routesSettings.read();
        if (state.status === "ready") {
          return {
            profile: state.values,
            revision: configRevision(state.values),
            source: "settings",
          };
        }
      } catch {
        // An unreadable settings document falls back to built-in defaults.
      }
    }
    let profile = DEFAULT_HOST_ROUTE_PROFILE;
    try {
      const [hosts, providers] = await Promise.all([
        engine.deps.driver.listHosts(),
        engine.deps.driver.listProviders(),
      ]);
      const catalogHosts = mergeCatalogHostsWithProviders(hosts, providers);
      profile = adaptDefaultRouteProfileToHosts(
        DEFAULT_HOST_ROUTE_PROFILE,
        catalogHosts,
      );
    } catch {
      // Driver catalog unavailable; keep raw built-in defaults.
    }
    return {
      profile,
      revision: configRevision(profile),
      source: "defaults",
    };
  };

  const resolveLaunchConfig = async (
    paseo: PaseoApi | undefined,
    preferred:
      | { provider: string; model: string; reasoningEffort?: string }
      | undefined,
    input: { provider?: string; model?: string; thinking?: string },
  ): Promise<{ provider: string; model: string; thinking?: string }> => {
    const driverProviders = await engine.deps.driver.listProviders("local");
    const snapshot = await readProviderSnapshot(paseo);
    const candidates: LaunchCandidate[] = driverProviders.map((entry) => ({
      provider: entry.provider,
      ready: entry.ready,
      models: entry.models.map((model) => ({
        id: model.id,
        label: model.label,
      })),
      capabilities: entry.capabilities,
    }));
    for (const candidate of snapshot.candidates) {
      if (!candidates.some((entry) => entry.provider === candidate.provider)) {
        candidates.push(candidate);
      }
    }
    const readyProviders = candidates.filter((entry) => entry.ready);
    const requestedProvider = input.provider?.trim() || "";
    const requestedModel = input.model?.trim() || "";
    const firstModel = (entry: LaunchCandidate): string =>
      entry.models[0]?.id ?? "";
    const modelExists = (entry: LaunchCandidate, model: string): boolean =>
      entry.models.length === 0 ||
      entry.models.some((candidate) => candidate.id === model);

    let provider = "";
    let model = "";

    if (requestedProvider) {
      const entry = candidates.find(
        (candidate) => candidate.provider === requestedProvider,
      );
      if (!entry) {
        throw rpcError(
          "ERR_NO_PROVIDER",
          `Provider "${requestedProvider}" is not available on this host`,
        );
      } else if (!entry.ready) {
        throw rpcError(
          "ERR_NO_PROVIDER",
          `Provider "${requestedProvider}" is not ready on this host`,
        );
      } else {
        provider = requestedProvider;
        model = requestedModel;
        if (!model) {
          model =
            firstModel(entry) ||
            (preferred?.provider === provider ? preferred.model : "");
        }
        if (model && !modelExists(entry, model)) {
          if (requestedModel) {
            throw rpcError(
              "ERR_INVALID_INPUT",
              `Model "${model}" is not available for provider "${provider}"`,
            );
          }
          model = firstModel(entry);
        }
        if (!model) {
          throw rpcError(
            "ERR_NO_PROVIDER",
            `No model is available for provider "${provider}"`,
          );
        }
      }
    } else if (requestedModel) {
      const entry = readyProviders.find((candidate) =>
        candidate.models.some((item) => item.id === requestedModel),
      );
      if (entry) {
        provider = entry.provider;
        model = requestedModel;
      } else {
        throw rpcError(
          "ERR_INVALID_INPUT",
          `Model "${requestedModel}" is not available on any ready provider`,
        );
      }
    } else if (readyProviders.length > 0) {
      let entry = preferred
        ? readyProviders.find(
            (candidate) => candidate.provider === preferred.provider,
          )
        : undefined;
      if (!entry) entry = readyProviders[0];
      if (!entry) {
        throw rpcError(
          "ERR_NO_PROVIDER",
          "No available agent provider is ready on this host",
        );
      }
      provider = entry.provider;
      if (preferred?.provider === provider && preferred.model) {
        model = modelExists(entry, preferred.model)
          ? preferred.model
          : firstModel(entry);
      } else {
        model = firstModel(entry);
      }
      if (!model) {
        throw rpcError(
          "ERR_NO_PROVIDER",
          `No model is available for provider "${provider}"`,
        );
      }
    } else if (!snapshot.available && candidates.length === 0 && preferred) {
      provider = preferred.provider;
      model = preferred.model;
      if (!provider || !model) {
        throw rpcError(
          "ERR_NO_PROVIDER",
          "No available agent provider is ready on this host",
        );
      }
    } else {
      throw rpcError(
        "ERR_NO_PROVIDER",
        "No available agent provider is ready on this host",
      );
    }

    if (!provider || !model) {
      throw rpcError(
        "ERR_NO_PROVIDER",
        "No available agent provider is ready on this host",
      );
    }

    const rawThinking =
      input.thinking?.trim() || preferred?.reasoningEffort || undefined;
    const sanitized = sanitizeThinkingOption({
      thinkingCatalog: snapshot.thinking,
      provider,
      model,
      desired: rawThinking,
      supportsReasoningEffort: candidates.find(
        (candidate) => candidate.provider === provider,
      )?.capabilities?.supportsReasoningEffort,
    });
    if (sanitized.cleared && rawThinking) {
      logWarn(
        "clear_unsupported_thinking",
        `clearing unsupported thinking option "${rawThinking}" for ${provider}/${model}`,
      );
    }
    const thinking = sanitized.thinking;

    return {
      provider,
      model,
      ...(thinking ? { thinking } : {}),
    };
  };

  const logger = deps.logger ?? engine.logger;
  const logWarn = (event: string, message: string, error?: unknown): void => {
    if (deps.logger) {
      deps.logger.warn("rpc", event, message, {
        ...(error !== undefined ? { details: { error: errorText(error) } } : {}),
      });
      return;
    }
    if (error !== undefined) console.warn(`[orchestrator] ${message}:`, errorText(error));
    else console.warn(`[orchestrator] ${message}`);
  };

  server.handle(orchWakeRpc, async (input, context) => {
    capturing(context);
    const before = new Map(
      (await engine.listRuns()).map((run) => [run.runId, run]),
    );
    await engine.start();
    await engine.reconcileSweep();
    const runs = await engine.listRuns();
    const scoped = input.runId
      ? runs.filter((run) => run.runId === input.runId)
      : runs;
    const activeRunIds = scoped
      .filter((run) => run.status === "active")
      .map((run) => run.runId);
    const reconciledRunIds = scoped
      .filter((run) => {
        const previous = before.get(run.runId);
        return (
          previous?.status === "active" &&
          previous.bootId !== engine.bootId &&
          run.status === "paused"
        );
      })
      .map((run) => run.runId);
    return {
      ok: true,
      bootId: engine.bootId,
      activeRunIds,
      reconciledRunIds,
    };
  });

  server.handle(orchCatalogRpc, async (input, context) => {
    capturing(context);
    if (input.refresh === true) {
      const providersApi = context.paseo?.providers;
      if (providersApi && typeof providersApi.refresh === "function") {
        try {
          await providersApi.refresh();
        } catch (error) {
          logWarn("provider_catalog_refresh_failed", "provider catalog refresh failed", error);
        }
      }
    }
    const hosts = await engine.deps.driver.listHosts();
    const providers = await engine.deps.driver.listProviders(input.hostId);
    let workspaces: Array<{
      id: string;
      name: string;
      title: string | null;
      directory: string;
      branch: string | null;
    }> = [];
    try {
      const wsApi = context.paseo?.workspaces;
      if (wsApi && typeof wsApi.list === "function") {
        const listed = await wsApi.list();
        workspaces = (listed.entries ?? [])
          .filter((ws) => !ws.archivingAt)
          .map((ws) => ({
            id: ws.id,
            name: ws.name,
            title: ws.title ?? null,
            directory: ws.workspaceDirectory,
            branch: ws.branch ?? null,
          }));
      }
    } catch (error) {
      logWarn("catalog_workspace_list_failed", "workspace listing failed in orch.catalog", error);
      workspaces = [];
    }
    const mcpStatus: CatalogMcpStatus = deps.getMcpStatus?.() ?? {
      state: "disabled",
      address: null,
    };
    let profiles: CatalogProfile[] = [];
    try {
      const configApi = context.paseo?.config;
      const snapshot =
        configApi && typeof configApi.get === "function"
          ? await configApi.get()
          : null;
      const rawProfiles = snapshot?.config?.agentProfiles;
      if (Array.isArray(rawProfiles)) {
        profiles = rawProfiles.flatMap((entry) => {
          const parsed = CatalogProfileSchema.safeParse(entry);
          return parsed.success ? [parsed.data] : [];
        });
      }
    } catch (error) {
      logWarn(
        "catalog_profiles_failed",
        "agent profile catalog read failed in orch.catalog",
        error,
      );
      profiles = [];
    }
    return {
      hosts: input.hostId
        ? hosts.filter((host) => host.hostId === input.hostId)
        : hosts,
      providers,
      workspaces,
      mcpStatus,
      profiles,
    };
  });

  server.handle(orchCaptainCreateRpc, async (input, context) => {
    capturing(context);
    const paseo = context.paseo;
    if (!paseo?.workspaces || typeof paseo.workspaces.list !== "function") {
      throw rpcError("ERR_UNAVAILABLE", "Paseo workspace API is unavailable on this host");
    }
    const listed = await paseo.workspaces.list();
    const activeWorkspaces = (listed.entries ?? []).filter((ws) => !ws.archivingAt);
    const workspace = input.workspaceId
      ? activeWorkspaces.find((ws) => ws.id === input.workspaceId)
      : activeWorkspaces[0];
    if (!workspace) {
      throw rpcError(
        "ERR_NOT_FOUND",
        input.workspaceId
          ? `Workspace "${input.workspaceId}" not found or is archiving`
          : "No active workspace found on this host; create a workspace first",
      );
    }

    const providers = await engine.deps.driver.listProviders("local");
    const readyProviders = providers.filter((entry) => entry.ready);
    const routesRead = await readRoutes();
    const teamsRead = await readTeams();
    const requestedTeamName = input.teamName?.trim();
    const workspaceConfig = await readWorkspaceConfigForRpc(
      deps,
      workspace.id,
      paseo,
    );
    const workspaceTeam =
      workspaceConfig &&
      (!requestedTeamName ||
        requestedTeamName === teamKey(workspaceConfig.topology) ||
        requestedTeamName === workspaceConfig.topology.name)
        ? workspaceConfig
        : null;
    const selectedTeam = requestedTeamName
      ? teamsRead.teams.find(
          (t) => teamKey(t) === requestedTeamName || t.name === requestedTeamName,
        )
      : teamsRead.teams[0];
    const desiredTier =
      workspaceTeam &&
      workspaceTeam.topology.orchestratorTier !== FOLLOW_SESSION_TIER
        ? workspaceTeam.topology.orchestratorTier
        : !workspaceTeam &&
            selectedTeam &&
            selectedTeam.orchestratorTier !== FOLLOW_SESSION_TIER
          ? selectedTeam.orchestratorTier
        : undefined;
    const plannerTier =
      (desiredTier ? routesRead.profile.tiers[desiredTier] : undefined) ??
      routesRead.profile.tiers["architect-brain"] ??
      routesRead.profile.tiers["planner-fast"] ??
      Object.values(routesRead.profile.tiers)[0];

    const workspaceProfile = workspaceTeam?.profile;
    const plannerPrimary = plannerTier?.primary;
    const requestedProvider = input.provider?.trim() || "";
    const requestedModel = input.model?.trim() || "";
    const profileLaunch = workspaceProfile
      ? {
          provider: workspaceProfile.provider,
          model: workspaceProfile.model ?? "",
          reasoningEffort: workspaceProfile.thinkingOptionId,
        }
      : undefined;
    const preferredLaunch =
      requestedProvider &&
      workspaceProfile &&
      requestedProvider !== workspaceProfile.provider
        ? plannerPrimary?.provider === requestedProvider
          ? plannerPrimary
          : undefined
        : profileLaunch ?? plannerPrimary;
    const profilePreferredUsed =
      workspaceProfile !== undefined && preferredLaunch === profileLaunch;
    let launch = await resolveLaunchConfig(paseo, preferredLaunch, {
      provider: input.provider,
      model: input.model,
      thinking: input.thinking,
    });
    if (
      profilePreferredUsed &&
      workspaceProfile &&
      launch.provider !== workspaceProfile.provider &&
      !input.thinking?.trim()
    ) {
      launch = { provider: launch.provider, model: launch.model };
    }
    if (
      workspaceProfile &&
      launch.provider !== workspaceProfile.provider &&
      !requestedProvider &&
      !requestedModel
    ) {
      launch = await resolveLaunchConfig(paseo, plannerPrimary, {
        provider: input.provider,
        model: input.model,
        thinking: input.thinking,
      });
    }
    const appliedProfile =
      workspaceProfile && launch.provider === workspaceProfile.provider
        ? workspaceProfile
        : undefined;
    const providerSpec = `${launch.provider}/${launch.model}`;
    const teamName = workspaceTeam
      ? workspaceTeam.topology.name
      : selectedTeam
        ? teamKey(selectedTeam)
        : requestedTeamName;
    const defaultTeam = selectedTeam ?? teamsRead.teams[0];
    const mode =
      input.mode ??
      workspaceTeam?.topology.defaultMode ??
      defaultTeam?.defaultMode ??
      "team";
    const gate =
      input.gate ??
      workspaceTeam?.topology.defaultGate ??
      defaultTeam?.defaultGate ??
      "brief-confirm";
    let title = input.title?.trim() || "";
    if (!title) {
      let existingAgents: ReadonlyArray<ExistingCaptainLike> = [];
      if (typeof paseo.agents?.list === "function") {
        try {
          const listedAgents = await paseo.agents.list({
            filter: { workspaceId: workspace.id, includeArchived: false },
          });
          existingAgents = Array.isArray(listedAgents?.entries)
            ? (listedAgents.entries as ReadonlyArray<ExistingCaptainLike>)
            : Array.isArray(listedAgents)
              ? (listedAgents as ReadonlyArray<ExistingCaptainLike>)
              : [];
        } catch {
          existingAgents = [];
        }
      }
      title = formatCaptainSessionTitle({
        teamName,
        mode,
        workspaceId: workspace.id,
        existingAgents,
      });
    }
    const prompt = input.prompt?.trim();

    const handle = await paseo.workspaces.ref(workspace.id).agents.create({
      config: {
        provider: providerSpec,
        ...(appliedProfile?.modeId !== undefined
          ? { modeId: appliedProfile.modeId }
          : {}),
        ...(launch.thinking ? { thinkingOptionId: launch.thinking } : {}),
        ...(appliedProfile?.featureValues !== undefined
          ? { featureValues: appliedProfile.featureValues }
          : {}),
        ...(appliedProfile?.options !== undefined
          ? { options: appliedProfile.options }
          : {}),
        ...(appliedProfile?.systemPrompt !== undefined
          ? { systemPrompt: appliedProfile.systemPrompt }
          : {}),
      },
      title,
      ...(prompt ? { prompt } : {}),
      labels: {
        "orchestrator": "captain",
        ...(teamName ? { "orchestrator.team": teamName } : {}),
        "orchestrator.mode": mode,
        "orchestrator.gate": gate,
        ...(workspaceTeam
          ? { "orchestrator.teamConfigId": workspaceTeam.id }
          : {}),
      },
      metadata: {
        "orchestrator.captain": true,
        ...(teamName ? { "orchestrator.team": teamName } : {}),
        "orchestrator.mode": mode,
        "orchestrator.gate": gate,
        ...(workspaceTeam
          ? { "orchestrator.teamConfigId": workspaceTeam.id }
          : {}),
        hostId: "local",
      },
    });

    return {
      ok: true,
      agentId: handle.id,
      workspaceId: workspace.id,
      title,
      provider: launch.provider,
      model: launch.model,
      cwd: workspace.workspaceDirectory,
    };
  });

  server.handle(orchWorkspaceTeamReadRpc, async (input, context) => {
    capturing(context);
    try {
      let result: WorkspaceTeamReadResult;
      if (deps.loadWorkspaceTeam) {
        result = await deps.loadWorkspaceTeam(input.workspaceId, context.paseo);
      } else {
        const authoritative = await readWorkspaceMetadataForRpc(
          context.paseo,
          input.workspaceId,
        );
        const config = authoritative.available
          ? parseWorkspaceTeamMetadata(authoritative.metadata)
          : null;
        result = {
          config,
          revision: config ? configRevision(config) : null,
        };
      }
      return {
        workspaceId: input.workspaceId,
        config: result.config,
        revision: result.revision,
      };
    } catch (error) {
      rethrowAsRpcError(error);
    }
  });

  server.handle(orchWorkspaceTeamSaveRpc, async (input, context) => {
    capturing(context);
    try {
      const saved = deps.saveWorkspaceTeam
        ? await deps.saveWorkspaceTeam(
            input.workspaceId,
            input.config,
            context.paseo,
            input.revision,
          )
        : await saveWorkspaceTeamDirect(
            context.paseo,
            input.workspaceId,
            input.config,
            input.revision,
          );
      return {
        workspaceId: input.workspaceId,
        config: saved.config,
        revision: saved.revision,
        saved: true,
      };
    } catch (error) {
      rethrowAsRpcError(error);
    }
  });

  server.handle(orchRunsListRpc, async (input, context) => {
    capturing(context);
    const runs = await engine.listRuns();
    return {
      runs: runs
        .filter((run) => input.includeClosed === true || run.status !== "closed")
        .map(summarizeRun),
    };
  });

  server.handle(orchRunDetailRpc, async (input, context) => {
    capturing(context);
    const run = await requireRun(engine, input.runId);
    const [allComm, allEvents] = await Promise.all([
      engine.deps.store.readCommLog(input.runId).catch(() => []),
      engine.deps.store.readWalEvents(input.runId).catch(() => []),
    ]);
    const commTruncated = allComm.length > 300;
    const commLog = commTruncated ? allComm.slice(-300) : allComm;
    const sharedNotes = Object.values(run.sharedNotes ?? {}).sort(
      (a, b) => b.updatedAt - a.updatedAt,
    );
    const eventsTruncated = allEvents.length > 300;
    const events = eventsTruncated ? allEvents.slice(-300) : allEvents;
    return {
      run,
      commLog,
      commTruncated,
      totalComm: allComm.length,
      sharedNotes,
      events,
      eventsTruncated,
      totalEvents: allEvents.length,
    };
  });

  server.handle(orchRunControlRpc, async (input, context) => {
    capturing(context);
    if (input.action === "resume_captain_wake") {
      const resumed = await engine.resumeCaptainWake(input.runId, input.reason);
      if (!resumed.ok) {
        throw rpcError("ERR_NOT_FOUND", `Run "${input.runId}" not found`);
      }
      return {
        action: input.action,
        run: resumed.state ?? (await requireRun(engine, input.runId)),
      };
    }
    if (input.action !== "gc") {
      // Explicit human UI close automatically confirms disbandment.
      const toolInput =
        input.action === "close"
          ? { ...input, confirmDisband: true }
          : input;
      await callCaptainTool(engine, input.runId, "orch_run", toolInput);
      return { action: input.action, run: await requireRun(engine, input.runId) };
    }
    let targetRoot: string | null = null;
    if (input.runId !== undefined) {
      const target = await requireRun(engine, input.runId);
      if (target.status !== "closed") {
        throw rpcError(
          "ERR_INVALID_STATE",
          `Run "${input.runId}" is ${target.status}; worktree GC is only allowed for closed runs`,
        );
      }
      targetRoot = target.repoRoot;
    }
    const runs = await engine.listRuns();
    const activeRunIds = new Set(
      runs
        .filter((run) => run.status !== "closed")
        .map((run) => run.runId),
    );
    const roots = targetRoot
      ? [targetRoot]
      : [...new Set(runs.map((run) => run.repoRoot))];
    const removedPaths: string[] = [];
    const removedBranches: string[] = [];
    for (const root of roots) {
      const res = await engine.worktreesFor(root).gcStaleWorktrees(activeRunIds);
      removedPaths.push(...res.removedPaths);
      removedBranches.push(...res.removedBranches);
    }
    return { action: "gc" as const, removedPaths, removedBranches };
  });

  server.handle(orchRoleActionRpc, async (input, context) => {
    capturing(context);
    await callCaptainTool(engine, input.runId, "orch_role", input);
    return { action: input.action, run: await requireRun(engine, input.runId) };
  });

  server.handle(orchTaskActionRpc, async (input, context) => {
    capturing(context);
    await callCaptainTool(engine, input.runId, "orch_tasks", input);
    return { action: input.action, run: await requireRun(engine, input.runId) };
  });

  server.handle(orchMergeActionRpc, async (input, context) => {
    capturing(context);
    if (input.action !== "deliver") {
      await callCaptainTool(engine, input.runId, "orch_merge", input);
      return { action: input.action, run: await requireRun(engine, input.runId) };
    }
    const initialRun = await requireRun(engine, input.runId);
    const targetBranch = input.targetBranch?.trim() || initialRun.baseBranch;
    const outcome = await executeDeliverWithGate({
      engine,
      runId: input.runId,
      ...(input.targetBranch !== undefined ? { targetBranch: input.targetBranch } : {}),
      ...(input.requireClean !== undefined ? { requireClean: input.requireClean } : {}),
      ...(input.skipFullVerify !== undefined ? { skipFullVerify: input.skipFullVerify } : {}),
      ...(input.skipReason !== undefined ? { skipReason: input.skipReason } : {}),
    });
    if (!outcome.ok) {
      return {
        action: "deliver" as const,
        delivery: {
          ok: false,
          targetBranch,
          error: outcome.message,
          ...(outcome.failedSlot !== undefined ? { failedSlot: outcome.failedSlot } : {}),
          ...(outcome.warnings && outcome.warnings.length > 0
            ? { warnings: outcome.warnings }
            : {}),
        },
      };
    }
    return {
      action: "deliver" as const,
      delivery: {
        ok: true,
        targetBranch: outcome.targetBranch,
        ...(outcome.commit ? { commit: outcome.commit } : {}),
        ...(outcome.warnings.length > 0 ? { warnings: outcome.warnings } : {}),
        ...(outcome.skippedFullVerify !== undefined
          ? { skippedFullVerify: outcome.skippedFullVerify }
          : {}),
        ...(outcome.skipReason !== undefined ? { skipReason: outcome.skipReason } : {}),
      },
    };
  });

  server.handle(orchApprovalResolveRpc, async (input, context) => {
    capturing(context);
    const run = await requireRun(engine, input.runId);
    const approval = run.approvals[input.approvalId];
    if (!approval) {
      throw rpcError("ERR_NOT_FOUND", `Approval "${input.approvalId}" not found`);
    }
    if (approval.status !== "pending") {
      throw rpcError(
        "ERR_INVALID_STATE",
        `Approval "${input.approvalId}" is already ${approval.status}`,
      );
    }
    const decision = input.status;
    let toolInput: Record<string, unknown>;
    let tool = "orch_approve";
    if (approval.kind === "plan" && approval.taskId) {
      toolInput = {
        action: decision === "approved" ? "approve_plan" : "reject_plan",
        runId: input.runId,
        taskId: approval.taskId,
        approvalId: input.approvalId,
        ...(input.feedback !== undefined ? { feedback: input.feedback } : {}),
      };
    } else {
      toolInput = {
        action: decision === "approved" ? "approve_risk" : "reject_risk",
        runId: input.runId,
        approvalId: input.approvalId,
        feedback: input.feedback ?? "",
      };
    }
    await callCaptainTool(engine, input.runId, tool, toolInput);
    return {
      run: await requireRun(engine, input.runId),
      approvalId: input.approvalId,
      status: decision,
    };
  });

  server.handle(orchTeamsReadRpc, (_input, context) => {
    capturing(context);
    return readTeams();
  });

  const persistTeams = async (
    teams: TeamTopology[],
    expectedRevision?: string | null,
  ): Promise<{ teams: TeamTopology[]; revision: string }> => {
    const current = await readTeams();
    if (
      expectedRevision !== undefined &&
      expectedRevision !== current.revision
    ) {
      throw rpcError(
        "ERR_CONFLICT",
        `Teams revision conflict: expected "${expectedRevision}", current is "${current.revision}". Reload and retry.`,
      );
    }
    const next: LogicalTeamsSettings = { teams };
    await deps.onTeamsChanged?.(next);
    const revision = configRevision(next.teams);
    overlay = { ...overlay, teams: { teams: next.teams, revision, source: "settings" } };
    return { teams: next.teams, revision };
  };

  const persistRoutes = async (
    profile: HostRouteProfile,
    paseo?: PaseoApi,
    expectedRevision?: string | null,
  ): Promise<{ profile: HostRouteProfile; revision: string }> => {
    const current = await readRoutes();
    if (
      expectedRevision !== undefined &&
      expectedRevision !== current.revision
    ) {
      throw rpcError(
        "ERR_CONFLICT",
        `Routes revision conflict: expected "${expectedRevision}", current is "${current.revision}". Reload and retry.`,
      );
    }
    const next: HostRoutesSettings = profile;
    await deps.onRoutesChanged?.(next);
    const revision = configRevision(next);
    overlay = { ...overlay, routes: { profile: next, revision, source: "settings" } };

    // Sync remote host capability tags back into Paseo's native host metadata
    // (`paseo.hosts.update`) so other plugins and Paseo itself share the same tags.
    const hostsApi = (paseo ?? tryLivePaseo())?.hosts;
    if (
      hostsApi &&
      typeof hostsApi.list === "function" &&
      typeof hostsApi.update === "function" &&
      next.hosts &&
      Object.keys(next.hosts).length > 0
    ) {
      try {
        const directory = await hostsApi.list();
        for (const host of directory.hosts) {
          const candidates = [host.label?.trim(), host.serverId, host.registrationId].filter(
            (v): v is string => typeof v === "string" && v.length > 0,
          );
          const matchedKey = candidates.find((key) =>
            Object.prototype.hasOwnProperty.call(next.hosts, key),
          );
          if (!matchedKey) continue;
          const policy = next.hosts[matchedKey];
          if (!policy) continue;
          const mergedMetadata: Record<string, string> = { ...host.metadata };
          const caps = policy.capabilities
            .map((c) => c.trim())
            .filter((c) => c.length > 0);
          if (caps.length > 0) {
            mergedMetadata["capabilities"] = caps.join(",");
          } else {
            delete mergedMetadata["capabilities"];
          }
          const changed =
            (mergedMetadata["capabilities"] ?? "") !== (host.metadata["capabilities"] ?? "");
          if (changed) {
            await hostsApi.update(host.registrationId, { metadata: mergedMetadata });
          }
        }
      } catch (error) {
        // Best-effort sync to Paseo native host metadata; never fail route save.
        logWarn("host_metadata_sync_failed", "Paseo host metadata sync failed", error);
      }
    }

    return { profile: next, revision };
  };

  server.handle(orchTeamsSaveRpc, async (input, context) => {
    capturing(context);
    const saved = await withConfigWriteLock(() =>
      persistTeams(input.teams, input.revision),
    );
    return { teams: saved.teams, saved: true, revision: saved.revision };
  });

  server.handle(orchTeamsRenameRpc, async (input, context) => {
    capturing(context);
    return withConfigWriteLock(async () => {
      const current = await readTeams();
      if (current.source === "defaults") {
        throw rpcError(
          "ERR_PERMISSION_DENIED",
          "Built-in default team templates are read-only and cannot be renamed.",
        );
      }
      const validation = validateTeamName(input.name);
      if (!validation.ok) {
        throw rpcError("ERR_CONTRACT_VIOLATION", validation.message);
      }
      const nextName = validation.name;
      const target = current.teams.find(
        (team) => teamKey(team) === input.teamId || team.name === input.teamId,
      );
      if (!target) {
        throw rpcError(
          "ERR_NOT_FOUND",
          `Team template "${input.teamId}" was not found.`,
        );
      }
      if (nextName === target.name) {
        return {
          teams: current.teams,
          revision: current.revision ?? configRevision(current.teams),
          renamed: false,
        };
      }
      const conflict = current.teams.some(
        (team) =>
          team !== target &&
          (team.name === nextName || teamKey(team) === nextName),
      );
      if (conflict) {
        throw rpcError(
          "ERR_CONFLICT",
          `Team template name "${nextName}" already exists.`,
        );
      }
      const stableKey = teamKey(target);
      const nextTeams = current.teams.map((team) =>
        team === target ? { ...team, id: stableKey, name: nextName } : team,
      );
      const saved = await persistTeams(nextTeams, input.revision);
      return {
        teams: saved.teams,
        revision: saved.revision,
        renamed: true,
      };
    });
  });

  const loadAuthoritativeCatalog = async (
    paseo: PaseoApi | undefined,
  ): Promise<{ hosts: HostInfo[]; providers: ProviderCatalogEntry[] }> => {
    const [hosts, driverProviders, snapshot] = await Promise.all([
      engine.deps.driver.listHosts().catch(() => [] as HostInfo[]),
      engine.deps.driver.listProviders().catch(() => [] as ProviderCatalogEntry[]),
      readProviderSnapshot(paseo),
    ]);
    // Preserve driver.listProviders() entries verbatim so authoritative
    // capabilities.supportsReadOnlySandbox is never overwritten by LaunchCandidate.
    const merged: ProviderCatalogEntry[] = driverProviders.map((entry) => ({
      ...entry,
      models: entry.models.map((m) => ({ ...m })),
      capabilities: { ...entry.capabilities },
    }));
    for (const candidate of snapshot.candidates) {
      if (
        merged.some(
          (entry) =>
            entry.hostId === "local" && entry.provider === candidate.provider,
        )
      ) {
        continue;
      }
      merged.push({
        hostId: "local",
        provider: candidate.provider,
        ready: candidate.ready,
        models: candidate.models.map((m) => ({
          id: m.id,
          label: m.label ?? m.id,
        })),
        capabilities: {
          supportsReasoningEffort:
            candidate.capabilities?.supportsReasoningEffort ?? true,
          supportsToolPolicies: true,
          supportsMcpServers: true,
          supportsAppendSystemPrompt: true,
        },
      });
    }
    return { hosts, providers: merged };
  };

  const withAgentAssistLock = async <T>(
    agentId: string,
    run: () => Promise<T>,
  ): Promise<T> => {
    if (!agentId) return run();
    const previous = assistLocks.get(agentId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    assistLocks.set(agentId, tail);
    await previous;
    try {
      return await run();
    } finally {
      release();
      if (assistLocks.get(agentId) === tail) assistLocks.delete(agentId);
    }
  };

  server.handle(orchTeamsAssistRpc, async (input, context) => {
    capturing(context);
    const paseo = context.paseo;
    const effectiveMode: OrchTeamsAssistMode = input.recipeId
      ? "patch"
      : (input.mode ?? "full");

    // Pure-function recipe path: NEVER create or reuse a Designer agent; return diff synchronously.
    if (input.recipeId) {
      const createdAt = nowMs();
      const jobId = `assist-${randomUUID()}`;
      const [beforeTeamsRead, beforeRoutesRead, catalog] = await Promise.all([
        readTeams(),
        readRoutes(),
        loadAuthoritativeCatalog(paseo),
      ]);
      const recipeRes = buildRecipePatchOps(input.recipeId, {
        teams: beforeTeamsRead.teams,
        profile: beforeRoutesRead.profile,
        providers: toRecipeProviders(
          catalog.providers,
          catalog.hosts,
          beforeRoutesRead.profile,
          beforeTeamsRead.teams,
          input.teamName,
          input.recipeId,
        ),
        ...(input.teamName ? { teamName: input.teamName } : {}),
      });

      let validation: DryRunValidation;
      let patchOps: ConfigPatchOp[] = recipeRes.ops;
      let diffSummary: SemanticDiffEntry[] = [];
      let candidateTeams: TeamTopology[] | undefined;
      let candidateProfile: HostRouteProfile | undefined;

      if (recipeRes.errors.length > 0 || recipeRes.ops.length === 0) {
        validation = {
          ok: false,
          errors:
            recipeRes.errors.length > 0
              ? recipeRes.errors
              : [`Recipe "${input.recipeId}" produced no applicable patch operations.`],
          warnings: recipeRes.warnings,
          attempts: 1,
        };
      } else {
        const dryRun = await runConfigAssistDryRun({
          baseTeams: beforeTeamsRead.teams,
          baseProfile: beforeRoutesRead.profile,
          providers: catalog.providers,
          hosts: catalog.hosts,
          allowRetry: false,
          generatePatchOps: async () => recipeRes.ops,
        });
        patchOps = dryRun.patchOps;
        diffSummary = dryRun.diffSummary;
        candidateTeams = dryRun.candidateTeams;
        candidateProfile = dryRun.candidateProfile;
        validation = {
          ...dryRun.validation,
          warnings: [
            ...new Set([
              ...recipeRes.warnings,
              ...dryRun.validation.warnings,
            ]),
          ],
        };
      }

      const completedAt = nowMs();
      const reply = validation.ok
        ? `Prepared preview for recipe "${input.recipeId}" (${diffSummary.length} change(s)). Review and apply to save.`
        : `Recipe "${input.recipeId}" validation failed: ${validation.errors.join("; ")}`;

      const job: AssistJobRecord = {
        jobId,
        status: "completed",
        turnStatus: "completed",
        mode: "patch",
        patchOps,
        diffSummary,
        validation,
        requiresApply: validation.ok,
        ...(candidateTeams !== undefined ? { candidateTeams } : {}),
        ...(candidateProfile !== undefined ? { candidateProfile } : {}),
        baseTeamsRevision: beforeTeamsRead.revision,
        baseRoutesRevision: beforeRoutesRead.revision,
        teamsRevision:
          normalizeClientRevision(input.teamsRevision) ??
          beforeTeamsRead.revision,
        routesRevision:
          normalizeClientRevision(input.routesRevision) ??
          beforeRoutesRead.revision,
        reply,
        updated: false,
        createdAt,
        updatedAt: completedAt,
        completedAt,
        done: Promise.resolve(),
      };
      assistJobs.set(jobId, job);
      pruneAssistJobs(completedAt);
      return toAssistOutput(job);
    }

    const rawMessage = input.message?.trim() ?? "";
    if (!rawMessage) {
      throw rpcError(
        "ERR_INVALID_INPUT",
        "message is required when recipeId is omitted",
      );
    }

    if (!paseo?.workspaces || typeof paseo.workspaces.list !== "function") {
      throw rpcError("ERR_UNAVAILABLE", "Paseo workspace API is unavailable on this host");
    }
    if (!paseo.agents || typeof paseo.agents.ref !== "function") {
      throw rpcError(
        "ERR_UNAVAILABLE",
        "Paseo agent API is unavailable on this host",
      );
    }
    const requestedAgentId = input.agentId?.trim() || "";
    const listed = await paseo.workspaces.list();
    const activeWorkspaces = (listed.entries ?? []).filter(
      (ws) => !ws.archivingAt,
    );
    const workspace = input.workspaceId
      ? activeWorkspaces.find((ws) => ws.id === input.workspaceId)
      : activeWorkspaces[0];
    if (!workspace) {
      throw rpcError(
        "ERR_NOT_FOUND",
        "No active workspace found on this host; create a workspace first",
      );
    }

    const baseUserText = input.teamName
      ? `[当前选中团队: ${input.teamName}]\n${rawMessage}`
      : rawMessage;

    let agentId = requestedAgentId;
    if (agentId) {
      const handle = paseo.agents.ref(agentId);
      const snap = await readFreshAgentSnapshot(
        handle as Parameters<typeof readFreshAgentSnapshot>[0],
        agentId,
        effectiveMode === "patch",
      );
      if (!snap || snap.status === "closed" || snap.archivedAt) {
        throw rpcError(
          "ERR_INVALID_STATE",
          `Designer agent "${agentId}" is not available for reuse; refusing to create a second Designer`,
        );
      }
      if (effectiveMode === "patch") {
        if (isAgentSnapshotBusy(snap) || activePatchTurns.has(agentId)) {
          throw rpcError(
            "ERR_INVALID_STATE",
            `Designer agent "${agentId}" is busy (status="${snap.status}", activeTurn=${snap.activeTurn != null}) or has an unsettled patch-mode turn; refusing to queue a patch turn behind an active turn.`,
          );
        }
      }
    } else {
      const routesRead = await readRoutes();
      const designerTier =
        routesRead.profile.tiers["architect-brain"] ??
        routesRead.profile.tiers["planner-fast"] ??
        Object.values(routesRead.profile.tiers)[0];
      const launch = await resolveLaunchConfig(paseo, designerTier?.primary, {});
      const handle = await paseo.workspaces.ref(workspace.id).agents.create({
        config: {
          provider: `${launch.provider}/${launch.model}`,
          ...(launch.thinking ? { thinkingOptionId: launch.thinking } : {}),
        },
        title: "Orchestrator Team Designer",
        labels: {
          "orchestrator": "team-designer",
        },
        metadata: {
          "orchestrator.team-designer": true,
          hostId: "local",
        },
      });
      agentId = handle.id;
    }

    const createdAt = nowMs();
    const jobId = `assist-${randomUUID()}`;
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    const job: AssistJobRecord = {
      jobId,
      status: "running",
      agentId,
      workspaceId: workspace.id,
      mode: effectiveMode,
      createdAt,
      updatedAt: createdAt,
      done,
    };
    assistJobs.set(jobId, job);
    pruneAssistJobs(createdAt);

    const runBackground = async (): Promise<void> => {
      try {
        await withAgentAssistLock(agentId, async () => {
          const getBackgroundPaseo = (): PaseoApi => tryLivePaseo() ?? paseo;
          const beforeTeamsRead = await readTeams();
          const beforeRoutesRead = await readRoutes();
          const bgPaseo = getBackgroundPaseo();
          const handle = bgPaseo.agents.ref(agentId);
          if (requestedAgentId) {
            const snap = await readFreshAgentSnapshot(
              handle as Parameters<typeof readFreshAgentSnapshot>[0],
              agentId,
              effectiveMode === "patch",
            );
            if (!snap || snap.status === "closed" || snap.archivedAt) {
              throw rpcError(
                "ERR_INVALID_STATE",
                `Designer agent "${agentId}" is not available for reuse; refusing to create a second Designer`,
              );
            }
            if (effectiveMode === "patch") {
              if (
                isAgentSnapshotBusy(snap) ||
                activePatchTurns.has(agentId)
              ) {
                throw rpcError(
                  "ERR_INVALID_STATE",
                  `Designer agent "${agentId}" is busy (status="${snap.status}", activeTurn=${snap.activeTurn != null}) or has an unsettled patch-mode turn; refusing to queue a patch turn behind an active turn.`,
                );
              }
            }
          }

          if (effectiveMode === "patch") {
            const catalog = await loadAuthoritativeCatalog(bgPaseo);
            const turnMeta: {
              lastTurnStatus: OrchTeamsAssistTurnStatus;
              lastReply: string;
              abortedTurnStatus: OrchTeamsAssistTurnStatus | null;
            } = {
              lastTurnStatus: "completed",
              lastReply: "",
              abortedTurnStatus: null,
            };

            const dryRun = await runConfigAssistDryRun({
              baseTeams: beforeTeamsRead.teams,
              baseProfile: beforeRoutesRead.profile,
              providers: catalog.providers,
              hosts: catalog.hosts,
              allowRetry: true,
              generatePatchOps: async ({ attempt, previousErrors }) => {
                if (turnMeta.abortedTurnStatus !== null) {
                  throw new ConfigAssistAbortError(
                    `Patch turn aborted (${turnMeta.abortedTurnStatus})`,
                    turnMeta.abortedTurnStatus,
                  );
                }
                const slot: PatchDraftSlot = { ops: null, expired: false };
                activePatchTurns.set(agentId, slot);
                try {
                  const turnPaseo = getBackgroundPaseo();
                  const turnHandle = turnPaseo.agents.ref(agentId);
                  const cursor = await captureTimelineCursor(turnPaseo, agentId);
                  const prompt =
                    attempt === 0
                      ? [
                          "[PATCH MODE] Do NOT call `orch_config_save` (it is blocked in patch mode).",
                          "Call `orch_config_propose_patch` with `{ ops, rationale }` to propose typed changes into the in-memory preview draft.",
                          "",
                          baseUserText,
                        ].join("\n")
                      : [
                          "[PATCH MODE RETRY] Your previous patch failed dry-run validation:",
                          ...(previousErrors ?? []).map((err) => `- ${err}`),
                          "Fix these errors and call `orch_config_propose_patch` again. Do NOT call `orch_config_save`.",
                        ].join("\n");
                  const waitPromise = deps.waitForTurn
                    ? deps.waitForTurn(agentId, ASSIST_TURN_TIMEOUT_MS)
                    : Promise.resolve("timeout" as const);
                  void waitPromise.catch(() => undefined);
                  try {
                    await turnHandle.send(prompt, { activeTurnBehavior: "queue" });
                  } catch (error) {
                    turnMeta.lastTurnStatus = "failed";
                    turnMeta.abortedTurnStatus = "failed";
                    throw new ConfigAssistAbortError(
                      `Failed to queue message to Designer agent "${agentId}": ${errorText(error)}`,
                      "failed",
                    );
                  }
                  const turnStatus = await waitPromise;
                  turnMeta.lastTurnStatus = turnStatus;
                  if (turnStatus === "timeout") {
                    // Keep the patch-save guard armed (marked expired so late propose_patch is rejected
                    // while orch_config_save stays hard-blocked) until agent.turn.after / close / archive settles.
                    slot.expired = true;
                    await tryCancelAgentTurn(turnHandle);
                  }
                  turnMeta.lastReply = await readReplyAfterCursor(
                    getBackgroundPaseo(),
                    agentId,
                    cursor,
                    turnStatus,
                  );
                  if (turnStatus !== "completed") {
                    turnMeta.abortedTurnStatus = turnStatus;
                    throw new ConfigAssistAbortError(
                      `Designer turn ended with status "${turnStatus}"`,
                      turnStatus,
                    );
                  }
                  if (slot.ops === null) {
                    throw new Error(
                      "Designer did not call orch_config_propose_patch during patch-mode turn",
                    );
                  }
                  return slot.ops;
                } finally {
                  if (!slot.expired && activePatchTurns.get(agentId) === slot) {
                    activePatchTurns.delete(agentId);
                  }
                }
              },
            });

            if (disposed) return;
            const completedAt = nowMs();
            const finalStatus: OrchTeamsAssistTurnStatus =
              turnMeta.abortedTurnStatus ?? turnMeta.lastTurnStatus;
            const patchValid = finalStatus === "completed" && dryRun.validation.ok;
            let replyText = turnMeta.lastReply;
            if (!replyText) {
              if (finalStatus === "timeout") {
                replyText =
                  "Designer turn timed out; open the session to check progress before retrying.";
              } else if (finalStatus === "failed") {
                replyText =
                  "Designer turn failed; open the session to inspect errors.";
              } else if (finalStatus === "canceled") {
                replyText = "Designer turn was canceled.";
              } else if (patchValid) {
                replyText = `Prepared preview (${dryRun.diffSummary.length} change(s)). Review and apply to save.`;
              } else {
                replyText = `Patch validation failed: ${dryRun.validation.errors.join("; ")}`;
              }
            }

            job.status = finalStatus;
            job.turnStatus = finalStatus;
            job.mode = "patch";
            job.patchOps = dryRun.patchOps;
            job.diffSummary = dryRun.diffSummary;
            job.validation = dryRun.validation;
            job.requiresApply = patchValid;
            if (dryRun.candidateTeams !== undefined) {
              job.candidateTeams = dryRun.candidateTeams;
            }
            if (dryRun.candidateProfile !== undefined) {
              job.candidateProfile = dryRun.candidateProfile;
            }
            job.baseTeamsRevision = beforeTeamsRead.revision;
            job.baseRoutesRevision = beforeRoutesRead.revision;
            job.teamsRevision =
              normalizeClientRevision(input.teamsRevision) ??
              beforeTeamsRead.revision;
            job.routesRevision =
              normalizeClientRevision(input.routesRevision) ??
              beforeRoutesRead.revision;
            job.reply = replyText;
            job.updated = false;
            job.updatedAt = completedAt;
            job.completedAt = completedAt;
            if (assistJobs.has(jobId)) {
              assistJobs.delete(jobId);
              assistJobs.set(jobId, job);
            }
            pruneAssistJobs(completedAt);
            return;
          }

          const cursor = await captureTimelineCursor(bgPaseo, agentId);
          const waitPromise = deps.waitForTurn
            ? deps.waitForTurn(agentId, ASSIST_TURN_TIMEOUT_MS)
            : Promise.resolve("timeout" as const);
          // Prevent unhandled rejections if send() fails before we await waitPromise.
          void waitPromise.catch(() => undefined);
          try {
            await handle.send(baseUserText, { activeTurnBehavior: "queue" });
          } catch (error) {
            throw rpcError(
              "ERR_INTERNAL",
              `Failed to queue message to Designer agent "${agentId}": ${errorText(error)}`,
            );
          }

          const turnStatus = await waitPromise;
          const reply = await readReplyAfterCursor(
            getBackgroundPaseo(),
            agentId,
            cursor,
            turnStatus,
          );
          const afterTeamsRead = await readTeams();
          const afterRoutesRead = await readRoutes();
          const updated =
            beforeTeamsRead.revision !== afterTeamsRead.revision ||
            beforeRoutesRead.revision !== afterRoutesRead.revision ||
            JSON.stringify(afterTeamsRead.teams) !==
              JSON.stringify(beforeTeamsRead.teams) ||
            JSON.stringify(afterRoutesRead.profile) !==
              JSON.stringify(beforeRoutesRead.profile);

          let replyText = reply;
          if (!replyText) {
            if (turnStatus === "timeout") {
              replyText =
                "Designer turn timed out; open the session to check progress before retrying.";
            } else if (turnStatus === "failed") {
              replyText =
                "Designer turn failed; open the session to inspect errors.";
            } else if (turnStatus === "canceled") {
              replyText = "Designer turn was canceled.";
            } else {
              replyText = updated
                ? "Updated and saved team and route configuration."
                : "Agent is processing in background; open the session for live progress.";
            }
          }

          if (disposed) return;
          const completedAt = nowMs();
          job.status = turnStatus;
          job.turnStatus = turnStatus;
          job.mode = "full";
          job.reply = replyText;
          job.teams = afterTeamsRead.teams;
          job.profile = afterRoutesRead.profile;
          job.updated = updated;
          job.updatedAt = completedAt;
          job.completedAt = completedAt;
          if (assistJobs.has(jobId)) {
            assistJobs.delete(jobId);
            assistJobs.set(jobId, job);
          }
          pruneAssistJobs(completedAt);
        });
      } catch (error) {
        if (disposed) return;
        const completedAt = nowMs();
        const message = errorText(error);
        logWarn("teams_assist_job_failed", `Designer assist job ${jobId} failed`, error);
        job.status = "failed";
        job.turnStatus = "failed";
        job.error = message;
        job.reply = `Designer turn failed: ${message}`;
        job.updated = false;
        job.updatedAt = completedAt;
        job.completedAt = completedAt;
        if (assistJobs.has(jobId)) {
          assistJobs.delete(jobId);
          assistJobs.set(jobId, job);
        }
        pruneAssistJobs(completedAt);
      } finally {
        resolveDone();
      }
    };

    void runBackground();

    const effectiveWaitMs =
      input.async === true
        ? 0
        : Math.min(Math.max(0, input.waitMs ?? 0), MAX_ASSIST_FAST_WAIT_MS);
    if (effectiveWaitMs > 0) {
      let timer: ReturnType<typeof setTimeout> | null = null;
      await Promise.race([
        done,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, effectiveWaitMs);
        }),
      ]).finally(() => {
        if (timer !== null) clearTimeout(timer);
      });
    }

    return toAssistOutput(job);
  });

  server.handle(orchTeamsAssistStatusRpc, (input, context) => {
    capturing(context);
    pruneAssistJobs();
    const job = assistJobs.get(input.jobId);
    if (!job) {
      throw rpcError(
        "ERR_NOT_FOUND",
        `Designer assist job "${input.jobId}" not found or expired`,
      );
    }
    return toAssistOutput(job);
  });

  server.handle(
    orchTeamsAssistApplyRpc,
    async (input, context): Promise<OrchTeamsAssistApplyOutput> => {
      capturing(context);
      pruneAssistJobs();
      const job = assistJobs.get(input.jobId);
      if (!job) {
        throw rpcError(
          "ERR_NOT_FOUND",
          `Designer assist job "${input.jobId}" not found or expired`,
        );
      }
      if (job.status === "running") {
        throw rpcError(
          "ERR_INVALID_STATE",
          `Designer assist job "${input.jobId}" is still running`,
        );
      }
      if (
        job.mode !== "patch" ||
        job.validation?.ok !== true ||
        !job.candidateTeams ||
        !job.candidateProfile
      ) {
        throw rpcError(
          "ERR_CONTRACT_VIOLATION",
          `Designer assist job "${input.jobId}" cannot be applied (validation did not pass or no candidate config exists)`,
        );
      }

      const candidateTeams = job.candidateTeams;
      const candidateProfile = job.candidateProfile;

      return await withConfigWriteLock(async () => {
        // Re-check requiresApply and immutable base revisions atomically under the serial write lock.
        if (job.requiresApply !== true) {
          throw rpcError(
            "ERR_INVALID_STATE",
            `Designer assist job "${input.jobId}" has already been applied or does not require apply`,
          );
        }

        const [currentTeams, currentRoutes] = await Promise.all([
          readTeams(),
          readRoutes(),
        ]);

        const baseTeamsRev = job.baseTeamsRevision ?? job.teamsRevision;
        const baseRoutesRev = job.baseRoutesRevision ?? job.routesRevision;
        if (
          baseTeamsRev !== undefined &&
          baseTeamsRev !== currentTeams.revision
        ) {
          throw rpcError(
            "ERR_CONFLICT",
            `Teams base revision conflict: expected "${baseTeamsRev}", current is "${currentTeams.revision}". Reload and regenerate preview.`,
          );
        }
        if (
          baseRoutesRev !== undefined &&
          baseRoutesRev !== currentRoutes.revision
        ) {
          throw rpcError(
            "ERR_CONFLICT",
            `Routes base revision conflict: expected "${baseRoutesRev}", current is "${currentRoutes.revision}". Reload and regenerate preview.`,
          );
        }

        const explicitTeamsRev = normalizeClientRevision(input.teamsRevision);
        if (
          explicitTeamsRev !== undefined &&
          explicitTeamsRev !== currentTeams.revision
        ) {
          throw rpcError(
            "ERR_CONFLICT",
            `Teams revision conflict: expected "${explicitTeamsRev}", current is "${currentTeams.revision}". Reload and retry.`,
          );
        }
        const explicitRoutesRev = normalizeClientRevision(input.routesRevision);
        if (
          explicitRoutesRev !== undefined &&
          explicitRoutesRev !== currentRoutes.revision
        ) {
          throw rpcError(
            "ERR_CONFLICT",
            `Routes revision conflict: expected "${explicitRoutesRev}", current is "${currentRoutes.revision}". Reload and retry.`,
          );
        }

        const prevOverlay = overlay;
        const teamsNext: LogicalTeamsSettings = { teams: candidateTeams };
        const routesNext: HostRoutesSettings = candidateProfile;
        await deps.onTeamsChanged?.(teamsNext);
        try {
          await deps.onRoutesChanged?.(routesNext);
        } catch (error) {
          // Best-effort rollback so both configs stay consistent on write error.
          await Promise.resolve(
            deps.onTeamsChanged?.({ teams: currentTeams.teams }),
          ).catch(() => undefined);
          overlay = prevOverlay;
          throw error;
        }

        const teamsRevision = configRevision(teamsNext.teams);
        const routesRevision = configRevision(routesNext);
        overlay = {
          ...overlay,
          teams: {
            teams: teamsNext.teams,
            revision: teamsRevision,
            source: "settings",
          },
          routes: {
            profile: routesNext,
            revision: routesRevision,
            source: "settings",
          },
        };
        // Mark job consumed; do NOT overwrite immutable baseTeamsRevision / baseRoutesRevision.
        job.requiresApply = false;
        job.teams = teamsNext.teams;
        job.profile = routesNext;
        job.updated = true;
        job.updatedAt = nowMs();

        // Best-effort sync host capabilities metadata to Paseo after both writes succeed.
        const hostsApi = (context.paseo ?? tryLivePaseo())?.hosts;
        if (
          hostsApi &&
          typeof hostsApi.list === "function" &&
          typeof hostsApi.update === "function" &&
          routesNext.hosts &&
          Object.keys(routesNext.hosts).length > 0
        ) {
          try {
            const directory = await hostsApi.list();
            for (const host of directory.hosts) {
              const candidates = [
                host.label?.trim(),
                host.serverId,
                host.registrationId,
              ].filter((v): v is string => typeof v === "string" && v.length > 0);
              const matchedKey = candidates.find((key) =>
                Object.prototype.hasOwnProperty.call(routesNext.hosts, key),
              );
              if (!matchedKey) continue;
              const policy = routesNext.hosts[matchedKey];
              if (!policy) continue;
              const mergedMetadata: Record<string, string> = { ...host.metadata };
              const caps = policy.capabilities
                .map((c) => c.trim())
                .filter((c) => c.length > 0);
              if (caps.length > 0) {
                mergedMetadata["capabilities"] = caps.join(",");
              } else {
                delete mergedMetadata["capabilities"];
              }
              const changed =
                (mergedMetadata["capabilities"] ?? "") !==
                (host.metadata["capabilities"] ?? "");
              if (changed) {
                await hostsApi.update(host.registrationId, {
                  metadata: mergedMetadata,
                });
              }
            }
          } catch (error) {
            logWarn(
              "host_metadata_sync_failed",
              "Paseo host metadata sync failed",
              error,
            );
          }
        }

        return {
          ok: true,
          saved: true,
          teams: teamsNext.teams,
          profile: routesNext,
          teamsRevision,
          routesRevision,
        };
      });
    },
  );

  server.handle(orchRoutesReadRpc, (_input, context) => {
    capturing(context);
    return readRoutes();
  });

  server.handle(orchRoutesSaveRpc, async (input, context) => {
    capturing(context);
    const saved = await withConfigWriteLock(() =>
      persistRoutes(input.profile, context.paseo, input.revision),
    );
    return { profile: saved.profile, saved: true, revision: saved.revision };
  });

  server.handle(orchNoteReadRpc, async (input, context) => {
    capturing(context);
    const run = await requireRun(engine, input.runId);
    const meta = run.sharedNotes[input.key];
    if (!meta) {
      throw rpcError("ERR_NOT_FOUND", `Shared note "${input.key}" not found in run "${input.runId}"`);
    }
    const body = await engine.deps.store.readSharedNote(input.runId, input.key);
    if (body === null) {
      throw rpcError("ERR_NOT_FOUND", `Shared note body for "${input.key}" not found in run "${input.runId}"`);
    }
    return { meta, body };
  });

  server.handle(orchLogsListRpc, (input, context) => {
    capturing(context);
    if (!deps.logStore) {
      return {
        entries: [],
        total: 0,
        bufferSize: 0,
        logFilePath: "(unavailable)",
        minLevel: "info" as const,
      };
    }
    return deps.logStore.query({
      ...(input.level !== undefined ? { level: input.level } : {}),
      ...(input.scope !== undefined ? { scope: input.scope } : {}),
      ...(input.runId !== undefined ? { runId: input.runId } : {}),
      ...(input.search !== undefined ? { search: input.search } : {}),
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
    });
  });

  server.handle(orchLogsClearRpc, (_input, context) => {
    capturing(context);
    if (!deps.logStore) {
      return { cleared: 0, logFilePath: "(unavailable)" };
    }
    const result = deps.logStore.clear();
    logger.info("rpc", "logs_cleared", `Cleared ${result.cleared} buffered log entries`, {
      details: { cleared: result.cleared, logFilePath: result.logFilePath },
    });
    return result;
  });

  server.handle(orchRunEventsSubscription, (input, context) => {
    capturing(context);
    const { push, signal } = context;
    if (signal.aborted) return () => undefined;
    const unsubscribe = engine.subscribe(input.runId, (event) => {
      if (signal.aborted) return;
      void Promise.resolve(push(event)).catch(() => undefined);
    });
    let active = true;
    const cleanup = (): void => {
      if (!active) return;
      active = false;
      unsubscribe();
      signal.removeEventListener("abort", cleanup);
    };
    signal.addEventListener("abort", cleanup, { once: true });
    return cleanup;
  });

  return {
    readTeams,
    readRoutes,
    saveTeams: async (teams) =>
      (await withConfigWriteLock(() => persistTeams(teams))).teams,
    saveRoutes: async (profile, paseo) =>
      (await withConfigWriteLock(() => persistRoutes(profile, paseo))).profile,
    isPatchTurnActive,
    proposePatch,
    settlePatchTurn,
    dispose: () => {
      disposed = true;
      assistJobs.clear();
      activePatchTurns.clear();
      for (const cleanup of subscriptionCleanups.splice(0)) {
        try {
          cleanup();
        } catch (error) {
          logWarn("settings_cleanup_failed", "settings cleanup failed", error);
        }
      }
    },
  };
}
