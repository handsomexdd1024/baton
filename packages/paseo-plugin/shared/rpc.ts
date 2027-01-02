import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import {
  AssistRecipeIdSchema,
  CommLogEntrySchema,
  ConfigPatchOpSchema,
  DryRunValidationSchema,
  EpochMsSchema,
  HumanGateSchema,
  MergeStrategySchema,
  OrchEventSchema,
  ReviewPolicySchema,
  RunModeSchema,
  RunStateSchema,
  RunStatusSchema,
  SemanticDiffEntrySchema,
  SharedNoteKeySchema,
  SharedNoteMetaSchema,
  SkillScopeSchema,
  TaskAmendInputSchema,
  TeamTopologySaveInputSchema,
  TeamTopologySchema,
  VerifySlotNameSchema,
  WorkspaceRoleSkillsSchema,
  WorkspaceTeamConfigSchema,
  type SkillScope,
} from "./contracts.js";
import { WorkspaceRoleSkillOverridesSchema } from "./settings.js";

const RunIdSchema = z.string().min(1);

// Shared UI-facing projections (kept wire-compatible with protocol entities)

export const RunFinalReviewStatusSchema = z.enum([
  "not_required",
  "pending",
  "passed",
]);

export const FinalReviewBlockerReasonSchema = z.enum([
  "implementation_incomplete",
  "final_review_required",
  "final_review_quorum_incomplete",
  "final_review_stale_or_not_passed",
  "final_review_target_unavailable",
]);

/** Compact run row used by the Runs screen and wake responses. */
export const RunSummarySchema = z.object({
  runId: RunIdSchema,
  teamName: z.string().min(1),
  displayName: z.string().min(1).optional(),
  customDisplayName: z.boolean().default(false),
  mode: RunModeSchema,
  modeLocked: z.boolean().default(true),
  enabledRoles: z.array(z.string().min(1)).default([]),
  enabledRolesBounded: z.boolean().optional(),
  gate: HumanGateSchema,
  mergeStrategy: MergeStrategySchema.default("rebase"),
  status: RunStatusSchema,
  repoRoot: z.string().min(1),
  baseBranch: z.string().min(1),
  integrationBranch: z.string().min(1),
  taskCount: z.number().int().nonnegative(),
  activeTaskCount: z.number().int().nonnegative(),
  stalledTaskCount: z.number().int().nonnegative(),
  waitingTaskCount: z.number().int().nonnegative().default(0),
  activeMemberCount: z.number().int().nonnegative(),
  pendingApprovalCount: z.number().int().nonnegative(),
  finalReviewStatus: RunFinalReviewStatusSchema.optional(),
  reviewPolicy: ReviewPolicySchema.optional(),
  closeReason: z.string().optional(),
  closeWarnings: z.array(z.string()).optional(),
  updatedAt: EpochMsSchema,
});

/** Host row matching the server `HostInfo` shape without importing server code. */
export const CatalogHostSchema = z.object({
  hostId: z.string().min(1),
  label: z.string().min(1),
  online: z.boolean(),
  capabilities: z.array(z.string()),
  /** Native Paseo serverId for cross-host navigation; null for local-only hosts. */
  serverId: z.string().nullable().optional(),
  registrationId: z.string().min(1).optional(),
  metadata: z.record(z.string(), z.string()).optional(),
});

/** Provider/model catalog row matching the server `ProviderCatalogEntry` shape. */
export const CatalogProviderSchema = z.object({
  hostId: z.string().min(1),
  provider: z.string().min(1),
  ready: z.boolean(),
  models: z.array(
    z.object({
      id: z.string().min(1),
      label: z.string().min(1),
      thinkingOptions: z
        .array(z.object({ id: z.string().min(1) }))
        .optional(),
    }),
  ),
  capabilities: z.object({
    supportsReasoningEffort: z.boolean(),
    supportsToolPolicies: z.boolean(),
    supportsMcpServers: z.boolean(),
    supportsAppendSystemPrompt: z.boolean(),
    supportsReadOnlySandbox: z.boolean().optional(),
  }),
});

/** Workspace row returned by `orch.catalog` for 1-click Captain creation. */
export const CatalogWorkspaceSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  title: z.string().nullable().optional(),
  directory: z.string(),
  branch: z.string().nullable().optional(),
});

/** Agent profile row surfaced by `orch.catalog` for workspace team configuration. */
export const CatalogProfileSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    /** Discriminator of the host whose AgentProfile ID namespace defines this row. */
    hostId: z.string().min(1).optional(),
    icon: z.string().optional(),
    color: z.string().optional(),
    provider: z.string().min(1),
    model: z.string().optional(),
    modeId: z.string().optional(),
    thinkingOptionId: z.string().optional(),
    featureValues: z.record(z.string(), z.unknown()).optional(),
    options: z.record(z.string(), z.unknown()).optional(),
    systemPrompt: z.string().optional(),
    notes: z.string().optional(),
  })
  .passthrough();
export type CatalogProfile = z.infer<typeof CatalogProfileSchema>;

/** Result returned by `orch.merge.action` for `deliver`. */
export const MergeDeliveryResultSchema = z.object({
  ok: z.boolean(),
  targetBranch: z.string().min(1),
  commit: z.string().min(1).optional(),
  error: z.string().optional(),
  warnings: z.array(z.string()).optional(),
  failedSlot: VerifySlotNameSchema.optional(),
  skippedFullVerify: z.boolean().optional(),
  skipReason: z.string().optional(),
});

export const HostSettingsSourceSchema = z.enum(["settings", "defaults"]);

/** Structured legacy migration issue shown alongside teams defaults/recovery state. */
export const TeamsMigrationIssueSchema = z.object({
  code: z.enum([
    "LEGACY_PARSE_ERROR",
    "LEGACY_TEAM_INVALID",
    "LEGACY_TEAM_EMPTY",
    "UNRESOLVED_ROLE_POLICY",
    "UNRESOLVED_TIER_ROUTE",
    "DUPLICATE_ROLE_CONFLICT",
    "UNSUPPORTED_THINKING",
  ]),
  teamId: z.string().optional(),
  teamName: z.string(),
  roleId: z.string().optional(),
  tier: z.string().optional(),
  message: z.string().min(1),
});

export const TeamsMigrationReportSchema = z.object({
  version: z.literal(1),
  migratedAt: z.number().int().nonnegative(),
  issues: z.array(TeamsMigrationIssueSchema),
  backupPaths: z.array(z.string()),
  sourcePaths: z.array(z.string()),
});

/**
 * Disk-backed migration state attached to `orch.teams.read` without changing
 * the existing `teams` / `revision` / `source` shape.
 */
export const TeamsMigrationStatusSchema = z.object({
  teams: z.array(TeamTopologySchema).nullable(),
  source: z.enum(["teams", "migrated", "migration-failed", "defaults"]),
  warnings: z.array(z.string()),
  migration: TeamsMigrationReportSchema.nullable(),
  recoveryRequired: z.boolean(),
});
export type TeamsMigrationStatus = z.infer<typeof TeamsMigrationStatusSchema>;

// orch.wake — liveness/reconcile endpoint for the plugin server

export const OrchWakeInputSchema = z.object({ runId: RunIdSchema.optional() });
export const OrchWakeOutputSchema = z.object({
  ok: z.boolean(),
  bootId: z.string().min(1),
  activeRunIds: z.array(RunIdSchema),
  reconciledRunIds: z.array(RunIdSchema),
});
export const orchWakeRpc = defineRpc({
  name: "orch.wake",
  input: OrchWakeInputSchema,
  output: OrchWakeOutputSchema,
});

// orch.catalog — raw hosts, provider/model catalog and global MCP status.

export const OrchCatalogInputSchema = z.object({
  hostId: z.string().min(1).optional(),
  refresh: z.boolean().optional(),
});

/** MCP HTTP server health snapshot surfaced by `orch.catalog` (AUD-45). */
export const CatalogMcpStatusSchema = z.object({
  state: z.enum(["running", "disabled", "error"]),
  /** Bound endpoint when running (or the last attempted/configured address). */
  address: z.string().min(1).nullable(),
  lastError: z.string().nullable().optional(),
});
export type CatalogMcpStatus = z.infer<typeof CatalogMcpStatusSchema>;

export const OrchCatalogOutputSchema = z.object({
  hosts: z.array(CatalogHostSchema),
  providers: z.array(CatalogProviderSchema),
  workspaces: z.array(CatalogWorkspaceSchema).optional(),
  mcpStatus: CatalogMcpStatusSchema.optional(),
  profiles: z.array(CatalogProfileSchema).optional(),
});
export const orchCatalogRpc = defineRpc({
  name: "orch.catalog",
  input: OrchCatalogInputSchema,
  output: OrchCatalogOutputSchema,
});

// orch.runs.list / orch.run.detail

export const OrchRunsListInputSchema = z.object({ includeClosed: z.boolean().optional() });
export const OrchRunsListOutputSchema = z.object({
  runs: z.array(RunSummarySchema),
});
export const orchRunsListRpc = defineRpc({
  name: "orch.runs.list",
  input: OrchRunsListInputSchema,
  output: OrchRunsListOutputSchema,
});

export const OrchRunDetailInputSchema = z.object({ runId: RunIdSchema });
export const OrchRunDetailOutputSchema = z.object({
  run: RunStateSchema,
  commLog: z.array(CommLogEntrySchema).default([]),
  commTruncated: z.boolean().default(false),
  totalComm: z.number().int().nonnegative().default(0),
  sharedNotes: z.array(SharedNoteMetaSchema).default([]),
  events: z.array(OrchEventSchema).optional(),
  eventsTruncated: z.boolean(),
  totalEvents: z.number().int().nonnegative(),
});
export const orchRunDetailRpc = defineRpc({
  name: "orch.run.detail",
  input: OrchRunDetailInputSchema,
  output: OrchRunDetailOutputSchema,
});

// orch.run.control — pause | resume | resume_captain_wake | kickoff | set_gate | close | set_merge_strategy | gc

const RunControlStateActionSchema = z.enum([
  "pause",
  "resume",
  "resume_captain_wake",
  "kickoff",
  "set_gate",
  "set_review_policy",
  "complete",
  "close",
  "force_close",
  "set_merge_strategy",
]);

export const OrchRunControlInputSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("pause"),
    runId: RunIdSchema,
    reason: z.string().optional(),
  }),
  z.object({
    action: z.literal("resume"),
    runId: RunIdSchema,
    reason: z.string().optional(),
  }),
  z.object({
    action: z.literal("resume_captain_wake"),
    runId: RunIdSchema,
    reason: z.string().optional(),
  }),
  z.object({
    action: z.literal("kickoff"),
    runId: RunIdSchema,
    userConfirmation: z.string().optional(),
  }),
  z.object({
    action: z.literal("set_gate"),
    runId: RunIdSchema,
    gate: HumanGateSchema,
    reason: z.string().optional(),
  }),
  z.object({
    action: z.literal("set_review_policy"),
    runId: RunIdSchema,
    reviewPolicy: ReviewPolicySchema,
    reason: z.string().optional(),
  }),
  z.object({
    action: z.literal("complete"),
    runId: RunIdSchema,
    reason: z.string().optional(),
  }),
  z.object({
    action: z.literal("close"),
    runId: RunIdSchema,
    reason: z.string().optional(),
    force: z.boolean().optional(),
  }),
  z.object({
    action: z.literal("force_close"),
    runId: RunIdSchema,
    reason: z.string().optional(),
  }),
  z.object({
    action: z.literal("set_merge_strategy"),
    runId: RunIdSchema,
    mergeStrategy: MergeStrategySchema,
  }),
  z.object({
    action: z.literal("gc"),
    runId: RunIdSchema.optional(),
  }),
]);

export const OrchRunControlOutputSchema = z.union([
  z.object({
    ok: z.literal(true).optional(),
    action: RunControlStateActionSchema,
    run: RunStateSchema,
    forced: z.boolean().optional(),
    warnings: z.array(z.string()).optional(),
    finalGateReleased: z.boolean().optional(),
    addedAllowedRoles: z.array(z.string()).optional(),
  }),
  z.object({
    ok: z.literal(false),
    action: RunControlStateActionSchema,
    code: z.string().optional(),
    message: z.string(),
    hint: z.string().optional(),
    nextSteps: z.array(z.string()).optional(),
    requiresForce: z.boolean().optional(),
    finalReviewReason: FinalReviewBlockerReasonSchema.optional(),
  }),
  z.object({
    action: z.literal("gc"),
    removedPaths: z.array(z.string()),
    removedBranches: z.array(z.string()),
  }),
]);

export const orchRunControlRpc = defineRpc({
  name: "orch.run.control",
  input: OrchRunControlInputSchema,
  output: OrchRunControlOutputSchema,
});

// orch.task.action — amend | reassign | cancel

export const OrchTaskActionInputSchema = z.discriminatedUnion("action", [
  TaskAmendInputSchema.extend({ action: z.literal("amend") }),
  z.object({
    action: z.literal("reassign"),
    runId: RunIdSchema,
    taskId: z.string().min(1),
    targetRole: z.string().min(1),
    reason: z.string().min(1),
  }),
  z.object({
    action: z.literal("cancel"),
    runId: RunIdSchema,
    taskId: z.string().min(1),
    reason: z.string().min(1),
  }),
]);

export const OrchTaskActionOutputSchema = z.object({
  action: z.enum(["amend", "reassign", "cancel"]),
  run: RunStateSchema,
});
export const orchTaskActionRpc = defineRpc({
  name: "orch.task.action",
  input: OrchTaskActionInputSchema,
  output: OrchTaskActionOutputSchema,
});

// orch.merge.action — retry | resolve | deliver

export const OrchMergeActionInputSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("retry"),
    runId: RunIdSchema,
    entryId: z.string().min(1),
  }),
  z.object({
    action: z.literal("resolve"),
    runId: RunIdSchema,
    entryId: z.string().min(1),
    integratorRole: z.string().min(1).optional(),
  }),
  z.object({
    action: z.literal("deliver"),
    runId: RunIdSchema,
    targetBranch: z.string().min(1).optional(),
    requireClean: z.boolean().optional(),
    skipFullVerify: z.boolean().optional(),
    skipReason: z.string().optional(),
  }),
]);

export const OrchMergeActionOutputSchema = z.union([
  z.object({
    action: z.enum(["retry", "resolve"]),
    run: RunStateSchema,
  }),
  z.object({
    action: z.literal("deliver"),
    delivery: MergeDeliveryResultSchema,
  }),
]);

export const orchMergeActionRpc = defineRpc({
  name: "orch.merge.action",
  input: OrchMergeActionInputSchema,
  output: OrchMergeActionOutputSchema,
});

// orch.approval.resolve

export const OrchApprovalResolveInputSchema = z.object({
  runId: RunIdSchema,
  approvalId: z.string().min(1),
  status: z.enum(["approved", "rejected"]),
  feedback: z.string().optional(),
});

export const OrchApprovalResolveOutputSchema = z.object({
  run: RunStateSchema,
  approvalId: z.string().min(1),
  status: z.enum(["approved", "rejected"]),
});
export const orchApprovalResolveRpc = defineRpc({
  name: "orch.approval.resolve",
  input: OrchApprovalResolveInputSchema,
  output: OrchApprovalResolveOutputSchema,
});

// orch.teams.read / orch.teams.save (host settings document `teams` / teams.json)

export const OrchTeamsReadInputSchema = z.object({});
export const OrchTeamsReadOutputSchema = z.object({
  teams: z.array(TeamTopologySchema),
  revision: z.string().min(1).nullable(),
  source: HostSettingsSourceSchema,
  migrationStatus: TeamsMigrationStatusSchema.optional(),
});
export const orchTeamsReadRpc = defineRpc({
  name: "orch.teams.read",
  input: OrchTeamsReadInputSchema,
  output: OrchTeamsReadOutputSchema,
});

export const OrchTeamsSaveInputSchema = z.object({
  teams: z.array(TeamTopologySaveInputSchema),
  revision: z.string().min(1).nullable().optional(),
});

export const OrchTeamsSaveOutputSchema = z.object({
  teams: z.array(TeamTopologySchema),
  saved: z.boolean(),
  revision: z.string().min(1),
});
export const orchTeamsSaveRpc = defineRpc({
  name: "orch.teams.save",
  input: OrchTeamsSaveInputSchema,
  output: OrchTeamsSaveOutputSchema,
});

export const OrchTeamsRenameInputSchema = z.object({
  teamId: z.string().min(1),
  name: z.string(),
  revision: z.string().min(1).nullable().optional(),
});

export const OrchTeamsRenameOutputSchema = z.object({
  teams: z.array(TeamTopologySchema),
  revision: z.string().min(1),
  renamed: z.boolean(),
});
export const orchTeamsRenameRpc = defineRpc({
  name: "orch.teams.rename",
  input: OrchTeamsRenameInputSchema,
  output: OrchTeamsRenameOutputSchema,
});

// orch.teams.assist / orch.teams.assist.status (async job-based Team work-config customization)

export const OrchTeamsAssistTurnStatusSchema = z.enum([
  "completed",
  "failed",
  "canceled",
  "timeout",
]);
export type OrchTeamsAssistTurnStatus = z.infer<
  typeof OrchTeamsAssistTurnStatusSchema
>;

export const OrchTeamsAssistStatusSchema = z.enum([
  "running",
  "completed",
  "failed",
  "canceled",
  "timeout",
]);
export type OrchTeamsAssistStatus = z.infer<typeof OrchTeamsAssistStatusSchema>;

export const OrchTeamsAssistModeSchema = z.enum(["patch", "full"]);
export type OrchTeamsAssistMode = z.infer<typeof OrchTeamsAssistModeSchema>;

export const OrchTeamsAssistInputSchema = z
  .object({
    message: z.string().min(1).optional(),
    agentId: z.string().min(1).optional(),
    workspaceId: z.string().min(1).optional(),
    teamName: z.string().min(1).optional(),
    mode: OrchTeamsAssistModeSchema.optional(),
    recipeId: AssistRecipeIdSchema.optional(),
    teamsRevision: z.string().min(1).nullable().optional(),
    /** When true (or omitted without waitMs), return immediately with jobId and status="running". */
    async: z.boolean().optional(),
    /** Optional bounded fast-wait in ms (capped server-side at <= 15_000) before returning job status. */
    waitMs: z.number().int().nonnegative().max(15_000).optional(),
  })
  .refine((v) => Boolean(v.message?.trim() || v.recipeId), {
    message: "Provide either a non-empty message or a recipeId",
  });

export const OrchTeamsAssistOutputSchema = z.object({
  ok: z.boolean(),
  jobId: z.string().min(1),
  status: OrchTeamsAssistStatusSchema,
  agentId: z.string().min(1).optional(),
  workspaceId: z.string().min(1).optional(),
  mode: OrchTeamsAssistModeSchema.optional(),
  patchOps: z.array(ConfigPatchOpSchema).optional(),
  diffSummary: z.array(SemanticDiffEntrySchema).optional(),
  validation: DryRunValidationSchema.optional(),
  requiresApply: z.boolean().optional(),
  candidateTeams: z.array(TeamTopologySchema).optional(),
  teamsRevision: z.string().min(1).nullable().optional(),
  reply: z.string().optional(),
  teams: z.array(TeamTopologySchema).optional(),
  updated: z.boolean().optional(),
  turnStatus: OrchTeamsAssistTurnStatusSchema.optional(),
  error: z.string().optional(),
  createdAt: EpochMsSchema.optional(),
  updatedAt: EpochMsSchema.optional(),
  completedAt: EpochMsSchema.optional(),
});
export type OrchTeamsAssistOutput = z.infer<typeof OrchTeamsAssistOutputSchema>;

export const orchTeamsAssistRpc = defineRpc({
  name: "orch.teams.assist",
  input: OrchTeamsAssistInputSchema,
  output: OrchTeamsAssistOutputSchema,
});

export const OrchTeamsAssistStatusInputSchema = z.object({
  jobId: z.string().min(1),
});
export const OrchTeamsAssistStatusOutputSchema = OrchTeamsAssistOutputSchema;

export const orchTeamsAssistStatusRpc = defineRpc({
  name: "orch.teams.assist.status",
  input: OrchTeamsAssistStatusInputSchema,
  output: OrchTeamsAssistStatusOutputSchema,
});

export const OrchTeamsAssistApplyInputSchema = z.object({
  jobId: z.string().min(1),
  teamsRevision: z.string().min(1).nullable().optional(),
});

export const OrchTeamsAssistApplyOutputSchema = z.object({
  ok: z.boolean(),
  saved: z.boolean(),
  teams: z.array(TeamTopologySchema),
  teamsRevision: z.string().min(1),
});
export type OrchTeamsAssistApplyOutput = z.infer<
  typeof OrchTeamsAssistApplyOutputSchema
>;

export const orchTeamsAssistApplyRpc = defineRpc({
  name: "orch.teams.assist.apply",
  input: OrchTeamsAssistApplyInputSchema,
  output: OrchTeamsAssistApplyOutputSchema,
});

export const OrchNoteReadInputSchema = z.object({
  runId: RunIdSchema,
  key: SharedNoteKeySchema,
});
export const OrchNoteReadOutputSchema = z.object({
  meta: SharedNoteMetaSchema,
  body: z.string(),
});
export const orchNoteReadRpc = defineRpc({
  name: "orch.note.read",
  input: OrchNoteReadInputSchema,
  output: OrchNoteReadOutputSchema,
});

/** Agent metadata key storing the launch-validated `enabledRoles` mask on Captain sessions. */
export const CAPTAIN_ENABLED_ROLES_METADATA_KEY = "orchestrator.enabledRoles";

export const OrchCaptainCreateInputSchema = z.object({
  workspaceId: z.string().min(1).optional(),
  teamName: z.string().min(1).optional(),
  mode: RunModeSchema.optional(),
  gate: HumanGateSchema.optional(),
  reviewPolicy: ReviewPolicySchema.optional(),
  /** Optional launch-time role-family mask validated & stored at `metadata[CAPTAIN_ENABLED_ROLES_METADATA_KEY]`. */
  enabledRoles: z.array(z.string().min(1)).optional(),
  /** Optional launch-time workspace additive role skill mounts (`roleId | "captain" -> skillIds`). */
  workspaceRoleSkills: WorkspaceRoleSkillsSchema.optional(),
  profileId: z.string().min(1).optional(),
  provider: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  thinking: z.string().min(1).optional(),
  title: z.string().min(1).optional(),
  prompt: z.string().optional(),
});
export const OrchCaptainCreateOutputSchema = z.object({
  ok: z.boolean(),
  agentId: z.string().min(1),
  workspaceId: z.string().min(1),
  title: z.string().min(1),
  provider: z.string().min(1),
  model: z.string(),
  cwd: z.string(),
});
export const orchCaptainCreateRpc = defineRpc({
  name: "orch.captain.create",
  input: OrchCaptainCreateInputSchema,
  output: OrchCaptainCreateOutputSchema,
});

// orch.workspace-team.read / orch.workspace-team.save — per-workspace team config

export const OrchWorkspaceTeamReadInputSchema = z.object({
  workspaceId: z.string().min(1),
});
export const OrchWorkspaceTeamReadOutputSchema = z.object({
  workspaceId: z.string().min(1),
  config: WorkspaceTeamConfigSchema.nullable(),
  revision: z.string().min(1).nullable(),
  reviewPolicyOverrides: z.record(z.string().min(1), ReviewPolicySchema).optional(),
  workspaceRoleSkillOverrides: WorkspaceRoleSkillOverridesSchema.optional(),
});
export const orchWorkspaceTeamReadRpc = defineRpc({
  name: "orch.workspace-team.read",
  input: OrchWorkspaceTeamReadInputSchema,
  output: OrchWorkspaceTeamReadOutputSchema,
});

export const OrchWorkspaceTeamSaveInputSchema = z.object({
  workspaceId: z.string().min(1),
  config: WorkspaceTeamConfigSchema.nullable(),
  revision: z.string().min(1).nullable().optional(),
  reviewPolicyOverrides: z.record(z.string().min(1), ReviewPolicySchema).optional(),
  workspaceRoleSkillOverrides: WorkspaceRoleSkillOverridesSchema.optional(),
});
export const OrchWorkspaceTeamSaveOutputSchema = z.object({
  workspaceId: z.string().min(1),
  config: WorkspaceTeamConfigSchema.nullable(),
  revision: z.string().min(1).nullable(),
  reviewPolicyOverrides: z.record(z.string().min(1), ReviewPolicySchema).optional(),
  workspaceRoleSkillOverrides: WorkspaceRoleSkillOverridesSchema.optional(),
  saved: z.boolean(),
});
export const orchWorkspaceTeamSaveRpc = defineRpc({
  name: "orch.workspace-team.save",
  input: OrchWorkspaceTeamSaveInputSchema,
  output: OrchWorkspaceTeamSaveOutputSchema,
});

// orch.logs.list / orch.logs.clear — structured log viewer RPCs

export const OrchLogLevelSchema = z.enum(["debug", "info", "warn", "error"]);
export const OrchLogFilterLevelSchema = z.enum([
  "all",
  "debug",
  "info",
  "warn",
  "error",
]);
export const OrchLogEntrySchema = z.object({
  ts: z.string(),
  level: OrchLogLevelSchema,
  scope: z.string(),
  event: z.string(),
  message: z.string(),
  runId: z.string().optional(),
  taskId: z.string().optional(),
  role: z.string().optional(),
  agentId: z.string().optional(),
  details: z.record(z.string(), z.unknown()).optional(),
});

export const OrchLogsListInputSchema = z.object({
  level: OrchLogFilterLevelSchema.optional(),
  scope: z.string().optional(),
  runId: z.string().optional(),
  search: z.string().optional(),
  limit: z.number().int().positive().max(500).optional(),
});
export const OrchLogsListOutputSchema = z.object({
  entries: z.array(OrchLogEntrySchema),
  total: z.number().int().nonnegative(),
  bufferSize: z.number().int().nonnegative(),
  logFilePath: z.string(),
  minLevel: OrchLogLevelSchema,
});
export const orchLogsListRpc = defineRpc({
  name: "orch.logs.list",
  input: OrchLogsListInputSchema,
  output: OrchLogsListOutputSchema,
});

export const OrchLogsClearInputSchema = z.object({});
export const OrchLogsClearOutputSchema = z.object({
  cleared: z.number().int().nonnegative(),
  logFilePath: z.string(),
});
export const orchLogsClearRpc = defineRpc({
  name: "orch.logs.clear",
  input: OrchLogsClearInputSchema,
  output: OrchLogsClearOutputSchema,
});

// orch.skills.list — discover repo/global/bundled skills for role skill masking

export { SkillScopeSchema, type SkillScope };

/**
 * Redacted public skill summary returned by `orch.skills.list`.
 * Never exposes server-side absolute paths (`dirPath`, `skillFilePath`).
 */
export const DiscoveredSkillSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().default(""),
  scope: SkillScopeSchema,
  files: z.array(z.string().min(1)).default([]),
});
export type DiscoveredSkill = z.infer<typeof DiscoveredSkillSchema>;

export const OrchSkillsListInputSchema = z.object({
  workspaceId: z.string().min(1).optional(),
});
export const OrchSkillsListOutputSchema = z.object({
  skills: z.array(DiscoveredSkillSchema),
});
export const orchSkillsListRpc = defineRpc({
  name: "orch.skills.list",
  input: OrchSkillsListInputSchema,
  output: OrchSkillsListOutputSchema,
});

// orch.run.events — live run event subscription

export const OrchRunEventsInputSchema = z.object({ runId: RunIdSchema });
export const orchRunEventsSubscription = defineSubscription({
  name: "orch.run.events",
  input: OrchRunEventsInputSchema,
  event: OrchEventSchema,
});

// Grouped registries for handler wiring and contract-completeness checks

export const ORCH_RPCS = {
  "orch.wake": orchWakeRpc,
  "orch.catalog": orchCatalogRpc,
  "orch.runs.list": orchRunsListRpc,
  "orch.run.detail": orchRunDetailRpc,
  "orch.run.control": orchRunControlRpc,
  "orch.task.action": orchTaskActionRpc,
  "orch.merge.action": orchMergeActionRpc,
  "orch.approval.resolve": orchApprovalResolveRpc,
  "orch.teams.read": orchTeamsReadRpc,
  "orch.teams.save": orchTeamsSaveRpc,
  "orch.teams.rename": orchTeamsRenameRpc,
  "orch.teams.assist": orchTeamsAssistRpc,
  "orch.teams.assist.status": orchTeamsAssistStatusRpc,
  "orch.teams.assist.apply": orchTeamsAssistApplyRpc,
  "orch.note.read": orchNoteReadRpc,
  "orch.captain.create": orchCaptainCreateRpc,
  "orch.workspace-team.read": orchWorkspaceTeamReadRpc,
  "orch.workspace-team.save": orchWorkspaceTeamSaveRpc,
  "orch.logs.list": orchLogsListRpc,
  "orch.logs.clear": orchLogsClearRpc,
  "orch.skills.list": orchSkillsListRpc,
} as const;

export const ORCH_SUBSCRIPTIONS = {
  "orch.run.events": orchRunEventsSubscription,
} as const;
