import type { PluginTimelineTransformerContribution } from "@getpaseo/plugin/client";
import {
  MAX_ENTRIES_PER_SECTION,
  MAX_ENTRY_TEXT_CHARS,
  MAX_KEEPALIVE_ACK_CHARS,
  MAX_KEEPALIVE_GROUP_ENTRIES,
  MAX_RAW_SCAN_CHARS,
  ORCH_INBOX_KIND,
  ORCH_INBOX_VERSION,
  isOrchestratorInboxText,
  isPureKeepaliveBatch,
  parseOrchestratorInbox,
  type ParsedInboxBatch,
} from "./parseInbox.js";
import type {
  InboxRenderData,
  KeepaliveCollapsedEntryData,
  KeepaliveMetaData,
} from "./schema.js";

const PURE_ACK_PATTERN =
  /^(?:ok[\s,]+)?ack(?:nowledged)?(?:[\s.,!:;-]*(?:no\s+action(?:\s+required|\s+needed)?|no\s+anomalies|staying\s+idle|standing\s+by))?[\s.,!:;-]*$/i;

function capSummary(text: string): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= MAX_ENTRY_TEXT_CHARS) return collapsed;
  return `${collapsed.slice(0, MAX_ENTRY_TEXT_CHARS - 1)}…`;
}

function capAckText(text: string): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= MAX_KEEPALIVE_ACK_CHARS) return collapsed;
  return `${collapsed.slice(0, MAX_KEEPALIVE_ACK_CHARS - 1)}…`;
}

function extractKeepaliveSummary(data: {
  progressItems: ReadonlyArray<{ text: string }>;
  keepaliveSummary?: string | null;
}): string {
  if (typeof data.keepaliveSummary === "string" && data.keepaliveSummary.trim().length > 0) {
    return capSummary(data.keepaliveSummary);
  }
  for (let i = data.progressItems.length - 1; i >= 0; i -= 1) {
    const candidate = data.progressItems[i]?.text;
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return capSummary(candidate);
    }
  }
  return "";
}

function resolveTimestampMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return Math.floor(value);
  }
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) && ms >= 0 ? Math.floor(ms) : null;
  }
  return null;
}

/**
 * Detect whether an assistant message is a pure keepalive ACK reply with no
 * substantive content, tool calls, errors, or questions.
 */
export function isPureKeepaliveAckText(text: string): boolean {
  if (typeof text !== "string") return false;
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length > 80) return false;
  if (trimmed.includes("\n") || trimmed.includes("\r")) return false;
  return PURE_ACK_PATTERN.test(trimmed);
}

/** Deterministic 32-bit FNV-1a hash (hex) over the bounded scan range. */
function fnv1a(input: string): string {
  let hash = 0x811c9dc5;
  const limit = Math.min(input.length, MAX_RAW_SCAN_CHARS);
  for (let i = 0; i < limit; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function emptyData(rawChars: number, parseFailed: boolean): InboxRenderData {
  return {
    v: ORCH_INBOX_VERSION,
    parseFailed,
    batchId: null,
    batchSize: null,
    runId: null,
    kernelEvents: [],
    memberReports: [],
    progressItems: [],
    progressCount: null,
    hasDirective: false,
    complete: false,
    truncated: true,
    rawChars,
  };
}

function toRenderData(parsed: ParsedInboxBatch): InboxRenderData {
  const base: InboxRenderData = {
    v: ORCH_INBOX_VERSION,
    parseFailed: false,
    batchId: parsed.batchId,
    batchSize: parsed.batchSize,
    runId: parsed.runId,
    kernelEvents: parsed.kernelEvents,
    memberReports: parsed.memberReports,
    progressItems: parsed.progressItems,
    progressCount: parsed.progressCount,
    hasDirective: parsed.hasDirective,
    ...(parsed.overflow ? { overflow: parsed.overflow } : {}),
    complete: parsed.complete,
    truncated: parsed.truncated,
    rawChars: parsed.rawChars,
  };
  if (parsed.inboxKind === "keepalive" || !parsed.actionRequired) {
    base.inboxKind = parsed.inboxKind;
    base.actionRequired = parsed.actionRequired;
    if (parsed.keepaliveMeta) {
      base.keepaliveMeta = parsed.keepaliveMeta;
    }
    if (isPureKeepaliveBatch(parsed)) {
      const summary = extractKeepaliveSummary(parsed);
      const latestAt = parsed.keepaliveMeta?.timestampMs ?? null;
      base.keepaliveCount = 1;
      base.keepaliveAckCount = 0;
      base.keepaliveLatestAt = latestAt;
      base.keepaliveSummary = summary.length > 0 ? summary : null;
      base.keepaliveEntries = [
        {
          batchId: parsed.batchId,
          timestampMs: latestAt,
          acked: false,
          ackText: null,
          summary,
          meta: parsed.keepaliveMeta,
        },
      ];
    }
  }
  return base;
}

export type TimelinePluginInboxItem = {
  type: "plugin";
  id: string;
  kind: typeof ORCH_INBOX_KIND;
  version: typeof ORCH_INBOX_VERSION;
  data: InboxRenderData;
  timestamp?: number | Date;
};

export type FoldableTimelineItem =
  | TimelinePluginInboxItem
  | {
      type: "assistant_message";
      id?: string;
      text: string;
      timestamp?: number | Date;
    }
  | {
      type: "user_message";
      id?: string;
      text: string;
      timestamp?: number | Date;
    }
  | {
      type: string;
      id?: string;
      timestamp?: number | Date;
      [key: string]: unknown;
    };

function isInboxPluginItem(
  item: FoldableTimelineItem,
): item is TimelinePluginInboxItem {
  return (
    item.type === "plugin" &&
    (item as { kind?: unknown }).kind === ORCH_INBOX_KIND &&
    typeof (item as { data?: unknown }).data === "object" &&
    (item as { data?: unknown }).data !== null
  );
}

function asInboxPluginItem(
  item: FoldableTimelineItem,
): TimelinePluginInboxItem | null {
  if (isInboxPluginItem(item)) return item;
  if (item.type === "user_message" && typeof item.text === "string") {
    if (!isOrchestratorInboxText(item.text)) return null;
    const parsed = parseOrchestratorInbox(item.text);
    const rawChars = Math.min(item.text.length, MAX_RAW_SCAN_CHARS);
    const data = parsed ? toRenderData(parsed) : emptyData(rawChars, true);
    const id = parsed
      ? `orch-inbox:${idSuffix(parsed, item.text)}`
      : `orch-inbox:fallback:${fnv1a(item.text)}`;
    return {
      type: "plugin",
      id,
      kind: ORCH_INBOX_KIND,
      version: ORCH_INBOX_VERSION,
      data,
      ...(item.timestamp !== undefined ? { timestamp: item.timestamp } : {}),
    };
  }
  return null;
}

function entriesFromKeepaliveItem(
  item: TimelinePluginInboxItem,
): KeepaliveCollapsedEntryData[] {
  const data = item.data;
  const itemTs =
    resolveTimestampMs(item.timestamp) ??
    data.keepaliveLatestAt ??
    data.keepaliveMeta?.timestampMs ??
    null;
  if (data.keepaliveEntries && data.keepaliveEntries.length > 0) {
    return data.keepaliveEntries.map((entry) => ({
      ...entry,
      timestampMs: entry.timestampMs ?? itemTs,
    }));
  }
  return [
    {
      batchId: data.batchId,
      timestampMs: itemTs,
      acked: false,
      ackText: null,
      summary: extractKeepaliveSummary(data),
      meta: data.keepaliveMeta ?? null,
    },
  ];
}

interface KeepaliveRunAccumulator {
  firstId: string;
  baseData: InboxRenderData;
  runId: string | null;
  count: number;
  ackCount: number;
  latestAt: number | null;
  latestTimestamp: number | Date | undefined;
  latestSummary: string;
  latestMeta: KeepaliveMetaData | null;
  entries: KeepaliveCollapsedEntryData[];
  truncated: boolean;
  rawChars: number;
  progressItems: InboxRenderData["progressItems"];
  progressCount: number;
}

function flushKeepaliveRun(acc: KeepaliveRunAccumulator): TimelinePluginInboxItem {
  const boundedEntries =
    acc.entries.length > MAX_KEEPALIVE_GROUP_ENTRIES
      ? acc.entries.slice(acc.entries.length - MAX_KEEPALIVE_GROUP_ENTRIES)
      : acc.entries;
  const groupTruncated =
    acc.truncated ||
    acc.entries.length > MAX_KEEPALIVE_GROUP_ENTRIES ||
    acc.progressItems.length > MAX_ENTRIES_PER_SECTION;

  const data: InboxRenderData = {
    v: ORCH_INBOX_VERSION,
    parseFailed: false,
    batchId: acc.baseData.batchId,
    batchSize: acc.count,
    runId: acc.runId,
    kernelEvents: [],
    memberReports: [],
    progressItems: acc.progressItems.slice(-MAX_ENTRIES_PER_SECTION),
    progressCount: acc.progressCount,
    hasDirective: acc.baseData.hasDirective,
    complete: true,
    truncated: groupTruncated,
    rawChars: Math.min(acc.rawChars, MAX_RAW_SCAN_CHARS),
    inboxKind: "keepalive",
    actionRequired: false,
    ...(acc.latestMeta ? { keepaliveMeta: acc.latestMeta } : {}),
    keepaliveCount: acc.count,
    keepaliveAckCount: acc.ackCount,
    keepaliveLatestAt: acc.latestAt,
    keepaliveSummary: acc.latestSummary.length > 0 ? acc.latestSummary : null,
    keepaliveEntries: boundedEntries,
  };

  return {
    type: "plugin",
    id:
      acc.count > 1 || acc.ackCount > 0
        ? `orch-inbox:keepalive-group:${acc.firstId.replace(/^orch-inbox:(?:keepalive-group:)?/, "")}`
        : acc.firstId,
    kind: ORCH_INBOX_KIND,
    version: ORCH_INBOX_VERSION,
    data,
    ...(acc.latestTimestamp !== undefined
      ? { timestamp: acc.latestTimestamp }
      : {}),
  };
}

/**
 * Collapse contiguous pure `kind="keepalive" action_required="false"` inbox
 * batches (and immediately following pure ACK assistant replies for the same
 * run) into a single compact keepalive timeline item.
 *
 * Normal inbox batches, actionable keepalives (`action_required="true"` or
 * carrying kernelEvents/memberReports), non-ACK assistant messages, and
 * standalone ACKs without a preceding keepalive are preserved untouched.
 */
export function foldConsecutiveKeepaliveItems(
  items: readonly FoldableTimelineItem[],
): FoldableTimelineItem[] {
  const result: FoldableTimelineItem[] = [];
  let active: KeepaliveRunAccumulator | null = null;

  const commit = () => {
    if (active) {
      result.push(flushKeepaliveRun(active));
      active = null;
    }
  };

  for (const rawItem of items) {
    const inboxItem = asInboxPluginItem(rawItem);
    if (inboxItem) {
      if (isPureKeepaliveBatch(inboxItem.data)) {
        const incomingRunId = inboxItem.data.runId;
        const sameRun = !active || active.runId === incomingRunId;
        if (!sameRun) {
          commit();
        }
        const incomingEntries = entriesFromKeepaliveItem(inboxItem);
        const incomingCount = Math.max(
          1,
          inboxItem.data.keepaliveCount ?? incomingEntries.length,
        );
        const incomingAckCount = inboxItem.data.keepaliveAckCount ?? 0;
        const incomingTs =
          resolveTimestampMs(inboxItem.timestamp) ??
          inboxItem.data.keepaliveLatestAt ??
          inboxItem.data.keepaliveMeta?.timestampMs ??
          null;
        const incomingSummary = extractKeepaliveSummary(inboxItem.data);
        const incomingMeta = inboxItem.data.keepaliveMeta ?? null;

        if (!active) {
          active = {
            firstId: inboxItem.id,
            baseData: inboxItem.data,
            runId: incomingRunId,
            count: incomingCount,
            ackCount: incomingAckCount,
            latestAt: incomingTs,
            latestTimestamp: inboxItem.timestamp,
            latestSummary: incomingSummary,
            latestMeta: incomingMeta,
            entries: incomingEntries,
            truncated: inboxItem.data.truncated,
            rawChars: inboxItem.data.rawChars,
            progressItems: [...inboxItem.data.progressItems],
            progressCount:
              inboxItem.data.progressCount ?? inboxItem.data.progressItems.length,
          };
        } else {
          active.count += incomingCount;
          active.ackCount += incomingAckCount;
          if (incomingTs !== null && (active.latestAt === null || incomingTs >= active.latestAt)) {
            active.latestAt = incomingTs;
            active.latestTimestamp = inboxItem.timestamp;
          } else if (active.latestTimestamp === undefined && inboxItem.timestamp !== undefined) {
            active.latestTimestamp = inboxItem.timestamp;
          }
          if (incomingSummary.length > 0) active.latestSummary = incomingSummary;
          if (incomingMeta) active.latestMeta = incomingMeta;
          active.entries.push(...incomingEntries);
          active.truncated = active.truncated || inboxItem.data.truncated;
          active.rawChars += inboxItem.data.rawChars;
          active.progressItems.push(...inboxItem.data.progressItems);
          active.progressCount +=
            inboxItem.data.progressCount ?? inboxItem.data.progressItems.length;
        }
        continue;
      }

      // Actionable inbox item breaks any active keepalive run.
      commit();
      result.push(inboxItem);
      continue;
    }

    if (
      active &&
      rawItem.type === "assistant_message" &&
      typeof rawItem.text === "string" &&
      isPureKeepaliveAckText(rawItem.text)
    ) {
      const lastEntry = active.entries[active.entries.length - 1];
      if (lastEntry !== undefined && !lastEntry.acked) {
        active.ackCount += 1;
        lastEntry.acked = true;
        lastEntry.ackText = capAckText(rawItem.text);
        const ackTs = resolveTimestampMs(rawItem.timestamp);
        if (ackTs !== null && (active.latestAt === null || ackTs >= active.latestAt)) {
          active.latestAt = ackTs;
          active.latestTimestamp = rawItem.timestamp;
        }
        continue;
      }
      commit();
      result.push(rawItem);
      continue;
    }

    commit();
    result.push(rawItem);
  }

  commit();
  return result;
}

function idSuffix(parsed: ParsedInboxBatch | null, raw: string): string {
  if (parsed?.batchId) return parsed.batchId;
  if (parsed?.inboxKind === "keepalive" && parsed.runId) {
    return `${parsed.runId}:${fnv1a(raw)}`;
  }
  if (parsed?.runId) return parsed.runId;
  return fnv1a(raw);
}

/**
 * Transform only user messages whose trimmed start matches the inbox prefix.
 * Normal user messages return `undefined` so the host renders them untouched.
 * Prefixed inbox messages never flash raw XML: streaming yields a structured
 * placeholder and complete/broken input yields structured or fallback data.
 */
export function createInboxTimelineTransformer(): PluginTimelineTransformerContribution<"user_message"> {
  return {
    id: "orch-inbox",
    query: { itemType: "user_message" },
    transform(input) {
      const item = input.item as unknown as {
        type?: unknown;
        text?: unknown;
      };
      if (!item || item.type !== "user_message") return undefined;
      const raw = typeof item.text === "string" ? item.text : "";
      if (!isOrchestratorInboxText(raw)) return undefined;

      const rawChars = Math.min(raw.length, MAX_RAW_SCAN_CHARS);
      try {
        const phase = input.phase;
        if (phase !== "complete" && phase !== "streaming") {
          const fallback: InboxRenderData = emptyData(rawChars, true);
          return {
            items: [
              {
                type: "plugin",
                id: `orch-inbox:fallback:${fnv1a(raw)}`,
                kind: ORCH_INBOX_KIND,
                version: ORCH_INBOX_VERSION,
                data: fallback,
              },
            ],
          };
        }
        const parsed = parseOrchestratorInbox(raw);
        if (phase === "streaming") {
          const data: InboxRenderData = {
            v: ORCH_INBOX_VERSION,
            parseFailed: false,
            batchId: null,
            batchSize: null,
            runId: null,
            kernelEvents: [],
            memberReports: [],
            progressItems: [],
            progressCount: null,
            hasDirective: false,
            complete: false,
            truncated: false,
            rawChars,
          };
          return {
            items: [
              {
                type: "plugin",
                id: `orch-inbox:${idSuffix(parsed, raw)}`,
                kind: ORCH_INBOX_KIND,
                version: ORCH_INBOX_VERSION,
                data,
              },
            ],
          };
        }
        if (!parsed) {
          const fallback: InboxRenderData = emptyData(rawChars, true);
          return {
            items: [
              {
                type: "plugin",
                id: `orch-inbox:fallback:${fnv1a(raw)}`,
                kind: ORCH_INBOX_KIND,
                version: ORCH_INBOX_VERSION,
                data: fallback,
              },
            ],
          };
        }
        const data = toRenderData(parsed);
        return {
          items: [
            {
              type: "plugin",
              id: `orch-inbox:${idSuffix(parsed, raw)}`,
              kind: ORCH_INBOX_KIND,
              version: ORCH_INBOX_VERSION,
              data,
            },
          ],
        };
      } catch {
        // Structured fallback: never throw out of a transformer and never carry raw XML.
        const fallback: InboxRenderData = emptyData(rawChars, true);
        return {
          items: [
            {
              type: "plugin",
              id: `orch-inbox:fallback:${fnv1a(raw)}`,
              kind: ORCH_INBOX_KIND,
              version: ORCH_INBOX_VERSION,
              data: fallback,
            },
          ],
        };
      }
    },
  };
}
