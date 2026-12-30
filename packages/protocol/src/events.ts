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
