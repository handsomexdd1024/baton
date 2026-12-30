import { z } from "zod";

export const EpochMsSchema = z.number().int().nonnegative();
export type EpochMs = z.infer<typeof EpochMsSchema>;

export const AgentRefSchema = z.object({
  hostId: z.string().min(1),
  workspaceId: z.string().min(1),
  agentId: z.string().min(1),
});
export type AgentRef = z.infer<typeof AgentRefSchema>;

export function formatAgentRef(ref: AgentRef): string {
  return `${ref.hostId}:${ref.workspaceId}:${ref.agentId}`;
}

export function agentRefEquals(a: AgentRef, b: AgentRef): boolean {
  return (
    a.hostId === b.hostId &&
    a.workspaceId === b.workspaceId &&
    a.agentId === b.agentId
  );
}

export const TaskIsolationSchema = z.enum([
  "read-only",
  "shared-soft",
  "worktree",
  "remote-env",
  "remote-git",
]);
export type TaskIsolation = z.infer<typeof TaskIsolationSchema>;

export const IsolationStrategySchema = TaskIsolationSchema;
export type IsolationStrategy = TaskIsolation;

export const RunModeSchema = z.enum(["none", "delegation", "team", "contract"]);
export type RunMode = z.infer<typeof RunModeSchema>;

export const HumanGateSchema = z.enum(["auto", "brief-confirm", "risk-gate"]);
export type HumanGate = z.infer<typeof HumanGateSchema>;

export const MergeStrategySchema = z.enum(["rebase", "merge"]);
export type MergeStrategy = z.infer<typeof MergeStrategySchema>;

export const PromptLanguageSchema = z.enum(["zh", "en"]);
export type PromptLanguage = z.infer<typeof PromptLanguageSchema>;

export const ReasoningEffortSchema = z.enum(["low", "medium", "high", "xhigh"]);
export type ReasoningEffort = z.infer<typeof ReasoningEffortSchema>;

export const FallbackTriggerSchema = z.enum([
  "RATE_LIMIT",
  "QUOTA",
  "TIMEOUT",
  "SERVER",
  "AUTH",
]);
export type FallbackTrigger = z.infer<typeof FallbackTriggerSchema>;

export const TransportModeSchema = z.enum(["direct-mcp", "proxy-relay"]);
export type TransportMode = z.infer<typeof TransportModeSchema>;

export const TargetOsSchema = z.enum(["linux", "macos", "windows", "unknown"]);
export type TargetOs = z.infer<typeof TargetOsSchema>;

export const FOLLOW_SESSION_TIER = "follow-session" as const;

export const CapabilityTierSchema = z.object({
  id: z.string().min(1),
  summary: z.string().min(1),
  forbid: z.array(z.string()).default([]),
  requiredCapabilities: z.array(z.string()).default([]),
  optional: z.boolean().default(false),
});
export type CapabilityTier = z.infer<typeof CapabilityTierSchema>;

export const AnchorRoleSpecSchema = z.object({
  role: z.string().min(1),
  tier: z.string().min(1),
  singleton: z.boolean().default(false),
  isolation: TaskIsolationSchema.default("worktree"),
  toolPolicy: z.string().min(1),
  instructions: z.string().default(""),
});
export type AnchorRoleSpec = z.infer<typeof AnchorRoleSpecSchema>;

export const DynamicRoleTemplateSchema = z.object({
  pattern: z.string().min(1),
  tier: z.string().min(1),
  upgradeTiers: z.array(z.string()).default([]),
  isolation: TaskIsolationSchema.default("worktree"),
  toolPolicy: z.string().min(1),
  maxInstances: z.number().int().positive().default(4),
  instructions: z.string().default(""),
});
export type DynamicRoleTemplate = z.infer<typeof DynamicRoleTemplateSchema>;

export const TeamTopologySchema = z.object({
  version: z.literal(1),
  name: z.string().min(1),
  description: z.string().default(""),
  defaultMode: RunModeSchema.default("contract"),
  defaultGate: HumanGateSchema.default("risk-gate"),
  mergeStrategy: MergeStrategySchema.default("rebase"),
  language: PromptLanguageSchema.default("zh"),
  orchestratorTier: z.string().min(1),
  maxActiveMembers: z.number().int().positive().default(10),
  tiers: z.record(z.string(), CapabilityTierSchema.omit({ id: true })),
  anchors: z.array(AnchorRoleSpecSchema).default([]),
  dynamicRoles: z.array(DynamicRoleTemplateSchema).default([]),
});
export type TeamTopology = z.infer<typeof TeamTopologySchema>;

export const WorkspaceTeamProfileSchema = z.object({
  agentProfileId: z.string().optional(),
  agentProfileName: z.string().optional(),
  provider: z.string().min(1),
  model: z.string().optional(),
  modeId: z.string().optional(),
  thinkingOptionId: z.string().optional(),
  featureValues: z.record(z.string(), z.unknown()).optional(),
  options: z.record(z.string(), z.unknown()).optional(),
  systemPrompt: z.string().optional(),
  notes: z.string().optional(),
});
export type WorkspaceTeamProfile = z.infer<typeof WorkspaceTeamProfileSchema>;

export const WorkspaceTeamConfigSchema = z.object({
  version: z.literal(1),
  id: z.string().min(1),
  baseTemplate: z.string().min(1),
  profile: WorkspaceTeamProfileSchema,
  topology: TeamTopologySchema,
  createdAt: EpochMsSchema,
  updatedAt: EpochMsSchema,
});
export type WorkspaceTeamConfig = z.infer<typeof WorkspaceTeamConfigSchema>;

export const ToolPolicySpecSchema = z.object({
  allowWrite: z.boolean(),
  writeGlobs: z.array(z.string()).optional(),
  enforceTaskInScope: z.boolean().default(false),
  allowShell: z.array(z.string()).default([]),
  allowNetwork: z.boolean().default(false),
});
export type ToolPolicySpec = z.infer<typeof ToolPolicySpecSchema>;

export const RouteEndpointSchema = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
  reasoningEffort: ReasoningEffortSchema.optional(),
  modeId: z.string().optional(),
  features: z.record(z.string(), z.unknown()).optional(),
});
export type RouteEndpoint = z.infer<typeof RouteEndpointSchema>;

export const FallbackRuleSchema = RouteEndpointSchema.extend({
  on: z.array(FallbackTriggerSchema).min(1),
});
export type FallbackRule = z.infer<typeof FallbackRuleSchema>;

export const TierRouteSpecSchema = z.object({
  host: z.string().min(1).default("local"),
  os: TargetOsSchema.default("linux"),
  capabilities: z.array(z.string()).default([]),
  transportMode: TransportModeSchema.default("direct-mcp"),
  primary: RouteEndpointSchema,
  fallback: z.array(FallbackRuleSchema).default([]),
  toolPolicy: z.string().optional(),
  maxConcurrency: z.number().int().positive().default(4),
});
export type TierRouteSpec = z.infer<typeof TierRouteSpecSchema>;

export const HostRoleSchema = z.enum(["coordinator", "worker-only"]);
export type HostRole = z.infer<typeof HostRoleSchema>;

export const HostPolicySpecSchema = z.object({
  role: HostRoleSchema.default("coordinator"),
  allowedTiers: z.array(z.string().min(1)).optional(),
  capabilities: z.array(z.string().min(1)).default([]),
  maxTotalConcurrency: z.number().int().positive().optional(),
});
export type HostPolicySpec = z.infer<typeof HostPolicySpecSchema>;

export const StallTriageConfigSchema = z.object({
  enabled: z.boolean().default(true),
  phase2AutoGraceEnabled: z.boolean().default(false),
  allowTimelineSeqFallbackWhenNoUsageDelta: z.boolean().default(false),
  l2AttachWindowMs: z.number().int().min(0).max(6_000).default(0),
  tier: z.string().min(1).default("stall-inspector"),
  reasoningEffort: z.enum(["low", "medium"]).default("medium"),
  timeoutMs: z.number().int().min(3_000).max(20_000).default(15_000),
  maxOutputTokens: z.number().int().min(64).max(512).default(256),
  maxActivities: z.number().int().min(5).max(25).default(8),
  maxInputChars: z.number().int().min(1_500).max(6_000).default(3_000),
  snapshotPrevChars: z.number().int().min(200).max(1_200).default(800),
  snapshotNowChars: z.number().int().min(400).max(1_800).default(1_200),
  maxInputTokens: z.number().int().min(1_024).max(6_144).default(2_000),
  graceWriteTtlMs: z.number().int().min(30_000).max(300_000).default(180_000),
  graceExploreTtlMs: z.number().int().min(30_000).max(300_000).default(240_000),
  hardZeroOutputWallMsSM: z.number().int().min(180_000).max(1_200_000).default(480_000),
  hardZeroOutputWallMsLXExplore: z.number().int().min(300_000).max(1_800_000).default(780_000),
  minConfidenceForGrace: z.number().min(0.5).max(1).default(0.7),
  maxConcurrentTriage: z.number().int().min(1).max(4).default(2),
  cooldownMsPerAttempt: z.number().int().min(0).default(60_000),
});
export type StallTriageConfig = z.infer<typeof StallTriageConfigSchema>;

export const HostRouteProfileSchema = z.object({
  version: z.literal(1),
  hosts: z.record(z.string(), HostPolicySpecSchema).default({}),
  toolPolicies: z.record(z.string(), ToolPolicySpecSchema).default({}),
  tiers: z.record(z.string(), TierRouteSpecSchema).default({}),
  mcpAdvertiseHost: z.string().optional(),
  mcpPort: z.number().int().min(1).max(65535).optional(),
  stallTriage: StallTriageConfigSchema.optional(),
});
export type HostRouteProfile = z.infer<typeof HostRouteProfileSchema>;
