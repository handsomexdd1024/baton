import path from "node:path";
import {
  buildMemberSystemPrompt,
  buildStaticCaptainSystemPrompt,
  clearCaptainDedupPrefix,
  resolveRole,
  resolveRolePresetPrompt,
  resolveTeamRole,
  type OrchestratorLogger,
} from "@baton/core";
import {
  agentRefEquals,
  CAPTAIN_TOOL_NAMES,
  ConfigProposePatchInputSchema,
  isTerminalRunStatus,
  ReviewPolicySchema,
  teamDisplayName,
  teamKey,
  TeamTopologySchema,
  WorkspaceRoleSkillsSchema,
  type AgentRef,
  type ConfigProposePatchInput,
  type OrchEvent,
  type PromptLanguage,
  type ReviewPolicy,
  type RunState,
  type TeamRole,
  type TeamTopology,
  type WorkspaceTeamConfig,
} from "@baton/protocol";
import {
  buildMcpEndpointForLease,
  normalizeDedupSegment,
  type HostInfo,
  type OrchestratorEngine,
  type ProviderCatalogEntry,
  type ProviderErrorTrigger,
  type SpawnAgentSpec,
  type ToolRouter,
} from "@baton/server";
import {
  defineAgentTool,
  type AgentToolResult,
  type AgentToolDefinition,
  type PluginArchiveWarning,
  type PluginHookAgent,
  type PluginHookContext,
  type PluginServerContext,
  type PluginSessionOpenRequest,
} from "@getpaseo/plugin/server";
import { z } from "zod";
import { capturing, type PaseoApi } from "./live-paseo.js";
import {
  CAPTAIN_ENABLED_ROLES_METADATA_KEY,
} from "../shared/rpc.js";
import {
  WORKSPACE_ROLE_SKILL_OVERRIDES_METADATA_KEY,
  parseWorkspaceTeamMetadata,
} from "../shared/settings.js";
import { normalizeWorkspaceRoleSkills } from "./workspace-teams.js";
import {
  createCaptainAgentTools,
  createMemberAgentTools,
  type OrchestratorToolFactoryOptions,
} from "./tools.js";

const MCP_SERVER_KEY = "orchestrator";
const DEFAULT_HOST_ID = "local";
const SYSTEM_PROMPT_INJECTED_LABEL = "orchestrator.system-prompt";
const SYSTEM_PROMPT_INJECTED_VALUE = "injected";
export const SIDECAR_METADATA_KEY = "orchestrator.sidecar";
export const SIDECAR_METADATA_VALUE = "stall-triage";
export const SIDECAR_LABEL_VALUE = "stall-triage-sidecar";
const SIDECAR_PERMISSION_DENY_MESSAGE =
  "Stall triage sidecar is strictly read-only and has no tools.";

/**
 * Identifies ephemeral stall-triage sidecar agents using `metadata`, since
 * `PluginHookAgent` carries `metadata` (not `labels`).
 */
export function isSidecarAgent(
  agent: { readonly metadata?: Readonly<Record<string, unknown>> } | null | undefined,
): boolean {
  return agent?.metadata?.[SIDECAR_METADATA_KEY] === SIDECAR_METADATA_VALUE;
}

function toAgentToolResult(
  text: string,
  structuredContent?: unknown,
  isError = false,
): AgentToolResult {
  const result: AgentToolResult = { text };
  if (structuredContent !== undefined) {
    result.structuredContent = structuredContent;
  }
  if (isError) {
    result.isError = true;
  }
  return result;
}

function hostIdFromMetadata(
  metadata: Readonly<Record<string, unknown>> | undefined,
  defaultHostId: string,
): string {
  const canonical = metadata?.["hostId"];
  if (typeof canonical === "string" && canonical.trim().length > 0) {
    return canonical.trim();
  }
  const legacy = metadata?.["orchestrator.hostId"];
  if (typeof legacy === "string" && legacy.trim().length > 0) {
    return legacy.trim();
  }
  return defaultHostId;
}

export interface OrchestratorHooksDeps {
  engine: OrchestratorEngine;
  router: ToolRouter;
  /** Default host id assigned to locally opened Paseo agents when metadata omits `hostId`. */
  defaultHostId?: string;
  /** Optional fallback language for captain static prefix when no run state exists. */
  defaultLanguage?: PromptLanguage;
  /** Optional override to compute the sorted team catalog for the captain's frozen static prefix. */
  getTeamCatalog?: (
    request: PluginSessionOpenRequest,
  ) => Promise<readonly { name: string; description: string }[]>;
  /** Resolve the per-workspace team config (metadata first, cache fallback). */
  resolveWorkspaceTeam?: (
    workspaceId: string,
    paseo?: PaseoApi,
  ) => Promise<WorkspaceTeamConfig | null>;
  /** Optional override to supply shared build/package cache environment vars for member opens. */
  getCacheEnv?: (
    request: PluginSessionOpenRequest,
  ) => Record<string, string> | Promise<Record<string, string>>;
  /** Optional override to resolve direct-mcp endpoint credentials for a member open. */
  resolveMcpEndpoint?: (
    request: PluginSessionOpenRequest,
    labels: {
      runId?: string;
      role?: string;
      taskId?: string;
      attemptId?: string;
    },
  ) => Promise<SpawnAgentSpec["mcpEndpoint"] | undefined>;
  /** Optional hook callback fired after an agent reference is removed on close/archive. */
  onAgentRemoved?: (agentRef: AgentRef) => void;
  /** Optional hook callback fired after an agent turn finishes (`agent.turn.after`). */
  onAgentTurnAfter?: (agentId: string) => void;
  /** Optional hook callback fired after an agent is closed or archived (even if untracked). */
  onAgentClosed?: (agentId: string) => void;
  /** Optional clock override for deterministic tests. */
  now?: () => number;
  /** Optional structured logger for lifecycle hook telemetry. */
  logger?: OrchestratorLogger;
  /** Optional tool factory customization forwarded to `createCaptainAgentTools`/`createMemberAgentTools`. */
  toolOptions?: OrchestratorToolFactoryOptions;
  /** Read current flat logical teams and live host/provider catalog for Team Designer agents. */
  readConfig?: () => Promise<{
    teams: TeamTopology[];
    hosts: HostInfo[];
    providers: ProviderCatalogEntry[];
  }>;
  /** Persist updated flat logical teams from Team Designer agents. */
  saveConfig?: (
    input: { teams?: TeamTopology[] },
    paseo?: PaseoApi,
  ) => Promise<{ teamsSaved: boolean }>;
  /** Returns true when the given Team Designer agent is inside an active `mode="patch"` turn. */
  isPatchTurnActive?: (agentId: string) => boolean;
  /** Store proposed patch ops into the agent's turn-scoped in-memory draft slot (never writes disk). */
  proposePatch?: (
    agentId: string,
    input: ConfigProposePatchInput,
  ) => { ok: boolean; error?: string };
}

export interface OrchestratorHooksHandle {
  /** Unregisters all lifecycle hooks registered by `registerOrchestratorHooks`. */
  dispose(): void;
  /** Current tracked active agent references (snapshot). */
  getTrackedAgentRefs(): ReadonlyMap<string, AgentRef>;
  /** Wait for an agent's active turn to finish (resolved by `agent.turn.after`). */
  waitForTurn(
    agentId: string,
    timeoutMs: number,
  ): Promise<"completed" | "failed" | "canceled" | "timeout">;
}

type OrchestratorKind = "captain" | "member" | "team-designer" | null;

function readLabel(
  labels: Readonly<Record<string, string>>,
  ...keys: string[]
): string | undefined {
  for (const key of keys) {
    const value = labels[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

function classifyAgentKind(
  labels: Readonly<Record<string, string>>,
  metadata?: Readonly<Record<string, unknown>>,
): OrchestratorKind {
  const raw = labels["orchestrator"]?.trim().toLowerCase();
  if (raw === SIDECAR_LABEL_VALUE || isSidecarAgent({ metadata })) return null;
  if (raw === "team-designer") return "team-designer";
  if (raw === "lead" || raw === "captain" || raw === "conductor") {
    return "captain";
  }
  if (raw === "member") return "member";
  if (metadata?.["orchestrator.team-designer"] === true) return "team-designer";
  if (
    metadata?.["orchestrator.captain"] === true ||
    (typeof metadata?.["orchestrator.team"] === "string" &&
      (metadata["orchestrator.team"] as string).trim().length > 0)
  ) {
    return "captain";
  }
  return null;
}

export function buildSessionBindingNote(
  metadata: Readonly<Record<string, unknown>>,
  lang: PromptLanguage,
  workspaceTeam?: WorkspaceTeamConfig | null,
): string | null {
  const rawTeam =
    typeof metadata["orchestrator.team"] === "string"
      ? (metadata["orchestrator.team"] as string).trim()
      : "";
  const rawTeamId =
    typeof metadata["orchestrator.teamId"] === "string"
      ? (metadata["orchestrator.teamId"] as string).trim()
      : "";
  const topology = workspaceTeam?.topology;
  const workspaceMatched =
    topology !== undefined &&
    (rawTeam.length === 0 ||
      rawTeam === topology.name ||
      rawTeam === teamKey(topology) ||
      (rawTeamId.length > 0 && rawTeamId === teamKey(topology)));
  // Display copy uses the human-readable team name; the technical orch_run
  // teamName argument keeps the authoritative team id so the engine/tool router
  // can resolve the exact topology.
  const displayTeam = workspaceMatched && topology ? teamDisplayName(topology) : rawTeam;
  const technicalTeam =
    rawTeamId ||
    (workspaceMatched && topology ? teamKey(topology) : rawTeam);
  let mode =
    typeof metadata["orchestrator.mode"] === "string"
      ? (metadata["orchestrator.mode"] as string).trim()
      : "";
  let gate =
    typeof metadata["orchestrator.gate"] === "string"
      ? (metadata["orchestrator.gate"] as string).trim()
      : "";
  const parsedPolicy = ReviewPolicySchema.safeParse(
    metadata["orchestrator.reviewPolicy"],
  );
  let reviewPolicy: ReviewPolicy | undefined = parsedPolicy.success
    ? parsedPolicy.data
    : undefined;
  if (workspaceMatched && workspaceTeam) {
    if (!mode) mode = workspaceTeam.topology.defaultMode;
    if (!gate) gate = workspaceTeam.topology.defaultGate;
    if (!reviewPolicy && workspaceTeam.topology.reviewPolicy) {
      reviewPolicy = workspaceTeam.topology.reviewPolicy;
    }
  }
  const rawEnabledRoles = metadata[CAPTAIN_ENABLED_ROLES_METADATA_KEY];
  const enabledRoles: string[] = Array.isArray(rawEnabledRoles)
    ? [
        ...new Set(
          rawEnabledRoles
            .filter((role): role is string => typeof role === "string")
            .map((role) => role.trim())
            .filter((role) => role.length > 0),
        ),
      ]
    : [];
  const parsedRoleSkills = WorkspaceRoleSkillsSchema.safeParse(
    metadata[WORKSPACE_ROLE_SKILL_OVERRIDES_METADATA_KEY],
  );
  const workspaceRoleSkills = parsedRoleSkills.success
    ? normalizeWorkspaceRoleSkills(parsedRoleSkills.data)
    : null;
  if (
    !displayTeam &&
    !mode &&
    !gate &&
    !reviewPolicy &&
    enabledRoles.length === 0 &&
    workspaceRoleSkills === null
  ) {
    return null;
  }

  const exampleArgs = [
    'action="create"',
    ...(technicalTeam ? [`teamName=${JSON.stringify(technicalTeam)}`] : []),
    ...(mode ? [`mode=${JSON.stringify(mode)}`] : []),
    ...(gate ? [`gate=${JSON.stringify(gate)}`] : []),
    ...(enabledRoles.length > 0
      ? [`enabledRoles=${JSON.stringify(enabledRoles)}`]
      : []),
    ...(workspaceRoleSkills !== null
      ? [`workspaceRoleSkills=${JSON.stringify(workspaceRoleSkills)}`]
      : []),
  ].join(", ");

  const policySummaryLine = reviewPolicy
    ? mode === "team"
      ? lang === "zh"
        ? `- 审查门禁 (reviewPolicy): L2 收尾复审 ${reviewPolicy.l2.finalReview.quorum} 人 (${reviewPolicy.l2.finalReview.allowedRoles.join(", ") || "无"})`
        : `- reviewPolicy: L2 finalReview quorum=${reviewPolicy.l2.finalReview.quorum} (${reviewPolicy.l2.finalReview.allowedRoles.join(", ") || "none"})`
      : mode === "contract"
        ? lang === "zh"
          ? `- 审查门禁 (reviewPolicy): L3 切片审 ${reviewPolicy.l3.sliceReview.scope}/${reviewPolicy.l3.sliceReview.quorum} 人 (${reviewPolicy.l3.sliceReview.allowedRoles.join(", ") || "无"})；交付终审 ${reviewPolicy.l3.finalReview.quorum} 人 (${reviewPolicy.l3.finalReview.allowedRoles.join(", ") || "无"})`
          : `- reviewPolicy: L3 sliceReview=${reviewPolicy.l3.sliceReview.scope}/${reviewPolicy.l3.sliceReview.quorum} (${reviewPolicy.l3.sliceReview.allowedRoles.join(", ") || "none"}); finalReview quorum=${reviewPolicy.l3.finalReview.quorum} (${reviewPolicy.l3.finalReview.allowedRoles.join(", ") || "none"})`
        : null
    : null;

  if (lang === "zh") {
    const lines = [
      "[Conductor 指挥 · 会话预设绑定]",
      "用户在发起本 Conductor（指挥）会话时已在输入框明确选择以下默认编排配置：",
      ...(displayTeam ? [`- 团队模板 (teamName): "${displayTeam}"`] : []),
      ...(mode ? [`- 协作策略 (mode): "${mode}"`] : []),
      ...(gate ? [`- 验收门禁 (gate): "${gate}"`] : []),
      ...(enabledRoles.length > 0
        ? [`- 启用角色 (enabledRoles): ${JSON.stringify(enabledRoles)}`]
        : []),
      ...(workspaceRoleSkills !== null
        ? [`- 工作区技能追加 (workspaceRoleSkills): ${JSON.stringify(workspaceRoleSkills)}`]
        : []),
      ...(policySummaryLine ? [policySummaryLine] : []),
      `作为 Conductor（指挥），调用 \`orch_run(${exampleArgs})\` 建队时，除非用户在对话中明确改口，否则必须直接使用上述参数。`,
    ];
    return lines.join("\n");
  }
  const lines = [
    "[Conductor Session Preset Binding]",
    "The user selected these orchestration defaults in the composer for this Conductor session:",
    ...(displayTeam ? [`- teamName: "${displayTeam}"`] : []),
    ...(mode ? [`- mode: "${mode}"`] : []),
    ...(gate ? [`- gate: "${gate}"`] : []),
    ...(enabledRoles.length > 0
      ? [`- enabledRoles: ${JSON.stringify(enabledRoles)}`]
      : []),
    ...(workspaceRoleSkills !== null
      ? [`- workspaceRoleSkills: ${JSON.stringify(workspaceRoleSkills)}`]
      : []),
    ...(policySummaryLine ? [policySummaryLine] : []),
    `As the Conductor, when calling \`orch_run(${exampleArgs})\`, use these exact parameters unless the user overrides them in conversation.`,
  ];
  return lines.join("\n");
}

const TEAM_DESIGNER_SYSTEM_PROMPT = [
  "You are the Orchestrator Team Designer.",
  "Your job is to help the user customize flat logical teams (teams) and each role's execution target via natural conversation.",
  "Always call `orch_config_read` first to inspect the current teams, online hosts (including Paseo native metadata), and ready providers/models.",
  "When the user asks to create, edit, or delete teams or roles, apply the full validated flat team update with `orch_config_save`.",
  "When instructed to operate in patch mode (preview before apply), do NOT call `orch_config_save`; call `orch_config_propose_patch` with strongly typed flat `ops` instead.",
  "Rules:",
  "- Preserve unrelated teams and roles unless explicitly asked to remove them.",
  "- Use exact host IDs, provider IDs, and model IDs from `orch_config_read`'s catalog whenever possible.",
  "- Role fields are flat: id, permissions (read-only/write), allowBash, maxConcurrency, enabledInModes, optional host, provider, model, optional thinking, whenToUse, optional rolePrompt.",
  "- Read-only roles never bypass file write policy; allowBash controls command ability; maxConcurrency 1 uses exact role id, >1 gets role-1..N instances.",
  "- A role's provider/model must be available; if unavailable report a clear error and never substitute a fallback model.",
  "- Reply concisely in the user's language, clearly summarizing what changed.",
].join("\n");

function agentRefFromHookAgent(
  agent: PluginHookAgent,
  defaultHostId: string,
): AgentRef {
  const hostId = hostIdFromMetadata(agent.metadata, defaultHostId);
  const workspaceId =
    agent.workspaceId && agent.workspaceId.trim().length > 0
      ? agent.workspaceId.trim()
      : "paseo";
  return { hostId, workspaceId, agentId: agent.id };
}

function agentRefFromOpenRequest(
  request: PluginSessionOpenRequest,
  defaultHostId: string,
): AgentRef {
  const hostId = hostIdFromMetadata(request.metadata, defaultHostId);
  const workspaceId =
    request.workspaceId && request.workspaceId.trim().length > 0
      ? request.workspaceId.trim()
      : "paseo";
  return { hostId, workspaceId, agentId: request.agentId };
}

function mergeTools(
  existing: readonly AgentToolDefinition[],
  additions: readonly AgentToolDefinition[],
  disabledTools: readonly string[],
): AgentToolDefinition[] {
  const disabled = new Set(disabledTools);
  const seen = new Set(existing.map((tool) => tool.name));
  const merged = [...existing];
  for (const tool of additions) {
    if (disabled.has(tool.name) || seen.has(tool.name)) continue;
    seen.add(tool.name);
    merged.push(tool);
  }
  return merged;
}

function appendUniquePrompt(
  existing: readonly string[] | undefined,
  addition: string,
  prepend: boolean,
): string[] {
  const base = existing ? [...existing] : [];
  if (addition.length === 0 || base.includes(addition)) return base;
  return prepend ? [addition, ...base] : [...base, addition];
}

function mergeMissingEnv(
  existing: Readonly<Record<string, string>>,
  additions: Readonly<Record<string, string>>,
): Record<string, string> {
  const merged: Record<string, string> = { ...existing };
  for (const [key, value] of Object.entries(additions)) {
    if (merged[key] === undefined && value.length > 0) {
      merged[key] = value;
    }
  }
  return merged;
}

function classifyFallbackTrigger(error: {
  message: string;
  code?: string;
}): ProviderErrorTrigger {
  const text = `${error.code ?? ""} ${error.message}`.toLowerCase();
  if (text.includes("429") || text.includes("rate limit") || text.includes("rate_limit")) {
    return "RATE_LIMIT";
  }
  if (text.includes("quota") || text.includes("billing") || text.includes("insufficient")) {
    return "QUOTA";
  }
  if (text.includes("timeout") || text.includes("timed out") || text.includes("etimedout")) {
    return "TIMEOUT";
  }
  if (
    text.includes("401") ||
    text.includes("403") ||
    text.includes("auth") ||
    text.includes("unauthorized") ||
    text.includes("api key")
  ) {
    return "AUTH";
  }
  return "SERVER";
}

function isSameOrInsidePath(candidate: string, root: string): boolean {
  const normCandidate = path.resolve(candidate);
  const normRoot = path.resolve(root);
  if (normCandidate === normRoot) return true;
  const rel = path.relative(normRoot, normCandidate);
  return rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function resolveMemberRoleSpec(
  topology: TeamTopology | undefined,
  state: RunState | null,
  role: string,
): TeamRole {
  const effectiveTopology = state?.teamTopology ?? topology;
  const roleSpec =
    resolveTeamRole(effectiveTopology, role) ??
    resolveRole(effectiveTopology, role);
  if (!roleSpec) {
    throw new Error(
      `ERR_ROLE_UNRESOLVED: Role "${role}" cannot be resolved in a flat team topology. Isolate the agent or create a new run with a configured role; legacy tier/anchor/dynamic-role snapshots are not resolved.`,
    );
  }
  return roleSpec;
}

function buildArchiveWarnings(
  workspaceCwd: string,
  runs: readonly RunState[],
): PluginArchiveWarning[] {
  const warnings: PluginArchiveWarning[] = [];
  for (const run of runs) {
    if (isTerminalRunStatus(run.status)) continue;

    const repoMatches =
      isSameOrInsidePath(run.repoRoot, workspaceCwd) ||
      isSameOrInsidePath(workspaceCwd, run.repoRoot);

    const unmergedEntries = run.mergeQueue.filter(
      (entry) => entry.status !== "merged",
    );
    const unmergedAttemptIds = new Set(
      unmergedEntries.map((entry) => entry.attemptId),
    );

    const activeWorktrees = Object.values(run.leases).filter(
      (lease) =>
        lease.worktreePath !== null &&
        ((lease.status !== "completed" && lease.status !== "revoked") ||
          unmergedAttemptIds.has(lease.attemptId)) &&
        (isSameOrInsidePath(lease.worktreePath, workspaceCwd) ||
          repoMatches),
    );

    if (repoMatches) {
      warnings.push({
        code: "orchestrator-active-run",
        message: `Archiving this workspace would interrupt active Orchestrator run "${run.runId}" (status: ${run.status}).`,
      });
    }
    if (activeWorktrees.length > 0) {
      const taskList = activeWorktrees.map((lease) => lease.taskId).join(", ");
      warnings.push({
        code: "orchestrator-unmerged-worktree",
        message: `Orchestrator run "${run.runId}" still has active/unmerged worktree(s) for task(s): ${taskList}.`,
      });
    }
    if (repoMatches && unmergedEntries.length > 0) {
      warnings.push({
        code: "orchestrator-pending-merge",
        message: `Orchestrator run "${run.runId}" has ${unmergedEntries.length} unmerged queue item(s) targeting branch "${run.integrationBranch}".`,
      });
    }
  }
  return warnings;
}

/**
 * Registers the Orchestrator lifecycle hooks on the Paseo plugin
 * server context:
 * - `agent.open.before` (prefix-cache static captain prompt + 8 tools; member prompt + 5 tools + cache env + direct-mcp)
 * - `agent.turn.after` (forwards completed/failed/canceled outcomes to engine.handleHostEvent)
 * - `agent.permission.before` (emits typed `member.attention` event and updates attention state)
 * - `agent.permission.after` lifecycle event (clears attention once Paseo resolves the request)
 * - `agent.close.after` / `agent.archive.after` (cleans up tracked agent refs and notifies engine)
 * - `workspace.archive.before` (returns archive warnings when active runs or unmerged worktrees exist)
 */
export function registerOrchestratorHooks(
  server: PluginServerContext,
  deps: OrchestratorHooksDeps,
): OrchestratorHooksHandle {
  const defaultHostId = deps.defaultHostId ?? DEFAULT_HOST_ID;
  const now = deps.now ?? (() => deps.engine.now());
  const logger = deps.logger ?? deps.engine.logger;
  const toolOptions: OrchestratorToolFactoryOptions = {
    defaultHostId,
    ...deps.toolOptions,
  };

  const captainTools = createCaptainAgentTools(deps.router, toolOptions);
  const delegationCaptainTools = createCaptainAgentTools(deps.router, {
    ...toolOptions,
    toolNames: CAPTAIN_TOOL_NAMES.filter((name) => name !== "orch_merge"),
  });
  const memberTools = createMemberAgentTools(deps.router, toolOptions);
  const activeAgents = new Map<string, AgentRef>();
  const agentRunIndex = new Map<string, string>();
  const turnWaiters = new Map<
    string,
    Set<(outcome: "completed" | "failed" | "canceled") => void>
  >();
  const disposers: Array<() => void> = [];

  const logHookWarning = (
    hookName: string,
    payload: Readonly<Record<string, unknown>>,
    error: unknown,
  ): void => {
    const message = error instanceof Error ? error.message : String(error);
    if (deps.logger) {
      deps.logger.warn("hooks", `${hookName}_failed`, `hooks.${hookName} failed: ${message}`, {
        runId: typeof payload.runId === "string" ? payload.runId : undefined,
        agentId: typeof payload.agentId === "string" ? payload.agentId : undefined,
        details: { ...payload, error: message },
      });
      return;
    }
    console.warn(
      `[orchestrator] hooks.${hookName} failed:`,
      JSON.stringify({ ...payload, error: message }),
    );
  };

  const designerTools: AgentToolDefinition[] = [
    defineAgentTool({
      name: "orch_config_read",
      title: "Read Orchestrator Teams / 读取团队配置",
      description:
        "Read current flat logical teams and live online hosts/providers/models catalog.",
      input: z.object({}),
      execute: async () => {
        if (!deps.readConfig) {
          return toAgentToolResult("Config reader is unavailable.", undefined, true);
        }
        const snapshot = await deps.readConfig();
        return toAgentToolResult(JSON.stringify(snapshot, null, 2), snapshot);
      },
    }),
    defineAgentTool({
      name: "orch_config_save",
      title: "Save Orchestrator Teams / 保存团队配置",
      description:
        "Validate and save an updated flat logical teams array. Pass the full `teams` array; legacy profile/route inputs are rejected.",
      input: z.object({
        teams: TeamTopologySchema.array().optional(),
      }),
      execute: async (input, toolContext) => {
        const agentId = toolContext.agent?.id;
        if (agentId && deps.isPatchTurnActive?.(agentId)) {
          return toAgentToolResult(
            "ERR_CONTRACT_VIOLATION: Direct orch_config_save is forbidden in patch mode; call orch_config_propose_patch instead.",
            {
              ok: false,
              code: "ERR_CONTRACT_VIOLATION",
            },
            true,
          );
        }
        if (!deps.saveConfig) {
          return toAgentToolResult("Config saver is unavailable.", undefined, true);
        }
        if (input.teams === undefined) {
          return toAgentToolResult(
            "Provide `teams` to save; legacy profile/host-routes inputs are no longer accepted.",
            undefined,
            true,
          );
        }
        const res = await deps.saveConfig(input, toolContext.paseo);
        const payload = { ok: true, ...res };
        return toAgentToolResult(JSON.stringify(payload), payload);
      },
    }),
    defineAgentTool({
      name: "orch_config_propose_patch",
      title: "Propose Config Patch / 提议配置补丁",
      description:
        "Propose strongly typed ConfigPatchOp[] changes into the current patch-mode in-memory draft slot without writing to disk.",
      input: ConfigProposePatchInputSchema,
      execute: async (input, toolContext) => {
        const agentId = toolContext.agent?.id;
        if (!agentId || !deps.proposePatch) {
          return toAgentToolResult(
            "ERR_CONTRACT_VIOLATION: orch_config_propose_patch is unavailable outside an active patch-mode turn.",
            {
              ok: false,
              code: "ERR_CONTRACT_VIOLATION",
            },
            true,
          );
        }
        const res = deps.proposePatch(agentId, input);
        if (!res.ok) {
          return toAgentToolResult(
            res.error ?? "ERR_CONTRACT_VIOLATION: Patch proposal rejected.",
            {
              ok: false,
              code: "ERR_CONTRACT_VIOLATION",
            },
            true,
          );
        }
        const payload = { ok: true, opCount: input.ops.length };
        return toAgentToolResult(JSON.stringify(payload), payload);
      },
    }),
  ];

  const notifyTurnWaiters = (
    agentId: string,
    outcome: "completed" | "failed" | "canceled",
  ): void => {
    const set = turnWaiters.get(agentId);
    if (!set) return;
    turnWaiters.delete(agentId);
    for (const resolve of set) {
      resolve(outcome);
    }
  };

  const waitForTurn = (
    agentId: string,
    timeoutMs: number,
  ): Promise<"completed" | "failed" | "canceled" | "timeout"> =>
    new Promise((resolve) => {
      let settled = false;
      const done = (result: "completed" | "failed" | "canceled" | "timeout") => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const set = turnWaiters.get(agentId);
        if (set) {
          set.delete(onOutcome);
          if (set.size === 0) turnWaiters.delete(agentId);
        }
        resolve(result);
      };
      const onOutcome = (outcome: "completed" | "failed" | "canceled") => done(outcome);
      let set = turnWaiters.get(agentId);
      if (!set) {
        set = new Set();
        turnWaiters.set(agentId, set);
      }
      set.add(onOutcome);
      const timer = setTimeout(() => done("timeout"), Math.max(1000, timeoutMs));
    });

  async function readWorkspaceConfigDirect(
    workspaceId: string | null | undefined,
    paseo?: PaseoApi,
  ): Promise<WorkspaceTeamConfig | null> {
    if (!workspaceId) return null;
    const wsApi = paseo?.workspaces;
    if (!wsApi || typeof wsApi.ref !== "function") return null;
    try {
      const handle = wsApi.ref(workspaceId);
      if (!handle) return null;
      let snapshot = handle.current();
      if (!snapshot && typeof handle.refresh === "function") {
        snapshot = await handle.refresh();
      }
      const raw = snapshot !== null ? (snapshot.metadata ?? null) : (handle.metadata ?? null);
      return parseWorkspaceTeamMetadata(raw);
    } catch {
      return null;
    }
  }

  async function resolveWorkspaceConfig(
    workspaceId: string | null | undefined,
    paseo?: PaseoApi,
  ): Promise<WorkspaceTeamConfig | null> {
    if (!workspaceId) return null;
    if (deps.resolveWorkspaceTeam) {
      try {
        return await deps.resolveWorkspaceTeam(workspaceId, paseo);
      } catch {
        return null;
      }
    }
    return await readWorkspaceConfigDirect(workspaceId, paseo);
  }

  async function resolveTeamCatalog(
    request: PluginSessionOpenRequest,
    paseo?: PaseoApi,
    workspaceTeam?: WorkspaceTeamConfig | null,
  ): Promise<readonly { name: string; description: string }[]> {
    let base: readonly { name: string; description: string }[];
    if (deps.getTeamCatalog) {
      base = await deps.getTeamCatalog(request);
    } else {
      const teams = await deps.engine.deps.loadTeams(request.cwd).catch(() => ({}));
      base = Object.values(teams).map((team) => ({
        name: team.name,
        description: team.description,
      }));
    }
    const config =
      workspaceTeam === undefined
        ? await resolveWorkspaceConfig(request.workspaceId, paseo)
        : workspaceTeam;
    const merged = base.map((entry) => ({ ...entry }));
    if (config) {
      const overlay = {
        name: config.topology.name,
        description: config.topology.description,
      };
      const index = merged.findIndex((entry) => entry.name === overlay.name);
      if (index >= 0) merged[index] = overlay;
      else merged.push(overlay);
    }
    // Keep same-name overrides in place and sort identically to the core
    // static-prefix builder so the frozen prefix stays stable.
    return merged.sort(
      (a, b) =>
        (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) ||
        (a.description < b.description ? -1 : a.description > b.description ? 1 : 0),
    );
  }

  async function resolveDirectMcpForMember(
    request: PluginSessionOpenRequest,
    labels: {
      runId?: string;
      role?: string;
      taskId?: string;
      attemptId?: string;
    },
    state: RunState | null,
  ): Promise<SpawnAgentSpec["mcpEndpoint"] | undefined> {
    if (deps.resolveMcpEndpoint) {
      return await deps.resolveMcpEndpoint(request, labels);
    }
    if (!labels.runId || !labels.role || !labels.attemptId || !state) {
      return undefined;
    }
    const lease = state.leases[labels.attemptId];
    const taskId = labels.taskId ?? lease?.taskId;
    if (!taskId) return undefined;
    const leaseEpoch = lease?.leaseEpoch ?? state.tasks[taskId]?.leaseEpoch ?? 1;
    const mcpSettings = await deps.engine.resolveMcpHostSettings();
    return buildMcpEndpointForLease(deps.engine, mcpSettings, {
      runId: labels.runId,
      taskId,
      attemptId: labels.attemptId,
      leaseEpoch,
      role: labels.role,
    });
  }

  function removeTrackedAgent(agent: PluginHookAgent): AgentRef {
    const tracked = activeAgents.get(agent.id);
    if (tracked) {
      activeAgents.delete(agent.id);
      deps.onAgentRemoved?.(tracked);
      return tracked;
    }
    return agentRefFromHookAgent(agent, defaultHostId);
  }

  async function isMemberAlreadyRetired(
    agent: PluginHookAgent,
    agentRef: AgentRef,
  ): Promise<boolean> {
    const isRetiredInRun = async (runId: string): Promise<boolean> => {
      const state = await deps.engine.deps.store
        .loadSnapshot(runId)
        .catch(() => null);
      if (!state) return false;
      const member = Object.values(state.members).find((entry) =>
        agentRefEquals(entry.agentRef, agentRef),
      );
      return member?.state === "retired";
    };
    const indexedRunId = agentRunIndex.get(agent.id);
    if (indexedRunId) return await isRetiredInRun(indexedRunId);
    const runIds = await deps.engine.deps.store
      .listRunIds()
      .catch(() => [] as string[]);
    for (const runId of runIds) {
      if (await isRetiredInRun(runId)) return true;
    }
    return false;
  }

  // 1. agent.open.before — MUST stay read-only wrt the opening agent and never mutate request.capabilities
  disposers.push(
    server.addHook("agent.open.before", async ({ request }, context) => {
      capturing(context);
      const kind = classifyAgentKind(request.labels, request.metadata);
      if (kind === null) return;

      const agentRef = agentRefFromOpenRequest(request, defaultHostId);
      activeAgents.set(request.agentId, agentRef);
      const openRunId = readLabel(request.labels, "orchestrator.run", "runId");
      if (openRunId) {
        agentRunIndex.set(request.agentId, openRunId);
      }
      const promptAlreadyInjected =
        readLabel(request.labels, SYSTEM_PROMPT_INJECTED_LABEL) ===
        SYSTEM_PROMPT_INJECTED_VALUE;

      let appendSystemPrompt = request.appendSystemPrompt
        ? [...request.appendSystemPrompt]
        : undefined;
      let tools = [...request.tools];
      let env: Record<string, string> = { ...request.env };
      // Only return *new* MCP servers added by this plugin; echoing keys from
      // `request.mcpServers` causes Paseo to reject with a saved-config collision.
      const mcpServers: PluginSessionOpenRequest["mcpServers"] = {};

      if (kind === "team-designer") {
        tools = mergeTools(tools, designerTools, []);
        if (!promptAlreadyInjected) {
          appendSystemPrompt = appendUniquePrompt(
            appendSystemPrompt,
            TEAM_DESIGNER_SYSTEM_PROMPT,
            true,
          );
        }
      } else if (kind === "captain") {
        if (request.capabilities.appendSystemPrompt && !promptAlreadyInjected) {
          const workspaceTeam = await resolveWorkspaceConfig(
            request.workspaceId,
            context.paseo,
          );
          const catalog = await resolveTeamCatalog(
            request,
            context.paseo,
            workspaceTeam,
          );
          const lang =
            deps.defaultLanguage ?? deps.engine.deps.defaultLanguage ?? "zh";
          // Prefix-cache invariant: static prefix depends ONLY on sorted teamCatalog + lang.
          const staticPrefix = buildStaticCaptainSystemPrompt(catalog, lang);
          appendSystemPrompt = appendUniquePrompt(
            appendSystemPrompt,
            staticPrefix,
            true,
          );
          // Session-level composer preset binding appended after staticPrefix (fixed for session lifetime).
          const bindingNote = buildSessionBindingNote(
            request.metadata,
            lang,
            workspaceTeam,
          );
          if (bindingNote) {
            appendSystemPrompt = appendUniquePrompt(
              appendSystemPrompt,
              bindingNote,
              false,
            );
          }
        }
        if (request.capabilities.tools) {
          const captainRun = openRunId
            ? await deps.engine.getRun(openRunId).catch(() => null)
            : null;
          tools = mergeTools(
            tools,
            captainRun?.mode === "delegation" ? delegationCaptainTools : captainTools,
            request.capabilities.disabledTools,
          );
        }
      } else {
        const runId = openRunId;
        const role =
          readLabel(request.labels, "orchestrator.role", "role") ?? "member";
        const taskId = readLabel(request.labels, "orchestrator.task", "taskId");
        const attemptId = readLabel(
          request.labels,
          "orchestrator.attempt",
          "attemptId",
          "attempt",
        );

        const state = runId
          ? await deps.engine.getRun(runId).catch(() => null)
          : null;
        let topology = state?.teamTopology;
        if (!topology && state) {
          const teams: Record<string, TeamTopology> = await deps.engine.deps
            .loadTeams(state.repoRoot)
            .catch(() => ({}));
          topology = teams[state.teamName];
        }

        if (request.capabilities.appendSystemPrompt && !promptAlreadyInjected) {
          const roleSpec = resolveMemberRoleSpec(topology, state, role);
          const lang =
            state?.language ??
            deps.defaultLanguage ??
            deps.engine.deps.defaultLanguage ??
            "zh";
          const memberPrompt = buildMemberSystemPrompt(
            role,
            roleSpec,
            resolveRolePresetPrompt(roleSpec),
            lang,
            state?.teamName,
          );
          appendSystemPrompt = appendUniquePrompt(
            appendSystemPrompt,
            memberPrompt,
            false,
          );
        }

        if (request.capabilities.tools) {
          tools = mergeTools(
            tools,
            memberTools,
            request.capabilities.disabledTools,
          );
        }

        if (deps.getCacheEnv) {
          const cacheEnv = await deps.getCacheEnv(request);
          env = mergeMissingEnv(env, cacheEnv);
        }

        if (
          request.capabilities.mcpServers &&
          !request.mcpServers[MCP_SERVER_KEY] &&
          (deps.resolveMcpEndpoint !== undefined || !request.capabilities.tools)
        ) {
          const endpoint = await resolveDirectMcpForMember(
            request,
            { runId, role, taskId, attemptId },
            state,
          );
          if (endpoint) {
            mcpServers[MCP_SERVER_KEY] = {
              type: "http",
              url: endpoint.url,
              headers: { Authorization: `Bearer ${endpoint.bearerToken}` },
            };
          }
        }
      }

      return {
        agentId: request.agentId,
        workspaceId: request.workspaceId,
        provider: request.provider,
        cwd: request.cwd,
        reason: request.reason,
        purpose: request.purpose,
        title: request.title,
        labels: request.labels,
        ...(appendSystemPrompt !== undefined ? { appendSystemPrompt } : {}),
        tools,
        env,
        mcpServers,
      };
    }),
  );

  // 2. agent.turn.after — forward turn outcome to engine.handleHostEvent and notify waiters
  disposers.push(
    server.addHook("agent.turn.after", async ({ agent, outcome }, context) => {
      capturing(context);
      if (isSidecarAgent(agent)) return;
      notifyTurnWaiters(agent.id, outcome.kind);
      deps.onAgentTurnAfter?.(agent.id);
      const runId = agentRunIndex.get(agent.id) ?? null;
      const agentRef =
        activeAgents.get(agent.id) ??
        agentRefFromHookAgent(agent, defaultHostId);
      const at = now();

      if (outcome.kind === "canceled") {
        const reason = outcome.reason ?? "canceled";
        if (deps.logger) {
          deps.logger.warn("hooks", "turn_canceled", `Agent turn canceled (${reason})`, {
            runId: runId ?? undefined,
            agentId: agent.id,
            details: { workspaceId: agent.workspaceId, outcome: outcome.kind, reason, at },
          });
        } else {
          console.warn(
            "[orchestrator] hooks.agent.turn.after canceled:",
            JSON.stringify({
              agentId: agent.id,
              workspaceId: agent.workspaceId,
              runId,
              outcome: outcome.kind,
              reason,
              at,
            }),
          );
        }
        await deps.engine
          .handleHostEvent({ type: "turn_canceled", agentRef, reason, at })
          .catch((error) =>
            logHookWarning("agent.turn.after", { agentId: agent.id, runId, outcome: outcome.kind }, error),
          );
        return;
      }

      logger.debug("hooks", "turn_after", `agent.turn.after outcome=${outcome.kind}`, {
        runId: runId ?? undefined,
        agentId: agent.id,
        details: { outcome: outcome.kind },
      });

      if (outcome.kind === "completed") {
        await deps.engine
          .handleHostEvent({ type: "turn_finished", agentRef, at })
          .catch((error) =>
            logHookWarning("agent.turn.after", { agentId: agent.id, runId, outcome: outcome.kind }, error),
          );
        return;
      }

      if (outcome.kind === "failed") {
        await deps.engine
          .handleHostEvent({
            type: "provider_error",
            agentRef,
            trigger: classifyFallbackTrigger(outcome.error),
            message: outcome.error.message,
            at,
          })
          .catch((error) =>
            logHookWarning("agent.turn.after", { agentId: agent.id, runId, outcome: outcome.kind }, error),
          );
        return;
      }
    }),
  );

  // 3. agent.permission.before — one atomic write for `member.attention` + member state
  disposers.push(
    server.addHook(
      "agent.permission.before",
      async ({ agent, request }, context) => {
        capturing(context);
        if (isSidecarAgent(agent)) {
          const agentApi = context.paseo?.agents;
          if (
            agentApi &&
            typeof agentApi.ref === "function" &&
            typeof request.id === "string" &&
            request.id.trim().length > 0
          ) {
            const handle = agentApi.ref(agent.id);
            if (handle && typeof handle.respondToPermission === "function") {
              await handle
                .respondToPermission({
                  requestId: request.id,
                  response: {
                    behavior: "deny",
                    message: SIDECAR_PERMISSION_DENY_MESSAGE,
                  },
                })
                .catch((error) =>
                  logHookWarning(
                    "agent.permission.before.sidecar_deny",
                    { agentId: agent.id, requestId: request.id },
                    error,
                  ),
                );
            }
          }
          return;
        }
        const agentRef =
          activeAgents.get(agent.id) ??
          agentRefFromHookAgent(agent, defaultHostId);
        const at = now();
        const reason =
          request.title?.trim() ||
          request.description?.trim() ||
          `${request.kind}:${request.name}`;

        const emitAttentionInRun = async (
          runId: string,
        ): Promise<{ runId: string; role: string } | null> => {
          let matched: { runId: string; role: string } | null = null;
          await deps.engine.deps.store.withRunLock(runId, async () => {
            const state = await deps.engine.deps.store.loadSnapshot(runId);
            if (!state || state.status !== "active") return;
            const member = Object.values(state.members).find((entry) =>
              agentRefEquals(entry.agentRef, agentRef),
            );
            if (!member) return;
            const nextSeq = state.eventSeq + 1;
            const event: OrchEvent = {
              seq: nextSeq,
              runId: state.runId,
              at,
              type: "member.attention",
              role: member.role,
              agentRef: member.agentRef,
              reason,
            };
            const nextState: RunState = {
              ...state,
              eventSeq: nextSeq,
              members: {
                ...state.members,
                [member.role]: {
                  ...member,
                  state: "attention",
                  lastSeenAt: at,
                },
              },
              updatedAt: at,
            };
            await deps.engine.persistAndEmit(nextState, [event]);
            matched = { runId, role: member.role };
          });
          return matched;
        };

        // The runId index avoids scanning every run's lock for the common tracked-agent path.
        const indexedRunId = agentRunIndex.get(agent.id);
        let matched = indexedRunId ? await emitAttentionInRun(indexedRunId) : null;
        if (!matched) {
          // Unknown agents (e.g. reloaded before the index was populated) fall back to a scan.
          const runIds = await deps.engine.deps.store.listRunIds();
          for (const runId of runIds) {
            if (runId === indexedRunId) continue;
            matched = await emitAttentionInRun(runId);
            if (matched) break;
          }
        }
        if (matched) {
          agentRunIndex.set(agent.id, matched.runId);
          const reqId =
            typeof request.id === "string" && request.id.trim().length > 0
              ? request.id.trim()
              : "no-id";
          const dedupKey = `permission_waiting:${matched.runId}:${matched.role}:${reqId}:${normalizeDedupSegment(reason)}`;
          logger.info("hooks", "permission_waiting", `Role "${matched.role}" waiting for permission: ${reason}`, {
            runId: matched.runId,
            role: matched.role,
            agentId: agent.id,
            details: { requestId: reqId, dedupKey },
          });
          await deps.engine
            .notifyCaptain(
              matched.runId,
              `[permission_waiting] Role "${matched.role}" needs attention: ${reason}`,
              dedupKey,
            )
            .catch((error) =>
              logHookWarning("agent.permission.before", { agentId: agent.id, runId: matched?.runId }, error),
            );
        }
      },
    ),
  );

  // 3b. agent.permission.after — clear the attention flag once Paseo resolves the request.
  // Paseo exposes permission.after through the lifecycle-event alias
  // `agent.permission_resolved`; subscribing via `on` keeps the addHook registry
  // (the 6 documented hooks) unchanged for existing consumers.
  const onPermissionResolved = (
    server as unknown as {
      on?: (
        name: "agent.permission_resolved",
        handler: (
          event: { agent: PluginHookAgent; requestId: string },
          context: PluginHookContext,
        ) => unknown,
      ) => () => void;
    }
  ).on;
  if (typeof onPermissionResolved === "function") {
    disposers.push(
      onPermissionResolved.call(
        server,
        "agent.permission_resolved",
        async ({ agent }, context) => {
          capturing(context);
          if (isSidecarAgent(agent)) return;
          const agentRef =
            activeAgents.get(agent.id) ??
            agentRefFromHookAgent(agent, defaultHostId);
          const runId = agentRunIndex.get(agent.id);
          if (!runId) return;
          const at = now();
          await deps.engine.deps.store
            .withRunLock(runId, async () => {
              const state = await deps.engine.deps.store.loadSnapshot(runId);
              if (!state || isTerminalRunStatus(state.status)) return;
              const member = Object.values(state.members).find((entry) =>
                agentRefEquals(entry.agentRef, agentRef),
              );
              if (!member || member.state !== "attention") return;
              const activeLease = member.activeAttemptId
                ? state.leases[member.activeAttemptId]
                : undefined;
              const nextMemberState =
                activeLease?.status === "waiting_dependency"
                  ? "attention"
                  : activeLease &&
                      (activeLease.status === "active" ||
                        activeLease.status === "stalled")
                    ? "working"
                    : "idle";
              const nextState = clearCaptainDedupPrefix(
                {
                  ...state,
                  members: {
                    ...state.members,
                    [member.role]: {
                      ...member,
                      state: nextMemberState,
                      lastSeenAt: at,
                    },
                  },
                  updatedAt: at,
                },
                `permission_waiting:${runId}:${member.role}:`,
              );
              await deps.engine.persistAndEmit(nextState, []);
            })
            .catch((error) =>
              logHookWarning(
                "agent.permission.after",
                { agentId: agent.id, runId },
                error,
              ),
            );
        },
      ),
    );
  }

  // 4. agent.close.after & agent.archive.after — clean tracked refs and notify engine
  disposers.push(
    server.addHook("agent.close.after", async ({ agent }, context) => {
      capturing(context);
      if (isSidecarAgent(agent)) return;
      deps.onAgentClosed?.(agent.id);
      const agentRef = removeTrackedAgent(agent);
      if (await isMemberAlreadyRetired(agent, agentRef)) {
        if (deps.logger) {
          deps.logger.debug("hooks", "close_dedupe", `Skipped duplicate close.after for retired agent "${agent.id}"`, {
            runId: agentRunIndex.get(agent.id) ?? undefined,
            agentId: agent.id,
          });
        } else {
          console.info(
            "[orchestrator] hooks.close.after dedupe:",
            JSON.stringify({ agentId: agent.id, runId: agentRunIndex.get(agent.id) ?? null }),
          );
        }
        return;
      }
      logger.info("hooks", "agent_close_after", `agent.close.after for "${agent.id}"`, {
        runId: agentRunIndex.get(agent.id) ?? undefined,
        agentId: agent.id,
      });
      await deps.engine
        .handleHostEvent({ type: "agent_closed", agentRef, at: now() })
        .catch((error) =>
          logHookWarning("agent.close.after", { agentId: agent.id }, error),
        );
    }),
  );

  disposers.push(
    server.addHook("agent.archive.after", async ({ agent }, context) => {
      capturing(context);
      if (isSidecarAgent(agent)) return;
      deps.onAgentClosed?.(agent.id);
      const agentRef = removeTrackedAgent(agent);
      if (await isMemberAlreadyRetired(agent, agentRef)) {
        if (deps.logger) {
          deps.logger.debug("hooks", "archive_dedupe", `Skipped duplicate archive.after for retired agent "${agent.id}"`, {
            runId: agentRunIndex.get(agent.id) ?? undefined,
            agentId: agent.id,
          });
        } else {
          console.info(
            "[orchestrator] hooks.archive.after dedupe:",
            JSON.stringify({ agentId: agent.id, runId: agentRunIndex.get(agent.id) ?? null }),
          );
        }
        return;
      }
      logger.info("hooks", "agent_archive_after", `agent.archive.after for "${agent.id}"`, {
        runId: agentRunIndex.get(agent.id) ?? undefined,
        agentId: agent.id,
      });
      await deps.engine
        .handleHostEvent({ type: "agent_closed", agentRef, at: now() })
        .catch((error) =>
          logHookWarning("agent.archive.after", { agentId: agent.id }, error),
        );
    }),
  );

  // 5. workspace.archive.before — warn before archiving active runs or unmerged worktrees
  disposers.push(
    server.addHook(
      "workspace.archive.before",
      async ({ workspace }, context) => {
        capturing(context);
        const runs = await deps.engine.listRuns();
        const warnings = buildArchiveWarnings(workspace.cwd, runs);
        return { warnings };
      },
    ),
  );

  return {
    dispose() {
      for (const dispose of disposers.splice(0)) {
        try {
          dispose();
        } catch {
          // Best-effort cleanup during plugin unload.
        }
      }
      activeAgents.clear();
      agentRunIndex.clear();
    },
    getTrackedAgentRefs() {
      return new Map(activeAgents);
    },
    waitForTurn,
  };
}
