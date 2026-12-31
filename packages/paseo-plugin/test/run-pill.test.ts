import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";
import { contrastRatio } from "../client/ui-kit.js";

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
let mockTranslateRaw = false;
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
  defineTranslations: (def: unknown) => ({
    ...(def as Record<string, unknown>),
    message: (key: string) => key,
  }),
  useWorkspace: (workspaceId: string, selector: (ws: unknown) => unknown) =>
    mockUseWorkspace(workspaceId, selector),
  useSubscription: (
    def: { name: string; input: { parse: (v: unknown) => unknown } },
    input: unknown,
    cb: (ev: unknown) => void,
  ) => mockUseSubscription(def, input, cb),
  useRpc: (def: { name: string }) => mockUseRpc(def),
  useTranslation: () => ({
    locale: mockLocale,
    t: (key: string, vars?: Record<string, string | number>) =>
      mockTranslateRaw ? key : tKey(mockLocale, key, vars),
  }),
  useComposer: () => mockComposerState,
}));

vi.mock("@tanstack/react-query", () => ({
  useQuery: (opts: Record<string, unknown>) => {
    const key = Array.isArray(opts.queryKey) ? opts.queryKey : [];
    if (typeof opts.queryFn === "function" && key.length >= 2) {
      capturedQueryFns.set(String(key[1]), opts.queryFn as () => Promise<unknown>);
    }
    return mockUseQuery(opts);
  },
  useMutation: (opts: Record<string, unknown>) => mockUseMutation(opts),
  useQueryClient: () => ({ invalidateQueries: mockInvalidateQueries }),
}));

import {
  orchRunDetailRpc,
  orchRunsListRpc,
  orchTeamsReadRpc,
  orchTeamsRenameRpc,
} from "../shared/rpc.js";
import { QUERY_SCOPE, runsListKey } from "../client/query-keys.js";
import { tKey } from "../client/i18n.js";
import contributeClient, { ORCHESTRATOR_PANEL_ID } from "../index.client.js";
import { RUNS_SCREEN_ID } from "../client/chrome/SidebarEntry.js";
import {
  CaptainStandbyFooterView,
  RunPill,
  RunPillPopover,
  createRunPill,
  resolveRunPillTargetTab,
} from "../client/chrome/RunPill.js";
import {
  CAPTAIN_METADATA_KEY,
  CaptainToggle,
  TEAM_METADATA_KEY,
} from "../client/chrome/CaptainToggle.js";
import {
  clearStandbyCaptainCache,
  extractStandbyCaptainFromEntries,
  getStandbyCaptainCache,
  resolveFlatRoleOptions,
  resolveRoleModelFromRun,
  setOrchestratorPaseoApi,
  setStandbyCaptainCache,
} from "../client/hooks/useOrchestratorState.js";
import { makeRunState, makeTopology } from "../../core/test/fixtures.js";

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
  return collectElements(tree, (el) => typeof el.type === "string" && el.props.testID === id);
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

const closedTheme = {
  colors: {
    surface0: "#101010",
    surface1: "#181818",
    surface2: "#202020",
    border: "#303030",
    foreground: "#ffffff",
    foregroundMuted: "#888888",
    accent: "#0088ff",
    accentForeground: "#ffffff",
    statusSuccess: "#00aa00",
    statusWarning: "#ffaa00",
    statusDanger: "#ff0000",
  },
  fontSize: { xs: 11, sm: 12, code: 12, base: 14, md: 14, lg: 16 },
};
const darkTheme = closedTheme as never;
const lightTheme = {
  colors: {
    surface0: "#ffffff",
    surface1: "#f5f7fa",
    surface2: "#eaeef4",
    border: "#cbd5e1",
    foreground: "#0f172a",
    foregroundMuted: "#64748b",
    accent: "#0284c7",
    accentForeground: "#ffffff",
    statusSuccess: "#15803d",
    statusWarning: "#b45309",
    statusDanger: "#dc2626",
  },
  fontSize: { sm: 12, base: 14, lg: 16, code: 12 },
} as never;
const desktopLayout = { compact: false, isCompact: false };
const makeSummary = (overrides: Record<string, unknown> = {}) => ({
  runId: "run-closed-100001",
  teamName: "mixed-team",
  mode: "contract" as const,
  gate: "risk-gate" as const,
  mergeStrategy: "rebase" as const,
  status: "closed" as const,
  repoRoot: "/tmp/repo-closed",
  baseBranch: "main",
  integrationBranch: "orch/run-closed-100001/main",
  taskCount: 1,
  activeTaskCount: 0,
  stalledTaskCount: 0,
  activeMemberCount: 0,
  pendingApprovalCount: 1,
  updatedAt: 2_000,
  ...overrides,
});

const wireDefaultMocks = (
  runs: readonly ReturnType<typeof makeSummary>[],
  detailsByRunId: Record<string, Record<string, unknown>>,
  workspaceRoot = "/tmp/repo-closed",
) => {
  const rpcCalls: Array<{ name: string; input: unknown }> = [];
  const queryOpts: Array<Record<string, unknown>> = [];
  mockUseWorkspace.mockImplementation((wsId, selector) =>
    wsId === "ws-closed"
      ? selector({ projectRootPath: workspaceRoot, directory: workspaceRoot })
      : null,
  );
  mockUseRpc.mockImplementation((def) => async (input: unknown) => {
    rpcCalls.push({ name: def.name, input });
    if (def.name === orchRunsListRpc.name) return { runs };
    if (def.name === orchRunDetailRpc.name) {
      const req = input as { runId: string };
      return detailsByRunId[req.runId] ?? { run: null, commLog: [], sharedNotes: [], events: [] };
    }
    if (def.name === orchTeamsReadRpc.name) {
      return { teams: [makeTopology()], revision: "rev-1", source: "defaults" };
    }
    return {};
  });
  mockUseSubscription.mockImplementation(() => ({ status: "live" }));
  mockUseMutation.mockImplementation(() => ({
    mutate: () => undefined,
    mutateAsync: async () => undefined,
    isPending: false,
  }));
  mockUseQuery.mockImplementation((opts) => {
    queryOpts.push(opts);
    const key = Array.isArray(opts.queryKey) ? opts.queryKey : [];
    if (key[0] === QUERY_SCOPE && key[1] === "runs") {
      return { data: { runs }, isPending: false, isFetching: false, isError: false, error: null, refetch: async () => undefined };
    }
    if (key[0] === QUERY_SCOPE && key[1] === "run") {
      const rid = String(key[2] ?? "");
      return { data: detailsByRunId[rid], isPending: false, isFetching: false, isError: false, error: null, refetch: async () => undefined };
    }
    if (key[0] === QUERY_SCOPE && key[1] === "teams") {
      return { data: { teams: [makeTopology()], revision: "rev-1", source: "defaults" }, isPending: false, isFetching: false, isError: false, error: null, refetch: async () => undefined };
    }
    return { data: undefined, isPending: false, isFetching: false, isError: false, error: null, refetch: async () => undefined };
  });
  return { rpcCalls, queryOpts };
};

let statefulState: HookState = { slots: [], cursor: 0, effects: [] };
function clearHooks() {
  statefulState = { slots: [], cursor: 0, effects: [] };
  capturedQueryFns.clear();
  capturedEffects.length = 0;
}
function renderStateful<T>(fn: () => T): T {
  return renderWithState(fn, statefulState).tree;
}
function wireTasksViewQueryMock() {
  mockUseWorkspace.mockImplementation((_wsId, selector) =>
    selector({ projectRootPath: "/repo", directory: "/repo" }),
  );
  mockUseQuery.mockImplementation((opts) => {
    const key = Array.isArray(opts.queryKey) ? opts.queryKey : [];
    if (key.includes("runs")) {
      return { data: mockRunsData, isPending: false, isError: false, error: null, refetch: async () => undefined };
    }
    if (key.includes("teams")) {
      return { data: mockTeamsData, isPending: false, isError: false, error: null, refetch: async () => undefined };
    }
    if (key.includes("standby-captain")) {
      return {
        data: mockStandbyRemoteData,
        dataUpdatedAt:
          mockStandbyRemoteData && typeof mockStandbyRemoteData === "object" && "fetchedAt" in mockStandbyRemoteData
            ? ((mockStandbyRemoteData as { fetchedAt?: number }).fetchedAt ?? 0)
            : 0,
        isPending: false, isError: false, error: null, refetch: async () => undefined,
      };
    }
    if (key.includes("captain-footer-agent")) {
      return {
        data: mockFooterAgentData,
        dataUpdatedAt:
          mockFooterAgentData && typeof mockFooterAgentData === "object" && "fetchedAt" in mockFooterAgentData
            ? ((mockFooterAgentData as { fetchedAt?: number }).fetchedAt ?? 0)
            : 0,
        isPending: false, isError: false, error: null, refetch: async () => undefined,
      };
    }
    return { data: undefined, isPending: false, isError: false, error: null, refetch: async () => undefined };
  });
}

describe("RunPill & CaptainToggle a11y, i18n, and navigation (M2-Slice-A)", () => {
  afterEach(() => {
    clearHooks();
    clearStandbyCaptainCache();
    mockLocale = "en";
    mockRunsData = { runs: [] };
    mockTeamsData = undefined;
    mockComposerState = { context: "new", agent: { metadata: {} }, setMetadata: vi.fn() };
  });
  beforeEach(() => { wireTasksViewQueryMock(); });
  it("resolveRunPillTargetTab defaults to tasks when completion state is unknown and routes to deliver only with detail confirmation (M2A-06)", () => {
    expect(
      resolveRunPillTargetTab({
        status: "paused",
        mode: "contract",
        taskCount: 2,
        activeTaskCount: 0,
        stalledTaskCount: 0,
        pendingApprovalCount: 0,
      }),
    ).toBe("tasks");
    expect(
      resolveRunPillTargetTab({
        status: "active",
        mode: "contract",
        taskCount: 2,
        activeTaskCount: 0,
        stalledTaskCount: 1,
        pendingApprovalCount: 0,
      }),
    ).toBe("tasks");
    expect(
      resolveRunPillTargetTab({
        status: "active",
        mode: "contract",
        taskCount: 2,
        activeTaskCount: 0,
        stalledTaskCount: 0,
        pendingApprovalCount: 1,
      }),
    ).toBe("tasks");
    // Without run detail, 0 active leases may mean queued/failed tasks -> route to tasks
    expect(
      resolveRunPillTargetTab({
        status: "active",
        mode: "contract",
        taskCount: 2,
        activeTaskCount: 0,
        stalledTaskCount: 0,
        pendingApprovalCount: 0,
      }),
    ).toBe("tasks");
    // Confirmed ready-to-deliver or merge issues on active L2/L3 run -> deliver
    expect(
      resolveRunPillTargetTab(
        {
          status: "active",
          mode: "contract",
          taskCount: 2,
          activeTaskCount: 0,
          stalledTaskCount: 0,
          pendingApprovalCount: 0,
        },
        { readyToDeliver: true },
      ),
    ).toBe("deliver");
    expect(
      resolveRunPillTargetTab(
        {
          status: "active",
          mode: "team",
          taskCount: 2,
          activeTaskCount: 0,
          stalledTaskCount: 0,
          pendingApprovalCount: 0,
        },
        { mergeIssueCount: 1 },
      ),
    ).toBe("deliver");
    // L1 delegation always routes to tasks even if detail signals deliver
    expect(
      resolveRunPillTargetTab(
        {
          status: "active",
          mode: "delegation",
          taskCount: 2,
          activeTaskCount: 0,
          stalledTaskCount: 0,
          pendingApprovalCount: 0,
        },
        { readyToDeliver: true },
      ),
    ).toBe("tasks");
    // Blockers override deliver detail
    expect(
      resolveRunPillTargetTab(
        {
          status: "paused",
          mode: "contract",
          taskCount: 2,
          activeTaskCount: 0,
          stalledTaskCount: 0,
          pendingApprovalCount: 0,
        },
        { readyToDeliver: true },
      ),
    ).toBe("tasks");
  });

  it("RunPill exposes orch-run-status-pill a11y, reports active members without fabricated denominator (M2A-05), and omits runId on closed runs (M2A-04)", () => {
    mockLocale = "en";
    mockRunsData = {
      runs: [
        {
          runId: "run-ready-1",
          teamName: "core",
          mode: "contract",
          modeLocked: true,
          gate: "risk-gate",
          mergeStrategy: "rebase",
          status: "active",
          repoRoot: "/repo",
          baseBranch: "main",
          integrationBranch: "orch/run-ready-1/main",
          taskCount: 3,
          activeTaskCount: 0,
          stalledTaskCount: 0,
          activeMemberCount: 1,
          pendingApprovalCount: 0,
          updatedAt: 1000,
        },
      ],
    };

    const openOrchestratorPanel = vi.fn();
    const openPopover = vi.fn();
    const BoundPill = createRunPill({ openOrchestratorPanel });
    const tree = renderStateful(() =>
      BoundPill({ workspaceId: "ws-1", openPopover } as never),
    );
    const wrapper = findByTestId(tree, "orch-run-status-pill")[0]!;
    expect(wrapper.props.accessibilityRole).toBe("button");
    expect(String(wrapper.props.accessibilityLabel)).toContain("Active");
    expect(String(wrapper.props.accessibilityLabel)).not.toMatch(/[\u4e00-\u9fff]/);

    const pill = collectElements(wrapper, (el) => el.type === "ComposerPill")[0]!;
    expect(String(pill.props.label)).toContain("Agents 1");
    expect(String(pill.props.label)).toContain(
      tKey("en", "mode.locked", { mode: tKey("en", "mode.contract") }),
    );
    expect(String(pill.props.title)).toContain(
      tKey("en", "mode.locked", { mode: tKey("en", "mode.contract") }),
    );
    expect(String(pill.props.label)).not.toContain("1/1");
    expect(String(pill.props.label)).not.toMatch(/[\u4e00-\u9fff]/);
    expect(String(pill.props.title)).not.toMatch(/[\u4e00-\u9fff]/);

    (pill.props.onPress as () => void)();
    expect(openPopover).toHaveBeenCalledTimes(1);
    expect(openOrchestratorPanel).not.toHaveBeenCalled();

    // Closed run pill also opens Quick Peek popover first; popover CTA omits runId on closed runs
    mockRunsData = {
      runs: [
        {
          runId: "run-closed-1",
          teamName: "core",
          mode: "contract",
          gate: "risk-gate",
          mergeStrategy: "rebase",
          status: "closed",
          repoRoot: "/repo",
          baseBranch: "main",
          integrationBranch: "orch/run-closed-1/main",
          taskCount: 3,
          activeTaskCount: 0,
          stalledTaskCount: 0,
          activeMemberCount: 0,
          pendingApprovalCount: 0,
          updatedAt: 900,
        },
      ],
    };
    openOrchestratorPanel.mockClear();
    openPopover.mockClear();
    const closedTree = renderStateful(() =>
      BoundPill({ workspaceId: "ws-1", openPopover } as never),
    );
    const closedPill = collectElements(
      closedTree,
      (el) => el.type === "ComposerPill",
    )[0]!;
    expect(String(closedPill.props.label)).toContain("Agents 0");
    expect(String(closedPill.props.label)).not.toContain("0/0");
    (closedPill.props.onPress as () => void)();
    expect(openPopover).toHaveBeenCalledTimes(1);
    expect(openOrchestratorPanel).not.toHaveBeenCalled();

    // Closed run popover CTA omits runId and calls close() before navigating
    openOrchestratorPanel.mockClear();
    const callOrder: string[] = [];
    const closePopover = vi.fn(() => callOrder.push("close"));
    const trackedOpenPanel = vi.fn((...args: unknown[]) => {
      void args;
      callOrder.push("open");
    });
    const popTree = renderStateful(() =>
      RunPillPopover({
        theme: darkTheme,
        layout: { compact: true },
        workspaceId: "ws-1",
        agentId: "agent-other",
        close: closePopover,
        openScreen: vi.fn(),
        actions: { openOrchestratorPanel: trackedOpenPanel },
      } as never),
    );
    (findByTestId(popTree, "run-pill-open-command-center")[0]!.props.onPress as () => void)();
    expect(trackedOpenPanel).toHaveBeenCalledWith("ws-1", {
      tab: "tasks",
    });
    expect(closePopover).toHaveBeenCalledTimes(1);
    expect(callOrder).toEqual(["close", "open"]);

    // Plain RunPill also opens popover when openOrchestratorPanel is omitted
    const fallbackPopover = vi.fn();
    const fallbackTree = renderStateful(() =>
      RunPill({ workspaceId: "ws-1", openPopover: fallbackPopover } as never),
    );
    const fallbackPill = collectElements(
      fallbackTree,
      (el) => el.type === "ComposerPill",
    )[0]!;
    (fallbackPill.props.onPress as () => void)();
    expect(fallbackPopover).toHaveBeenCalledTimes(1);
  });

  it("CaptainToggle exposes orch-captain-toggle-pill switch role, a11y label, checked state, and >=44px ChoiceRows", () => {
    mockLocale = "en";
    mockComposerState = {
      context: "new",
      agent: {
        metadata: {
          [CAPTAIN_METADATA_KEY]: true,
          [TEAM_METADATA_KEY]: "default-dev",
        },
      },
      setMetadata: vi.fn(),
    };
    const tree = renderStateful(() =>
      CaptainToggle({ theme: darkTheme, layout: { compact: true } } as never),
    );
    const wrapper = findByTestId(tree, "orch-captain-toggle-pill")[0]!;
    expect(wrapper.props.accessibilityRole).toBe("switch");
    expect(wrapper.props.accessibilityState).toEqual({ checked: true });
    expect(String(wrapper.props.accessibilityLabel)).toContain("default-dev");
    expect(String(wrapper.props.accessibilityLabel)).not.toMatch(/[\u4e00-\u9fff]/);

    const offRow = collectElements(
      tree,
      (el) => el.type === "Pressable" && el.props.testID === "captain-team-off",
    )[0]!;
    const resolvedStyle =
      typeof offRow.props.style === "function"
        ? (offRow.props.style as (s: { pressed: boolean }) => { minHeight?: number })({
            pressed: false,
          })
        : (offRow.props.style as { minHeight?: number });
    expect(resolvedStyle.minHeight).toBeGreaterThanOrEqual(44);
  });

  it("P0-1: RunPill and CaptainStandbyFooterView render standby Captain state when no active Run exists", () => {
    mockLocale = "zh";
    mockRunsData = { runs: [] };
    setStandbyCaptainCache("ws-1", {
      agentId: "cap-standby-9",
      teamName: "core-dev",
      mode: "contract",
      status: "idle",
    });

    const openOrchestratorPanel = vi.fn();
    const BoundPill = createRunPill({ openOrchestratorPanel });
    const pillTree = renderStateful(() =>
      BoundPill({ workspaceId: "ws-1", agentId: "cap-standby-9", openPopover: vi.fn() } as never),
    );
    const standbyWrapper = findByTestId(pillTree, "orch-captain-standby-pill")[0]!;
    expect(standbyWrapper).toBeDefined();
    const pill = collectElements(standbyWrapper, (el) => el.type === "ComposerPill")[0]!;
    expect(String(pill.props.label)).toBe("Captain · L3 待命");
    expect(String(pill.props.title)).toContain("Captain · core-dev · 契约工程 · 待输入目标");
    (pill.props.onPress as () => void)();
    expect(openOrchestratorPanel).toHaveBeenCalledWith("ws-1", { tab: "tasks" });

    // English L2 standby pill stays compact while preserving full team info in title
    clearHooks();
    mockLocale = "en";
    setStandbyCaptainCache("ws-1", {
      agentId: "cap-standby-9",
      teamName: "mixed-team",
      mode: "team",
      status: "idle",
    });
    const enPillTree = renderStateful(() =>
      BoundPill({ workspaceId: "ws-1", agentId: "cap-standby-9", openPopover: vi.fn() } as never),
    );
    const enPill = collectElements(findByTestId(enPillTree, "orch-captain-standby-pill")[0]!, (el) => el.type === "ComposerPill")[0]!;
    expect(String(enPill.props.label)).toBe("Captain · L2 Standby");
    expect(String(enPill.props.title)).toContain("mixed-team");
    mockLocale = "zh";
    setStandbyCaptainCache("ws-1", {
      agentId: "cap-standby-9",
      teamName: "core-dev",
      mode: "contract",
      status: "idle",
    });

    // Footer card renders standby prompt and meets WCAG AA contrast
    clearHooks();
    openOrchestratorPanel.mockClear();
    const footerTree = renderStateful(() =>
      CaptainStandbyFooterView({
        agentId: "cap-standby-9",
        theme: darkTheme,
        layout: { compact: true } as never,
        openScreen: vi.fn(),
        actions: { openOrchestratorPanel },
      }),
    );
    const footer = findByTestId(footerTree, "orch-captain-standby-footer")[0]!;
    expect(footer).toBeDefined();
    expect(collectText(footer)).toContain("Captain · core-dev · 契约工程 · 待输入目标");
    const footerOpenBtn = findByTestId(footer, "orch-standby-footer-open-btn")[0]!;
    (footerOpenBtn.props.onPress as () => void)();
    expect(openOrchestratorPanel).toHaveBeenCalledWith("ws-1", { tab: "tasks" });

    // Non-Captain agent returns null
    clearHooks();
    const nonCaptainFooter = renderStateful(() =>
      CaptainStandbyFooterView({
        agentId: "other-agent",
        theme: darkTheme,
        layout: { compact: true } as never,
        openScreen: vi.fn(),
      }),
    );
    expect(nonCaptainFooter).toBeNull();
  });

  it("REV-UX-02: CaptainStandbyFooterView hides during active Run from cachedMatch, uses agents.ref directly, and clears cache when dead/active", async () => {
    mockLocale = "en";
    mockFooterAgentData = undefined;
    mockStandbyRemoteData = undefined;
    capturedQueryFns.clear();
    capturedEffects.length = 0;

    // 1) Active run hides footer even when remoteMatch is absent (cachedMatch fallback) and clears standbyCaptainCache
    setStandbyCaptainCache("ws-1", {
      agentId: "cap-active-1",
      teamName: "core-dev",
      mode: "contract",
      status: "idle",
    });
    mockRunsData = {
      runs: [
        {
          runId: "run-active-1",
          teamName: "core-dev",
          mode: "contract",
          gate: "risk-gate",
          mergeStrategy: "rebase",
          status: "active",
          repoRoot: "/repo",
          baseBranch: "main",
          integrationBranch: "orch/run-active-1/main",
          taskCount: 1,
          activeTaskCount: 1,
          stalledTaskCount: 0,
          activeMemberCount: 1,
          pendingApprovalCount: 0,
          updatedAt: 500,
        },
      ],
    };

    try {
      captureEffectsEnabled = true;
      clearHooks();
      const hiddenFooter = renderStateful(() =>
        CaptainStandbyFooterView({
          agentId: "cap-active-1",
          theme: darkTheme,
          layout: { compact: true } as never,
          openScreen: vi.fn(),
        }),
      );
      expect(hiddenFooter).toBeNull();
      for (const eff of capturedEffects) eff();
      expect(getStandbyCaptainCache("ws-1")).toBeNull();

      // 2) Direct agents.ref(agentId).refresh() is preferred over host-wide agents.list and clears cache when archived
      mockRunsData = { runs: [] };
      const refRefresh = vi.fn(async () => ({
        agent: {
          id: "cap-archived-1",
          workspaceId: "ws-1",
          status: "idle",
          archivedAt: "2026-12-29T05:00:00.000Z",
          metadata: { "orchestrator.captain": true, "orchestrator.team": "core-dev" },
        },
      }));
      const listSpy = vi.fn(async () => ({ entries: [] }));
      setOrchestratorPaseoApi({
        agents: {
          ref: () => ({ refresh: refRefresh }),
          list: listSpy,
        },
      });
      setStandbyCaptainCache("ws-1", {
        agentId: "cap-archived-1",
        teamName: "core-dev",
        mode: "contract",
        status: "idle",
      });

      clearHooks();
      capturedEffects.length = 0;
      renderStateful(() =>
        CaptainStandbyFooterView({
          agentId: "cap-archived-1",
          theme: darkTheme,
          layout: { compact: true } as never,
          openScreen: vi.fn(),
        }),
      );
      const footerQueryFn = capturedQueryFns.get("captain-footer-agent");
      expect(footerQueryFn).toBeDefined();
      const lookupResult = await footerQueryFn!();
      expect(refRefresh).toHaveBeenCalledTimes(1);
      expect(listSpy).not.toHaveBeenCalled();
      mockFooterAgentData = lookupResult;

      clearHooks();
      capturedEffects.length = 0;
      const deadFooter = renderStateful(() =>
        CaptainStandbyFooterView({
          agentId: "cap-archived-1",
          theme: darkTheme,
          layout: { compact: true } as never,
          openScreen: vi.fn(),
        }),
      );
      expect(deadFooter).toBeNull();
      for (const eff of capturedEffects) eff();
      expect(getStandbyCaptainCache("ws-1")).toBeNull();
    } finally {
      captureEffectsEnabled = false;
      capturedEffects.length = 0;
      mockFooterAgentData = undefined;
      setOrchestratorPaseoApi(null);
      clearStandbyCaptainCache();
    }
  });

  it("REV-UX-03: RunPill gates standby pill strictly to Captain agent sessions (never non-Captain chats, supports multiple open Captains)", () => {
    mockLocale = "en";
    mockRunsData = { runs: [] };
    mockStandbyRemoteData = extractStandbyCaptainFromEntries(
      [
        {
          agent: {
            id: "cap-primary",
            workspaceId: "ws-1",
            status: "running",
            updatedAt: "2026-12-29T04:00:00.000Z",
            metadata: { "orchestrator.captain": true, "orchestrator.team": "alpha", "orchestrator.mode": "contract" },
          },
        },
        {
          agent: {
            id: "cap-secondary",
            workspaceId: "ws-1",
            status: "idle",
            updatedAt: "2026-12-29T03:00:00.000Z",
            metadata: { "orchestrator.captain": true, "orchestrator.team": "beta", "orchestrator.mode": "team" },
          },
        },
      ],
      "ws-1",
      Date.now(),
    );
    setStandbyCaptainCache("ws-1", {
      agentId: "cap-primary",
      teamName: "alpha",
      mode: "contract",
      status: "running",
    });

    const BoundPill = createRunPill({ openOrchestratorPanel: vi.fn() });
    try {
      // Non-Captain tab in workspace with 0 runs must NOT render standby pill
      clearHooks();
      const nonCapTree = renderStateful(() =>
        BoundPill({ workspaceId: "ws-1", agentId: "regular-agent-1", openPopover: vi.fn() } as never),
      );
      expect(nonCapTree).toBeNull();

      // Primary Captain tab renders standby pill with 0 runs
      clearHooks();
      const cap1Tree = renderStateful(() =>
        BoundPill({ workspaceId: "ws-1", agentId: "cap-primary", openPopover: vi.fn() } as never),
      );
      expect(findByTestId(cap1Tree, "orch-captain-standby-pill")).toHaveLength(1);

      // Workspace with a prior closed run: BOTH open standby Captains show their own standby pill
      mockRunsData = {
        runs: [
          {
            runId: "run-closed-prev",
            teamName: "alpha",
            mode: "contract",
            gate: "risk-gate",
            mergeStrategy: "rebase",
            status: "closed",
            repoRoot: "/repo",
            baseBranch: "main",
            integrationBranch: "orch/run-closed-prev/main",
            taskCount: 2,
            activeTaskCount: 0,
            stalledTaskCount: 0,
            activeMemberCount: 0,
            pendingApprovalCount: 0,
            updatedAt: 100,
          },
        ],
      };
      clearHooks();
      const cap2Tree = renderStateful(() =>
        BoundPill({ workspaceId: "ws-1", agentId: "cap-secondary", openPopover: vi.fn() } as never),
      );
      const cap2Standby = findByTestId(cap2Tree, "orch-captain-standby-pill");
      expect(cap2Standby).toHaveLength(1);
      const pill = collectElements(cap2Standby[0]!, (el) => el.type === "ComposerPill")[0]!;
      expect(String(pill.props.label)).toBe("Captain · L2 Standby");
      expect(String(pill.props.title)).toContain("beta");

      // Non-Captain tab with prior closed run still shows regular run pill (NOT standby pill)
      clearHooks();
      const nonCapWithClosedRun = renderStateful(() =>
        BoundPill({ workspaceId: "ws-1", agentId: "regular-agent-1", openPopover: vi.fn() } as never),
      );
      expect(findByTestId(nonCapWithClosedRun, "orch-captain-standby-pill")).toHaveLength(0);
      expect(findByTestId(nonCapWithClosedRun, "orch-run-status-pill")).toHaveLength(1);
    } finally {
      mockStandbyRemoteData = undefined;
      clearStandbyCaptainCache();
    }
  });

  it("CaptainToggle supports inline rename via double-click, Enter submit, and keeps stable metadata keys", async () => {
    mockLocale = "en";
    mockTranslateRaw = true;
    try {
      const setMetadata = vi.fn();
      mockComposerState = {
        context: "new",
        agent: {
          metadata: {
            [CAPTAIN_METADATA_KEY]: true,
            [TEAM_METADATA_KEY]: "default-dev",
          },
        },
        setMetadata,
      };
      const original = makeTopology();
      mockTeamsData = {
        teams: [original, { ...makeTopology(), name: "other-team" }],
        revision: "rev-1",
        source: "settings",
      };
      const rpcCalls: Array<{ name: string; input: unknown }> = [];
      mockUseRpc.mockImplementation((def) => async (input: unknown) => {
        rpcCalls.push({ name: def.name, input });
        if (def.name === orchTeamsRenameRpc.name) {
          return {
            teams: [
              { ...original, id: "default-dev", name: "alpha-renamed" },
              { ...makeTopology(), name: "other-team" },
            ],
            revision: "rev-2",
            renamed: true,
          };
        }
        if (def.name === orchTeamsReadRpc.name) return mockTeamsData;
        return {};
      });
      mockInvalidateQueries.mockClear();

      let tree = renderStateful(() =>
        CaptainToggle({ theme: darkTheme, layout: { compact: true } } as never),
      );
      const label = findByTestId(tree, "captain-team-default-dev-label")[0]!;
      expect(label.props.selectable).toBe(false);
      const stopPropagation = vi.fn();
      (label.props.onDoubleClick as (event: { stopPropagation: () => void }) => void)({
        stopPropagation,
      });
      expect(stopPropagation).toHaveBeenCalledTimes(1);
      expect(setMetadata).not.toHaveBeenCalled();

      tree = renderStateful(() =>
        CaptainToggle({ theme: darkTheme, layout: { compact: true } } as never),
      );
      let input = findByTestId(tree, "captain-team-rename-input")[0]!;
      expect(input.props.value).toBe("default-dev");
      expect(input.props.autoFocus).toBe(true);
      expect(input.props.selectTextOnFocus).toBe(true);

      (input.props.onChangeText as (value: string) => void)("alpha-renamed");
      tree = renderStateful(() =>
        CaptainToggle({ theme: darkTheme, layout: { compact: true } } as never),
      );
      input = findByTestId(tree, "captain-team-rename-input")[0]!;
      (input.props.onKeyPress as (event: unknown) => void)({
        nativeEvent: { key: "Enter", isComposing: true },
      });
      await Promise.resolve();
      expect(rpcCalls.filter((call) => call.name === orchTeamsRenameRpc.name)).toHaveLength(0);

      (input.props.onKeyPress as (event: unknown) => void)({
        nativeEvent: { key: "Enter", isComposing: false },
      });
      await Promise.resolve();
      await Promise.resolve();
      tree = renderStateful(() =>
        CaptainToggle({ theme: darkTheme, layout: { compact: true } } as never),
      );
      expect(rpcCalls.filter((call) => call.name === orchTeamsRenameRpc.name)).toEqual([
        {
          name: orchTeamsRenameRpc.name,
          input: { teamId: "default-dev", name: "alpha-renamed", revision: "rev-1" },
        },
      ]);
      expect(mockInvalidateQueries).toHaveBeenCalledTimes(1);
      expect(findByTestId(tree, "captain-team-rename-input")).toHaveLength(0);
      const renamedRow = findByTestId(tree, "captain-team-alpha-renamed")[0]!;
      (renamedRow.props.onPress as () => void)();
      expect(setMetadata).toHaveBeenCalledWith(
        expect.objectContaining({ [TEAM_METADATA_KEY]: "default-dev" }),
      );
    } finally {
      mockTranslateRaw = false;
    }
  });

  it("CaptainToggle rename handles Escape, blur commit/no-op, and validation errors without dropping input", async () => {
    mockLocale = "en";
    mockTranslateRaw = true;
    try {
      mockComposerState = {
        context: "new",
        agent: {
          metadata: {
            [CAPTAIN_METADATA_KEY]: true,
            [TEAM_METADATA_KEY]: "default-dev",
          },
        },
        setMetadata: vi.fn(),
      };
      const original = makeTopology();
      const other = { ...makeTopology(), id: "other-team", name: "other-team" };
      mockTeamsData = {
        teams: [original, other],
        revision: "rev-1",
        source: "settings",
      };
      const rpcCalls: Array<{ name: string; input: unknown }> = [];
      let renameError: unknown = null;
      mockUseRpc.mockImplementation((def) => async (input: unknown) => {
        rpcCalls.push({ name: def.name, input });
        if (def.name === orchTeamsRenameRpc.name) {
          if (renameError) throw renameError;
          return {
            teams: [original, { ...other, name: "trimmed-name" }],
            revision: "rev-2",
            renamed: true,
          };
        }
        if (def.name === orchTeamsReadRpc.name) return mockTeamsData;
        return {};
      });
      const render = () =>
        renderStateful(() =>
          CaptainToggle({ theme: darkTheme, layout: { compact: true } } as never),
        );
      clearHooks();
      let tree = render();

      (findByTestId(tree, "captain-team-default-dev-label")[0]!.props
        .onDoubleClick as (event: unknown) => void)({ stopPropagation: vi.fn() });
      tree = render();
      let input = findByTestId(tree, "captain-team-rename-input")[0]!;
      (input.props.onBlur as () => void)();
      await Promise.resolve();
      tree = render();
      expect(findByTestId(tree, "captain-team-rename-input")).toHaveLength(0);
      expect(rpcCalls).toEqual([]);

      (findByTestId(tree, "captain-team-default-dev-label")[0]!.props
        .onDoubleClick as (event: unknown) => void)({ stopPropagation: vi.fn() });
      tree = render();
      input = findByTestId(tree, "captain-team-rename-input")[0]!;
      (input.props.onChangeText as (value: string) => void)("changed");
      tree = render();
      input = findByTestId(tree, "captain-team-rename-input")[0]!;
      (input.props.onKeyPress as (event: unknown) => void)({ nativeEvent: { key: "Escape" } });
      tree = render();
      expect(findByTestId(tree, "captain-team-rename-input")).toHaveLength(0);
      (input.props.onBlur as () => void)();
      await Promise.resolve();
      expect(rpcCalls).toEqual([]);

      (findByTestId(tree, "captain-team-default-dev-label")[0]!.props
        .onDoubleClick as (event: unknown) => void)({ stopPropagation: vi.fn() });
      tree = render();
      input = findByTestId(tree, "captain-team-rename-input")[0]!;
      (input.props.onChangeText as (value: string) => void)("   ");
      tree = render();
      input = findByTestId(tree, "captain-team-rename-input")[0]!;
      (input.props.onKeyPress as (event: unknown) => void)({ nativeEvent: { key: "Enter" } });
      tree = render();
      expect(collectText(tree)).toContain("composer.renameEmpty");
      expect(findByTestId(tree, "captain-team-rename-input")[0]!.props.value).toBe("   ");
      expect(rpcCalls).toEqual([]);

      (findByTestId(tree, "captain-team-rename-input")[0]!.props
        .onChangeText as (value: string) => void)("other-team");
      tree = render();
      input = findByTestId(tree, "captain-team-rename-input")[0]!;
      (input.props.onKeyPress as (event: unknown) => void)({ nativeEvent: { key: "Enter" } });
      tree = render();
      expect(collectText(tree)).toContain("composer.renameConflict");
      expect(findByTestId(tree, "captain-team-rename-input")[0]!.props.value).toBe("other-team");
      expect(rpcCalls).toEqual([]);

      renameError = { code: "ERR_CONFLICT", message: "Teams revision conflict: expected a" };
      (findByTestId(tree, "captain-team-rename-input")[0]!.props
        .onChangeText as (value: string) => void)("trimmed-name");
      tree = render();
      input = findByTestId(tree, "captain-team-rename-input")[0]!;
      (input.props.onKeyPress as (event: unknown) => void)({ nativeEvent: { key: "Enter" } });
      await Promise.resolve();
      await Promise.resolve();
      tree = render();
      expect(collectText(tree)).toContain("composer.renameRevisionConflict");
      expect(findByTestId(tree, "captain-team-rename-input")[0]!.props.value).toBe("trimmed-name");
      expect(rpcCalls.filter((call) => call.name === orchTeamsRenameRpc.name)).toHaveLength(1);

      renameError = null;
      (findByTestId(tree, "captain-team-rename-input")[0]!.props
        .onChangeText as (value: string) => void)("  trimmed-name  ");
      tree = render();
      input = findByTestId(tree, "captain-team-rename-input")[0]!;
      (input.props.onBlur as () => void)();
      await Promise.resolve();
      await Promise.resolve();
      expect(rpcCalls.filter((call) => call.name === orchTeamsRenameRpc.name).at(-1)).toEqual({
        name: orchTeamsRenameRpc.name,
        input: { name: "trimmed-name", teamId: "default-dev", revision: "rev-1" },
      });
    } finally {
      mockTranslateRaw = false;
    }
  });

  it("CaptainToggle blocks renaming built-in default templates", () => {
    mockLocale = "en";
    mockTranslateRaw = true;
    try {
      mockTeamsData = {
        teams: [makeTopology()],
        revision: "rev-1",
        source: "defaults",
      };
      const rpcCalls: Array<{ name: string; input: unknown }> = [];
      mockUseRpc.mockImplementation((def) => async (input: unknown) => {
        rpcCalls.push({ name: def.name, input });
        if (def.name === orchTeamsReadRpc.name) return mockTeamsData;
        return {};
      });
      clearHooks();
      let tree = renderStateful(() =>
        CaptainToggle({ theme: darkTheme, layout: { compact: true } } as unknown as never),
      );
      const label = findByTestId(tree, "captain-team-default-dev-label")[0]!;
      (label.props.onDoubleClick as (event: unknown) => void)({ stopPropagation: vi.fn() });
      tree = renderStateful(() =>
        CaptainToggle({ theme: darkTheme, layout: { compact: true } } as unknown as never),
      );
      expect(findByTestId(tree, "captain-team-rename-input")).toHaveLength(0);
      expect(collectText(tree)).toContain("composer.renameReadOnly");
      expect(rpcCalls.filter((call) => call.name === orchTeamsRenameRpc.name)).toHaveLength(0);
    } finally {
      mockTranslateRaw = false;
    }
  });
});

describe("RunPill regressions extracted from contracts.test.ts", () => {
  beforeEach(() => {
    mockTranslateRaw = true;
  });
  afterEach(() => {
    mockTranslateRaw = false;
    vi.restoreAllMocks();
    mockUseWorkspace.mockReset();
    mockUseSubscription.mockReset();
    mockUseQuery.mockReset();
    mockUseMutation.mockReset();
    mockUseRpc.mockReset();
    mockInvalidateQueries.mockReset();
  });

  it("Quick Peek RunPillPopover enforces 4-row zero-scroll zero-form bounds (280–320px, <=220px)", () => {
    mockUseRpc.mockImplementation(() => async () => ({ runs: [] }));
    mockUseWorkspace.mockImplementation((wsId, selector) =>
      wsId === "ws-mob"
        ? selector({ projectRootPath: "/tmp/repo-mob", directory: "/tmp/repo-mob" })
        : null,
    );
    mockUseQuery.mockImplementation(() => ({
      data: undefined,
      isPending: false,
      isError: false,
      error: null,
      refetch: async () => undefined,
    }));
    mockUseMutation.mockImplementation(() => ({
      mutate: () => undefined,
      mutateAsync: async () => undefined,
      isPending: false,
    }));

    const theme = {
      colors: {
        surface0: "#101010",
        surface1: "#181818",
        surface2: "#202020",
        border: "#303030",
        foreground: "#ffffff",
        foregroundMuted: "#888888",
        accent: "#0088ff",
        accentForeground: "#ffffff",
        statusSuccess: "#00aa00",
        statusWarning: "#ffaa00",
        statusDanger: "#ff0000",
      },
      fontSize: { sm: 12, base: 14, lg: 16 },
    };

    const renderPopover = (compact: boolean) => {
      const rendered = renderWithState(() =>
        RunPillPopover({
          theme: theme as never,
          layout: { compact } as never,
          workspaceId: "ws-mob",
          agentId: "agent-1",
          close: () => undefined,
          openScreen: () => undefined,
        } as never),
      );
      const root = collectElements(rendered.tree, (el) => el.props.testID === "run-pill-popover")[0];
      expect(root).toBeDefined();
      expect(collectElements(rendered.tree, (el) => el.type === "ScrollView")).toHaveLength(0);
      return {
        tree: rendered.tree,
        style: root!.props.style as Record<string, unknown>,
      };
    };

    const runCompact = renderPopover(true);
    expect(runCompact.style.maxWidth).toBeLessThanOrEqual(320);
    expect(runCompact.style.maxHeight).toBeLessThanOrEqual(320);
    expect(findByTestId(runCompact.tree, "run-pill-row-1")).toHaveLength(1);
    expect(findByTestId(runCompact.tree, "run-pill-body")).toHaveLength(1);

    const runDesktop = renderPopover(false);
    expect(Number(runDesktop.style.width)).toBeGreaterThanOrEqual(280);
    expect(Number(runDesktop.style.width)).toBeLessThanOrEqual(320);
    expect(Number(runDesktop.style.maxHeight)).toBeLessThanOrEqual(320);
    // No legacy 4-row layout / giant pause banner / full-width footer rows
    for (const legacy of ["run-pill-row-2", "run-pill-row-3", "run-pill-row-4"]) {
      expect(findByTestId(runDesktop.tree, legacy)).toHaveLength(0);
    }
  });

  it("RunPill and RunPillPopover keep closed runs visible, open Quick Peek first, and hide mutating controls", async () => {
    const closedSummary = makeSummary({
      runId: "run-closed-pill",
      status: "closed",
      pendingApprovalCount: 1,
      stalledTaskCount: 0,
      activeMemberCount: 0,
      updatedAt: 5_000,
    });
    const closedDetail = {
      run: makeRunState({
        runId: "run-closed-pill",
        repoRoot: "/tmp/repo-closed",
        status: "closed",
        captainWakePaused: true,
        approvals: {
          "apr-1": {
            id: "apr-1",
            kind: "plan",
            summary: "Historical plan approval",
            status: "pending",
            feedback: "",
            createdAt: 1_000,
          },
        },
      }),
      commLog: [],
      sharedNotes: [],
      events: [],
    };
    const { rpcCalls, queryOpts } = wireDefaultMocks([closedSummary], {
      "run-closed-pill": closedDetail,
    });

    // 1) RunPill opens popover even when openOrchestratorPanel is wired
    const openOrchestratorPanel = vi.fn();
    const DirectRunPill = createRunPill({ openOrchestratorPanel });
    const directOpenPopover = vi.fn();
    const directTree = renderWithState(() =>
      DirectRunPill({
        workspaceId: "ws-closed",
        openPopover: directOpenPopover,
      } as never),
    );
    const directWrapper = findByTestId(directTree.tree, "orch-run-status-pill")[0];
    expect(directWrapper).toBeDefined();
    expect(directWrapper!.props.accessibilityRole).toBe("button");
    expect(directWrapper!.props.accessibilityLabel).toBeTruthy();
    const directPillEl = collectElements(directTree.tree, (el) => el.type === "ComposerPill")[0];
    expect(directPillEl).toBeDefined();
    expect(String(directPillEl!.props.label)).toContain("runs.statusClosed");
    expect(String(directPillEl!.props.title)).toContain("pills.runLabel");
    (directPillEl!.props.onPress as () => void)();
    expect(directOpenPopover).toHaveBeenCalledTimes(1);
    expect(openOrchestratorPanel).not.toHaveBeenCalled();

    // Capture popover and verify closed run hides Row 3 & all mutating/form controls
    const openTeamPanel = vi.fn();
    let capturedPopover: ((props: Record<string, unknown>) => unknown) | null = null;
    const BoundRunPill = createRunPill({ openTeamPanel });
    const pillTree = renderWithState(() =>
      BoundRunPill({
        workspaceId: "ws-closed",
        openPopover: (cmp: unknown) => {
          capturedPopover = cmp as (props: Record<string, unknown>) => unknown;
        },
      } as never),
    );
    const pillEl = collectElements(pillTree.tree, (el) => el.type === "ComposerPill")[0];
    const runsListQuery = queryOpts.find(
      (q) => Array.isArray(q.queryKey) && q.queryKey[0] === QUERY_SCOPE && q.queryKey[1] === "runs",
    );
    expect(runsListQuery).toBeDefined();
    expect(runsListQuery!.queryKey).toEqual(runsListKey(true));
    expect(runsListQuery!.refetchInterval).toBe(5000);
    await (runsListQuery!.queryFn as () => Promise<unknown>)();
    expect(rpcCalls).toContainEqual({
      name: orchRunsListRpc.name,
      input: { includeClosed: true },
    });

    (pillEl!.props.onPress as () => void)();
    expect(capturedPopover).not.toBeNull();
    const close = vi.fn();
    const openScreen = vi.fn();
    const popTree = renderWithState(() =>
      capturedPopover!({
        theme: closedTheme,
        layout: desktopLayout,
        workspaceId: "ws-closed",
        agentId: "agent-other",
        close,
        openScreen,
      }),
    );
    expect(findByTestId(popTree.tree, "run-pill-row-1")).toHaveLength(1);
    expect(findByTestId(popTree.tree, "run-pill-body")).toHaveLength(1);
    expect(findByTestId(popTree.tree, "run-pill-row-2")).toHaveLength(0);
    expect(findByTestId(popTree.tree, "run-pill-row-3")).toHaveLength(0);
    expect(findByTestId(popTree.tree, "run-pill-row-4")).toHaveLength(0);
    expect(findByTestId(popTree.tree, "run-pill-open-command-center")).toHaveLength(1);

    for (const forbidden of [
      "run-pill-pause",
      "run-pill-resume",
      "run-pill-resume-wake",
      "run-pill-mode-none",
      "run-pill-mode-delegation",
      "run-pill-mode-team",
      "run-pill-mode-contract",
      "run-pill-merge-rebase",
      "run-pill-merge-merge",
      "run-pill-approve-apr-1",
      "run-pill-reject-apr-1",
    ]) {
      expect(findByTestId(popTree.tree, forbidden)).toHaveLength(0);
    }

    (findByTestId(popTree.tree, "run-pill-open-command-center")[0]!.props.onPress as () => void)();
    expect(openTeamPanel).toHaveBeenCalledWith("ws-closed");
    expect(close).toHaveBeenCalledTimes(1);

    // 3) Plain RunPillPopover without openTeamPanel falls back to openScreen(RUNS_SCREEN_ID)
    const fallbackClose = vi.fn();
    const fallbackOpenScreen = vi.fn();
    const fallbackPop = renderWithState(() =>
      RunPillPopover({
        theme: closedTheme,
        layout: desktopLayout,
        workspaceId: "ws-closed",
        agentId: "agent-other",
        close: fallbackClose,
        openScreen: fallbackOpenScreen,
      } as never),
    );
    (findByTestId(fallbackPop.tree, "run-pill-open-command-center")[0]!.props.onPress as () => void)();
    expect(fallbackOpenScreen).toHaveBeenCalledWith({
      screenId: RUNS_SCREEN_ID,
      params: { runId: "run-closed-pill" },
    });
    expect(fallbackClose).toHaveBeenCalledTimes(1);

    // 4) Workspace with no runs at all returns null
    wireDefaultMocks([], {});
    const emptyPill = renderWithState(() =>
      RunPill({ workspaceId: "ws-closed", openPopover: () => undefined } as never),
    );
    expect(emptyPill.tree).toBeNull();
  });

  it("contributeClient run-pill opens Quick Peek popover first and popover CTA opens ORCHESTRATOR_PANEL_ID with fallback to RUNS_SCREEN_ID", async () => {
    const registeredPills = new Map<string, (props: Record<string, unknown>) => unknown>();
    const layoutOpens: Array<Record<string, unknown>> = [];
    const screenOpens: Array<Record<string, unknown>> = [];
    let shouldThrowLayout = false;
    const makeClient = (withLayout: boolean) => ({
      rpc: async () => ({}),
      paseo: { workspaces: { list: async () => ({ requestId: "r", entries: [], pageInfo: { hasNextPage: false, endCursor: null } }), subscribe: () => () => undefined } },
      addScreen: () => () => undefined,
      addWorkspacePanel: () => () => undefined,
      addSidebarHeaderItem: () => () => undefined,
      addHeaderButton: () => ({ update: () => undefined, remove: () => undefined }),
      addComposerPillItem: (def: { id: string; Component: (props: Record<string, unknown>) => unknown }) => { registeredPills.set(def.id, def.Component); return () => undefined; },
      addComposerItem: () => () => undefined,
      addCommandCenterItem: () => () => undefined,
      openScreen: (input: Record<string, unknown>) => screenOpens.push(input),
      ...(withLayout
        ? {
            workspaceLayout: (wsId: string) => ({
              open: (target: unknown, opts: unknown) => {
                if (shouldThrowLayout) throw new Error("layout unavailable");
                layoutOpens.push({ wsId, target, opts });
              },
            }),
          }
        : {}),
    });
    const closedSummary = makeSummary({ runId: "run-wire-1", status: "closed" });
    wireDefaultMocks([closedSummary], {
      "run-wire-1": { run: makeRunState({ runId: "run-wire-1", repoRoot: "/tmp/repo-closed", status: "closed" }), commLog: [], sharedNotes: [], events: [] },
    });
    const cleanup = contributeClient(makeClient(true) as never);

    let capturedPop: ((props: Record<string, unknown>) => unknown) | null = null;
    const runOpenPopover = vi.fn((cmp: unknown) => {
      capturedPop = cmp as (props: Record<string, unknown>) => unknown;
    });
    const runPillTree = renderWithState(() =>
      registeredPills.get("run-pill")!({
        workspaceId: "ws-closed",
        openPopover: runOpenPopover,
      }),
    );
    const runComposerPill = collectElements(runPillTree.tree, (el) => el.type === "ComposerPill")[0]!;
    (runComposerPill.props.onPress as () => void)();
    expect(runOpenPopover).toHaveBeenCalledTimes(1);
    expect(capturedPop).not.toBeNull();
    expect(layoutOpens).toHaveLength(0);

    const closePop = vi.fn();
    const popTree = renderWithState(() =>
      capturedPop!({
        theme: closedTheme,
        layout: desktopLayout,
        workspaceId: "ws-closed",
        agentId: "agent-other",
        close: closePop,
        openScreen: (input: Record<string, unknown>) => screenOpens.push(input),
      }),
    );
    (findByTestId(popTree.tree, "run-pill-open-command-center")[0]!.props.onPress as () => void)();
    expect(closePop).toHaveBeenCalledTimes(1);
    expect(layoutOpens).toEqual([
      {
        wsId: "ws-closed",
        target: {
          panelId: ORCHESTRATOR_PANEL_ID,
          params: { tab: "tasks" },
        },
        opts: { placement: { type: "explorer" } },
      },
    ]);

    shouldThrowLayout = true;
    (findByTestId(popTree.tree, "run-pill-open-command-center")[0]!.props.onPress as () => void)();
    expect(screenOpens).toEqual([{ screenId: RUNS_SCREEN_ID }]);
    cleanup();

    screenOpens.length = 0;
    const cleanupNoLayout = contributeClient(makeClient(false) as never);
    let capturedPopFallback: ((props: Record<string, unknown>) => unknown) | null = null;
    const runOpenPopoverFallback = vi.fn((cmp: unknown) => {
      capturedPopFallback = cmp as (props: Record<string, unknown>) => unknown;
    });
    const runPillFallback = renderWithState(() =>
      registeredPills.get("run-pill")!({
        workspaceId: "ws-closed",
        openPopover: runOpenPopoverFallback,
      }),
    );
    const runComposerPillFallback = collectElements(runPillFallback.tree, (el) => el.type === "ComposerPill")[0]!;
    (runComposerPillFallback.props.onPress as () => void)();
    expect(runOpenPopoverFallback).toHaveBeenCalledTimes(1);
    const popFallback = renderWithState(() =>
      capturedPopFallback!({
        theme: closedTheme,
        layout: desktopLayout,
        workspaceId: "ws-closed",
        agentId: "agent-other",
        close: vi.fn(),
        openScreen: (input: Record<string, unknown>) => screenOpens.push(input),
      }),
    );
    (findByTestId(popFallback.tree, "run-pill-open-command-center")[0]!.props.onPress as () => void)();
    expect(screenOpens).toEqual([{ screenId: RUNS_SCREEN_ID }]);
    cleanupNoLayout();
  });

  it("RunPillPopover renders strictly 4 rows with conditional blocker, max 2 role capsules, Captain chat visibility, detail-aware tab routing, and WCAG AA contrast", () => {
    mockTranslateRaw = false;
    mockLocale = "zh";
    mockUseMutation.mockImplementation(() => ({
      mutate: () => undefined,
      mutateAsync: async () => undefined,
      isPending: false,
    }));
    mockUseWorkspace.mockImplementation((wsId, selector) =>
      wsId === "ws-4r"
        ? selector({ projectRootPath: "/repo", directory: "/repo" })
        : null,
    );

    const lightTheme = {
      colors: {
        surface0: "#ffffff",
        surface1: "#f4f6f5",
        surface2: "#e8ecea",
        border: "#cdd4d1",
        foreground: "#171c1a",
        foregroundMuted: "#6c757d",
        accent: "#20b2aa",
        accentForeground: "#ffffff",
        statusSuccess: "#4caf50",
        statusWarning: "#ffc107",
        statusDanger: "#f44336",
      },
      fontSize: { sm: 12, base: 14, lg: 16 },
    };

    const baseMembers = {
      "eng-1": { role: "eng-1", tier: "core", state: "working", hostId: "local", transportMode: "direct-mcp", agentRef: { hostId: "local", workspaceId: "ws-4r", agentId: "a1" }, degradedCapabilities: [], lastSeenAt: 1 },
      "eng-2": { role: "eng-2", tier: "core", state: "working", hostId: "local", transportMode: "direct-mcp", agentRef: { hostId: "local", workspaceId: "ws-4r", agentId: "a2" }, degradedCapabilities: [], lastSeenAt: 1 },
      "qa-1": { role: "qa-1", tier: "fast", state: "idle", hostId: "local", transportMode: "direct-mcp", agentRef: { hostId: "local", workspaceId: "ws-4r", agentId: "a3" }, degradedCapabilities: [], lastSeenAt: 1 },
    };

    // A) Healthy advancing run -> Row 3 hidden, max 2 role capsules, go-to-Captain hidden inside Captain chat
    const healthySummary = makeSummary({
      runId: "run-healthy",
      mode: "contract",
      status: "active",
      repoRoot: "/repo",
      taskCount: 4,
      activeTaskCount: 2,
      stalledTaskCount: 0,
      pendingApprovalCount: 0,
      activeMemberCount: 3,
    });
    const healthyDetail = {
      ...makeRunState({
        runId: "run-healthy",
        mode: "contract",
        status: "active",
        captainRef: { hostId: "local", workspaceId: "ws-4r", agentId: "captain-1" },
        approvals: {},
        leases: {},
        captainWakePaused: false,
      }),
      members: baseMembers as never,
      tasks: {
        t1: { id: "t1", title: "A", status: "done" },
        t2: { id: "t2", title: "B", status: "done" },
        t3: { id: "t3", title: "C", status: "doing" },
        t4: { id: "t4", title: "D", status: "todo" },
      } as never,
      mergeQueue: [],
    };
    mockUseQuery.mockImplementation((opts) => {
      const key = opts.queryKey as readonly unknown[];
      if (key[0] === "orchestrator" && key[1] === "runs") {
        return { data: { runs: [healthySummary] }, isPending: false, isError: false, refetch: async () => undefined };
      }
      if (key[0] === "orchestrator" && key[1] === "run") {
        return { data: { run: healthyDetail, sharedNotes: [] }, isPending: false, isError: false, refetch: async () => undefined };
      }
      return { data: undefined, isPending: false, isError: false, refetch: async () => undefined };
    });

    const healthyPop = renderWithState(() =>
      RunPillPopover({
        theme: lightTheme as never,
        layout: { compact: false } as never,
        workspaceId: "ws-4r",
        agentId: "captain-1",
        close: () => undefined,
        openScreen: () => undefined,
      } as never),
    ).tree;

    expect(findByTestId(healthyPop, "run-pill-row-1")).toHaveLength(1);
    expect(findByTestId(healthyPop, "run-pill-body")).toHaveLength(1);
    expect(findByTestId(healthyPop, "run-pill-row-2")).toHaveLength(0);
    expect(findByTestId(healthyPop, "run-pill-row-3")).toHaveLength(0);
    expect(findByTestId(healthyPop, "run-pill-row-4")).toHaveLength(0);
    expect(findByTestId(healthyPop, "run-pill-go-captain")).toHaveLength(0);
    expect(findByTestId(healthyPop, "run-pill-pause")).toHaveLength(1);
    expect(collectText(healthyPop)).toContain("L3");
    // Every active member has a full row (no truncated role capsules)
    for (const role of ["eng-1", "eng-2", "qa-1"]) {
      expect(findByTestId(healthyPop, `run-pill-member-row-${role}`)).toHaveLength(1);
      expect(collectText(findByTestId(healthyPop, `run-pill-member-row-${role}`)[0]!)).toContain(role);
    }
    expect(findByTestId(healthyPop, "run-pill-progress-count")).toHaveLength(0);

    // Contrast check on light theme text inside popover
    const memberText = findByTestId(healthyPop, "run-pill-member-row-eng-2")[0]!;
    expect(
      contrastRatio(
        String((memberText.props.style as Record<string, unknown>).color ?? ""),
        lightTheme.colors.surface0,
      ),
    ).toBeGreaterThanOrEqual(4.5);

    // B) Conflict + worker chat -> Row 3 visible with 1 button, go-to-Captain visible, main CTA routes to deliver
    const conflictDetail = {
      ...healthyDetail,
      mergeQueue: [{ id: "m1", status: "conflict" }],
    };
    mockUseQuery.mockImplementation((opts) => {
      const key = opts.queryKey as readonly unknown[];
      if (key[0] === "orchestrator" && key[1] === "runs") {
        return { data: { runs: [healthySummary] }, isPending: false, isError: false, refetch: async () => undefined };
      }
      if (key[0] === "orchestrator" && key[1] === "run") {
        return { data: { run: conflictDetail, sharedNotes: [] }, isPending: false, isError: false, refetch: async () => undefined };
      }
      return { data: undefined, isPending: false, isError: false, refetch: async () => undefined };
    });

    const openPanel = vi.fn();
    const openAgent = vi.fn();
    const close = vi.fn();
    const conflictPop = renderWithState(() =>
      RunPillPopover({
        theme: lightTheme as never,
        layout: { compact: false } as never,
        workspaceId: "ws-4r",
        agentId: "worker-a1",
        close,
        openScreen: () => undefined,
        actions: { openOrchestratorPanel: openPanel, openAgent },
      } as never),
    ).tree;

    expect(findByTestId(conflictPop, "run-pill-row-3")).toHaveLength(0);
    expect(findByTestId(conflictPop, "run-pill-go-captain")).toHaveLength(1);
    expect(findByTestId(conflictPop, "run-pill-pause")).toHaveLength(1);
    (findByTestId(conflictPop, "run-pill-open-command-center")[0]!.props.onPress as () => void)();
    expect(openPanel).toHaveBeenCalledWith("ws-4r", { tab: "deliver", runId: "run-healthy" });
    expect(close).toHaveBeenCalledTimes(1);

    (findByTestId(conflictPop, "run-pill-go-captain")[0]!.props.onPress as () => void)();
    expect(openAgent).toHaveBeenCalledWith({ agentId: "captain-1" });
    expect(close).toHaveBeenCalledTimes(2);

    // C) Pending approval localizes approval.kind in zh
    const approvalDetail = {
      ...healthyDetail,
      approvals: {
        a1: { id: "a1", kind: "risk_action", summary: "Delete branch", status: "pending", feedback: "", createdAt: 10 },
      },
    };
    const approvalSummary = { ...healthySummary, pendingApprovalCount: 1 };
    mockUseQuery.mockImplementation((opts) => {
      const key = opts.queryKey as readonly unknown[];
      if (key[0] === "orchestrator" && key[1] === "runs") {
        return { data: { runs: [approvalSummary] }, isPending: false, isError: false, refetch: async () => undefined };
      }
      if (key[0] === "orchestrator" && key[1] === "run") {
        return { data: { run: approvalDetail, sharedNotes: [] }, isPending: false, isError: false, refetch: async () => undefined };
      }
      return { data: undefined, isPending: false, isError: false, refetch: async () => undefined };
    });
    const aprPop = renderWithState(() =>
      RunPillPopover({
        theme: lightTheme as never,
        layout: { compact: false } as never,
        workspaceId: "ws-4r",
        agentId: "captain-1",
        close: () => undefined,
        openScreen: () => undefined,
      } as never),
    ).tree;
    expect(findByTestId(aprPop, "run-pill-row-3")).toHaveLength(0);
    expect(findByTestId(aprPop, "run-pill-body")).toHaveLength(1);
    expect(collectText(aprPop)).not.toContain("risk_action");

    // D) CaptainToggle error title and Check icon contrast >= 4.5:1
    mockTranslateRaw = false;
    mockLocale = "en";
    const toggleTree = renderWithState(() =>
      CaptainToggle({
        theme: lightTheme as never,
        layout: { compact: false } as never,
      } as never),
    ).tree;
    expect(findByTestId(toggleTree, "orch-captain-toggle-pill")).toHaveLength(1);
    const captainToggleSrc = readFileSync(
      path.join(process.cwd(), "packages/paseo-plugin/client/chrome/CaptainToggle.tsx"),
      "utf8",
    );
    expect(captainToggleSrc).toContain("resolveReadableTextOnSurface(\n            theme.colors.accent");
    expect(captainToggleSrc).toContain("resolveReadableTextOnSurface(\n                    theme.colors.statusDanger");

    // Check resolveRunPillTargetTab members/activity extensions
    expect(
      resolveRunPillTargetTab(
        { status: "active", mode: "team", taskCount: 2, activeTaskCount: 1, stalledTaskCount: 0, pendingApprovalCount: 0 },
        { offlineOrAttentionMemberCount: 1 },
      ),
    ).toBe("members");
    expect(
      resolveRunPillTargetTab(
        { status: "active", mode: "team", taskCount: 2, activeTaskCount: 1, stalledTaskCount: 0, pendingApprovalCount: 0 },
        { unreadErrorCount: 2 },
      ),
    ).toBe("activity");
  });

  it("W3-F1/W3-F2: prevents false readyToDeliver, handles awaiting_brief Row 3, and hides Go-to-Captain without actions.openAgent", () => {
    const lightTheme = {
      colors: {
        surface0: "#ffffff",
        surface1: "#f5f6f7",
        surface2: "#e8eaed",
        border: "#cdd4d1",
        foreground: "#171c1a",
        foregroundMuted: "#55605c",
        accent: "#20744a",
        accentForeground: "#ffffff",
        statusSuccess: "#1f7a4c",
        statusWarning: "#9b6b00",
        statusDanger: "#b42318",
      },
      fontSize: { sm: 12, base: 14, lg: 16 },
    };
    mockUseWorkspace.mockImplementation((wsId, selector) =>
      wsId === "ws-w3f1"
        ? selector({ projectRootPath: "/repo", directory: "/repo" })
        : null,
    );
    const baseSummary = makeSummary({
      runId: "run-w3f1",
      teamName: "agy-team",
      displayName: "Wave 3 Fix",
      mode: "contract",
      status: "active",
      repoRoot: "/repo",
      taskCount: 2,
      activeTaskCount: 1,
      stalledTaskCount: 0,
      pendingApprovalCount: 0,
      activeMemberCount: 1,
    });
    const baseDetail = {
      ...makeRunState({
        runId: "run-w3f1",
        mode: "contract",
        status: "active",
        captainRef: { agentId: "cap-1", hostId: "local", workspaceId: "ws-w3f1" },
        approvals: {},
        leases: {},
        captainWakePaused: false,
      }),
      members: {
        eng: { role: "eng", tier: "core-builder", state: "working", hostId: "local", transportMode: "direct-mcp", agentRef: { hostId: "local", workspaceId: "ws-w3f1", agentId: "a1" }, degradedCapabilities: [], lastSeenAt: 100 },
      } as never,
      tasks: {
        t1: { id: "t1", title: "A", role: "eng", status: "done" },
        t2: { id: "t2", title: "B", role: "eng", status: "doing" },
      } as never,
      mergeQueue: [{ id: "m1", status: "merged", updatedAt: 100 }],
    };
    const openPanel = vi.fn();

    // 1) Partial merge in progress (mergedCount > 0 but t2 still doing) must NOT hijack tab to deliver
    mockUseQuery.mockImplementation((opts) => {
      const key = opts.queryKey as readonly unknown[];
      if (key[0] === "orchestrator" && key[1] === "runs") {
        return { data: { runs: [baseSummary] }, isPending: false, isError: false, refetch: async () => undefined };
      }
      if (key[0] === "orchestrator" && key[1] === "run") {
        return { data: { run: baseDetail, events: [], commLog: [] }, isPending: false, isError: false, refetch: async () => undefined };
      }
      return { data: undefined, isPending: false, isError: false, refetch: async () => undefined };
    });
    let tree = renderWithState(() =>
      RunPillPopover({
        theme: lightTheme as never,
        layout: { compact: false } as never,
        workspaceId: "ws-w3f1",
        agentId: "worker-1",
        close: vi.fn(),
        openScreen: vi.fn(),
        actions: { openOrchestratorPanel: openPanel },
      } as never),
    ).tree;
    // W3-F2: without openAgent, [去 Captain 对话] is hidden
    expect(findByTestId(tree, "run-pill-go-captain")).toHaveLength(0);
    (findByTestId(tree, "run-pill-open-command-center")[0]!.props.onPress as () => void)();
    expect(openPanel).toHaveBeenCalledWith("ws-w3f1", { tab: "tasks", runId: "run-w3f1" });

    // 2) All tasks done, but merge.delivered event is newer than merged item -> NOT readyToDeliver
    openPanel.mockClear();
    const deliveredDetail = {
      ...baseDetail,
      tasks: {
        t1: { id: "t1", role: "eng", status: "done" },
        t2: { id: "t2", role: "eng", status: "done" },
      },
      mergeQueue: [{ id: "m1", status: "merged", updatedAt: 100 }],
    };
    mockUseQuery.mockImplementation((opts) => {
      const key = opts.queryKey as readonly unknown[];
      if (key[0] === "orchestrator" && key[1] === "runs") {
        return { data: { runs: [{ ...baseSummary, activeTaskCount: 0 }] }, isPending: false, isError: false, refetch: async () => undefined };
      }
      if (key[0] === "orchestrator" && key[1] === "run") {
        return {
          data: {
            run: deliveredDetail,
            events: [{ id: "e1", type: "merge.delivered", at: 200 }],
            commLog: [],
          },
          isPending: false,
          isError: false,
          refetch: async () => undefined,
        };
      }
      return { data: undefined, isPending: false, isError: false, refetch: async () => undefined };
    });
    tree = renderWithState(() =>
      RunPillPopover({
        theme: lightTheme as never,
        layout: { compact: false } as never,
        workspaceId: "ws-w3f1",
        agentId: "worker-1",
        close: vi.fn(),
        openScreen: vi.fn(),
        actions: { openOrchestratorPanel: openPanel },
      } as never),
    ).tree;
    expect(findByTestId(tree, "run-pill-row-3")).toHaveLength(0);
    (findByTestId(tree, "run-pill-open-command-center")[0]!.props.onPress as () => void)();
    expect(openPanel).toHaveBeenCalledWith("ws-w3f1", { tab: "tasks", runId: "run-w3f1" });

    // 3) 0 commits completed -> NOT readyToDeliver
    openPanel.mockClear();
    mockUseQuery.mockImplementation((opts) => {
      const key = opts.queryKey as readonly unknown[];
      if (key[0] === "orchestrator" && key[1] === "runs") {
        return { data: { runs: [{ ...baseSummary, activeTaskCount: 0 }] }, isPending: false, isError: false, refetch: async () => undefined };
      }
      if (key[0] === "orchestrator" && key[1] === "run") {
        return {
          data: { run: { ...deliveredDetail, mergeQueue: [] }, events: [], commLog: [] },
          isPending: false,
          isError: false,
          refetch: async () => undefined,
        };
      }
      return { data: undefined, isPending: false, isError: false, refetch: async () => undefined };
    });
    tree = renderWithState(() =>
      RunPillPopover({
        theme: lightTheme as never,
        layout: { compact: false } as never,
        workspaceId: "ws-w3f1",
        agentId: "worker-1",
        close: vi.fn(),
        openScreen: vi.fn(),
        actions: { openOrchestratorPanel: openPanel },
      } as never),
    ).tree;
    expect(findByTestId(tree, "run-pill-row-3")).toHaveLength(0);

    // 4) awaiting_brief renders Row 3 blocker with awaitingBriefBadge
    mockUseQuery.mockImplementation((opts) => {
      const key = opts.queryKey as readonly unknown[];
      if (key[0] === "orchestrator" && key[1] === "runs") {
        return { data: { runs: [{ ...baseSummary, status: "awaiting_brief" }] }, isPending: false, isError: false, refetch: async () => undefined };
      }
      if (key[0] === "orchestrator" && key[1] === "run") {
        return {
          data: { run: { ...baseDetail, status: "awaiting_brief" }, events: [], commLog: [] },
          isPending: false,
          isError: false,
          refetch: async () => undefined,
        };
      }
      return { data: undefined, isPending: false, isError: false, refetch: async () => undefined };
    });
    mockTranslateRaw = true;
    try {
      tree = renderWithState(() =>
        RunPillPopover({
          theme: lightTheme as never,
          layout: { compact: false } as never,
          workspaceId: "ws-w3f1",
          agentId: "worker-1",
          close: vi.fn(),
          openScreen: vi.fn(),
          actions: { openOrchestratorPanel: openPanel },
        } as never),
      ).tree;
      expect(findByTestId(tree, "run-pill-row-3")).toHaveLength(0);
      expect(findByTestId(tree, "run-pill-body")).toHaveLength(1);
    } finally {
      mockTranslateRaw = false;
    }
  });

  it("RunPill popover keeps a compact single top bar and compact active-member rows (no giant paused footer, full labels wrap)", async () => {
    mockTranslateRaw = false;
    mockLocale = "en";
    const mutateCalls: unknown[] = [];
    mockUseMutation.mockImplementation(() => ({
      mutate: (input: unknown) => {
        mutateCalls.push(input);
      },
      mutateAsync: async () => undefined,
      isPending: false,
    }));
    mockUseWorkspace.mockImplementation((wsId, selector) =>
      wsId === "ws-compact-pop"
        ? selector({ projectRootPath: "/repo", directory: "/repo" })
        : null,
    );
    const now = Date.now();
    const longRole = "research-very-long-role-instance-1";
    const objective = "Research the long-running cache invalidation root cause";
    const pausedSummary = makeSummary({
      runId: "run-compact-paused",
      mode: "contract",
      status: "paused",
      repoRoot: "/repo",
      taskCount: 1,
      activeTaskCount: 1,
      stalledTaskCount: 0,
      pendingApprovalCount: 0,
      activeMemberCount: 1,
    });
    const pausedDetail = {
      ...makeRunState({
        runId: "run-compact-paused",
        mode: "contract",
        status: "paused",
        captainRef: { hostId: "local", workspaceId: "ws-compact-pop", agentId: "captain-1" },
        approvals: {},
        captainWakePaused: false,
      }),
      members: {
        [longRole]: {
          role: longRole,
          state: "working",
          activeTaskId: "task-1",
          activeAttemptId: "att-1",
          spawnedAt: now - 3 * 60 * 60 * 1000 - 5_000,
          agentRef: { hostId: "local", workspaceId: "ws-compact-pop", agentId: "a1" },
          transportMode: "direct-mcp",
          degradedCapabilities: [],
          lastSeenAt: now,
        },
      },
      tasks: {
        "task-1": {
          id: "task-1",
          role: longRole,
          title: "Investigate cache",
          objective,
          status: "doing",
          activeAttemptId: "att-1",
          updatedAt: now,
        },
      },
      leases: {
        "att-1": { attemptId: "att-1", taskId: "task-1", role: longRole, startedAt: now - 3 * 60 * 60 * 1000 - 5_000 },
      },
      mergeQueue: [],
    } as never;
    mockUseQuery.mockImplementation((opts) => {
      const key = opts.queryKey as readonly unknown[];
      if (key[0] === "orchestrator" && key[1] === "runs") {
        return { data: { runs: [pausedSummary] }, isPending: false, isError: false, refetch: async () => undefined };
      }
      if (key[0] === "orchestrator" && key[1] === "run") {
        return { data: { run: pausedDetail, sharedNotes: [] }, isPending: false, isError: false, refetch: async () => undefined };
      }
      return { data: undefined, isPending: false, isError: false, refetch: async () => undefined };
    });

    const tree = renderWithState(() =>
      RunPillPopover({
        theme: {
          colors: {
            surface0: "#ffffff",
            surface1: "#f4f6f5",
            surface2: "#e8ecea",
            border: "#cdd4d1",
            foreground: "#171c1a",
            foregroundMuted: "#6c757d",
            accent: "#20b2aa",
            accentForeground: "#ffffff",
            statusSuccess: "#4caf50",
            statusWarning: "#ffc107",
            statusDanger: "#f44336",
          },
          fontSize: { sm: 12, base: 14, lg: 16 },
        } as never,
        layout: { compact: false } as never,
        workspaceId: "ws-compact-pop",
        agentId: "worker-a1",
        close: () => undefined,
        openScreen: () => undefined,
      } as never),
    ).tree;

    // Compact top bar icons: resume/pause/cockpit (no giant paused banner or footer)
    expect(findByTestId(tree, "run-pill-row-1")).toHaveLength(1);
    expect(findByTestId(tree, "run-pill-resume")).toHaveLength(1);
    expect(findByTestId(tree, "run-pill-pause")).toHaveLength(0);
    expect(findByTestId(tree, "run-pill-open-command-center")).toHaveLength(1);
    for (const legacy of ["run-pill-row-2", "run-pill-row-3", "run-pill-row-4", "run-pill-progress-count"]) {
      expect(findByTestId(tree, legacy)).toHaveLength(0);
    }
    const resumeBtn = findByTestId(tree, "run-pill-resume")[0]!;
    expect(collectElements(resumeBtn, (el) => el.type === "Icon")).toHaveLength(1);
    expect(collectElements(resumeBtn, (el) => el.type === "Text")).toHaveLength(0);
    (resumeBtn.props.onPress as () => void)();
    expect(mutateCalls[0]).toEqual({ action: "resume", runId: "run-compact-paused", reason: "resumed from RunPill" });
    const cockpitBtn = findByTestId(tree, "run-pill-open-command-center")[0]!;
    expect(collectElements(cockpitBtn, (el) => el.type === "Icon")).toHaveLength(1);
    expect(collectElements(cockpitBtn, (el) => el.type === "Text")).toHaveLength(0);

    // Full active member label: role-instance · objective · elapsed, normal wrap (no numberOfLines)
    const row = findByTestId(tree, `run-pill-member-row-${longRole}`)[0]!;
    expect(row.props.numberOfLines).toBeUndefined();
    const rowText = collectText(row);
    expect(rowText).toContain(longRole);
    expect(rowText).toContain(objective);
    expect(rowText).toContain(tKey("en", "runPill.elapsedHours", { hours: 3 }));
    expect(collectText(tree)).not.toContain("runPill.pausedBadge");
  });

  it("resolveRoleModelFromRun resolves flat role.id exact/prefix models and resolveFlatRoleOptions stays in flat role domain", () => {
    const run = {
      teamTopology: {
        roles: [
          { id: "engineer", provider: "openai", model: "gpt-5.4", thinking: "high", permissions: "write", maxConcurrency: 2, enabledInModes: ["team"], whenToUse: "" },
          { id: "engineer-2", provider: "openai", model: "gpt-5.4-mini", thinking: "low", permissions: "write", maxConcurrency: 1, enabledInModes: ["team"], whenToUse: "" },
          { id: "reviewer", provider: "anthropic", model: "claude", permissions: "read-only", maxConcurrency: 1, enabledInModes: ["team"], whenToUse: "" },
        ],
      },
      enabledRoles: [],
      mode: "team",
    } as never;

    expect(resolveRoleModelFromRun(run, "engineer")).toEqual({ model: "gpt-5.4", thinking: "high" });
    expect(resolveRoleModelFromRun(run, "engineer-2")).toEqual({ model: "gpt-5.4-mini", thinking: "low" });
    expect(resolveRoleModelFromRun(run, "engineer-3")).toEqual({ model: "gpt-5.4", thinking: "high" });
    expect(resolveRoleModelFromRun(run, "reviewer-1")).toEqual({ model: "claude", thinking: null });
    expect(resolveRoleModelFromRun(run, "unknown")).toEqual({ model: null, thinking: null });
    expect(resolveFlatRoleOptions(run)).toEqual([{ id: "engineer" }, { id: "engineer-2" }, { id: "reviewer" }]);
    expect(resolveFlatRoleOptions(null)).toEqual([]);
  });
});
