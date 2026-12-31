import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useTranslation } from "@getpaseo/plugin/client";
import type {
  NextActionDescriptor,
  RunBriefPreview,
} from "../../shared/ui-contracts.js";
import { messages, tKey } from "../i18n.js";
import {
  resolveReadableTextOnSurface,
  resolveSolidButtonForeground,
  type UiLayout,
  type UiTheme,
} from "../ui-kit.js";

export interface NextActionBannerProps {
  readonly theme: UiTheme;
  readonly layout: UiLayout;
  readonly descriptor: NextActionDescriptor;
  readonly locale: "en" | "zh";
  readonly busy?: boolean;
  readonly brief?: RunBriefPreview | null;
  readonly onOpenCaptain?: () => void;
  readonly onPrimaryAction?: () => void | Promise<void>;
  readonly onSwitchToAutoGate?: () => void | Promise<void>;
}

function toneBorder(theme: UiTheme, tone: NextActionDescriptor["tone"]): string {
  if (tone === "danger") return theme.colors.statusDanger;
  if (tone === "warning") return theme.colors.statusWarning;
  if (tone === "success") return theme.colors.statusSuccess;
  if (tone === "accent") return theme.colors.accent;
  return theme.colors.border;
}

export function NextActionBanner({
  theme,
  layout,
  descriptor,
  locale,
  busy = false,
  brief = null,
  onOpenCaptain,
  onPrimaryAction,
  onSwitchToAutoGate,
}: NextActionBannerProps) {
  useTranslation(messages);
  const [briefOpen, setBriefOpen] = useState(true);
  const compact = layout.compact;
  const title = tKey(locale, descriptor.titleKey, descriptor.messageVars);
  const subtitle = descriptor.subtitleKey
    ? tKey(locale, descriptor.subtitleKey, descriptor.messageVars)
    : null;
  const accent = toneBorder(theme, descriptor.tone);

  // Hide the redundant smooth-progress strip (progress is already shown in CompactTeamHeader).
  if (descriptor.kind === "none" && descriptor.titleKey === "banner.runningTitle") {
    return null;
  }

  // Calm completion/closed summary strip.
  if (descriptor.kind === "none" || descriptor.kind === "local_done") {
    const isLocalDone = descriptor.kind === "local_done";
    const statusTextColor = isLocalDone
      ? resolveReadableTextOnSurface(theme.colors.statusSuccess, theme.colors.surface1)
      : resolveReadableTextOnSurface(theme.colors.foregroundMuted, theme.colors.surface1);
    return (
      <View
        testID="orch-next-action-banner"
        accessibilityRole="summary"
        accessibilityLabel={title}
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: compact ? 10 : 12,
          paddingVertical: isLocalDone ? 8 : 6,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: isLocalDone ? theme.colors.statusSuccess : theme.colors.border,
          backgroundColor: theme.colors.surface1,
          gap: 8,
        }}
      >
        <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: theme.colors.statusSuccess }} />
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text
            numberOfLines={isLocalDone ? 2 : 1}
            style={{
              color: statusTextColor,
              fontSize: theme.fontSize?.sm ?? 12,
              fontWeight: isLocalDone ? "600" : "500",
            }}
          >
            {title}
          </Text>
          {isLocalDone && subtitle ? (
            <Text
              numberOfLines={2}
              style={{
                color: resolveReadableTextOnSurface(theme.colors.foregroundMuted, theme.colors.surface1),
                fontSize: theme.fontSize?.sm ?? 12,
              }}
            >
              {subtitle}
            </Text>
          ) : null}
        </View>
      </View>
    );
  }

  const cta = descriptor.primaryCta;
  const ctaLabel = cta ? tKey(locale, cta.labelKey, descriptor.messageVars) : null;
  const titleColor =
    descriptor.tone === "neutral"
      ? theme.colors.foreground
      : resolveReadableTextOnSurface(accent, theme.colors.surface2);
  const ctaForeground = resolveSolidButtonForeground(accent, theme.colors.accentForeground);
  const fontSm = theme.fontSize?.sm ?? 12;
  const fontBase = theme.fontSize?.base ?? 14;
  const showBriefPreview = descriptor.kind === "confirm_brief" && brief !== null;
  const briefWarningColor = resolveReadableTextOnSurface(
    theme.colors.statusWarning,
    theme.colors.surface1,
  );
  const briefAccentColor = resolveReadableTextOnSurface(
    theme.colors.accent,
    theme.colors.surface1,
  );

  return (
    <View
      testID="orch-next-action-banner"
      accessibilityRole="alert"
      accessibilityLabel={title}
      style={{
        padding: compact ? 10 : 12,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: accent,
        backgroundColor: theme.colors.surface2,
        gap: compact ? 8 : 10,
      }}
    >
      <View
        style={{
          flexDirection: compact ? "column" : "row",
          alignItems: compact ? "stretch" : "center",
          justifyContent: "space-between",
          gap: compact ? 8 : 12,
        }}
      >
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text
            style={{
              color: titleColor,
              fontSize: fontBase,
              fontWeight: "700",
            }}
          >
            {title}
          </Text>
          {subtitle ? (
            <Text
              style={{
                color: resolveReadableTextOnSurface(
                  theme.colors.foregroundMuted,
                  theme.colors.surface2,
                  { fallback: theme.colors.foreground },
                ),
                fontSize: fontSm,
                lineHeight: fontSm * 1.35,
              }}
            >
              {subtitle}
            </Text>
          ) : null}
        </View>
        {(cta && ctaLabel && onPrimaryAction) || onSwitchToAutoGate ? (
          <View
            style={{
              flexDirection: compact ? "column" : "row",
              alignItems: compact ? "stretch" : "center",
              gap: 8,
              flexShrink: 0,
            }}
          >
            {onSwitchToAutoGate ? (
              <Pressable
                testID="orch-next-action-auto-gate-btn"
                accessibilityRole="button"
                accessibilityLabel={tKey(locale, "banner.switchToAutoGateCta")}
                accessibilityState={{ disabled: busy, busy }}
                disabled={busy}
                onPress={() => {
                  void onSwitchToAutoGate();
                }}
                style={({ pressed }) => ({
                  minHeight: 44,
                  paddingHorizontal: 12,
                  paddingVertical: 10,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                  alignItems: "center",
                  justifyContent: "center",
                  alignSelf: compact ? "stretch" : "center",
                  opacity: busy ? 0.5 : pressed ? 0.8 : 1,
                })}
              >
                <Text
                  style={{
                    color: resolveReadableTextOnSurface(
                      theme.colors.foreground,
                      theme.colors.surface1,
                    ),
                    fontSize: fontSm,
                    fontWeight: "600",
                  }}
                >
                  {tKey(locale, "banner.switchToAutoGateCta")}
                </Text>
              </Pressable>
            ) : null}
            {cta && ctaLabel && onPrimaryAction ? (
              <Pressable
                testID={cta.testID}
                accessibilityRole="button"
                accessibilityLabel={ctaLabel}
                accessibilityState={{ disabled: busy, busy }}
                disabled={busy}
                onPress={() => {
                  void onPrimaryAction();
                }}
                style={({ pressed }) => ({
                  minHeight: 44,
                  paddingHorizontal: 14,
                  paddingVertical: 10,
                  borderRadius: 8,
                  backgroundColor: accent,
                  alignItems: "center",
                  justifyContent: "center",
                  alignSelf: compact ? "stretch" : "center",
                  opacity: busy ? 0.5 : pressed ? 0.8 : 1,
                })}
              >
                <Text
                  style={{
                    color: ctaForeground,
                    fontSize: fontBase,
                    fontWeight: "600",
                  }}
                >
                  {ctaLabel}
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}
      </View>

      {showBriefPreview ? (
        <View
          testID="orch-brief-preview"
          style={{
            borderRadius: 8,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface1,
            padding: compact ? 10 : 12,
            gap: 8,
          }}
        >
          <Pressable
            testID="orch-brief-preview-toggle"
            accessibilityRole="button"
            accessibilityLabel={
              briefOpen
                ? tKey(locale, "banner.briefToggleCollapse")
                : tKey(locale, "banner.briefToggleExpand")
            }
            accessibilityState={{ expanded: briefOpen }}
            onPress={() => setBriefOpen((open) => !open)}
            style={{
              minHeight: 44,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
            }}
          >
            <Text
              numberOfLines={1}
              style={{
                flex: 1,
                color: theme.colors.foreground,
                fontSize: fontBase,
                fontWeight: "700",
              }}
            >
              {brief.title || tKey(locale, "banner.briefPreviewTitle")}
            </Text>
            <Text
              style={{
                color: briefAccentColor,
                fontSize: fontSm,
                fontWeight: "600",
              }}
            >
              {briefOpen
                ? tKey(locale, "banner.briefToggleCollapse")
                : tKey(locale, "banner.briefToggleExpand")}
            </Text>
          </Pressable>

          {briefOpen ? (
            <View style={{ gap: 8 }}>
              {brief.goal ? (
                <View style={{ gap: 2 }}>
                  <Text
                    style={{
                      color: theme.colors.foregroundMuted,
                      fontSize: fontSm,
                      fontWeight: "600",
                    }}
                  >
                    {tKey(locale, "banner.briefGoalLabel")}
                  </Text>
                  <Text
                    selectable
                    style={{
                      color: theme.colors.foreground,
                      fontSize: fontSm,
                      lineHeight: fontSm * 1.45,
                    }}
                  >
                    {brief.goal}
                  </Text>
                </View>
              ) : null}

              {brief.acceptance.length > 0 ? (
                <View style={{ gap: 3 }}>
                  <Text
                    style={{
                      color: theme.colors.foregroundMuted,
                      fontSize: fontSm,
                      fontWeight: "600",
                    }}
                  >
                    {tKey(locale, "banner.briefAcceptanceLabel")}
                  </Text>
                  {brief.acceptance.map((item, idx) => (
                    <Text
                      key={`accept-${idx}`}
                      selectable
                      style={{
                        color: theme.colors.foreground,
                        fontSize: fontSm,
                        lineHeight: fontSm * 1.4,
                      }}
                    >
                      {`• ${item}`}
                    </Text>
                  ))}
                </View>
              ) : null}

              {brief.risks.length > 0 ? (
                <View style={{ gap: 3 }}>
                  <Text
                    style={{
                      color: briefWarningColor,
                      fontSize: fontSm,
                      fontWeight: "600",
                    }}
                  >
                    {tKey(locale, "banner.briefRisksLabel")}
                  </Text>
                  {brief.risks.map((risk, idx) => (
                    <Text
                      key={`risk-${idx}`}
                      selectable
                      style={{
                        color: theme.colors.foreground,
                        fontSize: fontSm,
                        lineHeight: fontSm * 1.4,
                      }}
                    >
                      {`• ${risk}`}
                    </Text>
                  ))}
                </View>
              ) : null}

              {brief.estimatedRoles && brief.estimatedRoles.length > 0 ? (
                <Text
                  selectable
                  style={{
                    color: theme.colors.foregroundMuted,
                    fontSize: fontSm,
                  }}
                >
                  {`${tKey(locale, "banner.briefRolesLabel")}: ${brief.estimatedRoles.join(", ")}`}
                </Text>
              ) : null}

              {onOpenCaptain && !(cta?.action.type === "kickoff_run" && onPrimaryAction) ? (
                <Pressable
                  testID="orch-brief-open-captain-btn"
                  accessibilityRole="button"
                  accessibilityLabel={tKey(locale, "banner.briefOpenCaptainBtn")}
                  onPress={onOpenCaptain}
                  style={({ pressed }) => ({
                    minHeight: 44,
                    alignSelf: compact ? "stretch" : "flex-start",
                    paddingHorizontal: 12,
                    paddingVertical: 8,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface2,
                    alignItems: "center",
                    justifyContent: "center",
                    opacity: pressed ? 0.8 : 1,
                  })}
                >
                  <Text
                    style={{
                      color: resolveReadableTextOnSurface(
                        theme.colors.accent,
                        theme.colors.surface2,
                      ),
                      fontSize: fontSm,
                      fontWeight: "600",
                    }}
                  >
                    {tKey(locale, "banner.briefOpenCaptainBtn")}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

export default NextActionBanner;
