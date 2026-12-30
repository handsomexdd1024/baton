import { useEffect, useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ActivityIndicator, Pressable, Text, View, type LayoutChangeEvent, type ViewStyle } from "react-native";
import { useRpc, useTranslation, type PluginScreenProps } from "@getpaseo/plugin/client";
import {
  ActionButton,
  EmptyState,
  ErrorBanner,
  SectionCard,
  StatusBadge,
  ScrollView,
  TabBar,
  TextInput,
  TierChip,
  resolveReadableTextOnSurface,
  resolveSolidButtonForeground,
  type BadgeTone,
  type UiLayout,
  type UiTheme,
} from "../ui-kit.js";
import { DraftNumericInput } from "../components/DraftNumericInput.js";
import { ConfirmModal } from "../components/ConfirmModal.js";
import {
  MasterDetailSplit,
  MASTER_DETAIL_BREAKPOINT,
} from "../components/MasterDetailSplit.js";
import { catalogKey, routesKey, teamsKey } from "../query-keys.js";
import { messages } from "../i18n.js";
import {
  FOLLOW_SESSION_TIER,
  HostRouteProfileSchema,
  teamKey,
  TeamTopologySchema,
  type AnchorRoleSpec,
  type AssistRecipeId,
  type DryRunValidation,
  type DynamicRoleTemplate,
  type HostPolicySpec,
  type HostRole,
  type HostRouteProfile,
  type MergeStrategy,
  type RouteEndpoint,
  type SemanticDiffEntry,
  type SemanticDiffKind,
  type SemanticDiffScope,
  type TeamTopology,
  type TierRouteSpec,
} from "../../shared/contracts.js";
import {
  orchCatalogRpc,
  orchRoutesReadRpc,
  orchRoutesSaveRpc,
  orchTeamsAssistApplyRpc,
  orchTeamsAssistRpc,
  orchTeamsAssistStatusRpc,
  orchTeamsReadRpc,
  orchTeamsSaveRpc,
  type OrchTeamsAssistOutput,
} from "../../shared/rpc.js";
import {
  adaptDefaultRouteProfileToHosts,
  DEFAULT_HOST_ROUTE_PROFILE,
  DEFAULT_LOGICAL_TEAMS,
  mergeCatalogHostsWithProviders,
} from "../../shared/settings.js";

export const RUN_MODES = ["none", "delegation", "team", "contract"] as const;
export const GATES = ["auto", "brief-confirm", "risk-gate"] as const;
export const MERGE_STRATEGIES = ["rebase", "merge"] as const;
export const ISOLATIONS = ["read-only", "shared-soft", "worktree", "remote-env", "remote-git"] as const;
const OS_OPTIONS = ["linux", "macos", "windows", "unknown"] as const;
const TRANSPORTS = ["direct-mcp", "proxy-relay"] as const;
const TRIGGERS = ["RATE_LIMIT", "QUOTA", "TIMEOUT", "SERVER", "AUTH"] as const;
const HOST_ROLES: readonly HostRole[] = ["coordinator", "worker-only"];

type TopTab = "teams" | "routes";
type TeamSubTab = "overview" | "tiers" | "anchors" | "dynamic";
type Feedback = { ok: boolean; text: string };
export type ChoiceOption<T extends string> = { value: T; label: string; sublabel?: string };
type AssistTurnStatus = "completed" | "failed" | "canceled" | "timeout";
type AssistDrawerState =
  | "idle"
  | "submitting"
  | "polling"
  | "preview_valid"
  | "preview_blocked"
  | "applying"
  | "applied"
  | "discarded"
  | "legacy_completed"
  | "error";

type AssistPendingPatch = {
  jobId: string;
  mode: "patch";
  diffSummary: SemanticDiffEntry[];
  validation: DryRunValidation;
  requiresApply: boolean;
  teamsRevision: string | null;
  routesRevision: string | null;
  recipeId?: AssistRecipeId;
};

export const ASSIST_RECIPES: ReadonlyArray<{
  readonly id: AssistRecipeId;
  readonly labelKey:
    | "assist.recipeCostSaver"
    | "assist.recipeMaxQuality"
    | "assist.recipeFastIteration"
    | "assist.recipeEnableHeteroReview";
  readonly descKey:
    | "assist.recipeCostSaverDesc"
    | "assist.recipeMaxQualityDesc"
    | "assist.recipeFastIterationDesc"
    | "assist.recipeEnableHeteroReviewDesc";
}> = [
  {
    id: "cost_saver",
    labelKey: "assist.recipeCostSaver",
    descKey: "assist.recipeCostSaverDesc",
  },
  {
    id: "max_quality",
    labelKey: "assist.recipeMaxQuality",
    descKey: "assist.recipeMaxQualityDesc",
  },
  {
    id: "fast_iteration",
    labelKey: "assist.recipeFastIteration",
    descKey: "assist.recipeFastIterationDesc",
  },
  {
    id: "enable_hetero_review",
    labelKey: "assist.recipeEnableHeteroReview",
    descKey: "assist.recipeEnableHeteroReviewDesc",
  },
];

const DIFF_SCOPE_KEYS: Record<
  SemanticDiffScope,
  "assist.diffScopeTier" | "assist.diffScopeTeam" | "assist.diffScopeRole" | "assist.diffScopeStallTriage"
> = {
  tier: "assist.diffScopeTier",
  team: "assist.diffScopeTeam",
  role: "assist.diffScopeRole",
  stallTriage: "assist.diffScopeStallTriage",
};

const DIFF_KIND_KEYS: Record<
  SemanticDiffKind,
  "assist.diffKindAdded" | "assist.diffKindUpdated" | "assist.diffKindRemoved"
> = {
  added: "assist.diffKindAdded",
  updated: "assist.diffKindUpdated",
  removed: "assist.diffKindRemoved",
};

const DIFF_KIND_TONES: Record<SemanticDiffKind, BadgeTone> = {
  added: "success",
  updated: "info",
  removed: "danger",
};

const ASSIST_POLL_INTERVAL_MS = 1_000;
const ASSIST_POLL_MAX_ERRORS = 3;

const ASSIST_TURN_STATUS_KEYS: Record<AssistTurnStatus, "assist.statusCompleted" | "assist.statusFailed" | "assist.statusCanceled" | "assist.statusTimeout"> = {
  completed: "assist.statusCompleted",
  failed: "assist.statusFailed",
  canceled: "assist.statusCanceled",
  timeout: "assist.statusTimeout",
};
const ASSIST_TURN_STATUS_TONES: Record<AssistTurnStatus, BadgeTone> = {
  completed: "success",
  failed: "danger",
  canceled: "warning",
  timeout: "warning",
};

const DEFAULT_FONT_SIZE: Record<string, number> = {
  sm: 12,
  base: 14,
  lg: 16,
  xl: 18,
  "2xl": 20,
  content: 14,
  code: 12,
};

function fs(
  theme: UiTheme,
  key: keyof NonNullable<UiTheme["fontSize"]>,
  fallback?: number,
): number {
  return theme.fontSize?.[key] ?? fallback ?? DEFAULT_FONT_SIZE[key] ?? 14;
}
function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
function issuesText(error: { issues: readonly { path: readonly PropertyKey[]; message: string }[] }): string {
  return error.issues
    .slice(0, 3)
    .map((issue) => `${issue.path.map(String).join(".") || "(root)"}: ${issue.message}`)
    .join("; ");
}
export function parseCsv(value: string): string[] {
  return value.split(/[,，]/).map((part) => part.trim()).filter(Boolean);
}
export function joinCsv(values: readonly string[]): string {
  return values.join(", ");
}

/**
 * Controlled CSV array field that preserves raw typing (including trailing
 * commas/spaces and Chinese commas) without eating the delimiter on each keystroke.
 */
export function CsvField({
  theme,
  layout,
  label,
  values,
  onChange,
  placeholder,
  inRow = false,
}: {
  theme: UiTheme;
  layout: UiLayout;
  label: string;
  values: readonly string[];
  onChange: (next: string[]) => void;
  placeholder?: string;
  inRow?: boolean;
}) {
  const joined = joinCsv(values);
  const [text, setText] = useState(joined);
  const [focused, setFocused] = useState(false);

  useEffect(() => {
    if (!focused && joined !== joinCsv(parseCsv(text))) {
      setText(joined);
    }
  }, [joined, focused, text]);

  const containerStyle: ViewStyle = inRow && !layout.compact ? { flex: 1, minWidth: 0, gap: 4 } : { gap: 4 };
  const labelColor = resolveReadableTextOnSurface(theme.colors.foregroundMuted, theme.colors.surface2, {
    fallback: theme.colors.foreground,
  });
  return (
    <View style={containerStyle}>
      <Text style={{ color: labelColor, fontSize: fs(theme, "sm"), fontWeight: "500" }}>
        {label}
      </Text>
      <TextInput
        accessibilityLabel={label}
        value={text}
        onFocus={() => setFocused(true)}
        onBlur={() => {
          setFocused(false);
          setText(joinCsv(parseCsv(text)));
        }}
        onChangeText={(raw) => {
          setText(raw);
          onChange(parseCsv(raw));
        }}
        placeholder={placeholder}
        placeholderTextColor={theme.colors.foregroundMuted}
        selectionColor={theme.colors.accent}
        style={{
          minHeight: layout.compact ? 44 : 38,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
          color: theme.colors.foreground,
          paddingHorizontal: 10,
          paddingVertical: 8,
          fontSize: fs(theme, "base"),
          lineHeight: Math.round(fs(theme, "base") * 1.4),
          textAlignVertical: "center",
        }}
      />
    </View>
  );
}
function toggleValue<T>(values: readonly T[], value: T): T[] {
  return values.includes(value) ? values.filter((item) => item !== value) : [...values, value];
}
function without<T>(record: Record<string, T>, key: string): Record<string, T> {
  const next = { ...record };
  delete next[key];
  return next;
}

/** Short human-readable model label for a tier route binding, e.g. `gemini-4-neon` or `deepseek-v4.1-flash @exusiai`. */
function shortModelName(model: string): string {
  const parts = model.split("/");
  return parts[parts.length - 1] || model;
}

/**
 * Single labeled input field. Never sets `flexBasis`/`flexGrow` on vertical stacks
 * (in React Native column containers `flexBasis` sets height and creates giant blanks).
 */
export function Field({
  theme,
  layout,
  label,
  value,
  onChange,
  multiline = false,
  keyboardType = "default",
  placeholder,
  inRow = false,
}: {
  theme: UiTheme;
  layout: UiLayout;
  label: string;
  value: string;
  onChange: (value: string) => void;
  multiline?: boolean;
  keyboardType?: "default" | "numeric";
  placeholder?: string;
  inRow?: boolean;
}) {
  const containerStyle: ViewStyle = inRow && !layout.compact ? { flex: 1, minWidth: 0, gap: 4 } : { gap: 4 };
  const labelColor = resolveReadableTextOnSurface(theme.colors.foregroundMuted, theme.colors.surface2, {
    fallback: theme.colors.foreground,
  });
  return (
    <View style={containerStyle}>
      <Text style={{ color: labelColor, fontSize: fs(theme, "sm"), fontWeight: "500" }}>
        {label}
      </Text>
      <TextInput
        accessibilityLabel={label}
        value={value}
        onChangeText={onChange}
        placeholder={placeholder}
        placeholderTextColor={theme.colors.foregroundMuted}
        selectionColor={theme.colors.accent}
        keyboardType={keyboardType}
        multiline={multiline}
        numberOfLines={multiline ? 3 : 1}
        style={{
          minHeight: multiline ? 88 : (layout.compact ? 44 : 38),
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
          color: theme.colors.foreground,
          paddingHorizontal: 10,
          paddingVertical: 8,
          fontSize: fs(theme, "base"),
          lineHeight: Math.round(fs(theme, "base") * 1.4),
          textAlignVertical: multiline ? "top" : "center",
        }}
      />
    </View>
  );
}

export function FieldPair({ layout, children }: { layout: UiLayout; children: ReactNode }) {
  return (
    <View style={{ flexDirection: layout.compact ? "column" : "row", gap: 12, alignItems: "stretch" }}>
      {children}
    </View>
  );
}

/**
 * Responsive single-select choice group:
 * - On wide screens (`!compact`): renders as a full-width balanced segmented control
 *   (no lopsided left-piled chips with empty space on the right).
 * - On compact screens (`compact`): wraps cleanly so labels never squeeze vertically.
 */
export function SegmentedChoice<T extends string>({
  theme,
  layout,
  label,
  options,
  value,
  onChange,
  inRow = false,
}: {
  theme: UiTheme;
  layout: UiLayout;
  label: string;
  options: readonly (T | ChoiceOption<T>)[];
  value: string;
  onChange: (value: T) => void;
  inRow?: boolean;
}) {
  const normalized: ChoiceOption<T>[] = options.map((opt) =>
    typeof opt === "string" ? { value: opt, label: opt } : opt,
  );
  const selectedFg = resolveSolidButtonForeground(theme.colors.accent, theme.colors.accentForeground);
  const labelColor = resolveReadableTextOnSurface(theme.colors.foregroundMuted, theme.colors.surface2, {
    fallback: theme.colors.foreground,
  });
  const containerStyle: ViewStyle = inRow && !layout.compact ? { flex: 1, minWidth: 0, gap: 6 } : { gap: 6 };

  if (layout.compact) {
    return (
      <View style={containerStyle}>
        <Text style={{ color: labelColor, fontSize: fs(theme, "sm"), fontWeight: "500" }}>
          {label}
        </Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          {normalized.map((opt) => (
            <TierChip
              key={opt.value}
              theme={theme}
              layout={layout}
              label={opt.label}
              selected={value === opt.value}
              onPress={() => onChange(opt.value)}
            />
          ))}
        </View>
      </View>
    );
  }

  return (
    <View style={containerStyle}>
      <Text style={{ color: labelColor, fontSize: fs(theme, "sm"), fontWeight: "500" }}>
        {label}
      </Text>
      <View
        style={{
          flexDirection: "row",
          backgroundColor: theme.colors.surface0,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 9,
          padding: 3,
          gap: 4,
        }}
      >
        {normalized.map((opt) => {
          const selected = value === opt.value;
          return (
            <Pressable
              key={opt.value}
              accessibilityRole="button"
              accessibilityLabel={opt.label}
              accessibilityState={{ selected }}
              aria-pressed={selected}
              onPress={() => onChange(opt.value)}
              style={({ pressed }) => ({
                flex: 1,
                minWidth: 0,
                alignItems: "center",
                justifyContent: "center",
                paddingHorizontal: 8,
                paddingVertical: 7,
                borderRadius: 6,
                backgroundColor: selected ? theme.colors.accent : "transparent",
                opacity: pressed ? 0.8 : 1,
              })}
            >
              <Text
                numberOfLines={1}
                style={{
                  color: selected ? selectedFg : theme.colors.foreground,
                  fontSize: fs(theme, "sm"),
                  fontWeight: selected ? "700" : "500",
                }}
              >
                {opt.label}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

/**
 * Responsive 2-line card/tile selector for richer options such as `tier (model)`.
 * Uses a balanced multi-column row-wrap grid on wide screens and full-width stacked
 * tiles on phones — never leaves lopsided empty columns.
 */
export function TileChoice<T extends string>({
  theme,
  layout,
  label,
  options,
  value,
  onChange,
}: {
  theme: UiTheme;
  layout: UiLayout;
  label: string;
  options: readonly ChoiceOption<T>[];
  value: string;
  onChange: (value: T) => void;
}) {
  const selectedFg = resolveSolidButtonForeground(theme.colors.accent, theme.colors.accentForeground);
  const labelColor = resolveReadableTextOnSurface(theme.colors.foregroundMuted, theme.colors.surface2, {
    fallback: theme.colors.foreground,
  });
  return (
    <View style={{ gap: 6 }}>
      <Text style={{ color: labelColor, fontSize: fs(theme, "sm"), fontWeight: "500" }}>
        {label}
      </Text>
      <View
        style={
          layout.compact
            ? { flexDirection: "column", gap: 6 }
            : { flexDirection: "row", flexWrap: "wrap", gap: 8 }
        }
      >
        {options.map((opt) => {
          const selected = value === opt.value;
          const tileStyle: ViewStyle = layout.compact
            ? {
                minHeight: 44,
                justifyContent: "center",
                paddingHorizontal: 10,
                paddingVertical: 8,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: selected ? theme.colors.accent : theme.colors.border,
                backgroundColor: selected ? theme.colors.accent : theme.colors.surface0,
                gap: 2,
              }
            : {
                flexGrow: 1,
                minWidth: 200,
                paddingHorizontal: 12,
                paddingVertical: 9,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: selected ? theme.colors.accent : theme.colors.border,
                backgroundColor: selected ? theme.colors.accent : theme.colors.surface0,
                gap: 2,
              };
          return (
            <Pressable
              key={opt.value}
              accessibilityRole="button"
              accessibilityLabel={`${opt.label} ${opt.sublabel ?? ""}`.trim()}
              accessibilityState={{ selected }}
              aria-pressed={selected}
              onPress={() => onChange(opt.value)}
              style={({ pressed }) => [tileStyle, pressed ? { opacity: 0.8 } : null]}
            >
              <Text
                numberOfLines={1}
                style={{
                  color: selected ? selectedFg : theme.colors.foreground,
                  fontSize: fs(theme, "sm"),
                  fontWeight: "700",
                }}
              >
                {opt.label}
              </Text>
              {opt.sublabel ? (
                <Text
                  numberOfLines={1}
                  style={{
                    color: selected ? selectedFg : theme.colors.foregroundMuted,
                    fontSize: fs(theme, "sm"),
                    opacity: selected ? 0.9 : 1,
                  }}
                >
                  {opt.sublabel}
                </Text>
              ) : null}
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

export function MultiChoice<T extends string>({
  theme,
  layout,
  label,
  options,
  selected,
  onToggle,
}: {
  theme: UiTheme;
  layout: UiLayout;
  label: string;
  options: readonly (T | ChoiceOption<T>)[];
  selected: readonly T[];
  onToggle: (value: T) => void;
}) {
  const normalized: ChoiceOption<T>[] = options.map((opt) =>
    typeof opt === "string" ? { value: opt, label: opt } : opt,
  );
  const labelColor = resolveReadableTextOnSurface(theme.colors.foregroundMuted, theme.colors.surface2, {
    fallback: theme.colors.foreground,
  });
  return (
    <View style={{ gap: 6 }}>
      <Text style={{ color: labelColor, fontSize: fs(theme, "sm"), fontWeight: "500" }}>
        {label}
      </Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        {normalized.map((opt) => (
          <TierChip
            key={opt.value}
            theme={theme}
            layout={layout}
            label={opt.sublabel ? `${opt.label} (${opt.sublabel})` : opt.label}
            selected={selected.includes(opt.value)}
            onPress={() => onToggle(opt.value)}
          />
        ))}
      </View>
    </View>
  );
}

export function buildRolePolicyBadges(
  isolation: string,
  toolPolicy: string,
): Array<{ label: string; tone: BadgeTone }> {
  const normIsolation = isolation.trim();
  const normPolicy = toolPolicy.trim();
  const badges: Array<{ label: string; tone: BadgeTone }> = [];
  if (normIsolation) {
    badges.push({ label: normIsolation, tone: "neutral" });
  }
  if (normPolicy && normPolicy !== normIsolation) {
    badges.push({ label: normPolicy, tone: "neutral" });
  }
  return badges;
}

export function formatHostRouteTitle(
  hostId: string,
  label: string,
  currentDaemonTag: string,
): string {
  const cleanLabel = label.trim();
  if (hostId === "local") {
    return cleanLabel && cleanLabel !== "local"
      ? `${cleanLabel} · ${currentDaemonTag}`
      : currentDaemonTag;
  }
  return `${cleanLabel || hostId}${cleanLabel && hostId !== cleanLabel ? ` (${hostId})` : ""}`;
}

export function AccordionCard({
  theme,
  layout,
  title,
  subtitle,
  badges,
  expanded,
  onToggle,
  expandLabel,
  collapseLabel,
  testID,
  children,
}: {
  theme: UiTheme;
  layout: UiLayout;
  title: string;
  subtitle?: string;
  badges?: Array<{ label: string; tone?: BadgeTone }>;
  expanded: boolean;
  onToggle: () => void;
  expandLabel: string;
  collapseLabel: string;
  testID?: string;
  children: ReactNode;
}) {
  return (
    <View
      testID={testID}
      style={{
        backgroundColor: theme.colors.surface1,
        borderColor: expanded ? theme.colors.accent : theme.colors.border,
        borderWidth: 1,
        borderRadius: 10,
        overflow: "hidden",
      }}
    >
      <Pressable
        testID={testID ? `${testID}-toggle` : undefined}
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        onPress={onToggle}
        style={({ pressed }) => ({
          minHeight: layout.compact ? 44 : undefined,
          justifyContent: "center",
          paddingHorizontal: layout.compact ? 12 : 14,
          paddingVertical: layout.compact ? 10 : 12,
          gap: 6,
          backgroundColor: pressed ? theme.colors.surface2 : "transparent",
        })}
      >
        <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
          <Text
            numberOfLines={1}
            style={{
              flex: 1,
              color: theme.colors.foreground,
              fontSize: fs(theme, "base"),
              fontWeight: "700",
            }}
          >
            {title}
          </Text>
          <Text style={{ color: resolveReadableTextOnSurface(theme.colors.accent, theme.colors.surface1), fontSize: fs(theme, "sm"), fontWeight: "600" }}>
            {expanded ? collapseLabel : expandLabel}
          </Text>
        </View>
        {subtitle ? (
          <Text
            numberOfLines={expanded ? undefined : 2}
            style={{
              color: theme.colors.foregroundMuted,
              fontSize: fs(theme, "sm"),
              lineHeight: Math.round(fs(theme, "sm") * 1.4),
            }}
          >
            {subtitle}
          </Text>
        ) : null}
        {badges && badges.length > 0 ? (
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {badges.map((badge, index) => (
              <StatusBadge
                key={`${badge.label}-${index}`}
                theme={theme}
                layout={layout}
                label={badge.label}
                tone={badge.tone ?? "neutral"}
              />
            ))}
          </View>
        ) : null}
      </Pressable>
      {expanded ? (
        <View
          style={{
            borderTopWidth: 1,
            borderTopColor: theme.colors.border,
            backgroundColor: theme.colors.surface2,
            padding: layout.compact ? 12 : 14,
            gap: 10,
          }}
        >
          {children}
        </View>
      ) : null}
    </View>
  );
}

export function TeamsScreen({ theme, layout, navigation }: PluginScreenProps) {
  const { t } = useTranslation(messages);
  const [teamsDraft, setTeamsDraft] = useState<TeamTopology[] | null>(null);
  const [routesDraft, setRoutesDraft] = useState<HostRouteProfile | null>(null);
  const [teamIndex, setTeamIndex] = useState(0);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [topTab, setTopTab] = useState<TopTab>("teams");
  const [teamSubTab, setTeamSubTab] = useState<TeamSubTab>("overview");
  const [newTier, setNewTier] = useState("");
  const [newRoute, setNewRoute] = useState("");
  const [modelSearch, setModelSearch] = useState("");
  const [expandedTier, setExpandedTier] = useState<string | null>(null);
  const [expandedAnchor, setExpandedAnchor] = useState<number | null>(null);
  const [expandedDynamic, setExpandedDynamic] = useState<number | null>(null);
  const [expandedRoute, setExpandedRoute] = useState<string | null>(null);
  const [expandedHost, setExpandedHost] = useState<string | null>(null);
  const [containerWidth, setContainerWidth] = useState(0);
  const [orchestratorTierOpen, setOrchestratorTierOpen] = useState(false);
  const [policyEditorOpen, setPolicyEditorOpen] = useState(false);
  const [confirmAction, setConfirmAction] = useState<
    | { kind: "remove_team"; name: string }
    | { kind: "reset_teams" }
    | { kind: "remove_route"; tier: string }
    | { kind: "reset_routes" }
    | null
  >(null);
  const [assistOpen, setAssistOpen] = useState(false);
  const [assistInput, setAssistInput] = useState("");
  const [assistAgentId, setAssistAgentId] = useState<string | null>(null);
  const [assistWorkspaceId, setAssistWorkspaceId] = useState<string | null>(null);
  const [assistJobId, setAssistJobId] = useState<string | null>(null);
  const [assistJobRunning, setAssistJobRunning] = useState(false);
  const [assistSubmitting, setAssistSubmitting] = useState(false);
  const [assistTurnStatus, setAssistTurnStatus] = useState<AssistTurnStatus | null>(null);
  const [assistDrawerState, setAssistDrawerState] = useState<AssistDrawerState>("idle");
  const [assistPendingPatch, setAssistPendingPatch] = useState<AssistPendingPatch | null>(null);
  const [assistApplying, setAssistApplying] = useState(false);
  const [assistApplyError, setAssistApplyError] = useState<string | null>(null);
  const [assistActiveRecipe, setAssistActiveRecipe] = useState<AssistRecipeId | null>(null);
  const [assistMessages, setAssistMessages] = useState<
    Array<{ role: "user" | "assistant"; text: string }>
  >([]);
  const [autoSaveStatus, setAutoSaveStatus] = useState<
    { kind: "idle" | "saving" | "saved" | "invalid" | "error"; detail?: string }
  >({ kind: "idle" });

  const lastSavedTeamsJsonRef = useRef<string | null>(null);
  const lastSavedRoutesJsonRef = useRef<string | null>(null);
  const teamsRevisionRef = useRef<string | null>(null);
  const routesRevisionRef = useRef<string | null>(null);
  const saveSeqRef = useRef(0);
  const latestTeamsSaveSeqRef = useRef(0);
  const latestRoutesSaveSeqRef = useRef(0);
  const reloadSeqRef = useRef(0);
  const teamsSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const routesSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const assistPollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const assistPollSeqRef = useRef(0);
  const assistMountedRef = useRef(true);
  const assistActiveRecipeRef = useRef<AssistRecipeId | null>(null);
  const stableIdSeqRef = useRef(0);
  const teamIdsRef = useRef<string[]>([]);
  const anchorIdsRef = useRef<Record<string, string[]>>({});
  const dynamicIdsRef = useRef<Record<string, string[]>>({});

  const nextStableId = (prefix: string) => `${prefix}-${++stableIdSeqRef.current}`;

  const resetStableIds = (list: readonly TeamTopology[]) => {
    const anchors: Record<string, string[]> = {};
    const dynamic: Record<string, string[]> = {};
    const teamIds = list.map((item) => {
      const teamId = nextStableId("team");
      anchors[teamId] = item.anchors.map(() => nextStableId("anchor"));
      dynamic[teamId] = item.dynamicRoles.map(() => nextStableId("dynamic"));
      return teamId;
    });
    teamIdsRef.current = teamIds;
    anchorIdsRef.current = anchors;
    dynamicIdsRef.current = dynamic;
  };

  const ensureTeamIds = (list: readonly TeamTopology[]): string[] => {
    if (teamIdsRef.current.length !== list.length) resetStableIds(list);
    return teamIdsRef.current;
  };

  const anchorIdsFor = (teamId: string | null, count: number): string[] => {
    const key = teamId ?? "team-fallback";
    let ids = anchorIdsRef.current[key];
    if (!ids) {
      ids = [];
      anchorIdsRef.current[key] = ids;
    }
    while (ids.length < count) ids.push(nextStableId("anchor"));
    if (ids.length > count) ids.splice(count, ids.length - count);
    return ids;
  };

  const dynamicIdsFor = (teamId: string | null, count: number): string[] => {
    const key = teamId ?? "team-fallback";
    let ids = dynamicIdsRef.current[key];
    if (!ids) {
      ids = [];
      dynamicIdsRef.current[key] = ids;
    }
    while (ids.length < count) ids.push(nextStableId("dynamic"));
    if (ids.length > count) ids.splice(count, ids.length - count);
    return ids;
  };

  const cancelPendingSaves = () => {
    if (teamsSaveTimerRef.current !== null) {
      clearTimeout(teamsSaveTimerRef.current);
      teamsSaveTimerRef.current = null;
    }
    if (routesSaveTimerRef.current !== null) {
      clearTimeout(routesSaveTimerRef.current);
      routesSaveTimerRef.current = null;
    }
  };

  const stopAssistPolling = () => {
    assistPollSeqRef.current += 1;
    if (assistPollTimerRef.current !== null) {
      clearTimeout(assistPollTimerRef.current);
      assistPollTimerRef.current = null;
    }
    setAssistSubmitting(false);
    setAssistJobRunning(false);
    setAssistJobId(null);
  };

  useEffect(() => {
    assistMountedRef.current = true;
    return () => {
      assistMountedRef.current = false;
      assistPollSeqRef.current += 1;
      if (assistPollTimerRef.current !== null) {
        clearTimeout(assistPollTimerRef.current);
        assistPollTimerRef.current = null;
      }
    };
  }, []);

  const notify = (ok: boolean, text: string) => setFeedback({ ok, text });
  const queryClient = useQueryClient();

  const readTeams = useRpc(orchTeamsReadRpc);
  const saveTeamsRpc = useRpc(orchTeamsSaveRpc);
  const assistTeamsRpc = useRpc(orchTeamsAssistRpc);
  const assistStatusRpc = useRpc(orchTeamsAssistStatusRpc);
  const assistApplyRpc = useRpc(orchTeamsAssistApplyRpc);
  const readRoutes = useRpc(orchRoutesReadRpc);
  const saveRoutesRpc = useRpc(orchRoutesSaveRpc);
  const readCatalog = useRpc(orchCatalogRpc);
  const teamsQuery = useQuery({ queryKey: teamsKey(), queryFn: () => readTeams({}) });
  const routesQuery = useQuery({ queryKey: routesKey(), queryFn: () => readRoutes({}) });
  const catalogQuery = useQuery({ queryKey: catalogKey(), queryFn: () => readCatalog({ refresh: true }) });

  const applyAssistResult = (result: OrchTeamsAssistOutput) => {
    const rawTurnStatus = result.turnStatus ?? result.status;
    const turnStatus: AssistTurnStatus =
      rawTurnStatus === "completed" ||
      rawTurnStatus === "failed" ||
      rawTurnStatus === "canceled" ||
      rawTurnStatus === "timeout"
        ? rawTurnStatus
        : "failed";
    setAssistTurnStatus(turnStatus);
    if (result.agentId) setAssistAgentId(result.agentId);
    if (result.workspaceId) setAssistWorkspaceId(result.workspaceId);
    const reply = (result.reply ?? result.error ?? "").trim();
    const statusLabel = t(ASSIST_TURN_STATUS_KEYS[turnStatus]);
    const replyPart = reply
      ? t("assist.replySep", { reply })
      : t("teams.designerEmptyReply");

    // Patch mode: NEVER auto-overwrite teamsDraft or routesDraft before explicit Apply.
    // Always render deterministic assistant status bubbles via localized i18n keys.
    if (result.mode === "patch") {
      const diffSummary = result.diffSummary ?? [];
      const validation: DryRunValidation = result.validation ?? {
        ok: result.requiresApply === true && turnStatus === "completed",
        errors: result.error ? [result.error] : [],
        warnings: [],
        attempts: 1,
      };
      const requiresApply = Boolean(result.requiresApply);
      const activeRecipeId = assistActiveRecipeRef.current;
      let messageText: string;
      if (turnStatus !== "completed") {
        messageText = t("teams.designerTurn", {
          status: statusLabel,
          reply: result.error?.trim()
            ? t("assist.replySep", { reply: result.error.trim() })
            : "",
        });
      } else if (validation.ok && requiresApply) {
        if (activeRecipeId) {
          const recipeMeta = ASSIST_RECIPES.find((item) => item.id === activeRecipeId);
          const recipeLabel = recipeMeta ? t(recipeMeta.labelKey) : activeRecipeId;
          messageText = t("assist.recipePreviewMsg", {
            recipe: recipeLabel,
            count: diffSummary.length,
          });
        } else {
          messageText = t("assist.patchPreviewMsg", {
            count: diffSummary.length,
          });
        }
      } else {
        messageText = t("assist.patchBlockedMsg", {
          count: validation.errors.length,
        });
      }
      setAssistMessages((prev) => [...prev, { role: "assistant", text: messageText }]);
      setAssistApplyError(null);
      setAssistPendingPatch({
        jobId: result.jobId,
        mode: "patch",
        diffSummary,
        validation,
        requiresApply,
        teamsRevision:
          typeof result.teamsRevision === "string" && result.teamsRevision.length > 0
            ? result.teamsRevision
            : teamsRevisionRef.current,
        routesRevision:
          typeof result.routesRevision === "string" && result.routesRevision.length > 0
            ? result.routesRevision
            : routesRevisionRef.current,
        ...(activeRecipeId ? { recipeId: activeRecipeId } : {}),
      });
      if (validation.ok && requiresApply && turnStatus === "completed") {
        setAssistDrawerState("preview_valid");
        notify(true, t("assist.previewReadyBanner", { count: diffSummary.length }));
      } else {
        setAssistDrawerState("preview_blocked");
        notify(false, t("assist.previewBlockedBanner"));
      }
      return;
    }

    const messageText =
      turnStatus === "completed"
        ? reply || t("teams.designerNoReply")
        : t("teams.designerTurn", { status: statusLabel, reply: replyPart });
    setAssistMessages((prev) => [...prev, { role: "assistant", text: messageText }]);

    // Legacy full mode: preserve direct save sync path.
    cancelPendingSaves();
    const invalidateToken = ++saveSeqRef.current;
    latestTeamsSaveSeqRef.current = invalidateToken;
    latestRoutesSaveSeqRef.current = invalidateToken;
    setAssistPendingPatch(null);
    setAssistApplyError(null);
    if (result.updated && result.teams && result.profile) {
      lastSavedTeamsJsonRef.current = JSON.stringify(result.teams);
      lastSavedRoutesJsonRef.current = JSON.stringify(result.profile);
      resetStableIds(result.teams);
      setTeamsDraft(result.teams);
      setRoutesDraft(result.profile);
      setAutoSaveStatus({ kind: "saved" });
    }
    setAssistDrawerState(turnStatus === "completed" ? "legacy_completed" : "error");
    if (turnStatus === "completed") {
      notify(true, result.updated ? t("assist.updatedBanner") : t("teams.designerDone"));
    } else {
      notify(false, t("assist.designerTurnShort", { status: statusLabel, reply: reply ? t("assist.replySep", { reply }) : "" }));
    }
    void Promise.all([teamsQuery.refetch(), routesQuery.refetch()])
      .then(([teamsRead, routesRead]) => {
        if (teamsRead.data) teamsRevisionRef.current = teamsRead.data.revision;
        if (routesRead.data) routesRevisionRef.current = routesRead.data.revision;
      })
      .catch(() => undefined);
    void catalogQuery.refetch();
  };

  const pollAssistJob = (jobId: string, seq: number, consecutiveErrors = 0) => {
    assistPollTimerRef.current = setTimeout(() => {
      assistPollTimerRef.current = null;
      if (!assistMountedRef.current || assistPollSeqRef.current !== seq) return;
      void assistStatusRpc({ jobId })
        .then((statusResult) => {
          if (!assistMountedRef.current || assistPollSeqRef.current !== seq) return;
          if (statusResult.agentId) setAssistAgentId(statusResult.agentId);
          if (statusResult.workspaceId) setAssistWorkspaceId(statusResult.workspaceId);
          if (statusResult.status === "running") {
            pollAssistJob(jobId, seq, 0);
            return;
          }
          setAssistJobRunning(false);
          setAssistJobId(null);
          applyAssistResult(statusResult);
        })
        .catch((error) => {
          if (!assistMountedRef.current || assistPollSeqRef.current !== seq) return;
          const nextErrors = consecutiveErrors + 1;
          if (nextErrors < ASSIST_POLL_MAX_ERRORS) {
            pollAssistJob(jobId, seq, nextErrors);
            return;
          }
          const msg = errText(error);
          setAssistJobRunning(false);
          setAssistJobId(null);
          setAssistTurnStatus("failed");
          setAssistDrawerState("error");
          setAssistMessages((prev) => [
            ...prev,
            { role: "assistant", text: t("assist.pollFailed", { error: msg }) },
          ]);
          notify(false, msg);
        });
    }, ASSIST_POLL_INTERVAL_MS);
  };

  const assistTeams = useMutation({
    mutationFn: ({
      requestSeq: _requestSeq,
      ...payload
    }: {
      requestSeq: number;
      message?: string;
      mode?: "patch" | "full";
      recipeId?: AssistRecipeId;
      teamsRevision?: string | null;
      routesRevision?: string | null;
      agentId?: string;
      workspaceId?: string;
      teamName?: string;
      async?: boolean;
    }) => assistTeamsRpc(payload),
    onSuccess: (result, variables) => {
      if (!assistMountedRef.current || assistPollSeqRef.current !== variables.requestSeq) return;
      if (assistPollTimerRef.current !== null) {
        clearTimeout(assistPollTimerRef.current);
        assistPollTimerRef.current = null;
      }
      setAssistSubmitting(false);
      if (result.agentId) setAssistAgentId(result.agentId);
      if (result.workspaceId) setAssistWorkspaceId(result.workspaceId);
      if (result.status === "running") {
        setAssistJobId(result.jobId);
        setAssistJobRunning(true);
        setAssistDrawerState("polling");
        pollAssistJob(result.jobId, variables.requestSeq, 0);
        return;
      }
      setAssistJobId(null);
      setAssistJobRunning(false);
      applyAssistResult(result);
    },
    onError: (error, variables) => {
      if (!assistMountedRef.current || assistPollSeqRef.current !== variables.requestSeq) return;
      if (assistPollTimerRef.current !== null) {
        clearTimeout(assistPollTimerRef.current);
        assistPollTimerRef.current = null;
      }
      setAssistSubmitting(false);
      setAssistJobId(null);
      setAssistJobRunning(false);
      const msg = errText(error);
      setAssistTurnStatus("failed");
      setAssistDrawerState("error");
      setAssistMessages((prev) => [
        ...prev,
        { role: "assistant", text: t("teams.designerFailed", { error: msg }) },
      ]);
      notify(false, msg);
    },
  });

  const applyAssistMutation = useMutation({
    mutationFn: (payload: {
      jobId: string;
      teamsRevision?: string | null;
      routesRevision?: string | null;
    }) => assistApplyRpc(payload),
    onSuccess: (applied) => {
      if (!assistMountedRef.current) return;
      // Strict RFC §3.5 race-free order against the 500ms debounced auto-save:
      // 1. Cancel pending timers and bump saveSeqRef
      cancelPendingSaves();
      const invalidateToken = ++saveSeqRef.current;
      latestTeamsSaveSeqRef.current = invalidateToken;
      latestRoutesSaveSeqRef.current = invalidateToken;
      // 2. Synchronously write lastSaved*JsonRef and *RevisionRef
      lastSavedTeamsJsonRef.current = JSON.stringify(applied.teams);
      lastSavedRoutesJsonRef.current = JSON.stringify(applied.profile);
      teamsRevisionRef.current = applied.teamsRevision;
      routesRevisionRef.current = applied.routesRevision;
      // 3. Apply drafts and reset stable IDs
      resetStableIds(applied.teams);
      setTeamsDraft(applied.teams);
      setRoutesDraft(applied.profile);
      setTeamIndex((index) => Math.min(index, Math.max(0, applied.teams.length - 1)));
      setAutoSaveStatus({ kind: "saved" });
      setAssistApplying(false);
      setAssistApplyError(null);
      setAssistPendingPatch(null);
      assistActiveRecipeRef.current = null;
      setAssistActiveRecipe(null);
      setAssistDrawerState("applied");
      notify(true, t("assist.appliedBanner"));
      // 4. Invalidate queries so caches refresh after local refs are updated
      void queryClient.invalidateQueries({ queryKey: teamsKey() });
      void queryClient.invalidateQueries({ queryKey: routesKey() });
      void queryClient.invalidateQueries({ queryKey: catalogKey() });
    },
    onError: (error) => {
      if (!assistMountedRef.current) return;
      const msg = errText(error);
      setAssistApplying(false);
      setAssistApplyError(msg);
      setAssistDrawerState("preview_valid");
      notify(false, t("assist.applyFailed", { error: msg }));
    },
  });

  useEffect(() => {
    const data = teamsQuery.data;
    if (!data) return;
    if (lastSavedTeamsJsonRef.current === null) {
      lastSavedTeamsJsonRef.current = JSON.stringify(data.teams);
      teamsRevisionRef.current = data.revision;
      resetStableIds(data.teams);
      setTeamsDraft(data.teams);
      setTeamIndex((index) => Math.min(index, Math.max(0, data.teams.length - 1)));
    }
  }, [teamsQuery.data]);

  useEffect(() => {
    const data = routesQuery.data;
    if (!data) return;
    if (lastSavedRoutesJsonRef.current === null) {
      lastSavedRoutesJsonRef.current = JSON.stringify(data.profile);
      routesRevisionRef.current = data.revision;
      setRoutesDraft(data.profile);
    }
  }, [routesQuery.data]);

  useEffect(() => {
    setModelSearch("");
  }, [topTab, teamSubTab, expandedTier, expandedRoute]);

  // Debounced auto-save for logical teams whenever draft is valid
  useEffect(() => {
    if (!teamsDraft || lastSavedTeamsJsonRef.current === null) return;
    const raw = JSON.stringify(teamsDraft);
    if (raw === lastSavedTeamsJsonRef.current) return;
    const parsed = TeamTopologySchema.array().safeParse(teamsDraft);
    if (!parsed.success) {
      setAutoSaveStatus({ kind: "invalid", detail: t("teams.teamsIncomplete", { detail: issuesText(parsed.error) }) });
      return;
    }
    const seq = ++saveSeqRef.current;
    latestTeamsSaveSeqRef.current = seq;
    setAutoSaveStatus({ kind: "saving" });
    let cancelled = false;
    const timer = setTimeout(() => {
      teamsSaveTimerRef.current = null;
      void saveTeamsRpc({ teams: parsed.data, revision: teamsRevisionRef.current })
        .then((result) => {
          if (cancelled || latestTeamsSaveSeqRef.current !== seq) return;
          if (!result.saved) {
            setAutoSaveStatus({ kind: "error", detail: t("teams.revisionConflict") });
            return;
          }
          lastSavedTeamsJsonRef.current = raw;
          if (typeof result.revision === "string" && result.revision.length > 0) {
            teamsRevisionRef.current = result.revision;
          }
          setAutoSaveStatus({ kind: "saved" });
          void queryClient.invalidateQueries({ queryKey: teamsKey() });
          void queryClient.invalidateQueries({ queryKey: routesKey() });
          void queryClient.invalidateQueries({ queryKey: catalogKey() });
        })
        .catch((error) => {
          if (cancelled || latestTeamsSaveSeqRef.current !== seq) return;
          setAutoSaveStatus({ kind: "error", detail: errText(error) });
        });
    }, 500);
    teamsSaveTimerRef.current = timer;
    return () => {
      cancelled = true;
      clearTimeout(timer);
      if (teamsSaveTimerRef.current === timer) teamsSaveTimerRef.current = null;
    };
  }, [teamsDraft, saveTeamsRpc, queryClient]);

  // Debounced auto-save for host routes whenever draft is valid
  useEffect(() => {
    if (!routesDraft || lastSavedRoutesJsonRef.current === null) return;
    const raw = JSON.stringify(routesDraft);
    if (raw === lastSavedRoutesJsonRef.current) return;
    const parsed = HostRouteProfileSchema.safeParse(routesDraft);
    if (!parsed.success) {
      setAutoSaveStatus({ kind: "invalid", detail: t("teams.routesIncomplete", { detail: issuesText(parsed.error) }) });
      return;
    }
    const seq = ++saveSeqRef.current;
    latestRoutesSaveSeqRef.current = seq;
    setAutoSaveStatus({ kind: "saving" });
    let cancelled = false;
    const timer = setTimeout(() => {
      routesSaveTimerRef.current = null;
      void saveRoutesRpc({ profile: parsed.data, revision: routesRevisionRef.current })
        .then((result) => {
          if (cancelled || latestRoutesSaveSeqRef.current !== seq) return;
          if (!result.saved) {
            setAutoSaveStatus({ kind: "error", detail: t("teams.revisionConflict") });
            return;
          }
          lastSavedRoutesJsonRef.current = raw;
          if (typeof result.revision === "string" && result.revision.length > 0) {
            routesRevisionRef.current = result.revision;
          }
          setAutoSaveStatus({ kind: "saved" });
          void queryClient.invalidateQueries({ queryKey: teamsKey() });
          void queryClient.invalidateQueries({ queryKey: routesKey() });
          void queryClient.invalidateQueries({ queryKey: catalogKey() });
        })
        .catch((error) => {
          if (cancelled || latestRoutesSaveSeqRef.current !== seq) return;
          setAutoSaveStatus({ kind: "error", detail: errText(error) });
        });
    }, 500);
    routesSaveTimerRef.current = timer;
    return () => {
      cancelled = true;
      clearTimeout(timer);
      if (routesSaveTimerRef.current === timer) routesSaveTimerRef.current = null;
    };
  }, [routesDraft, saveRoutesRpc, queryClient]);

  const teams = teamsDraft ?? [];
  const teamPosition = teams.length ? Math.min(teamIndex, teams.length - 1) : 0;
  const teamIds = ensureTeamIds(teams);
  const team = teams[teamPosition] ?? null;
  const currentTeamId = teamIds[teamPosition] ?? null;
  const anchorStableIds = anchorIdsFor(currentTeamId, team?.anchors.length ?? 0);
  const dynamicStableIds = dynamicIdsFor(currentTeamId, team?.dynamicRoles.length ?? 0);
  const tierKeys = team ? Object.keys(team.tiers) : [];
  const allTeamTierKeys = [...new Set(teams.flatMap((item) => Object.keys(item.tiers)))];
  const profile = routesDraft;
  const routeEntries = profile ? Object.entries(profile.tiers) : [];
  const catalog = catalogQuery.data;
  const workspaces = catalog?.workspaces ?? [];
  const selectedWorkspaceId = assistWorkspaceId ?? workspaces[0]?.id ?? null;
  const workspaceOptions: ChoiceOption<string>[] = workspaces.map((workspace) => ({
    value: workspace.id,
    label: workspace.title?.trim() || workspace.name?.trim() || workspace.directory,
  }));
  if (selectedWorkspaceId && !workspaces.some((workspace) => workspace.id === selectedWorkspaceId)) {
    workspaceOptions.unshift({ value: selectedWorkspaceId, label: selectedWorkspaceId });
  }
  const assistBadges: Array<{ label: string; tone?: BadgeTone }> = [];
  if (assistMessages.length > 0) {
    assistBadges.push({ label: t("assist.messageCount", { count: assistMessages.length }), tone: "info" });
  }
  if (assistJobRunning || assistSubmitting) {
    assistBadges.push({
      label: assistJobId ? `${t("assist.running")} (${assistJobId.slice(-6)})` : t("assist.running"),
      tone: "info",
    });
  } else if (assistDrawerState === "preview_valid") {
    assistBadges.push({ label: t("assist.statusPreviewValid"), tone: "info" });
  } else if (assistDrawerState === "preview_blocked") {
    assistBadges.push({ label: t("assist.statusPreviewBlocked"), tone: "danger" });
  } else if (assistDrawerState === "applied") {
    assistBadges.push({ label: t("assist.statusApplied"), tone: "success" });
  } else if (assistDrawerState === "discarded") {
    assistBadges.push({ label: t("assist.statusDiscarded"), tone: "neutral" });
  } else if (assistTurnStatus) {
    assistBadges.push({
      label: t("assist.designerStatusBadge", { status: t(ASSIST_TURN_STATUS_KEYS[assistTurnStatus]) }),
      tone: ASSIST_TURN_STATUS_TONES[assistTurnStatus],
    });
  }

  const hostLabels = new Map<string, string>();
  for (const h of catalog?.hosts ?? []) {
    hostLabels.set(h.hostId, h.label);
  }

  const tierModelHint = (
    tierKey: string,
    targetProfile: HostRouteProfile | null,
    labels: ReadonlyMap<string, string>,
    isOptional?: boolean,
  ): string => {
    if (tierKey === FOLLOW_SESSION_TIER) return t("teams.modelFollowSession");
    const route = targetProfile?.tiers[tierKey];
    if (!route) return isOptional ? t("teams.unboundOptional") : t("teams.unbound");
    const model = route.primary.model ? shortModelName(route.primary.model) : t("teams.unsetModel");
    const hostSuffix =
      route.host && route.host !== "local"
        ? ` @${labels.get(route.host) ?? route.host}`
        : "";
    return `${model}${hostSuffix}`;
  };

  const formatTierWithModel = (
    tierKey: string,
    targetProfile: HostRouteProfile | null,
    labels: ReadonlyMap<string, string>,
    isOptional?: boolean,
  ): string => {
    if (tierKey === FOLLOW_SESSION_TIER) return t("teams.followSession");
    const hint = tierModelHint(tierKey, targetProfile, labels, isOptional);
    return `${tierKey} (${hint})`;
  };

  // Separate missing routes into required vs optional specialist tiers
  const missingRequiredRoutes: string[] = [];
  const missingOptionalRoutes: string[] = [];
  if (profile) {
    const seen = new Set<string>();
    for (const item of teams) {
      for (const [key, spec] of Object.entries(item.tiers)) {
        if (seen.has(key) || profile.tiers[key]) continue;
        seen.add(key);
        if (spec.optional) missingOptionalRoutes.push(key);
        else missingRequiredRoutes.push(key);
      }
    }
  }

  // Combined list of all known host IDs (catalog + configured policies)
  const hostIds = [
    ...new Set([
      ...(catalog?.hosts.map((h) => h.hostId) ?? []),
      ...Object.keys(profile?.hosts ?? {}),
      "local",
    ]),
  ];

  const chipRow: ViewStyle = { flexDirection: "row", flexWrap: "wrap", gap: 8, alignItems: "center" };
  const textSmall = {
    color: resolveReadableTextOnSurface(theme.colors.foregroundMuted, theme.colors.surface2, {
      fallback: theme.colors.foreground,
    }),
    fontSize: fs(theme, "sm"),
    lineHeight: Math.round(fs(theme, "sm") * 1.4),
  };

  const problems = (tierKey: string, route: TierRouteSpec): string[] => {
    const issues: string[] = [];
    const hostPolicy = profile?.hosts?.[route.host];
    if (hostPolicy) {
      const allowed = hostPolicy.allowedTiers;
      if (
        (hostPolicy.role === "worker-only" && (!allowed || allowed.length === 0)) ||
        (allowed !== undefined && !allowed.includes(tierKey))
      ) {
        issues.push(
          t("teams.issueHostDisallowed", {
            host: hostLabels.get(route.host) ?? route.host,
            role: hostPolicy.role,
            tier: tierKey,
          }),
        );
      }
    }
    const check = (endpoint: RouteEndpoint, label: string) => {
      if (!endpoint.provider || !endpoint.model) {
        issues.push(t("teams.issueEmptyEndpoint", { label }));
        return;
      }
      if (!catalog) return;
      const provider = catalog.providers.find((item) => item.hostId === route.host && item.provider === endpoint.provider);
      if (!provider) {
        issues.push(
          t("teams.issueProviderMissing", {
            label,
            provider: endpoint.provider,
            host: hostLabels.get(route.host) ?? route.host,
          }),
        );
        return;
      }
      if (!provider.ready) issues.push(t("teams.issueProviderNotReady", { label, provider: endpoint.provider }));
      if (provider.models.length > 0 && !provider.models.some((model) => model.id === endpoint.model)) {
        issues.push(t("teams.issueModelMissing", { label, model: endpoint.model }));
      }
    };
    const host = catalog?.hosts.find((item) => item.hostId === route.host);
    if (!route.host) issues.push(t("teams.issueHostEmpty"));
    else if (catalog && !host) issues.push(t("teams.issueHostMissing", { host: route.host }));
    else if (host && !host.online) issues.push(t("teams.issueHostOffline", { host: host.label }));
    if (route.maxConcurrency <= 0) issues.push(t("teams.issueMaxConcurrency"));
    if (route.fallback.some((fallback) => fallback.on.length === 0)) issues.push(t("teams.issueFallbackOnEmpty"));
    check(route.primary, t("teams.endpointPrimary"));
    route.fallback.forEach((fallback, index) =>
      check(fallback, t("teams.endpointFallback", { index: index + 1 })),
    );
    return issues;
  };

  const patchTeam = (mutate: (current: TeamTopology) => TeamTopology) =>
    setTeamsDraft((previous) => {
      if (!previous?.length) return previous;
      const position = Math.min(teamPosition, previous.length - 1);
      return previous.map((item, index) => (index === position ? mutate(item) : item));
    });

  const patchTier = (key: string, mutate: (tier: TeamTopology["tiers"][string]) => TeamTopology["tiers"][string]) =>
    patchTeam((current) => {
      const tier = current.tiers[key];
      return tier ? { ...current, tiers: { ...current.tiers, [key]: mutate(tier) } } : current;
    });

  const patchAnchor = (index: number, patch: Partial<AnchorRoleSpec>) =>
    patchTeam((current) => ({
      ...current,
      anchors: current.anchors.map((anchor, at) => (at === index ? { ...anchor, ...patch } : anchor)),
    }));

  const patchDynamic = (index: number, patch: Partial<DynamicRoleTemplate>) =>
    patchTeam((current) => ({
      ...current,
      dynamicRoles: current.dynamicRoles.map((role, at) => (at === index ? { ...role, ...patch } : role)),
    }));

  const buildDefaultRoutesProfile = (): HostRouteProfile =>
    catalog
      ? adaptDefaultRouteProfileToHosts(
          DEFAULT_HOST_ROUTE_PROFILE,
          mergeCatalogHostsWithProviders(catalog.hosts, catalog.providers),
        )
      : DEFAULT_HOST_ROUTE_PROFILE;

  const patchRoute = (key: string, mutate: (route: TierRouteSpec) => TierRouteSpec) =>
    setRoutesDraft((previous) => {
      const current = previous?.tiers[key];
      return previous && current ? { ...previous, tiers: { ...previous.tiers, [key]: mutate(current) } } : previous;
    });

  /**
   * Upsert a tier's route directly from the Capability Tiers tab so users can
   * pick or type a host/provider/model without switching tabs.
   */
  const upsertTierRoute = (key: string, mutate: (route: TierRouteSpec) => TierRouteSpec) => {
    setRoutesDraft((previous) => {
      const baseProfile = previous ?? DEFAULT_HOST_ROUTE_PROFILE;
      const existing = baseProfile.tiers[key] ?? buildDefaultRouteForTier(key);
      const updated = mutate(existing);
      const nextHosts = { ...baseProfile.hosts };
      if (updated.host !== "local") {
        const hostPolicy = nextHosts[updated.host];
        if (!hostPolicy) {
          const catalogHost = catalog?.hosts.find((h) => h.hostId === updated.host);
          nextHosts[updated.host] = {
            role: "worker-only",
            allowedTiers: [key],
            capabilities: catalogHost?.capabilities ?? updated.capabilities,
            maxTotalConcurrency: 1,
          };
        } else if (hostPolicy.allowedTiers && !hostPolicy.allowedTiers.includes(key)) {
          nextHosts[updated.host] = {
            ...hostPolicy,
            allowedTiers: [...hostPolicy.allowedTiers, key],
          };
        }
      }
      return {
        ...baseProfile,
        hosts: nextHosts,
        tiers: { ...baseProfile.tiers, [key]: updated },
      };
    });
  };

  const patchHostPolicy = (hostId: string, mutate: (policy: HostPolicySpec) => HostPolicySpec) =>
    setRoutesDraft((previous) => {
      if (!previous) return previous;
      const catalogHost = catalog?.hosts.find((h) => h.hostId === hostId);
      const current: HostPolicySpec = previous.hosts?.[hostId] ?? {
        role: hostId === "local" ? "coordinator" : "worker-only",
        allowedTiers: hostId === "local" ? undefined : [],
        capabilities: catalogHost?.capabilities ?? [],
      };
      return {
        ...previous,
        hosts: {
          ...previous.hosts,
          [hostId]: mutate(current),
        },
      };
    });

  const addTier = () => {
    const key = newTier.trim();
    if (!team) return;
    if (!key || team.tiers[key]) {
      notify(false, !key ? t("teams.tierNamePrompt") : t("teams.tierExists", { name: key }));
      return;
    }
    patchTeam((current) => ({
      ...current,
      tiers: {
        ...current.tiers,
        [key]: { summary: "", forbid: [], requiredCapabilities: [], optional: false },
      },
    }));
    setExpandedTier(key);
    setNewTier("");
    notify(true, t("teams.tierAdded", { name: key }));
  };

  const addAnchor = () => {
    if (!team) return;
    const nextIndex = team.anchors.length;
    if (currentTeamId) {
      const ids = anchorIdsRef.current[currentTeamId] ?? [];
      ids.push(nextStableId("anchor"));
      anchorIdsRef.current[currentTeamId] = ids;
    }
    patchTeam((current) => {
      let idx = current.anchors.length + 1;
      while (current.anchors.some((anchor) => anchor.role === `anchor-${idx}`)) idx += 1;
      return {
        ...current,
        anchors: [
          ...current.anchors,
          {
            role: `anchor-${idx}`,
            tier: Object.keys(current.tiers)[0] ?? "core-builder",
            singleton: true,
            isolation: "worktree",
            toolPolicy: "read-only",
            instructions: "",
          },
        ],
      };
    });
    setExpandedAnchor(nextIndex);
  };

  const addDynamic = () => {
    if (!team) return;
    const nextIndex = team.dynamicRoles.length;
    if (currentTeamId) {
      const ids = dynamicIdsRef.current[currentTeamId] ?? [];
      ids.push(nextStableId("dynamic"));
      dynamicIdsRef.current[currentTeamId] = ids;
    }
    patchTeam((current) => {
      let idx = current.dynamicRoles.length + 1;
      while (current.dynamicRoles.some((role) => role.pattern === `role-${idx}-*`)) idx += 1;
      return {
        ...current,
        dynamicRoles: [
          ...current.dynamicRoles,
          {
            pattern: `role-${idx}-*`,
            tier: Object.keys(current.tiers)[0] ?? "fast-coder",
            upgradeTiers: [],
            isolation: "worktree",
            toolPolicy: "scoped-writer",
            maxInstances: 2,
            instructions: "",
          },
        ],
      };
    });
    setExpandedDynamic(nextIndex);
  };

  const addTeamQuick = () => {
    let idx = teams.length + 1;
    let name = `team-${idx}`;
    while (
      teams.some((item) => item.name === name || teamKey(item) === name)
    ) {
      idx += 1;
      name = `team-${idx}`;
    }
    const template = team ?? DEFAULT_LOGICAL_TEAMS[0];
    if (!template) return;
    const next: TeamTopology = { ...template, name, description: t("teams.clonedDesc", { name: template.name }) };
    if (next.id !== undefined) delete next.id;
    const newTeamId = nextStableId("team");
    teamIdsRef.current = [...teamIdsRef.current, newTeamId];
    anchorIdsRef.current[newTeamId] = next.anchors.map(() => nextStableId("anchor"));
    dynamicIdsRef.current[newTeamId] = next.dynamicRoles.map(() => nextStableId("dynamic"));
    setTeamsDraft((previous) => (previous ? [...previous, next] : [next]));
    setTopTab("teams");
    setTeamIndex(teams.length);
    setTeamSubTab("overview");
    setExpandedTier(null);
    setExpandedAnchor(null);
    setExpandedDynamic(null);
  };

  const removeTeam = () => {
    if (!team || teams.length <= 1) return;
    const removedTeamId = teamIdsRef.current[teamPosition];
    teamIdsRef.current = teamIdsRef.current.filter((_, index) => index !== teamPosition);
    if (removedTeamId) {
      delete anchorIdsRef.current[removedTeamId];
      delete dynamicIdsRef.current[removedTeamId];
    }
    setTeamsDraft((previous) => (previous ? previous.filter((_, index) => index !== teamPosition) : previous));
    setTeamIndex(Math.max(0, Math.min(teamPosition, teams.length - 2)));
    setExpandedTier(null);
    setExpandedAnchor(null);
    setExpandedDynamic(null);
  };

  const buildDefaultRouteForTier = (key: string): TierRouteSpec => {
    const isWindowsTier = key.toLowerCase().includes("windows") || key.toLowerCase().includes("cua");
    const winHost = isWindowsTier
      ? catalog?.hosts.find((h) => h.os === "windows" && h.online) ??
        catalog?.hosts.find((h) => h.os === "windows")
      : undefined;
    const targetHostId = winHost?.hostId ?? "local";
    const hostProviders = catalog?.providers.filter((p) => p.hostId === targetHostId && p.ready) ?? [];
    const chosenProvider =
      (isWindowsTier
        ? hostProviders.find((p) => p.provider === "deepseek-harness-native")
        : undefined) ?? hostProviders[0];
    const chosenModel =
      (isWindowsTier
        ? chosenProvider?.models.find((m) => m.id.includes("deepseek-v4.1-flash"))?.id
        : undefined) ??
      chosenProvider?.models[0]?.id ??
      "";
    return {
      host: targetHostId,
      os: winHost?.os ?? "linux",
      capabilities: winHost ? [...new Set(["windows", "gui", ...winHost.capabilities])] : [],
      transportMode: targetHostId === "local" ? "direct-mcp" : "proxy-relay",
      primary: {
        provider: chosenProvider?.provider ?? "",
        model: chosenModel,
      },
      fallback: [],
      maxConcurrency: isWindowsTier ? 1 : 4,
    };
  };

  const addRouteTier = (customKey?: string) => {
    const key = (customKey ?? newRoute).trim();
    if (!profile) return;
    if (!key || profile.tiers[key]) {
      notify(false, !key ? t("teams.routeTierNamePrompt") : t("teams.routeTierExists", { name: key }));
      return;
    }
    const route = buildDefaultRouteForTier(key);
    const nextHosts = { ...profile.hosts };
    // If auto-binding to a remote host, automatically declare it worker-only with this tier whitelisted
    if (route.host !== "local") {
      const existing = nextHosts[route.host];
      if (!existing) {
        nextHosts[route.host] = {
          role: "worker-only",
          allowedTiers: [key],
          capabilities: route.capabilities,
          maxTotalConcurrency: 1,
        };
      } else if (existing.allowedTiers && !existing.allowedTiers.includes(key)) {
        nextHosts[route.host] = {
          ...existing,
          allowedTiers: [...existing.allowedTiers, key],
        };
      }
    }
    setRoutesDraft({
      ...profile,
      hosts: nextHosts,
      tiers: { ...profile.tiers, [key]: route },
    });
    setExpandedRoute(key);
    if (!customKey) setNewRoute("");
    notify(true, t("teams.routeTierAdded", { name: key }));
  };

  const addAllMissingRequiredRoutes = () => {
    if (!profile || missingRequiredRoutes.length === 0) return;
    const added: Record<string, TierRouteSpec> = {};
    const nextHosts = { ...profile.hosts };
    for (const key of missingRequiredRoutes) {
      const route = buildDefaultRouteForTier(key);
      added[key] = route;
      if (route.host !== "local") {
        const existing = nextHosts[route.host];
        if (!existing) {
          nextHosts[route.host] = {
            role: "worker-only",
            allowedTiers: [key],
            capabilities: route.capabilities,
            maxTotalConcurrency: 1,
          };
        } else if (existing.allowedTiers && !existing.allowedTiers.includes(key)) {
          nextHosts[route.host] = {
            ...existing,
            allowedTiers: [...existing.allowedTiers, key],
          };
        }
      }
    }
    setRoutesDraft({ ...profile, hosts: nextHosts, tiers: { ...profile.tiers, ...added } });
    setExpandedRoute(missingRequiredRoutes[0] ?? null);
    notify(true, t("teams.missingRoutesAdded", { count: missingRequiredRoutes.length }));
  };

  const reloadAll = () => {
    const reloadSeq = ++reloadSeqRef.current;
    const invalidateToken = ++saveSeqRef.current;
    latestTeamsSaveSeqRef.current = invalidateToken;
    latestRoutesSaveSeqRef.current = invalidateToken;
    cancelPendingSaves();
    const previousTeamsSaved = lastSavedTeamsJsonRef.current;
    const previousRoutesSaved = lastSavedRoutesJsonRef.current;
    const previousTeamsRevision = teamsRevisionRef.current;
    const previousRoutesRevision = routesRevisionRef.current;
    lastSavedTeamsJsonRef.current = null;
    lastSavedRoutesJsonRef.current = null;
    teamsRevisionRef.current = null;
    routesRevisionRef.current = null;
    setAutoSaveStatus({ kind: "idle" });
    void Promise.all([teamsQuery.refetch(), routesQuery.refetch()])
      .then(([teamsRead, routesRead]) => {
        if (reloadSeq !== reloadSeqRef.current) return;
        const teamsData = teamsRead.data ?? teamsQuery.data;
        if (teamsData) {
          lastSavedTeamsJsonRef.current = JSON.stringify(teamsData.teams);
          teamsRevisionRef.current = teamsData.revision;
          resetStableIds(teamsData.teams);
          setTeamsDraft(teamsData.teams);
          setTeamIndex((index) => Math.min(index, Math.max(0, teamsData.teams.length - 1)));
        } else {
          lastSavedTeamsJsonRef.current = previousTeamsSaved;
          teamsRevisionRef.current = previousTeamsRevision;
        }
        const routesData = routesRead.data ?? routesQuery.data;
        if (routesData) {
          lastSavedRoutesJsonRef.current = JSON.stringify(routesData.profile);
          routesRevisionRef.current = routesData.revision;
          setRoutesDraft(routesData.profile);
        } else {
          lastSavedRoutesJsonRef.current = previousRoutesSaved;
          routesRevisionRef.current = previousRoutesRevision;
        }
      })
      .catch((error) => {
        if (reloadSeq !== reloadSeqRef.current) return;
        lastSavedTeamsJsonRef.current = previousTeamsSaved;
        lastSavedRoutesJsonRef.current = previousRoutesSaved;
        teamsRevisionRef.current = previousTeamsRevision;
        routesRevisionRef.current = previousRoutesRevision;
        notify(false, t("teams.reloadFailed", { error: errText(error) }));
      });
    void catalogQuery.refetch();
  };

  const assistBusy = assistSubmitting || assistJobRunning;

  const sendAssistMessage = (overrideText?: string) => {
    const text = (overrideText ?? assistInput).trim();
    if (!text || assistBusy || assistApplying) return;
    stopAssistPolling();
    const requestSeq = assistPollSeqRef.current;
    setAssistSubmitting(true);
    setAssistInput("");
    setAssistTurnStatus(null);
    setAssistPendingPatch(null);
    setAssistApplyError(null);
    assistActiveRecipeRef.current = null;
    setAssistActiveRecipe(null);
    setAssistDrawerState("submitting");
    setAssistMessages((prev) => [...prev, { role: "user", text }]);
    assistTeams.mutate({
      requestSeq,
      message: text,
      mode: "patch",
      ...(teamsRevisionRef.current ? { teamsRevision: teamsRevisionRef.current } : {}),
      ...(routesRevisionRef.current ? { routesRevision: routesRevisionRef.current } : {}),
      async: true,
      ...(assistAgentId ? { agentId: assistAgentId } : {}),
      ...(selectedWorkspaceId ? { workspaceId: selectedWorkspaceId } : {}),
      ...(team?.name ? { teamName: team.name } : {}),
    });
  };

  const sendAssistRecipe = (recipeId: AssistRecipeId) => {
    if (assistBusy || assistApplying) return;
    const recipe = ASSIST_RECIPES.find((item) => item.id === recipeId);
    const label = recipe ? t(recipe.labelKey) : recipeId;
    stopAssistPolling();
    const requestSeq = assistPollSeqRef.current;
    setAssistSubmitting(true);
    setAssistTurnStatus(null);
    setAssistPendingPatch(null);
    setAssistApplyError(null);
    assistActiveRecipeRef.current = recipeId;
    setAssistActiveRecipe(recipeId);
    setAssistDrawerState("submitting");
    setAssistMessages((prev) => [
      ...prev,
      { role: "user", text: t("assist.recipeUserPrompt", { recipe: label }) },
    ]);
    assistTeams.mutate({
      requestSeq,
      recipeId,
      mode: "patch",
      ...(teamsRevisionRef.current ? { teamsRevision: teamsRevisionRef.current } : {}),
      ...(routesRevisionRef.current ? { routesRevision: routesRevisionRef.current } : {}),
      async: true,
      ...(team?.name ? { teamName: team.name } : {}),
    });
  };

  const triggerApplyAssistPatch = () => {
    if (
      !assistPendingPatch ||
      !assistPendingPatch.validation.ok ||
      !assistPendingPatch.requiresApply ||
      assistApplying ||
      assistBusy
    ) {
      return;
    }
    // Cancel any debounced auto-save timers and invalidate in-flight saves BEFORE dispatching apply.
    cancelPendingSaves();
    const preApplyToken = ++saveSeqRef.current;
    latestTeamsSaveSeqRef.current = preApplyToken;
    latestRoutesSaveSeqRef.current = preApplyToken;
    setAssistApplying(true);
    setAssistApplyError(null);
    setAssistDrawerState("applying");
    applyAssistMutation.mutate({
      jobId: assistPendingPatch.jobId,
      ...(assistPendingPatch.teamsRevision
        ? { teamsRevision: assistPendingPatch.teamsRevision }
        : {}),
      ...(assistPendingPatch.routesRevision
        ? { routesRevision: assistPendingPatch.routesRevision }
        : {}),
    });
  };

  const discardAssistPatch = () => {
    if (assistApplying) return;
    setAssistPendingPatch(null);
    setAssistApplyError(null);
    assistActiveRecipeRef.current = null;
    setAssistActiveRecipe(null);
    setAssistDrawerState("discarded");
    notify(true, t("assist.discardedBanner"));
  };

  const modeLabel = (mode: (typeof RUN_MODES)[number]): string => {
    if (mode === "none") return t("mode.none");
    if (mode === "delegation") return t("mode.delegation");
    if (mode === "team") return t("mode.team");
    return t("mode.contract");
  };

  const gateLabel = (gate: (typeof GATES)[number]): string => {
    if (gate === "auto") return t("gate.auto");
    if (gate === "brief-confirm") return t("gate.briefConfirm");
    return t("gate.riskGate");
  };

  const mergeStrategyLabel = (strategy: MergeStrategy): string => {
    return strategy === "rebase" ? t("teams.mergeRebase") : t("teams.mergeMerge");
  };

  const modeOptions: ChoiceOption<(typeof RUN_MODES)[number]>[] = RUN_MODES.map((m) => ({
    value: m,
    label: modeLabel(m),
  }));
  const gateOptions: ChoiceOption<(typeof GATES)[number]>[] = GATES.map((g) => ({
    value: g,
    label: gateLabel(g),
  }));
  const mergeStrategyOptions: ChoiceOption<MergeStrategy>[] = MERGE_STRATEGIES.map((strategy) => ({
    value: strategy,
    label: mergeStrategyLabel(strategy),
  }));

  // Precomputed tile options for tier selectors (with bound model shown directly!)
  const orchestratorTierOptions: ChoiceOption<string>[] = [
    {
      value: FOLLOW_SESSION_TIER,
      label: t("teams.followSession"),
      sublabel: t("teams.followSessionDesc"),
    },
    ...tierKeys.map((key) => ({
      value: key,
      label: key,
      sublabel: tierModelHint(key, profile, hostLabels, team?.tiers[key]?.optional),
    })),
  ];

  useEffect(() => {
    if (assistJobRunning || assistSubmitting) {
      setAssistOpen(true);
    }
  }, [assistJobRunning, assistSubmitting]);

  const isWide = !layout.compact && containerWidth >= MASTER_DETAIL_BREAKPOINT;

  const handleRootLayout = (event: LayoutChangeEvent) => {
    const nextWidth = event.nativeEvent.layout.width;
    if (Number.isFinite(nextWidth) && Math.abs(nextWidth - containerWidth) >= 1) {
      setContainerWidth(nextWidth);
    }
  };

  const renderMasterRow = ({
    key,
    title,
    subtitle,
    selected,
    badges,
    onPress,
    testID,
  }: {
    key: string;
    title: string;
    subtitle?: string;
    selected: boolean;
    badges?: Array<{ label: string; tone?: BadgeTone }>;
    onPress: () => void;
    testID?: string;
  }) => (
    <Pressable
      key={key}
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={title}
      accessibilityState={{ selected }}
      onPress={onPress}
      style={({ pressed }) => ({
        gap: 4,
        minHeight: 44,
        paddingVertical: 8,
        paddingHorizontal: 10,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: selected ? theme.colors.accent : theme.colors.border,
        borderLeftWidth: selected ? 3 : 1,
        borderLeftColor: selected ? theme.colors.accent : theme.colors.border,
        backgroundColor: selected
          ? theme.colors.surface2
          : pressed
            ? theme.colors.surface2
            : theme.colors.surface0,
      })}
    >
      <Text
        numberOfLines={1}
        style={{
          color: resolveReadableTextOnSurface(
            theme.colors.foreground,
            selected ? theme.colors.surface2 : theme.colors.surface0,
          ),
          fontSize: fs(theme, "sm"),
          fontWeight: selected ? "700" : "600",
        }}
      >
        {title}
      </Text>
      {subtitle ? (
        <Text
          numberOfLines={1}
          style={{
            color: resolveReadableTextOnSurface(
              theme.colors.foregroundMuted,
              selected ? theme.colors.surface2 : theme.colors.surface0,
            ),
            fontSize: fs(theme, "sm"),
          }}
        >
          {subtitle}
        </Text>
      ) : null}
      {badges && badges.length > 0 ? (
        <View style={chipRow}>
          {badges.slice(0, 2).map((badge, idx) => (
            <StatusBadge
              key={`${badge.label}-${idx}`}
              theme={theme}
              layout={layout}
              label={badge.label}
              tone={badge.tone ?? "neutral"}
            />
          ))}
        </View>
      ) : null}
    </Pressable>
  );

  const effectiveExpandedTier =
    expandedTier && team && Object.prototype.hasOwnProperty.call(team.tiers, expandedTier)
      ? expandedTier
      : isWide && tierKeys.length > 0
        ? tierKeys[0]!
        : null;
  const effectiveExpandedAnchor =
    expandedAnchor !== null && team && expandedAnchor >= 0 && expandedAnchor < team.anchors.length
      ? expandedAnchor
      : isWide && team && team.anchors.length > 0
        ? 0
        : null;
  const effectiveExpandedDynamic =
    expandedDynamic !== null && team && expandedDynamic >= 0 && expandedDynamic < team.dynamicRoles.length
      ? expandedDynamic
      : isWide && team && team.dynamicRoles.length > 0
        ? 0
        : null;
  const effectiveExpandedRoute =
    expandedRoute && routeEntries.some(([k]) => k === expandedRoute)
      ? expandedRoute
      : isWide && routeEntries.length > 0
        ? routeEntries[0]![0]
        : null;

  const boundTierCount = tierKeys.filter((k) => Boolean(profile?.tiers[k])).length;
  const currentOrchestratorTierHint =
    team?.orchestratorTier === FOLLOW_SESSION_TIER
      ? t("teams.followSession")
      : team
        ? `${team.orchestratorTier} · ${tierModelHint(team.orchestratorTier, profile, hostLabels, team.tiers[team.orchestratorTier]?.optional)}`
        : "";

  const roleTierOptions: ChoiceOption<string>[] = tierKeys.map((key) => ({
    value: key,
    label: key,
    sublabel: tierModelHint(key, profile, hostLabels, team?.tiers[key]?.optional),
  }));

  return (
    <View style={{ flex: 1, minWidth: 0, backgroundColor: theme.colors.surface0 }} onLayout={handleRootLayout}>
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{
        paddingHorizontal: layout.compact ? 12 : 20,
        paddingTop: layout.compact ? 12 : 20,
        gap: 12,
        paddingBottom: 32,
      }}
      keyboardShouldPersistTaps="handled"
      testID="teams-screen"
    >
      {/* Header + Auto-Save Status Pill */}
      <View
        style={{
          flexDirection: layout.compact ? "column" : "row",
          justifyContent: "space-between",
          alignItems: layout.compact ? "stretch" : "center",
          gap: 8,
        }}
      >
        <View style={layout.compact ? { gap: 2 } : { flex: 1, minWidth: 0, gap: 2 }}>
          {!layout.compact ? (
            <Text
              style={{
                color: theme.colors.foreground,
                fontSize: fs(theme, "2xl"),
                lineHeight: Math.round(fs(theme, "2xl") * 1.3),
                fontWeight: "700",
              }}
            >
              {t("teams.title")}
            </Text>
          ) : null}
          <Text style={textSmall}>{t("teams.subtitle")}</Text>
          <Text style={textSmall}>{t("teams.scopeHint")}</Text>
        </View>
        <View style={chipRow}>
          {autoSaveStatus.kind === "saving" ? (
            <StatusBadge theme={theme} layout={layout} label={t("teams.autoSaveSaving")} tone="info" />
          ) : autoSaveStatus.kind === "saved" ? (
            <StatusBadge theme={theme} layout={layout} label={t("teams.autoSaveSaved")} tone="success" />
          ) : autoSaveStatus.kind === "invalid" ? (
            <StatusBadge
              theme={theme}
              layout={layout}
              label={autoSaveStatus.detail ?? t("teams.autoSavePending")}
              tone="warning"
            />
          ) : autoSaveStatus.kind === "error" ? (
            <StatusBadge
              theme={theme}
              layout={layout}
              label={t("teams.autoSaveFailed", { detail: autoSaveStatus.detail ?? "" })}
              tone="danger"
            />
          ) : (
            <Text
              testID="teams-autosave-hint"
              style={{
                color: resolveReadableTextOnSurface(theme.colors.foregroundMuted, theme.colors.surface0),
                fontSize: fs(theme, "sm"),
                lineHeight: Math.round(fs(theme, "sm") * 1.4),
              }}
            >
              {t("teams.autoSaveValid")}
            </Text>
          )}
          <ActionButton theme={theme} layout={layout} label={t("teams.reload")} variant="ghost" onPress={reloadAll} />
          <Pressable
            testID="teams-assist-toggle-btn"
            accessibilityRole="button"
            accessibilityLabel={t("teams.aiDrawerToggle")}
            accessibilityState={{ expanded: assistOpen }}
            onPress={() => setAssistOpen((v) => !v)}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              gap: 6,
              minHeight: layout.compact ? 44 : 38,
              paddingHorizontal: 12,
              paddingVertical: 6,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: assistOpen ? theme.colors.accent : theme.colors.border,
              backgroundColor: assistOpen ? theme.colors.accent : theme.colors.surface1,
              opacity: pressed ? 0.8 : 1,
            })}
          >
            <Text
              numberOfLines={1}
              style={{
                color: assistOpen
                  ? resolveSolidButtonForeground(theme.colors.accent, theme.colors.accentForeground)
                  : resolveReadableTextOnSurface(theme.colors.foreground, theme.colors.surface1),
                fontSize: fs(theme, "sm"),
                fontWeight: "600",
              }}
            >
              {t("teams.aiDrawerToggle")}
            </Text>
          </Pressable>
        </View>
      </View>

      {/* Global AI Team Designer Drawer (default collapsed; auto-opens while job running) */}
      {assistOpen ? (
        <SectionCard
          theme={theme}
          layout={layout}
          testID="teams-assist-card"
        >
        {layout.compact ? (
          <View style={{ gap: 6 }}>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <Text
                style={{
                  flex: 1,
                  minWidth: 0,
                  color: resolveReadableTextOnSurface(theme.colors.foreground, theme.colors.surface1),
                  fontSize: fs(theme, "lg", 16),
                  fontWeight: "700",
                }}
              >
                {t("teams.aiDrawerTitle")}
              </Text>
              <ActionButton
                theme={theme}
                layout={layout}
                label={t("teams.aiDrawerClose")}
                variant="ghost"
                testID="teams-assist-close-btn"
                style={{ minHeight: 44 }}
                onPress={() => setAssistOpen(false)}
              />
            </View>
            <Text
              style={{
                color: resolveReadableTextOnSurface(
                  theme.colors.foregroundMuted,
                  theme.colors.surface1,
                  { fallback: theme.colors.foreground },
                ),
                fontSize: fs(theme, "sm", 12),
                lineHeight: 17,
              }}
            >
              {t("assist.subtitle")}
            </Text>
            {assistBadges.length > 0 ? (
              <View style={chipRow}>
                {assistBadges.map((badge, index) => (
                  <StatusBadge
                    key={`${badge.label}-${index}`}
                    theme={theme}
                    layout={layout}
                    label={badge.label}
                    tone={badge.tone ?? "neutral"}
                  />
                ))}
              </View>
            ) : null}
          </View>
        ) : (
          <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 8, alignItems: "flex-start" }}>
            <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
              <Text
                style={{
                  color: resolveReadableTextOnSurface(theme.colors.foreground, theme.colors.surface1),
                  fontSize: fs(theme, "lg", 16),
                  fontWeight: "700",
                }}
              >
                {t("teams.aiDrawerTitle")}
              </Text>
              <Text
                style={{
                  color: resolveReadableTextOnSurface(
                    theme.colors.foregroundMuted,
                    theme.colors.surface1,
                    { fallback: theme.colors.foreground },
                  ),
                  fontSize: fs(theme, "sm", 12),
                  lineHeight: 17,
                }}
              >
                {t("assist.subtitle")}
              </Text>
            </View>
            <View style={chipRow}>
              {assistBadges.map((badge, index) => (
                <StatusBadge
                  key={`${badge.label}-${index}`}
                  theme={theme}
                  layout={layout}
                  label={badge.label}
                  tone={badge.tone ?? "neutral"}
                />
              ))}
              <ActionButton
                theme={theme}
                layout={layout}
                label={t("teams.aiDrawerClose")}
                variant="ghost"
                testID="teams-assist-close-btn"
                style={{ minHeight: 44 }}
                onPress={() => setAssistOpen(false)}
              />
            </View>
          </View>
        )}
        <View
          testID="teams-assist-recipes"
          style={{ gap: 6 }}
        >
          <Text
            style={{
              color: resolveReadableTextOnSurface(
                theme.colors.foregroundMuted,
                theme.colors.surface1,
                { fallback: theme.colors.foreground },
              ),
              fontSize: fs(theme, "sm"),
              fontWeight: "600",
            }}
          >
            {t("assist.recipesLabel")}
          </Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            {ASSIST_RECIPES.map((recipe) => {
              const selected = assistActiveRecipe === recipe.id && assistPendingPatch !== null;
              const disabled = assistBusy || assistApplying;
              const bg = selected ? theme.colors.accent : theme.colors.surface2;
              const border = selected ? theme.colors.accent : theme.colors.border;
              const fg = selected
                ? resolveSolidButtonForeground(theme.colors.accent, theme.colors.accentForeground)
                : resolveReadableTextOnSurface(theme.colors.foreground, theme.colors.surface2);
              return (
                <Pressable
                  key={recipe.id}
                  testID={`teams-assist-recipe-${recipe.id}`}
                  accessibilityRole="button"
                  accessibilityLabel={t(recipe.labelKey)}
                  accessibilityState={{ disabled, selected }}
                  disabled={disabled}
                  onPress={() => sendAssistRecipe(recipe.id)}
                  style={({ pressed }) => ({
                    minHeight: 44,
                    justifyContent: "center",
                    paddingHorizontal: 12,
                    paddingVertical: 8,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: border,
                    backgroundColor: bg,
                    opacity: disabled ? 0.5 : pressed ? 0.78 : 1,
                    maxWidth: "100%",
                  })}
                >
                  <Text
                    style={{
                      color: fg,
                      fontSize: fs(theme, "sm"),
                      fontWeight: "600",
                      flexShrink: 1,
                    }}
                  >
                    {t(recipe.labelKey)}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>
        <View
          testID="teams-assist-workspace-slot"
          style={{ minHeight: layout.compact ? 64 : 62, gap: 6, justifyContent: "flex-start" }}
        >
          {workspaceOptions.length > 0 ? (
            <SegmentedChoice
              theme={theme}
              layout={layout}
              label={t("assist.workspaceLabel")}
              options={workspaceOptions}
              value={selectedWorkspaceId ?? ""}
              onChange={(workspaceId) => {
                stopAssistPolling();
                setAssistWorkspaceId(workspaceId);
                setAssistAgentId(null);
                setAssistTurnStatus(null);
                setAssistPendingPatch(null);
                setAssistApplyError(null);
                assistActiveRecipeRef.current = null;
                setAssistActiveRecipe(null);
                setAssistDrawerState("idle");
                setAssistMessages([]);
              }}
            />
          ) : (
            <>
              <Text
                style={{
                  color: resolveReadableTextOnSurface(
                    theme.colors.foregroundMuted,
                    theme.colors.surface1,
                    { fallback: theme.colors.foreground },
                  ),
                  fontSize: fs(theme, "sm"),
                  fontWeight: "500",
                }}
              >
                {t("assist.workspaceLabel")}
              </Text>
              <View
                testID="teams-assist-workspace-placeholder"
                style={{
                  minHeight: layout.compact ? 44 : 38,
                  borderRadius: 9,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface0,
                  paddingHorizontal: 10,
                  justifyContent: "center",
                }}
              >
                <Text
                  numberOfLines={1}
                  style={{
                    color: resolveReadableTextOnSurface(
                      theme.colors.foregroundMuted,
                      theme.colors.surface0,
                      { fallback: theme.colors.foreground },
                    ),
                    fontSize: fs(theme, "sm"),
                    lineHeight: Math.round(fs(theme, "sm") * 1.4),
                  }}
                >
                  {t("assist.workspaceWaiting")}
                </Text>
              </View>
            </>
          )}
        </View>
        {assistMessages.length > 0 ? (
          <View style={{ gap: 8 }}>
            {assistMessages.map((msg, idx) => (
              <View
                key={idx}
                style={{
                  alignSelf: msg.role === "user" ? "flex-end" : "stretch",
                  maxWidth: msg.role === "user" ? "88%" : "100%",
                  backgroundColor:
                    msg.role === "user" ? theme.colors.accent : theme.colors.surface1,
                  borderColor:
                    msg.role === "user" ? theme.colors.accent : theme.colors.border,
                  borderWidth: 1,
                  borderRadius: 10,
                  paddingHorizontal: 10,
                  paddingVertical: 8,
                }}
              >
                <Text
                  selectable
                  style={{
                    color:
                      msg.role === "user"
                        ? resolveSolidButtonForeground(theme.colors.accent, theme.colors.accentForeground)
                        : theme.colors.foreground,
                    fontSize: fs(theme, "sm"),
                    lineHeight: 19,
                  }}
                >
                  {msg.text}
                </Text>
              </View>
            ))}
          </View>
        ) : null}

        {assistPendingPatch ? (() => {
          const validation = assistPendingPatch.validation;
          const isBlocked = !validation.ok || Boolean(assistApplyError);
          const hasWarnings = validation.ok && !assistApplyError && validation.warnings.length > 0;
          const bannerToneColor = isBlocked
            ? theme.colors.statusDanger
            : hasWarnings
              ? theme.colors.statusWarning
              : theme.colors.statusSuccess;
          const bannerTextColor = resolveReadableTextOnSurface(
            bannerToneColor,
            theme.colors.surface2,
            { fallback: theme.colors.foreground },
          );
          const bodyOnSurface2 = resolveReadableTextOnSurface(
            theme.colors.foreground,
            theme.colors.surface2,
          );
          const mutedOnSurface2 = resolveReadableTextOnSurface(
            theme.colors.foregroundMuted,
            theme.colors.surface2,
            { fallback: theme.colors.foreground },
          );
          const bodyOnSurface0 = resolveReadableTextOnSurface(
            theme.colors.foreground,
            theme.colors.surface0,
          );
          const mutedOnSurface0 = resolveReadableTextOnSurface(
            theme.colors.foregroundMuted,
            theme.colors.surface0,
            { fallback: theme.colors.foreground },
          );
          const bannerTitle = !validation.ok
            ? t("assist.validationBlocked", { count: validation.errors.length })
            : hasWarnings
              ? t("assist.validationWarnings", { count: validation.warnings.length })
              : t("assist.validationPassed");
          const canApply =
            validation.ok &&
            assistPendingPatch.requiresApply &&
            !assistApplying &&
            !assistBusy;

          return (
            <View style={{ gap: 8 }}>
              <View
                testID="teams-assist-validation-banner"
                style={{
                  backgroundColor: theme.colors.surface2,
                  borderColor: bannerToneColor,
                  borderWidth: 1,
                  borderRadius: 10,
                  padding: 10,
                  gap: 4,
                }}
              >
                <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", gap: 6 }}>
                  <Text
                    style={{
                      color: bannerTextColor,
                      fontSize: fs(theme, "sm"),
                      fontWeight: "700",
                      flexShrink: 1,
                    }}
                  >
                    {bannerTitle}
                  </Text>
                  {validation.attempts > 1 ? (
                    <Text style={{ color: mutedOnSurface2, fontSize: fs(theme, "sm") }}>
                      {t("assist.validationAttempts", { count: validation.attempts })}
                    </Text>
                  ) : null}
                </View>
                {assistApplyError ? (
                  <Text selectable style={{ color: bannerTextColor, fontSize: fs(theme, "sm"), lineHeight: 18 }}>
                    {t("assist.applyFailed", { error: assistApplyError })}
                  </Text>
                ) : null}
                {validation.errors.map((err, idx) => (
                  <Text
                    key={`err-${idx}`}
                    selectable
                    style={{ color: bodyOnSurface2, fontSize: fs(theme, "sm"), lineHeight: 18 }}
                  >
                    {`• ${err}`}
                  </Text>
                ))}
                {validation.warnings.map((warn, idx) => (
                  <Text
                    key={`warn-${idx}`}
                    selectable
                    style={{ color: bodyOnSurface2, fontSize: fs(theme, "sm"), lineHeight: 18 }}
                  >
                    {`• ${warn}`}
                  </Text>
                ))}
              </View>

              <View
                testID="teams-assist-diff-list"
                style={{
                  backgroundColor: theme.colors.surface2,
                  borderColor: theme.colors.border,
                  borderWidth: 1,
                  borderRadius: 10,
                  padding: 10,
                  gap: 8,
                }}
              >
                <Text
                  style={{
                    color: bodyOnSurface2,
                    fontSize: fs(theme, "sm"),
                    fontWeight: "700",
                  }}
                >
                  {t("assist.diffTitle", { count: assistPendingPatch.diffSummary.length })}
                </Text>
                {assistPendingPatch.diffSummary.length === 0 ? (
                  <Text style={{ color: mutedOnSurface2, fontSize: fs(theme, "sm") }}>
                    {t("assist.diffEmpty")}
                  </Text>
                ) : (
                  assistPendingPatch.diffSummary.map((entry, idx) => {
                    const beforeVal = entry.before ?? t("assist.diffEmptyValue");
                    const afterVal = entry.after ?? t("assist.diffEmptyValue");
                    const showValues = entry.before !== undefined || entry.after !== undefined;
                    const localizedSummary = entry.field
                      ? t("assist.diffSummaryWithField", {
                          kind: t(DIFF_KIND_KEYS[entry.kind]),
                          scope: t(DIFF_SCOPE_KEYS[entry.scope]),
                          target: entry.target,
                          field: entry.field,
                        })
                      : t("assist.diffSummaryNoField", {
                          kind: t(DIFF_KIND_KEYS[entry.kind]),
                          scope: t(DIFF_SCOPE_KEYS[entry.scope]),
                          target: entry.target,
                        });
                    const diffSummaryText =
                      showValues || (entry.target && entry.target.trim().length > 0)
                        ? localizedSummary
                        : entry.summary;
                    return (
                      <View
                        key={`diff-${idx}-${entry.scope}-${entry.target}-${entry.field ?? ""}`}
                        style={{
                          backgroundColor: theme.colors.surface0,
                          borderColor: theme.colors.border,
                          borderWidth: 1,
                          borderRadius: 8,
                          padding: 8,
                          gap: 4,
                        }}
                      >
                        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                          <StatusBadge
                            theme={theme}
                            layout={layout}
                            label={t(DIFF_KIND_KEYS[entry.kind])}
                            tone={DIFF_KIND_TONES[entry.kind]}
                          />
                          <Text
                            style={{
                              color: mutedOnSurface0,
                              fontSize: fs(theme, "sm"),
                              fontWeight: "600",
                              flexShrink: 1,
                            }}
                          >
                            {t(DIFF_SCOPE_KEYS[entry.scope])}
                          </Text>
                          <Text
                            selectable
                            style={{
                              color: bodyOnSurface0,
                              fontSize: fs(theme, "sm"),
                              fontWeight: "600",
                              flexShrink: 1,
                            }}
                          >
                            {entry.field ? `${entry.target} · ${entry.field}` : entry.target}
                          </Text>
                        </View>
                        <Text
                          selectable
                          style={{
                            color: bodyOnSurface0,
                            fontSize: fs(theme, "sm"),
                            lineHeight: 18,
                          }}
                        >
                          {diffSummaryText}
                        </Text>
                        {showValues ? (
                          <Text
                            selectable
                            style={{
                              color: mutedOnSurface0,
                              fontSize: fs(theme, "sm"),
                              lineHeight: 18,
                            }}
                          >
                            {`${beforeVal} ${t("assist.diffArrow")} ${afterVal}`}
                          </Text>
                        ) : null}
                      </View>
                    );
                  })
                )}
              </View>

              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                <ActionButton
                  theme={theme}
                  layout={layout}
                  label={assistApplying ? t("assist.applying") : t("assist.applyBtn")}
                  variant="primary"
                  disabled={!canApply}
                  loading={assistApplying}
                  testID="teams-assist-apply-btn"
                  style={{ minHeight: 44 }}
                  onPress={triggerApplyAssistPatch}
                />
                <ActionButton
                  theme={theme}
                  layout={layout}
                  label={t("assist.discardBtn")}
                  variant="ghost"
                  disabled={assistApplying}
                  testID="teams-assist-discard-btn"
                  style={{ minHeight: 44 }}
                  onPress={discardAssistPatch}
                />
              </View>
            </View>
          );
        })() : null}

        <View
          style={{
            flexDirection: layout.compact ? "column" : "row",
            gap: 8,
            alignItems: layout.compact ? "stretch" : "flex-end",
          }}
        >
          <View style={layout.compact ? { width: "100%" } : { flex: 1, minWidth: 0 }}>
            <TextInput
              accessibilityLabel={t("assist.title")}
              value={assistInput}
              onChangeText={setAssistInput}
              placeholder={t("assist.placeholder")}
              placeholderTextColor={theme.colors.foregroundMuted}
              selectionColor={theme.colors.accent}
              multiline
              numberOfLines={layout.compact ? 4 : 2}
              scrollEnabled
              textAlignVertical="top"
              style={{
                minHeight: layout.compact ? 104 : 58,
                maxHeight: 200,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface0,
                color: theme.colors.foreground,
                paddingHorizontal: 12,
                paddingVertical: 10,
                fontSize: fs(theme, "base"),
                lineHeight: Math.round(fs(theme, "base") * 1.45),
              }}
            />
          </View>
          <View style={chipRow}>
            {(() => {
              const assistSendDisabled =
                assistBusy || assistApplying || assistInput.trim().length === 0;
              const assistSendLabel = assistBusy ? t("assist.sending") : t("assist.send");
              const assistSendBg = assistSendDisabled ? theme.colors.surface2 : theme.colors.accent;
              const assistSendBorder = assistSendDisabled ? theme.colors.border : theme.colors.accent;
              const assistSendFg = assistSendDisabled
                ? theme.colors.foregroundMuted
                : resolveSolidButtonForeground(theme.colors.accent, theme.colors.accentForeground);
              return (
                <Pressable
                  testID="teams-assist-send"
                  accessibilityRole="button"
                  accessibilityLabel={assistSendLabel}
                  accessibilityState={{ disabled: assistSendDisabled, busy: assistBusy || assistApplying }}
                  disabled={assistSendDisabled}
                  onPress={() => {
                    if (!assistSendDisabled) sendAssistMessage();
                  }}
                  style={({ pressed }) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "center",
                    gap: layout.compact ? 4 : 6,
                    minHeight: 44,
                    paddingHorizontal: layout.compact ? 10 : 14,
                    paddingVertical: layout.compact ? 6 : 8,
                    borderRadius: 8,
                    borderWidth: 1,
                    backgroundColor: assistSendBg,
                    borderColor: assistSendBorder,
                    alignSelf: "flex-start",
                    opacity: !assistSendDisabled && pressed ? 0.78 : 1,
                  })}
                >
                  {assistBusy ? <ActivityIndicator size="small" color={assistSendFg} /> : null}
                  <Text
                    style={{
                      color: assistSendFg,
                      fontSize: fs(theme, "base"),
                      fontWeight: "600",
                      flexShrink: 1,
                      textAlign: "center",
                    }}
                  >
                    {assistSendLabel}
                  </Text>
                </Pressable>
              );
            })()}
            {Boolean(assistAgentId) && navigation?.openAgent ? (
              <ActionButton
                theme={theme}
                layout={layout}
                label={t("assist.openSession")}
                variant="secondary"
                testID="teams-assist-open-session-btn"
                style={{ minHeight: 44 }}
                onPress={() => navigation.openAgent({ agentId: assistAgentId! })}
              />
            ) : null}
            {assistMessages.length > 0 || assistAgentId || assistJobId || assistPendingPatch ? (
              <ActionButton
                theme={theme}
                layout={layout}
                label={t("assist.clear")}
                variant="ghost"
                testID="teams-assist-clear-btn"
                style={{ minHeight: 44 }}
                onPress={() => {
                  stopAssistPolling();
                  setAssistMessages([]);
                  setAssistAgentId(null);
                  setAssistTurnStatus(null);
                  setAssistPendingPatch(null);
                  setAssistApplyError(null);
                  assistActiveRecipeRef.current = null;
                  setAssistActiveRecipe(null);
                  setAssistDrawerState("idle");
                }}
              />
            ) : null}
          </View>
        </View>
        </SectionCard>
      ) : null}

      {/* Browser-Style Top Tab Strip: [ team-1 ] [ team-2 ] [ + ] | [ 主机路由 ] */}
      <View
        role="tablist"
        accessibilityRole="tablist"
        style={{
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
          paddingBottom: 2,
        }}
        testID="teams-screen-tabs"
      >
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={{ flexDirection: "row", alignItems: "flex-end", gap: 4 }}
        >
          {teams.map((item, index) => {
            const active = topTab === "teams" && index === teamPosition;
            return (
              <Pressable
                key={teamIds[index] ?? `team-slot-${index}`}
                accessibilityRole="tab"
                accessibilityState={{ selected: active, disabled: false }}
                aria-selected={active}
                onPress={() => {
                  setTopTab("teams");
                  setTeamIndex(index);
                  setExpandedTier(null);
                  setExpandedAnchor(null);
                  setExpandedDynamic(null);
                }}
                style={({ pressed }) => ({
                  minHeight: layout.compact ? 44 : undefined,
                  justifyContent: "center",
                  paddingHorizontal: 14,
                  paddingVertical: 9,
                  borderTopLeftRadius: 9,
                  borderTopRightRadius: 9,
                  borderWidth: 1,
                  borderBottomWidth: active ? 2 : 1,
                  borderColor: active ? theme.colors.accent : theme.colors.border,
                  borderBottomColor: active ? theme.colors.accent : theme.colors.border,
                  backgroundColor: active
                    ? theme.colors.surface2
                    : pressed
                      ? theme.colors.surface2
                      : theme.colors.surface1,
                })}
              >
                <Text
                  numberOfLines={1}
                  style={{
                    color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                    fontSize: fs(theme, "sm"),
                    fontWeight: active ? "700" : "500",
                  }}
                >
                  {item.name || t("teams.teamFallbackName", { index: index + 1 })}
                </Text>
              </Pressable>
            );
          })}

          {/* Browser '+' New Team Tab */}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("teams.newTeam")}
            onPress={addTeamQuick}
            testID="teams-tab-add"
            style={({ pressed }) => ({
              minHeight: layout.compact ? 44 : undefined,
              justifyContent: "center",
              paddingHorizontal: 12,
              paddingVertical: 9,
              borderTopLeftRadius: 9,
              borderTopRightRadius: 9,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface1,
            })}
          >
            <Text
              style={{
                color: resolveReadableTextOnSurface(theme.colors.accent, theme.colors.surface1),
                fontSize: fs(theme, "base"),
                fontWeight: "700",
                lineHeight: 17,
              }}
            >
              +
            </Text>
          </Pressable>

          {/* Subtle Divider */}
          <View
            style={{
              width: 1,
              height: 22,
              backgroundColor: theme.colors.border,
              marginHorizontal: 6,
              alignSelf: "center",
            }}
          />

          {/* Host Routes Tab */}
          <Pressable
            accessibilityRole="tab"
            accessibilityState={{ selected: topTab === "routes", disabled: false }}
            aria-selected={topTab === "routes"}
            onPress={() => setTopTab("routes")}
            testID="teams-tab-routes"
            style={({ pressed }) => ({
              minHeight: layout.compact ? 44 : undefined,
              justifyContent: "center",
              paddingHorizontal: 14,
              paddingVertical: 9,
              borderTopLeftRadius: 9,
              borderTopRightRadius: 9,
              borderWidth: 1,
              borderBottomWidth: topTab === "routes" ? 2 : 1,
              borderColor: topTab === "routes" ? theme.colors.accent : theme.colors.border,
              borderBottomColor: topTab === "routes" ? theme.colors.accent : theme.colors.border,
              backgroundColor:
                topTab === "routes"
                  ? theme.colors.surface2
                  : pressed
                    ? theme.colors.surface2
                    : theme.colors.surface1,
            })}
          >
            <Text
              numberOfLines={1}
              style={{
                color: topTab === "routes" ? theme.colors.foreground : theme.colors.foregroundMuted,
                fontSize: fs(theme, "sm"),
                fontWeight: topTab === "routes" ? "700" : "500",
              }}
            >
              {`${t("teams.tab.routes")} (${routeEntries.length})`}
            </Text>
          </Pressable>
        </ScrollView>
      </View>

      {feedback ? (
        feedback.ok ? (
          <Text style={{ color: resolveReadableTextOnSurface(theme.colors.statusSuccess, theme.colors.surface0), fontSize: fs(theme, "sm") }}>{feedback.text}</Text>
        ) : (
          <ErrorBanner theme={theme} layout={layout} message={feedback.text} onDismiss={() => setFeedback(null)} />
        )
      ) : null}

      {/* ===================== LAYER 1: LOGICAL TEAMS ===================== */}
      {topTab === "teams" ? (
        <View style={{ gap: 12 }}>
          {teamsQuery.isError ? (
            <ErrorBanner
              theme={theme}
              layout={layout}
              message={t("teams.teamsError", { error: errText(teamsQuery.error) })}
              onRetry={() => void teamsQuery.refetch()}
            />
          ) : null}
          {teamsQuery.isPending && !teamsDraft ? <Text style={textSmall}>{t("teams.loadingTeams")}</Text> : null}

          {teamsDraft ? (
            <>
              {teams.length === 0 ? (
                <EmptyState
                  theme={theme}
                  layout={layout}
                  title={t("teams.emptyTitle")}
                  description={t("teams.emptyDesc")}
                  actionLabel={t("teams.emptyAction")}
                  onAction={() => {
                    resetStableIds(DEFAULT_LOGICAL_TEAMS);
                    setTeamsDraft(DEFAULT_LOGICAL_TEAMS);
                    setTeamIndex(0);
                  }}
                />
              ) : null}

              {/* Categorized Sub-Tabs for the Selected Team */}
              {team ? (
                <>
                  <TabBar
                    theme={theme}
                    layout={layout}
                    tabs={[
                      { id: "overview", label: t("teams.sub.overview") },
                      { id: "tiers", label: t("teams.sub.tiers"), badge: tierKeys.length },
                      { id: "anchors", label: t("teams.sub.anchors"), badge: team.anchors.length },
                      { id: "dynamic", label: t("teams.sub.dynamic"), badge: team.dynamicRoles.length },
                    ] as const}
                    activeId={teamSubTab}
                    onChange={setTeamSubTab}
                    testID="teams-sub-tabs"
                  />

                  {/* Sub-tab 1: Compact Overview Profile Card (<= 240px) + Danger Zone */}
                  {teamSubTab === "overview" ? (() => {
                    const teamMissingRequiredRoutes = profile
                      ? Object.entries(team.tiers)
                          .filter(([key, spec]) => !spec.optional && !profile.tiers[key])
                          .map(([key]) => key)
                      : [];
                    return (
                    <View style={{ gap: 12 }}>
                      <View
                        testID="teams-overview-card"
                        style={{
                          backgroundColor: theme.colors.surface1,
                          borderColor: theme.colors.border,
                          borderWidth: 1,
                          borderRadius: 12,
                          padding: layout.compact ? 12 : 12,
                          gap: 8,
                        }}
                      >
                        {/* Row 1: Identity summary + max concurrency + policy editor toggle */}
                        <View
                          style={{
                            flexDirection: "row",
                            alignItems: "flex-start",
                            justifyContent: "space-between",
                            gap: 8,
                          }}
                        >
                          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                              <Text
                                numberOfLines={1}
                                style={{
                                  color: resolveReadableTextOnSurface(theme.colors.foreground, theme.colors.surface1),
                                  fontSize: fs(theme, "base"),
                                  fontWeight: "700",
                                }}
                              >
                                {team.name || t("teams.teamFallbackName", { index: teamPosition + 1 })}
                              </Text>
                              <StatusBadge
                                theme={theme}
                                layout={layout}
                                label={`${t("teams.fieldMaxActiveMembers")}: ${team.maxActiveMembers}`}
                                tone="neutral"
                              />
                            </View>
                            {team.description ? (
                              <Text
                                numberOfLines={1}
                                style={{
                                  color: resolveReadableTextOnSurface(theme.colors.foregroundMuted, theme.colors.surface1),
                                  fontSize: fs(theme, "sm"),
                                }}
                              >
                                {team.description}
                              </Text>
                            ) : null}
                          </View>
                          <Pressable
                            testID="teams-edit-policy-toggle"
                            accessibilityRole="button"
                            accessibilityLabel={
                              policyEditorOpen
                                ? t("teams.editPolicyHide")
                                : t("teams.editPolicyToggle")
                            }
                            accessibilityState={{ expanded: policyEditorOpen }}
                            onPress={() => setPolicyEditorOpen((v) => !v)}
                            style={({ pressed }) => ({
                              minHeight: layout.compact ? 44 : 32,
                              paddingHorizontal: 10,
                              borderRadius: 8,
                              borderWidth: 1,
                              borderColor: theme.colors.border,
                              backgroundColor: theme.colors.surface2,
                              justifyContent: "center",
                              flexShrink: 0,
                              opacity: pressed ? 0.78 : 1,
                            })}
                          >
                            <Text
                              numberOfLines={1}
                              style={{
                                color: resolveReadableTextOnSurface(theme.colors.accent, theme.colors.surface2),
                                fontSize: fs(theme, "sm"),
                                fontWeight: "600",
                              }}
                            >
                              {policyEditorOpen
                                ? t("teams.editPolicyHide")
                                : t("teams.editPolicyToggle")}
                            </Text>
                          </Pressable>
                        </View>

                        {/* Row 2: Default collaboration policy badges */}
                        <View style={chipRow}>
                          <StatusBadge
                            theme={theme}
                            layout={layout}
                            label={`${t("teams.fieldDefaultMode")}: ${modeLabel(team.defaultMode)}`}
                            tone="info"
                          />
                          <StatusBadge
                            theme={theme}
                            layout={layout}
                            label={`${t("teams.fieldDefaultGate")}: ${gateLabel(team.defaultGate)}`}
                            tone="neutral"
                          />
                          <StatusBadge
                            theme={theme}
                            layout={layout}
                            label={`${t("teams.fieldMergeStrategy")}: ${mergeStrategyLabel(team.mergeStrategy)}`}
                            tone="neutral"
                          />
                        </View>

                        {/* Row 3: Clickable topology health counters (scoped to current team.tiers) */}
                        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                          <Pressable
                            testID="teams-health-tiers-btn"
                            accessibilityRole="button"
                            accessibilityLabel={t("teams.healthTiers", { bound: boundTierCount, total: tierKeys.length })}
                            onPress={() => setTeamSubTab("tiers")}
                            style={({ pressed }) => ({
                              minHeight: layout.compact ? 44 : 32,
                              paddingHorizontal: 10,
                              borderRadius: 8,
                              borderWidth: 1,
                              borderColor: theme.colors.border,
                              backgroundColor: theme.colors.surface2,
                              justifyContent: "center",
                              opacity: pressed ? 0.78 : 1,
                            })}
                          >
                            <Text
                              numberOfLines={1}
                              style={{
                                color: resolveReadableTextOnSurface(theme.colors.accent, theme.colors.surface2),
                                fontSize: fs(theme, "sm"),
                                fontWeight: "600",
                              }}
                            >
                              {t("teams.healthTiers", { bound: boundTierCount, total: tierKeys.length })}
                            </Text>
                          </Pressable>
                          <Pressable
                            testID="teams-health-anchors-btn"
                            accessibilityRole="button"
                            accessibilityLabel={t("teams.healthAnchors", { count: team.anchors.length })}
                            onPress={() => setTeamSubTab("anchors")}
                            style={({ pressed }) => ({
                              minHeight: layout.compact ? 44 : 32,
                              paddingHorizontal: 10,
                              borderRadius: 8,
                              borderWidth: 1,
                              borderColor: theme.colors.border,
                              backgroundColor: theme.colors.surface2,
                              justifyContent: "center",
                              opacity: pressed ? 0.78 : 1,
                            })}
                          >
                            <Text
                              numberOfLines={1}
                              style={{
                                color: resolveReadableTextOnSurface(theme.colors.foreground, theme.colors.surface2),
                                fontSize: fs(theme, "sm"),
                                fontWeight: "600",
                              }}
                            >
                              {t("teams.healthAnchors", { count: team.anchors.length })}
                            </Text>
                          </Pressable>
                          <Pressable
                            testID="teams-health-dynamic-btn"
                            accessibilityRole="button"
                            accessibilityLabel={t("teams.healthDynamic", { count: team.dynamicRoles.length })}
                            onPress={() => setTeamSubTab("dynamic")}
                            style={({ pressed }) => ({
                              minHeight: layout.compact ? 44 : 32,
                              paddingHorizontal: 10,
                              borderRadius: 8,
                              borderWidth: 1,
                              borderColor: theme.colors.border,
                              backgroundColor: theme.colors.surface2,
                              justifyContent: "center",
                              opacity: pressed ? 0.78 : 1,
                            })}
                          >
                            <Text
                              numberOfLines={1}
                              style={{
                                color: resolveReadableTextOnSurface(theme.colors.foreground, theme.colors.surface2),
                                fontSize: fs(theme, "sm"),
                                fontWeight: "600",
                              }}
                            >
                              {t("teams.healthDynamic", { count: team.dynamicRoles.length })}
                            </Text>
                          </Pressable>
                          {teamMissingRequiredRoutes.length > 0 ? (
                            <StatusBadge
                              theme={theme}
                              layout={layout}
                              label={t("teams.healthMissingRoutes", { count: teamMissingRequiredRoutes.length })}
                              tone="warning"
                            />
                          ) : (
                            <StatusBadge
                              theme={theme}
                              layout={layout}
                              label={t("teams.healthAllBound")}
                              tone="success"
                            />
                          )}
                        </View>

                        {/* Row 4: Single-row Orchestrator Tier summary + default-collapsed tier picker */}
                        <View
                          style={{
                            flexDirection: "row",
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: 8,
                            paddingTop: 6,
                            borderTopWidth: 1,
                            borderTopColor: theme.colors.border,
                          }}
                        >
                          <Text
                            numberOfLines={1}
                            style={{
                              flex: 1,
                              minWidth: 0,
                              color: resolveReadableTextOnSurface(theme.colors.foregroundMuted, theme.colors.surface1),
                              fontSize: fs(theme, "sm"),
                            }}
                          >
                            {t("teams.healthCaptainModel", { model: currentOrchestratorTierHint })}
                          </Text>
                          <Pressable
                            testID="teams-orchestrator-tier-toggle"
                            accessibilityRole="button"
                            accessibilityLabel={
                              orchestratorTierOpen
                                ? t("teams.orchestratorTierHide")
                                : t("teams.orchestratorTierToggle")
                            }
                            accessibilityState={{ expanded: orchestratorTierOpen }}
                            onPress={() => setOrchestratorTierOpen((v) => !v)}
                            style={({ pressed }) => ({
                              minHeight: layout.compact ? 44 : 32,
                              paddingHorizontal: 10,
                              borderRadius: 8,
                              borderWidth: 1,
                              borderColor: theme.colors.border,
                              backgroundColor: theme.colors.surface2,
                              justifyContent: "center",
                              flexShrink: 0,
                              opacity: pressed ? 0.78 : 1,
                            })}
                          >
                            <Text
                              numberOfLines={1}
                              style={{
                                color: resolveReadableTextOnSurface(theme.colors.accent, theme.colors.surface2),
                                fontSize: fs(theme, "sm"),
                                fontWeight: "600",
                              }}
                            >
                              {orchestratorTierOpen
                                ? t("teams.orchestratorTierHide")
                                : t("teams.orchestratorTierToggle")}
                            </Text>
                          </Pressable>
                        </View>

                        {policyEditorOpen ? (
                          <View testID="teams-edit-policy-panel" style={{ gap: 10, paddingTop: 6, borderTopWidth: 1, borderTopColor: theme.colors.border }}>
                            <FieldPair layout={layout}>
                              <Field
                                theme={theme}
                                layout={layout}
                                label={t("teams.fieldTeamName")}
                                value={team.name}
                                inRow
                                onChange={(value) =>
                                  patchTeam((current) => ({
                                    ...current,
                                    id: current.id ?? current.name,
                                    name: value,
                                  }))
                                }
                              />
                              <DraftNumericInput
                                theme={theme}
                                layout={layout}
                                label={t("teams.fieldMaxActiveMembers")}
                                value={team.maxActiveMembers}
                                min={1}
                                allowEmpty={false}
                                inRow
                                onChange={(value) => {
                                  if (value === undefined) return;
                                  patchTeam((current) => ({
                                    ...current,
                                    maxActiveMembers: value,
                                  }));
                                }}
                              />
                            </FieldPair>
                            <Field
                              theme={theme}
                              layout={layout}
                              label={t("teams.fieldDescription")}
                              value={team.description}
                              onChange={(value) => patchTeam((current) => ({ ...current, description: value }))}
                            />
                            <FieldPair layout={layout}>
                              <SegmentedChoice
                                theme={theme}
                                layout={layout}
                                label={t("teams.fieldDefaultMode")}
                                options={modeOptions}
                                value={team.defaultMode}
                                inRow
                                onChange={(value) => patchTeam((current) => ({ ...current, defaultMode: value }))}
                              />
                              <SegmentedChoice
                                theme={theme}
                                layout={layout}
                                label={t("teams.fieldDefaultGate")}
                                options={gateOptions}
                                value={team.defaultGate}
                                inRow
                                onChange={(value) => patchTeam((current) => ({ ...current, defaultGate: value }))}
                              />
                            </FieldPair>
                            <SegmentedChoice
                              theme={theme}
                              layout={layout}
                              label={t("teams.fieldMergeStrategy")}
                              options={mergeStrategyOptions}
                              value={team.mergeStrategy}
                              onChange={(value) => patchTeam((current) => ({ ...current, mergeStrategy: value }))}
                            />
                          </View>
                        ) : null}

                        {orchestratorTierOpen ? (
                          <View testID="teams-orchestrator-tier-picker" style={{ gap: 10, paddingTop: 6, borderTopWidth: 1, borderTopColor: theme.colors.border }}>
                            <TileChoice
                              theme={theme}
                              layout={layout}
                              label={t("teams.fieldOrchestratorTier")}
                              options={orchestratorTierOptions}
                              value={team.orchestratorTier}
                              onChange={(value) => patchTeam((current) => ({ ...current, orchestratorTier: value }))}
                            />
                          </View>
                        ) : null}
                      </View>

                      {/* Dedicated Danger Zone */}
                      <SectionCard
                        theme={theme}
                        layout={layout}
                        title={t("teams.dangerZoneTitle")}
                        subtitle={t("teams.dangerZoneSubtitle")}
                        testID="teams-danger-zone"
                      >
                        <View style={chipRow}>
                          {teams.length > 1 ? (
                            <ActionButton
                              theme={theme}
                              layout={layout}
                              label={t("teams.removeTeam")}
                              variant="danger"
                              testID="teams-remove-team-btn"
                              onPress={() => setConfirmAction({ kind: "remove_team", name: team.name })}
                            />
                          ) : null}
                          <ActionButton
                            theme={theme}
                            layout={layout}
                            label={t("teams.resetDefaults")}
                            variant="ghost"
                            testID="teams-reset-defaults-btn"
                            onPress={() => setConfirmAction({ kind: "reset_teams" })}
                          />
                        </View>
                      </SectionCard>
                    </View>
                    );
                  })() : null}

                  {/* Sub-tab 2: Capability Tiers */}
                  {teamSubTab === "tiers" ? (() => {
                    const tierEntries = Object.entries(team.tiers);
                    const tierMeta = ([key, tier]: [string, TeamTopology["tiers"][string]]) => {
                      const used =
                        team.orchestratorTier === key ||
                        team.anchors.some((anchor) => anchor.tier === key) ||
                        team.dynamicRoles.some((role) => role.tier === key || role.upgradeTiers.includes(key));
                      const modelHint = tierModelHint(key, profile, hostLabels, tier.optional);
                      const badges: Array<{ label: string; tone?: BadgeTone }> = [
                        { label: modelHint, tone: profile?.tiers[key] ? "accent" : "neutral" },
                      ];
                      if (tier.optional) badges.push({ label: t("teams.tierOptionalBadge"), tone: "info" });
                      if (used) {
                        const hasBoundRoute = Boolean(profile?.tiers[key]);
                        badges.push({
                          label: hasBoundRoute ? t("teams.inUse") : t("teams.referencedByTeam"),
                          tone: hasBoundRoute ? "success" : "neutral",
                        });
                      }
                      if (tier.forbid.length > 0) badges.push({ label: t("teams.tierForbidCount", { count: tier.forbid.length }), tone: "warning" });
                      if (tier.requiredCapabilities.length > 0) {
                        badges.push({ label: tier.requiredCapabilities.join(" · "), tone: "neutral" });
                      }
                      return { used, modelHint, badges };
                    };
                    const renderTierForm = (key: string, tier: TeamTopology["tiers"][string], used: boolean) => (
                      <>
                            <Field
                              theme={theme}
                              layout={layout}
                              label={t("teams.fieldTierSummary")}
                              value={tier.summary}
                              onChange={(value) => patchTier(key, (current) => ({ ...current, summary: value }))}
                            />
                            <FieldPair layout={layout}>
                              <CsvField
                                theme={theme}
                                layout={layout}
                                label={t("teams.fieldTierForbid")}
                                values={tier.forbid}
                                inRow
                                onChange={(forbid) => patchTier(key, (current) => ({ ...current, forbid }))}
                              />
                              <CsvField
                                theme={theme}
                                layout={layout}
                                label={t("teams.fieldTierRequiredCaps")}
                                values={tier.requiredCapabilities}
                                inRow
                                onChange={(requiredCapabilities) =>
                                  patchTier(key, (current) => ({ ...current, requiredCapabilities }))
                                }
                              />
                            </FieldPair>
                            <View style={chipRow}>
                              <TierChip
                                theme={theme}
                                layout={layout}
                                label={t("teams.tierOptionalToggle")}
                                selected={Boolean(tier.optional)}
                                onPress={() =>
                                  patchTier(key, (current) => ({ ...current, optional: !current.optional }))
                                }
                              />
                            </View>

                            {/* Direct Host / Provider / Model binding right inside the tier card */}
                            {(() => {
                              const boundRoute = profile?.tiers[key];
                              const activeHostId = boundRoute?.host ?? "local";
                              const hostProviders = catalog?.providers.filter((p) => p.hostId === activeHostId) ?? [];
                              const activeProvider = hostProviders.find((p) => p.provider === boundRoute?.primary.provider);
                              const modelQuery = modelSearch.trim().toLowerCase();
                              const matchingModels = activeProvider
                                ? modelQuery
                                  ? activeProvider.models.filter((m) =>
                                      `${m.id} ${m.label ?? ""}`.toLowerCase().includes(modelQuery),
                                    )
                                  : activeProvider.models
                                : [];
                              const visibleModels = modelQuery
                                ? matchingModels.slice(0, 32)
                                : matchingModels.slice(0, 16);
                              return (
                                <View
                                  style={{
                                    backgroundColor: theme.colors.surface1,
                                    borderColor: theme.colors.border,
                                    borderWidth: 1,
                                    borderRadius: 8,
                                    padding: 10,
                                    gap: 8,
                                  }}
                                >
                                  <Text style={{ color: theme.colors.foreground, fontSize: fs(theme, "sm"), fontWeight: "700" }}>
                                    {t("teams.tierBindingTitle")}
                                  </Text>
                                  {catalog?.hosts.length ? (
                                    <View style={{ gap: 4 }}>
                                      <Text style={textSmall}>{t("teams.targetHostLabel")}</Text>
                                      <View style={chipRow}>
                                        {catalog.hosts.map((host) => (
                                          <TierChip
                                            key={host.hostId}
                                            theme={theme}
                                            layout={layout}
                                            label={`${host.label} (${host.os}${host.online ? "" : t("teams.hostOfflineSuffix")})`}
                                            selected={activeHostId === host.hostId}
                                            onPress={() =>
                                              upsertTierRoute(key, (current) => {
                                                const nextProviders =
                                                  catalog.providers.filter((p) => p.hostId === host.hostId && p.ready);
                                                const keepProvider = nextProviders.find(
                                                  (p) => p.provider === current.primary.provider,
                                                );
                                                const nextProvider = keepProvider ?? nextProviders[0];
                                                return {
                                                  ...current,
                                                  host: host.hostId,
                                                  os: host.os,
                                                  transportMode: host.hostId === "local" ? "direct-mcp" : "proxy-relay",
                                                  capabilities:
                                                    host.capabilities.length > 0 ? host.capabilities : current.capabilities,
                                                  primary: nextProvider
                                                    ? {
                                                        ...current.primary,
                                                        provider: nextProvider.provider,
                                                        model: nextProvider.models.some((m) => m.id === current.primary.model)
                                                          ? current.primary.model
                                                          : nextProvider.models[0]?.id ?? current.primary.model,
                                                      }
                                                    : current.primary,
                                                };
                                              })
                                            }
                                          />
                                        ))}
                                      </View>
                                    </View>
                                  ) : null}
                                  {hostProviders.length > 0 ? (
                                    <View style={{ gap: 4 }}>
                                      <Text style={textSmall}>{t("teams.providerLabel")}</Text>
                                      <View style={chipRow}>
                                        {hostProviders.map((prov) => (
                                        <TierChip
                                          key={prov.provider}
                                          theme={theme}
                                          layout={layout}
                                          label={`${prov.provider}${prov.ready ? "" : t("teams.providerNotReadySuffix")}`}
                                          selected={boundRoute?.primary.provider === prov.provider}
                                          onPress={() => {
                                            setModelSearch("");
                                            upsertTierRoute(key, (current) => ({
                                              ...current,
                                              primary: {
                                                ...current.primary,
                                                provider: prov.provider,
                                                model: prov.models.some((m) => m.id === current.primary.model)
                                                  ? current.primary.model
                                                  : prov.models[0]?.id ?? current.primary.model,
                                              },
                                            }));
                                          }}
                                        />
                                        ))}
                                      </View>
                                    </View>
                                  ) : null}
                                  {activeProvider && activeProvider.models.length > 0 ? (
                                    <View style={{ gap: 4 }}>
                                      <Text style={textSmall}>{t("teams.availableModelsLabel")}</Text>
                                      {activeProvider.models.length > 16 ? (
                                        <>
                                          <Text style={textSmall}>
                                            {modelQuery
                                              ? t("teams.modelsTotalMatch", {
                                                  total: activeProvider.models.length,
                                                  matched: matchingModels.length,
                                                })
                                              : t("teams.modelsTotalPreview", {
                                                  total: activeProvider.models.length,
                                                  shown: visibleModels.length,
                                                })}
                                          </Text>
                                          <TextInput
                                            accessibilityLabel={t("teams.searchModelsLabel")}
                                            value={modelSearch}
                                            onChangeText={setModelSearch}
                                            placeholder={t("teams.searchModelsPlaceholder")}
                                            placeholderTextColor={theme.colors.foregroundMuted}
                                            selectionColor={theme.colors.accent}
                                            style={{
                                              minHeight: layout.compact ? 44 : 38,
                                              borderRadius: 8,
                                              borderWidth: 1,
                                              borderColor: theme.colors.border,
                                              backgroundColor: theme.colors.surface0,
                                              color: theme.colors.foreground,
                                              paddingHorizontal: 10,
                                              paddingVertical: 4,
                                              fontSize: fs(theme, "sm"),
                                              textAlignVertical: "center",
                                            }}
                                          />
                                        </>
                                      ) : null}
                                      <View style={chipRow}>
                                        {visibleModels.map((model) => (
                                          <TierChip
                                            key={model.id}
                                            theme={theme}
                                            layout={layout}
                                            label={model.label || model.id}
                                            selected={boundRoute?.primary.model === model.id}
                                            onPress={() =>
                                              upsertTierRoute(key, (current) => ({
                                                ...current,
                                                primary: { ...current.primary, model: model.id },
                                              }))
                                            }
                                          />
                                        ))}
                                      </View>
                                    </View>
                                  ) : null}
                                  <FieldPair layout={layout}>
                                    <Field
                                      theme={theme}
                                      layout={layout}
                                      label={t("teams.providerManualLabel")}
                                      value={boundRoute?.primary.provider ?? ""}
                                      placeholder={t("teams.providerManualPlaceholder")}
                                      inRow
                                      onChange={(value) =>
                                        upsertTierRoute(key, (current) => ({
                                          ...current,
                                          primary: { ...current.primary, provider: value },
                                        }))
                                      }
                                    />
                                    <Field
                                      theme={theme}
                                      layout={layout}
                                      label={t("teams.modelManualLabel")}
                                      value={boundRoute?.primary.model ?? ""}
                                      placeholder={t("teams.modelManualPlaceholder")}
                                      inRow
                                      onChange={(value) =>
                                        upsertTierRoute(key, (current) => ({
                                          ...current,
                                          primary: { ...current.primary, model: value },
                                        }))
                                      }
                                    />
                                  </FieldPair>
                                </View>
                              );
                            })()}
                            <View style={chipRow}>
                              <ActionButton
                                theme={theme}
                                layout={layout}
                                label={t("teams.removeTierBtn")}
                                variant="danger"
                                disabled={used || tierKeys.length <= 1}
                                onPress={() => {
                                  patchTeam((current) => ({ ...current, tiers: without(current.tiers, key) }));
                                  setExpandedTier(null);
                                }}
                              />
                              {used ? <Text style={textSmall}>{t("teams.tierInUseHint")}</Text> : null}
                            </View>
                      </>
                    );
                    const addTierBlock = (
                      <SectionCard theme={theme} layout={layout} title={t("teams.addTierCardTitle")}>
                        <Field
                          theme={theme}
                          layout={layout}
                          label={t("teams.newTierIdLabel")}
                          value={newTier}
                          onChange={setNewTier}
                          placeholder={t("teams.newTierIdPlaceholder")}
                        />
                        <ActionButton theme={theme} layout={layout} label={t("teams.addTierBtn")} variant="secondary" onPress={addTier} />
                      </SectionCard>
                    );
                    const selectedTierEntry = effectiveExpandedTier
                      ? tierEntries.find(([k]) => k === effectiveExpandedTier)
                      : undefined;
                    return (
                      <MasterDetailSplit
                        theme={theme}
                        layout={layout}
                        initialWidth={containerWidth}
                        width={containerWidth}
                        testID="teams-tiers-split"
                        master={
                          <View style={{ gap: 6 }}>
                            {tierEntries.length === 0 ? (
                              <Text style={textSmall}>{t("teams.masterListEmpty")}</Text>
                            ) : (
                              tierEntries.map(([key, tier]) => {
                                const meta = tierMeta([key, tier]);
                                return renderMasterRow({
                                  key,
                                  testID: `tier-master-${key}`,
                                  title: key,
                                  subtitle: meta.modelHint,
                                  selected: effectiveExpandedTier === key,
                                  badges: meta.badges.slice(1, 3),
                                  onPress: () => setExpandedTier(key),
                                });
                              })
                            )}
                            <View style={{ paddingTop: 6, gap: 6, borderTopWidth: 1, borderTopColor: theme.colors.border }}>
                              <Field
                                theme={theme}
                                layout={layout}
                                label={t("teams.newTierIdLabel")}
                                value={newTier}
                                onChange={setNewTier}
                                placeholder={t("teams.newTierIdPlaceholder")}
                              />
                              <ActionButton theme={theme} layout={layout} label={t("teams.addTierBtn")} variant="secondary" onPress={addTier} />
                            </View>
                          </View>
                        }
                        detail={
                          selectedTierEntry ? (() => {
                            const [key, tier] = selectedTierEntry;
                            const meta = tierMeta(selectedTierEntry);
                            return (
                              <SectionCard
                                theme={theme}
                                layout={layout}
                                title={key}
                                subtitle={tier.summary || t("teams.tierSummaryPlaceholder")}
                                testID={`tier-detail-${key}`}
                              >
                                <View style={chipRow}>
                                  {meta.badges.map((badge, idx) => (
                                    <StatusBadge
                                      key={`${badge.label}-${idx}`}
                                      theme={theme}
                                      layout={layout}
                                      label={badge.label}
                                      tone={badge.tone ?? "neutral"}
                                    />
                                  ))}
                                </View>
                                {renderTierForm(key, tier, meta.used)}
                              </SectionCard>
                            );
                          })() : (
                            <SectionCard theme={theme} layout={layout}>
                              <Text style={textSmall}>{t("teams.masterSelectPrompt")}</Text>
                            </SectionCard>
                          )
                        }
                        fallback={
                          <View style={{ gap: 10 }}>
                            {tierEntries.map(([key, tier]) => {
                              const meta = tierMeta([key, tier]);
                              return (
                                <AccordionCard
                                  key={key}
                                  theme={theme}
                                  layout={layout}
                                  title={key}
                                  subtitle={tier.summary || t("teams.tierSummaryPlaceholder")}
                                  badges={meta.badges}
                                  expanded={expandedTier === key}
                                  onToggle={() => setExpandedTier(expandedTier === key ? null : key)}
                                  expandLabel={t("teams.expand")}
                                  collapseLabel={t("teams.collapse")}
                                >
                                  {renderTierForm(key, tier, meta.used)}
                                </AccordionCard>
                              );
                            })}
                            {addTierBlock}
                          </View>
                        }
                      />
                    );
                  })() : null}

                  {/* Sub-tab 3: Fixed Anchors */}
                  {teamSubTab === "anchors" ? (() => {
                    const anchorBadges = (anchor: AnchorRoleSpec): Array<{ label: string; tone?: BadgeTone }> => [
                      {
                        label: formatTierWithModel(
                          anchor.tier,
                          profile,
                          hostLabels,
                          team.tiers[anchor.tier]?.optional,
                        ),
                        tone: "accent",
                      },
                      ...buildRolePolicyBadges(anchor.isolation, anchor.toolPolicy),
                      ...(anchor.singleton ? [{ label: t("teams.singletonBadge"), tone: "info" as BadgeTone }] : []),
                    ];
                    const renderAnchorForm = (anchor: AnchorRoleSpec, index: number) => (
                      <>
                          <FieldPair layout={layout}>
                            <Field
                              theme={theme}
                              layout={layout}
                              label={t("teams.fieldRoleName")}
                              value={anchor.role}
                              inRow
                              onChange={(value) => patchAnchor(index, { role: value })}
                            />
                            <Field
                              theme={theme}
                              layout={layout}
                              label={t("teams.fieldToolPolicy")}
                              value={anchor.toolPolicy}
                              inRow
                              onChange={(value) => patchAnchor(index, { toolPolicy: value })}
                            />
                          </FieldPair>
                          <TileChoice
                            theme={theme}
                            layout={layout}
                            label={t("teams.fieldAnchorTier")}
                            options={roleTierOptions}
                            value={anchor.tier}
                            onChange={(value) => patchAnchor(index, { tier: value })}
                          />
                          <SegmentedChoice
                            theme={theme}
                            layout={layout}
                            label={t("teams.fieldIsolation")}
                            options={ISOLATIONS}
                            value={anchor.isolation}
                            onChange={(value) => patchAnchor(index, { isolation: value })}
                          />
                          <View style={chipRow}>
                            <TierChip
                              theme={theme}
                              layout={layout}
                              label={t("teams.singletonToggle")}
                              selected={anchor.singleton}
                              onPress={() => patchAnchor(index, { singleton: !anchor.singleton })}
                            />
                          </View>
                          <Field
                            theme={theme}
                            layout={layout}
                            label={t("teams.fieldInstructions")}
                            value={anchor.instructions}
                            multiline
                            onChange={(value) => patchAnchor(index, { instructions: value })}
                          />
                          <ActionButton
                            theme={theme}
                            layout={layout}
                            label={t("teams.removeAnchorBtn")}
                            variant="danger"
                            onPress={() => {
                              if (currentTeamId) {
                                anchorIdsRef.current[currentTeamId]?.splice(index, 1);
                              }
                              patchTeam((current) => ({
                                ...current,
                                anchors: current.anchors.filter((_, at) => at !== index),
                              }));
                              setExpandedAnchor(null);
                            }}
                          />
                      </>
                    );
                    const selectedAnchor =
                      effectiveExpandedAnchor !== null ? team.anchors[effectiveExpandedAnchor] : undefined;
                    return (
                      <MasterDetailSplit
                        theme={theme}
                        layout={layout}
                        initialWidth={containerWidth}
                        width={containerWidth}
                        testID="teams-anchors-split"
                        master={
                          <View style={{ gap: 6 }}>
                            {team.anchors.length === 0 ? (
                              <Text style={textSmall}>{t("teams.masterListEmpty")}</Text>
                            ) : (
                              team.anchors.map((anchor, index) =>
                                renderMasterRow({
                                  key: anchorStableIds[index] ?? `anchor-slot-${index}`,
                                  testID: `anchor-master-${anchor.role}`,
                                  title: anchor.role || t("teams.anchorFallbackName", { index: index + 1 }),
                                  subtitle: formatTierWithModel(anchor.tier, profile, hostLabels, team.tiers[anchor.tier]?.optional),
                                  selected: effectiveExpandedAnchor === index,
                                  badges: anchorBadges(anchor).slice(1, 3),
                                  onPress: () => setExpandedAnchor(index),
                                }),
                              )
                            )}
                            <View style={{ paddingTop: 6, borderTopWidth: 1, borderTopColor: theme.colors.border }}>
                              <ActionButton theme={theme} layout={layout} label={t("teams.addAnchorBtn")} variant="secondary" onPress={addAnchor} />
                            </View>
                          </View>
                        }
                        detail={
                          selectedAnchor && effectiveExpandedAnchor !== null ? (
                            <SectionCard
                              theme={theme}
                              layout={layout}
                              testID={`anchor-card-${selectedAnchor.role}`}
                              title={selectedAnchor.role || t("teams.anchorFallbackName", { index: effectiveExpandedAnchor + 1 })}
                              subtitle={selectedAnchor.instructions ? selectedAnchor.instructions.split("\n")[0] : t("teams.noInstructions")}
                            >
                              <View style={chipRow}>
                                {anchorBadges(selectedAnchor).map((badge, idx) => (
                                  <StatusBadge
                                    key={`${badge.label}-${idx}`}
                                    theme={theme}
                                    layout={layout}
                                    label={badge.label}
                                    tone={badge.tone ?? "neutral"}
                                  />
                                ))}
                              </View>
                              {renderAnchorForm(selectedAnchor, effectiveExpandedAnchor)}
                            </SectionCard>
                          ) : (
                            <SectionCard theme={theme} layout={layout}>
                              <Text style={textSmall}>{t("teams.masterSelectPrompt")}</Text>
                            </SectionCard>
                          )
                        }
                        fallback={
                          <View style={{ gap: 10 }}>
                            {team.anchors.map((anchor, index) => (
                              <AccordionCard
                                key={anchorStableIds[index] ?? `anchor-slot-${index}`}
                                theme={theme}
                                layout={layout}
                                testID={`anchor-card-${anchor.role}`}
                                title={anchor.role || t("teams.anchorFallbackName", { index: index + 1 })}
                                subtitle={anchor.instructions ? anchor.instructions.split("\n")[0] : t("teams.noInstructions")}
                                badges={anchorBadges(anchor)}
                                expanded={expandedAnchor === index}
                                onToggle={() => setExpandedAnchor(expandedAnchor === index ? null : index)}
                                expandLabel={t("teams.expand")}
                                collapseLabel={t("teams.collapse")}
                              >
                                {renderAnchorForm(anchor, index)}
                              </AccordionCard>
                            ))}
                            <ActionButton theme={theme} layout={layout} label={t("teams.addAnchorBtn")} variant="secondary" onPress={addAnchor} />
                          </View>
                        }
                      />
                    );
                  })() : null}

                  {/* Sub-tab 4: Dynamic Role Templates */}
                  {teamSubTab === "dynamic" ? (() => {
                    const dynamicBadges = (role: DynamicRoleTemplate): Array<{ label: string; tone?: BadgeTone }> => [
                      {
                        label: formatTierWithModel(
                          role.tier,
                          profile,
                          hostLabels,
                          team.tiers[role.tier]?.optional,
                        ),
                        tone: "accent",
                      },
                      { label: t("teams.maxInstancesBadge", { count: role.maxInstances }), tone: "info" },
                      ...buildRolePolicyBadges(role.isolation, role.toolPolicy),
                    ];
                    const renderDynamicForm = (role: DynamicRoleTemplate, index: number) => (
                      <>
                          <FieldPair layout={layout}>
                            <Field
                              theme={theme}
                              layout={layout}
                              label={t("teams.fieldPattern")}
                              value={role.pattern}
                              inRow
                              onChange={(value) => patchDynamic(index, { pattern: value })}
                            />
                            <DraftNumericInput
                              theme={theme}
                              layout={layout}
                              label={t("teams.fieldMaxInstances")}
                              value={role.maxInstances}
                              min={1}
                              allowEmpty={false}
                              inRow
                              onChange={(value) => {
                                if (value === undefined) return;
                                patchDynamic(index, { maxInstances: value });
                              }}
                            />
                          </FieldPair>
                          <Field
                            theme={theme}
                            layout={layout}
                            label={t("teams.fieldToolPolicy")}
                            value={role.toolPolicy}
                            onChange={(value) => patchDynamic(index, { toolPolicy: value })}
                          />
                          <TileChoice
                            theme={theme}
                            layout={layout}
                            label={t("teams.fieldDynamicTier")}
                            options={roleTierOptions}
                            value={role.tier}
                            onChange={(value) => patchDynamic(index, { tier: value })}
                          />
                          <MultiChoice
                            theme={theme}
                            layout={layout}
                            label={t("teams.fieldUpgradeTiers")}
                            options={roleTierOptions}
                            selected={role.upgradeTiers}
                            onToggle={(value) =>
                              patchDynamic(index, { upgradeTiers: toggleValue(role.upgradeTiers, value) })
                            }
                          />
                          <SegmentedChoice
                            theme={theme}
                            layout={layout}
                            label={t("teams.fieldIsolation")}
                            options={ISOLATIONS}
                            value={role.isolation}
                            onChange={(value) => patchDynamic(index, { isolation: value })}
                          />
                          <Field
                            theme={theme}
                            layout={layout}
                            label={t("teams.fieldInstructions")}
                            value={role.instructions}
                            multiline
                            onChange={(value) => patchDynamic(index, { instructions: value })}
                          />
                          <ActionButton
                            theme={theme}
                            layout={layout}
                            label={t("teams.removeDynamicBtn")}
                            variant="danger"
                            onPress={() => {
                              if (currentTeamId) {
                                dynamicIdsRef.current[currentTeamId]?.splice(index, 1);
                              }
                              patchTeam((current) => ({
                                ...current,
                                dynamicRoles: current.dynamicRoles.filter((_, at) => at !== index),
                              }));
                              setExpandedDynamic(null);
                            }}
                          />
                      </>
                    );
                    const selectedDynamic =
                      effectiveExpandedDynamic !== null ? team.dynamicRoles[effectiveExpandedDynamic] : undefined;
                    return (
                      <View style={{ gap: 10 }}>
                        <Text testID="teams-dynamic-pattern-hint" style={textSmall}>
                          {t("teams.dynamicPatternHint")}
                        </Text>
                        <MasterDetailSplit
                          theme={theme}
                          layout={layout}
                          initialWidth={containerWidth}
                          width={containerWidth}
                          testID="teams-dynamic-split"
                          master={
                            <View style={{ gap: 6 }}>
                              {team.dynamicRoles.length === 0 ? (
                                <Text style={textSmall}>{t("teams.masterListEmpty")}</Text>
                              ) : (
                                team.dynamicRoles.map((role, index) =>
                                  renderMasterRow({
                                    key: dynamicStableIds[index] ?? `dynamic-slot-${index}`,
                                    testID: `dynamic-master-${role.pattern}`,
                                    title: role.pattern || t("teams.dynamicFallbackName", { index: index + 1 }),
                                    subtitle: formatTierWithModel(role.tier, profile, hostLabels, team.tiers[role.tier]?.optional),
                                    selected: effectiveExpandedDynamic === index,
                                    badges: dynamicBadges(role).slice(1, 3),
                                    onPress: () => setExpandedDynamic(index),
                                  }),
                                )
                              )}
                              <View style={{ paddingTop: 6, borderTopWidth: 1, borderTopColor: theme.colors.border }}>
                                <ActionButton theme={theme} layout={layout} label={t("teams.addDynamicBtn")} variant="secondary" onPress={addDynamic} />
                              </View>
                            </View>
                          }
                          detail={
                            selectedDynamic && effectiveExpandedDynamic !== null ? (
                              <SectionCard
                                theme={theme}
                                layout={layout}
                                testID={`dynamic-card-${selectedDynamic.pattern}`}
                                title={selectedDynamic.pattern || t("teams.dynamicFallbackName", { index: effectiveExpandedDynamic + 1 })}
                                subtitle={selectedDynamic.instructions ? selectedDynamic.instructions.split("\n")[0] : t("teams.noInstructions")}
                              >
                                <View style={chipRow}>
                                  {dynamicBadges(selectedDynamic).map((badge, idx) => (
                                    <StatusBadge
                                      key={`${badge.label}-${idx}`}
                                      theme={theme}
                                      layout={layout}
                                      label={badge.label}
                                      tone={badge.tone ?? "neutral"}
                                    />
                                  ))}
                                </View>
                                {renderDynamicForm(selectedDynamic, effectiveExpandedDynamic)}
                              </SectionCard>
                            ) : (
                              <SectionCard theme={theme} layout={layout}>
                                <Text style={textSmall}>{t("teams.masterSelectPrompt")}</Text>
                              </SectionCard>
                            )
                          }
                          fallback={
                            <View style={{ gap: 10 }}>
                              {team.dynamicRoles.map((role, index) => (
                                <AccordionCard
                                  key={dynamicStableIds[index] ?? `dynamic-slot-${index}`}
                                  theme={theme}
                                  layout={layout}
                                  testID={`dynamic-card-${role.pattern}`}
                                  title={role.pattern || t("teams.dynamicFallbackName", { index: index + 1 })}
                                  subtitle={role.instructions ? role.instructions.split("\n")[0] : t("teams.noInstructions")}
                                  badges={dynamicBadges(role)}
                                  expanded={expandedDynamic === index}
                                  onToggle={() => setExpandedDynamic(expandedDynamic === index ? null : index)}
                                  expandLabel={t("teams.expand")}
                                  collapseLabel={t("teams.collapse")}
                                >
                                  {renderDynamicForm(role, index)}
                                </AccordionCard>
                              ))}
                              <ActionButton theme={theme} layout={layout} label={t("teams.addDynamicBtn")} variant="secondary" onPress={addDynamic} />
                            </View>
                          }
                        />
                      </View>
                    );
                  })() : null}
                </>
              ) : null}

              {/* Subtle Reset Link (only when not on Overview which has the Danger Zone) */}
              {teamSubTab !== "overview" ? (
                <View style={[chipRow, { paddingTop: 4 }]}>
                  <ActionButton
                    theme={theme}
                    layout={layout}
                    label={t("teams.resetDefaults")}
                    variant="ghost"
                    testID="teams-reset-defaults-btn"
                    onPress={() => setConfirmAction({ kind: "reset_teams" })}
                  />
                </View>
              ) : null}
            </>
          ) : null}
        </View>
      ) : null}

      {/* ===================== LAYER 2: HOST ROUTES ===================== */}
      {topTab === "routes" ? (
        <View style={{ gap: 12 }}>
          {routesQuery.isError ? (
            <ErrorBanner
              theme={theme}
              layout={layout}
              message={t("teams.routesError", { error: errText(routesQuery.error) })}
              onRetry={() => void routesQuery.refetch()}
            />
          ) : null}
          {routesQuery.isPending && !profile ? <Text style={textSmall}>{t("teams.loadingRoutes")}</Text> : null}

          {profile ? (
            <>
              {/* Section 0: Direct-MCP HTTP Server Settings */}
              <SectionCard
                theme={theme}
                layout={layout}
                title={t("teams.mcpSectionTitle")}
                subtitle={t("teams.mcpSectionSubtitle")}
              >
                <FieldPair layout={layout}>
                  <Field
                    theme={theme}
                    layout={layout}
                    label={t("teams.mcpHostLabel")}
                    value={profile.mcpAdvertiseHost ?? ""}
                    placeholder={t("teams.mcpHostPlaceholder")}
                    inRow
                    onChange={(value) => {
                      const trimmed = value.trim();
                      setRoutesDraft((prev) => {
                        const base = prev ?? routesQuery.data?.profile;
                        if (!base) return prev;
                        const next = { ...base };
                        if (trimmed.length > 0) next.mcpAdvertiseHost = trimmed;
                        else delete next.mcpAdvertiseHost;
                        return next;
                      });
                    }}
                  />
                  <DraftNumericInput
                    theme={theme}
                    layout={layout}
                    label={t("teams.mcpPortLabel")}
                    value={profile.mcpPort}
                    min={1}
                    max={65535}
                    placeholder={t("teams.mcpPortPlaceholder")}
                    inRow
                    onChange={(value) => {
                      setRoutesDraft((prev) => {
                        const base = prev ?? routesQuery.data?.profile;
                        if (!base) return prev;
                        const next = { ...base };
                        if (value === undefined) {
                          delete next.mcpPort;
                          return next;
                        }
                        next.mcpPort = value;
                        return next;
                      });
                    }}
                  />
                </FieldPair>
              </SectionCard>

              {/* Section 1: Per-Host Policy & Worker-Only Guardrail */}
              <SectionCard
                theme={theme}
                layout={layout}
                title={t("teams.hostPolicyTitle")}
                subtitle={t("teams.hostPolicySubtitle")}
              >
                {catalogQuery.isError ? (
                  <ErrorBanner
                    theme={theme}
                    layout={layout}
                    message={t("teams.catalogError", { error: errText(catalogQuery.error) })}
                    onRetry={() => void catalogQuery.refetch()}
                  />
                ) : null}
                {hostIds.map((hostId) => {
                  const catalogHost = catalog?.hosts.find((h) => h.hostId === hostId);
                  const nativeMetaEntries = Object.entries(catalogHost?.metadata ?? {});
                  const policy: HostPolicySpec = profile.hosts?.[hostId] ?? {
                    role: hostId === "local" ? "coordinator" : "worker-only",
                    allowedTiers: hostId === "local" ? undefined : [],
                    capabilities: catalogHost?.capabilities ?? [],
                  };
                  const effectiveCapabilities =
                    policy.capabilities.length > 0
                      ? policy.capabilities
                      : catalogHost?.capabilities ?? [];
                  const hostProviders = catalog?.providers.filter((p) => p.hostId === hostId) ?? [];
                  const readyCount = hostProviders.filter((p) => p.ready).length;
                  const label = catalogHost?.label ?? hostId;
                  const allowedSummary =
                    policy.role === "worker-only"
                      ? policy.allowedTiers && policy.allowedTiers.length > 0
                        ? t("teams.allowedOnly", { tiers: policy.allowedTiers.join(", ") })
                        : t("teams.allowedNone")
                      : t("teams.allowedAll");

                  return (
                    <AccordionCard
                      key={hostId}
                      theme={theme}
                      layout={layout}
                      testID={`host-card-${hostId}`}
                      title={formatHostRouteTitle(hostId, label, t("teams.hostCurrentDaemonTag"))}
                      subtitle={t("teams.hostSubtitle", {
                        os: catalogHost?.os ?? "unknown",
                        ready: readyCount,
                        total: hostProviders.length,
                        allowed: allowedSummary,
                      })}
                      badges={[
                        ...(catalogHost
                          ? [
                              {
                                label: catalogHost.online ? t("teams.hostOnline") : t("teams.hostOffline"),
                                tone: catalogHost.online ? ("success" as BadgeTone) : ("danger" as BadgeTone),
                              },
                            ]
                          : []),
                        {
                          label: policy.role === "worker-only" ? t("teams.roleBadgeWorker") : t("teams.roleBadgeCoordinator"),
                          tone: policy.role === "worker-only" ? "warning" : "info",
                        },
                      ]}
                      expanded={expandedHost === hostId}
                      onToggle={() => setExpandedHost(expandedHost === hostId ? null : hostId)}
                      expandLabel={t("teams.configurePolicyBtn")}
                      collapseLabel={t("teams.collapse")}
                    >
                      <SegmentedChoice
                        theme={theme}
                        layout={layout}
                        label={t("teams.hostRoleLabel")}
                        options={HOST_ROLES.map((r) => ({
                          value: r,
                          label: r === "coordinator" ? t("teams.hostRoleCoordinatorOpt") : t("teams.hostRoleWorkerOpt"),
                        }))}
                        value={policy.role}
                        onChange={(role) =>
                          patchHostPolicy(hostId, (current) => ({
                            ...current,
                            role,
                            allowedTiers:
                              role === "worker-only"
                                ? current.allowedTiers ?? []
                                : undefined,
                          }))
                        }
                      />
                      {policy.role === "worker-only" ? (
                        <MultiChoice
                          theme={theme}
                          layout={layout}
                          label={t("teams.hostAllowedTiersLabel")}
                          options={allTeamTierKeys}
                          selected={policy.allowedTiers ?? []}
                          onToggle={(tierKey) =>
                            patchHostPolicy(hostId, (current) => ({
                              ...current,
                              allowedTiers: toggleValue(current.allowedTiers ?? [], tierKey),
                            }))
                          }
                        />
                      ) : null}
                      {nativeMetaEntries.length > 0 ? (
                        <View style={{ gap: 4 }}>
                          <Text style={textSmall}>{t("teams.hostNativeMetaLabel")}</Text>
                          <View style={chipRow}>
                            {nativeMetaEntries.map(([mk, mv]) => (
                              <StatusBadge
                                key={mk}
                                theme={theme}
                                layout={layout}
                                label={`${mk}=${mv}`}
                                tone="info"
                              />
                            ))}
                          </View>
                        </View>
                      ) : null}
                      <FieldPair layout={layout}>
                        <CsvField
                          theme={theme}
                          layout={layout}
                          label={
                            hostId === "local"
                              ? t("teams.hostCapsLocalLabel")
                              : t("teams.hostCapsRemoteLabel")
                          }
                          values={effectiveCapabilities}
                          placeholder={t("teams.capsPlaceholder")}
                          inRow
                          onChange={(capabilities) =>
                            patchHostPolicy(hostId, (current) => ({
                              ...current,
                              capabilities,
                            }))
                          }
                        />
                        <DraftNumericInput
                          theme={theme}
                          layout={layout}
                          label={t("teams.hostMaxConcurrencyLabel")}
                          value={policy.maxTotalConcurrency}
                          min={1}
                          placeholder={t("teams.hostMaxConcurrencyPlaceholder")}
                          inRow
                          onChange={(value) =>
                            patchHostPolicy(hostId, (current) => {
                              const next = { ...current };
                              if (value === undefined) delete next.maxTotalConcurrency;
                              else next.maxTotalConcurrency = value;
                              return next;
                            })
                          }
                        />
                      </FieldPair>
                    </AccordionCard>
                  );
                })}
              </SectionCard>

              {/* Missing Required vs Optional Specialist Routes */}
              {missingRequiredRoutes.length > 0 ? (
                <SectionCard
                  theme={theme}
                  layout={layout}
                  title={t("teams.missingReqTitle")}
                  subtitle={missingRequiredRoutes.join(" · ")}
                >
                  <ActionButton
                    theme={theme}
                    layout={layout}
                    label={t("teams.missingReqBtn")}
                    variant="secondary"
                    onPress={addAllMissingRequiredRoutes}
                  />
                </SectionCard>
              ) : null}

              {missingOptionalRoutes.length > 0 ? (
                <SectionCard
                  theme={theme}
                  layout={layout}
                  title={t("teams.missingOptTitle")}
                  subtitle={t("teams.missingOptSubtitle")}
                >
                  <View style={chipRow}>
                    {missingOptionalRoutes.map((tierKey) => (
                      <ActionButton
                        key={tierKey}
                        theme={theme}
                        layout={layout}
                        label={t("teams.bindTierBtn", { tier: tierKey })}
                        variant="secondary"
                        onPress={() => addRouteTier(tierKey)}
                      />
                    ))}
                  </View>
                </SectionCard>
              ) : null}

              {routeEntries.length === 0 ? (
                <EmptyState
                  theme={theme}
                  layout={layout}
                  title={t("teams.routesEmptyTitle")}
                  description={t("teams.routesEmptyDesc")}
                  actionLabel={t("teams.routesEmptyAction")}
                  onAction={() => {
                    setRoutesDraft(buildDefaultRoutesProfile());
                    notify(true, t("teams.defaultsRoutesLoaded"));
                  }}
                />
              ) : null}

              {/* Section 2: Tier -> Host / Provider / Model Bindings */}
              {(() => {
                const routeMeta = (key: string, route: TierRouteSpec) => {
                  const issues = problems(key, route);
                  const statusTone: BadgeTone = !catalog ? "warning" : issues.length ? "danger" : "success";
                  const statusLabel = !catalog ? t("teams.waitingCatalog") : issues.length ? t("teams.routeIssues", { count: issues.length }) : t("teams.routeValid");
                  const hostLabel = hostLabels.get(route.host) ?? route.host;
                  const primaryLabel =
                    route.primary.provider && route.primary.model
                      ? `${route.primary.provider} · ${route.primary.model}`
                      : t("teams.noPrimaryModel");
                  const badges: Array<{ label: string; tone?: BadgeTone }> = [
                    { label: statusLabel, tone: statusTone },
                    { label: t("teams.routeConcurrencyBadge", { count: route.maxConcurrency }), tone: "neutral" },
                    { label: route.transportMode, tone: "neutral" },
                    ...(route.fallback.length > 0
                      ? [{ label: t("teams.fallbackCountBadge", { count: route.fallback.length }), tone: "info" as BadgeTone }]
                      : []),
                  ];
                  return { issues, statusTone, statusLabel, hostLabel, primaryLabel, badges };
                };
                const renderRouteForm = (key: string, route: TierRouteSpec, issues: string[]) => {
                  const hostProviders = catalog?.providers.filter((p) => p.hostId === route.host) ?? [];
                  const activeProvider = hostProviders.find((p) => p.provider === route.primary.provider);
                  const modelQuery = modelSearch.trim().toLowerCase();
                  const matchingModels = activeProvider
                    ? modelQuery
                      ? activeProvider.models.filter((m) =>
                          `${m.id} ${m.label ?? ""}`.toLowerCase().includes(modelQuery),
                        )
                      : activeProvider.models
                    : [];
                  const visibleModels = modelQuery
                    ? matchingModels.slice(0, 32)
                    : matchingModels.slice(0, 16);
                  return (
                  <>
                    {issues.length > 0 ? (
                      <Text style={{ color: resolveReadableTextOnSurface(theme.colors.statusDanger, theme.colors.surface2), fontSize: fs(theme, "sm") }}>
                        {issues.join(" · ")}
                      </Text>
                    ) : null}

                    {/* Quick Host Picker */}
                    {catalog?.hosts.length ? (
                      <View style={{ gap: 6 }}>
                        <Text style={{ color: resolveReadableTextOnSurface(theme.colors.foregroundMuted, theme.colors.surface2, { fallback: theme.colors.foreground }), fontSize: fs(theme, "sm"), fontWeight: "500" }}>
                          {t("teams.pickTargetHost")}
                        </Text>
                        <View style={chipRow}>
                          {catalog.hosts.map((host) => (
                            <TierChip
                              key={host.hostId}
                              theme={theme}
                              layout={layout}
                              label={`${host.label} (${host.os}${host.online ? "" : t("teams.hostOfflineSuffix")})`}
                              selected={route.host === host.hostId}
                              onPress={() =>
                                patchRoute(key, (current) => ({
                                  ...current,
                                  host: host.hostId,
                                  os: host.os,
                                  transportMode: host.hostId === "local" ? "direct-mcp" : "proxy-relay",
                                  capabilities: host.capabilities.length > 0 ? host.capabilities : current.capabilities,
                                }))
                              }
                            />
                          ))}
                        </View>
                      </View>
                    ) : null}

                    {/* Quick Provider Picker for Selected Host */}
                    {hostProviders.length > 0 ? (
                      <View style={{ gap: 6 }}>
                        <Text style={{ color: resolveReadableTextOnSurface(theme.colors.foregroundMuted, theme.colors.surface2, { fallback: theme.colors.foreground }), fontSize: fs(theme, "sm"), fontWeight: "500" }}>
                          {t("teams.hostProvidersLabel")}
                        </Text>
                        <View style={chipRow}>
                          {hostProviders.map((prov) => (
                            <TierChip
                              key={prov.provider}
                              theme={theme}
                              layout={layout}
                              label={`${prov.provider}${prov.ready ? "" : t("teams.providerNotReadySuffix")}`}
                              selected={route.primary.provider === prov.provider}
                              onPress={() => {
                                setModelSearch("");
                                patchRoute(key, (current) => ({
                                  ...current,
                                  primary: {
                                    ...current.primary,
                                    provider: prov.provider,
                                    model: prov.models.some((m) => m.id === current.primary.model)
                                      ? current.primary.model
                                      : prov.models[0]?.id ?? current.primary.model,
                                  },
                                }));
                              }}
                            />
                          ))}
                        </View>
                      </View>
                    ) : null}

                    {/* Quick Model Picker for Selected Provider */}
                    {activeProvider && activeProvider.models.length > 0 ? (
                      <View style={{ gap: 6 }}>
                        <Text style={{ color: resolveReadableTextOnSurface(theme.colors.foregroundMuted, theme.colors.surface2, { fallback: theme.colors.foreground }), fontSize: fs(theme, "sm"), fontWeight: "500" }}>
                          {t("teams.availableModelsLabel")}
                        </Text>
                        {activeProvider.models.length > 16 ? (
                          <>
                            <Text style={textSmall}>
                              {modelQuery
                                ? t("teams.modelsTotalMatch", {
                                    total: activeProvider.models.length,
                                    matched: matchingModels.length,
                                  })
                                : t("teams.modelsTotalPreview", {
                                    total: activeProvider.models.length,
                                    shown: visibleModels.length,
                                  })}
                            </Text>
                            <TextInput
                              accessibilityLabel={t("teams.searchModelsLabel")}
                              value={modelSearch}
                              onChangeText={setModelSearch}
                              placeholder={t("teams.searchModelsPlaceholder")}
                              placeholderTextColor={theme.colors.foregroundMuted}
                              selectionColor={theme.colors.accent}
                              style={{
                                minHeight: layout.compact ? 44 : 38,
                                borderRadius: 8,
                                borderWidth: 1,
                                borderColor: theme.colors.border,
                                backgroundColor: theme.colors.surface0,
                                color: theme.colors.foreground,
                                paddingHorizontal: 10,
                                paddingVertical: 4,
                                fontSize: fs(theme, "sm"),
                                textAlignVertical: "center",
                              }}
                            />
                          </>
                        ) : null}
                        <View style={chipRow}>
                          {visibleModels.map((model) => (
                            <TierChip
                              key={model.id}
                              theme={theme}
                              layout={layout}
                              label={model.label || model.id}
                              selected={route.primary.model === model.id}
                              onPress={() =>
                                patchRoute(key, (current) => ({
                                  ...current,
                                  primary: { ...current.primary, model: model.id },
                                }))
                              }
                            />
                          ))}
                        </View>
                      </View>
                    ) : null}

                    <FieldPair layout={layout}>
                      <Field
                        theme={theme}
                        layout={layout}
                        label={t("teams.primaryProviderLabel")}
                        value={route.primary.provider}
                        inRow
                        onChange={(value) =>
                          patchRoute(key, (current) => ({
                            ...current,
                            primary: { ...current.primary, provider: value },
                          }))
                        }
                      />
                      <Field
                        theme={theme}
                        layout={layout}
                        label={t("teams.primaryModelLabel")}
                        value={route.primary.model}
                        inRow
                        onChange={(value) =>
                          patchRoute(key, (current) => ({
                            ...current,
                            primary: { ...current.primary, model: value },
                          }))
                        }
                      />
                    </FieldPair>
                    <FieldPair layout={layout}>
                      <View style={layout.compact ? { gap: 4 } : { flex: 1, minWidth: 0, gap: 4 }}>
                        <Field
                          theme={theme}
                          layout={layout}
                          label={t("teams.hostIdLabel")}
                          value={route.host}
                          onChange={(value) => patchRoute(key, (current) => ({ ...current, host: value }))}
                        />
                        <Text testID={`route-host-id-hint-${key}`} style={textSmall}>
                          {t("teams.hostIdLocalHint")}
                        </Text>
                      </View>
                      <DraftNumericInput
                        theme={theme}
                        layout={layout}
                        label={t("teams.maxConcurrencyLabel")}
                        value={route.maxConcurrency}
                        min={1}
                        allowEmpty={false}
                        inRow
                        onChange={(value) => {
                          if (value === undefined) return;
                          patchRoute(key, (current) => ({
                            ...current,
                            maxConcurrency: value,
                          }));
                        }}
                      />
                    </FieldPair>
                    <FieldPair layout={layout}>
                      <SegmentedChoice
                        theme={theme}
                        layout={layout}
                        label={t("teams.osLabel")}
                        options={OS_OPTIONS}
                        value={route.os}
                        inRow
                        onChange={(value) => patchRoute(key, (current) => ({ ...current, os: value }))}
                      />
                      <SegmentedChoice
                        theme={theme}
                        layout={layout}
                        label={t("teams.transportModeLabel")}
                        options={TRANSPORTS}
                        value={route.transportMode}
                        inRow
                        onChange={(value) => patchRoute(key, (current) => ({ ...current, transportMode: value }))}
                      />
                    </FieldPair>
                    <CsvField
                      theme={theme}
                      layout={layout}
                      label={t("teams.routeCapsLabel")}
                      values={route.capabilities}
                      placeholder={t("teams.capsPlaceholder")}
                      onChange={(capabilities) => patchRoute(key, (current) => ({ ...current, capabilities }))}
                    />

                    {/* Fallback chain */}
                    {route.fallback.map((fallback, index) => (
                      <View
                        key={index}
                        style={{
                          backgroundColor: theme.colors.surface1,
                          borderColor: theme.colors.border,
                          borderWidth: 1,
                          borderRadius: 8,
                          padding: 10,
                          gap: 8,
                        }}
                      >
                        <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
                          <Text style={[textSmall, { fontWeight: "700" }]}>
                            {t("teams.fallbackTitle", { index: index + 1 })}
                          </Text>
                          <ActionButton
                            theme={theme}
                            layout={layout}
                            label={t("teams.removeBtn")}
                            variant="ghost"
                            onPress={() =>
                              patchRoute(key, (current) => ({
                                ...current,
                                fallback: current.fallback.filter((_, at) => at !== index),
                              }))
                            }
                          />
                        </View>
                        <MultiChoice
                          theme={theme}
                          layout={layout}
                          label={t("teams.fallbackOnLabel")}
                          options={TRIGGERS}
                          selected={fallback.on}
                          onToggle={(value) =>
                            patchRoute(key, (current) => ({
                              ...current,
                              fallback: current.fallback.map((item, at) =>
                                at === index ? { ...item, on: toggleValue(item.on, value) } : item,
                              ),
                            }))
                          }
                        />
                        <FieldPair layout={layout}>
                          <Field
                            theme={theme}
                            layout={layout}
                            label={t("teams.fieldFallbackProvider")}
                            value={fallback.provider}
                            inRow
                            onChange={(value) =>
                              patchRoute(key, (current) => ({
                                ...current,
                                fallback: current.fallback.map((item, at) =>
                                  at === index ? { ...item, provider: value } : item,
                                ),
                              }))
                            }
                          />
                          <Field
                            theme={theme}
                            layout={layout}
                            label={t("teams.fieldFallbackModel")}
                            value={fallback.model}
                            inRow
                            onChange={(value) =>
                              patchRoute(key, (current) => ({
                                ...current,
                                fallback: current.fallback.map((item, at) =>
                                  at === index ? { ...item, model: value } : item,
                                ),
                              }))
                            }
                          />
                        </FieldPair>
                      </View>
                    ))}

                    <View style={chipRow}>
                      <ActionButton
                        theme={theme}
                        layout={layout}
                        label={t("teams.addFallbackBtn")}
                        variant="secondary"
                        onPress={() =>
                          patchRoute(key, (current) => ({
                            ...current,
                            fallback: [...current.fallback, { on: ["RATE_LIMIT"], provider: "", model: "" }],
                          }))
                        }
                      />
                      <ActionButton
                        theme={theme}
                        layout={layout}
                        label={t("teams.removeRouteBtn")}
                        variant="danger"
                        testID={`route-remove-btn-${key}`}
                        onPress={() => setConfirmAction({ kind: "remove_route", tier: key })}
                      />
                    </View>
                  </>
                  );
                };
                const addRouteBlock = (
                  <SectionCard theme={theme} layout={layout} title={t("teams.addRouteCardTitle")}>
                    <Field
                      theme={theme}
                      layout={layout}
                      label={t("teams.routeTierIdLabel")}
                      value={newRoute}
                      onChange={setNewRoute}
                      placeholder={t("teams.newTierIdPlaceholder")}
                    />
                    <ActionButton
                      theme={theme}
                      layout={layout}
                      label={t("teams.addRouteTierBtn")}
                      variant="secondary"
                      onPress={() => addRouteTier()}
                    />
                  </SectionCard>
                );
                const selectedRouteEntry = effectiveExpandedRoute
                  ? routeEntries.find(([k]) => k === effectiveExpandedRoute)
                  : undefined;
                return (
                  <MasterDetailSplit
                    theme={theme}
                    layout={layout}
                    initialWidth={containerWidth}
                    width={containerWidth}
                    testID="teams-routes-split"
                    master={
                      <View style={{ gap: 6 }}>
                        {routeEntries.length === 0 ? (
                          <Text style={textSmall}>{t("teams.masterListEmpty")}</Text>
                        ) : (
                          routeEntries.map(([key, route]) => {
                            const meta = routeMeta(key, route);
                            return renderMasterRow({
                              key,
                              testID: `route-master-${key}`,
                              title: key,
                              subtitle: `${meta.hostLabel} · ${meta.primaryLabel}`,
                              selected: effectiveExpandedRoute === key,
                              badges: [{ label: meta.statusLabel, tone: meta.statusTone }],
                              onPress: () => setExpandedRoute(key),
                            });
                          })
                        )}
                        <View style={{ paddingTop: 6, gap: 6, borderTopWidth: 1, borderTopColor: theme.colors.border }}>
                          <Field
                            theme={theme}
                            layout={layout}
                            label={t("teams.routeTierIdLabel")}
                            value={newRoute}
                            onChange={setNewRoute}
                            placeholder={t("teams.newTierIdPlaceholder")}
                          />
                          <ActionButton
                            theme={theme}
                            layout={layout}
                            label={t("teams.addRouteTierBtn")}
                            variant="secondary"
                            onPress={() => addRouteTier()}
                          />
                        </View>
                      </View>
                    }
                    detail={
                      selectedRouteEntry ? (() => {
                        const [key, route] = selectedRouteEntry;
                        const meta = routeMeta(key, route);
                        return (
                          <SectionCard
                            theme={theme}
                            layout={layout}
                            title={key}
                            subtitle={`${meta.hostLabel} · ${meta.primaryLabel}`}
                            testID={`route-detail-${key}`}
                          >
                            <View style={chipRow}>
                              {meta.badges.map((badge, idx) => (
                                <StatusBadge
                                  key={`${badge.label}-${idx}`}
                                  theme={theme}
                                  layout={layout}
                                  label={badge.label}
                                  tone={badge.tone ?? "neutral"}
                                />
                              ))}
                            </View>
                            {renderRouteForm(key, route, meta.issues)}
                          </SectionCard>
                        );
                      })() : (
                        <SectionCard theme={theme} layout={layout}>
                          <Text style={textSmall}>{t("teams.masterSelectPrompt")}</Text>
                        </SectionCard>
                      )
                    }
                    fallback={
                      <View style={{ gap: 10 }}>
                        {routeEntries.map(([key, route]) => {
                          const meta = routeMeta(key, route);
                          return (
                            <AccordionCard
                              key={key}
                              theme={theme}
                              layout={layout}
                              title={key}
                              subtitle={`${meta.hostLabel} · ${meta.primaryLabel}`}
                              badges={meta.badges}
                              expanded={expandedRoute === key}
                              onToggle={() => setExpandedRoute(expandedRoute === key ? null : key)}
                              expandLabel={t("teams.expand")}
                              collapseLabel={t("teams.collapse")}
                            >
                              {renderRouteForm(key, route, meta.issues)}
                            </AccordionCard>
                          );
                        })}
                        {addRouteBlock}
                      </View>
                    }
                  />
                );
              })()}

              <View style={[chipRow, { paddingTop: 4 }]}>
                <ActionButton
                  theme={theme}
                  layout={layout}
                  label={t("teams.resetDefaults")}
                  variant="ghost"
                  testID="routes-reset-defaults-btn"
                  onPress={() => setConfirmAction({ kind: "reset_routes" })}
                />
              </View>
            </>
          ) : null}
        </View>
      ) : null}
    </ScrollView>

    {confirmAction ? (
      <ConfirmModal
        theme={theme}
        layout={layout}
        open
        tone="danger"
        title={
          confirmAction.kind === "remove_team"
            ? t("teams.confirmRemoveTeamTitle")
            : confirmAction.kind === "reset_teams"
              ? t("teams.confirmResetTeamsTitle")
              : confirmAction.kind === "remove_route"
                ? t("teams.confirmRemoveRouteTitle")
                : t("teams.confirmResetRoutesTitle")
        }
        message={
          confirmAction.kind === "remove_team"
            ? t("teams.confirmRemoveTeamMessage", { name: confirmAction.name })
            : confirmAction.kind === "reset_teams"
              ? t("teams.confirmResetTeamsMessage")
              : confirmAction.kind === "remove_route"
                ? t("teams.confirmRemoveRouteMessage", { tier: confirmAction.tier })
                : t("teams.confirmResetRoutesMessage")
        }
        confirmLabel={
          confirmAction.kind === "remove_team"
            ? t("teams.confirmRemoveTeamBtn")
            : confirmAction.kind === "reset_teams"
              ? t("teams.confirmResetTeamsBtn")
              : confirmAction.kind === "remove_route"
                ? t("teams.confirmRemoveRouteBtn")
                : t("teams.confirmResetRoutesBtn")
        }
        cancelLabel={t("common.cancel")}
        onCancel={() => setConfirmAction(null)}
        onConfirm={() => {
          if (confirmAction.kind === "remove_team") {
            removeTeam();
          } else if (confirmAction.kind === "reset_teams") {
            resetStableIds(DEFAULT_LOGICAL_TEAMS);
            setTeamsDraft(DEFAULT_LOGICAL_TEAMS);
            setTeamIndex(0);
          } else if (confirmAction.kind === "remove_route") {
            setRoutesDraft((previous) =>
              previous ? { ...previous, tiers: without(previous.tiers, confirmAction.tier) } : previous,
            );
            setExpandedRoute(null);
          } else {
            setRoutesDraft(buildDefaultRoutesProfile());
          }
          setConfirmAction(null);
        }}
      />
    ) : null}
    </View>
  );
}

export default TeamsScreen;
