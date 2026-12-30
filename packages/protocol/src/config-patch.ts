import { z } from "zod";
import {
  AnchorRoleSpecSchema,
  DynamicRoleTemplateSchema,
  FallbackRuleSchema,
  HumanGateSchema,
  MergeStrategySchema,
  PromptLanguageSchema,
  ReasoningEffortSchema,
  RunModeSchema,
  StallTriagePatchSchema,
  TierRouteSpecSchema,
  TransportModeSchema,
} from "./team.js";

export const TierFieldPatchSchema = z.discriminatedUnion("field", [
  z.object({ field: z.literal("host"), value: z.string().min(1) }),
  z.object({ field: z.literal("primary.provider"), value: z.string().min(1) }),
  z.object({ field: z.literal("primary.model"), value: z.string().min(1) }),
  z.object({
    field: z.literal("primary.reasoningEffort"),
    value: ReasoningEffortSchema.nullable(),
  }),
  z.object({ field: z.literal("fallback"), value: z.array(FallbackRuleSchema) }),
  z.object({ field: z.literal("maxConcurrency"), value: z.number().int().positive() }),
  z.object({ field: z.literal("toolPolicy"), value: z.string().min(1).nullable() }),
  z.object({ field: z.literal("transportMode"), value: TransportModeSchema }),
]);
export type TierFieldPatch = z.infer<typeof TierFieldPatchSchema>;

export const TeamFieldPatchSchema = z.discriminatedUnion("field", [
  z.object({ field: z.literal("description"), value: z.string() }),
  z.object({ field: z.literal("defaultMode"), value: RunModeSchema }),
  z.object({ field: z.literal("defaultGate"), value: HumanGateSchema }),
  z.object({ field: z.literal("mergeStrategy"), value: MergeStrategySchema }),
  z.object({ field: z.literal("language"), value: PromptLanguageSchema }),
  z.object({ field: z.literal("orchestratorTier"), value: z.string().min(1) }),
  z.object({ field: z.literal("maxActiveMembers"), value: z.number().int().positive() }),
]);
export type TeamFieldPatch = z.infer<typeof TeamFieldPatchSchema>;

export const ConfigPatchOpSchema = z.union([
  z.object({
    op: z.literal("set_tier_route"),
    tierId: z.string().min(1),
    route: TierRouteSpecSchema,
  }),
  z
    .object({
      op: z.literal("update_tier_field"),
      tierId: z.string().min(1),
    })
    .and(TierFieldPatchSchema),
  z.object({
    op: z.literal("upsert_anchor"),
    teamName: z.string().min(1),
    anchor: AnchorRoleSpecSchema,
  }),
  z.object({
    op: z.literal("upsert_dynamic_role"),
    teamName: z.string().min(1),
    dynamicRole: DynamicRoleTemplateSchema,
  }),
  z.object({
    op: z.literal("remove_role"),
    teamName: z.string().min(1),
    roleKind: z.enum(["anchor", "dynamic"]),
    identifier: z.string().min(1),
  }),
  z
    .object({
      op: z.literal("set_team_field"),
      teamName: z.string().min(1),
    })
    .and(TeamFieldPatchSchema),
  z.object({
    op: z.literal("set_stall_triage"),
    patch: StallTriagePatchSchema,
  }),
]);
export type ConfigPatchOp = z.infer<typeof ConfigPatchOpSchema>;

export const AssistRecipeIdSchema = z.enum([
  "cost_saver",
  "max_quality",
  "fast_iteration",
  "enable_hetero_review",
]);
export type AssistRecipeId = z.infer<typeof AssistRecipeIdSchema>;

export const SemanticDiffScopeSchema = z.enum([
  "tier",
  "team",
  "role",
  "stallTriage",
]);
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
