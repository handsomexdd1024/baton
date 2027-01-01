import { z } from "zod";
import { AgentRefSchema, EpochMsSchema, TaskIsolationSchema } from "./team.js";

export const TaskGradeSchema = z.enum(["light", "contract"]);
export type TaskGrade = z.infer<typeof TaskGradeSchema>;

export const TaskKindSchema = z.enum([
  "research",
  "architecture",
  "skeleton",
  "implementation",
  "verification",
  "review",
  "repair",
  "integration",
  "custom",
]);
export type TaskKind = z.infer<typeof TaskKindSchema>;

export const DifficultySchema = z.enum(["S", "M", "L", "X"]);
export type Difficulty = z.infer<typeof DifficultySchema>;

export const ReviewQuorumSchema = z.union([z.literal(0), z.literal(1), z.literal(2)]);
export type ReviewQuorum = z.infer<typeof ReviewQuorumSchema>;

export const TaskStatusSchema = z.enum([
  "pending",
  "todo",
  "doing",
  "waiting_dependency",
  "done",
  "failed",
  "cancelled",
  "escalated",
]);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const CommandRunResultSchema = z.object({
  command: z.string(),
  exitCode: z.number().int(),
  passed: z.boolean(),
  durationMs: z.number().int().nonnegative(),
  stdoutTail: z.string(),
  stderrTail: z.string(),
  timedOut: z.boolean().default(false),
  stdoutBytes: z.number().int().nonnegative().optional(),
  stderrBytes: z.number().int().nonnegative().optional(),
  truncated: z.boolean().optional(),
});
export type CommandRunResult = z.infer<typeof CommandRunResultSchema>;

export const ArtifactEntrySchema = z.object({
  path: z.string().min(1),
  mimeType: z.string().min(1),
  bytes: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  uploadedAt: EpochMsSchema,
});
export type ArtifactEntry = z.infer<typeof ArtifactEntrySchema>;

export const AssertionResultSchema = z.object({
  name: z.string().min(1),
  passed: z.boolean(),
  detail: z.string().optional(),
});
export type AssertionResult = z.infer<typeof AssertionResultSchema>;

export const VerificationEvidenceSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("git-diff"),
    attemptId: z.string().min(1),
    baseCommit: z.string().min(1),
    resultTreeHash: z.string().min(1),
    actualChangedPaths: z.array(z.string()),
    outOfScopeViolations: z.array(z.string()),
    commandsRun: z.array(CommandRunResultSchema),
    allPassed: z.boolean(),
    verifiedAt: EpochMsSchema,
  }),
  z.object({
    kind: z.literal("artifact-bundle"),
    attemptId: z.string().min(1),
    artifacts: z.array(ArtifactEntrySchema),
    assertions: z.array(AssertionResultSchema),
    allPassed: z.boolean(),
    verifiedAt: EpochMsSchema,
  }),
]);
export type VerificationEvidence = z.infer<typeof VerificationEvidenceSchema>;

export const ReviewFindingSchema = z.object({
  id: z.string().min(1),
  severity: z.enum(["low", "medium", "high", "blocker"]),
  file: z.string().optional(),
  line: z.number().int().positive().optional(),
  problem: z.string().min(1),
  requiredFix: z.string().min(1),
});
export type ReviewFinding = z.infer<typeof ReviewFindingSchema>;

export const VerdictValueSchema = z.enum(["pass", "needs_revision", "reject"]);
export type VerdictValue = z.infer<typeof VerdictValueSchema>;

/**
 * Tree/manifest digest captured when a review starts (AUD-04).
 * - git-diff evidence: git tree hash (any non-empty string; legacy compatible)
 * - artifact-bundle evidence: `artifact:<digest>`
 * - branchless isolations (read-only / shared-soft / remote-env): null / omitted
 */
export const VerdictStartTreeHashSchema = z
  .string()
  .min(1)
  .refine(
    (value) =>
      !value.startsWith("artifact:") || /^artifact:[A-Za-z0-9._:@+/-]+$/.test(value),
    { message: "verdictStartTreeHash must be a git tree hash or artifact:<digest>" },
  )
  .nullable()
  .optional()
  .default(null);
export type VerdictStartTreeHash = z.infer<typeof VerdictStartTreeHashSchema>;

export const ReviewVerdictSchema = z.object({
  verdict: VerdictValueSchema,
  verdictStartTreeHash: VerdictStartTreeHashSchema,
  reviewerRef: AgentRefSchema,
  reviewerRole: z.string().min(1),
  findings: z.array(ReviewFindingSchema).default([]),
  summary: z.string().min(1),
  submittedAt: EpochMsSchema,
});
export type ReviewVerdict = z.infer<typeof ReviewVerdictSchema>;

export const TaskPlanSchema = z.object({
  text: z.string().min(1),
  status: z.enum(["pending", "approved", "rejected"]),
  feedback: z.string().default(""),
  submittedAt: EpochMsSchema,
  decidedAt: EpochMsSchema.optional(),
});
export type TaskPlan = z.infer<typeof TaskPlanSchema>;

export const ReviewScopeSchema = z.enum(["task", "run", "delivery"]);
export type ReviewScope = z.infer<typeof ReviewScopeSchema>;

export const VerificationFailureRecordSchema = z.object({
  at: EpochMsSchema,
  stderrTail: z.string().default(""),
  evidence: VerificationEvidenceSchema.nullable().default(null),
});
export type VerificationFailureRecord = z.infer<typeof VerificationFailureRecordSchema>;

export const TaskContractSchema = z.object({
  id: z.string().min(1),
  grade: TaskGradeSchema,
  kind: TaskKindSchema,
  title: z.string().min(1),
  objective: z.string().min(1),
  role: z.string().min(1),
  after: z.array(z.string()).default([]),
  difficulty: DifficultySchema.optional(),
  whyNotSplittable: z.string().optional(),
  inScope: z.array(z.string()).default([]),
  outOfScope: z.array(z.string()).default([]),
  acceptance: z.array(z.string()).default([]),
  verifyCommands: z.array(z.string()).default([]),
  /**
   * Optional per-task skill id narrow-down list (canonical directory `id`s).
   * Intersects with the role's allowed skills and can never expand beyond the role's mask.
   */
  skills: z.array(z.string().min(1)).optional(),
  isolation: TaskIsolationSchema.default("worktree"),
  reviewedTaskId: z.string().optional(),
  reviewQuorum: ReviewQuorumSchema.optional(),
  reviewScope: ReviewScopeSchema.default("task").optional(),
  reviewTargetHead: z.string().min(1).nullable().default(null).optional(),
  testAuthor: z.boolean().default(false).optional(),
  mergeAfter: z.array(z.string().min(1)).default([]),
  riskGate: z.boolean().default(false).optional(),
  rootTaskId: z.string().trim().min(1).optional(),
  maxRepairRounds: z.number().int().min(0).default(2),
  repairRound: z.number().int().min(0).default(0),
  contractRevision: z.number().int().positive().default(1),
  status: TaskStatusSchema.default("pending"),
  planApprovalRequired: z.boolean().default(false),
  plan: TaskPlanSchema.nullable().default(null),
  activeAttemptId: z.string().nullable().default(null),
  leaseEpoch: z.number().int().nonnegative().default(0),
  authorAgentRef: AgentRefSchema.nullable().default(null),
  authorRole: z.string().nullable().default(null),
  evidence: VerificationEvidenceSchema.nullable().default(null),
  verdict: ReviewVerdictSchema.nullable().default(null),
  summary: z.string().default(""),
  failureStreak: z.number().int().nonnegative().default(0),
  verifyFailCount: z.number().int().nonnegative().default(0),
  debuggerVerifyAttempts: z.number().int().nonnegative().default(0),
  verificationFailures: z.array(VerificationFailureRecordSchema).default([]),
  preDebuggerRef: z.string().min(1).nullable().default(null).optional(),
  createdAt: EpochMsSchema,
  updatedAt: EpochMsSchema,
});
export type TaskContract = z.infer<typeof TaskContractSchema>;
