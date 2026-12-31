import { useRef, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { useTranslation } from "@getpaseo/plugin/client";
import type {
  DeliverViewProps,
  MergeQueueCardItem,
} from "../../shared/ui-contracts.js";
import { messages, tKey } from "../i18n.js";
import {
  resolveReadableTextOnSurface,
  resolveSolidButtonForeground,
} from "../ui-kit.js";

type DeliverTheme = DeliverViewProps["theme"];
type MergeStatus = MergeQueueCardItem["status"];

function isMergeFailureStatus(status: MergeStatus): boolean {
  return (
    status === "conflict" || status === "failed" || status === "smoke_failed"
  );
}

function statusColor(theme: DeliverTheme, status: MergeStatus): string {
  if (isMergeFailureStatus(status)) return theme.colors.statusDanger;
  if (status === "merged") return theme.colors.statusSuccess;
  if (status === "merging") return theme.colors.statusWarning;
  if (status === "queued") return theme.colors.accent;
  return theme.colors.foregroundMuted;
}

function statusBorderColor(theme: DeliverTheme, status: MergeStatus): string {
  if (status === "aborted") return theme.colors.border;
  return statusColor(theme, status);
}

function isUnresolvedQueueStatus(status: MergeStatus): boolean {
  return (
    status === "queued" ||
    status === "merging" ||
    status === "conflict" ||
    status === "smoke_failed" ||
    status === "failed"
  );
}

function localizedRunStatus(
  status: NonNullable<DeliverViewProps["runStatus"]>,
  locale: DeliverViewProps["locale"],
): string {
  if (status === "active") return tKey(locale, "runs.statusActive");
  if (status === "paused") return tKey(locale, "runs.statusPaused");
  if (status === "awaiting_brief") return tKey(locale, "runs.statusAwaitingBrief");
  if (status === "closed") return tKey(locale, "runs.statusClosed");
  if (status === "aborted") return tKey(locale, "runs.statusAborted");
  return tKey(locale, "runs.statusDraft");
}

function localizedMergeStatus(
  status: MergeStatus,
  locale: DeliverViewProps["locale"],
): string {
  return tKey(locale, `mergeStatus.${status}`);
}

/**
 * M2-Slice-B: DeliverView — merge queue inspection, conflict/failure recovery,
 * dirty workspace risk notice, pre-flight blockers, and target branch delivery action.
 */
export function DeliverView({
  theme,
  compact,
  locale,
  runStatus,
  workspaceDirty,
  state,
  pendingItemId = null,
  delivering = false,
  onRetryMergeItem,
  onResolveConflictWithIntegrator,
  onDeliverToTargetBranch,
}: DeliverViewProps) {
  useTranslation(messages);

  const [localPendingItemIds, setLocalPendingItemIds] = useState<
    ReadonlyArray<string>
  >([]);
  const [localDelivering, setLocalDelivering] = useState(false);
  const inFlightItemsRef = useRef<Set<string>>(new Set());
  const deliveringRef = useRef(false);

  const fontSm = theme.fontSize?.sm ?? 12;
  const fontBase = theme.fontSize?.base ?? 14;
  const fontLg = theme.fontSize?.lg ?? 16;

  if (state.hiddenInL1) {
    const hiddenTitle = tKey(locale, "deliver.l1HiddenTitle");
    return (
      <View
        testID="orch-deliver-view"
        accessibilityRole="summary"
        accessibilityLabel={hiddenTitle}
        style={{
          padding: compact ? 12 : 16,
          gap: 6,
          borderRadius: compact ? 10 : 12,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        }}
      >
        <Text
          style={{
            color: theme.colors.foreground,
            fontSize: fontBase,
            fontWeight: "700",
          }}
        >
          {hiddenTitle}
        </Text>
        <Text
          style={{
            color: theme.colors.foregroundMuted,
            fontSize: fontSm,
            lineHeight: fontSm * 1.4,
          }}
        >
          {tKey(locale, "deliver.l1HiddenDesc")}
        </Text>
      </View>
    );
  }

  const runItemAction = async (
    itemId: string,
    handler: (id: string) => Promise<void>,
  ): Promise<void> => {
    if (
      pendingItemId === itemId ||
      localPendingItemIds.includes(itemId) ||
      inFlightItemsRef.current.has(itemId)
    ) {
      return;
    }
    inFlightItemsRef.current.add(itemId);
    setLocalPendingItemIds((prev) =>
      prev.includes(itemId) ? prev : [...prev, itemId],
    );
    try {
      await handler(itemId);
    } finally {
      inFlightItemsRef.current.delete(itemId);
      setLocalPendingItemIds((prev) => prev.filter((id) => id !== itemId));
    }
  };

  const handleDeliver = async (): Promise<void> => {
    if (delivering || localDelivering || deliveringRef.current) {
      return;
    }
    deliveringRef.current = true;
    setLocalDelivering(true);
    try {
      await onDeliverToTargetBranch(state.targetBranch);
    } finally {
      deliveringRef.current = false;
      setLocalDelivering(false);
    }
  };

  const isDelivering = delivering || localDelivering;
  const unresolvedQueueCount = state.queueItems.filter((item) =>
    isUnresolvedQueueStatus(item.status),
  ).length;
  const deliverBlockers: string[] = [];
  if (runStatus !== undefined && runStatus !== "active") {
    deliverBlockers.push(
      tKey(locale, "deliver.blockerNotActive", {
        status: localizedRunStatus(runStatus, locale),
      }),
    );
  }
  if (unresolvedQueueCount > 0) {
    deliverBlockers.push(
      tKey(locale, "deliver.blockerUnresolvedQueue", {
        count: unresolvedQueueCount,
      }),
    );
  }
  if (workspaceDirty) {
    deliverBlockers.push(tKey(locale, "deliver.blockerDirtyWorkspace"));
  }
  if (state.aheadCommits === 0) {
    deliverBlockers.push(
      tKey(locale, "deliver.blockerNoAheadCommits", {
        branch: state.targetBranch,
      }),
    );
  }
  const deliverDisabled = isDelivering || deliverBlockers.length > 0;
  const integrationBranch = state.integrationBranch ?? state.targetBranch;
  const branchSummaryText = tKey(locale, "deliver.branchSummary", {
    integration: integrationBranch,
    target: state.targetBranch,
    commits: state.aheadCommits,
  });
  const hasFailures = state.queueItems.some((item) =>
    isMergeFailureStatus(item.status),
  );
  const aheadTone = hasFailures
    ? theme.colors.statusDanger
    : state.aheadCommits > 0
      ? theme.colors.statusSuccess
      : theme.colors.foregroundMuted;
  const aheadTextColor = resolveReadableTextOnSurface(aheadTone, theme.colors.surface2);
  const dangerOnSurface2 = resolveReadableTextOnSurface(theme.colors.statusDanger, theme.colors.surface2);
  const dangerOnSurface1 = resolveReadableTextOnSurface(theme.colors.statusDanger, theme.colors.surface1);
  const warningOnSurface2 = resolveReadableTextOnSurface(theme.colors.statusWarning, theme.colors.surface2);
  const resolveBtnFg = resolveSolidButtonForeground(theme.colors.statusDanger, theme.colors.accentForeground);
  const deliverBtnFg = resolveSolidButtonForeground(theme.colors.accent, theme.colors.accentForeground);
  const deliverLabel = isDelivering
    ? tKey(locale, "deliver.submitting")
    : tKey(locale, "deliver.submitBtn", { branch: state.targetBranch });
  const deliverA11yLabel = tKey(locale, "deliver.submitBtn", {
    branch: state.targetBranch,
  });
  const queueTitle = tKey(locale, "deliver.queueTitle", {
    count: state.queueItems.length,
  });

  return (
    <View
      testID="orch-deliver-view"
      accessibilityLabel={tKey(locale, "deliver.title")}
      style={{ gap: compact ? 10 : 12 }}
    >
      {/* Integration branch & ahead commits summary */}
      <View
        testID="orch-deliver-branch-summary"
        accessibilityRole="summary"
        accessibilityLabel={branchSummaryText}
        style={{
          padding: compact ? 10 : 14,
          borderRadius: compact ? 10 : 12,
          borderWidth: 1,
          borderColor: hasFailures
            ? theme.colors.statusDanger
            : theme.colors.border,
          backgroundColor: theme.colors.surface1,
          gap: 6,
        }}
      >
        <View
          style={{
            flexDirection: compact ? "column" : "row",
            alignItems: compact ? "flex-start" : "center",
            justifyContent: "space-between",
            gap: 6,
          }}
        >
          <Text
            style={{
              color: theme.colors.foreground,
              fontSize: fontLg,
              fontWeight: "700",
            }}
          >
            {tKey(locale, "deliver.title")}
          </Text>
          <View
            testID="orch-deliver-ahead-badge"
            style={{
              alignSelf: "flex-start",
              paddingHorizontal: 8,
              paddingVertical: 3,
              borderRadius: 999,
              borderWidth: 1,
              borderColor: aheadTone,
              backgroundColor: theme.colors.surface2,
            }}
          >
            <Text
              style={{
                color: aheadTextColor,
                fontSize: fontSm,
                fontWeight: "700",
              }}
            >
              {`+${state.aheadCommits}`}
            </Text>
          </View>
        </View>
        <Text
          selectable
          style={{
            color: theme.colors.foregroundMuted,
            fontSize: fontSm,
            lineHeight: fontSm * 1.4,
          }}
        >
          {branchSummaryText}
        </Text>

        {/* Delivery failure danger banner (above the fold) */}
        {state.lastDeliverError ? (
          <View
            testID="orch-deliver-error-banner"
            accessibilityRole="alert"
            accessibilityLabel={tKey(locale, "deliver.errorTitle", {
              code: state.lastDeliverError.code,
            })}
            style={{
              padding: compact ? 10 : 12,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: theme.colors.statusDanger,
              backgroundColor: theme.colors.surface2,
              gap: 4,
            }}
          >
            <Text
              style={{
                color: dangerOnSurface2,
                fontSize: fontBase,
                fontWeight: "700",
              }}
            >
              {tKey(locale, "deliver.errorTitle", {
                code: state.lastDeliverError.code,
              })}
            </Text>
            <Text
              selectable
              style={{
                color: theme.colors.foreground,
                fontSize: fontSm,
                lineHeight: fontSm * 1.4,
              }}
            >
              {state.lastDeliverError.message}
            </Text>
            {state.lastDeliverError.hint ? (
              <Text
                selectable
                style={{
                  color: resolveReadableTextOnSurface(
                    theme.colors.foregroundMuted,
                    theme.colors.surface2,
                    { fallback: theme.colors.foreground },
                  ),
                  fontSize: fontSm,
                  lineHeight: fontSm * 1.4,
                }}
              >
                {state.lastDeliverError.hint}
              </Text>
            ) : null}
          </View>
        ) : null}

        {/* Deliver primary CTA + dirty workspace risk warning (above the fold) */}
        <View style={{ gap: 8, paddingTop: 2 }}>
          <Pressable
            testID="orch-deliver-submit-btn"
            accessibilityRole="button"
            accessibilityLabel={deliverA11yLabel}
            accessibilityState={{
              disabled: deliverDisabled,
              busy: isDelivering,
            }}
            disabled={deliverDisabled}
            onPress={() => {
              if (deliverDisabled) return;
              void handleDeliver().catch(() => undefined);
            }}
            style={({ pressed }) => ({
              minHeight: 44,
              alignSelf: "stretch",
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              gap: 8,
              paddingHorizontal: 14,
              paddingVertical: 10,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: theme.colors.accent,
              backgroundColor: theme.colors.accent,
              opacity: deliverDisabled ? 0.5 : pressed ? 0.85 : 1,
            })}
          >
            {isDelivering ? (
              <ActivityIndicator
                size="small"
                color={deliverBtnFg}
              />
            ) : null}
            <Text
              style={{
                color: deliverBtnFg,
                fontSize: fontBase,
                fontWeight: "700",
              }}
            >
              {deliverLabel}
            </Text>
          </Pressable>

          {workspaceDirty ? (
            <View
              testID="orch-deliver-dirty-warning"
              accessibilityRole="alert"
              accessibilityLabel={tKey(locale, "deliver.dirtyWarning")}
              style={{
                padding: compact ? 8 : 10,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: theme.colors.statusWarning,
                backgroundColor: theme.colors.surface2,
              }}
            >
              <Text
                style={{
                  color: warningOnSurface2,
                  fontSize: fontSm,
                  lineHeight: fontSm * 1.4,
                }}
              >
                {tKey(locale, "deliver.dirtyWarning")}
              </Text>
            </View>
          ) : null}

          {deliverBlockers.length > 0 ? (
            <View
              testID="orch-deliver-blockers"
              accessibilityRole="summary"
              accessibilityLabel={tKey(locale, "deliver.blockersTitle")}
              style={{
                padding: compact ? 8 : 10,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface2,
                gap: 4,
              }}
            >
              <Text
                style={{
                  color: dangerOnSurface2,
                  fontSize: fontSm,
                  fontWeight: "700",
                }}
              >
                {tKey(locale, "deliver.blockersTitle")}
              </Text>
              {deliverBlockers.map((reason, idx) => (
                <Text
                  key={`blocker-${idx}`}
                  selectable
                  style={{
                    color: theme.colors.foreground,
                    fontSize: fontSm,
                    lineHeight: fontSm * 1.35,
                  }}
                >
                  {`• ${reason}`}
                </Text>
              ))}
            </View>
          ) : null}
        </View>
      </View>

      {/* Merge queue cards */}
      <View testID="orch-deliver-queue" style={{ gap: compact ? 8 : 10 }}>
        <Text
          style={{
            color: theme.colors.foreground,
            fontSize: fontBase,
            fontWeight: "700",
          }}
        >
          {queueTitle}
        </Text>

        {state.queueItems.length === 0 ? (
          <View
            testID="orch-deliver-empty-queue"
            style={{
              padding: compact ? 12 : 16,
              borderRadius: compact ? 10 : 12,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Text
              style={{
                color: theme.colors.foregroundMuted,
                fontSize: fontSm,
                textAlign: "center",
              }}
            >
              {tKey(locale, "deliver.emptyQueue")}
            </Text>
          </View>
        ) : (
          state.queueItems.map((item) => {
            const isDanger = isMergeFailureStatus(item.status);
            const tone = statusColor(theme, item.status);
            const toneText = resolveReadableTextOnSurface(tone, theme.colors.surface2);
            const border = statusBorderColor(theme, item.status);
            const itemBusy =
              pendingItemId === item.id ||
              localPendingItemIds.includes(item.id);
            const retryLabel = tKey(locale, "deliver.retryMerge");
            const resolveLabel = tKey(locale, "deliver.resolveConflict");

            const statusLabel = localizedMergeStatus(item.status, locale);
            return (
              <View
                key={item.id}
                testID={`orch-merge-item-${item.id}`}
                accessibilityRole="summary"
                accessibilityLabel={`${item.taskTitle} (${statusLabel})`}
                accessibilityState={{ disabled: itemBusy, busy: itemBusy }}
                style={{
                  padding: compact ? 10 : 12,
                  borderRadius: compact ? 10 : 12,
                  borderWidth: 1,
                  borderColor: border,
                  backgroundColor: theme.colors.surface1,
                  gap: 8,
                  opacity: itemBusy ? 0.72 : 1,
                }}
              >
                {/* Header: title + status badge */}
                <View
                  style={{
                    flexDirection: compact ? "column" : "row",
                    alignItems: compact ? "flex-start" : "center",
                    justifyContent: "space-between",
                    gap: 6,
                  }}
                >
                  <Text
                    style={{
                      flex: compact ? undefined : 1,
                      minWidth: 0,
                      color: theme.colors.foreground,
                      fontSize: fontBase,
                      fontWeight: "600",
                    }}
                  >
                    {item.taskTitle}
                  </Text>
                  <View
                    testID={`orch-merge-status-${item.id}`}
                    style={{
                      alignSelf: "flex-start",
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 5,
                      paddingHorizontal: 8,
                      paddingVertical: 2,
                      borderRadius: 999,
                      borderWidth: 1,
                      borderColor: tone,
                      backgroundColor: theme.colors.surface2,
                    }}
                  >
                    {item.status === "merging" ? (
                      <ActivityIndicator size="small" color={tone} />
                    ) : (
                      <View
                        style={{
                          width: 6,
                          height: 6,
                          borderRadius: 3,
                          backgroundColor: tone,
                        }}
                      />
                    )}
                    <Text
                      style={{
                        color: toneText,
                        fontSize: fontSm,
                        fontWeight: "700",
                      }}
                    >
                      {statusLabel}
                    </Text>
                  </View>
                </View>

                {/* Branch / task metadata */}
                <Text
                  selectable
                  numberOfLines={compact ? 2 : 1}
                  style={{
                    color: theme.colors.foregroundMuted,
                    fontSize: fontSm,
                  }}
                >
                  {item.taskTitle === item.taskId
                    ? item.branchName
                    : `${item.taskId} · ${item.branchName}`}
                </Text>

                {/* Conflict files list */}
                {item.conflictFiles.length > 0 ? (
                  <View
                    testID={`orch-merge-conflicts-${item.id}`}
                    style={{
                      padding: 8,
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor: theme.colors.statusDanger,
                      backgroundColor: theme.colors.surface2,
                      gap: 3,
                    }}
                  >
                    {item.conflictFiles.map((filePath) => (
                      <Text
                        key={filePath}
                        selectable
                        style={{
                          color: dangerOnSurface2,
                          fontSize: fontSm,
                          lineHeight: fontSm * 1.35,
                        }}
                      >
                        {filePath}
                      </Text>
                    ))}
                  </View>
                ) : null}

                {/* Item error message */}
                {item.error ? (
                  <Text
                    testID={`orch-merge-error-${item.id}`}
                    accessibilityRole="alert"
                    selectable
                    style={{
                      color: isDanger
                        ? dangerOnSurface1
                        : theme.colors.foregroundMuted,
                      fontSize: fontSm,
                      lineHeight: fontSm * 1.35,
                    }}
                  >
                    {item.error}
                  </Text>
                ) : null}

                {/* Failure recovery actions: Retry + Wake Integrator */}
                {isDanger ? (
                  <View
                    style={{
                      flexDirection: compact ? "column" : "row",
                      alignItems: "stretch",
                      gap: 8,
                      paddingTop: 2,
                    }}
                  >
                    <Pressable
                      testID={`orch-merge-retry-${item.id}`}
                      accessibilityRole="button"
                      accessibilityLabel={retryLabel}
                      accessibilityState={{
                        disabled: itemBusy,
                        busy: itemBusy,
                      }}
                      disabled={itemBusy}
                      onPress={() => {
                        void runItemAction(item.id, onRetryMergeItem).catch(
                          () => undefined,
                        );
                      }}
                      style={({ pressed }) => ({
                        flex: compact ? undefined : 1,
                        minHeight: 44,
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "center",
                        gap: 6,
                        paddingHorizontal: 12,
                        paddingVertical: 10,
                        borderRadius: 8,
                        borderWidth: 1,
                        borderColor: theme.colors.statusDanger,
                        backgroundColor: theme.colors.surface2,
                        opacity: itemBusy ? 0.5 : pressed ? 0.8 : 1,
                      })}
                    >
                      {itemBusy ? (
                        <ActivityIndicator
                          size="small"
                          color={dangerOnSurface2}
                        />
                      ) : null}
                      <Text
                        style={{
                          color: dangerOnSurface2,
                          fontSize: fontSm,
                          fontWeight: "600",
                        }}
                      >
                        {retryLabel}
                      </Text>
                    </Pressable>

                    <Pressable
                      testID={`orch-merge-resolve-${item.id}`}
                      accessibilityRole="button"
                      accessibilityLabel={resolveLabel}
                      accessibilityState={{
                        disabled: itemBusy,
                        busy: itemBusy,
                      }}
                      disabled={itemBusy}
                      onPress={() => {
                        void runItemAction(
                          item.id,
                          onResolveConflictWithIntegrator,
                        ).catch(() => undefined);
                      }}
                      style={({ pressed }) => ({
                        flex: compact ? undefined : 1,
                        minHeight: 44,
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "center",
                        gap: 6,
                        paddingHorizontal: 12,
                        paddingVertical: 10,
                        borderRadius: 8,
                        borderWidth: 1,
                        borderColor: theme.colors.statusDanger,
                        backgroundColor: theme.colors.statusDanger,
                        opacity: itemBusy ? 0.5 : pressed ? 0.8 : 1,
                      })}
                    >
                      {itemBusy ? (
                        <ActivityIndicator
                          size="small"
                          color={resolveBtnFg}
                        />
                      ) : null}
                      <Text
                        style={{
                          color: resolveBtnFg,
                          fontSize: fontSm,
                          fontWeight: "600",
                        }}
                      >
                        {resolveLabel}
                      </Text>
                    </Pressable>
                  </View>
                ) : null}
              </View>
            );
          })
        )}
      </View>
    </View>
  );
}

export default DeliverView;
