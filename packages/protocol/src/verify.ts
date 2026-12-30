import { z } from "zod";

export const VerifySlotNameSchema = z.enum(["typecheck", "lint", "unit", "e2e"]);
export type VerifySlotName = z.infer<typeof VerifySlotNameSchema>;

export const VerifySlotSchema = VerifySlotNameSchema;
export type VerifySlot = VerifySlotName;

export const VerifySlotCommandSchema = z.string().trim().min(1);
export type VerifySlotCommand = z.infer<typeof VerifySlotCommandSchema>;

export const VerifyCommandListSchema = z.array(VerifySlotCommandSchema).max(8);
export type VerifyCommandList = z.infer<typeof VerifyCommandListSchema>;

export const VerifyTimeoutMsSchema = z.number().int().min(5_000).max(900_000);
export type VerifyTimeoutMs = z.infer<typeof VerifyTimeoutMsSchema>;

export const VerifySlotTimeoutsMsSchema = z.object({
  typecheck: VerifyTimeoutMsSchema.optional(),
  lint: VerifyTimeoutMsSchema.optional(),
  unit: VerifyTimeoutMsSchema.optional(),
  e2e: VerifyTimeoutMsSchema.optional(),
});
export type VerifySlotTimeoutsMs = z.infer<typeof VerifySlotTimeoutsMsSchema>;

export const VerifyUnitSlotSchema = z.object({
  fast: VerifyCommandListSchema.optional(),
  full: VerifyCommandListSchema.optional(),
  byPath: z.record(z.string().min(1), VerifyCommandListSchema).default(() => ({})),
});
export type VerifyUnitSlot = z.infer<typeof VerifyUnitSlotSchema>;

export const VerifyE2eSlotSchema = z.object({
  full: VerifyCommandListSchema.optional(),
  byPath: z.record(z.string().min(1), VerifyCommandListSchema).default(() => ({})),
});
export type VerifyE2eSlot = z.infer<typeof VerifyE2eSlotSchema>;

export const VerifySlotsSchema = z.object({
  typecheck: VerifyCommandListSchema.default(() => []),
  lint: VerifyCommandListSchema.default(() => []),
  unit: VerifyUnitSlotSchema.default(() => ({ byPath: {} })),
  e2e: VerifyE2eSlotSchema.default(() => ({ byPath: {} })),
});
export type VerifySlots = z.infer<typeof VerifySlotsSchema>;

export const DEFAULT_PROTECTED_BRANCHES = [
  "main",
  "master",
  "release/*",
  "hotfix/*",
] as const;

export const DEFAULT_DOCS_ONLY_GLOBS = [
  "docs/**",
  "**/*.md",
  "**/*.mdx",
  "**/*.txt",
  "**/*.rst",
  "**/README*",
  "**/CHANGELOG*",
  "**/LICENSE*",
] as const;

export const VerifyConfigSchema = z.object({
  version: z.literal(1),
  timeoutMs: VerifyTimeoutMsSchema.optional(),
  slotTimeoutsMs: VerifySlotTimeoutsMsSchema.optional(),
  /** Protected branch globs; defaults to DEFAULT_PROTECTED_BRANCHES when omitted. */
  protectedBranches: z.array(z.string().min(1)).optional(),
  /** Extra docs-only exemption globs (cannot remove built-in DEFAULT_DOCS_ONLY_GLOBS). */
  docsOnlyGlobs: z.array(z.string().min(1)).optional(),
  /** When true, reject explicit empty verifyCommands in L3 even if no config/probe commands exist. */
  enforceNonEmptyInL3: z.boolean().optional(),
  slots: VerifySlotsSchema,
});
export type VerifyConfig = z.infer<typeof VerifyConfigSchema>;

export const VerifyConfigSourceSchema = z.enum([
  "baton-yaml",
  "orchestrator-yaml",
  "auto-probe",
  "none",
  "invalid",
]);
export type VerifyConfigSource = z.infer<typeof VerifyConfigSourceSchema>;

export const VerifyUnitScopeSchema = z.enum([
  "none",
  "byPath",
  "byPathOrFast",
  "full",
]);
export type VerifyUnitScope = z.infer<typeof VerifyUnitScopeSchema>;

export const DeliverProtectedBranchGateSchema = z.enum([
  "none",
  "warn",
  "block_or_confirm",
]);
export type DeliverProtectedBranchGate = z.infer<
  typeof DeliverProtectedBranchGateSchema
>;

export const VerificationPolicySchema = z.object({
  allowEmptyForCodeTasks: z.boolean(),
  defaultSlots: z.array(VerifySlotNameSchema),
  unitScope: VerifyUnitScopeSchema,
  requireMinimumSlots: z.boolean(),
  deliverProtectedBranchGate: DeliverProtectedBranchGateSchema,
});

export interface VerificationPolicy {
  readonly allowEmptyForCodeTasks: boolean;
  readonly defaultSlots: readonly VerifySlotName[];
  readonly unitScope: VerifyUnitScope;
  readonly requireMinimumSlots: boolean;
  readonly deliverProtectedBranchGate: DeliverProtectedBranchGate;
}
