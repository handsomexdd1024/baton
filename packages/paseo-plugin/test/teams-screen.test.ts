import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";

type HookState = {
  slots: unknown[];
  cursor: number;
  effects: Array<{ deps?: unknown[]; cb: () => void | (() => void); cleanup?: () => void }>;
};

const activeHookState: { current: HookState | null } = { current: null };
const mockUseWorkspace = vi.fn<(workspaceId: string, selector: (ws: unknown) => unknown) => unknown>();
const mockUseSubscription = vi.fn<(def: { name: string; input: { parse: (v: unknown) => unknown } }, input: unknown, cb: (ev: unknown) => void) => { status: string }>();
const mockUseQuery = vi.fn<(opts: Record<string, unknown>) => Record<string, unknown>>();
const mockUseMutation = vi.fn<(opts: Record<string, unknown>) => Record<string, unknown>>();
const mockInvalidateQueries = vi.fn(async () => undefined);
const mockUseRpc = vi.fn<(def: { name: string }) => (...args: unknown[]) => Promise<unknown>>();

let mockLocale: "en" | "zh" = "en";
let mockRunsData: unknown = { runs: [] };
let mockComposerState: {
  context: "new" | "agent";
  agent: { metadata: Record<string, unknown> };
  setMetadata: ReturnType<typeof vi.fn>;
} = { context: "new", agent: { metadata: {} }, setMetadata: vi.fn() };
let mockTeamsData: unknown = undefined;
let mockStandbyRemoteData: unknown = undefined;
let mockFooterAgentData: unknown = undefined;
const capturedQueryFns = new Map<string, () => Promise<unknown>>();
const capturedEffects: Array<() => void | (() => void)> = [];
let captureEffectsEnabled = false;

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const nextSlot = <T,>(init: () => T): [HookState, number] => {
    const st = activeHookState.current;
    if (!st) throw new Error("Hook called outside test render");
    const idx = st.cursor++;
    if (idx >= st.slots.length) st.slots.push(init());
    return [st, idx];
  };
  return {
    ...actual,
    useState: <T,>(initial: T | (() => T)) => {
      const [st, idx] = nextSlot(() =>
        typeof initial === "function" ? (initial as () => T)() : initial,
      );
      const setter = (next: T | ((prev: T) => T)) => {
        st.slots[idx] =
          typeof next === "function" ? (next as (prev: T) => T)(st.slots[idx] as T) : next;
      };
      return [st.slots[idx] as T, setter] as const;
    },
    useRef: <T,>(initial: T) => {
      const [st, idx] = nextSlot(() => ({ current: initial }));
      return st.slots[idx] as { current: T };
    },
    useMemo: <T,>(factory: () => T, deps?: unknown[]) => {
      const [st, idx] = nextSlot(() => ({ value: factory(), deps }));
      const rec = st.slots[idx] as { value: T; deps?: unknown[] };
      const changed =
        !deps ||
        !rec.deps ||
        deps.length !== rec.deps.length ||
        deps.some((d, i) => !Object.is(d, rec.deps![i]));
      if (changed) {
        rec.value = factory();
        rec.deps = deps;
      }
      return rec.value;
    },
    useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) => {
      const [st, idx] = nextSlot(() => ({ fn, deps }));
      const rec = st.slots[idx] as { fn: T; deps?: unknown[] };
      const changed =
        !deps ||
        !rec.deps ||
        deps.length !== rec.deps.length ||
        deps.some((d, i) => !Object.is(d, rec.deps![i]));
      if (changed) {
        rec.fn = fn;
        rec.deps = deps;
      }
      return rec.fn;
    },
    useEffect: (cb: () => void | (() => void), deps?: unknown[]) => {
      const [st, idx] = nextSlot(() => ({ deps: undefined as unknown[] | undefined, ran: false }));
      const rec = st.slots[idx] as { deps?: unknown[]; ran: boolean };
      const changed =
        !rec.ran ||
        !deps ||
        !rec.deps ||
        deps.length !== rec.deps.length ||
        deps.some((d, i) => !Object.is(d, rec.deps![i]));
      if (changed) {
        rec.deps = deps;
        rec.ran = true;
        st.effects.push({ deps, cb });
        if (captureEffectsEnabled) capturedEffects.push(cb);
      }
    },
  };
});

vi.mock("react-native", () => ({
  View: "View",
  Text: "Text",
  ScrollView: "ScrollView",
  Pressable: "Pressable",
  TouchableOpacity: "TouchableOpacity",
  TextInput: "TextInput",
  ActivityIndicator: "ActivityIndicator",
  StyleSheet: { create: <T,>(styles: T): T => styles },
}));

vi.mock("@getpaseo/plugin/client/ui", () => {
  const Modal = Object.assign("Modal", { Content: "ModalContent" });
  return {
    ComposerPill: "ComposerPill",
    Action: "Action",
    Icon: "Icon",
    Modal,
    SidebarItem: "SidebarItem",
    SidebarRow: "SidebarRow",
    ScreenContainer: "ScreenContainer",
    PanelContainer: "PanelContainer",
    ScrollView: "HostScrollView",
    TextInput: "HostTextInput",
  };
});

vi.mock("@getpaseo/plugin/client", () => ({
  defineTranslations: (def: unknown) => ({ ...(def as Record<string, unknown>), message: (key: string) => key }),
  useWorkspace: (workspaceId: string, selector: (ws: unknown) => unknown) => mockUseWorkspace(workspaceId, selector),
  useSubscription: (def: { name: string; input: { parse: (v: unknown) => unknown } }, input: unknown, cb: (ev: unknown) => void) => mockUseSubscription(def, input, cb),
  useRpc: (def: { name: string }) => mockUseRpc(def),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@tanstack/react-query", () => ({
  useQuery: (opts: Record<string, unknown>) => mockUseQuery(opts),
  useMutation: (opts: Record<string, unknown>) => mockUseMutation(opts),
  useQueryClient: () => ({ invalidateQueries: mockInvalidateQueries }),
}));
import { makeRouteProfile } from "../../core/test/fixtures.js";
import { orchTeamsReadRpc } from "../shared/rpc.js";
import { tKey } from "../client/i18n.js";
import { DEFAULT_HOST_ROUTE_PROFILE, DEFAULT_LOGICAL_TEAMS } from "../shared/settings.js";
import { ActionButton, StatusBadge, WCAG_AA_TEXT_RATIO, contrastRatio } from "../client/ui-kit.js";
import {
  AccordionCard,
  TeamsScreen,
  buildRolePolicyBadges,
  formatHostRouteTitle,
} from "../client/screens/TeamsScreen.js";

function collectElements(
  node: unknown,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
  acc: Array<ReactElement<Record<string, unknown>>> = [],
): Array<ReactElement<Record<string, unknown>>> {
  if (!node || typeof node !== "object") return acc;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, predicate, acc);
    return acc;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if (el.props && typeof el.props === "object") {
    if (predicate(el)) acc.push(el);
    if (typeof el.type === "function") {
      const childState: HookState = { slots: [], cursor: 0, effects: [] };
      const prev = activeHookState.current;
      activeHookState.current = childState;
      try {
        const rendered = (el.type as (props: unknown) => unknown)(el.props);
        collectElements(rendered, predicate, acc);
      } finally {
        activeHookState.current = prev;
      }
    } else if ("children" in el.props) {
      collectElements(el.props.children, predicate, acc);
    }
  }
  return acc;
}

function renderWithState<T>(
  fn: () => T,
  existing?: HookState,
): { tree: T; state: HookState } {
  const state: HookState = existing ?? { slots: [], cursor: 0, effects: [] };
  state.cursor = 0;
  state.effects = [];
  const prev = activeHookState.current;
  activeHookState.current = state;
  let tree: T;
  try {
    tree = fn();
  } finally {
    activeHookState.current = prev;
  }
  for (const eff of state.effects) {
    eff.cb();
  }
  return { tree, state };
}

function findByTestId(tree: unknown, id: string) {
  return collectElements(tree, (el) => el.props.testID === id);
}

function flattenChildrenText(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(flattenChildrenText).join(" ");
  if (node && typeof node === "object" && "props" in node) {
    const el = node as ReactElement<Record<string, unknown>>;
    return flattenChildrenText(el.props?.children);
  }
  return "";
}

function collectText(tree: unknown): string {
  const texts = collectElements(tree, (el) => el.type === "Text");
  return texts.map((el) => flattenChildrenText(el.props.children)).join("\n");
}

describe("TeamsScreen regressions extracted from contracts.test.ts", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    mockUseWorkspace.mockReset();
    mockUseSubscription.mockReset();
    mockUseQuery.mockReset();
    mockUseMutation.mockReset();
    mockUseRpc.mockReset();
    mockInvalidateQueries.mockReset();
  });

  it("AUD-33: TeamsScreen reloadAll preserves auto-save baseline and uses stable item keys", () => {
    const src = readFileSync(
      path.join(process.cwd(), "packages/paseo-plugin/client/screens/TeamsScreen.tsx"),
      "utf8",
    );
    // Verify reloadAll restores/resets lastSaved*Ref and revision inside Promise.all(...).then(...)
    expect(src).toMatch(/const reloadAll = \(\) => \{[\s\S]*?Promise\.all\(\[teamsQuery\.refetch\(\), routesQuery\.refetch\(\)\]\)[\s\S]*?lastSavedTeamsJsonRef\.current = JSON\.stringify\(teamsData\.teams\);[\s\S]*?teamsRevisionRef\.current = teamsData\.revision;/);
    expect(src).toMatch(/lastSavedRoutesJsonRef\.current = JSON\.stringify\(routesData\.profile\);[\s\S]*?routesRevisionRef\.current = routesData\.revision;/);
    // Verify editable names/patterns are NOT used as React keys on editable cards
    expect(src).toContain("key={teamIds[index] ?? `team-slot-${index}`}");
    expect(src).toContain("key={anchorStableIds[index] ?? `anchor-slot-${index}`}");
    expect(src).toContain("key={dynamicStableIds[index] ?? `dynamic-slot-${index}`}");
    expect(src).not.toMatch(/key=\{item\.name\}/);
    expect(src).not.toMatch(/key=\{anchor\.role\}/);
    expect(src).not.toMatch(/key=\{role\.pattern\}/);
  });

  it("mobile UI regressions: TeamsScreen guards mobile inputs and header", () => {
    // TeamsScreen mobile header, fs() fallbacks, and multiline/field safeguards
    const teamsSrc = readFileSync(
      path.join(process.cwd(), "packages/paseo-plugin/client/screens/TeamsScreen.tsx"),
      "utf8",
    );
    expect(teamsSrc).toMatch(/function fs\([\s\S]*?\): number \{/);
    expect(teamsSrc).toContain("sm: 12");
    expect(teamsSrc).toContain("base: 14");
    expect(teamsSrc).toContain("numberOfLines={layout.compact ? 4 : 2}");
    expect(teamsSrc).toContain("scrollEnabled");
    expect(teamsSrc).toContain("minHeight: layout.compact ? 104 : 58");
    expect(teamsSrc).toContain("maxHeight: 200");
    expect(teamsSrc).toContain('lineHeight: Math.round(fs(theme, "base") * 1.45)');
    expect(teamsSrc).toContain("numberOfLines={multiline ? 3 : 1}");
    expect(teamsSrc).toContain("minHeight: multiline ? 88 : (layout.compact ? 44 : 38)");
    expect(teamsSrc).toContain("minHeight: layout.compact ? 44 : 38");
    expect(teamsSrc).not.toContain("minHeight: 34,");
    expect(teamsSrc).toContain("numberOfLines={expanded ? undefined : 2}");
    expect(teamsSrc).toContain("paddingTop: layout.compact ? 12 : 20");
    expect(teamsSrc).toMatch(/\{!layout\.compact \? \([\s\S]*?t\("teams\.title"\)[\s\S]*?\) : null\}/);
  });

  it("UX Stage 2 (P2-8, P2-9): TeamsScreen verifies scopeHint, deduplicates read-only badges, collapses AI drawer on compact, reserves workspace slot height, renders muted auto-save caption, and removes (local) host ambiguity", () => {
    const flatStyle = (el: ReactElement<Record<string, unknown>>): Record<string, unknown> => {
      const style = el.props.style;
      const resolved = typeof style === "function" ? style({ pressed: false }) : style;
      return Array.isArray(resolved)
        ? Object.assign({}, ...resolved.filter(Boolean))
        : ((resolved as Record<string, unknown> | undefined) ?? {});
    };
    const paseoDark = {
      colors: {
        surface0: "rgb(20, 23, 22)",
        surface1: "rgb(30, 33, 32)",
        surface2: "rgb(39, 42, 41)",
        border: "rgb(56, 62, 60)",
        foreground: "rgb(236, 239, 238)",
        foregroundMuted: "rgb(160, 168, 165)",
        accent: "rgb(32, 116, 74)",
        accentForeground: "rgb(255, 255, 255)",
        statusSuccess: "rgb(58, 158, 108)",
        statusWarning: "rgb(192, 150, 100)",
        statusDanger: "rgb(216, 132, 123)",
      },
      fontSize: { sm: 12, base: 14, lg: 16, "2xl": 20, code: 12 },
    };
    const paseoLight = {
      colors: {
        surface0: "#ffffff",
        surface1: "#f4f6f5",
        surface2: "#e8ecea",
        border: "#cdd4d1",
        foreground: "#171c1a",
        foregroundMuted: "#55605c",
        accent: "#20744a",
        accentForeground: "#ffffff",
        statusSuccess: "#1f7a4c",
        statusWarning: "#c09664",
        statusDanger: "#d8847b",
      },
      fontSize: { sm: 12, base: 14, lg: 16, "2xl": 20, code: 12 },
    };

    // 1) Pure helpers & i18n verification
    expect(tKey("zh", "teams.scopeHint")).not.toContain("拓扑深度编辑");
    expect(tKey("en", "teams.scopeHint")).toContain("Captain Profile binding");
    expect(buildRolePolicyBadges("read-only", "read-only")).toEqual([
      { label: "read-only", tone: "neutral" },
    ]);
    expect(buildRolePolicyBadges("worktree", "scoped-writer")).toEqual([
      { label: "worktree", tone: "neutral" },
      { label: "scoped-writer", tone: "neutral" },
    ]);
    expect(formatHostRouteTitle("local", "venti-test", tKey("en", "teams.hostCurrentDaemonTag"))).toBe(
      "venti-test · current daemon",
    );
    expect(formatHostRouteTitle("local", "venti-test", tKey("zh", "teams.hostCurrentDaemonTag"))).toBe(
      "venti-test · 当前守护进程",
    );
    expect(formatHostRouteTitle("local", "venti-test", tKey("en", "teams.hostCurrentDaemonTag"))).not.toContain(
      "(local)",
    );
    expect(formatHostRouteTitle("local", "local", tKey("en", "teams.hostCurrentDaemonTag"))).toBe(
      "current daemon",
    );
    expect(formatHostRouteTitle("win-gpu", "Windows GPU", tKey("en", "teams.hostCurrentDaemonTag"))).toBe(
      "Windows GPU (win-gpu)",
    );

    mockUseRpc.mockImplementation(() => async () => ({}));
    mockUseMutation.mockReturnValue({
      mutate: () => undefined,
      mutateAsync: async () => undefined,
      isPending: false,
    });
    mockUseQuery.mockImplementation((opts) => {
      const key = opts.queryKey as readonly unknown[];
      if (key[1] === "teams") {
        return {
          data: { teams: DEFAULT_LOGICAL_TEAMS, revision: "rev-1" },
          isPending: false,
          isError: false,
          error: null,
          refetch: async () => ({ data: { teams: DEFAULT_LOGICAL_TEAMS, revision: "rev-1" } }),
        };
      }
      if (key[1] === "routes") {
        return {
          data: { profile: makeRouteProfile(), revision: "rev-1" },
          isPending: false,
          isError: false,
          error: null,
          refetch: async () => ({ data: { profile: makeRouteProfile(), revision: "rev-1" } }),
        };
      }
      if (key[1] === "catalog") {
        return {
          data: {
            hosts: [
              { hostId: "local", label: "venti-test", online: true, os: "linux", capabilities: ["linux"] },
              { hostId: "win-1", label: "WinBox", online: true, os: "windows", capabilities: ["windows", "gui"] },
            ],
            providers: [],
            workspaces: [],
          },
          isPending: false,
          isError: false,
          error: null,
          refetch: async () => undefined,
        };
      }
      return { data: undefined, isPending: false, isError: false, error: null, refetch: async () => undefined };
    });

    for (const theme of [paseoDark, paseoLight]) {
      // 2) Compact layout: AI assist drawer defaults to collapsed, auto-save hint is muted caption (not StatusBadge)
      const compactState: HookState = { slots: [], cursor: 0, effects: [] };
      const compactRender = renderWithState(
        () =>
          TeamsScreen({
            theme: theme as never,
            layout: { compact: true } as never,
            params: {},
            navigation: undefined,
          } as never),
        compactState,
      );
      const compactAssistToggle = collectElements(
        compactRender.tree,
        (el) => el.props.testID === "teams-assist-toggle-btn",
      )[0]!;
      expect(compactAssistToggle.props.accessibilityState).toEqual({ expanded: false });
      expect(
        collectElements(compactRender.tree, (el) => el.props.testID === "teams-assist-card"),
      ).toHaveLength(0);

      const autoSaveHint = collectElements(
        compactRender.tree,
        (el) => el.props.testID === "teams-autosave-hint",
      )[0]!;
      expect(autoSaveHint.type).toBe("Text");
      expect(autoSaveHint.props.children).toBe("teams.autoSaveValid");
      expect(
        contrastRatio(String(flatStyle(autoSaveHint).color ?? ""), theme.colors.surface0),
      ).toBeGreaterThanOrEqual(WCAG_AA_TEXT_RATIO);
      const neutralSaveBadge = collectElements(
        compactRender.tree,
        (el) => el.type === StatusBadge && el.props.label === "teams.autoSaveValid",
      );
      expect(neutralSaveBadge).toHaveLength(0);

      // 3) Desktop layout: AI assist drawer ALSO defaults to collapsed; opens on toggle & reserves workspace height
      const desktopState: HookState = { slots: [], cursor: 0, effects: [] };
      const desktopRender = renderWithState(
        () =>
          TeamsScreen({
            theme: theme as never,
            layout: { compact: false } as never,
            params: {},
            navigation: undefined,
          } as never),
        desktopState,
      );
      const desktopAssistToggle = collectElements(
        desktopRender.tree,
        (el) => el.props.testID === "teams-assist-toggle-btn",
      )[0]!;
      expect(desktopAssistToggle.props.accessibilityState).toEqual({ expanded: false });
      expect(
        collectElements(desktopRender.tree, (el) => el.props.testID === "teams-assist-card"),
      ).toHaveLength(0);
      (desktopAssistToggle.props.onPress as () => void)();
      const desktopOpenRender = renderWithState(
        () =>
          TeamsScreen({
            theme: theme as never,
            layout: { compact: false } as never,
            params: {},
            navigation: undefined,
          } as never),
        desktopState,
      );
      expect(
        collectElements(desktopOpenRender.tree, (el) => el.type === "View" && el.props.testID === "teams-assist-card"),
      ).toHaveLength(1);
      const wsSlot = collectElements(
        desktopOpenRender.tree,
        (el) => el.props.testID === "teams-assist-workspace-slot",
      )[0]!;
      expect(Number(flatStyle(wsSlot).minHeight ?? 0)).toBeGreaterThanOrEqual(62);
      const wsPlaceholder = collectElements(
        desktopOpenRender.tree,
        (el) => el.props.testID === "teams-assist-workspace-placeholder",
      )[0]!;
      expect(Number(flatStyle(wsPlaceholder).minHeight ?? 0)).toBeGreaterThanOrEqual(36);

      // 4) Re-render after initial useEffect hydrates teamsDraft/routesDraft, then switch to Anchors sub-tab
      const hydratedDesktopRender = renderWithState(
        () =>
          TeamsScreen({
            theme: theme as never,
            layout: { compact: false } as never,
            params: {},
            navigation: undefined,
          } as never),
        desktopState,
      );
      const subTabs = collectElements(
        hydratedDesktopRender.tree,
        (el) => el.props.testID === "teams-sub-tabs",
      )[0]!;
      (subTabs.props.onChange as (id: string) => void)("anchors");
      const anchorsRender = renderWithState(
        () =>
          TeamsScreen({
            theme: theme as never,
            layout: { compact: false } as never,
            params: {},
            navigation: undefined,
          } as never),
        desktopState,
      );
      const reviewerCard = collectElements(
        anchorsRender.tree,
        (el) => el.props.testID === "anchor-card-reviewer",
      )[0]!;
      const reviewerBadges = (reviewerCard.props.badges as Array<{ label: string }>).filter(
        (b) => b.label === "read-only",
      );
      expect(reviewerBadges).toHaveLength(1);

      // 5) Switch to Dynamic sub-tab: researcher-* and principal each have only ONE "read-only" badge
      const subTabs2 = collectElements(
        anchorsRender.tree,
        (el) => el.props.testID === "teams-sub-tabs",
      )[0]!;
      (subTabs2.props.onChange as (id: string) => void)("dynamic");
      const dynamicRender = renderWithState(
        () =>
          TeamsScreen({
            theme: theme as never,
            layout: { compact: false } as never,
            params: {},
            navigation: undefined,
          } as never),
        desktopState,
      );
      const researcherCard = collectElements(
        dynamicRender.tree,
        (el) => el.props.testID === "dynamic-card-researcher-*",
      )[0]!;
      expect(
        (researcherCard.props.badges as Array<{ label: string }>).filter((b) => b.label === "read-only"),
      ).toHaveLength(1);
      const principalCard = collectElements(
        dynamicRender.tree,
        (el) => el.props.testID === "dynamic-card-principal",
      )[0]!;
      expect(
        (principalCard.props.badges as Array<{ label: string }>).filter((b) => b.label === "read-only"),
      ).toHaveLength(1);

      // 6) Switch to Host Routes tab: local daemon host does NOT display "(local)"
      const routesTab = collectElements(
        dynamicRender.tree,
        (el) => el.props.testID === "teams-tab-routes",
      )[0]!;
      (routesTab.props.onPress as () => void)();
      const routesRender = renderWithState(
        () =>
          TeamsScreen({
            theme: theme as never,
            layout: { compact: false } as never,
            params: {},
            navigation: undefined,
          } as never),
        desktopState,
      );
      const localHostCard = collectElements(
        routesRender.tree,
        (el) => el.props.testID === "host-card-local",
      )[0]!;
      expect(String(localHostCard.props.title)).toBe("venti-test · teams.hostCurrentDaemonTag");
      expect(String(localHostCard.props.title)).not.toContain("(local)");
      const winHostCard = collectElements(
        routesRender.tree,
        (el) => el.props.testID === "host-card-win-1",
      )[0]!;
      expect(String(winHostCard.props.title)).toBe("WinBox (win-1)");
    }
  });

  it("CUA-R1 P3: TeamsScreen polish (disabled send button, referencedByTeam, dynamic & host ID hints, resetDefaults)", () => {
    const theme = {
      colors: {
        surface0: "#101010",
        surface1: "#181818",
        surface2: "#222222",
        border: "#333333",
        foreground: "#ffffff",
        foregroundMuted: "#999999",
        accent: "#0088ff",
        accentForeground: "#111",
        statusSuccess: "#0c6",
        statusWarning: "#fa0",
        statusDanger: "#f33",
      },
      fontSize: { sm: 12, base: 14, lg: 16, xl: 18, "2xl": 20, code: 12 },
    };
    // 4) P3: TeamsScreen disabled send button uses surface2 + border + mutedForeground;
    //    windows-ui-tester badge shows referencedByTeam when unbound; dynamic & host ID hints rendered
    const routeProfileWithoutWin = {
      ...DEFAULT_HOST_ROUTE_PROFILE,
      tiers: { ...DEFAULT_HOST_ROUTE_PROFILE.tiers },
    };
    mockUseRpc.mockImplementation((def) => async () => {
      if (def.name === orchTeamsReadRpc.name) return { teams: DEFAULT_LOGICAL_TEAMS, revision: "t1", source: "defaults" };
      return {};
    });
    mockUseQuery.mockImplementation((opts) => {
      const key = opts.queryKey as readonly unknown[];
      if (key[0] === "orchestrator" && key[1] === "teams") {
        return { data: { teams: DEFAULT_LOGICAL_TEAMS, revision: "t1", source: "defaults" }, isPending: false, isError: false, refetch: async () => undefined };
      }
      if (key[0] === "orchestrator" && key[1] === "routes") {
        return { data: { profile: routeProfileWithoutWin, revision: "r1", source: "defaults" }, isPending: false, isError: false, refetch: async () => undefined };
      }
      if (key[0] === "orchestrator" && key[1] === "catalog") {
        return {
          data: {
            hosts: [{ hostId: "local", label: "venti-test", online: true, os: "windows", capabilities: [] }],
            providers: [{ hostId: "local", provider: "antigravity", ready: true, models: [{ id: "gemini-4-neon" }] }],
            workspaces: [{ id: "ws-1", title: "Demo", directory: "/repo" }],
          },
          isPending: false,
          isError: false,
          refetch: async () => undefined,
        };
      }
      return { data: undefined, isPending: false, isError: false, refetch: async () => undefined };
    });
    mockUseMutation.mockImplementation(() => ({ isPending: false, mutate: () => undefined, mutateAsync: async () => undefined }));

    const tsState: HookState = { slots: [], cursor: 0, effects: [] };
    renderWithState(
      () => TeamsScreen({ theme: theme as never, layout: { compact: false } as never, params: {}, navigation: undefined } as never),
      tsState,
    );
    const hydrated = renderWithState(
      () => TeamsScreen({ theme: theme as never, layout: { compact: false } as never, params: {}, navigation: undefined } as never),
      tsState,
    );

    const topTabs = collectElements(hydrated.tree, (el) => el.props.testID === "teams-screen-tabs")[0]!;
    expect(topTabs.props.role).toBe("tablist");
    expect(topTabs.props.accessibilityRole).toBe("tablist");
    const topTabButtons = collectElements(topTabs, (el) => el.props.accessibilityRole === "tab");
    const topRoutesTab = collectElements(topTabs, (el) => el.props.testID === "teams-tab-routes")[0]!;
    expect(topTabButtons[0]!.props["aria-selected"]).toBe(true);
    expect(topTabButtons[1]!.props["aria-selected"]).toBe(false);
    expect(topRoutesTab.props["aria-selected"]).toBe(false);

    // Open global AI drawer to inspect disabled send button styling
    (collectElements(hydrated.tree, (el) => el.props.testID === "teams-assist-toggle-btn")[0]!.props.onPress as () => void)();
    const withDrawer = renderWithState(
      () => TeamsScreen({ theme: theme as never, layout: { compact: false } as never, params: {}, navigation: undefined } as never),
      tsState,
    );
    const sendBtn = collectElements(withDrawer.tree, (el) => el.props.testID === "teams-assist-send")[0]!;
    const sendStyle =
      typeof sendBtn.props.style === "function"
        ? (sendBtn.props.style as (s: { pressed: boolean }) => Record<string, unknown>)({ pressed: false })
        : (sendBtn.props.style as Record<string, unknown>);
    expect(sendStyle.backgroundColor).toBe(theme.colors.surface2);
    expect(sendStyle.borderColor).toBe(theme.colors.border);
    const sendText = collectElements(sendBtn, (el) => el.type === "Text")[0]!;
    expect((sendText.props.style as { color?: string }).color).toBe(theme.colors.foregroundMuted);

    // Switch to tiers tab -> windows-ui-tester shows referencedByTeam instead of inUse
    const subTabs = collectElements(withDrawer.tree, (el) => el.props.testID === "teams-sub-tabs")[0]!;
    (subTabs.props.onChange as (id: string) => void)("tiers");
    const tiersRender = renderWithState(
      () => TeamsScreen({ theme: theme as never, layout: { compact: false } as never, params: {}, navigation: undefined } as never),
      tsState,
    );
    const winTierCard = collectElements(
      tiersRender.tree,
      (el) => el.type === AccordionCard && el.props.title === "windows-ui-tester",
    )[0]!;
    const winBadgeLabels = (winTierCard.props.badges as Array<{ label: string }>).map((b) => b.label);
    expect(winBadgeLabels).toContain("teams.referencedByTeam");
    expect(winBadgeLabels).not.toContain("teams.inUse");

    // Switch to dynamic tab -> * hint rendered
    (collectElements(tiersRender.tree, (el) => el.props.testID === "teams-sub-tabs")[0]!.props.onChange as (id: string) => void)("dynamic");
    const dynRender = renderWithState(
      () => TeamsScreen({ theme: theme as never, layout: { compact: false } as never, params: {}, navigation: undefined } as never),
      tsState,
    );
    expect(collectElements(dynRender.tree, (el) => el.props.testID === "teams-dynamic-pattern-hint")).toHaveLength(1);

    // Switch to routes tab & expand planner-fast -> host ID local hint rendered + aria-selected synced
    (collectElements(dynRender.tree, (el) => el.props.testID === "teams-tab-routes")[0]!.props.onPress as () => void)();
    const routesRender = renderWithState(
      () => TeamsScreen({ theme: theme as never, layout: { compact: false } as never, params: {}, navigation: undefined } as never),
      tsState,
    );
    const routesTabSelected = collectElements(routesRender.tree, (el) => el.props.testID === "teams-tab-routes")[0]!;
    expect(routesTabSelected.props["aria-selected"]).toBe(true);
    const plannerRouteCard = collectElements(
      routesRender.tree,
      (el) => el.type === AccordionCard && el.props.title === "planner-fast",
    )[0]!;
    (plannerRouteCard.props.onToggle as () => void)();
    const expandedRouteRender = renderWithState(
      () => TeamsScreen({ theme: theme as never, layout: { compact: false } as never, params: {}, navigation: undefined } as never),
      tsState,
    );
    expect(collectElements(expandedRouteRender.tree, (el) => el.props.testID === "route-host-id-hint-planner-fast")).toHaveLength(1);

    // F-04: resetDefaults is now gated behind ConfirmModal (no draft change until confirmed)
    const resetBtn = collectElements(
      expandedRouteRender.tree,
      (el) => el.type === ActionButton && el.props.label === "teams.resetDefaults",
    )[0]!;
    (resetBtn.props.onPress as () => void)();
    const confirmOpenRender = renderWithState(
      () => TeamsScreen({ theme: theme as never, layout: { compact: false } as never, params: {}, navigation: undefined } as never),
      tsState,
    );
    expect(collectElements(confirmOpenRender.tree, (el) => el.props.testID === "orch-confirm-modal")).toHaveLength(1);
    (collectElements(confirmOpenRender.tree, (el) => el.props.testID === "orch-confirm-modal-confirm")[0]!.props.onPress as () => void)();
    const afterResetRender = renderWithState(
      () => TeamsScreen({ theme: theme as never, layout: { compact: false } as never, params: {}, navigation: undefined } as never),
      tsState,
    );
    const resetPlannerCard = collectElements(
      afterResetRender.tree,
      (el) => el.type === AccordionCard && el.props.title === "planner-fast",
    )[0]!;
    expect(String(resetPlannerCard.props.subtitle)).toContain("antigravity");
    expect(String(resetPlannerCard.props.subtitle)).not.toContain("deepseek-harness-native");
  });

  it("Wave 3C: slim Overview, clickable counters, 1280px Master-Detail split across all 4 sections, 390px accordion fallback, 4 ConfirmModals, and zh i18n", () => {
    const mockCatalog = {
      hosts: [{ hostId: "local", label: "Local", online: true, os: "linux", capabilities: ["node"] }],
      providers: [{ hostId: "local", provider: "antigravity", ready: true, models: [{ id: "m1", label: "Model 1" }] }],
      workspaces: [{ id: "ws-1", title: "WS 1", directory: "/repo" }],
    };
    const mockTeams = [
      {
        name: "alpha",
        description: "Primary team",
        maxActiveMembers: 4,
        defaultMode: "contract",
        defaultGate: "risk-gate",
        mergeStrategy: "rebase",
        orchestratorTier: "core-builder",
        tiers: {
          "core-builder": { summary: "Core", forbid: [], requiredCapabilities: [], optional: false },
          reviewer: { summary: "Rev", forbid: [], requiredCapabilities: [], optional: false },
        },
        anchors: [
          { role: "reviewer-1", tier: "reviewer", isolation: "read-only", toolPolicy: "read-only", singleton: true, instructions: "Review PRs" },
        ],
        dynamicRoles: [
          { pattern: "eng-*", tier: "core-builder", upgradeTiers: ["reviewer"], isolation: "shared-soft", toolPolicy: "read-write", maxInstances: 3, instructions: "Build" },
        ],
      },
      {
        name: "beta",
        description: "Secondary team",
        maxActiveMembers: 2,
        defaultMode: "team",
        defaultGate: "auto",
        mergeStrategy: "merge",
        orchestratorTier: "core-builder",
        tiers: {
          "core-builder": { summary: "Core", forbid: [], requiredCapabilities: [], optional: false },
        },
        anchors: [],
        dynamicRoles: [],
      },
    ];
    const mockRoutes = {
      tiers: {
        "core-builder": {
          host: "local",
          os: "linux",
          transportMode: "direct-mcp",
          capabilities: ["node"],
          maxConcurrency: 2,
          primary: { provider: "antigravity", model: "m1" },
          fallback: [{ on: ["RATE_LIMIT"], provider: "openai", model: "gpt" }],
        },
      },
      hosts: { local: { role: "coordinator", capabilities: ["node"] } },
    };
    mockUseQuery.mockImplementation((opts) => {
      const key = opts.queryKey as readonly unknown[];
      if (key[1] === "teams") return { data: { teams: mockTeams, revision: "1" }, isPending: false, isError: false, refetch: async () => undefined };
      if (key[1] === "routes") return { data: { profile: mockRoutes, revision: "1" }, isPending: false, isError: false, refetch: async () => undefined };
      if (key[1] === "catalog") return { data: mockCatalog, isPending: false, isError: false, refetch: async () => undefined };
      return { data: undefined, isPending: false, isError: false, refetch: async () => undefined };
    });
    mockUseMutation.mockImplementation(() => ({ mutate: vi.fn(), mutateAsync: async () => ({}), isPending: false }));
    const theme = {
      colors: {
        surface0: "#ffffff",
        surface1: "#f4f6f5",
        surface2: "#e8ecea",
        border: "#cdd4d1",
        foreground: "#171c1a",
        foregroundMuted: "#55605c",
        accent: "#20744a",
        accentForeground: "#ffffff",
        statusSuccess: "#1f7a4c",
        statusWarning: "#9b6b00",
        statusDanger: "#b42318",
      },
      fontSize: { sm: 12, base: 14, lg: 16, "2xl": 20, code: 12 },
    };
    const prevLocale = mockLocale;
    mockLocale = "zh";
    try {
      // 1) Wide 1280px mode
      const wideState: HookState = { slots: [], cursor: 0, effects: [] };
      const renderWide = () =>
        renderWithState(
          () => TeamsScreen({ theme: theme as never, layout: { compact: false } as never, params: {}, navigation: undefined } as never),
          wideState,
        );
      let w = renderWide();
      // Hydrate drafts
      w = renderWide();
      // Trigger root onLayout(1280)
      (w.tree as ReactElement<{ onLayout: (e: { nativeEvent: { layout: { width: number } } }) => void }>).props.onLayout({
        nativeEvent: { layout: { width: 1280 } },
      });
      w = renderWide();

      // Overview slim card + default-collapsed policy & orchestrator tier editors + danger zone
      expect(findByTestId(w.tree, "teams-overview-card")).toHaveLength(1);
      expect(findByTestId(w.tree, "teams-edit-policy-panel")).toHaveLength(0);
      expect(findByTestId(w.tree, "teams-orchestrator-tier-picker")).toHaveLength(0);
      (findByTestId(w.tree, "teams-edit-policy-toggle")[0]!.props.onPress as () => void)();
      w = renderWide();
      expect(findByTestId(w.tree, "teams-edit-policy-panel")).toHaveLength(1);
      expect(findByTestId(w.tree, "teams-orchestrator-tier-picker")).toHaveLength(0);
      (findByTestId(w.tree, "teams-edit-policy-toggle")[0]!.props.onPress as () => void)();
      w = renderWide();
      expect(
        collectElements(w.tree, (el) => el.type === "View" && el.props.testID === "teams-danger-zone"),
      ).toHaveLength(1);

      // Remove team & Reset teams both gated behind ConfirmModal
      (findByTestId(w.tree, "teams-remove-team-btn")[0]!.props.onPress as () => void)();
      w = renderWide();
      expect(findByTestId(w.tree, "orch-confirm-modal")).toHaveLength(1);
      (findByTestId(w.tree, "orch-confirm-modal-cancel")[0]!.props.onPress as () => void)();
      w = renderWide();
      expect(findByTestId(w.tree, "orch-confirm-modal")).toHaveLength(0);

      (findByTestId(w.tree, "teams-reset-defaults-btn")[0]!.props.onPress as () => void)();
      w = renderWide();
      expect(findByTestId(w.tree, "orch-confirm-modal")).toHaveLength(1);
      (findByTestId(w.tree, "orch-confirm-modal-cancel")[0]!.props.onPress as () => void)();
      w = renderWide();

      // Clickable health counter jumps directly to Tiers tab, wide split active with first item auto-selected
      (findByTestId(w.tree, "teams-health-tiers-btn")[0]!.props.onPress as () => void)();
      w = renderWide();
      expect(findByTestId(w.tree, "teams-tiers-split-wide")).toHaveLength(1);
      expect(collectElements(w.tree, (el) => el.type === "View" && el.props.testID === "tier-detail-core-builder")).toHaveLength(1);
      expect(collectText(w.tree)).toContain("teams.providerLabel");
      expect(collectText(w.tree)).not.toContain("\nProvider\n");

      // Anchors wide split auto-selects first anchor
      (findByTestId(w.tree, "teams-sub-tabs")[0]!.props.onChange as (id: string) => void)("anchors");
      w = renderWide();
      expect(findByTestId(w.tree, "teams-anchors-split-wide")).toHaveLength(1);
      expect(collectElements(w.tree, (el) => el.type === "View" && el.props.testID === "anchor-card-reviewer-1")).toHaveLength(1);

      // Dynamic wide split auto-selects first dynamic role
      (findByTestId(w.tree, "teams-sub-tabs")[0]!.props.onChange as (id: string) => void)("dynamic");
      w = renderWide();
      expect(findByTestId(w.tree, "teams-dynamic-split-wide")).toHaveLength(1);
      expect(collectElements(w.tree, (el) => el.type === "View" && el.props.testID === "dynamic-card-eng-*")).toHaveLength(1);

      // Host Routes wide split auto-selects first route, localizes Fallback #1, and gates Remove route behind ConfirmModal
      (findByTestId(w.tree, "teams-tab-routes")[0]!.props.onPress as () => void)();
      w = renderWide();
      expect(findByTestId(w.tree, "teams-routes-split-wide")).toHaveLength(1);
      expect(collectElements(w.tree, (el) => el.type === "View" && el.props.testID === "route-detail-core-builder")).toHaveLength(1);
      expect(collectText(w.tree)).toContain("teams.fallbackTitle");
      expect(collectText(w.tree)).not.toContain("Fallback #1");
      expect(collectText(w.tree)).not.toContain("Fallback Provider");
      expect(collectText(w.tree)).not.toContain("Fallback Model");
      (findByTestId(w.tree, "route-remove-btn-core-builder")[0]!.props.onPress as () => void)();
      w = renderWide();
      expect(findByTestId(w.tree, "orch-confirm-modal")).toHaveLength(1);
      (findByTestId(w.tree, "orch-confirm-modal-cancel")[0]!.props.onPress as () => void)();
      w = renderWide();

      // 2) Narrow 390px mode degrades seamlessly to single-column accordions
      const narrowState: HookState = { slots: [], cursor: 0, effects: [] };
      const renderNarrow = () =>
        renderWithState(
          () => TeamsScreen({ theme: theme as never, layout: { compact: true } as never, params: {}, navigation: undefined } as never),
          narrowState,
        );
      let n = renderNarrow();
      n = renderNarrow();
      (n.tree as ReactElement<{ onLayout: (e: { nativeEvent: { layout: { width: number } } }) => void }>).props.onLayout({
        nativeEvent: { layout: { width: 390 } },
      });
      n = renderNarrow();
      (findByTestId(n.tree, "teams-health-anchors-btn")[0]!.props.onPress as () => void)();
      n = renderNarrow();
      expect(findByTestId(n.tree, "teams-anchors-split-narrow")).toHaveLength(1);
      expect(collectElements(n.tree, (el) => el.type === "View" && el.props.testID === "anchor-card-reviewer-1")).toHaveLength(1);
      // Confirm mobile >=44px touch targets on overview health buttons and AI toggle
      (findByTestId(n.tree, "teams-sub-tabs")[0]!.props.onChange as (id: string) => void)("overview");
      n = renderNarrow();
      const aiToggleStyle = (findByTestId(n.tree, "teams-assist-toggle-btn")[0]!.props.style as (s: { pressed: boolean }) => Record<string, unknown>)({ pressed: false });
      expect(aiToggleStyle.minHeight).toBeGreaterThanOrEqual(44);
    } finally {
      mockLocale = prevLocale;
    }
  });
});
