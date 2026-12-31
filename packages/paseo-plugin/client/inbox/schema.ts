import { z } from "zod";
import {
  MAX_ENTRIES_PER_SECTION,
  MAX_ENTRY_TEXT_CHARS,
  MAX_KEEPALIVE_ACK_CHARS,
  MAX_KEEPALIVE_GROUP_ENTRIES,
  MAX_REFS_PER_ENTRY,
  ORCH_INBOX_KIND,
  ORCH_INBOX_VERSION,
} from "./parseInbox.js";

/**
 * JSON-only structural schema for the inbox timeline renderer. Mirrors the
 * parser output so the host can validate/fallback without ever seeing raw XML.
 */
export const inboxEntrySchema = z.object({
  seq: z.number().int().nonnegative().nullable(),
  kind: z.string().max(64),
  role: z.string().max(64).nullable(),
  taskId: z.string().max(128).nullable(),
  leaseEpoch: z.number().int().nonnegative().nullable(),
  refs: z.array(z.string().max(128)).max(MAX_REFS_PER_ENTRY),
  text: z.string().max(MAX_ENTRY_TEXT_CHARS),
  /** Full decoded report; `text` remains a compact preview. */
  fullText: z.string().optional(),
});

export const keepaliveMetaSchema = z.object({
  elapsedMs: z.number().int().nonnegative().nullable(),
  diffLines: z.number().int().nonnegative().nullable(),
  diffBytes: z.number().int().nonnegative().nullable(),
  activeLeases: z.number().int().nonnegative().nullable(),
  timestampMs: z.number().int().nonnegative().nullable(),
});

export const inboxOverflowSchema = z.object({
  remaining: z.number().int().nonnegative(),
  hint: z.string().max(MAX_ENTRY_TEXT_CHARS),
});

export const keepaliveCollapsedEntrySchema = z.object({
  batchId: z.string().max(256).nullable(),
  timestampMs: z.number().int().nonnegative().nullable(),
  acked: z.boolean(),
  ackText: z.string().max(MAX_KEEPALIVE_ACK_CHARS).nullable(),
  summary: z.string().max(MAX_ENTRY_TEXT_CHARS),
  meta: keepaliveMetaSchema.nullable(),
});

export const inboxRenderDataSchema = z.object({
  v: z.literal(ORCH_INBOX_VERSION),
  parseFailed: z.boolean(),
  batchId: z.string().max(256).nullable(),
  batchSize: z.number().int().nonnegative().nullable(),
  runId: z.string().max(256).nullable(),
  kernelEvents: z.array(inboxEntrySchema).max(MAX_ENTRIES_PER_SECTION),
  memberReports: z.array(inboxEntrySchema).max(MAX_ENTRIES_PER_SECTION),
  progressItems: z.array(inboxEntrySchema).max(MAX_ENTRIES_PER_SECTION),
  progressCount: z.number().int().nonnegative().nullable(),
  hasDirective: z.boolean(),
  overflow: inboxOverflowSchema.nullable().optional(),
  complete: z.boolean(),
  truncated: z.boolean(),
  rawChars: z.number().int().nonnegative(),
  inboxKind: z.enum(["batch", "keepalive"]).optional(),
  actionRequired: z.boolean().optional(),
  keepaliveMeta: keepaliveMetaSchema.nullable().optional(),
  keepaliveCount: z.number().int().positive().optional(),
  keepaliveAckCount: z.number().int().nonnegative().optional(),
  keepaliveLatestAt: z.number().int().nonnegative().nullable().optional(),
  keepaliveSummary: z.string().max(MAX_ENTRY_TEXT_CHARS).nullable().optional(),
  keepaliveEntries: z
    .array(keepaliveCollapsedEntrySchema)
    .max(MAX_KEEPALIVE_GROUP_ENTRIES)
    .optional(),
});

export type InboxEntryData = z.infer<typeof inboxEntrySchema>;
export type InboxOverflowData = z.infer<typeof inboxOverflowSchema>;
export type KeepaliveMetaData = z.infer<typeof keepaliveMetaSchema>;
export type KeepaliveCollapsedEntryData = z.infer<
  typeof keepaliveCollapsedEntrySchema
>;
export type InboxRenderData = z.infer<typeof inboxRenderDataSchema>;

export const INBOX_RENDERER_META = {
  kind: ORCH_INBOX_KIND,
  version: ORCH_INBOX_VERSION,
} as const;
