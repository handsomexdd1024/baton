import { createHash, randomBytes, randomUUID } from "node:crypto";
import type {
  PluginServerContext,
  PluginSettings,
} from "@getpaseo/plugin/server";
import {
  buildRecipePatchOps,
  discoverSkills,
  isLiveLease,
  resolveLaunchEnabledRoles,
  toPublicSkillSummary,
  type OrchestratorLogStore,
  type OrchestratorLogger,
  type PublicSkillSummary,
  type RecipeProviderCatalogEntry,
} from "@baton/core";
import {
  isTerminalRunStatus,
  resolveEffectiveReviewPolicy,
  teamDisplayName,
  teamKey,
  TeamTopologySaveInputSchema,
  TeamTopologySchema,
  validateReviewPolicyForTopology,
  validateTeamName,
  type ConfigPatchOp,
  type ConfigProposePatchInput,
  type DryRunValidation,
  type OrchEvent,
  type ReviewPolicy,
  type RunState,
  type SemanticDiffEntry,
  type TeamTopology,
  type ToolCallResult,
  type WorkspaceRoleSkills,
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
  DEFAULT_LOGICAL_TEAMS,
  TeamsSettingsSchema,
  parseWorkspaceReviewPolicyOverridesMetadata,
  parseWorkspaceTeamMetadata,
  WORKSPACE_REVIEW_POLICY_OVERRIDES_METADATA_KEY,
  WORKSPACE_ROLE_SKILL_OVERRIDES_METADATA_KEY,
  WORKSPACE_TEAM_METADATA_KEY,
  type TeamsSettings,
  type WorkspaceReviewPolicyOverrides,
  type WorkspaceRoleSkillOverrides,
  type WorkspaceTeamReadResult,
  type WorkspaceTeamSaveResult,
} from "../shared/settings.js";
import {
  mergeWorkspaceRoleSkillOverrides,
  normalizeWorkspaceRoleSkills,
  readWorkspaceRoleSkillOverridesMetadata,
  writeWorkspaceRoleSkillOverridesMetadata,
  type WorkspaceRoleSkillMetadataHandle,
} from "./workspace-teams.js";
import {
  deriveStaticFinalReviewStatus,
  type DiscoveredSkillSummary,
} from "../shared/ui-contracts.js";
import {
  CAPTAIN_ENABLED_ROLES_METADATA_KEY,
  CatalogProfileSchema,
  orchApprovalResolveRpc,
  orchCaptainCreateRpc,
  orchCatalogRpc,
  orchLogsClearRpc,
  orchLogsListRpc,
  orchMergeActionRpc,
  orchNoteReadRpc,
  orchRunControlRpc,
  orchRunDetailRpc,
  orchRunEventsSubscription,
  orchRunsListRpc,
  orchSkillsListRpc,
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
  type DiscoveredSkill as RpcDiscoveredSkill,
  type OrchTeamsAssistApplyOutput,
  type OrchTeamsAssistMode,
  type OrchTeamsAssistOutput,
  type OrchTeamsAssistStatus,
  type OrchTeamsAssistTurnStatus,
  type TeamsMigrationStatus,
} from "../shared/rpc.js";
import { capturing, tryLivePaseo, type PaseoApi } from "./live-paseo.js";
import {
  nativeProfileLaunchConfig,
  readNativeAgentProfile,
  type NativeAgentConfig,
} from "./native-profiles.js";
import {
  buildThinkingCatalogFromSnapshot,
  sanitizeThinkingOption,
  type ThinkingCatalog,
} from "./thinking-options.js";

type TeamsRead = {
  teams: TeamTopology[];
  revision: string | null;
  source: "settings" | "defaults";
  migrationStatus?: TeamsMigrationStatus;
};
type SettingsOverlay = { teams?: TeamsRead };

export interface OrchestratorRpcDeps {
  engine: OrchestratorEngine;
  /** Optional structured logger for RPC diagnostics. */
  logger?: OrchestratorLogger;
  /** Default repository root used when a request omits `workspaceId`. */
  defaultRepoRoot?: string;
  /** Optional readable ring-buffer log store backing `orch.logs.list` / `orch.logs.clear`. */
  logStore?: OrchestratorLogStore;
  /**
   * Handle returned by `server.registerSettings(teamsSettings)` in
   * `index.server.ts`. It is a read-only Paseo host settings document; saves
   * are kept in the plugin session overlay until a host settings write API is
   * available.
   */
  teamsSettings?: PluginSettings<typeof TeamsSettingsSchema>;
  /** Optional hooks so the engine/integrator can react to accepted saves. */
  loadSavedTeams?: () => Promise<TeamTopology[] | null>;
  /** Read native profiles on the requested host (undefined means all registered hosts). */
  listNativeProfiles?: (hostId?: string) => Promise<CatalogProfile[]>;
  onTeamsChanged?: (settings: TeamsSettings) => void | Promise<void>;
  /**
   * Optional synchronous disk-backed migration status; attached as-is to
   * `orch.teams.read` responses (never copied into save/rename results).
   */
  getTeamsMigrationStatus?: () => TeamsMigrationStatus;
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
  /** Read the current flat logical-team catalog (host setting, then session overlay). */
  readTeams(): Promise<TeamsRead>;
  /** Save flat logical teams (used by both UI RPC and Team Designer agent tool). */
  saveTeams(teams: TeamTopology[]): Promise<TeamTopology[]>;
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
 * Build a compact, tab-distinguishable Conductor session title with tier and
 * sequence placed before the team name so Paseo's ~16-17 char tab truncation
 * window keeps them visible:
 * - Single session: `Conductor <L1|L2|L3> · <teamId>` (or `Conductor <L1|L2|L3>`)
 * - Duplicate active/standby Conductor for the same team in the workspace (or
 *   when the base title is already taken): `Conductor <L1|L2|L3> #<n> · <teamId>`
 * Legacy `Captain ...` titles are recognized and normalized during dedup scans.
 */
export function formatCaptainSessionTitle(input: {
  readonly teamName?: string;
  readonly teamAliases?: readonly string[];
  readonly mode: string;
  readonly workspaceId?: string;
  readonly existingAgents?: ReadonlyArray<ExistingCaptainLike>;
}): string {
  const tierCode = CAPTAIN_TIER_CODES[input.mode] ?? "L3";
  const team = input.teamName?.trim() || "";
  const teamAliases = new Set(
    [team, ...(input.teamAliases ?? [])]
      .map((alias) => (typeof alias === "string" ? alias.trim() : ""))
      .filter((alias) => alias.length > 0),
  );
  const targetWorkspaceId =
    typeof input.workspaceId === "string" ? input.workspaceId.trim() : "";
  const formatWithSeq = (seq?: number) => {
    const head =
      seq !== undefined ? `Conductor ${tierCode} #${seq}` : `Conductor ${tierCode}`;
    return team ? `${head} · ${team}` : head;
  };
  const base = formatWithSeq();

  const normalizeTitle = (rawTitle: string): string | null => {
    const trimmed = rawTitle.trim();
    if (trimmed.startsWith("Captain ")) {
      return `Conductor ${trimmed.slice("Captain ".length)}`;
    }
    if (trimmed.startsWith("Conductor ")) return trimmed;
    return null;
  };
  const teamFromTitle = (normalized: string): string => {
    const marker = normalized.lastIndexOf(" · ");
    return marker >= 0 ? normalized.slice(marker + 3).trim() : "";
  };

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
    const rawTitle =
      typeof candidate.title === "string" ? candidate.title.trim() : "";
    const normalizedTitle = rawTitle ? normalizeTitle(rawTitle) : null;
    const isCaptainMetadata = meta?.["orchestrator.captain"] === true;
    // Recognize both legacy `Captain ...` and new `Conductor ...` titles even
    // when an older session snapshot lacks the metadata marker.
    if (!isCaptainMetadata && normalizedTitle === null) continue;
    if (rawTitle.length > 0) {
      usedTitles.add(rawTitle);
      if (normalizedTitle !== null) usedTitles.add(normalizedTitle);
    }
    const metaTeam =
      typeof meta?.["orchestrator.team"] === "string"
        ? (meta["orchestrator.team"] as string).trim()
        : "";
    const titleTeam = normalizedTitle !== null ? teamFromTitle(normalizedTitle) : "";
    if (teamAliases.has(metaTeam) || teamAliases.has(titleTeam)) {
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

async function resolveWorkspaceDirectoryForRpc(
  paseo: PaseoApi | undefined,
  workspaceId: string,
): Promise<string | null> {
  const wsApi = paseo?.workspaces;
  if (!wsApi) return null;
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
            // Fall back to the cached snapshot / list below.
          }
        }
        const directory = snapshot?.workspaceDirectory;
        if (typeof directory === "string" && directory.trim().length > 0) {
          return directory.trim();
        }
      }
    }
  } catch {
    // Fall through to list.
  }
  try {
    if (typeof wsApi.list === "function") {
      const listed = await wsApi.list();
      const entry = (listed.entries ?? []).find(
        (workspace) => workspace.id === workspaceId,
      );
      const directory = entry?.workspaceDirectory;
      if (typeof directory === "string" && directory.trim().length > 0) {
        return directory.trim();
      }
    }
  } catch {
    // Unavailable workspace directory; caller falls back to default repoRoot.
  }
  return null;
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
  models: Array<{
    id: string;
    label?: string;
    thinkingOptions?: Array<{ id: string }>;
  }>;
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
          ...(model.thinkingOptions !== undefined
            ? {
                thinkingOptions: model.thinkingOptions.map((option) => ({
                  id: option.id,
                })),
              }
            : {}),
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
      .filter((lease) => lease.status === "stalled" && isLiveLease(state, lease))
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
    modeLocked: state.modeLocked ?? true,
    enabledRoles: [...(state.enabledRoles ?? [])],
    ...(state.enabledRolesBounded !== undefined
      ? { enabledRolesBounded: state.enabledRolesBounded }
      : {}),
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
    finalReviewStatus: deriveStaticFinalReviewStatus(state),
    ...(state.reviewPolicy ? { reviewPolicy: state.reviewPolicy } : {}),
    ...(state.closeReason ? { closeReason: state.closeReason } : {}),
    ...(state.closeWarnings?.length ? { closeWarnings: state.closeWarnings } : {}),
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
  /** Immutable snapshot revision read when generating the candidate patch. Never overwritten on apply. */
  baseTeamsRevision?: string | null;
  teamsRevision?: string | null;
  reply?: string;
  teams?: TeamTopology[];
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
    ...(job.teamsRevision !== undefined ? { teamsRevision: job.teamsRevision } : {}),
    ...(job.reply !== undefined ? { reply: job.reply } : {}),
    ...(job.teams !== undefined ? { teams: job.teams } : {}),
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
  const targetTeams =
    teamName && teams
      ? teams.filter((t) => teamKey(t) === teamName || t.name === teamName)
      : (teams ?? []);
  const candidateHosts = new Set<string>();
  for (const team of targetTeams) {
    for (const role of team.roles) {
      const hostId = role.host ?? "local";
      if (!isOnline(hostId)) continue;
      if (recipeId === "enable_hetero_review" && role.id !== "reviewer") continue;
      candidateHosts.add(hostId);
    }
  }
  if (recipeId === "enable_hetero_review") {
    const reviewHost = targetTeams
      .flatMap((team) => team.roles)
      .find((role) => role.id === "reviewer")?.host;
    if (reviewHost && isOnline(reviewHost)) return new Set([reviewHost]);
  }
  if (candidateHosts.size === 1) return candidateHosts;
  if (candidateHosts.has("local")) return new Set(["local"]);
  if (candidateHosts.size > 1) return candidateHosts;
  if (onlineHosts) {
    return onlineHosts.has("local") ? new Set(["local"]) : onlineHosts;
  }
  return null;
}

function toRecipeProviders(
  providers: readonly ProviderCatalogEntry[],
  hosts: readonly HostInfo[],
  teams?: readonly TeamTopology[],
  teamName?: string,
  recipeId?: string,
): RecipeProviderCatalogEntry[] {
  const targetHosts = resolveRecipeTargetHosts(hosts, teams, teamName, recipeId);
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
  const withMigrationStatus = (
    read: Omit<TeamsRead, "migrationStatus">,
  ): TeamsRead => {
    const migrationStatus = deps.getTeamsMigrationStatus?.();
    return migrationStatus === undefined
      ? read
      : { ...read, migrationStatus };
  };
  const readTeams = async (): Promise<TeamsRead> => {
    if (overlay.teams) {
      const { migrationStatus: _stale, ...rest } = overlay.teams;
      return withMigrationStatus(rest);
    }
    if (deps.loadSavedTeams) {
      try {
        const persisted = await deps.loadSavedTeams();
        if (persisted && persisted.length > 0) {
          return withMigrationStatus({
            teams: persisted,
            revision: configRevision(persisted),
            source: "settings",
          });
        }
      } catch {
        // Fall through to host settings / defaults.
      }
    }
    if (deps.teamsSettings) {
      try {
        const state = await deps.teamsSettings.read();
        if (state.status === "ready") {
          return withMigrationStatus({
            teams: state.values.teams,
            revision: configRevision(state.values.teams),
            source: "settings",
          });
        }
      } catch {
        // An unreadable settings document falls back to built-in defaults.
      }
    }
    return withMigrationStatus({
      teams: DEFAULT_LOGICAL_TEAMS,
      revision: configRevision(DEFAULT_LOGICAL_TEAMS),
      source: "defaults",
    });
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
        ...model,
        ...(model.thinkingOptions !== undefined
          ? { thinkingOptions: model.thinkingOptions.map((option) => ({ ...option })) }
          : {}),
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

  const resolveCaptainProfileLaunch = async (
    paseo: PaseoApi | undefined,
    profileId: string,
  ): Promise<{ provider: string; model: string; config: NativeAgentConfig }> => {
    if (!paseo) throw rpcError("ERR_ROLE_UNRESOLVED", "Paseo native profiles require a host API");
    const profile = await readNativeAgentProfile(paseo, profileId);
    // Validate availability without replacing the native profile's own settings.
    const launch = await resolveLaunchConfig(paseo, undefined, {
      provider: profile.provider,
      model: profile.model,
    });
    return {
      provider: launch.provider,
      model: launch.model,
      config: nativeProfileLaunchConfig(profile),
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
      if (deps.listNativeProfiles) {
        profiles = await deps.listNativeProfiles(input.hostId);
      } else {
        // Older test/host adapters only expose the selected daemon's config.
        const configApi = context.paseo?.config;
        const snapshot =
          configApi && typeof configApi.get === "function"
            ? await configApi.get()
            : null;
        const rawProfiles = snapshot?.config?.agentProfiles;
        if (Array.isArray(rawProfiles)) {
          profiles = rawProfiles.flatMap((entry) => {
            const parsed = CatalogProfileSchema.safeParse(entry);
            return parsed.success
              ? [{ ...parsed.data, hostId: parsed.data.hostId ?? "local" }]
              : [];
          });
        }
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
    const captainProfileId =
      input.profileId ??
      workspaceTeam?.topology.defaultCaptainProfileId ??
      selectedTeam?.defaultCaptainProfileId;
    const launch = captainProfileId
      ? await resolveCaptainProfileLaunch(paseo, captainProfileId)
      : await resolveLaunchConfig(paseo, undefined, {
          provider: input.provider,
          model: input.model,
          thinking: input.thinking,
        });
    const launchConfig: NativeAgentConfig = "config" in launch
      ? launch.config
      : {
          provider: `${launch.provider}/${launch.model}`,
          ...(launch.thinking ? { thinkingOptionId: launch.thinking } : {}),
        };
    const teamName = workspaceTeam
      ? workspaceTeam.topology.name
      : selectedTeam
        ? teamKey(selectedTeam)
        : requestedTeamName;
    const displayTeamName = workspaceTeam
      ? teamDisplayName(workspaceTeam.topology)
      : selectedTeam
        ? teamDisplayName(selectedTeam)
        : requestedTeamName;
    const technicalTeamId = workspaceTeam
      ? teamKey(workspaceTeam.topology)
      : selectedTeam
        ? teamKey(selectedTeam)
        : undefined;
    const sessionDisplayTeamName = displayTeamName || teamName;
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
    const wsMetaForPolicy = await readWorkspaceMetadataForRpc(paseo, workspace.id);
    const wsPolicyOverrides = wsMetaForPolicy.available
      ? parseWorkspaceReviewPolicyOverridesMetadata(wsMetaForPolicy.metadata)
      : {};
    const wsRoleSkillOverrides: WorkspaceRoleSkillOverrides =
      wsMetaForPolicy.available
        ? readWorkspaceRoleSkillOverridesMetadata(wsMetaForPolicy.metadata)
        : {};
    const effectiveTeamId =
      (workspaceTeam ? teamKey(workspaceTeam.topology) : undefined) ??
      (selectedTeam ? teamKey(selectedTeam) : undefined) ??
      teamName;
    const effectiveReviewPolicy: ReviewPolicy | undefined =
      input.reviewPolicy ??
      (effectiveTeamId ? wsPolicyOverrides[effectiveTeamId] : undefined) ??
      workspaceTeam?.topology.reviewPolicy ??
      selectedTeam?.reviewPolicy;
    const effectiveWorkspaceRoleSkills: WorkspaceRoleSkills | null =
      input.workspaceRoleSkills !== undefined
        ? normalizeWorkspaceRoleSkills(input.workspaceRoleSkills)
        : effectiveTeamId
          ? normalizeWorkspaceRoleSkills(
              wsRoleSkillOverrides[effectiveTeamId],
            )
          : null;
    const resolvedTopologyForMask =
      workspaceTeam?.topology ??
      selectedTeam ??
      (!requestedTeamName ? defaultTeam : undefined);
    let normalizedEnabledRoles: string[] | undefined;
    if (input.enabledRoles !== undefined) {
      if (resolvedTopologyForMask) {
        const resolvedRoles = resolveLaunchEnabledRoles(
          resolvedTopologyForMask,
          mode,
          input.enabledRoles,
        );
        if (!resolvedRoles.ok) {
          throw rpcError(resolvedRoles.error.code, resolvedRoles.error.message);
        }
        normalizedEnabledRoles = resolvedRoles.value;
      } else {
        const cleaned = [
          ...new Set(
            input.enabledRoles
              .map((role) => role.trim())
              .filter((role) => role.length > 0),
          ),
        ];
        if (mode === "none") {
          if (cleaned.length > 0) {
            throw rpcError(
              "ERR_CONTRACT_VIOLATION",
              `Launch enabledRoles cannot be non-empty in mode "${mode}"`,
            );
          }
          normalizedEnabledRoles = [];
        } else {
          if (cleaned.length === 0) {
            throw rpcError(
              "ERR_CONTRACT_VIOLATION",
              `Launch enabledRoles must contain at least one role in mode "${mode}"`,
            );
          }
          normalizedEnabledRoles = cleaned;
        }
      }
      if (
        resolvedTopologyForMask &&
        (mode === "team" || mode === "contract") &&
        effectiveReviewPolicy &&
        normalizedEnabledRoles !== undefined
      ) {
        const policyIssues = validateReviewPolicyForTopology(
          resolveEffectiveReviewPolicy(
            effectiveReviewPolicy,
            resolvedTopologyForMask.roles,
          ),
          resolvedTopologyForMask,
          { modes: [mode], enabledRolesMask: normalizedEnabledRoles },
        );
        if (policyIssues.length > 0) {
          const describeIssue = (
            item: (typeof policyIssues)[number],
          ): string =>
            item.code === "allowed_roles_empty"
              ? `${item.gate} requires at least one allowed review role when quorum=${item.required}`
              : `${item.gate} requires total review concurrency >= ${item.required} in mode "${item.mode}" (available: ${item.available})`;
          throw rpcError(
            "ERR_CONTRACT_VIOLATION",
            `Invalid enabledRoles for reviewPolicy (${mode}): ${policyIssues.map(describeIssue).join("; ")}`,
          );
        }
      }
    }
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
      const titleTeamAliases = [
        ...new Set(
          [teamName, technicalTeamId].filter(
            (alias): alias is string =>
              typeof alias === "string" && alias.trim().length > 0,
          ),
        ),
      ];
      title = formatCaptainSessionTitle({
        teamName: sessionDisplayTeamName || teamName,
        ...(titleTeamAliases.length > 0
          ? { teamAliases: titleTeamAliases }
          : {}),
        mode,
        workspaceId: workspace.id,
        existingAgents,
      });
    }
    const prompt = input.prompt?.trim();

    const handle = await paseo.workspaces.ref(workspace.id).agents.create({
      config: launchConfig,
      title,
      ...(prompt ? { prompt } : {}),
      labels: {
        "orchestrator": "conductor",
        ...(sessionDisplayTeamName
          ? { "orchestrator.team": sessionDisplayTeamName }
          : {}),
        "orchestrator.mode": mode,
        "orchestrator.gate": gate,
        ...(captainProfileId ? { "orchestrator.captainProfileId": captainProfileId } : {}),
        ...(workspaceTeam
          ? { "orchestrator.teamConfigId": workspaceTeam.id }
          : {}),
      },
      metadata: {
        "orchestrator.captain": true,
        ...(sessionDisplayTeamName
          ? { "orchestrator.team": sessionDisplayTeamName }
          : {}),
        ...(technicalTeamId
          ? { "orchestrator.teamId": technicalTeamId }
          : {}),
        "orchestrator.mode": mode,
        "orchestrator.gate": gate,
        ...(normalizedEnabledRoles !== undefined
          ? { [CAPTAIN_ENABLED_ROLES_METADATA_KEY]: normalizedEnabledRoles }
          : {}),
        ...(effectiveWorkspaceRoleSkills !== null
          ? {
              [WORKSPACE_ROLE_SKILL_OVERRIDES_METADATA_KEY]:
                effectiveWorkspaceRoleSkills,
            }
          : {}),
        ...(effectiveReviewPolicy
          ? { "orchestrator.reviewPolicy": effectiveReviewPolicy }
          : {}),
        ...(captainProfileId ? { "orchestrator.captainProfileId": captainProfileId } : {}),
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
      const authoritative = await readWorkspaceMetadataForRpc(
        context.paseo,
        input.workspaceId,
      );
      const reviewPolicyOverrides: WorkspaceReviewPolicyOverrides =
        authoritative.available
          ? parseWorkspaceReviewPolicyOverridesMetadata(authoritative.metadata)
          : {};
      const workspaceRoleSkillOverrides: WorkspaceRoleSkillOverrides =
        authoritative.available
          ? readWorkspaceRoleSkillOverridesMetadata(authoritative.metadata)
          : {};
      const hasRoleSkillMetadataKey =
        authoritative.available &&
        authoritative.metadata !== null &&
        typeof authoritative.metadata === "object" &&
        Object.prototype.hasOwnProperty.call(
          authoritative.metadata,
          WORKSPACE_ROLE_SKILL_OVERRIDES_METADATA_KEY,
        );
      let result: WorkspaceTeamReadResult;
      if (deps.loadWorkspaceTeam) {
        result = await deps.loadWorkspaceTeam(input.workspaceId, context.paseo);
      } else {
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
        ...(Object.keys(reviewPolicyOverrides).length > 0
          ? { reviewPolicyOverrides }
          : {}),
        ...(Object.keys(workspaceRoleSkillOverrides).length > 0 ||
        hasRoleSkillMetadataKey
          ? { workspaceRoleSkillOverrides }
          : {}),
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
      if (input.reviewPolicyOverrides !== undefined) {
        const handle = context.paseo?.workspaces?.ref?.(input.workspaceId);
        if (handle && typeof handle.setMetadata === "function") {
          await handle.setMetadata({
            [WORKSPACE_REVIEW_POLICY_OVERRIDES_METADATA_KEY]:
              Object.keys(input.reviewPolicyOverrides).length > 0
                ? input.reviewPolicyOverrides
                : null,
          } as never);
        }
      }
      const authoritative = await readWorkspaceMetadataForRpc(
        context.paseo,
        input.workspaceId,
      );
      const currentRoleSkillOverrides: WorkspaceRoleSkillOverrides =
        authoritative.available
          ? readWorkspaceRoleSkillOverridesMetadata(authoritative.metadata)
          : {};
      let latestRoleSkillOverrides: WorkspaceRoleSkillOverrides =
        currentRoleSkillOverrides;
      if (input.workspaceRoleSkillOverrides !== undefined) {
        const nextRoleSkillOverrides = mergeWorkspaceRoleSkillOverrides(
          currentRoleSkillOverrides,
          input.workspaceRoleSkillOverrides,
        );
        const handle = context.paseo?.workspaces?.ref?.(input.workspaceId);
        latestRoleSkillOverrides = await writeWorkspaceRoleSkillOverridesMetadata(
          handle as unknown as WorkspaceRoleSkillMetadataHandle | null | undefined,
          nextRoleSkillOverrides,
        );
      }
      return {
        workspaceId: input.workspaceId,
        config: saved.config,
        revision: saved.revision,
        ...(input.reviewPolicyOverrides !== undefined
          ? { reviewPolicyOverrides: input.reviewPolicyOverrides }
          : {}),
        ...(input.workspaceRoleSkillOverrides !== undefined ||
        Object.keys(latestRoleSkillOverrides).length > 0
          ? { workspaceRoleSkillOverrides: latestRoleSkillOverrides }
          : {}),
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
        .filter((run) => input.includeClosed === true || !isTerminalRunStatus(run.status))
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
        ok: true as const,
        action: input.action,
        run: resumed.state ?? (await requireRun(engine, input.runId)),
      };
    }
    if (input.action === "kickoff") {
      const confirmed = await engine.confirmRunBriefFromUi(input.runId, {
        ...(input.userConfirmation !== undefined
          ? { userConfirmation: input.userConfirmation }
          : {}),
      });
      if (!confirmed.ok) {
        const hint =
          confirmed.code === "ERR_BRIEF_UNCONFIRMED"
            ? "Wait for Captain to submit a run brief, or open Captain chat to review it."
            : confirmed.code === "ERR_INVALID_STATE"
              ? "Refresh the panel to inspect the latest run status."
              : "Check Baton server logs or open Captain chat to continue.";
        return {
          ok: false as const,
          action: input.action,
          ...(confirmed.code ? { code: confirmed.code } : {}),
          message:
            confirmed.message ?? `Failed to confirm brief for run "${input.runId}"`,
          hint,
        };
      }
      return {
        ok: true as const,
        action: input.action,
        run: confirmed.state ?? (await requireRun(engine, input.runId)),
      };
    }
    if (input.action === "set_gate") {
      const switched = await engine.setRunGateFromUi(input.runId, input.gate, {
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
      });
      if (!switched.ok) {
        const hint =
          switched.code === "ERR_CONTRACT_VIOLATION"
            ? "L1 Delegation runs are locked to Auto gate."
            : "Refresh the panel and retry if the run is still active.";
        return {
          ok: false as const,
          action: input.action,
          ...(switched.code ? { code: switched.code } : {}),
          message:
            switched.message ??
            `Failed to switch gate mode for run "${input.runId}"`,
          hint,
        };
      }
      return {
        ok: true as const,
        action: input.action,
        run: switched.state ?? (await requireRun(engine, input.runId)),
      };
    }
    if (input.action === "set_review_policy") {
      const updated = await engine.setReviewPolicyFromUi(
        input.runId,
        input.reviewPolicy,
        {
          ...(input.reason !== undefined ? { reason: input.reason } : {}),
        },
      );
      if (!updated.ok) {
        return {
          ok: false as const,
          action: input.action,
          ...(updated.code ? { code: updated.code } : {}),
          message:
            updated.message ??
            `Failed to update review policy for run "${input.runId}"`,
          hint: "Ensure allowedRoles is non-empty and total enabled role concurrency satisfies the selected quorum.",
        };
      }
      return {
        ok: true as const,
        action: input.action,
        run: updated.state ?? (await requireRun(engine, input.runId)),
        finalGateReleased: updated.finalGateReleased,
        addedAllowedRoles: updated.addedAllowedRoles,
      };
    }
    if (input.action === "complete") {
      const completed = await engine.completeRun(input.runId, {
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
      });
      if (!completed.ok) {
        return {
          ok: false as const,
          action: input.action,
          ...(completed.code ? { code: completed.code } : {}),
          message: completed.message ?? `Cannot complete run "${input.runId}"`,
          ...(completed.hint ? { hint: completed.hint } : {}),
          ...(completed.nextSteps ? { nextSteps: completed.nextSteps } : {}),
        };
      }
      return {
        ok: true as const,
        action: input.action,
        run: completed.state ?? (await requireRun(engine, input.runId)),
      };
    }
    if (input.action === "close" || input.action === "force_close") {
      const closed = await engine.abortOrCloseRun(input.runId, {
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
        force: input.action === "force_close" || input.force === true,
      });
      if (!closed.ok) {
        return {
          ok: false as const,
          action: input.action,
          ...(closed.code ? { code: closed.code } : {}),
          message: closed.message ?? `Failed to close run "${input.runId}"`,
          hint: "Refresh the panel and retry if the run is still active.",
        };
      }
      return {
        ok: true as const,
        action: input.action,
        run: closed.state ?? (await requireRun(engine, input.runId)),
        ...(closed.forced ? { forced: true } : {}),
        ...(closed.warnings && closed.warnings.length > 0
          ? { warnings: closed.warnings }
          : {}),
      };
    }
    if (input.action !== "gc") {
      await callCaptainTool(engine, input.runId, "orch_run", input);
      return { ok: true as const, action: input.action, run: await requireRun(engine, input.runId) };
    }
    let targetRoot: string | null = null;
    if (input.runId !== undefined) {
      const target = await requireRun(engine, input.runId);
      if (!isTerminalRunStatus(target.status)) {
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
        .filter((run) => !isTerminalRunStatus(run.status))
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
    const next: TeamsSettings = { teams };
    await deps.onTeamsChanged?.(next);
    const revision = configRevision(next.teams);
    overlay = { ...overlay, teams: { teams: next.teams, revision, source: "settings" } };
    return { teams: next.teams, revision };
  };

  server.handle(orchTeamsSaveRpc, async (input, context) => {
    capturing(context);
    const generatedIds = new Set<string>();
    const saved = await withConfigWriteLock(async () => {
      const current = await readTeams();
      const usedIds = new Set<string>();
      for (const team of current.teams) {
        const existingId = team.id?.trim();
        if (existingId) usedIds.add(existingId);
        usedIds.add(teamKey(team));
      }
      for (const rawTeam of input.teams) {
        const rawId =
          typeof (rawTeam as { id?: unknown })?.id === "string"
            ? (rawTeam as { id: string }).id.trim()
            : "";
        if (rawId) usedIds.add(rawId);
      }
      const validatedTeams: TeamTopology[] = [];
      for (const rawTeam of input.teams) {
        const rawName =
          typeof (rawTeam as { name?: unknown })?.name === "string"
            ? (rawTeam as { name: string }).name
            : undefined;
        if (rawName !== undefined) {
          const nameValidation = validateTeamName(rawName);
          if (!nameValidation.ok) {
            throw rpcError("ERR_CONTRACT_VIOLATION", nameValidation.message);
          }
        }
        const parsedInput = TeamTopologySaveInputSchema.safeParse(rawTeam);
        if (!parsedInput.success) {
          const issue = parsedInput.error.issues[0];
          throw rpcError(
            "ERR_CONTRACT_VIOLATION",
            issue
              ? `${issue.path.join(".") || "team"}: ${issue.message}`
              : "Invalid team topology payload",
          );
        }
        const nameValidation = validateTeamName(parsedInput.data.name);
        if (!nameValidation.ok) {
          throw rpcError("ERR_CONTRACT_VIOLATION", nameValidation.message);
        }
        let teamId = parsedInput.data.id.trim();
        if (!teamId) {
          let attempts = 0;
          do {
            teamId = `team-${randomBytes(4).toString("hex")}`;
            attempts += 1;
          } while (usedIds.has(teamId) && attempts < 1024);
          if (usedIds.has(teamId)) {
            throw rpcError(
              "ERR_INTERNAL",
              "Unable to generate a unique team id; retry the save.",
            );
          }
          usedIds.add(teamId);
          generatedIds.add(teamId);
        } else {
          usedIds.add(teamId);
        }
        const parsedTopology = TeamTopologySchema.safeParse({
          ...parsedInput.data,
          id: teamId,
          name: nameValidation.name,
        });
        if (!parsedTopology.success) {
          const issue = parsedTopology.error.issues[0];
          throw rpcError(
            "ERR_CONTRACT_VIOLATION",
            issue
              ? `${issue.path.join(".") || "team"}: ${issue.message}`
              : "Invalid team topology payload",
          );
        }
        validatedTeams.push(parsedTopology.data);
      }
      return persistTeams(validatedTeams, input.revision);
    });
    const savedTeam =
      saved.teams.find((team) => generatedIds.has(team.id)) ?? saved.teams[0];
    // Include both the new authoritative result fields (ok/id/team) and the
    // legacy response fields (teams/saved/revision) for existing callers.
    const result = {
      ok: true as const,
      ...(savedTeam ? { id: savedTeam.id, team: savedTeam } : {}),
      teams: saved.teams,
      saved: true as const,
      revision: saved.revision,
    };
    return result;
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
          ...(m.thinkingOptions !== undefined
            ? {
                thinkingOptions: m.thinkingOptions.map((option) => ({
                  ...option,
                })),
              }
            : {}),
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
      const [beforeTeamsRead, catalog] = await Promise.all([
        readTeams(),
        loadAuthoritativeCatalog(paseo),
      ]);
      const recipeRes = buildRecipePatchOps(input.recipeId, {
        teams: beforeTeamsRead.teams,
        providers: toRecipeProviders(
          catalog.providers,
          catalog.hosts,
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
          providers: catalog.providers,
          hosts: catalog.hosts,
          allowRetry: false,
          generatePatchOps: async () => recipeRes.ops,
        });
        patchOps = dryRun.patchOps;
        diffSummary = dryRun.diffSummary;
        candidateTeams = dryRun.candidateTeams;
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
        baseTeamsRevision: beforeTeamsRead.revision,
        teamsRevision:
          normalizeClientRevision(input.teamsRevision) ??
          beforeTeamsRead.revision,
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
      const launch = await resolveLaunchConfig(paseo, undefined, {});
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
            job.baseTeamsRevision = beforeTeamsRead.revision;
            job.teamsRevision =
              normalizeClientRevision(input.teamsRevision) ??
              beforeTeamsRead.revision;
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
          const updated =
            beforeTeamsRead.revision !== afterTeamsRead.revision ||
            JSON.stringify(afterTeamsRead.teams) !==
              JSON.stringify(beforeTeamsRead.teams);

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
                ? "Updated and saved team configuration."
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
        !job.candidateTeams
      ) {
        throw rpcError(
          "ERR_CONTRACT_VIOLATION",
          `Designer assist job "${input.jobId}" cannot be applied (validation did not pass or no candidate team config exists)`,
        );
      }

      const candidateTeams = job.candidateTeams;

      return await withConfigWriteLock(async () => {
        // Re-check requiresApply and immutable base revision atomically under the serial write lock.
        if (job.requiresApply !== true) {
          throw rpcError(
            "ERR_INVALID_STATE",
            `Designer assist job "${input.jobId}" has already been applied or does not require apply`,
          );
        }

        const currentTeams = await readTeams();
        const baseTeamsRev = job.baseTeamsRevision ?? job.teamsRevision;
        if (
          baseTeamsRev !== undefined &&
          baseTeamsRev !== currentTeams.revision
        ) {
          throw rpcError(
            "ERR_CONFLICT",
            `Teams base revision conflict: expected "${baseTeamsRev}", current is "${currentTeams.revision}". Reload and regenerate preview.`,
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

        const teamsNext: TeamsSettings = { teams: candidateTeams };
        await deps.onTeamsChanged?.(teamsNext);
        const teamsRevision = configRevision(teamsNext.teams);
        overlay = {
          ...overlay,
          teams: {
            teams: teamsNext.teams,
            revision: teamsRevision,
            source: "settings",
          },
        };
        // Mark job consumed; do NOT overwrite immutable baseTeamsRevision.
        job.requiresApply = false;
        job.teams = teamsNext.teams;
        job.updated = true;
        job.updatedAt = nowMs();

        return {
          ok: true,
          saved: true,
          teams: teamsNext.teams,
          teamsRevision,
        };
      });
    },
  );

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

  server.handle(orchSkillsListRpc, async (input, context) => {
    capturing(context);
    const paseo = context.paseo ?? tryLivePaseo() ?? undefined;
    const fallbackRepoRoot =
      deps.defaultRepoRoot?.trim() ||
      engine.deps.worktrees?.repoRoot ||
      undefined;
    let repoRoot: string | undefined = fallbackRepoRoot;
    const workspaceId = input.workspaceId?.trim();
    if (workspaceId) {
      const workspaceDirectory = await resolveWorkspaceDirectoryForRpc(
        paseo,
        workspaceId,
      );
      // Strict isolation: an explicit workspaceId that cannot resolve a local
      // directory must only return global + bundled skills (never scan another
      // repository or process.cwd()).
      repoRoot = workspaceDirectory || undefined;
    } else if (!fallbackRepoRoot) {
      // No workspaceId and no explicit repo root: global + bundled only.
      repoRoot = undefined;
    }
    try {
      const discovered = await discoverSkills({ repoRoot });
      const coreSkills: PublicSkillSummary[] = discovered.map((skill) =>
        toPublicSkillSummary(skill),
      );
      const uiSkills: DiscoveredSkillSummary[] = coreSkills;
      const rpcSkills: RpcDiscoveredSkill[] = uiSkills;
      return {
        skills: rpcSkills.map((skill) => ({
          ...skill,
          scope: skill.scope,
        })),
      };
    } catch (error) {
      logWarn("skills_list_failed", "skill discovery failed", error);
      rethrowAsRpcError(error);
    }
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
    saveTeams: async (teams) =>
      (await withConfigWriteLock(() => persistTeams(teams))).teams,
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
