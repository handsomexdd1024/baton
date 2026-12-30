import { useRef, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { useTranslation } from "@getpaseo/plugin/client";
import type {
  ActivitySeverity,
  ActivityTimelineCategory,
  ActivityTimelineItem,
  ActivityViewProps,
} from "../../shared/ui-contracts.js";
import { messages, tKey } from "../i18n.js";
import { resolveReadableTextOnSurface } from "../ui-kit.js";

export const ACTIVITY_PAGE_SIZE = 100;

const FILTERS: ReadonlyArray<"all" | "notes" | "errors"> = [
  "all",
  "notes",
  "errors",
];

/**
 * Filter and stably sort activity items (newest first) by focus task and
 * active segment filter. Matches the semantics of `useOrchestratorState`.
 */
export function filterActivityItems(
  items: ReadonlyArray<ActivityTimelineItem>,
  filter: "all" | "notes" | "errors",
  focusedTaskId: string | null,
): ReadonlyArray<ActivityTimelineItem> {
  return items
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => {
      if (focusedTaskId && item.taskId !== focusedTaskId) return false;
      if (filter === "notes") return item.category === "note";
      if (filter === "errors") {
        return item.severity === "error" || item.severity === "warn";
      }
      return true;
    })
    .sort((a, b) => {
      if (b.item.timestamp !== a.item.timestamp) {
        return b.item.timestamp - a.item.timestamp;
      }
      return a.index - b.index;
    })
    .map(({ item }) => item);
}

function formatTimestamp(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return "--:--:--";
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return "--:--:--";
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function severityColor(
  severity: ActivitySeverity,
  theme: ActivityViewProps["theme"],
): string {
  if (severity === "error") return theme.colors.statusDanger;
  if (severity === "warn") return theme.colors.statusWarning;
  if (severity === "info") return theme.colors.accent;
  return theme.colors.foregroundMuted;
}

function categoryBadgeColor(
  category: ActivityTimelineCategory,
  theme: ActivityViewProps["theme"],
): string {
  if (category === "note") return theme.colors.accent;
  if (category === "comm") return theme.colors.statusSuccess;
  if (category === "log") return theme.colors.foregroundMuted;
  return theme.colors.border;
}

function formatDetails(details: Readonly<Record<string, unknown>>): string {
  try {
    return JSON.stringify(details, null, 2);
  } catch {
    return String(details);
  }
}

/**
 * Unified SharedNotes + structured logs/events timeline view.
 *
 * - Segmented filter pills (`orch-activity-filter-{all|notes|errors}`)
 * - Single-task focus chip with clear action
 * - On-demand `onReadNote` fetch with loading, error/retry, and local cache
 * - Default 100-item page size with "load earlier" pagination
 * - Strict `theme.colors.*` token usage and `compact` narrow-screen ergonomics
 */
export function ActivityView({
  theme,
  compact,
  locale,
  runId,
  focusedTaskId,
  filter,
  items,
  onChangeFilter,
  onClearTaskFocus,
  onReadNote,
}: ActivityViewProps) {
  useTranslation(messages);
  const filterSignature = `${runId ?? ""}|${filter}|${focusedTaskId ?? ""}`;
  // Track pagination in a ref and reset synchronously when filterSignature changes
  // so round-trips (e.g. all 200 -> errors -> all) never resurrect a stale limit.
  const paginationRef = useRef<{ signature: string; limit: number }>({
    signature: filterSignature,
    limit: ACTIVITY_PAGE_SIZE,
  });
  const [, setPaginationVersion] = useState(0);
  if (paginationRef.current.signature !== filterSignature) {
    paginationRef.current = {
      signature: filterSignature,
      limit: ACTIVITY_PAGE_SIZE,
    };
  }
  const [expandedIds, setExpandedIds] = useState<Readonly<Record<string, boolean>>>({});
  const [noteCache, setNoteCache] = useState<Readonly<Record<string, string>>>({});
  const [noteLoading, setNoteLoading] = useState<Readonly<Record<string, boolean>>>({});
  const [noteErrors, setNoteErrors] = useState<Readonly<Record<string, string>>>({});
  const inFlightNotesRef = useRef<Set<string>>(new Set());

  const fontSm = theme.fontSize?.sm ?? 12;
  const fontBase = theme.fontSize?.base ?? 14;
  const minTouchHeight = compact ? 44 : 36;
  const accentOnSurface0 = resolveReadableTextOnSurface(theme.colors.accent, theme.colors.surface0);
  const accentOnSurface1 = resolveReadableTextOnSurface(theme.colors.accent, theme.colors.surface1);
  const accentOnSurface2 = resolveReadableTextOnSurface(theme.colors.accent, theme.colors.surface2);
  const mutedOnSurface2 = resolveReadableTextOnSurface(
    theme.colors.foregroundMuted,
    theme.colors.surface2,
    { fallback: theme.colors.foreground },
  );
  const dangerOnSurface1 = resolveReadableTextOnSurface(theme.colors.statusDanger, theme.colors.surface1);
  const dangerOnSurface2 = resolveReadableTextOnSurface(theme.colors.statusDanger, theme.colors.surface2);

  const effectiveLimit = paginationRef.current.limit;

  // Preserve caller-pre-filtered items that omit `taskId` metadata while
  // strictly filtering whenever any item in the list carries a `taskId`.
  const hasTaskIds =
    focusedTaskId !== null &&
    items.some((item) => typeof item.taskId === "string" && item.taskId.length > 0);
  const effectiveFocusTaskId = hasTaskIds ? focusedTaskId : null;

  const taskScopedItems = effectiveFocusTaskId
    ? items.filter((item) => item.taskId === effectiveFocusTaskId)
    : items;
  let notesCount = 0;
  let errorsCount = 0;
  for (const item of taskScopedItems) {
    if (item.category === "note") notesCount += 1;
    if (item.severity === "error" || item.severity === "warn") errorsCount += 1;
  }
  const allCount = taskScopedItems.length;

  const filteredItems = filterActivityItems(taskScopedItems, filter, null);
  const visibleItems = filteredItems.slice(0, effectiveLimit);
  const remainingCount = Math.max(0, filteredItems.length - visibleItems.length);

  const labelForFilter = (value: "all" | "notes" | "errors"): string => {
    if (value === "notes") return tKey(locale, "activity.filterNotes");
    if (value === "errors") return tKey(locale, "activity.filterErrors");
    return tKey(locale, "activity.filterAll");
  };

  const countForFilter = (value: "all" | "notes" | "errors"): number => {
    if (value === "notes") return notesCount;
    if (value === "errors") return errorsCount;
    return allCount;
  };

  const itemExpandKey = (itemId: string): string => `${runId ?? ""}:${itemId}`;
  const noteCacheKey = (noteKey: string, timestamp: number): string =>
    `${runId ?? ""}:${noteKey}:${timestamp}`;

  const fetchNote = (noteKey: string, timestamp: number): void => {
    if (!onReadNote) return;
    const key = noteCacheKey(noteKey, timestamp);
    if (inFlightNotesRef.current.has(key)) return;
    inFlightNotesRef.current.add(key);
    setNoteLoading((prev) => ({ ...prev, [key]: true }));
    setNoteErrors((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
    void Promise.resolve()
      .then(() => onReadNote(noteKey))
      .then((content) => {
        if (typeof content === "string") {
          setNoteCache((prev) => ({ ...prev, [key]: content }));
        }
      })
      .catch((error: unknown) => {
        const message =
          error instanceof Error && error.message
            ? error.message
            : tKey(locale, "common.error");
        setNoteErrors((prev) => ({ ...prev, [key]: message }));
      })
      .finally(() => {
        inFlightNotesRef.current.delete(key);
        setNoteLoading((prev) => {
          if (!(key in prev)) return prev;
          const next = { ...prev };
          delete next[key];
          return next;
        });
      });
  };

  const handleToggleItem = (item: ActivityTimelineItem): void => {
    const expandKey = itemExpandKey(item.id);
    const nextExpanded = !expandedIds[expandKey];
    setExpandedIds((prev) => ({ ...prev, [expandKey]: nextExpanded }));
    if (nextExpanded && item.category === "note" && item.noteKey && onReadNote) {
      const key = noteCacheKey(item.noteKey, item.timestamp);
      if (!(key in noteCache) && !inFlightNotesRef.current.has(key)) {
        fetchNote(item.noteKey, item.timestamp);
      }
    }
  };

  const handleLoadEarlier = (): void => {
    paginationRef.current = {
      signature: filterSignature,
      limit: paginationRef.current.limit + ACTIVITY_PAGE_SIZE,
    };
    setPaginationVersion((prev) => prev + 1);
  };

  return (
    <View testID="orch-activity-view" style={{ gap: compact ? 8 : 10 }}>
      {/* Segmented filter pills & optional task focus chip */}
      <View
        style={{
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 6,
        }}
      >
        <View
          role="tablist"
          accessibilityRole="tablist"
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            gap: 6,
          }}
        >
        {FILTERS.map((value) => {
          const active = filter === value;
          const label = labelForFilter(value);
          const count = countForFilter(value);
          const pillTone =
            value === "errors" && count > 0
              ? theme.colors.statusDanger
              : active
                ? theme.colors.accent
                : theme.colors.border;
          return (
            <Pressable
              key={value}
              testID={`orch-activity-filter-${value}`}
              accessibilityRole="tab"
              accessibilityLabel={`${label} (${count})`}
              accessibilityState={{ selected: active }}
              aria-selected={active}
              onPress={() => onChangeFilter(value)}
              style={{
                minHeight: minTouchHeight,
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                paddingHorizontal: 12,
                paddingVertical: 6,
                borderWidth: 1,
                borderColor: active ? pillTone : theme.colors.border,
                backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                borderRadius: 999,
                justifyContent: "center",
              }}
            >
              <Text
                style={{
                  color: active
                    ? value === "errors" && count > 0
                      ? dangerOnSurface2
                      : accentOnSurface2
                    : theme.colors.foregroundMuted,
                  fontSize: fontSm,
                  fontWeight: active ? "700" : "500",
                }}
              >
                {label}
              </Text>
              <Text
                style={{
                  color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                  fontSize: fontSm,
                  fontWeight: "600",
                }}
              >
                {String(count)}
              </Text>
            </Pressable>
          );
        })}
        </View>

        {focusedTaskId ? (
          <Pressable
            testID="orch-activity-clear-focus-btn"
            accessibilityRole="button"
            accessibilityLabel={tKey(locale, "activity.clearFocus")}
            onPress={onClearTaskFocus}
            style={{
              minHeight: minTouchHeight,
              paddingHorizontal: 10,
              paddingVertical: 6,
              borderWidth: 1,
              borderColor: theme.colors.accent,
              backgroundColor: theme.colors.surface2,
              borderRadius: 999,
              justifyContent: "center",
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: fontSm, fontWeight: "600" }}>
              {`${tKey(locale, "activity.focusedTask", { taskId: focusedTaskId })} ×`}
            </Text>
          </Pressable>
        ) : null}
      </View>

      {/* Compact record count bar */}
      {filteredItems.length > 0 ? (
        <View
          testID="orch-activity-meta-bar"
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 6,
            paddingHorizontal: 2,
          }}
        >
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
            {tKey(locale, "live.showing", {
              shown:
                remainingCount > 0
                  ? `${visibleItems.length}/${filteredItems.length}`
                  : filteredItems.length,
            })}
          </Text>
          {notesCount > 0 && filter !== "notes" ? (
            <Text style={{ color: accentOnSurface0, fontSize: fontSm }}>
              {tKey(locale, "live.sharedNotes", { count: notesCount })}
            </Text>
          ) : null}
        </View>
      ) : null}

      {/* Timeline list or empty state */}
      {filteredItems.length === 0 ? (
        <View
          testID="orch-activity-empty"
          style={{
            padding: compact ? 14 : 18,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface1,
            borderRadius: 10,
            gap: 4,
          }}
        >
          <Text
            style={{
              color: theme.colors.foreground,
              fontSize: fontBase,
              fontWeight: "700",
            }}
          >
            {tKey(locale, "activity.emptyTitle")}
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
            {tKey(locale, "activity.emptyDesc")}
          </Text>
        </View>
      ) : (
        <View style={{ gap: 6 }}>
          {visibleItems.map((item) => {
            const expanded = Boolean(expandedIds[itemExpandKey(item.id)]);
            const isNote = item.category === "note";
            const cacheKey = item.noteKey
              ? noteCacheKey(item.noteKey, item.timestamp)
              : null;
            const cachedBody = cacheKey && cacheKey in noteCache ? noteCache[cacheKey] : undefined;
            const isLoadingNote = cacheKey ? Boolean(noteLoading[cacheKey]) : false;
            const noteError = cacheKey ? noteErrors[cacheKey] : undefined;
            const hasDetails =
              item.details !== undefined && Object.keys(item.details).length > 0;
            const borderColor =
              item.severity === "error"
                ? theme.colors.statusDanger
                : item.severity === "warn"
                  ? theme.colors.statusWarning
                  : expanded
                    ? theme.colors.accent
                    : theme.colors.border;
            const catColor = categoryBadgeColor(item.category, theme);
            const sevColor = severityColor(item.severity, theme);
            const sevTextColor = resolveReadableTextOnSurface(sevColor, theme.colors.surface2);
            const showSeverityBadge =
              item.severity === "error" || item.severity === "warn";

            return (
              <View
                key={item.id}
                testID={`orch-activity-card-${item.id}`}
                style={{
                  borderWidth: 1,
                  borderColor,
                  backgroundColor: theme.colors.surface1,
                  borderRadius: 8,
                  overflow: "hidden",
                }}
              >
                <Pressable
                  testID={`orch-activity-item-${item.id}`}
                  accessibilityRole="button"
                  accessibilityLabel={item.title}
                  accessibilityState={{ expanded }}
                  onPress={() => handleToggleItem(item)}
                  style={{
                    minHeight: minTouchHeight,
                    padding: compact ? 10 : 12,
                    gap: 4,
                  }}
                >
                  {/* Header meta row */}
                  <View
                    style={{
                      flexDirection: "row",
                      flexWrap: "wrap",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 6,
                    }}
                  >
                    <View
                      style={{
                        flexDirection: "row",
                        flexWrap: "wrap",
                        alignItems: "center",
                        gap: 4,
                        flexShrink: 1,
                      }}
                    >
                      <View
                        style={{
                          borderRadius: 6,
                          borderWidth: 1,
                          borderColor: catColor,
                          backgroundColor: theme.colors.surface2,
                          paddingHorizontal: 6,
                          paddingVertical: 1,
                        }}
                      >
                        <Text
                          style={{
                            color: isNote ? accentOnSurface2 : mutedOnSurface2,
                            fontSize: fontSm,
                            fontWeight: "600",
                          }}
                        >
                          {tKey(locale, `activityCategory.${item.category}`)}
                        </Text>
                      </View>
                      {showSeverityBadge ? (
                        <View
                          style={{
                            borderRadius: 6,
                            borderWidth: 1,
                            borderColor: sevTextColor,
                            backgroundColor: theme.colors.surface2,
                            paddingHorizontal: 6,
                            paddingVertical: 1,
                          }}
                        >
                          <Text
                            style={{
                              color: sevTextColor,
                              fontSize: fontSm,
                              fontWeight: "600",
                            }}
                          >
                            {tKey(locale, `activitySeverity.${item.severity}`)}
                          </Text>
                        </View>
                      ) : null}
                      {item.role ? (
                        <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
                          {item.role}
                        </Text>
                      ) : null}
                      {item.taskId ? (
                        <Text style={{ color: accentOnSurface1, fontSize: fontSm }}>
                          {item.taskId}
                        </Text>
                      ) : null}
                      {item.noteKey ? (
                        <Text style={{ color: accentOnSurface1, fontSize: fontSm }}>
                          {`note:${item.noteKey}`}
                        </Text>
                      ) : null}
                    </View>
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
                      {formatTimestamp(item.timestamp)}
                    </Text>
                  </View>

                  {/* Title */}
                  <Text
                    style={{
                      color: theme.colors.foreground,
                      fontSize: fontBase,
                      fontWeight: "600",
                    }}
                  >
                    {item.title}
                  </Text>

                  {/* Body preview when collapsed */}
                  {!expanded ? (
                    <Text
                      numberOfLines={3}
                      style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}
                    >
                      {cachedBody !== undefined
                        ? cachedBody || tKey(locale, "common.empty")
                        : item.body}
                    </Text>
                  ) : null}

                  {/* Subtle expand hint for notes & items with details */}
                  {isNote || hasDetails ? (
                    <Text style={{ color: accentOnSurface1, fontSize: fontSm }}>
                      {expanded
                        ? tKey(locale, isNote ? "common.collapse" : "logs.hideDetails")
                        : tKey(locale, isNote ? "common.expand" : "logs.showDetails")}
                    </Text>
                  ) : null}
                </Pressable>

                {/* Expanded body & interactive retry live outside the header toggle Pressable */}
                {expanded ? (
                  isNote ? (
                    <View
                      style={{
                        marginHorizontal: compact ? 10 : 12,
                        marginBottom: compact ? 10 : 12,
                        padding: compact ? 8 : 10,
                        borderRadius: 6,
                        borderWidth: 1,
                        borderColor: noteError ? theme.colors.statusDanger : theme.colors.border,
                        backgroundColor: theme.colors.surface2,
                        gap: 6,
                      }}
                    >
                      {isLoadingNote ? (
                        <View
                          testID={`orch-activity-note-loading-${item.id}`}
                          style={{ flexDirection: "row", alignItems: "center", gap: 8 }}
                        >
                          <ActivityIndicator size="small" color={theme.colors.accent} />
                          <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
                            {tKey(locale, "common.loading")}
                          </Text>
                        </View>
                      ) : noteError ? (
                        <View
                          testID={`orch-activity-note-error-${item.id}`}
                          accessibilityRole="alert"
                          style={{ gap: 6 }}
                        >
                          <Text
                            style={{
                              color: dangerOnSurface2,
                              fontSize: fontSm,
                              fontWeight: "600",
                            }}
                          >
                            {`${tKey(locale, "common.error")}: ${noteError}`}
                          </Text>
                          {item.noteKey && onReadNote ? (
                            <Pressable
                              testID={`orch-activity-note-retry-${item.id}`}
                              accessibilityRole="button"
                              accessibilityLabel={tKey(locale, "common.retry")}
                              onPress={() => fetchNote(item.noteKey!, item.timestamp)}
                              style={{
                                minHeight: minTouchHeight,
                                alignSelf: compact ? "stretch" : "flex-start",
                                justifyContent: "center",
                                alignItems: "center",
                                paddingHorizontal: 12,
                                borderRadius: 6,
                                borderWidth: 1,
                                borderColor: theme.colors.statusDanger,
                                backgroundColor: theme.colors.surface1,
                              }}
                            >
                              <Text
                                style={{
                                  color: dangerOnSurface1,
                                  fontSize: fontSm,
                                  fontWeight: "600",
                                }}
                              >
                                {tKey(locale, "common.retry")}
                              </Text>
                            </Pressable>
                          ) : null}
                        </View>
                      ) : (
                        <Text
                          testID={`orch-activity-note-body-${item.id}`}
                          selectable
                          style={{ color: theme.colors.foreground, fontSize: fontSm }}
                        >
                          {cachedBody !== undefined
                            ? cachedBody || tKey(locale, "common.empty")
                            : item.body}
                        </Text>
                      )}
                    </View>
                  ) : (
                    <View
                      style={{
                        paddingHorizontal: compact ? 10 : 12,
                        paddingBottom: compact ? 10 : 12,
                        gap: 6,
                      }}
                    >
                      <Text selectable style={{ color: theme.colors.foreground, fontSize: fontSm }}>
                        {item.body}
                      </Text>
                      {hasDetails ? (
                        <View
                          testID={`orch-activity-item-details-${item.id}`}
                          style={{
                            padding: compact ? 8 : 10,
                            borderRadius: 6,
                            borderWidth: 1,
                            borderColor: theme.colors.border,
                            backgroundColor: theme.colors.surface2,
                          }}
                        >
                          <Text
                            selectable
                            style={{
                              color: theme.colors.foregroundMuted,
                              fontSize: fontSm,
                            }}
                          >
                            {formatDetails(item.details!)}
                          </Text>
                        </View>
                      ) : null}
                    </View>
                  )
                ) : null}
              </View>
            );
          })}

          {remainingCount > 0 ? (
            <Pressable
              testID="orch-activity-load-earlier-btn"
              accessibilityRole="button"
              accessibilityLabel={`${tKey(locale, "common.expand")} +${Math.min(ACTIVITY_PAGE_SIZE, remainingCount)}`}
              onPress={handleLoadEarlier}
              style={{
                minHeight: minTouchHeight,
                alignSelf: compact ? "stretch" : "center",
                paddingHorizontal: 16,
                paddingVertical: 8,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Text
                style={{
                  color: accentOnSurface1,
                  fontSize: fontSm,
                  fontWeight: "600",
                }}
              >
                {`${tKey(locale, "common.expand")} +${Math.min(ACTIVITY_PAGE_SIZE, remainingCount)}`}
              </Text>
            </Pressable>
          ) : null}
        </View>
      )}
    </View>
  );
}

export default ActivityView;
