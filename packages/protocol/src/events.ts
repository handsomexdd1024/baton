import { z } from "zod";
import {
  AgentRefSchema,
  EpochMsSchema,
  FallbackTriggerSchema,
  HumanGateSchema,
  MergeStrategySchema,
  RunModeSchema,
} from "./team.js";
import { VerdictValueSchema } from "./task.js";
import {
  ApprovalKindSchema,
  ApprovalStatusSchema,
  RunStatusSchema,
} from "./run.js";
import { CommDirectionSchema, CommKindSchema } from "./comm.js";

export const OrchEventBaseSchema = z.object({
  seq: z.number().int().positive(),
  runId: z.string().min(1),
  at: EpochMsSchema,
});
export type OrchEventBase = z.infer<typeof OrchEventBaseSchema>;

export const OrchEventSchema = z.discriminatedUnion("type", [
  OrchEventBaseSchema.extend({
    type: z.literal("run.created"),
    mode: RunModeSchema,
    gate: HumanGateSchema,
    teamName: z.string(),
  }),
  OrchEventBaseSchema.extend({
    type: z.literal("run.mode_changed"),
    from: RunModeSchema,
    to: RunModeSchema,
  }),
  OrchEventBaseSchema.extend({
    type: z.literal("run.merge_strategy_changed"),
    from: MergeStrategySchema,
    to: MergeStrategySchema,
  }),
  OrchEventBaseSchema.extend({
    type: z.literal("run.state_changed"),
    from: RunStatusSchema,
    to: RunStatusSchema,
    reason: z.string().optional(),
  }),
  OrchEventBaseSchema.extend({
    type: z.literal("brief.submitted"),
    title: z.string(),
  }),
  OrchEventBaseSchema.extend({
    type: z.literal("brief.confirmed"),
    userConfirmation: z.string(),
  }),
  OrchEventBaseSchema.extend({
    type: z.literal("task.added"),
    taskIds: z.array(z.string()),
  }),
  OrchEventBaseSchema.extend({
    type: z.literal("task.amended"),
    taskId: z.string(),
    contractRevision: z.number().int(),
  }),
  OrchEventBaseSchema.extend({
    type: z.literal("task.claimed"),
    taskId: z.string(),
    attemptId: z.string(),
    role: z.string(),
    leaseEpoch: z.number().int(),
  }),
  OrchEventBaseSchema.extend({
    type: z.literal("task.completed"),
    taskId: z.string(),
    attemptId: z.string(),
    evidenceKind: z.enum(["git-diff", "artifact-bundle"]).nullable(),
  }),
  OrchEventBaseSchema.extend({
    type: z.literal("task.verification_failed"),
    taskId: z.string(),
    attemptId: z.string(),
    reason: z.string(),
    failureStreak: z.number().int(),
  }),
  OrchEventBaseSchema.extend({
    type: z.literal("task.escalated"),
    taskId: z.string(),
    reason: z.string(),
  }),
  OrchEventBaseSchema.extend({
    type: z.literal("lease.revoked"),
    taskId: z.string(),
    attemptId: z.string(),
    leaseEpoch: z.number().int(),
    reason: z.string(),
  }),
  OrchEventBaseSchema.extend({
    type: z.literal("lease.stalled"),
    taskId: z.string(),
    attemptId: z.string(),
    role: z.string(),
    dirtyBytes: z.number().int(),
    suggestions: z.array(z.string()),
  }),
  OrchEventBaseSchema.extend({
    type: z.literal("lease.host_offline"),
    taskId: z.string(),
    attemptId: z.string(),
    hostId: z.string(),
  }),
  OrchEventBaseSchema.extend({
    type: z.literal("lease.parked"),
    taskId: z.string(),
    attemptId: z.string(),
    leaseEpoch: z.number().int(),
    role: z.string(),
    reason: z.string(),
    waitingForTaskIds: z.array(z.string()).default([]),
  }),
  OrchEventBaseSchema.extend({
    type: z.literal("lease.resumed"),
    taskId: z.string(),
    attemptId: z.string(),
    leaseEpoch: z.number().int(),
    role: z.string(),
    reason: z.string().optional(),
  }),
  OrchEventBaseSchema.extend({
    type: z.literal("review.verdict"),
    taskId: z.string(),
    reviewedTaskId: z.string(),
    verdict: VerdictValueSchema,
  }),
  OrchEventBaseSchema.extend({
    type: z.literal("repair.spawned"),
    reviewedTaskId: z.string(),
    repairTaskId: z.string(),
    rereviewTaskId: z.string(),
    round: z.number().int(),
  }),
  OrchEventBaseSchema.extend({
    type: z.literal("merge.enqueued"),
    entryId: z.string(),
    taskId: z.string(),
    branchName: z.string(),
  }),
  OrchEventBaseSchema.extend({
    type: z.literal("merge.succeeded"),
    entryId: z.string(),
    taskId: z.string(),
    integrationCommit: z.string(),
  }),
  OrchEventBaseSchema.extend({
    type: z.literal("merge.conflict"),
    entryId: z.string(),
    taskId: z.string(),
    conflictFiles: z.array(z.string()),
  }),
  OrchEventBaseSchema.extend({
    type: z.literal("merge.delivered"),
    targetBranch: z.string(),
    commit: z.string(),
    skippedFullVerify: z.boolean().optional(),
    skipReason: z.string().optional(),
    verificationSummary: z.string().optional(),
  }),
  OrchEventBaseSchema.extend({
    type: z.literal("comm.logged"),
    commSeq: z.number().int().positive(),
    direction: CommDirectionSchema,
    fromRole: z.string(),
    toRole: z.string(),
    kind: CommKindSchema,
    taskId: z.string().nullable().optional(),
  }),
  OrchEventBaseSchema.extend({
    type: z.literal("captain.wake_paused"),
    reason: z.string().optional(),
  }),
  OrchEventBaseSchema.extend({
    type: z.literal("captain.wake_resumed"),
    reason: z.string().optional(),
  }),
  OrchEventBaseSchema.extend({
    type: z.literal("captain.batch_delivered"),
    batchId: z.string(),
    count: z.number().int().nonnegative(),
    droppedCount: z.number().int().nonnegative().default(0),
  }),
  OrchEventBaseSchema.extend({
    type: z.literal("note.updated"),
    key: z.string(),
    title: z.string(),
    authorRole: z.string(),
    revision: z.number().int().positive(),
    bytes: z.number().int().nonnegative(),
  }),
  OrchEventBaseSchema.extend({
    type: z.literal("role.spawned"),
    role: z.string(),
    tier: z.string(),
    agentRef: AgentRefSchema,
    degraded: z.array(z.string()),
  }),
  OrchEventBaseSchema.extend({
    type: z.literal("role.upgraded"),
    role: z.string(),
    fromTier: z.string(),
    toTier: z.string(),
    newAgentRef: AgentRefSchema,
  }),
  OrchEventBaseSchema.extend({
    type: z.literal("role.retired"),
    role: z.string(),
    reason: z.string().optional(),
  }),
  OrchEventBaseSchema.extend({
    type: z.literal("route.fallback"),
    role: z.string(),
    tier: z.string(),
    trigger: FallbackTriggerSchema,
    fromModel: z.string(),
    toModel: z.string(),
  }),
  OrchEventBaseSchema.extend({
    type: z.literal("approval.requested"),
    approvalId: z.string(),
    kind: ApprovalKindSchema,
    summary: z.string(),
  }),
  OrchEventBaseSchema.extend({
    type: z.literal("approval.resolved"),
    approvalId: z.string(),
    status: ApprovalStatusSchema,
  }),
  OrchEventBaseSchema.extend({
    type: z.literal("member.attention"),
    role: z.string(),
    agentRef: AgentRefSchema,
    reason: z.string(),
  }),
]);
export type OrchEvent = z.infer<typeof OrchEventSchema>;

export const StallTriageClassificationSchema = z.enum([
  "productive_deep_read",
  "overthinking_no_write",
  "looping_or_stuck",
  "blocked_external",
  "uncertain",
]);
export type StallTriageClassification = z.infer<
  typeof StallTriageClassificationSchema
>;

export const StallTriageRecommendedActionSchema = z.enum([
  "grace_wait",
  "steer_write_now",
  "amend_or_split",
  "upgrade",
  "reassign",
  "unblock_or_park",
  "escalate_or_observe",
]);
export type StallTriageRecommendedAction = z.infer<
  typeof StallTriageRecommendedActionSchema
>;

export const StallTriageResultSchema = z
  .object({
    classification: StallTriageClassificationSchema,
    confidence: z.number().min(0).max(1),
    recommendedAction: StallTriageRecommendedActionSchema,
    summary: z.string().min(1).max(240),
    evidence: z.array(z.string().min(1).max(140)).min(1).max(4),
    suspectedLoopPattern: z.string().max(120).nullable(),
    suggestedPromptHint: z.string().max(160).nullable().optional(),
  })
  .strict();
export type StallTriageResult = z.infer<typeof StallTriageResultSchema>;

export const STALL_TRIAGE_RESULT_JSON_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  title: "StallTriageResult",
  type: "object",
  additionalProperties: false,
  required: [
    "classification",
    "confidence",
    "recommendedAction",
    "summary",
    "evidence",
    "suspectedLoopPattern",
  ],
  properties: {
    classification: {
      type: "string",
      enum: [
        "productive_deep_read",
        "overthinking_no_write",
        "looping_or_stuck",
        "blocked_external",
        "uncertain",
      ],
    },
    confidence: {
      type: "number",
      minimum: 0,
      maximum: 1,
    },
    recommendedAction: {
      type: "string",
      enum: [
        "grace_wait",
        "steer_write_now",
        "amend_or_split",
        "upgrade",
        "reassign",
        "unblock_or_park",
        "escalate_or_observe",
      ],
    },
    summary: {
      type: "string",
      minLength: 1,
      maxLength: 240,
    },
    evidence: {
      type: "array",
      minItems: 1,
      maxItems: 4,
      items: {
        type: "string",
        minLength: 1,
        maxLength: 140,
      },
    },
    suspectedLoopPattern: {
      type: ["string", "null"],
      maxLength: 120,
    },
    suggestedPromptHint: {
      type: ["string", "null"],
      maxLength: 160,
    },
  },
} as const satisfies Record<string, unknown>;

export const StallTriagePhaseSchema = z.enum([
  "phase1_annotate",
  "phase2_gate",
]);
export type StallTriagePhase = z.infer<typeof StallTriagePhaseSchema>;

export const StallTriageSignalSourceSchema = z.enum([
  "usage_delta",
  "timeline_seq_delta",
  "none",
]);
export type StallTriageSignalSource = z.infer<
  typeof StallTriageSignalSourceSchema
>;

export const StallTriageSignalSnapshotSchema = z.object({
  dirtyBytes: z.number().int().nonnegative(),
  silentMs: z.number().int().nonnegative(),
  agentState: z.string().min(1),
  activeTurnId: z.string().nullable(),
  contextTokensDelta: z.number().int().nullable(),
  timelineSeqDelta: z.number().int().nullable(),
  signalSource: StallTriageSignalSourceSchema,
  activityCount: z.number().int().nonnegative(),
});
export type StallTriageSignalSnapshot = z.infer<
  typeof StallTriageSignalSnapshotSchema
>;

export const StallTriageModelUsedSchema = z.object({
  hostId: z.string().min(1),
  provider: z.string().min(1),
  model: z.string().min(1),
  reasoningEffort: z.enum(["low", "medium"]),
  fallbackUsed: z.boolean(),
});
export type StallTriageModelUsed = z.infer<typeof StallTriageModelUsedSchema>;

export const StallTriageReportSchema = z.object({
  attemptId: z.string().min(1),
  taskId: z.string().min(1),
  role: z.string().min(1),
  phase: StallTriagePhaseSchema,
  signalSnapshot: StallTriageSignalSnapshotSchema,
  modelUsed: StallTriageModelUsedSchema,
  latencyMs: z.number().int().nonnegative(),
  promptTokensEst: z.number().int().nonnegative(),
  graceGranted: z.boolean(),
  graceUntil: EpochMsSchema.nullable(),
  result: StallTriageResultSchema,
});
export type StallTriageReport = z.infer<typeof StallTriageReportSchema>;
