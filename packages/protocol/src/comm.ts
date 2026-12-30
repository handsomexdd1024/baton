import { z } from "zod";
import { EpochMsSchema } from "./team.js";

export const SHARED_NOTE_MAX_BYTES = 32_768;
export const CAPTAIN_OUTBOX_MAX_TEXT_CHARS = 1_200;
export const CAPTAIN_DEDUP_WINDOW_SIZE = 500;
export const NOTE_INLINE_MAX_CHARS = 4_000;
export interface CappedQuotaConfig {
  readonly floor: number;
  readonly ratio: number;
  readonly max: number;
}

export const CAPTAIN_OUTBOX_MAX_BATCH_SIZE = {
  floor: 6,
  ratio: 1.5,
  max: 20,
} as const satisfies CappedQuotaConfig;

export const CAPTAIN_OUTBOX_EARLY_FLUSH_WATERMARK = {
  floor: 4,
  ratio: 0.75,
  max: 12,
} as const satisfies CappedQuotaConfig;

export const CAPTAIN_OUTBOX_MAX_BUFFER_CAPACITY = {
  floor: 24,
  ratio: 4.0,
  max: 120,
} as const satisfies CappedQuotaConfig;

export const CAPTAIN_OUTBOX_QUOTAS = {
  maxBatchSize: CAPTAIN_OUTBOX_MAX_BATCH_SIZE,
  earlyFlushWatermark: CAPTAIN_OUTBOX_EARLY_FLUSH_WATERMARK,
  maxBufferCapacity: CAPTAIN_OUTBOX_MAX_BUFFER_CAPACITY,
} as const;

export const CAPTAIN_INBOX_OVERFLOW_HINT =
  "Remaining items queued; they will piggyback on your next orch_* tool call.";

export const PIGGYBACK_BUFFER_MAX_SIZE = CAPTAIN_OUTBOX_EARLY_FLUSH_WATERMARK.floor;
export const PIGGYBACK_BUFFER_MEMBER_RATIO = CAPTAIN_OUTBOX_EARLY_FLUSH_WATERMARK.ratio;
export const CAPTAIN_OUTBOX_FAST_DEBOUNCE_MS = 2_000;
export const CAPTAIN_OUTBOX_FAST_MAX_WAIT_MS = 8_000;
export const CAPTAIN_OUTBOX_WATCHDOG_MS = 5_000;
export const CAPTAIN_OUTBOX_KEEPALIVE_STARTED_MS = 210_000;
export const CAPTAIN_OUTBOX_KEEPALIVE_ENDED_MS = 180_000;
export const MEMBER_PENDING_DELIVERY_TTL_MS = 30 * 60_000;

export const CommDirectionSchema = z.enum([
  "member_to_captain",
  "captain_to_member",
  "kernel_to_captain",
  "kernel_to_member",
]);
export type CommDirection = z.infer<typeof CommDirectionSchema>;

export const MemberReportKindSchema = z.enum([
  "blocker",
  "question",
  "conflict",
  "progress",
  "finding",
]);
export type MemberReportKind = z.infer<typeof MemberReportKindSchema>;

export const CommKindSchema = z.enum([
  "blocker",
  "question",
  "conflict",
  "progress",
  "finding",
  "direct",
  "nudge",
  "broadcast_fanout",
  "kernel_notice",
  "subtask_proposal",
  "plan_submitted",
]);
export type CommKind = z.infer<typeof CommKindSchema>;

export const CommDeliveryStatusSchema = z.enum([
  "logged",
  "pending",
  "inflight",
  "delivered",
  "failed",
  "dropped",
  "stale",
]);
export type CommDeliveryStatus = z.infer<typeof CommDeliveryStatusSchema>;

export const CommLogEntrySchema = z.object({
  seq: z.number().int().positive(),
  runId: z.string().min(1),
  at: EpochMsSchema,
  direction: CommDirectionSchema,
  fromRole: z.string().min(1),
  toRole: z.string().min(1),
  kind: CommKindSchema,
  text: z.string().min(1),
  taskId: z.string().nullable().default(null),
  attemptId: z.string().nullable().default(null),
  leaseEpoch: z.number().int().nonnegative().default(0),
  refs: z.array(z.string()).default([]),
  outboxId: z.string().nullable().default(null),
  deliveryStatus: CommDeliveryStatusSchema.default("logged"),
  deliveredAt: EpochMsSchema.nullable().default(null),
});
export type CommLogEntry = z.infer<typeof CommLogEntrySchema>;

export const CaptainOutboxSourceSchema = z.enum([
  "member_report",
  "kernel_event",
]);
export type CaptainOutboxSource = z.infer<typeof CaptainOutboxSourceSchema>;

export const CaptainOutboxStatusSchema = z.enum([
  "pending",
  "inflight",
  "delivered",
  "dropped",
]);
export type CaptainOutboxStatus = z.infer<typeof CaptainOutboxStatusSchema>;

export const CaptainOutboxItemKindSchema = z.enum([
  "task_done",
  "task_completed",
  "review_verdict",
  "member_verdict",
  "plan_submitted",
  "risk_action",
  "merge_conflict",
  "merge_succeeded",
  "stalled",
  "l2_stalled",
  "l2_stalled_triage",
  "blocker",
  "question",
  "conflict",
  "progress",
  "finding",
  "cold_boot_paused",
  "run_paused",
]);
export type CaptainOutboxItemKind = z.infer<typeof CaptainOutboxItemKindSchema>;

export const CaptainOutboxItemSchema = z.object({
  id: z.string().min(1),
  seq: z.number().int().positive(),
  createdAt: EpochMsSchema,
  dedupKey: z.string().min(1).optional(),
  source: CaptainOutboxSourceSchema,
  kind: z.string().min(1),
  fromRole: z.string().min(1),
  taskId: z.string().nullable().default(null),
  attemptId: z.string().nullable().default(null),
  leaseEpoch: z.number().int().nonnegative().default(0),
  refs: z.array(z.string()).default([]),
  text: z.string().min(1),
  wakeRequired: z.boolean(),
  status: CaptainOutboxStatusSchema.default("pending"),
  batchId: z.string().nullable().default(null),
  dropReason: z.string().nullable().default(null),
  retryCount: z.number().int().nonnegative().default(0),
  deliveredAt: EpochMsSchema.nullable().default(null),
});
export type CaptainOutboxItem = z.infer<typeof CaptainOutboxItemSchema>;

export const MemberPendingDeliverySchema = z.object({
  id: z.string().min(1),
  commSeq: z.number().int().nonnegative().default(0),
  from: z.string().min(1),
  text: z.string().min(1),
  refs: z.array(z.string()).default([]),
  taskId: z.string().nullable().default(null),
  attemptId: z.string().nullable().default(null),
  leaseEpoch: z.number().int().nonnegative().default(0),
  createdAt: EpochMsSchema,
  expiresAt: EpochMsSchema,
  retryCount: z.number().int().nonnegative().default(0),
});
export type MemberPendingDelivery = z.infer<typeof MemberPendingDeliverySchema>;

export const SharedNoteKeySchema = z
  .string()
  .min(1)
  .max(80)
  .regex(
    /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/,
    "Note key must start with alphanumeric and contain only letters, digits, '.', '_' or '-'",
  );
export type SharedNoteKey = z.infer<typeof SharedNoteKeySchema>;

export const SharedNoteMetaSchema = z.object({
  key: SharedNoteKeySchema,
  title: z.string().min(1),
  authorRole: z.string().min(1),
  updatedByRole: z.string().min(1),
  revision: z.number().int().positive(),
  bytes: z.number().int().nonnegative(),
  createdAt: EpochMsSchema,
  updatedAt: EpochMsSchema,
});
export type SharedNoteMeta = z.infer<typeof SharedNoteMetaSchema>;
