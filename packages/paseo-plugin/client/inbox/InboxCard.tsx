import { useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import {
  useTranslation,
  type PluginTimelineItemProps,
} from "@getpaseo/plugin/client";
import type { InboxBatchSummary } from "../../shared/ui-contracts.js";
import { messages } from "../i18n.js";
import { resolveReadableTextOnSurface } from "../ui-kit.js";
import type {
  InboxEntryData,
  InboxRenderData,
  KeepaliveCollapsedEntryData,
  KeepaliveMetaData,
} from "./schema.js";
import { isPureKeepaliveBatch } from "./parseInbox.js";
import { InlineSharedNote, type InboxNoteReader } from "./InlineSharedNote.js";
import {
  inboxEntryFullText,
  stripInboxMachinePrefix,
  tokenizeInboxTextAndNotes,
} from "./text.js";
import {
  canOpenInboxBoard,
  canOpenInboxRun,
  hasInboxNavigator,
  openInboxBoard,
  openInboxRun,
} from "./runtime.js";

type AttentionBadge = "blocker" | "question" | "conflict" | "error" | "offline";

const ATTENTION_ORDER: readonly AttentionBadge[] = [
  "blocker",
  "question",
  "conflict",
  "error",
  "offline",
];

const NON_MEMBER_ROLES = new Set(["kernel", "system", "orchestrator", "captain"]);

const MAX_HEADLINE_CHARS = 80;

const styles = StyleSheet.create({
  card: { borderRadius: 10, borderWidth: 1, overflow: "hidden" },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    minHeight: 44,
    gap: 6,
  },
  headerCompact: { paddingHorizontal: 8, paddingVertical: 6 },
  headerComfort: { paddingHorizontal: 12, paddingVertical: 9 },
  headerMain: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    flexShrink: 1,
    gap: 6,
  },
  headerMeta: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  badgeRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 4,
  },
  badge: {
    borderRadius: 6,
    borderWidth: 1,
    paddingHorizontal: 6,
    paddingVertical: 1,
  },
  body: {
    borderTopWidth: 1,
    paddingVertical: 8,
    gap: 8,
  },
  section: { gap: 6 },
  entry: {
    borderRadius: 8,
    borderWidth: 1,
    paddingHorizontal: 8,
    paddingVertical: 6,
    gap: 4,
  },
  entryMeta: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  chipRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 4,
  },
  chip: {
    borderRadius: 6,
    paddingHorizontal: 6,
    paddingVertical: 1,
  },
  footer: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
  },
  action: {
    borderRadius: 8,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  keepaliveCard: {
    borderRadius: 8,
    borderWidth: 1,
    overflow: "hidden",
  },
  keepaliveRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    paddingHorizontal: 10,
    paddingVertical: 4,
    gap: 6,
  },
  keepaliveMain: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    flexShrink: 1,
    gap: 6,
  },
  keepaliveMeta: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  keepaliveBody: {
    borderTopWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 6,
    gap: 4,
  },
  keepaliveEntry: {
    borderRadius: 6,
    borderWidth: 1,
    paddingHorizontal: 8,
    paddingVertical: 4,
    gap: 2,
  },
  keepaliveEntryRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 6,
  },
});

function formatElapsedCompact(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return remMinutes > 0 ? `${hours}h ${remMinutes}m` : `${hours}h`;
}

function formatBytesCompact(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function clockText(timestamp: Date): string {
  const date = timestamp instanceof Date ? timestamp : new Date(NaN);
  if (Number.isNaN(date.getTime())) return "--:--:--";
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function bracketTokens(text: string): string[] {
  const tokens: string[] = [];
  let pos = 0;
  while (tokens.length < 8) {
    const open = text.indexOf("[", pos);
    if (open < 0) break;
    const close = text.indexOf("]", open + 1);
    if (close < 0 || close - open > 40) {
      pos = open + 1;
      continue;
    }
    tokens.push(text.slice(open + 1, close).trim().toLowerCase());
    pos = close + 1;
  }
  return tokens;
}

function isRealMemberRole(role: string | null): role is string {
  if (!role) return false;
  const trimmed = role.trim();
  if (trimmed.length === 0) return false;
  return !NON_MEMBER_ROLES.has(trimmed.toLowerCase());
}

function toSingleLineHeadline(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length === 0) return "";
  const firstLine = trimmed.split(/\r?\n/, 1)[0] ?? "";
  const collapsed = firstLine.trim().replace(/\s+/g, " ");
  if (collapsed.length <= MAX_HEADLINE_CHARS) return collapsed;
  return `${collapsed.slice(0, MAX_HEADLINE_CHARS - 1)}…`;
}

function classifyEntryCategory(
  entry: InboxEntryData,
): "done" | "blocked" | "question" | "system" {
  const tokens = [entry.kind.trim().toLowerCase(), ...bracketTokens(entry.text)];
  for (const token of tokens) {
    if (!token) continue;
    if (
      token.includes("block") ||
      token.includes("conflict") ||
      token.includes("error") ||
      token.includes("fail") ||
      token.includes("stall") ||
      token.includes("reject") ||
      token.includes("offline") ||
      token.includes("escalat")
    ) {
      return "blocked";
    }
    if (
      token.includes("question") ||
      token.includes("needs_input") ||
      token.includes("permission") ||
      token.includes("approval") ||
      token.includes("decision")
    ) {
      return "question";
    }
    if (
      token.includes("done") ||
      token.includes("complete") ||
      token.includes("merged") ||
      token.includes("resolved") ||
      token.includes("pass") ||
      token.includes("succeed") ||
      token.includes("deliver")
    ) {
      return "done";
    }
  }
  return "system";
}

function countDistinctSources(data: InboxRenderData): number {
  const sources = new Set<string>();
  if (data.kernelEvents.length > 0) sources.add("kernel");
  for (const entry of [...data.memberReports, ...data.progressItems]) {
    if (entry.role && entry.role.trim().length > 0) {
      sources.add(entry.role.trim().toLowerCase());
    } else {
      sources.add("unknown");
    }
  }
  return sources.size;
}

/**
 * Compute the frozen `InboxBatchSummary` contract for a parsed inbox batch.
 *
 * - Single-source batches (zero kernel events, all entries from the exact same
 *   real member role) expose `singleSourceRole` and `singleSourceHeadline`.
 * - Mixed-source or system/kernel batches set `singleSourceRole: null` and rely
 *   on `countsByCategory`.
 */
export function summarizeInboxBatch(data: InboxRenderData): InboxBatchSummary {
  const rawEntries: InboxEntryData[] = [
    ...data.kernelEvents,
    ...data.memberReports,
    ...data.progressItems,
  ];
  let done = 0;
  let blocked = 0;
  let question = 0;
  let system = 0;
  for (const entry of rawEntries) {
    const category = classifyEntryCategory(entry);
    if (category === "done") done += 1;
    else if (category === "blocked") blocked += 1;
    else if (category === "question") question += 1;
    else system += 1;
  }

  let singleSourceRole: string | null = null;
  let singleSourceHeadline: string | null = null;
  const memberEntries = [...data.memberReports, ...data.progressItems];
  const entriesComplete =
    data.complete &&
    (data.batchSize === null || data.batchSize <= rawEntries.length) &&
    (data.progressCount === null || data.progressCount <= data.progressItems.length);
  if (
    !data.parseFailed &&
    entriesComplete &&
    data.kernelEvents.length === 0 &&
    memberEntries.length > 0
  ) {
    const firstRole = memberEntries[0]!.role;
    if (isRealMemberRole(firstRole)) {
      const normalized = firstRole.trim().toLowerCase();
      const allSameMember = memberEntries.every(
        (entry) =>
          isRealMemberRole(entry.role) &&
          entry.role.trim().toLowerCase() === normalized,
      );
      if (allSameMember) {
        singleSourceRole = firstRole.trim();
            let headline = "";
            for (const entry of memberEntries) {
              const candidate = toSingleLineHeadline(stripInboxMachinePrefix(entry.text));
              if (candidate.length > 0) {
                headline = stripInboxMachinePrefix(candidate);
                break;
          }
        }
        singleSourceHeadline = headline.length > 0 ? headline : null;
      }
    }
  }

  return {
    itemCount: rawEntries.length,
    singleSourceRole,
    singleSourceHeadline,
    countsByCategory: { done, blocked, question, system },
    rawEntries,
  };
}

function roleBadgeColor(
  role: string,
  theme: PluginTimelineItemProps["theme"],
): string {
  const normalized = role.trim().toLowerCase();
  if (
    normalized.includes("review") ||
    normalized.includes("security") ||
    normalized.includes("qa") ||
    normalized.includes("verif")
  ) {
    return theme.colors.statusWarning;
  }
  if (normalized.includes("integrat") || normalized.includes("merg")) {
    return theme.colors.statusSuccess;
  }
  return theme.colors.accent;
}

function detectAttention(data: InboxRenderData): AttentionBadge[] {
  const found = new Set<AttentionBadge>();
  const entries = [
    ...data.kernelEvents,
    ...data.memberReports,
    ...data.progressItems,
  ];
  for (const entry of entries) {
    const tokens = [entry.kind.toLowerCase(), ...bracketTokens(entry.text)];
    for (const token of tokens) {
      if (!token) continue;
      if (token.includes("offline")) found.add("offline");
      else if (token.includes("conflict")) found.add("conflict");
      else if (token.includes("block")) found.add("blocker");
      else if (
        token.includes("question") ||
        token.includes("needs_input") ||
        token.includes("permission") ||
        token.includes("approval")
      ) {
        found.add("question");
      } else if (token.includes("error") || token.includes("fail")) {
        found.add("error");
      }
    }
  }
  return ATTENTION_ORDER.filter((badge) => found.has(badge)).slice(0, 3);
}

function badgeToneColor(
  badge: AttentionBadge,
  theme: PluginTimelineItemProps["theme"],
): string {
  if (badge === "blocker" || badge === "error") return theme.colors.statusDanger;
  if (badge === "question" || badge === "conflict") {
    return theme.colors.statusWarning;
  }
  return theme.colors.foregroundMuted;
}

function entryRefLabel(ref: string): string {
  return ref.startsWith("note:") ? ref : `note:${ref}`;
}

/** Last six characters of the run id, or an em dash when absent. */
export function formatInboxRunSuffix(runId: string | null): string {
  return runId ? runId.slice(-6) : "—";
}

/**
 * Collapsed-by-default timeline card for a parsed Captain inbox batch.
 *
 * - Single-source real member role batches surface a role-exclusive badge and
 *   single-line headline while collapsed.
 * - Multi-source / system batches surface compact category counts
 *   (`done` / `blocked` / `question` / `system`).
 * - Never renders raw XML and preserves legacy `inbox-card` /
 *   `inbox-card-toggle` testIDs alongside `orch-inbox-card-{batchId}`.
 */
export function InboxCard({
  theme,
  layout,
  item,
  timestamp,
  noteReader,
}: PluginTimelineItemProps<InboxRenderData> & { noteReader?: InboxNoteReader }) {
  const { t } = useTranslation(messages);
  const [expanded, setExpanded] = useState(false);
  const data = item.data;

  const compact = layout.compact;
  const fontSizeSm = theme.fontSize?.sm ?? 11;
  const fontSizeBase = theme.fontSize?.base ?? theme.fontSize?.sm ?? 12;
  const fontSizeLg = theme.fontSize?.lg ?? theme.fontSize?.base ?? 13;

  const eventsCount = data.kernelEvents.length;
  const reportsCount = data.memberReports.length;
  const progressCount = data.progressCount ?? data.progressItems.length;
  const summary = [
    { count: eventsCount, label: t("inbox.events") },
    { count: reportsCount, label: t("inbox.reports") },
    { count: progressCount, label: t("inbox.progress") },
  ]
    .filter((part) => part.count > 0)
    .map((part) => `${part.label} ${part.count}`)
    .join(" · ") || t("inbox.title");
  const batchSummary = summarizeInboxBatch(data);
  const sourceCount = countDistinctSources(data);
  const primaryText = data.parseFailed ? t("inbox.parseFallback") : summary;
  const runId = data.runId;
  const runSuffix = formatInboxRunSuffix(runId);
  const badges = detectAttention(data);
  const canOpen = hasInboxNavigator() && typeof runId === "string" && runId.length > 0;
  const canOpenRun = canOpen && canOpenInboxRun();
  const canOpenBoard = canOpen && canOpenInboxBoard();

  const cardBatchId =
    data.batchId && data.batchId.length > 0
      ? data.batchId
      : runId && runId.length > 0
        ? runId
        : "unknown";

  const isSingleSource = batchSummary.singleSourceRole !== null;
  const singleRoleColor = isSingleSource
    ? roleBadgeColor(batchSummary.singleSourceRole!, theme)
    : theme.colors.accent;
  const singleRoleOnSurface2 = resolveReadableTextOnSurface(
    singleRoleColor,
    theme.colors.surface2,
  );
  const accentOnSurface0 = resolveReadableTextOnSurface(
    theme.colors.accent,
    theme.colors.surface0,
  );
  const accentOnSurface1 = resolveReadableTextOnSurface(
    theme.colors.accent,
    theme.colors.surface1,
  );
  const warningOnSurface0 = resolveReadableTextOnSurface(
    theme.colors.statusWarning,
    theme.colors.surface0,
  );
  const mutedOnSurface0 = resolveReadableTextOnSurface(
    theme.colors.foregroundMuted,
    theme.colors.surface0,
  );
  const mutedOnSurface1 = resolveReadableTextOnSurface(
    theme.colors.foregroundMuted,
    theme.colors.surface1,
  );
  const mutedOnSurface2 = resolveReadableTextOnSurface(
    theme.colors.foregroundMuted,
    theme.colors.surface2,
  );
  const fgOnSurface0 = resolveReadableTextOnSurface(
    theme.colors.foreground,
    theme.colors.surface0,
  );
  const fgOnSurface1 = resolveReadableTextOnSurface(
    theme.colors.foreground,
    theme.colors.surface1,
  );
  const fgOnSurface2 = resolveReadableTextOnSurface(
    theme.colors.foreground,
    theme.colors.surface2,
  );
  const cardA11yLabel = isSingleSource
    ? `${t("inbox.singleSourceBadge", { role: batchSummary.singleSourceRole! })}: ${batchSummary.singleSourceHeadline ?? primaryText}`
    : `${t("inbox.title")}: ${primaryText}`;

  const toggleExpanded = (event?: { stopPropagation?: () => void }) => {
    event?.stopPropagation?.();
    setExpanded((prev) => !prev);
  };

  const formatKeepaliveDiffText = (
    meta: KeepaliveMetaData | null,
  ): string | null => {
    if (!meta) return null;
    const hasLines = meta.diffLines !== null && meta.diffLines !== undefined;
    const hasBytes = meta.diffBytes !== null && meta.diffBytes !== undefined;
    if (hasLines && hasBytes) {
      return t("inbox.keepaliveDiff", {
        lines: meta.diffLines!,
        bytes: formatBytesCompact(meta.diffBytes!),
      });
    }
    if (hasLines) {
      return t("inbox.keepaliveDiffLines", { lines: meta.diffLines! });
    }
    if (hasBytes) {
      return t("inbox.keepaliveDiffBytes", {
        bytes: formatBytesCompact(meta.diffBytes!),
      });
    }
    return null;
  };

  const isKeepalive = isPureKeepaliveBatch(data);
  if (isKeepalive) {
    const keepaliveCount = Math.max(
      1,
      data.keepaliveCount ?? data.keepaliveEntries?.length ?? 1,
    );
    const ackCount = data.keepaliveAckCount ?? 0;
    const latestMs =
      data.keepaliveLatestAt ?? data.keepaliveMeta?.timestampMs ?? null;
    const latestClock =
      latestMs !== null ? clockText(new Date(latestMs)) : clockText(timestamp);
    const label =
      keepaliveCount > 1
        ? t("inbox.keepaliveBar", { count: keepaliveCount })
        : t("inbox.keepaliveSingle");
    const latestMeta: KeepaliveMetaData | null = data.keepaliveMeta ?? null;
    const metaParts: string[] = [];
    if (latestMeta?.elapsedMs !== null && latestMeta?.elapsedMs !== undefined) {
      metaParts.push(
        t("inbox.keepaliveElapsed", {
          elapsed: formatElapsedCompact(latestMeta.elapsedMs),
        }),
      );
    }
    const diffText = formatKeepaliveDiffText(latestMeta);
    if (diffText) {
      metaParts.push(diffText);
    }
    const inlineSummary =
      data.keepaliveSummary && data.keepaliveSummary.trim().length > 0
        ? data.keepaliveSummary.trim()
        : metaParts.join(" · ");
    const rawEntries: KeepaliveCollapsedEntryData[] =
      data.keepaliveEntries && data.keepaliveEntries.length > 0
        ? data.keepaliveEntries
        : [
            {
              batchId: data.batchId,
              timestampMs: latestMs,
              acked: ackCount > 0,
              ackText: null,
              summary:
                data.keepaliveSummary ??
                data.progressItems.map((entry) => entry.text).join(" · "),
              meta: latestMeta,
            },
          ];

    return (
      <View
        testID="inbox-card"
        style={[
          styles.keepaliveCard,
          {
            backgroundColor: theme.colors.surface0,
            borderColor: theme.colors.border,
          },
        ]}
      >
        <Pressable
          testID={`orch-inbox-card-${cardBatchId}`}
          accessibilityRole="button"
          accessibilityLabel={t("inbox.keepaliveA11y", {
            count: keepaliveCount,
            time: latestClock,
          })}
          accessibilityState={{ expanded }}
          onPress={toggleExpanded}
          style={[
            styles.keepaliveRow,
            {
              minHeight: compact ? 44 : 30,
              backgroundColor: theme.colors.surface0,
            },
          ]}
        >
          <View style={styles.keepaliveMain}>
            <Text
              style={{
                color: mutedOnSurface0,
                fontSize: fontSizeSm,
              }}
            >
              {"●"}
            </Text>
            <Text
              testID="orch-inbox-keepalive-bar"
              numberOfLines={1}
              style={{
                color: mutedOnSurface0,
                fontSize: fontSizeSm,
                fontWeight: "500",
              }}
            >
              {label}
            </Text>
            {ackCount > 0 ? (
              <View
                testID="orch-inbox-keepalive-ack-badge"
                style={[
                  styles.chip,
                  { backgroundColor: theme.colors.surface2 },
                ]}
              >
                <Text
                  style={{
                    color: mutedOnSurface2,
                    fontSize: fontSizeSm,
                  }}
                >
                  {ackCount > 1
                    ? `${t("inbox.keepaliveAcked")} ${ackCount}`
                    : t("inbox.keepaliveAcked")}
                </Text>
              </View>
            ) : null}
            {inlineSummary.length > 0 && !expanded ? (
              <Text
                testID="orch-inbox-keepalive-summary"
                numberOfLines={1}
                style={{
                  color: mutedOnSurface0,
                  fontSize: fontSizeSm,
                  flexShrink: 1,
                }}
              >
                {inlineSummary}
              </Text>
            ) : null}
          </View>
          <View style={styles.keepaliveMeta}>
            <Text
              testID="orch-inbox-keepalive-time"
              style={{
                color: mutedOnSurface0,
                fontSize: fontSizeSm,
              }}
            >
              {t("inbox.keepaliveLatest", { time: latestClock })}
            </Text>
            <Text
              style={{
                color: mutedOnSurface0,
                fontSize: fontSizeSm,
              }}
            >
              {expanded ? t("inbox.collapse") : t("inbox.expand")}
            </Text>
          </View>
        </Pressable>

        {expanded ? (
          <View
            testID="orch-inbox-keepalive-details"
            style={[
              styles.keepaliveBody,
              {
                borderTopColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
              },
            ]}
          >
            <Text
              style={{
                color: mutedOnSurface1,
                fontSize: fontSizeSm,
              }}
            >
              {t("inbox.keepaliveNoAction")}
            </Text>
            {rawEntries.map((entry, idx) => {
              const entryClock =
                entry.timestampMs !== null
                  ? clockText(new Date(entry.timestampMs))
                  : latestClock;
              const entryMetaParts: string[] = [];
              if (entry.meta?.elapsedMs !== null && entry.meta?.elapsedMs !== undefined) {
                entryMetaParts.push(
                  t("inbox.keepaliveElapsed", {
                    elapsed: formatElapsedCompact(entry.meta.elapsedMs),
                  }),
                );
              }
              const entryDiffText = formatKeepaliveDiffText(entry.meta);
              if (entryDiffText) {
                entryMetaParts.push(entryDiffText);
              }
              return (
                <View
                  key={`ka-${entry.batchId ?? idx}-${idx}`}
                  testID={`orch-inbox-keepalive-entry-${idx}`}
                  style={[
                    styles.keepaliveEntry,
                    {
                      borderColor: theme.colors.border,
                      backgroundColor: theme.colors.surface0,
                    },
                  ]}
                >
                  <View style={styles.keepaliveEntryRow}>
                    <Text
                      style={{
                        color: mutedOnSurface0,
                        fontSize: fontSizeSm,
                      }}
                    >
                      {`${entry.batchId ?? `#${idx + 1}`} · ${entryClock}`}
                    </Text>
                    {entry.acked ? (
                      <View
                        style={[
                          styles.chip,
                          { backgroundColor: theme.colors.surface2 },
                        ]}
                      >
                        <Text
                          style={{
                            color: mutedOnSurface2,
                            fontSize: fontSizeSm,
                          }}
                        >
                          {entry.ackText
                            ? `${t("inbox.keepaliveAcked")} · ${entry.ackText}`
                            : t("inbox.keepaliveAcked")}
                        </Text>
                      </View>
                    ) : null}
                  </View>
                  {entryMetaParts.length > 0 ? (
                    <Text
                      style={{
                        color: mutedOnSurface0,
                        fontSize: fontSizeSm,
                      }}
                    >
                      {entryMetaParts.join(" · ")}
                    </Text>
                  ) : null}
                  {entry.summary.length > 0 ? (
                    <Text
                      style={{
                        color: fgOnSurface0,
                        fontSize: fontSizeSm,
                      }}
                    >
                      {entry.summary}
                    </Text>
                  ) : null}
                </View>
              );
            })}
          </View>
        ) : null}
      </View>
    );
  }

  const categoryChips: ReadonlyArray<{
    readonly key: "done" | "blocked" | "question" | "system";
    readonly count: number;
    readonly label: string;
    readonly color: string;
  }> = [
    {
      key: "done" as const,
      count: batchSummary.countsByCategory.done,
      label: t("inbox.doneCount", { count: batchSummary.countsByCategory.done }),
      color: theme.colors.statusSuccess,
    },
    {
      key: "blocked" as const,
      count: batchSummary.countsByCategory.blocked,
      label: t("inbox.blockedCount", { count: batchSummary.countsByCategory.blocked }),
      color: theme.colors.statusDanger,
    },
    {
      key: "question" as const,
      count: batchSummary.countsByCategory.question,
      label: t("inbox.questionCount", { count: batchSummary.countsByCategory.question }),
      color: theme.colors.statusWarning,
    },
    {
      key: "system" as const,
      count: batchSummary.countsByCategory.system,
      label: t("inbox.systemCount", { count: batchSummary.countsByCategory.system }),
      color: theme.colors.foregroundMuted,
    },
  ].filter((chip) => chip.count > 0);

  const renderEntry = (
    entry: InboxEntryData,
    sectionKey: string,
    index: number,
    noteReader?: InboxNoteReader,
  ) => {
    const meta: string[] = [];
    if (entry.kind) meta.push(entry.kind);
    if (entry.role) meta.push(entry.role);
    if (entry.taskId) meta.push(entry.taskId);
    if (entry.seq !== null) meta.push(`#${entry.seq}`);
    if (entry.leaseEpoch !== null) meta.push(`e${entry.leaseEpoch}`);
    const body = inboxEntryFullText(entry);
    const parts = tokenizeInboxTextAndNotes(body);
    const inlineNotes = new Set(
      parts.filter((part) => part.kind === "note").map((part) => part.kind === "note" ? part.key : ""),
    );
    return (
      <View
        key={`${sectionKey}-${index}`}
        testID={`inbox-entry-${sectionKey}-${index}`}
        style={[
          styles.entry,
          {
            backgroundColor: theme.colors.surface2,
            borderColor: theme.colors.border,
          },
        ]}
      >
        {meta.length > 0 ? (
          <View style={styles.entryMeta}>
            {meta.map((label, metaIndex) => (
              <View
                key={`${label}-${metaIndex}`}
                style={[
                  styles.badge,
                  {
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface0,
                  },
                ]}
              >
                <Text
                  style={{
                    color: mutedOnSurface0,
                    fontSize: fontSizeSm,
                  }}
                >
                  {label}
                </Text>
              </View>
            ))}
          </View>
        ) : null}
        {body.length > 0 ? (
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "flex-start", gap: 4 }}>
            {parts.map((part, partIndex) =>
              part.kind === "text" ? (
                <Text
                  key={`inline-text-${partIndex}`}
                  style={{ color: fgOnSurface2, fontSize: fontSizeBase, minWidth: 0 }}
                >
                  {part.text}
                </Text>
              ) : runId ? (
                <InlineSharedNote
                  key={`inline-note-${partIndex}`}
                  testID={`orch-inbox-note-${sectionKey}-${part.key}`}
                  runId={runId}
                  noteKey={part.key}
                  theme={theme}
                  noteReader={noteReader}
                />
              ) : (
                <Text key={`inline-note-${partIndex}`} style={{ color: accentOnSurface0, fontSize: fontSizeBase }}>
                  {`note:${part.key}`}
                </Text>
              ),
            )}
          </View>
        ) : null}
        {entry.refs.length > 0 ? (
          <View style={styles.chipRow}>
            {entry.refs.map((ref, refIndex) => {
              const key = ref.startsWith("note:") ? ref.slice(5) : ref;
              if (inlineNotes.has(key)) return null;
              if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(key)) {
                return (
                  <View key={`${ref}-${refIndex}`} style={[styles.chip, { backgroundColor: theme.colors.surface0 }]}>
                    <Text style={{ color: accentOnSurface0, fontSize: fontSizeSm }}>{entryRefLabel(ref)}</Text>
                  </View>
                );
              }
              return runId ? (
                <InlineSharedNote
                  key={`${ref}-${refIndex}`}
                  testID={`orch-inbox-note-${sectionKey}-${key}`}
                  runId={runId}
                  noteKey={key}
                  theme={theme}
                  noteReader={noteReader}
                />
              ) : (
                <Text key={`${ref}-${refIndex}`} style={{ color: accentOnSurface0, fontSize: fontSizeSm }}>{entryRefLabel(ref)}</Text>
              );
            })}
          </View>
        ) : null}
      </View>
    );
  };

  const renderSection = (
    key: string,
    heading: string,
    entries: InboxEntryData[],
  ) => {
    if (entries.length === 0) return null;
    return (
      <View key={key} style={styles.section}>
        <Text
          style={{
            color: fgOnSurface1,
            fontSize: fontSizeLg,
            fontWeight: "600",
          }}
        >
          {`${heading} (${entries.length})`}
        </Text>
        {entries.map((entry, index) => renderEntry(entry, key, index, noteReader))}
      </View>
    );
  };

  const hasEntries =
    data.kernelEvents.length > 0 ||
    data.memberReports.length > 0 ||
    data.progressItems.length > 0;

  return (
    <View
      testID="inbox-card"
      style={[
        styles.card,
        {
          backgroundColor: theme.colors.surface1,
          borderColor: isSingleSource ? singleRoleColor : theme.colors.border,
        },
      ]}
    >
      <Pressable
        testID={`orch-inbox-card-${cardBatchId}`}
        accessibilityRole="button"
        accessibilityLabel={cardA11yLabel}
        accessibilityState={{ expanded }}
        onPress={toggleExpanded}
        style={{ backgroundColor: theme.colors.surface1 }}
      >
        <Pressable
          testID="inbox-card-toggle"
          accessible={false}
          importantForAccessibility="no"
          pointerEvents="none"
          disabled
          accessibilityState={{ expanded }}
          onPress={toggleExpanded}
          style={[
            styles.header,
            compact ? styles.headerCompact : styles.headerComfort,
            { backgroundColor: theme.colors.surface1 },
          ]}
        >
          <View style={styles.headerMain}>
            {isSingleSource ? (
              <View
                testID={`orch-inbox-role-badge-${batchSummary.singleSourceRole!}`}
                style={[
                  styles.badge,
                  {
                    borderColor: singleRoleColor,
                    backgroundColor: theme.colors.surface2,
                  },
                ]}
              >
                <Text
                  style={{
                    color: singleRoleOnSurface2,
                    fontSize: fontSizeSm,
                    fontWeight: "700",
                  }}
                >
                  {t("inbox.singleSourceBadge", {
                    role: batchSummary.singleSourceRole!,
                  })}
                </Text>
              </View>
            ) : !data.parseFailed && sourceCount > 1 ? (
              <View
                testID="orch-inbox-mixed-badge"
                style={[
                  styles.badge,
                  {
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface2,
                  },
                ]}
              >
                <Text
                  style={{
                    color: mutedOnSurface2,
                    fontSize: fontSizeSm,
                    fontWeight: "600",
                  }}
                >
                  {t("inbox.mixedSources", { count: sourceCount })}
                </Text>
              </View>
            ) : null}

            <Text
              numberOfLines={1}
              style={{
                color: fgOnSurface1,
                fontSize: fontSizeBase,
                fontWeight: "600",
              }}
            >
              {primaryText}
            </Text>

            {isSingleSource && !expanded && batchSummary.singleSourceHeadline ? (
              <Text
                testID="orch-inbox-single-headline"
                numberOfLines={1}
                style={{
                  color: mutedOnSurface1,
                  fontSize: fontSizeSm,
                  flexShrink: 1,
                }}
              >
                {batchSummary.singleSourceHeadline}
              </Text>
            ) : null}

            {!isSingleSource && !data.parseFailed && categoryChips.length > 0 ? (
              <View style={styles.badgeRow}>
                {categoryChips.map((chip) => {
                  const chipFg = resolveReadableTextOnSurface(
                    chip.color,
                    theme.colors.surface0,
                  );
                  return (
                    <View
                      key={chip.key}
                      testID={`orch-inbox-count-${chip.key}`}
                      style={[
                        styles.badge,
                        {
                          borderColor: chip.color,
                          backgroundColor: theme.colors.surface0,
                        },
                      ]}
                    >
                      <Text
                        style={{
                          color: chipFg,
                          fontSize: fontSizeSm,
                          fontWeight: "600",
                        }}
                      >
                        {chip.label}
                      </Text>
                    </View>
                  );
                })}
              </View>
            ) : null}

            {!data.parseFailed && !data.complete ? (
              <Text
                style={{
                  color: mutedOnSurface1,
                  fontSize: fontSizeSm,
                }}
              >
                {t("inbox.receiving")}
              </Text>
            ) : null}
            {!data.parseFailed && data.complete && progressCount > 0 ? (
              <Text
                style={{
                  color: mutedOnSurface1,
                  fontSize: fontSizeSm,
                }}
              >
                {`${t("inbox.progress")} ${progressCount}`}
              </Text>
            ) : null}
            {!data.parseFailed && data.overflow && data.overflow.remaining > 0 ? (
              <View
                testID="orch-inbox-overflow-badge"
                style={[
                  styles.badge,
                  {
                    borderColor: theme.colors.statusWarning,
                    backgroundColor: theme.colors.surface0,
                  },
                ]}
              >
                <Text
                  style={{
                    color: warningOnSurface0,
                    fontSize: fontSizeSm,
                    fontWeight: "600",
                  }}
                >
                  {`+${data.overflow.remaining}`}
                </Text>
              </View>
            ) : null}
          </View>
          <View style={styles.headerMeta}>
            {runId ? (
              <Text
                style={{
                  color: mutedOnSurface1,
                  fontSize: fontSizeSm,
                }}
              >
                {t("inbox.runLabel", { run: runSuffix })}
              </Text>
            ) : null}
            <Text
              style={{
                color: mutedOnSurface1,
                fontSize: fontSizeSm,
              }}
            >
              {clockText(timestamp)}
            </Text>
            {badges.length > 0 ? (
              <View style={styles.badgeRow}>
                {badges.map((badge) => {
                  const toneColor = badgeToneColor(badge, theme);
                  const toneText = resolveReadableTextOnSurface(
                    toneColor,
                    theme.colors.surface1,
                  );
                  return (
                    <View
                      key={badge}
                      style={[
                        styles.badge,
                        { borderColor: toneColor },
                      ]}
                    >
                      <Text
                        accessibilityLabel={`${t("inbox.attention")} ${badge}`}
                        style={{
                          color: toneText,
                          fontSize: fontSizeSm,
                        }}
                      >
                        {`${t("inbox.attention")} · ${badge}`}
                      </Text>
                    </View>
                  );
                })}
              </View>
            ) : null}
            <Text
              style={{
                color: accentOnSurface1,
                fontSize: fontSizeSm,
              }}
            >
              {expanded ? t("inbox.collapse") : t("inbox.expand")}
            </Text>
          </View>
        </Pressable>
      </Pressable>

      {expanded ? (
        <View
          style={[
            styles.body,
            {
              borderTopColor: theme.colors.border,
              paddingHorizontal: compact ? 8 : 12,
            },
          ]}
        >
          {data.parseFailed ? (
            <Text
              style={{
                color: mutedOnSurface1,
                fontSize: fontSizeBase,
              }}
            >
              {t("inbox.parseFallback")}
            </Text>
          ) : (
            <>
              {!hasEntries && data.complete ? (
                <Text
                  style={{
                    color: mutedOnSurface1,
                    fontSize: fontSizeBase,
                  }}
                >
                  {t("inbox.empty")}
                </Text>
              ) : null}
              {hasEntries ? (
                <>
                  {renderSection(
                    "events",
                    t("inbox.events"),
                    data.kernelEvents,
                  )}
                  {renderSection(
                    "reports",
                    t("inbox.reports"),
                    data.memberReports,
                  )}
                  {renderSection(
                    "progress",
                    t("inbox.progress"),
                    data.progressItems,
                  )}
                </>
              ) : null}
              {data.overflow && data.overflow.remaining > 0 ? (
                <View
                  testID="orch-inbox-overflow"
                  style={[
                    styles.entry,
                    {
                      borderColor: theme.colors.statusWarning,
                      backgroundColor: theme.colors.surface0,
                    },
                  ]}
                >
                  <Text
                    style={{
                      color: warningOnSurface0,
                      fontSize: fontSizeSm,
                      fontWeight: "600",
                    }}
                  >
                    {t("inbox.overflowQueued", { count: data.overflow.remaining })}
                  </Text>
                  {data.overflow.hint.trim().length > 0 ? (
                    <Text
                      style={{
                        color: mutedOnSurface0,
                        fontSize: fontSizeSm,
                      }}
                    >
                      {data.overflow.hint}
                    </Text>
                  ) : null}
                </View>
              ) : null}
              {data.hasDirective ? (
                <Text
                  style={{
                    color: mutedOnSurface1,
                    fontSize: fontSizeSm,
                  }}
                >
                  {t("inbox.directiveNote")}
                </Text>
              ) : null}
            </>
          )}
          {canOpen && runId ? (
            <View style={styles.footer}>
              {canOpenRun ? (
                <Pressable
                  testID="inbox-open-run"
                  accessibilityRole="button"
                  accessibilityLabel={t("inbox.open")}
                  onPress={() => openInboxRun(runId)}
                  style={[
                    styles.action,
                    {
                      minHeight: compact ? 44 : 36,
                      justifyContent: "center",
                      borderColor: theme.colors.border,
                      backgroundColor: theme.colors.surface0,
                    },
                  ]}
                >
                  <Text
                    style={{
                      color: accentOnSurface0,
                      fontSize: fontSizeBase,
                    }}
                  >
                    {t("inbox.open")}
                  </Text>
                </Pressable>
              ) : null}
              {canOpenBoard ? (
                <Pressable
                  testID="inbox-open-board"
                  accessibilityRole="button"
                  accessibilityLabel={t("panel.board")}
                  onPress={() => {
                    void openInboxBoard(runId);
                  }}
                  style={[
                    styles.action,
                    {
                      minHeight: compact ? 44 : 36,
                      justifyContent: "center",
                      borderColor: theme.colors.border,
                      backgroundColor: theme.colors.surface0,
                    },
                  ]}
                >
                  <Text
                    style={{
                      color: accentOnSurface0,
                      fontSize: fontSizeBase,
                    }}
                  >
                    {t("panel.board")}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}
          {!hasInboxNavigator() ? (
            <Text
              style={{
                color: mutedOnSurface1,
                fontSize: fontSizeSm,
              }}
            >
              {t("inbox.noNav")}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

export default InboxCard;
