import { useState, type ReactNode } from "react";
import { ActivityIndicator, Pressable, Text, View, type StyleProp, type TextStyle, type ViewStyle } from "react-native";
import { ScrollView as HostScrollView } from "@getpaseo/plugin/client/ui";
import { useTranslation, type PluginHostProps } from "@getpaseo/plugin/client";
import type { MemberState } from "../shared/contracts.js";
import { messages, tKey } from "./i18n.js";

// AUD-35: re-export the host-owned scroll/text-input primitives so client panels
// never import react-native ScrollView/TextInput directly.
export { ScrollView, TextInput } from "@getpaseo/plugin/client/ui";

// Paseo 0.22.x supplies theme/layout through each surface's PluginHostProps (there is no
// client useTheme hook), so every kit component takes them explicitly and stays host-driven.
export type UiTheme = PluginHostProps["theme"];
export type UiLayout = PluginHostProps["layout"];
export interface UiKitBaseProps { theme: UiTheme; layout: UiLayout; }

type FontKey = keyof NonNullable<UiTheme["fontSize"]>;
function font(theme: UiTheme, key: FontKey, fallback: number): number {
  return theme.fontSize?.[key] ?? fallback;
}

type RgbTuple = readonly [number, number, number];

export const WCAG_AA_TEXT_RATIO = 4.5;
const DEFAULT_SOLID_DARK_FG = "#111312";
const DEFAULT_SOLID_LIGHT_FG = "#ffffff";

function clampByte(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(255, Math.round(value)));
}

function parseRgbChannel(token: string): number | null {
  const trimmed = token.trim();
  if (trimmed.endsWith("%")) {
    const pct = Number.parseFloat(trimmed.slice(0, -1));
    if (!Number.isFinite(pct)) return null;
    return clampByte((pct / 100) * 255);
  }
  const num = Number.parseFloat(trimmed);
  if (!Number.isFinite(num)) return null;
  return clampByte(num);
}

/** Parse hex (`#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`) or `rgb()`/`rgba()` strings into `[r, g, b]`. */
export function parseColorToRgb(color: string): RgbTuple | null {
  const raw = color.trim();
  if (!raw) return null;

  if (raw.startsWith("#")) {
    const hex = raw.slice(1);
    if (hex.length === 3 || hex.length === 4) {
      const r = Number.parseInt(hex[0]! + hex[0]!, 16);
      const g = Number.parseInt(hex[1]! + hex[1]!, 16);
      const b = Number.parseInt(hex[2]! + hex[2]!, 16);
      if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return null;
      return [r, g, b];
    }
    if (hex.length === 6 || hex.length === 8) {
      const r = Number.parseInt(hex.slice(0, 2), 16);
      const g = Number.parseInt(hex.slice(2, 4), 16);
      const b = Number.parseInt(hex.slice(4, 6), 16);
      if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return null;
      return [r, g, b];
    }
    return null;
  }

  const fnMatch = /^rgba?\(([^)]+)\)$/i.exec(raw);
  if (fnMatch) {
    const body = fnMatch[1]!.split("/")[0]!.trim();
    const parts = body.includes(",") ? body.split(",") : body.split(/\s+/);
    if (parts.length < 3) return null;
    const r = parseRgbChannel(parts[0]!);
    const g = parseRgbChannel(parts[1]!);
    const b = parseRgbChannel(parts[2]!);
    if (r === null || g === null || b === null) return null;
    return [r, g, b];
  }

  return null;
}

function rgbToHex([r, g, b]: RgbTuple): string {
  const byte = (v: number) => clampByte(v).toString(16).padStart(2, "0");
  return `#${byte(r)}${byte(g)}${byte(b)}`;
}

function rgbLuminance([r, g, b]: RgbTuple): number {
  const linearize = (channel: number): number => {
    const s = channel / 255;
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * linearize(r) + 0.7152 * linearize(g) + 0.0722 * linearize(b);
}

function ratioFromLuminance(l1: number, l2: number): number {
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

/** WCAG 2.1 relative luminance in `[0, 1]`, or `null` if the color cannot be parsed. */
export function relativeLuminance(color: string): number | null {
  const rgb = parseColorToRgb(color);
  return rgb ? rgbLuminance(rgb) : null;
}

/** WCAG 2.1 contrast ratio in `[1, 21]`. Returns `1` when either color cannot be parsed. */
export function contrastRatio(foreground: string, background: string): number {
  const fgLum = relativeLuminance(foreground);
  const bgLum = relativeLuminance(background);
  if (fgLum === null || bgLum === null) return 1;
  return ratioFromLuminance(fgLum, bgLum);
}

/**
 * Ensures a foreground text color achieves at least `minRatio` (default WCAG AA 4.5:1)
 * against `background`. Returns `foreground` unchanged when already readable or
 * when either color cannot be parsed. Otherwise shifts `foreground` toward white or
 * black (preserving hue) until the exact rounded hex color meets `minRatio`.
 */
export function resolveReadableTextOnSurface(
  foreground: string,
  background: string,
  options?: { minRatio?: number; fallback?: string },
): string {
  const minRatio = options?.minRatio ?? WCAG_AA_TEXT_RATIO;
  const fgRgb = parseColorToRgb(foreground);
  const bgRgb = parseColorToRgb(background);
  if (!fgRgb || !bgRgb) return foreground;

  const bgLum = rgbLuminance(bgRgb);
  if (ratioFromLuminance(rgbLuminance(fgRgb), bgLum) >= minRatio) {
    return foreground;
  }

  const target: RgbTuple =
    ratioFromLuminance(1, bgLum) >= ratioFromLuminance(0, bgLum)
      ? [255, 255, 255]
      : [0, 0, 0];

  let lo = 0;
  let hi = 1;
  let bestRgb: RgbTuple | null = null;
  for (let i = 0; i < 16; i += 1) {
    const mid = (lo + hi) / 2;
    const candidate: RgbTuple = [
      clampByte(fgRgb[0] + (target[0] - fgRgb[0]) * mid),
      clampByte(fgRgb[1] + (target[1] - fgRgb[1]) * mid),
      clampByte(fgRgb[2] + (target[2] - fgRgb[2]) * mid),
    ];
    if (ratioFromLuminance(rgbLuminance(candidate), bgLum) >= minRatio) {
      bestRgb = candidate;
      hi = mid;
    } else {
      lo = mid;
    }
  }

  if (bestRgb) {
    return rgbToHex(bestRgb);
  }

  const fallbacks = [options?.fallback, rgbToHex(target), "#ffffff", "#000000"].filter(
    (item): item is string => typeof item === "string" && item.length > 0,
  );
  let bestFallback = rgbToHex(target);
  let bestFallbackRatio = 0;
  for (const candidate of fallbacks) {
    const lum = relativeLuminance(candidate);
    if (lum === null) continue;
    const ratio = ratioFromLuminance(lum, bgLum);
    if (ratio > bestFallbackRatio) {
      bestFallback = candidate;
      bestFallbackRatio = ratio;
    }
  }
  return bestFallback;
}

/**
 * Selects a readable foreground for a solid button or badge fill (`background`).
 * Keeps `preferred` when it already meets `minRatio` (default 4.5:1); otherwise
 * picks the higher-contrast option between dark and light ink (falling back to
 * pure `#000000`/`#ffffff` if custom ink colors still fall below `minRatio`).
 */
export function resolveSolidButtonForeground(
  background: string,
  preferred?: string,
  options?: { minRatio?: number; light?: string; dark?: string },
): string {
  const minRatio = options?.minRatio ?? WCAG_AA_TEXT_RATIO;
  const light = options?.light ?? DEFAULT_SOLID_LIGHT_FG;
  const dark = options?.dark ?? DEFAULT_SOLID_DARK_FG;
  const bgLum = relativeLuminance(background);
  if (bgLum === null) return preferred ?? light;

  if (preferred) {
    const prefLum = relativeLuminance(preferred);
    if (prefLum !== null && ratioFromLuminance(prefLum, bgLum) >= minRatio) {
      return preferred;
    }
  }

  const darkLum = relativeLuminance(dark);
  const lightLum = relativeLuminance(light);
  const darkRatio = darkLum !== null ? ratioFromLuminance(darkLum, bgLum) : 0;
  const lightRatio = lightLum !== null ? ratioFromLuminance(lightLum, bgLum) : 0;

  if (darkRatio >= minRatio && darkRatio >= lightRatio) return dark;
  if (lightRatio >= minRatio) return light;

  const blackRatio = ratioFromLuminance(0, bgLum);
  const whiteRatio = ratioFromLuminance(1, bgLum);
  if (blackRatio >= minRatio && blackRatio >= whiteRatio) return "#000000";
  if (whiteRatio >= minRatio) return "#ffffff";

  return darkRatio >= lightRatio ? dark : light;
}

export type BadgeTone = "neutral" | "info" | "success" | "warning" | "danger" | "accent";
function toneColor(theme: UiTheme, tone: BadgeTone): string {
  if (tone === "success") return theme.colors.statusSuccess;
  if (tone === "warning") return theme.colors.statusWarning;
  if (tone === "danger") return theme.colors.statusDanger;
  if (tone === "info" || tone === "accent") return theme.colors.accent;
  return theme.colors.foregroundMuted;
}

export function memberStateTone(state: MemberState): BadgeTone {
  if (state === "working") return "info";
  if (state === "stalled" || state === "offline") return "danger";
  if (state === "attention") return "warning";
  if (state === "idle") return "success";
  return "neutral";
}

export function memberStateLabel(state: MemberState, locale: "en" | "zh" = "en"): string {
  if (state === "working") return tKey(locale, "memberState.working");
  if (state === "idle") return tKey(locale, "memberState.idle");
  if (state === "stalled") return tKey(locale, "memberState.stalled");
  if (state === "attention") return tKey(locale, "memberState.attention");
  if (state === "offline") return tKey(locale, "memberState.offline");
  return tKey(locale, "memberState.retired");
}

export function memberStateNodeColor(theme: UiTheme, state: MemberState): string {
  return toneColor(theme, memberStateTone(state));
}

export function formatMemberModel(
  member: {
    provider?: string;
    model?: string;
    reasoningEffort?: string;
  },
  locale: "en" | "zh" = "en",
): string {
  const provider = member.provider?.trim();
  const model = member.model?.trim();
  const base =
    provider && model
      ? `${provider}/${model}`
      : provider || model || tKey(locale, "memberState.unrecorded");
  return member.reasoningEffort
    ? `${base}${tKey(locale, "memberState.effortSuffix", { effort: member.reasoningEffort })}`
    : base;
}

export interface MemberStateNodeProps extends UiKitBaseProps {
  state: MemberState;
  label?: string;
  locale?: "en" | "zh";
  testID?: string;
}

/** A colored node for a member's current state (dot + tinted border/label). */
export function MemberStateNode({ theme, layout, state, label, locale, testID }: MemberStateNodeProps) {
  const { t } = useTranslation(messages);
  const compact = layout.compact;
  const color = memberStateNodeColor(theme, state);
  const readableColor = resolveReadableTextOnSurface(color, theme.colors.surface2);
  const resolvedLabel = label ?? (locale ? memberStateLabel(state, locale) : t(`memberState.${state}`));
  return (
    <View
      testID={testID}
      style={{
        alignSelf: "flex-start",
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
        maxWidth: "100%",
        backgroundColor: theme.colors.surface2,
        borderColor: readableColor,
        borderWidth: 1,
        borderRadius: 999,
        paddingHorizontal: compact ? 6 : 8,
        paddingVertical: compact ? 2 : 3,
      }}
    >
      <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: readableColor }} />
      <Text style={{ color: readableColor, fontSize: font(theme, "sm", 12), fontWeight: "600" }}>
        {resolvedLabel}
      </Text>
    </View>
  );
}

const row: ViewStyle = { flexDirection: "row", alignItems: "center" };

export interface SectionCardProps extends UiKitBaseProps {
  title?: string; subtitle?: string; headerRight?: ReactNode;
  children: ReactNode; style?: StyleProp<ViewStyle>; testID?: string;
}

export function SectionCard({ theme, layout, title, subtitle, headerRight, children, style, testID }: SectionCardProps) {
  const compact = layout.compact;
  return (
    <View testID={testID} style={[{ backgroundColor: theme.colors.surface1, borderColor: theme.colors.border, borderWidth: 1, borderRadius: compact ? 10 : 12, padding: compact ? 10 : 14, gap: compact ? 8 : 10 }, style]}>
      {title || subtitle || headerRight ? (
        <View style={[row, { justifyContent: "space-between", gap: 8, alignItems: "flex-start" }]}>
          <View style={{ flex: 1, gap: 2 }}>
            {title ? <Text style={{ color: theme.colors.foreground, fontSize: font(theme, "lg", 16), fontWeight: "700" }}>{title}</Text> : null}
            {subtitle ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: font(theme, "sm", 12) }}>{subtitle}</Text> : null}
          </View>
          {headerRight}
        </View>
      ) : null}
      {children}
    </View>
  );
}

export interface StatusBadgeProps extends UiKitBaseProps { label: string; tone?: BadgeTone; style?: StyleProp<ViewStyle>; testID?: string; }

export function StatusBadge({ theme, layout, label, tone = "neutral", style, testID }: StatusBadgeProps) {
  const compact = layout.compact;
  const color = toneColor(theme, tone);
  const readableColor =
    tone === "neutral"
      ? resolveReadableTextOnSurface(theme.colors.foregroundMuted, theme.colors.surface2, {
          fallback: theme.colors.foreground,
        })
      : resolveReadableTextOnSurface(color, theme.colors.surface2);
  return (
    <View testID={testID} style={[{ alignSelf: "flex-start", maxWidth: "100%", backgroundColor: theme.colors.surface2, borderColor: tone === "neutral" ? theme.colors.border : readableColor, borderWidth: 1, borderRadius: 999, paddingHorizontal: compact ? 7 : 9, paddingVertical: compact ? 2 : 3 }, style]}>
      <Text style={{ color: readableColor, fontSize: font(theme, "sm", 12), fontWeight: "600" }}>{label}</Text>
    </View>
  );
}

export interface TierChipProps extends UiKitBaseProps {
  label: string; selected?: boolean; tone?: BadgeTone; onPress?: () => void;
  style?: StyleProp<ViewStyle>; testID?: string;
}

export function TierChip({ theme, layout, label, selected = false, tone, onPress, style, testID }: TierChipProps) {
  const compact = layout.compact;
  const color = tone && tone !== "neutral" ? toneColor(theme, tone) : undefined;
  const readableTone = color ? resolveReadableTextOnSurface(color, theme.colors.surface2) : undefined;
  const selectedFg = resolveSolidButtonForeground(theme.colors.accent, theme.colors.accentForeground);
  const minHeight = onPress ? (compact ? 44 : 32) : compact ? 28 : 32;
  const base: ViewStyle = {
    alignSelf: "flex-start", backgroundColor: selected ? theme.colors.accent : theme.colors.surface2,
    borderColor: selected ? theme.colors.accent : readableTone ?? theme.colors.border, borderWidth: 1, borderRadius: 8,
    paddingHorizontal: compact ? 8 : 10, paddingVertical: compact ? 4 : 6, minHeight, justifyContent: "center",
  };
  const text = <Text style={{ color: selected ? selectedFg : readableTone ?? theme.colors.foreground, fontSize: font(theme, "sm", 12), fontWeight: "600" }}>{label}</Text>;
  if (!onPress) return <View testID={testID} style={[base, style]}>{text}</View>;
  return (
    <Pressable testID={testID} accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ selected }} aria-pressed={selected} onPress={onPress} style={({ pressed }) => [base, style, pressed ? { opacity: 0.75 } : null]}>
      {text}
    </Pressable>
  );
}

export interface KeyValueRowProps extends UiKitBaseProps {
  label: string; value: ReactNode; mono?: boolean; labelWidth?: number;
  style?: StyleProp<ViewStyle>; valueStyle?: StyleProp<TextStyle>; testID?: string;
}

export function KeyValueRow({ theme, layout, label, value, mono = false, labelWidth, style, valueStyle, testID }: KeyValueRowProps) {
  const compact = layout.compact;
  const isText = typeof value === "string" || typeof value === "number";
  const size = mono ? font(theme, "code", 12) : font(theme, "base", 14);
  const small = font(theme, "sm", 12);
  return (
    <View testID={testID} style={[{ gap: compact ? 2 : 8, flexDirection: compact ? "column" : "row", alignItems: compact ? "stretch" : "flex-start" }, style]}>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: small, lineHeight: small * 1.35, width: compact ? undefined : labelWidth ?? 116 }}>{label}</Text>
      {isText ? (
        <Text selectable style={[{ color: theme.colors.foreground, fontSize: size, lineHeight: size * 1.35, flexShrink: 1 }, valueStyle]}>{value}</Text>
      ) : (
        <View style={{ flexShrink: 1 }}>{value}</View>
      )}
    </View>
  );
}

export type ActionButtonVariant = "primary" | "secondary" | "ghost" | "danger";
export interface ActionButtonProps extends UiKitBaseProps {
  label: string; onPress: () => void | Promise<void>; variant?: ActionButtonVariant;
  disabled?: boolean; loading?: boolean; icon?: ReactNode; fullWidth?: boolean;
  onError?: (error: unknown) => void; style?: StyleProp<ViewStyle>; testID?: string;
}

function buttonPalette(theme: UiTheme, variant: ActionButtonVariant) {
  if (variant === "primary") {
    return {
      bg: theme.colors.accent,
      border: theme.colors.accent,
      fg: resolveSolidButtonForeground(theme.colors.accent, theme.colors.accentForeground),
    };
  }
  if (variant === "danger") {
    return {
      bg: theme.colors.surface2,
      border: theme.colors.statusDanger,
      fg: resolveReadableTextOnSurface(theme.colors.statusDanger, theme.colors.surface2),
    };
  }
  if (variant === "ghost") return { bg: "transparent", border: theme.colors.border, fg: theme.colors.foreground };
  return { bg: theme.colors.surface2, border: theme.colors.border, fg: theme.colors.foreground };
}

export function ActionButton({
  theme, layout, label, onPress, variant = "secondary", disabled: disabledProp = false,
  loading = false, icon, fullWidth = false, onError, style, testID,
}: ActionButtonProps) {
  const [pending, setPending] = useState(false);
  const compact = layout.compact;
  const busy = pending || loading;
  const blocked = disabledProp || busy;
  const { bg, border, fg } = buttonPalette(theme, variant);
  const base: ViewStyle = {
    flexDirection: "row", alignItems: "center", justifyContent: "center", gap: compact ? 4 : 6,
    minHeight: compact ? 44 : 38, paddingHorizontal: compact ? 10 : 14, paddingVertical: compact ? 6 : 8,
    borderRadius: 8, borderWidth: 1, backgroundColor: bg, borderColor: border,
    alignSelf: fullWidth ? "stretch" : "flex-start",
  };
  const handlePress = () => {
    if (blocked) return;
    const result = onPress();
    if (result && typeof (result as PromiseLike<void>).then === "function") {
      setPending(true);
      Promise.resolve(result).catch((error: unknown) => onError?.(error)).finally(() => setPending(false));
    }
  };
  return (
    <Pressable testID={testID} accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled: blocked, busy }} disabled={blocked} onPress={handlePress} style={({ pressed }) => [base, { opacity: disabledProp ? 0.5 : pressed ? 0.78 : 1 }, style]}>
      {busy ? <ActivityIndicator size="small" color={fg} /> : icon}
      <Text style={{ color: fg, fontSize: font(theme, "base", 14), fontWeight: "600", flexShrink: 1, textAlign: "center" }}>{label}</Text>
    </Pressable>
  );
}

export interface EmptyStateProps extends UiKitBaseProps {
  title: string; description?: string; icon?: ReactNode; actionLabel?: string;
  onAction?: () => void | Promise<void>; style?: StyleProp<ViewStyle>; testID?: string;
}

export function EmptyState({ theme, layout, title, description, icon, actionLabel, onAction, style, testID }: EmptyStateProps) {
  const compact = layout.compact;
  const base = font(theme, "base", 14);
  return (
    <View testID={testID} style={[{ alignItems: "center", justifyContent: "center", paddingVertical: compact ? 20 : 32, paddingHorizontal: compact ? 12 : 20, gap: compact ? 6 : 8 }, style]}>
      {icon ? <View style={{ marginBottom: 2 }}>{icon}</View> : null}
      <Text style={{ color: theme.colors.foreground, fontSize: font(theme, "lg", 16), fontWeight: "700", textAlign: "center" }}>{title}</Text>
      {description ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: base, lineHeight: base * 1.4, textAlign: "center" }}>{description}</Text> : null}
      {actionLabel && onAction ? <View style={{ marginTop: compact ? 4 : 6 }}><ActionButton theme={theme} layout={layout} label={actionLabel} onPress={onAction} variant="primary" /></View> : null}
    </View>
  );
}

export interface ErrorBannerProps extends UiKitBaseProps {
  message: string; title?: string; onRetry?: () => void | Promise<void>; retryLabel?: string;
  onDismiss?: () => void; dismissLabel?: string; style?: StyleProp<ViewStyle>; testID?: string;
}

export function ErrorBanner({ theme, layout, message, title, onRetry, retryLabel, onDismiss, dismissLabel, style, testID }: ErrorBannerProps) {
  const { t } = useTranslation(messages);
  const compact = layout.compact;
  const small = font(theme, "sm", 12);
  const dangerText = resolveReadableTextOnSurface(theme.colors.statusDanger, theme.colors.surface2);
  return (
    <View testID={testID} style={[{ backgroundColor: theme.colors.surface2, borderColor: theme.colors.statusDanger, borderWidth: 1, borderRadius: 10, padding: compact ? 10 : 12, gap: compact ? 6 : 8 }, style]}>
      {title ? <Text style={{ color: dangerText, fontSize: font(theme, "base", 14), fontWeight: "700" }}>{title}</Text> : null}
      <Text selectable style={{ color: title ? theme.colors.foreground : dangerText, fontSize: small, lineHeight: small * 1.4 }}>{message}</Text>
      {onRetry || onDismiss ? (
        <View style={{ flexDirection: compact ? "column" : "row", alignItems: compact ? "stretch" : "center", gap: 8 }}>
          {onRetry ? <ActionButton theme={theme} layout={layout} label={retryLabel ?? t("common.retry")} onPress={onRetry} variant="secondary" fullWidth={compact} /> : null}
          {onDismiss ? <ActionButton theme={theme} layout={layout} label={dismissLabel ?? t("common.dismiss")} onPress={onDismiss} variant="ghost" fullWidth={compact} /> : null}
        </View>
      ) : null}
    </View>
  );
}

export interface TabBarItem<Id extends string = string> { id: Id; label: string; badge?: string | number; disabled?: boolean; }
export interface TabBarProps<Id extends string> extends UiKitBaseProps {
  tabs: readonly TabBarItem<Id>[]; activeId: Id; onChange: (id: Id) => void;
  style?: StyleProp<ViewStyle>; testID?: string;
}

export function TabBar<Id extends string>({ theme, layout, tabs, activeId, onChange, style, testID }: TabBarProps<Id>) {
  const compact = layout.compact;
  const activeTabText = resolveReadableTextOnSurface(theme.colors.accent, theme.colors.surface0);
  const activeBadgeText = resolveReadableTextOnSurface(theme.colors.accent, theme.colors.surface2);
  const inactiveTabText = resolveReadableTextOnSurface(theme.colors.foregroundMuted, theme.colors.surface0, {
    fallback: theme.colors.foreground,
  });
  const inactiveBadgeText = resolveReadableTextOnSurface(theme.colors.foregroundMuted, theme.colors.surface2, {
    fallback: theme.colors.foreground,
  });
  return (
    <View testID={testID} role="tablist" accessibilityRole="tablist" style={[{ borderBottomColor: theme.colors.border, borderBottomWidth: 1, backgroundColor: theme.colors.surface0 }, style]}>
      <HostScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled" contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: compact ? 4 : 8, paddingHorizontal: compact ? 4 : 8 }}>
        {tabs.map((item) => {
          const active = item.id === activeId;
          return (
            <Pressable key={item.id} testID={testID ? `${testID}-${item.id}` : undefined} accessibilityRole="tab" accessibilityState={{ selected: active, disabled: Boolean(item.disabled) }} aria-selected={active} disabled={Boolean(item.disabled)} onPress={() => onChange(item.id)} style={{ minHeight: compact ? 44 : 38, justifyContent: "center", paddingHorizontal: compact ? 8 : 12, paddingVertical: compact ? 8 : 10, borderBottomWidth: 2, borderBottomColor: active ? activeTabText : "transparent", flexDirection: "row", alignItems: "center", gap: compact ? 4 : 6, opacity: item.disabled ? 0.5 : 1 }}>
              <Text style={{ color: active ? activeTabText : inactiveTabText, fontSize: font(theme, "base", 14), fontWeight: active ? "700" : "500" }}>{item.label}</Text>
              {item.badge !== undefined && item.badge !== "" ? (
                <View style={{ backgroundColor: theme.colors.surface2, borderColor: theme.colors.border, borderWidth: 1, borderRadius: 999, paddingHorizontal: 5, paddingVertical: 1 }}>
                  <Text style={{ color: active ? activeBadgeText : inactiveBadgeText, fontSize: font(theme, "sm", 12) }}>{String(item.badge)}</Text>
                </View>
              ) : null}
            </Pressable>
          );
        })}
      </HostScrollView>
    </View>
  );
}

export interface ScrollableModalBodyProps extends UiKitBaseProps {
  children: ReactNode; maxHeight?: number; style?: StyleProp<ViewStyle>;
  contentContainerStyle?: StyleProp<ViewStyle>; testID?: string;
}

export function ScrollableModalBody({ theme, layout, children, maxHeight, style, contentContainerStyle, testID }: ScrollableModalBodyProps) {
  const compact = layout.compact;
  const height = maxHeight ?? (compact ? 360 : 520);
  return (
    <HostScrollView testID={testID} style={[{ maxHeight: height, flexGrow: 0, flexShrink: 1 }, style]} contentContainerStyle={[{ padding: compact ? 10 : 14, gap: compact ? 8 : 12, backgroundColor: theme.colors.surface0 }, contentContainerStyle]} keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator nestedScrollEnabled>
      {children}
    </HostScrollView>
  );
}
