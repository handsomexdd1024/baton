import { z } from "zod";
import {
  CaptainSkillsConfigSchema,
  HumanGateSchema,
  MergeStrategySchema,
  PromptLanguageSchema,
  ReasoningEffortSchema,
  RolePermissionsSchema,
  RunModeSchema,
  TeamRoleSchema,
} from "./team.js";

export const RoleFieldPatchSchema = z.discriminatedUnion("field", [
  z.object({ field: z.literal("permissions"), value: RolePermissionsSchema }),
  z.object({ field: z.literal("allowBash"), value: z.boolean().nullable() }),
  z.object({ field: z.literal("maxConcurrency"), value: z.number().int().positive() }),
  z.object({ field: z.literal("enabledInModes"), value: z.array(RunModeSchema) }),
  z.object({ field: z.literal("host"), value: z.string().min(1).nullable() }),
  z.object({ field: z.literal("provider"), value: z.string().min(1) }),
  z.object({ field: z.literal("model"), value: z.string().min(1) }),
  z.object({
    field: z.literal("thinking"),
    value: ReasoningEffortSchema.nullable(),
  }),
  z.object({ field: z.literal("whenToUse"), value: z.string() }),
  z.object({ field: z.literal("rolePrompt"), value: z.string().nullable() }),
  z.object({
    field: z.literal("enabledSkills"),
    value: z.array(z.string().min(1)).nullable(),
  }),
]);
export type RoleFieldPatch = z.infer<typeof RoleFieldPatchSchema>;

export const TeamFieldPatchSchema = z.discriminatedUnion("field", [
  z.object({ field: z.literal("description"), value: z.string() }),
  z.object({ field: z.literal("defaultMode"), value: RunModeSchema }),
  z.object({ field: z.literal("defaultGate"), value: HumanGateSchema }),
  z.object({ field: z.literal("mergeStrategy"), value: MergeStrategySchema }),
  z.object({ field: z.literal("language"), value: PromptLanguageSchema }),
  z.object({ field: z.literal("maxActiveMembers"), value: z.number().int().positive() }),
  z.object({ field: z.literal("stallAlertsEnabled"), value: z.boolean() }),
  z.object({ field: z.literal("skillMaskEnabled"), value: z.boolean().nullable() }),
  z.object({
    field: z.literal("captainSkills"),
    value: CaptainSkillsConfigSchema.nullable(),
  }),
]);
export type TeamFieldPatch = z.infer<typeof TeamFieldPatchSchema>;

/** Team/role work-config patch ops only; never touches workspace or agent profiles. */
export const ConfigPatchOpSchema = z.union([
  z.object({
    op: z.literal("upsert_role"),
    teamId: z.string().min(1),
    role: TeamRoleSchema,
  }),
  z
    .object({
      op: z.literal("update_role_field"),
      teamId: z.string().min(1),
      roleId: z.string().min(1),
    })
    .and(RoleFieldPatchSchema),
  z.object({
    op: z.literal("remove_role"),
    teamId: z.string().min(1),
    roleId: z.string().min(1),
  }),
  z
    .object({
      op: z.literal("set_team_field"),
      teamId: z.string().min(1),
    })
    .and(TeamFieldPatchSchema),
]);
export type ConfigPatchOp = z.infer<typeof ConfigPatchOpSchema>;

export const AssistRecipeIdSchema = z.enum([
  "cost_saver",
  "max_quality",
  "fast_iteration",
  "enable_hetero_review",
]);
export type AssistRecipeId = z.infer<typeof AssistRecipeIdSchema>;

export const SemanticDiffScopeSchema = z.enum(["team", "role"]);
export type SemanticDiffScope = z.infer<typeof SemanticDiffScopeSchema>;

export const SemanticDiffKindSchema = z.enum(["added", "updated", "removed"]);
export type SemanticDiffKind = z.infer<typeof SemanticDiffKindSchema>;

export const SemanticDiffEntrySchema = z.object({
  scope: SemanticDiffScopeSchema,
  target: z.string().min(1),
  field: z.string().min(1).optional(),
  kind: SemanticDiffKindSchema,
  before: z.string().nullable().optional(),
  after: z.string().nullable().optional(),
  summary: z.string().min(1),
});
export type SemanticDiffEntry = z.infer<typeof SemanticDiffEntrySchema>;

export const DryRunValidationSchema = z.object({
  ok: z.boolean(),
  errors: z.array(z.string()).default([]),
  warnings: z.array(z.string()).default([]),
  attempts: z.number().int().positive().max(2).default(1),
});
export type DryRunValidation = z.infer<typeof DryRunValidationSchema>;

export const ConfigProposePatchInputSchema = z.object({
  ops: z.array(ConfigPatchOpSchema).min(1),
  rationale: z.string().optional(),
});
export type ConfigProposePatchInput = z.infer<typeof ConfigProposePatchInputSchema>;
