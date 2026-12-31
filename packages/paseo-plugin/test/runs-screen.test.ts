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
import { orchNoteReadRpc } from "../shared/rpc.js";
import { DEFAULT_LOGICAL_TEAMS } from "../shared/settings.js";
import { tKey } from "../client/i18n.js";
import { ErrorBanner, KeyValueRow, WCAG_AA_TEXT_RATIO, contrastRatio } from "../client/ui-kit.js";
import { RunsScreen } from "../client/screens/RunsScreen.js";
import { ActivityView } from "../client/command-center/ActivityView.js";
import { makeRunState } from "../../core/test/fixtures.js";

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
  activeHookState.current = state;
  try {
    const tree = fn();
    return { tree, state };
  } finally {
    activeHookState.current = null;
  }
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

describe("RunsScreen regressions extracted from contracts.test.ts", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    mockUseWorkspace.mockReset();
    mockUseSubscription.mockReset();
    mockUseQuery.mockReset();
    mockUseMutation.mockReset();
    mockUseRpc.mockReset();
    mockInvalidateQueries.mockReset();
  });

  it("M2D-04: RunsScreen isolates feed/logs ActivityView state, gates logsQuery polling, renders logs pending/error, and localizes controls", async () => {
    const theme = {
      colors: {
        surface0: "#101010",
        surface1: "#181818",
        surface2: "#222222",
        border: "#333333",
        foreground: "#ffffff",
        foregroundMuted: "#999999",
        accent: "#0088ff",
        accentForeground: "#ffffff",
        statusSuccess: "#00aa00",
        statusWarning: "#ffaa00",
        statusDanger: "#ff4444",
      },
      fontSize: { sm: 12, base: 14, lg: 16, "2xl": 20, code: 12 },
    };
    const activeRun = makeRunState({ runId: "run-ui-1", status: "active", repoRoot: "/tmp/repo-ui" });
    const pausedRun = makeRunState({ runId: "run-ui-2", status: "paused", repoRoot: "/tmp/repo-ui" });
    const toSummary = (r: typeof activeRun) => ({
      runId: r.runId,
      teamName: r.teamName,
      mode: r.mode,
      gate: r.gate,
      status: r.status,
      repoRoot: r.repoRoot,
      baseBranch: r.baseBranch,
      integrationBranch: r.integrationBranch,
      workspaceId: "ws-ui",
      taskCount: 1,
      activeTaskCount: r.status === "active" ? 1 : 0,
      stalledTaskCount: 0,
      activeMemberCount: 1,
      pendingApprovalCount: 0,
      updatedAt: r.updatedAt,
    });

    const readNoteSpy = vi.fn(async () => ({
      key: "plan",
      title: "Architecture Plan",
      body: "Plan body text",
      revision: 1,
      updatedAt: 1_700_000_000_000,
    }));
    const logsRefetchSpy = vi.fn(async () => undefined);
    let runsList: Array<ReturnType<typeof toSummary>> = [];
    let logsQueryMode: "pending" | "error" | "ok" = "ok";
    const capturedLogsOpts: Array<Record<string, unknown>> = [];

    mockUseSubscription.mockReturnValue({ status: "live" });
    mockUseRpc.mockImplementation((def) => {
      if (def.name === orchNoteReadRpc.name) return readNoteSpy;
      return async () => ({});
    });
    mockUseMutation.mockImplementation(() => ({
      mutate: () => undefined,
      mutateAsync: async () => undefined,
      isPending: false,
    }));
    mockUseSubscription.mockReturnValue({ status: "live" });
    mockUseQuery.mockImplementation((opts) => {
      const key = opts.queryKey as readonly unknown[];
      if (key[1] === "runs") {
        return { data: { runs: runsList }, isPending: false, isError: false, error: null, refetch: async () => undefined };
      }
      if (key[1] === "catalog") {
        return { data: { workspaces: [], hosts: [] }, isPending: false, isError: false, error: null, refetch: async () => undefined };
      }
      if (key[1] === "teams") {
        return { data: { teams: DEFAULT_LOGICAL_TEAMS }, isPending: false, isError: false, error: null, refetch: async () => undefined };
      }
      if (key[1] === "run") {
        return {
          data: {
            run: activeRun,
            events: [
              { seq: 1, runId: activeRun.runId, at: 1_700_000_000_001, type: "run.created", teamName: activeRun.teamName, mode: activeRun.mode, gate: activeRun.gate },
            ],
            eventsTruncated: false,
            totalEvents: 1,
            commLog: [
              { seq: 2, at: 1_700_000_000_002, fromRole: "captain", toRole: "engineer-1", kind: "direct", text: "Start task", deliveryStatus: "delivered" },
            ],
            commTruncated: false,
            totalComm: 1,
            sharedNotes: [
              { key: "plan", title: "Architecture Plan", updatedAt: 1_700_000_000_003, updatedByRole: "captain", revision: 1 },
            ],
          },
          isPending: false,
          isError: false,
          error: null,
          refetch: async () => undefined,
        };
      }
      if (key[1] === "logs") {
        capturedLogsOpts.push(opts);
        if (logsQueryMode === "pending") {
          return { data: undefined, isPending: true, isError: false, error: null, refetch: logsRefetchSpy };
        }
        if (logsQueryMode === "error") {
          return { data: undefined, isPending: false, isError: true, error: new Error("logs rpc down"), refetch: logsRefetchSpy };
        }
        return {
          data: {
            entries: [
              { ts: "2026-12-29T00:00:00.000Z", level: "warn", scope: "engine", event: "slow_tick", message: "tick took 500ms" },
            ],
          },
          isPending: false,
          isError: false,
          error: null,
          refetch: logsRefetchSpy,
        };
      }
      return { data: undefined, isPending: false, isError: false, error: null, refetch: async () => undefined };
    });

    const screenProps = {
      theme,
      layout: { compact: false },
      params: { runId: activeRun.runId },
      navigation: undefined,
    };

    // 1) Empty state with filter === "all" shows runs.emptyAllDesc (not runs.emptyFilterDesc)
    const emptyStateRender = renderWithState(() =>
      RunsScreen(screenProps as never),
    );
    const emptyTexts = collectElements(emptyStateRender.tree, (el) => el.type === "Text").map(
      (el) => String(el.props.children ?? ""),
    );
    expect(emptyTexts).toContain("runs.emptyAllDesc");
    expect(emptyTexts).not.toContain("runs.emptyFilterDesc");

    // 2) With active + paused runs, verify localized controls and 'feed' tab state
    runsList = [toSummary(activeRun), toSummary(pausedRun)];
    const state: HookState = { slots: [], cursor: 0, effects: [] };
    const feedRender = renderWithState(() => RunsScreen(screenProps as never), state);
    expect(capturedLogsOpts.at(-1)?.enabled).toBe(false);

    const buttonLabels = collectElements(feedRender.tree, (el) => el.type === "Pressable").map(
      (el) => el.props.accessibilityLabel,
    );
    expect(buttonLabels).toContain("workspaceTeam.pause");
    expect(buttonLabels).toContain("workspaceTeam.resume");
    expect(buttonLabels).toContain("common.close");
    expect(buttonLabels).not.toContain("Pause");
    expect(buttonLabels).not.toContain("Resume");
    expect(buttonLabels).not.toContain("Close");

    const feedActivity = collectElements(feedRender.tree, (el) => el.type === ActivityView)[0]!;
    expect(feedActivity.key).toBe("feed");
    expect(feedActivity.props.filter).toBe("all");
    const feedItems = feedActivity.props.items as Array<{ category: string; noteKey?: string }>;
    expect(feedItems.map((i) => i.category).sort()).toEqual(["comm", "event", "note"]);
    const onReadNote = feedActivity.props.onReadNote as (k: string) => Promise<string | null>;
    expect(typeof onReadNote).toBe("function");
    await expect(onReadNote("plan")).resolves.toBe("Plan body text");
    expect(readNoteSpy).toHaveBeenCalledWith({ runId: activeRun.runId, key: "plan" });

    // Filter feed to "notes" before switching tabs
    (feedActivity.props.onChangeFilter as (f: "all" | "notes" | "errors") => void)("notes");

    // Switch to "logs" tab
    const detailTabs = collectElements(feedRender.tree, (el) => el.props.testID === "run-detail-tabs")[0]!;
    (detailTabs.props.onChange as (tab: "feed" | "overview" | "logs") => void)("logs");

    // 3) logs tab pending -> shows logs.loading and enables logsQuery
    logsQueryMode = "pending";
    const logsPendingRender = renderWithState(() => RunsScreen(screenProps as never), state);
    expect(capturedLogsOpts.at(-1)?.enabled).toBe(true);
    expect(collectElements(logsPendingRender.tree, (el) => el.type === ActivityView)).toHaveLength(0);
    const pendingTexts = collectElements(logsPendingRender.tree, (el) => el.type === "Text").map(
      (el) => String(el.props.children ?? ""),
    );
    expect(pendingTexts).toContain("logs.loading");

    // 4) logs tab error -> renders ErrorBanner with retry calling logsQuery.refetch
    logsQueryMode = "error";
    const logsErrorRender = renderWithState(() => RunsScreen(screenProps as never), state);
    const logsBanner = collectElements(logsErrorRender.tree, (el) => el.type === ErrorBanner)[0]!;
    expect(logsBanner.props.message).toBe("logs.loadFailed");
    (logsBanner.props.onRetry as () => void)();
    expect(logsRefetchSpy).toHaveBeenCalledTimes(1);

    // 5) logs tab ok -> isolated ActivityView (key="logs", filter="all" unaffected by feed="notes")
    logsQueryMode = "ok";
    const logsOkRender = renderWithState(() => RunsScreen(screenProps as never), state);
    const logsActivity = collectElements(logsOkRender.tree, (el) => el.type === ActivityView)[0]!;
    expect(logsActivity.key).toBe("logs");
    expect(logsActivity.props.filter).toBe("all");
    expect((logsActivity.props.items as Array<{ category: string }>).map((i) => i.category)).toEqual(["log"]);

    // 6) overview tab renders overview metrics and open workspace control
    const logsTabBar = collectElements(logsOkRender.tree, (el) => el.props.testID === "run-detail-tabs")[0]!;
    (logsTabBar.props.onChange as (tab: "feed" | "overview" | "logs") => void)("overview");
    const overviewRender = renderWithState(() => RunsScreen(screenProps as never), state);
    const overviewTexts = collectElements(overviewRender.tree, (el) => el.type === "Text").map(
      (el) => String(el.props.children ?? ""),
    );
    expect(overviewTexts).toContain("runs.labelLeases");
    expect(overviewTexts).toContain("runs.labelPendingApprovals");
    expect(overviewTexts).toContain("runs.openWorkspace");

    // 7) selectRun resets detailTab to "feed" and resets feedFilter back to "all"
    const pausedCardBtn = collectElements(
      overviewRender.tree,
      (el) => el.type === "Pressable" && el.props.accessibilityLabel === "runs.viewDetail",
    )[1]!;
    (pausedCardBtn.props.onPress as () => void)();
    const afterSelectRender = renderWithState(() => RunsScreen(screenProps as never), state);
    const resetActivity = collectElements(afterSelectRender.tree, (el) => el.type === ActivityView)[0]!;
    expect(resetActivity.key).toBe("feed");
    expect(resetActivity.props.filter).toBe("all");
  });

  it("UX Stage 2 (P1-6, P1-7): RunsScreen collapses New Captain drawer, separates Mode/Gate rows, uses 2-col metric grid, and exposes tab selected a11y state with WCAG AA contrast", () => {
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

    const activeRun = makeRunState({
      runId: "run-ux-1",
      status: "active",
      repoRoot: "/repo/ux",
    });
    const runSummary = {
      runId: activeRun.runId,
      teamName: activeRun.teamName,
      displayName: "Polish Screens",
      customDisplayName: false,
      mode: activeRun.mode,
      gate: activeRun.gate,
      mergeStrategy: activeRun.mergeStrategy,
      status: activeRun.status,
      repoRoot: activeRun.repoRoot,
      baseBranch: activeRun.baseBranch,
      integrationBranch: activeRun.integrationBranch,
      taskCount: 4,
      activeTaskCount: 2,
      stalledTaskCount: 0,
      waitingTaskCount: 0,
      activeMemberCount: 2,
      pendingApprovalCount: 1,
      updatedAt: 1_700_000_000_000,
    };

    const createMutateSpy = vi.fn();
    mockUseRpc.mockImplementation(() => async () => ({}));
    mockUseMutation.mockReturnValue({
      mutate: createMutateSpy,
      mutateAsync: async () => undefined,
      isPending: false,
    });
    mockUseSubscription.mockReturnValue({ status: "live" });
    mockUseSubscription.mockReturnValue({ status: "live" });
    mockUseQuery.mockImplementation((opts) => {
      const key = opts.queryKey as readonly unknown[];
      if (key[1] === "runs") {
        return { data: { runs: [runSummary] }, isPending: false, isError: false, error: null, refetch: async () => undefined };
      }
      if (key[1] === "run") {
        return {
          data: { run: activeRun, events: [], eventsTruncated: false, totalEvents: 0, commLog: [], commTruncated: false, totalComm: 0, sharedNotes: [] },
          isPending: false,
          isError: false,
          error: null,
          refetch: async () => undefined,
        };
      }
      if (key[1] === "teams") {
        return { data: { teams: DEFAULT_LOGICAL_TEAMS, revision: "rev-1" }, isPending: false, isError: false, error: null, refetch: async () => undefined };
      }
      if (key[1] === "catalog") {
        return {
          data: {
            hosts: [],
            providers: [],
            workspaces: [
              { id: "ws-1", title: "Alpha", name: "alpha", directory: "/repo/a" },
              { id: "ws-2", title: "Beta", name: "beta", directory: "/repo/b" },
            ],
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
      const state: HookState = { slots: [], cursor: 0, effects: [] };
      const props = {
        theme,
        layout: { compact: true },
        params: { runId: activeRun.runId },
        navigation: undefined,
      };

      // 1) Drawer collapsed by default, toggle minHeight >= 44, AA contrast
      const collapsed = renderWithState(() => RunsScreen(props as never), state);
      const toggleBtn = collectElements(
        collapsed.tree,
        (el) => el.props.testID === "runs-new-captain-toggle",
      )[0]!;
      expect(toggleBtn.props.accessibilityRole).toBe("button");
      expect(toggleBtn.props.accessibilityState).toEqual({ expanded: false });
      expect(Number(flatStyle(toggleBtn).minHeight ?? 0)).toBeGreaterThanOrEqual(44);
      const toggleText = collectElements(toggleBtn, (el) => el.type === "Text")[0]!;
      expect(contrastRatio(String(flatStyle(toggleText).color ?? ""), theme.colors.accent)).toBeGreaterThanOrEqual(
        WCAG_AA_TEXT_RATIO,
      );
      expect(
        collectElements(collapsed.tree, (el) => el.props.testID === "runs-new-captain-drawer"),
      ).toHaveLength(0);

      // 2) Run card uses compact 2-column grid (2 rows x 2 cells) instead of 4 KeyValueRows
      const metricsGrid = collectElements(
        collapsed.tree,
        (el) => el.props.testID === `run-metrics-${activeRun.runId}`,
      )[0]!;
      expect(collectElements(metricsGrid, (el) => el.type === KeyValueRow)).toHaveLength(0);
      const metricRows = (metricsGrid.props.children as Array<ReactElement<Record<string, unknown>>>);
      expect(metricRows).toHaveLength(2);
      for (const row of metricRows) {
        const cols = row.props.children as Array<ReactElement<Record<string, unknown>>>;
        expect(cols).toHaveLength(2);
      }
      for (const txt of collectElements(metricsGrid, (el) => el.type === "Text")) {
        expect(
          contrastRatio(String(flatStyle(txt).color ?? ""), theme.colors.surface1),
        ).toBeGreaterThanOrEqual(WCAG_AA_TEXT_RATIO);
      }

      // 3) P1-7: Both filter TabBar and detail sub-TabBar expose accessibilityRole="tab" + accessibilityState.selected
      const filterBar = collectElements(
        collapsed.tree,
        (el) => el.props.testID === "runs-screen-tabs",
      )[0]!;
      const filterTabs = collectElements(filterBar, (el) => el.props.accessibilityRole === "tab");
      expect(filterTabs.length).toBe(5);
      expect(
        filterTabs.filter((el) => (el.props.accessibilityState as { selected?: boolean })?.selected === true)
          .map((el) => el.props.testID),
      ).toEqual(["runs-screen-tabs-all"]);
      const pausedTab = filterTabs.find((el) => el.props.testID === "runs-screen-tabs-paused")!;
      (pausedTab.props.onPress as () => void)();

      const detailBar = collectElements(
        collapsed.tree,
        (el) => el.props.testID === "run-detail-tabs",
      )[0]!;
      const detailTabs = collectElements(detailBar, (el) => el.props.accessibilityRole === "tab");
      expect(detailTabs.length).toBe(3);
      expect(
        detailTabs.filter((el) => (el.props.accessibilityState as { selected?: boolean })?.selected === true)
          .map((el) => el.props.testID),
      ).toEqual(["run-detail-tabs-feed"]);

      // 4) Expand drawer -> Mode and Gate live in separate rows, workspace chips have selected a11y state
      (toggleBtn.props.onPress as () => void)();
      const expanded = renderWithState(() => RunsScreen(props as never), state);
      const expandedToggle = collectElements(
        expanded.tree,
        (el) => el.props.testID === "runs-new-captain-toggle",
      )[0]!;
      expect(expandedToggle.props.accessibilityState).toEqual({ expanded: true });
      const expandedToggleText = collectElements(expandedToggle, (el) => el.type === "Text")[0]!;
      expect(
        contrastRatio(String(flatStyle(expandedToggleText).color ?? ""), theme.colors.surface2),
      ).toBeGreaterThanOrEqual(WCAG_AA_TEXT_RATIO);

      const wsRow = collectElements(expanded.tree, (el) => el.props.testID === "runs-captain-workspace-row")[0]!;
      const wsChips = collectElements(wsRow, (el) => el.props.accessibilityRole === "button");
      expect(wsChips.some((el) => (el.props.accessibilityState as { selected?: boolean })?.selected === true)).toBe(true);

      const modeRow = collectElements(expanded.tree, (el) => el.props.testID === "runs-captain-mode-row")[0]!;
      const gateRow = collectElements(expanded.tree, (el) => el.props.testID === "runs-captain-gate-row")[0]!;
      expect(collectElements(modeRow, (el) => el.type === "Pressable" && String(el.props.testID ?? "").startsWith("captain-mode-"))).toHaveLength(4);
      expect(collectElements(modeRow, (el) => el.type === "Pressable" && String(el.props.testID ?? "").startsWith("captain-gate-"))).toHaveLength(0);
      expect(collectElements(gateRow, (el) => el.type === "Pressable" && String(el.props.testID ?? "").startsWith("captain-gate-"))).toHaveLength(3);
      expect(collectElements(gateRow, (el) => el.type === "Pressable" && String(el.props.testID ?? "").startsWith("captain-mode-"))).toHaveLength(0);

      // Verify filter tab selected state updated to "paused"
      const updatedFilterBar = collectElements(
        expanded.tree,
        (el) => el.props.testID === "runs-screen-tabs",
      )[0]!;
      const updatedSelected = collectElements(
        updatedFilterBar,
        (el) => el.props.accessibilityRole === "tab" && (el.props.accessibilityState as { selected?: boolean })?.selected === true,
      );
      expect(updatedSelected.map((el) => el.props.testID)).toEqual(["runs-screen-tabs-paused"]);

      // Clicking submit inside drawer triggers createCaptain mutation
      createMutateSpy.mockClear();
      const submitBtn = collectElements(expanded.tree, (el) => el.props.testID === "runs-new-captain-submit")[0]!;
      (submitBtn.props.onPress as () => void)();
      expect(createMutateSpy).toHaveBeenCalledTimes(1);
    }

    // New i18n keys exist in both en and zh
    expect(tKey("en", "runs.createCaptainAction")).toBe("Start Captain");
    expect(tKey("zh", "runs.createCaptainAction")).toBe("启动 Captain");
  });

  it("Wave 3C: ConfirmModal guards global GC, Close, and closed-run GC; localizes taskSummary/GC/MergeQueue; highlights & toggles details; renders gcFeedback banner", () => {
    const controlMutate = vi.fn();
    const activeRun = {
      runId: "run-act-1",
      teamName: "core",
      displayName: "Alpha Run",
      customDisplayName: false,
      mode: "contract",
      gate: "risk-gate",
      mergeStrategy: "rebase",
      status: "active",
      repoRoot: "/repo",
      baseBranch: "main",
      integrationBranch: "orch/run-act-1/main",
      taskCount: 2,
      activeTaskCount: 1,
      stalledTaskCount: 0,
      waitingTaskCount: 0,
      activeMemberCount: 3,
      pendingApprovalCount: 0,
      updatedAt: 2000,
    };
    const closedRun = {
      ...activeRun,
      runId: "run-cls-1",
      displayName: "Closed Run",
      status: "closed",
      activeMemberCount: 0,
      updatedAt: 1000,
    };
    const detail = {
      run: {
        ...activeRun,
        tasks: {
          t1: { id: "t1", status: "doing" },
          t2: { id: "t2", status: "done" },
        },
        leases: {},
        approvals: {},
        mergeQueue: [{ id: "m1", status: "merged" }],
        captainRef: { hostId: "local", workspaceId: "ws-1", agentId: "cap-1" },
        sharedNotes: {},
        captainOutbox: [],
      },
      events: [],
      commLog: [],
      sharedNotes: [],
    };
    mockUseSubscription.mockReturnValue({ status: "live" });
    mockUseQuery.mockImplementation((opts) => {
      const key = opts.queryKey as readonly unknown[];
      if (key[1] === "runs") return { data: { runs: [activeRun, closedRun] }, isPending: false, isError: false, refetch: async () => undefined };
      if (key[1] === "run") return { data: detail, isPending: false, isError: false, refetch: async () => undefined };
      if (key[1] === "catalog") return { data: { workspaces: [], hosts: [], providers: [] }, isPending: false, isError: false, refetch: async () => undefined };
      if (key[1] === "teams") return { data: { teams: [] }, isPending: false, isError: false, refetch: async () => undefined };
      return { data: undefined, isPending: false, isError: false, refetch: async () => undefined };
    });
    mockUseMutation.mockImplementation(() => ({
      mutate: controlMutate,
      mutateAsync: async (arg: unknown) => controlMutate(arg),
      isPending: false,
    }));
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
      const state: HookState = { slots: [], cursor: 0, effects: [] };
      const props = {
        theme: theme as never,
        layout: { compact: false } as never,
        params: { gcFeedback: "GC complete: 2 worktrees", gcOk: "true" },
        navigation: undefined,
      };
      const first = renderWithState(() => RunsScreen(props as never), state);
      // One-shot gcFeedback banner visible & dismissible
      expect(findByTestId(first.tree, "runs-feedback-banner")).toHaveLength(1);
      expect(collectText(first.tree)).toContain("GC complete: 2 worktrees");

      // Global GC opens ConfirmModal without calling mutate
      (findByTestId(first.tree, "runs-global-gc-btn")[0]!.props.onPress as () => void)();
      const afterGlobalGc = renderWithState(() => RunsScreen(props as never), state);
      expect(findByTestId(afterGlobalGc.tree, "orch-confirm-modal")).toHaveLength(1);
      expect(controlMutate).not.toHaveBeenCalled();
      (findByTestId(afterGlobalGc.tree, "orch-confirm-modal-cancel")[0]!.props.onPress as () => void)();
      expect(controlMutate).not.toHaveBeenCalled();

      // Close opens ConfirmModal with displayName/runId & active members
      const afterCancel = renderWithState(() => RunsScreen(props as never), state);
      (findByTestId(afterCancel.tree, "run-close-btn-run-act-1")[0]!.props.onPress as () => void)();
      const afterCloseClick = renderWithState(() => RunsScreen(props as never), state);
      const modalText = collectText(findByTestId(afterCloseClick.tree, "orch-confirm-modal")[0]!);
      expect(modalText).toContain("Alpha Run (run-act-1)");
      expect(modalText).toContain("runs.labelMembers");
      expect(modalText).toContain("runs.membersValue");
      expect(controlMutate).not.toHaveBeenCalled();
      (findByTestId(afterCloseClick.tree, "orch-confirm-modal-confirm")[0]!.props.onPress as () => void)();
      expect(controlMutate).toHaveBeenCalledWith({
        action: "close",
        runId: "run-act-1",
        reason: "closed from Runs screen",
      });

      // Closed run GC also gated by ConfirmModal
      controlMutate.mockClear();
      const afterCloseConfirm = renderWithState(() => RunsScreen(props as never), state);
      (findByTestId(afterCloseConfirm.tree, "run-gc-btn-run-cls-1")[0]!.props.onPress as () => void)();
      const afterRunGcClick = renderWithState(() => RunsScreen(props as never), state);
      expect(findByTestId(afterRunGcClick.tree, "orch-confirm-modal")).toHaveLength(1);
      expect(controlMutate).not.toHaveBeenCalled();
      (findByTestId(afterRunGcClick.tree, "orch-confirm-modal-confirm")[0]!.props.onPress as () => void)();
      expect(controlMutate).toHaveBeenCalledWith({ action: "gc", runId: "run-cls-1" });

      // Select detail highlights card with accent border + selected badge, second click collapses
      const ready = renderWithState(() => RunsScreen(props as never), state);
      (findByTestId(ready.tree, "run-detail-btn-run-act-1")[0]!.props.onPress as () => void)();
      const selected = renderWithState(() => RunsScreen(props as never), state);
      expect(collectElements(selected.tree, (el) => el.type === "View" && el.props.testID === "run-selected-badge-run-act-1")).toHaveLength(1);
      const selectedCard = collectElements(selected.tree, (el) => el.type === "View" && el.props.testID === "run-card-run-act-1")[0]!;
      const selectedStyle = Array.isArray(selectedCard.props.style)
        ? Object.assign({}, ...selectedCard.props.style.filter(Boolean))
        : (selectedCard.props.style as Record<string, unknown>);
      expect(selectedStyle.borderColor).toBe(theme.colors.accent);
      expect(selectedStyle.borderWidth).toBe(2);

      // Switch to overview tab -> taskSummary & MergeQueue localized via i18n keys (zero raw English)
      const detailTabs = findByTestId(selected.tree, "run-detail-tabs")[0]!;
      (detailTabs.props.onChange as (id: string) => void)("overview");
      const overview = renderWithState(() => RunsScreen(props as never), state);
      const ovText = collectText(overview.tree);
      expect(ovText).toContain("taskStatus.doing 1");
      expect(ovText).toContain("taskStatus.done 1");
      expect(ovText).toContain("runs.labelMergeQueue");
      expect(ovText).not.toContain("\nMergeQueue\n");
      expect(ovText).not.toContain("Worktree GC");
      expect(tKey("zh", "taskStatus.doing")).toBe("执行中");
      expect(tKey("zh", "runs.labelMergeQueue")).toBe("合并队列");
      expect(tKey("zh", "runs.worktreeGcBtn")).toBe("清理 Worktree");

      // Second click on Details collapses the panel
      (findByTestId(overview.tree, "run-detail-btn-run-act-1")[0]!.props.onPress as () => void)();
      const collapsed = renderWithState(() => RunsScreen(props as never), state);
      expect(findByTestId(collapsed.tree, "run-detail")).toHaveLength(0);
    } finally {
      mockLocale = prevLocale;
    }
  });

  it("RunsScreen shows force-close warning modal for L2/L3 runs without full review and upgrades stale review rejection", async () => {
    const { RunsScreen } = await import("../client/screens/RunsScreen.js");
    const controlMutate = vi.fn();
    const l2PendingRun = {
      runId: "run-l2-pending",
      teamName: "standard-team",
      displayName: "L2 Pending Review",
      customDisplayName: false,
      mode: "team" as const,
      gate: "auto" as const,
      mergeStrategy: "rebase" as const,
      status: "active" as const,
      repoRoot: "/repo",
      baseBranch: "main",
      integrationBranch: "orch/run-l2-pending/main",
      taskCount: 2,
      activeTaskCount: 0,
      stalledTaskCount: 0,
      waitingTaskCount: 0,
      activeMemberCount: 1,
      pendingApprovalCount: 0,
      finalReviewStatus: "pending" as const,
      updatedAt: 3000,
    };
    const l3StaleRun = {
      ...l2PendingRun,
      runId: "run-l3-stale",
      displayName: "L3 Stale Review",
      mode: "contract" as const,
      finalReviewStatus: "passed" as const,
      updatedAt: 2500,
    };
    mockUseSubscription.mockReturnValue({ status: "live" });
    mockUseQuery.mockImplementation((opts) => {
      const key = opts.queryKey as readonly unknown[];
      if (key[1] === "runs") {
        return {
          data: { runs: [l2PendingRun, l3StaleRun] },
          isPending: false,
          isError: false,
          refetch: async () => undefined,
        };
      }
      if (key[1] === "catalog") {
        return {
          data: { workspaces: [], hosts: [], providers: [] },
          isPending: false,
          isError: false,
          refetch: async () => undefined,
        };
      }
      if (key[1] === "teams") {
        return { data: { teams: [] }, isPending: false, isError: false, refetch: async () => undefined };
      }
      return { data: undefined, isPending: false, isError: false, refetch: async () => undefined };
    });
    mockUseMutation.mockImplementation(() => ({
      mutate: controlMutate,
      mutateAsync: async (arg: unknown) => controlMutate(arg),
      isPending: false,
    }));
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

    const state: HookState = { slots: [], cursor: 0, effects: [] };
    const props = {
      theme: theme as never,
      layout: { compact: false } as never,
      params: {},
      navigation: undefined,
    };

    // 1) L2 pending review -> immediate force-close warning modal + force_close payload
    controlMutate.mockResolvedValueOnce({ ok: true, action: "force_close", forced: true, run: { ...l2PendingRun, status: "aborted" } });
    const initial = renderWithState(() => RunsScreen(props as never), state);
    (findByTestId(initial.tree, "run-close-btn-run-l2-pending")[0]!.props.onPress as () => void)();
    const l2ModalTree = renderWithState(() => RunsScreen(props as never), state);
    const l2ModalText = collectText(findByTestId(l2ModalTree.tree, "orch-confirm-modal")[0]!);
    expect(l2ModalText).toContain("runsScreen.confirmForceCloseMessage");
    expect(l2ModalText).toContain("runsScreen.confirmForceCloseWarningDetail");
    expect(l2ModalText).toContain("runs.forceCloseConfirmBtn");
    (findByTestId(l2ModalTree.tree, "orch-confirm-modal-confirm")[0]!.props.onPress as () => void)();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(controlMutate).toHaveBeenCalledWith({
      action: "force_close",
      runId: "run-l2-pending",
      reason: "closed from Runs screen",
    });

    // 2) L3 passed review -> normal close modal closes unconditionally via action: "close"
    controlMutate.mockClear();
    controlMutate.mockResolvedValueOnce({
      ok: true,
      action: "close",
      run: { ...l3StaleRun, status: "closed" },
    });
    const ready = renderWithState(() => RunsScreen(props as never), state);
    (findByTestId(ready.tree, "run-close-btn-run-l3-stale")[0]!.props.onPress as () => void)();
    const normalTree = renderWithState(() => RunsScreen(props as never), state);
    const normalText = collectText(findByTestId(normalTree.tree, "orch-confirm-modal")[0]!);
    expect(normalText).toContain("runsScreen.confirmCloseMessage");
    (findByTestId(normalTree.tree, "orch-confirm-modal-confirm")[0]!.props.onPress as () => void)();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(controlMutate).toHaveBeenNthCalledWith(1, {
      action: "close",
      runId: "run-l3-stale",
      reason: "closed from Runs screen",
    });
  });
});
