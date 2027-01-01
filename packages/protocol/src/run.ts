import { z } from "zod";
import {
  AgentRefSchema,
  EpochMsSchema,
  HumanGateSchema,
  MergeStrategySchema,
  PromptLanguageSchema,
  ReasoningEffortSchema,
  ReviewPolicySchema,
  RoleSkillMaskSchema,
  RunModeSchema,
  RunOverlaySchema,
  TeamTopologySchema,
  TransportModeSchema,
} from "./team.js";
import { CommandRunResultSchema, TaskContractSchema } from "./task.js";
import { VerifySlotNameSchema } from "./verify.js";
import {
  CaptainOutboxItemSchema,
  MemberPendingDeliverySchema,
  SharedNoteMetaSchema,
} from "./comm.js";

export const LeaseStatusSchema = z.enum([
  "active",
  "waiting_dependency",
  "completed",
  "revoked",
  "stalled",
  "failed",
  "interrupted",
  "host_offline",
]);
export type LeaseStatus = z.infer<typeof LeaseStatusSchema>;

export const AttemptLeaseSchema = z.object({
  attemptId: z.string().min(1),
  taskId: z.string().min(1),
  role: z.string().min(1),
  agentRef: AgentRefSchema,
  leaseEpoch: z.number().int().positive(),
  contractRevision: z.number().int().positive(),
  baseCommit: z.string().nullable(),
  worktreePath: z.string().nullable(),
  branchName: z.string().nullable(),
  status: LeaseStatusSchema,
  startedAt: EpochMsSchema,
  lastActivityAt: EpochMsSchema,
  remindersSent: z.number().int().nonnegative().default(0),
  triageGraceUsed: z.boolean().default(false).optional(),
  stallGraceCount: z.number().int().nonnegative().default(0).optional(),
  stallGraceUntil: EpochMsSchema.nullable().default(null).optional(),
  lastObservedContextTokens: z.number().int().nonnegative().nullable().default(null).optional(),
  lastObservedTimelineSeq: z.number().int().nonnegative().nullable().default(null).optional(),
  lastObservedActivityAt: EpochMsSchema.nullable().default(null).optional(),
  degradedCapabilities: z.array(z.string()).default([]),
});
export type AttemptLease = z.infer<typeof AttemptLeaseSchema>;

export const RunStatusSchema = z.enum([
  "draft",
  "awaiting_brief",
  "active",
  "paused",
  "closed",
  "aborted",
]);
export type RunStatus = z.infer<typeof RunStatusSchema>;

export function isTerminalRunStatus(status: RunStatus | string): boolean {
  return status === "closed" || status === "aborted";
}

export const RunBriefSchema = z.object({
  title: z.string().min(1),
  goal: z.string().min(1),
  acceptance: z.array(z.string()).min(1),
  estimatedRoles: z.array(z.string()).default([]),
  risks: z.array(z.string()).default([]),
  submittedAt: EpochMsSchema,
  confirmedAt: EpochMsSchema.optional(),
  userConfirmation: z.string().optional(),
});
export type RunBrief = z.infer<typeof RunBriefSchema>;

export const MergeQueueStatusSchema = z.enum([
  "queued",
  "merging",
  "merged",
  "conflict",
  "smoke_failed",
  "failed",
  "aborted",
]);
export type MergeQueueStatus = z.infer<typeof MergeQueueStatusSchema>;

export const MergeQueueEntrySchema = z.object({
  id: z.string().min(1),
  taskId: z.string().min(1),
  attemptId: z.string().min(1),
  branchName: z.string().min(1),
  resultTreeHash: z.string().min(1),
  integrationCommit: z.string().min(1).optional(),
  mergeAfter: z.array(z.string().min(1)).default([]),
  smokeCommandsRun: z.array(CommandRunResultSchema).default([]).optional(),
  strategy: MergeStrategySchema.optional(),
  status: MergeQueueStatusSchema,
  conflictFiles: z.array(z.string()).default([]),
  error: z.string().optional(),
  enqueuedAt: EpochMsSchema,
  updatedAt: EpochMsSchema,
});
export type MergeQueueEntry = z.infer<typeof MergeQueueEntrySchema>;

/** Result returned by merge deliver operations (HTTP/RPC/Captain tool). */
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
export type MergeDeliveryResult = z.infer<typeof MergeDeliveryResultSchema>;

export const ApprovalKindSchema = z.enum(["plan", "risk_action", "user_confirm"]);
export type ApprovalKind = z.infer<typeof ApprovalKindSchema>;

export const ApprovalStatusSchema = z.enum(["pending", "approved", "rejected"]);
export type ApprovalStatus = z.infer<typeof ApprovalStatusSchema>;

export const ApprovalRequestSchema = z.object({
  id: z.string().min(1),
  kind: ApprovalKindSchema,
  taskId: z.string().optional(),
  role: z.string().optional(),
  summary: z.string().min(1),
  status: ApprovalStatusSchema,
  feedback: z.string().default(""),
  createdAt: EpochMsSchema,
  resolvedAt: EpochMsSchema.optional(),
});
export type ApprovalRequest = z.infer<typeof ApprovalRequestSchema>;

export const MemberStateSchema = z.enum([
  "idle",
  "working",
  "attention",
  "stalled",
  "offline",
  "retired",
]);
export type MemberState = z.infer<typeof MemberStateSchema>;

export const MemberRecordSchema = z.object({
  role: z.string().min(1),
  profileId: z.string().min(1).optional(),
  provider: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  reasoningEffort: ReasoningEffortSchema.optional(),
  agentRef: AgentRefSchema,
  transportMode: TransportModeSchema,
  state: MemberStateSchema,
  activeTaskId: z.string().nullable().default(null),
  activeAttemptId: z.string().nullable().default(null),
  degradedCapabilities: z.array(z.string()).default([]),
  pendingDeliveries: z.array(MemberPendingDeliverySchema).default([]),
  spawnedAt: EpochMsSchema,
  lastSeenAt: EpochMsSchema,
});
export type MemberRecord = z.infer<typeof MemberRecordSchema>;

export const BudgetLimitsSchema = z.object({
  maxWallTimeMs: z.number().int().positive().optional(),
  maxTotalAttempts: z.number().int().positive().optional(),
  maxRepairRoundsGlobal: z.number().int().positive().optional(),
});
export type BudgetLimits = z.infer<typeof BudgetLimitsSchema>;

export const RunStateSchema = z.object({
  runId: z.string().min(1),
  bootId: z.string().min(1),
  repoRoot: z.string().min(1),
  baseBranch: z.string().min(1),
  integrationBranch: z.string().min(1),
  teamName: z.string().min(1),
  displayName: z.string().min(1).optional(),
  customDisplayName: z.boolean().default(false),
  teamTopology: TeamTopologySchema.optional(),
  mode: RunModeSchema,
  /** Launch-time immutable mode and role-family mask. */
  modeLocked: z.boolean().default(true),
  /**
   * Launch-time frozen role-family allowlist mask.
   * - When `enabledRolesBounded === true` (all v1.5+ runs created by engine),
   *   `enabledRoles` is a strict bounded allowlist (`[]` means 0 roles, e.g. L0 `none`,
   *   NEVER failing open to all roles).
   * - When `enabledRolesBounded` is omitted/false (legacy pre-v1.5 snapshots only),
   *   `[]` preserves legacy unbounded opt-out semantics in non-`none` modes.
   */
  enabledRoles: z.array(z.string().min(1)).default([]),
  /** Explicit discriminator set to `true` on v1.5+ runs with a frozen bounded `enabledRoles` mask. */
  enabledRolesBounded: z.boolean().optional(),
  /**
   * Launch-time frozen role-to-skill allowlist mask (keyed by role family id;
   * values are canonical skill directory `id`s).
   * Missing role key or empty array `[]` means 0 skills mounted; never allow-all.
   */
  roleSkillMask: RoleSkillMaskSchema.optional(),
  testAuthorExempt: z.boolean().default(false).optional(),
  runBaseHead: z.string().min(1).nullable().default(null).optional(),
  runBaseSnapshotCommit: z.string().min(1).nullable().default(null).optional(),
  runBaseDirty: z.record(z.string(), z.string()).default({}),
  gate: HumanGateSchema,
  reviewPolicy: ReviewPolicySchema.optional(),
  mergeStrategy: MergeStrategySchema.default("rebase"),
  status: RunStatusSchema,
  closeReason: z.string().min(1).optional(),
  closeWarnings: z.array(z.string()).optional(),
  language: PromptLanguageSchema,
  captainRef: AgentRefSchema,
  brief: RunBriefSchema.nullable().default(null),
  budget: BudgetLimitsSchema.default({}),
  runOverlay: RunOverlaySchema.optional(),
  integrationSmokeCommands: z.array(z.string()).default([]),
  tasks: z.record(z.string(), TaskContractSchema).default({}),
  leases: z.record(z.string(), AttemptLeaseSchema).default({}),
  members: z.record(z.string(), MemberRecordSchema).default({}),
  mergeQueue: z.array(MergeQueueEntrySchema).default([]),
  approvals: z.record(z.string(), ApprovalRequestSchema).default({}),
  commSeq: z.number().int().nonnegative().default(0),
  captainWakePaused: z.boolean().default(false),
  captainOutbox: z.array(CaptainOutboxItemSchema).default([]),
  captainDedupKeys: z.array(z.string()).default([]),
  sharedNotes: z.record(z.string(), SharedNoteMetaSchema).default({}),
  eventSeq: z.number().int().nonnegative().default(0),
  createdAt: EpochMsSchema,
  updatedAt: EpochMsSchema,
});
export type RunState = z.infer<typeof RunStateSchema>;
