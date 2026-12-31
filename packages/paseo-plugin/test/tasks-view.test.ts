import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ClosedRunDigest,
  PendingApprovalSummary,
  TaskCardItem,
} from "../shared/ui-contracts.js";
import { tKey } from "../client/i18n.js";

const stateSlots: unknown[] = [];
const refSlots: Array<{ current: unknown }> = [];
let stateCursor = 0;
let refCursor = 0;

function clearHooks() {
  stateSlots.length = 0;
  refSlots.length = 0;
  stateCursor = 0;
  refCursor = 0;
}

function renderStateful<T>(fn: () => T): T {
  stateCursor = 0;
  refCursor = 0;
  return fn();
}

let mockLocale: "en" | "zh" = "en";
let mockRunsData: unknown = { runs: [] };
let mockComposerState: {
  context: "new" | "agent";
  agent: { metadata: Record<string, unknown> };
  setMetadata: ReturnType<typeof vi.fn>;
} = {
  context: "new",
  agent: { metadata: {} },
  setMetadata: vi.fn(),
};
let mockTeamsData: unknown = undefined;
let mockStandbyRemoteData: unknown = undefined;
let mockFooterAgentData: unknown = undefined;
const capturedQueryFns = new Map<string, () => Promise<unknown>>();
const capturedEffects: Array<() => void | (() => void)> = [];
let captureEffectsEnabled = false;

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState: <T,>(initial: T | (() => T)) => {
      const idx = stateCursor;
      stateCursor += 1;
      if (!(idx in stateSlots)) {
        stateSlots[idx] =
          typeof initial === "function" ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        stateSlots[idx] =
          typeof next === "function"
            ? (next as (prev: T) => T)(stateSlots[idx] as T)
            : next;
      };
      return [stateSlots[idx] as T, setState] as const;
    },
    useRef: <T,>(initial: T) => {
      const idx = refCursor;
      refCursor += 1;
      if (!(idx in refSlots)) {
        refSlots[idx] = { current: initial };
      }
      return refSlots[idx] as { current: T };
    },
    useEffect: (fn: () => void | (() => void)) => {
      if (captureEffectsEnabled) capturedEffects.push(fn);
    },
  };
});

vi.mock("react-native", () => ({
  View: "View",
  Text: "Text",
  Pressable: "Pressable",
  ActivityIndicator: "ActivityIndicator",
}));

vi.mock("@getpaseo/plugin/client/ui", () => {
  const Modal = Object.assign("Modal", { Content: "ModalContent" });
  return {
    ScrollView: "HostScrollView",
    ComposerPill: "ComposerPill",
    Action: "Action",
    Icon: "Icon",
    Modal,
  };
});

vi.mock("@getpaseo/plugin/client", () => ({
  defineTranslations: (def: unknown) => ({
    ...(def as Record<string, unknown>),
    message: (key: string) => key,
  }),
  useTranslation: () => ({
    locale: mockLocale,
    t: (key: string, vars?: Record<string, string | number>) =>
      tKey(mockLocale, key, vars),
  }),
  useRpc: () => async () => ({}),
  useWorkspace: (_wsId: string, selector: (ws: unknown) => unknown) =>
    selector({ projectRootPath: "/repo", directory: "/repo" }),
  useComposer: () => mockComposerState,
}));

vi.mock("@tanstack/react-query", () => ({
  useQuery: (opts: { queryKey?: unknown[]; queryFn?: () => Promise<unknown> }) => {
    const key = opts.queryKey ?? [];
    if (opts.queryFn && key.length >= 2) {
      capturedQueryFns.set(String(key[1]), opts.queryFn);
    }
    if (key.includes("runs")) {
      return {
        data: mockRunsData,
        isPending: false,
        isError: false,
        error: null,
        refetch: async () => undefined,
      };
    }
    if (key.includes("teams")) {
      return {
        data: mockTeamsData,
        isPending: false,
        isError: false,
        error: null,
        refetch: async () => undefined,
      };
    }
    if (key.includes("standby-captain")) {
      return {
        data: mockStandbyRemoteData,
        dataUpdatedAt:
          mockStandbyRemoteData &&
          typeof mockStandbyRemoteData === "object" &&
          "fetchedAt" in mockStandbyRemoteData
            ? ((mockStandbyRemoteData as { fetchedAt?: number }).fetchedAt ?? 0)
            : 0,
        isPending: false,
        isError: false,
        error: null,
        refetch: async () => undefined,
      };
    }
    if (key.includes("captain-footer-agent")) {
      return {
        data: mockFooterAgentData,
        dataUpdatedAt:
          mockFooterAgentData &&
          typeof mockFooterAgentData === "object" &&
          "fetchedAt" in mockFooterAgentData
            ? ((mockFooterAgentData as { fetchedAt?: number }).fetchedAt ?? 0)
            : 0,
        isPending: false,
        isError: false,
        error: null,
        refetch: async () => undefined,
      };
    }
    return {
      data: undefined,
      isPending: false,
      isError: false,
      error: null,
      refetch: async () => undefined,
    };
  },
  useMutation: () => ({
    mutate: () => undefined,
    isPending: false,
  }),
}));

import { TasksView } from "../client/command-center/TasksView.js";
import { WCAG_AA_TEXT_RATIO, contrastRatio } from "../client/ui-kit.js";
import {
  CaptainStandbyFooterView,
  RunPill,
  RunPillPopover,
  createRunPill,
  resolveRunPillTargetTab,
} from "../client/chrome/RunPill.js";
import {
  clearStandbyCaptainCache,
  extractStandbyCaptainFromEntries,
  getStandbyCaptainCache,
  setOrchestratorPaseoApi,
  setStandbyCaptainCache,
} from "../client/hooks/useOrchestratorState.js";
import {
  CAPTAIN_METADATA_KEY,
  CaptainToggle,
  TEAM_METADATA_KEY,
} from "../client/chrome/CaptainToggle.js";

type ElementNode = {
  type: unknown;
  props: Record<string, unknown> & { children?: unknown };
};

function collectElements(
  node: unknown,
  predicate: (el: ElementNode) => boolean,
  acc: ElementNode[] = [],
): ElementNode[] {
  if (!node || typeof node !== "object") return acc;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, predicate, acc);
    return acc;
  }
  const el = node as ElementNode;
  if (el.props && typeof el.props === "object") {
    if (predicate(el)) acc.push(el);
    if (typeof el.type === "function") {
      const rendered = (el.type as (props: unknown) => unknown)(el.props);
      collectElements(rendered, predicate, acc);
    } else if ("children" in el.props) {
      collectElements(el.props.children, predicate, acc);
    }
  }
  return acc;
}

function findByTestId(root: unknown, testID: string): ElementNode[] {
  return collectElements(root, (el) => el.props.testID === testID);
}

function collectText(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!node || typeof node !== "object") return "";
  if (Array.isArray(node)) return node.map(collectText).join(" ");
  const el = node as ElementNode;
  if (el.props && "children" in el.props) {
    return collectText(el.props.children);
  }
  return "";
}

const darkTheme = {
  colors: {
    surface0: "#0b0f14",
    surface1: "#141a22",
    surface2: "#1d2530",
    border: "#2e3947",
    foreground: "#f4f6f8",
    foregroundMuted: "#9aa6b2",
    accent: "#38bdf8",
    accentForeground: "#04111a",
    statusSuccess: "#22c55e",
    statusWarning: "#f59e0b",
    statusDanger: "#ef4444",
  },
  fontSize: { sm: 12, base: 14, lg: 16, code: 12 },
} as never;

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

function makeTask(overrides: Partial<TaskCardItem> = {}): TaskCardItem {
  return {
    id: "t-1",
    title: "Implement TasksView",
    role: "engineer-2",
    kind: "implementation",
    isolation: "worktree",
    status: "doing",
    group: "active",
    summary: "Build grouped task cards",
    after: [],
    verifyCommands: ["pnpm typecheck", "pnpm test"],
    verificationPassed: null,
    stalled: false,
    planStatus: "none",
    failureStreak: 0,
    repairRound: 0,
    maxRepairRounds: 2,
    updatedAt: 1000,
    ...overrides,
  };
}

function makeClosedDigest(id: string): ClosedRunDigest {
  return {
    runId: id,
    teamName: "core-team",
    mode: "contract",
    gate: "risk-gate",
    completedTasks: 3,
    totalTasks: 3,
    updatedAt: 500,
  };
}

afterEach(() => {
  clearHooks();
  clearStandbyCaptainCache();
  mockLocale = "en";
  mockRunsData = { runs: [] };
  mockComposerState = {
    context: "new",
    agent: { metadata: {} },
    setMetadata: vi.fn(),
  };
  mockTeamsData = undefined;
});

describe("TasksView (M2-Slice-A)", () => {
  it("groups tasks, collapses completed/recentClosedRuns/verifyCommands by default, and toggles cleanly", () => {
    const props = {
      theme: darkTheme,
      compact: true,
      locale: "en" as const,
      runId: "run-1",
      mode: "contract" as const,
      groups: {
        attention: [
          makeTask({
            id: "t-att",
            title: "Fix lint",
            status: "failed",
            group: "attention",
            failureStreak: 2,
            after: ["t-base"],
          }),
        ],
        active: [makeTask({ id: "t-act", title: "Wire pill", group: "active" })],
        queued: [
          makeTask({
            id: "t-que",
            title: "Ship docs",
            status: "todo",
            group: "queued",
          }),
        ],
        completed: [
          makeTask({
            id: "t-done",
            title: "Freeze contracts",
            status: "done",
            group: "completed",
          }),
          makeTask({
            id: "t-cancelled",
            title: "Abandoned spike",
            status: "cancelled",
            group: "completed",
          }),
        ],
      },
      recentClosedRuns: [makeClosedDigest("run-prev-1")],
      onApproveTaskPlan: vi.fn(async () => undefined),
      onRetryTask: vi.fn(async () => undefined),
      onCancelTask: vi.fn(async () => undefined),
      onInspectActivityForTask: vi.fn(),
    };

    const initial = renderStateful(() => TasksView(props));
    // Active/attention/queued visible
    expect(findByTestId(initial, "orch-task-card-t-att")).toHaveLength(1);
    expect(findByTestId(initial, "orch-task-card-t-act")).toHaveLength(1);
    expect(findByTestId(initial, "orch-task-card-t-que")).toHaveLength(1);
    // Completed, recentClosedRuns, and verifyCommands collapsed by default
    expect(findByTestId(initial, "orch-task-card-t-done")).toHaveLength(0);
    expect(findByTestId(initial, "orch-recent-run-run-prev-1")).toHaveLength(0);
    expect(findByTestId(initial, "orch-task-verify-list-t-att")).toHaveLength(0);
    // Cancel is a compact top-right icon on non-terminal tasks (not a footer twin)
    const cancelBtn = findByTestId(initial, "orch-task-cancel-t-att")[0]!;
    expect(collectElements(cancelBtn, (el) => el.type === "Icon")).toHaveLength(1);
    expect(collectElements(cancelBtn, (el) => el.type === "Text")).toHaveLength(0);
    // Detail/verify/activity only appear after clicking the card to expand
    expect(findByTestId(initial, "orch-task-detail-t-att")).toHaveLength(0);
    expect(findByTestId(initial, "orch-task-verify-toggle-t-att")).toHaveLength(0);
    expect(findByTestId(initial, "orch-task-activity-t-att")).toHaveLength(0);

    const completedToggle = findByTestId(initial, "orch-tasks-completed-toggle")[0]!;
    expect(completedToggle.props.accessibilityRole).toBe("button");
    expect(completedToggle.props.accessibilityState).toEqual({ expanded: false });
    expect((completedToggle.props.style as { minHeight?: number }).minHeight).toBeGreaterThanOrEqual(44);

    const recentToggle = findByTestId(initial, "orch-tasks-recent-runs-toggle")[0]!;
    expect(recentToggle.props.accessibilityRole).toBe("button");
    expect(recentToggle.props.accessibilityState).toEqual({ expanded: false });
    expect((recentToggle.props.style as { minHeight?: number }).minHeight).toBeGreaterThanOrEqual(44);

    // Expand the attention card first, then its verify section, plus completed/recent toggles
    (findByTestId(initial, "orch-task-card-t-att")[0]!.props.onPress as () => void)();
    const cardExpanded = renderStateful(() => TasksView(props));
    expect(findByTestId(cardExpanded, "orch-task-detail-t-att")).toHaveLength(1);
    expect(findByTestId(cardExpanded, "orch-task-summary-t-att")).toHaveLength(0);
    const verifyToggle = findByTestId(cardExpanded, "orch-task-verify-toggle-t-att")[0]!;
    expect((verifyToggle.props.style as { minHeight?: number }).minHeight).toBeGreaterThanOrEqual(44);
    (verifyToggle.props.onPress as () => void)();
    (completedToggle.props.onPress as () => void)();
    (recentToggle.props.onPress as () => void)();

    const expanded = renderStateful(() => TasksView(props));
    expect(findByTestId(expanded, "orch-task-card-t-done")).toHaveLength(1);
    expect(findByTestId(expanded, "orch-task-card-t-cancelled")).toHaveLength(1);
    for (const terminalId of ["t-done", "t-cancelled"]) {
      (findByTestId(expanded, `orch-task-card-${terminalId}`)[0]!.props.onPress as () => void)();
    }
    const terminalExpanded = renderStateful(() => TasksView(props));
    // Terminal completed/cancelled tasks hide retry/upgrade/cancel and retain activity inside detail
    for (const terminalId of ["t-done", "t-cancelled"]) {
      expect(findByTestId(terminalExpanded, `orch-task-retry-${terminalId}`)).toHaveLength(0);
      expect(findByTestId(terminalExpanded, `orch-task-upgrade-${terminalId}`)).toHaveLength(0);
      expect(findByTestId(terminalExpanded, `orch-task-cancel-${terminalId}`)).toHaveLength(0);
      expect(findByTestId(terminalExpanded, `orch-task-activity-${terminalId}`)).toHaveLength(1);
    }
    expect(findByTestId(terminalExpanded, "orch-recent-run-run-prev-1")).toHaveLength(1);
    expect(findByTestId(terminalExpanded, "orch-task-verify-list-t-att")).toHaveLength(1);
    expect(collectText(findByTestId(terminalExpanded, "orch-task-verify-list-t-att")[0])).toContain(
      "pnpm typecheck",
    );
  });

  it("renders inline plan approvals and pending risk approvals with ScrollView protection", async () => {
    const onApproveTaskPlan = vi.fn(async () => undefined);
    const onResolveApproval = vi.fn(async () => undefined);
    const pendingApprovals: PendingApprovalSummary[] = [
      {
        id: "appr-risk-1",
        kind: "risk_action",
        role: "engineer-1",
        taskId: "t-plan",
        summary: "Run schema migration",
        createdAt: 100,
      },
    ];
    const planProps = {
      theme: lightTheme,
      compact: true,
      locale: "en" as const,
      runId: "run-1",
      mode: "contract" as const,
      groups: {
        attention: [
          makeTask({
            id: "t-plan",
            status: "todo" as const,
            group: "attention" as const,
            planStatus: "pending" as const,
            planText: "Step 1: edit\nStep 2: test",
          }),
        ],
        active: [],
        queued: [],
        completed: [],
      },
      recentClosedRuns: [],
      pendingApprovals,
      onApproveTaskPlan,
      onResolveApproval,
      onRetryTask: vi.fn(async () => undefined),
      onCancelTask: vi.fn(async () => undefined),
      onInspectActivityForTask: vi.fn(),
    };
    const tree = renderStateful(() => TasksView(planProps));
    expect(findByTestId(tree, "orch-task-plan-box-t-plan")).toHaveLength(0);
    (findByTestId(tree, "orch-task-card-t-plan")[0]!.props.onPress as () => void)();
    const expandedPlanTree = renderStateful(() => TasksView(planProps));

    const planBox = findByTestId(expandedPlanTree, "orch-task-plan-box-t-plan")[0]!;
    const planScroll = collectElements(planBox, (el) => el.type === "HostScrollView")[0]!;
    expect(planScroll.props.keyboardShouldPersistTaps).toBe("handled");
    expect(planScroll.props.nestedScrollEnabled).toBe(true);

    (findByTestId(expandedPlanTree, "orch-task-plan-approve-t-plan")[0]!.props.onPress as () => void)();
    expect(onApproveTaskPlan).toHaveBeenCalledWith("t-plan", true);
    // Allow plan approval promise to settle so cross-card lock releases for t-plan
    await Promise.resolve();
    await Promise.resolve();

    (findByTestId(tree, "orch-approval-approve-appr-risk-1")[0]!.props.onPress as () => void)();
    expect(onResolveApproval).toHaveBeenCalledWith("appr-risk-1", true);
  });

  it("guards retry/upgrade/cancel against double-taps, honors pendingTaskId, links to Activity, and surfaces errors inline", async () => {
    let resolveRetry!: () => void;
    const onRetryTask = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveRetry = resolve;
        }),
    );
    const onCancelTask = vi.fn(async () => {
      throw {
        code: "ERR_LOCKED",
        message: "Task is locked",
        hint: "Wait for lease expiry",
        nextSteps: ["Retry later"],
      };
    });
    const onInspectActivityForTask = vi.fn();

    const props = {
      theme: darkTheme,
      compact: true,
      locale: "en" as const,
      runId: "run-1",
      mode: "contract" as const,
      groups: {
        attention: [makeTask({ id: "t-busy", status: "failed", group: "attention" })],
        active: [],
        queued: [],
        completed: [],
      },
      recentClosedRuns: [],
      onApproveTaskPlan: vi.fn(async () => undefined),
      onRetryTask,
      onCancelTask,
      onInspectActivityForTask,
    };

    const tree = renderStateful(() => TasksView(props));
    const retryBtn = findByTestId(tree, "orch-task-retry-t-busy")[0]!;
    expect(findByTestId(tree, "orch-task-upgrade-t-busy")).toHaveLength(0);
    const cancelIcon = findByTestId(tree, "orch-task-cancel-t-busy")[0]!;
    expect(collectElements(cancelIcon, (el) => el.type === "Icon")).toHaveLength(1);
    expect(collectElements(cancelIcon, (el) => el.type === "Text")).toHaveLength(0);

    // Trigger synchronous double-tap before Promise resolves
    (retryBtn.props.onPress as () => void)();
    (retryBtn.props.onPress as () => void)();
    expect(onRetryTask).toHaveBeenCalledTimes(1);
    expect(onRetryTask).toHaveBeenCalledWith("t-busy");

    // Re-render while in flight: retry & cancel are disabled/busy
    const busyTree = renderStateful(() => TasksView(props));
    expect(findByTestId(busyTree, "orch-task-retry-t-busy")[0]!.props.disabled).toBe(true);
    expect(findByTestId(busyTree, "orch-task-cancel-t-busy")[0]!.props.disabled).toBe(true);

    resolveRetry();
    await Promise.resolve();
    await Promise.resolve();

    // After settling, cancel opens ConfirmModal and confirming surfaces inline error banner with hint & nextSteps
    const settledTree = renderStateful(() => TasksView(props));
    (findByTestId(settledTree, "orch-task-cancel-t-busy")[0]!.props.onPress as () => void)();
    expect(onCancelTask).not.toHaveBeenCalled();
    const confirmModalTree = renderStateful(() => TasksView(props));
    expect(
      findByTestId(confirmModalTree, "orch-task-cancel-confirm-modal").length,
    ).toBeGreaterThanOrEqual(1);
    (findByTestId(confirmModalTree, "orch-task-cancel-confirm-btn")[0]!.props.onPress as () => void)();
    await Promise.resolve();
    await Promise.resolve();

    const errTree = renderStateful(() => TasksView(props));
    const errBanner = findByTestId(errTree, "orch-tasks-error-banner")[0]!;
    expect(errBanner.props.accessibilityRole).toBe("alert");
    const errText = collectText(errBanner);
    expect(errText).toContain("Task is locked");
    expect(errText).toContain("Wait for lease expiry");
    expect(errText).toContain("Retry later");

    // Inspect activity link lives in expanded detail and works even on error state
    (findByTestId(errTree, "orch-task-card-t-busy")[0]!.props.onPress as () => void)();
    const detailTree = renderStateful(() => TasksView(props));
    (findByTestId(detailTree, "orch-task-activity-t-busy")[0]!.props.onPress as () => void)();
    expect(onInspectActivityForTask).toHaveBeenCalledWith("t-busy");

    // External prop pendingTaskId also disables controls
    const extBusy = renderStateful(() =>
      TasksView({ ...props, pendingTaskId: "t-busy" }),
    );
    expect(findByTestId(extBusy, "orch-task-retry-t-busy")[0]!.props.disabled).toBe(true);
    expect(findByTestId(extBusy, "orch-task-cancel-t-busy")[0]!.props.disabled).toBe(true);
  });

  it("uses compact single-column button stack (>=44px) and light/dark theme tokens", () => {
    const baseProps = {
      compact: true,
      locale: "en" as const,
      runId: "run-1",
      mode: "contract" as const,
      groups: {
        attention: [makeTask({ id: "t-theme", status: "failed", group: "attention" })],
        active: [],
        queued: [],
        completed: [],
      },
      recentClosedRuns: [],
      onApproveTaskPlan: vi.fn(async () => undefined),
      onRetryTask: vi.fn(async () => undefined),
      onCancelTask: vi.fn(async () => undefined),
      onInspectActivityForTask: vi.fn(),
    };

    const lightTree = renderStateful(() =>
      TasksView({ ...baseProps, theme: lightTheme }),
    );
    const lightCard = findByTestId(lightTree, "orch-task-card-t-theme")[0]!;
    expect((lightCard.props.style as { backgroundColor?: string }).backgroundColor).toBe(
      "#f5f7fa",
    );
    // Only necessary recovery retry is visible collapsed; cancel is a compact top-right icon
    const retryBtn = findByTestId(lightCard, "orch-task-retry-t-theme")[0]!;
    expect((retryBtn.props.style as { minHeight?: number }).minHeight).toBeGreaterThanOrEqual(44);
    const cancelBtn = findByTestId(lightCard, "orch-task-cancel-t-theme")[0]!;
    const cancelStyle = cancelBtn.props.style as { width?: number; height?: number; flex?: number };
    // A 14px icon is visually light, while its whole touch target stays >=44px.
    expect(cancelStyle.width).toBeGreaterThanOrEqual(44);
    expect(cancelStyle.height).toBeGreaterThanOrEqual(44);
    expect(cancelStyle.flex).toBeUndefined();
    expect(collectElements(cancelBtn, (el) => el.type === "Icon")).toHaveLength(1);
    expect(collectElements(cancelBtn, (el) => el.type === "Text")).toHaveLength(0);
    expect(findByTestId(lightCard, "orch-task-upgrade-t-theme")).toHaveLength(0);
    expect(findByTestId(lightCard, "orch-task-activity-t-theme")).toHaveLength(0);

    // Expanded detail exposes activity as a >=44px button
    (findByTestId(lightTree, "orch-task-card-t-theme")[0]!.props.onPress as () => void)();
    const expandedLight = renderStateful(() =>
      TasksView({ ...baseProps, theme: lightTheme }),
    );
    const activityBtn = findByTestId(expandedLight, "orch-task-activity-t-theme")[0]!;
    expect((activityBtn.props.style as { minHeight?: number }).minHeight).toBeGreaterThanOrEqual(44);

    const darkTree = renderStateful(() =>
      TasksView({ ...baseProps, theme: darkTheme }),
    );
    const darkCard = findByTestId(darkTree, "orch-task-card-t-theme")[0]!;
    expect((darkCard.props.style as { backgroundColor?: string }).backgroundColor).toBe(
      "#141a22",
    );

    // Goal line wraps normally (no one-line truncation / numberOfLines)
    const goalToggle = findByTestId(lightCard, "orch-task-expand-t-theme")[0]!;
    expect(goalToggle.props.numberOfLines).toBeUndefined();
    expect(collectText(goalToggle)).toContain("Implement TasksView");

    // M2A-01: approval metadata row must wrap on narrow viewports
    const approvalTree = renderStateful(() =>
      TasksView({
        ...baseProps,
        theme: lightTheme,
        pendingApprovals: [
          {
            id: "appr-wrap-1",
            kind: "risk_action",
            role: "very-long-engineer-role-name",
            taskId: "very-long-task-identifier-for-narrow-viewport",
            summary: "Confirm action",
            createdAt: 100,
          },
        ],
        onResolveApproval: vi.fn(async () => undefined),
      }),
    );
    const approvalCard = findByTestId(approvalTree, "orch-approval-card-appr-wrap-1")[0]!;
    const metaRow = collectElements(
      approvalCard,
      (el) =>
        el.type === "View" &&
        (el.props.style as { flexDirection?: string } | undefined)?.flexDirection === "row" &&
        collectText(el).includes("very-long-engineer-role-name"),
    )[0]!;
    expect(metaRow).toBeDefined();
    expect((metaRow.props.style as { flexWrap?: string }).flexWrap).toBe("wrap");
  });

  it("locks multiple tasks and approvals independently and cross-locks matching plan/approval cards (M2A-02)", async () => {
    const taskResolvers = new Map<string, () => void>();
    const approvalResolvers = new Map<string, () => void>();
    const onRetryTask = vi.fn(
      (taskId: string) =>
        new Promise<void>((resolve) => {
          taskResolvers.set(taskId, resolve);
        }),
    );
    const onApproveTaskPlan = vi.fn(
      (taskId: string) =>
        new Promise<void>((resolve) => {
          taskResolvers.set(taskId, resolve);
        }),
    );
    const onResolveApproval = vi.fn(
      (approvalId: string) =>
        new Promise<void>((resolve) => {
          approvalResolvers.set(approvalId, resolve);
        }),
    );

    const props = {
      theme: darkTheme,
      compact: true,
      locale: "en" as const,
      runId: "run-1",
      mode: "contract" as const,
      groups: {
        attention: [
          makeTask({ id: "t-a", status: "failed", group: "attention" }),
          makeTask({ id: "t-b", status: "failed", group: "attention" }),
          makeTask({
            id: "t-plan",
            status: "todo",
            group: "attention",
            planStatus: "pending",
            planText: "Plan steps",
          }),
        ],
        active: [],
        queued: [],
        completed: [],
      },
      recentClosedRuns: [],
      pendingApprovals: [
        {
          id: "appr-a",
          kind: "risk_action" as const,
          summary: "Approve A",
          createdAt: 100,
        },
        {
          id: "appr-b",
          kind: "risk_action" as const,
          summary: "Approve B",
          createdAt: 101,
        },
        {
          id: "appr-plan",
          kind: "plan" as const,
          taskId: "t-plan",
          summary: "Approve plan for t-plan",
          createdAt: 102,
        },
      ],
      onApproveTaskPlan,
      onResolveApproval,
      onRetryTask,
      onCancelTask: vi.fn(async () => undefined),
      onInspectActivityForTask: vi.fn(),
    };

    // 1) Multi-task concurrency: starting t-b must NOT unlock t-a
    const tree1 = renderStateful(() => TasksView(props));
    (findByTestId(tree1, "orch-task-retry-t-a")[0]!.props.onPress as () => void)();
    (findByTestId(tree1, "orch-task-retry-t-b")[0]!.props.onPress as () => void)();
    (findByTestId(tree1, "orch-task-retry-t-a")[0]!.props.onPress as () => void)();
    expect(onRetryTask).toHaveBeenCalledTimes(2);

    const bothBusy = renderStateful(() => TasksView(props));
    expect(findByTestId(bothBusy, "orch-task-retry-t-a")[0]!.props.disabled).toBe(true);
    expect(findByTestId(bothBusy, "orch-task-retry-t-b")[0]!.props.disabled).toBe(true);

    // Settling t-b unlocks only t-b; t-a remains locked
    taskResolvers.get("t-b")!();
    await Promise.resolve();
    await Promise.resolve();
    const afterB = renderStateful(() => TasksView(props));
    expect(findByTestId(afterB, "orch-task-retry-t-a")[0]!.props.disabled).toBe(true);
    expect(findByTestId(afterB, "orch-task-retry-t-b")[0]!.props.disabled).toBe(false);

    taskResolvers.get("t-a")!();
    await Promise.resolve();
    await Promise.resolve();

    // 2) Multi-approval concurrency: starting appr-b must NOT unlock appr-a
    const tree2 = renderStateful(() => TasksView(props));
    (findByTestId(tree2, "orch-approval-approve-appr-a")[0]!.props.onPress as () => void)();
    (findByTestId(tree2, "orch-approval-approve-appr-b")[0]!.props.onPress as () => void)();
    (findByTestId(tree2, "orch-approval-approve-appr-a")[0]!.props.onPress as () => void)();
    expect(onResolveApproval).toHaveBeenCalledTimes(2);

    const bothApprBusy = renderStateful(() => TasksView(props));
    expect(findByTestId(bothApprBusy, "orch-approval-approve-appr-a")[0]!.props.disabled).toBe(true);
    expect(findByTestId(bothApprBusy, "orch-approval-approve-appr-b")[0]!.props.disabled).toBe(true);

    approvalResolvers.get("appr-b")!();
    await Promise.resolve();
    await Promise.resolve();
    const afterApprB = renderStateful(() => TasksView(props));
    expect(findByTestId(afterApprB, "orch-approval-approve-appr-a")[0]!.props.disabled).toBe(true);
    expect(findByTestId(afterApprB, "orch-approval-approve-appr-b")[0]!.props.disabled).toBe(false);

    approvalResolvers.get("appr-a")!();
    await Promise.resolve();
    await Promise.resolve();

    // 3) Cross-card locking: task plan -> approval card
    const tree3 = renderStateful(() => TasksView(props));
    (findByTestId(tree3, "orch-task-card-t-plan")[0]!.props.onPress as () => void)();
    const tree3Expanded = renderStateful(() => TasksView(props));
    (findByTestId(tree3Expanded, "orch-task-plan-approve-t-plan")[0]!.props.onPress as () => void)();
    (findByTestId(tree3, "orch-approval-approve-appr-plan")[0]!.props.onPress as () => void)();
    expect(onApproveTaskPlan).toHaveBeenCalledTimes(1);
    expect(onResolveApproval).toHaveBeenCalledTimes(2);

    const planLockedTree = renderStateful(() => TasksView(props));
    expect(findByTestId(planLockedTree, "orch-approval-approve-appr-plan")[0]!.props.disabled).toBe(true);
    expect(findByTestId(planLockedTree, "orch-approval-reject-appr-plan")[0]!.props.disabled).toBe(true);

    taskResolvers.get("t-plan")!();
    await Promise.resolve();
    await Promise.resolve();

    // 4) Cross-card locking: approval card -> task plan
    const tree4 = renderStateful(() => TasksView(props));
    (findByTestId(tree4, "orch-approval-reject-appr-plan")[0]!.props.onPress as () => void)();
    (findByTestId(tree4, "orch-task-plan-approve-t-plan")[0]!.props.onPress as () => void)();
    expect(onResolveApproval).toHaveBeenCalledTimes(3);
    expect(onApproveTaskPlan).toHaveBeenCalledTimes(1);

    const apprLockedTree = renderStateful(() => TasksView(props));
    expect(findByTestId(apprLockedTree, "orch-task-plan-approve-t-plan")[0]!.props.disabled).toBe(true);
    expect(findByTestId(apprLockedTree, "orch-task-plan-reject-t-plan")[0]!.props.disabled).toBe(true);

    approvalResolvers.get("appr-plan")!();
    await Promise.resolve();
    await Promise.resolve();
  });

  it("keeps recentClosedRuns and error banner accessible when there are no tasks (M2A-07)", () => {
    const emptyTree = renderStateful(() =>
      TasksView({
        theme: darkTheme,
        compact: true,
        locale: "en",
        runId: "run-empty",
        mode: "delegation",
        groups: { attention: [], active: [], queued: [], completed: [] },
        recentClosedRuns: [makeClosedDigest("run-hist-9")],
        actionError: {
          scope: "tasks",
          code: "ERR_EMPTY_FAIL",
          message: "Failed while empty",
          hint: "Check server logs",
        },
        onApproveTaskPlan: vi.fn(async () => undefined),
        onRetryTask: vi.fn(async () => undefined),
        onCancelTask: vi.fn(async () => undefined),
        onInspectActivityForTask: vi.fn(),
      }),
    );
    const errBanner = findByTestId(emptyTree, "orch-tasks-error-banner")[0]!;
    expect(errBanner).toBeDefined();
    expect(errBanner.props.accessibilityRole).toBe("alert");
    expect(collectText(errBanner)).toContain("Failed while empty");
    expect(collectText(errBanner)).toContain("Check server logs");
    expect(findByTestId(emptyTree, "orch-tasks-recent-runs-toggle")).toHaveLength(1);
    expect(findByTestId(emptyTree, "orch-recent-run-run-hist-9")).toHaveLength(0);
  });

  it("renders waiting_dependency tasks in a dedicated calm Waiting group with frozen i18n copy and shows displayName on recentClosedRuns", () => {
    const tree = renderStateful(() =>
      TasksView({
        theme: darkTheme,
        compact: false,
        locale: "zh",
        runId: "run-v11",
        mode: "contract",
        groups: {
          attention: [],
          active: [makeTask({ id: "t-act", title: "Active slice", group: "active" })],
          waiting: [
            makeTask({
              id: "t-wait",
              title: "Await API contract",
              status: "waiting_dependency",
              group: "waiting",
              stalled: false,
              after: ["t-act"],
            }),
          ],
          queued: [],
          completed: [],
        },
        recentClosedRuns: [
          {
            ...makeClosedDigest("run-prev-named"),
            displayName: "登录并发修复 · L3",
          },
          makeClosedDigest("run-prev-legacy"),
        ],
        onApproveTaskPlan: vi.fn(async () => undefined),
        onRetryTask: vi.fn(async () => undefined),
        onCancelTask: vi.fn(async () => undefined),
        onInspectActivityForTask: vi.fn(),
      }),
    );

    const waitingGroup = findByTestId(tree, "orch-tasks-group-waiting")[0]!;
    expect(waitingGroup).toBeDefined();
    expect(collectText(waitingGroup)).toContain(tKey("zh", "tasks.groupWaiting", { count: 1 }));
    // No redundant waiting status pill duplicated inside the Waiting group
    expect(findByTestId(waitingGroup, "orch-task-substatus-t-wait")).toHaveLength(0);
    expect(collectText(findByTestId(tree, "orch-task-waiting-hint-t-wait")[0])).toBe(
      tKey("zh", "taskStatus.waitingDependencyHint"),
    );

    // Waiting card must not show danger/warning border
    const waitingCard = findByTestId(tree, "orch-task-card-t-wait")[0]!;
    expect((waitingCard.props.style as { borderColor?: string }).borderColor).toBe("#2e3947");

    // Recent closed runs prefer displayName and fall back to teamName
    const recentToggle = findByTestId(tree, "orch-tasks-recent-runs-toggle")[0]!;
    (recentToggle.props.onPress as () => void)();
    const expanded = renderStateful(() =>
      TasksView({
        theme: darkTheme,
        compact: false,
        locale: "zh",
        runId: "run-v11",
        mode: "contract",
        groups: { attention: [], active: [], waiting: [], queued: [], completed: [] },
        recentClosedRuns: [
          {
            ...makeClosedDigest("run-prev-named"),
            displayName: "登录并发修复 · L3",
          },
          makeClosedDigest("run-prev-legacy"),
        ],
        onApproveTaskPlan: vi.fn(async () => undefined),
        onRetryTask: vi.fn(async () => undefined),
        onCancelTask: vi.fn(async () => undefined),
        onInspectActivityForTask: vi.fn(),
      }),
    );
    expect(collectText(findByTestId(expanded, "orch-recent-run-run-prev-named")[0])).toContain(
      "登录并发修复 · L3",
    );
    expect(collectText(findByTestId(expanded, "orch-recent-run-run-prev-legacy")[0])).toContain(
      "core-team",
    );
  });

  it("v1.1: waiting group header, waiting status pill, and hint meet WCAG AA (>= 4.5) under real Paseo 0.22.4 dark and light themes", () => {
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
      fontSize: { sm: 12, base: 14, lg: 16, code: 12 },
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
      fontSize: { sm: 12, base: 14, lg: 16, code: 12 },
    };

    for (const theme of [paseoDark, paseoLight]) {
      const tree = renderStateful(() =>
        TasksView({
          theme: theme as never,
          compact: false,
          locale: "zh",
          runId: "run-v11-aa",
          mode: "contract",
          groups: {
            attention: [],
            active: [],
            waiting: [
              makeTask({
                id: "t-wait-aa",
                title: "Await repair slice",
                status: "waiting_dependency",
                group: "waiting",
                stalled: false,
              }),
            ],
            queued: [],
            completed: [],
          },
          recentClosedRuns: [],
          onApproveTaskPlan: vi.fn(async () => undefined),
          onRetryTask: vi.fn(async () => undefined),
          onCancelTask: vi.fn(async () => undefined),
          onInspectActivityForTask: vi.fn(),
        }),
      );

      const waitingGroup = findByTestId(tree, "orch-tasks-group-waiting")[0]!;
      const groupHeader = collectElements(
        waitingGroup,
        (el) =>
          el.type === "Text" &&
          String(el.props.children ?? "") === tKey("zh", "tasks.groupWaiting", { count: 1 }),
      )[0]!;
      expect(
        contrastRatio(
          String((groupHeader.props.style as { color?: string }).color),
          theme.colors.surface0,
        ),
      ).toBeGreaterThanOrEqual(WCAG_AA_TEXT_RATIO);

      const waitingCard = findByTestId(tree, "orch-task-card-t-wait-aa")[0]!;
      const rolePill = findByTestId(waitingCard, "orch-task-role-t-wait-aa")[0]!;
      const rolePillText = collectElements(rolePill, (el) => el.type === "Text")[0]!;
      expect(
        contrastRatio(
          String((rolePillText.props.style as { color?: string }).color),
          theme.colors.surface2,
        ),
      ).toBeGreaterThanOrEqual(WCAG_AA_TEXT_RATIO);

      const hintText = findByTestId(tree, "orch-task-waiting-hint-t-wait-aa")[0]!;
      expect(
        contrastRatio(
          String((hintText.props.style as { color?: string }).color),
          theme.colors.surface1,
        ),
      ).toBeGreaterThanOrEqual(WCAG_AA_TEXT_RATIO);
    }
  });

  it("P1-4: hides Retry/Upgrade on healthy tasks (compact 2-column row) and uses localized Approve/Reject labels on pending approvals", () => {
    const props = {
      theme: darkTheme,
      compact: true,
      locale: "zh" as const,
      runId: "run-p14",
      mode: "contract" as const,
      groups: {
        attention: [
          makeTask({ id: "t-failed", status: "failed", group: "attention" }),
          makeTask({ id: "t-stalled", status: "doing", stalled: true, group: "attention" }),
          makeTask({ id: "t-escalated", status: "escalated", group: "attention" }),
          makeTask({ id: "t-revise", status: "doing", verdict: "needs_revision", group: "attention" }),
        ],
        active: [makeTask({ id: "t-healthy-doing", status: "doing", group: "active" })],
        waiting: [makeTask({ id: "t-healthy-wait", status: "waiting_dependency", group: "waiting" })],
        queued: [makeTask({ id: "t-healthy-todo", status: "todo", group: "queued" })],
        completed: [],
      },
      pendingApprovals: [
        { id: "appr-p14", kind: "risk_action" as const, summary: "Deploy prod", createdAt: 1 },
      ],
      recentClosedRuns: [],
      onApproveTaskPlan: vi.fn(async () => undefined),
      onResolveApproval: vi.fn(async () => undefined),
      onRetryTask: vi.fn(async () => undefined),
      onCancelTask: vi.fn(async () => undefined),
      onInspectActivityForTask: vi.fn(),
    };

    const tree = renderStateful(() => TasksView(props));

    for (const id of ["t-failed", "t-stalled", "t-escalated", "t-revise"]) {
      expect(findByTestId(tree, `orch-task-retry-${id}`)).toHaveLength(1);
      expect(findByTestId(tree, `orch-task-upgrade-${id}`)).toHaveLength(0);
    }

    // REV-UX-05: non-terminal task with verdict === "needs_revision" uses statusWarning color
    const reviseCard = findByTestId(tree, "orch-task-card-t-revise")[0]!;
    expect((reviseCard.props.style as { borderColor?: string }).borderColor).toBe(
      darkTheme.colors.statusWarning,
    );
    const healthyCard = findByTestId(tree, "orch-task-card-t-healthy-doing")[0]!;
    expect((healthyCard.props.style as { borderColor?: string }).borderColor).toBe(
      darkTheme.colors.border,
    );

    for (const id of ["t-healthy-doing", "t-healthy-wait", "t-healthy-todo"]) {
      expect(findByTestId(tree, `orch-task-retry-${id}`)).toHaveLength(0);
      expect(findByTestId(tree, `orch-task-upgrade-${id}`)).toHaveLength(0);
      expect(findByTestId(tree, `orch-task-cancel-${id}`)).toHaveLength(1);
      expect(findByTestId(tree, `orch-task-activity-${id}`)).toHaveLength(0);
      const card = findByTestId(tree, `orch-task-card-${id}`)[0]!;
      // No twin full-width footer action row: cancel is a compact top-right icon only
      const cancelBtn = findByTestId(card, `orch-task-cancel-${id}`)[0]!;
      expect((cancelBtn.props.style as { width?: number }).width).toBeGreaterThanOrEqual(44);
      expect(collectElements(cancelBtn, (el) => el.type === "Icon")).toHaveLength(1);
    }

    const approveBtn = findByTestId(tree, "orch-approval-approve-appr-p14")[0]!;
    const rejectBtn = findByTestId(tree, "orch-approval-reject-appr-p14")[0]!;
    expect(approveBtn.props.accessibilityLabel).toBe("批准");
    expect(rejectBtn.props.accessibilityLabel).toBe("拒绝");
    expect(collectText(approveBtn)).toContain("批准");
    expect(collectText(rejectBtn)).toContain("拒绝");
  });

  it("Wave 3B: renders KernelVerifier git-diff/artifact-bundle/reviewVerdict output, role focus linkage, dismissible actionError, and no nested buttons", () => {
    clearHooks();
    mockLocale = "zh";
    const onDismissActionError = vi.fn();
    const onFocusMember = vi.fn();
    const onClearFocusedRole = vi.fn();
    const onOpenClosedRun = vi.fn();

    const gitDiffTask = makeTask({
      id: "t-git",
      title: "Fix cache invalidation",
      role: "lead-engineer",
      status: "failed",
      verifyCommands: [],
      verificationEvidence: {
        kind: "git-diff",
        attemptId: "att-1",
        baseCommit: "abc123",
        resultTreeHash: "def456",
        actualChangedPaths: ["src/cache.ts", "README.md"],
        outOfScopeViolations: ["README.md"],
        commandsRun: [
          {
            command: "pnpm test",
            exitCode: 1,
            passed: false,
            durationMs: 2450,
            stdoutTail: "running tests...",
            stderrTail: "AssertionError: expected 1 to be 2",
            timedOut: false,
          },
          {
            command: "pnpm typecheck",
            exitCode: 0,
            passed: true,
            durationMs: 800,
            stdoutTail: "ok",
            stderrTail: "",
            timedOut: false,
          },
        ],
        allPassed: false,
        verifiedAt: 1000,
      },
      reviewVerdict: {
        verdict: "needs_revision",
        verdictStartTreeHash: "def456",
        reviewerRef: "agent-rev",
        reviewerRole: "verifier",
        summary: "Scope violation must be reverted.",
        submittedAt: 1100,
        findings: [
          {
            id: "f-1",
            severity: "high",
            file: "README.md",
            line: 12,
            problem: "Out-of-scope doc edit",
            requiredFix: "Revert README.md change",
          },
        ],
      },
    });

    const artifactTask = makeTask({
      id: "t-art",
      title: "Bundle release",
      role: "builder",
      status: "done",
      verifyCommands: [],
      verificationEvidence: {
        kind: "artifact-bundle",
        attemptId: "att-2",
        artifacts: [
          {
            path: "artifacts/att-2/report.json",
            mimeType: "application/json",
            bytes: 1024,
            sha256: "deadbeef",
            uploadedAt: 1200,
          },
        ],
        assertions: [
          { name: "schema-valid", passed: true, detail: "matched v1" },
          { name: "bundle-size", passed: false, detail: "exceeded limit" },
        ],
        allPassed: false,
        verifiedAt: 1200,
      },
    });

    const props = {
      theme: darkTheme,
      compact: true,
      locale: "zh" as const,
      groups: {
        attention: [gitDiffTask],
        active: [],
        queued: [],
        completed: [artifactTask],
      },
      recentClosedRuns: [
        {
          runId: "run-prev-1",
          teamName: "team-a",
          mode: "contract" as const,
          gate: "brief-confirm" as const,
          completedTasks: 3,
          totalTasks: 3,
          closedAt: 1000,
        },
      ],
      actionError: {
        scope: "tasks" as const,
        code: "ERR_TEST",
        message: "Managed error",
      },
      focusedRole: "lead-engineer",
      onDismissActionError,
      onFocusMember,
      onClearFocusedRole,
      onOpenClosedRun,
      onApproveTaskPlan: vi.fn(async () => undefined),
      onRetryTask: vi.fn(async () => undefined),
      onCancelTask: vi.fn(async () => undefined),
      onInspectActivityForTask: vi.fn(),
    };

    const tree = renderStateful(() => TasksView(props));

    // Outer card is summary (no nested buttons)
    const gitCard = findByTestId(tree, "orch-task-card-t-git")[0]!;
    expect(gitCard.props.accessibilityRole).toBe("summary");

    // Check no nested accessibilityRole="button" anywhere in rendered tree
    const checkNested = (node: unknown, insideBtn: boolean) => {
      if (Array.isArray(node)) {
        for (const c of node) checkNested(c, insideBtn);
        return;
      }
      if (!node || typeof node !== "object" || !("type" in node) || !("props" in node)) return;
      const el = node as { props: Record<string, unknown> };
      const isBtn = el.props.accessibilityRole === "button";
      expect(isBtn && insideBtn, `Nested button at ${String(el.props.testID)}`).toBe(false);
      checkNested(el.props.children, insideBtn || isBtn);
    };
    checkNested(tree, false);

    // Managed actionError is dismissible
    const dismissBtn = findByTestId(tree, "orch-tasks-error-dismiss")[0]!;
    (dismissBtn.props.onPress as () => void)();
    expect(onDismissActionError).toHaveBeenCalledTimes(1);

    // Role focus banner and clickable role badge
    const roleBtn = findByTestId(tree, "orch-task-role-t-git")[0]!;
    (roleBtn.props.onPress as () => void)();
    expect(onFocusMember).toHaveBeenCalledWith("lead-engineer");
    (findByTestId(tree, "orch-tasks-clear-role-focus-btn")[0]!.props.onPress as () => void)();
    expect(onClearFocusedRole).toHaveBeenCalledTimes(1);

    // Card expands on click; relaxed verify guard shows toggle even with empty verifyCommands
    (findByTestId(tree, "orch-task-card-t-git")[0]!.props.onPress as () => void)();
    const cardExpanded = renderStateful(() => TasksView(props));
    expect(findByTestId(cardExpanded, "orch-task-detail-t-git")).toHaveLength(1);
    const verifyToggle = findByTestId(cardExpanded, "orch-task-verify-toggle-t-git")[0]!;
    expect(String(verifyToggle.props.accessibilityLabel)).toContain("Fix cache invalidation");
    (verifyToggle.props.onPress as () => void)();

    const expanded = renderStateful(() => TasksView(props));
    const oosBox = findByTestId(expanded, "orch-task-verify-oos-t-git")[0]!;
    expect(collectText(oosBox)).toContain("README.md");

    // Failed command is default-expanded with selectable stderrTail
    const stderrEl = findByTestId(expanded, "orch-task-verify-stderr-t-git-0")[0]!;
    expect(stderrEl.props.selectable).toBe(true);
    expect(collectText(stderrEl)).toContain("AssertionError: expected 1 to be 2");

    // Passed command is collapsed by default
    expect(findByTestId(expanded, "orch-task-verify-stdout-t-git-1")).toHaveLength(0);

    // Review verdict findings rendered
    const verdictBox = findByTestId(expanded, "orch-task-verify-verdict-t-git")[0]!;
    expect(collectText(verdictBox)).toContain("Scope violation must be reverted.");
    expect(collectText(verdictBox)).toContain("README.md:12");

    // Clickable recent closed run with localized mode
    (findByTestId(expanded, "orch-tasks-recent-runs-toggle")[0]!.props.onPress as () => void)();
    const withRuns = renderStateful(() => TasksView(props));
    const closedRunBtn = findByTestId(withRuns, "orch-recent-run-run-prev-1")[0]!;
    expect(collectText(closedRunBtn)).not.toContain("contract");
    expect(collectText(closedRunBtn)).toContain(tKey("zh", "mode.contract"));
    (closedRunBtn.props.onPress as () => void)();
    expect(onOpenClosedRun).toHaveBeenCalledWith("run-prev-1");

    // Unfocused view also shows artifact-bundle evidence
    clearHooks();
    const unfocusProps = { ...props, focusedRole: null };
    const unfocusInitial = renderStateful(() => TasksView(unfocusProps));
    (findByTestId(unfocusInitial, "orch-tasks-completed-toggle")[0]!.props.onPress as () => void)();
    const withCompleted = renderStateful(() => TasksView(unfocusProps));
    (findByTestId(withCompleted, "orch-task-card-t-art")[0]!.props.onPress as () => void)();
    const artCardExpanded = renderStateful(() => TasksView(unfocusProps));
    (findByTestId(artCardExpanded, "orch-task-verify-toggle-t-art")[0]!.props.onPress as () => void)();
    const withArtifacts = renderStateful(() => TasksView(unfocusProps));
    const artBox = findByTestId(withArtifacts, "orch-task-verify-artifacts-t-art")[0]!;
    expect(collectText(artBox)).toContain("schema-valid");
    expect(collectText(artBox)).toContain("bundle-size");
    expect(collectText(artBox)).toContain("artifacts/att-2/report.json");
  });

  it("W3-F3/W3-F6: supports focusedTaskId single-task filtering and passes WCAG AA >= 4.5:1 across full expanded trees on dark and light themes", () => {
    const assertContrastTree = (
      node: unknown,
      inheritedBg: string,
      path: string,
    ): void => {
      if (Array.isArray(node)) {
        node.forEach((child, idx) => assertContrastTree(child, inheritedBg, `${path}[${idx}]`));
        return;
      }
      if (!node || typeof node !== "object" || !("type" in node) || !("props" in node)) return;
      const el = node as { type: unknown; props: Record<string, unknown> };
      const rawStyle = el.props.style;
      const flatStyle: Record<string, unknown> = Array.isArray(rawStyle)
        ? Object.assign({}, ...rawStyle.filter(Boolean))
        : rawStyle && typeof rawStyle === "object"
          ? (rawStyle as Record<string, unknown>)
          : {};
      const nextBg =
        typeof flatStyle.backgroundColor === "string" && flatStyle.backgroundColor.startsWith("#")
          ? flatStyle.backgroundColor
          : inheritedBg;
      if (el.type === "Text" && typeof flatStyle.color === "string" && flatStyle.color.startsWith("#")) {
        const ratio = contrastRatio(flatStyle.color, nextBg);
        expect(
          ratio,
          `WCAG AA fail at ${path} (${String(el.props.testID ?? "")}): fg=${flatStyle.color} bg=${nextBg} ratio=${ratio.toFixed(2)}`,
        ).toBeGreaterThanOrEqual(WCAG_AA_TEXT_RATIO);
      }
      assertContrastTree(el.props.children, nextBg, `${path}/${String(el.type)}`);
    };

    const onClearFocusedTask = vi.fn();
    const taskVerify: TaskCardItem = {
      id: "t-contrast",
      title: "Verify light theme contrast",
      role: "builder",
      kind: "implementation",
      isolation: "worktree",
      status: "doing",
      group: "active",
      summary: "Check all surfaces",
      after: [],
      verifyCommands: ["pnpm test"],
      verificationPassed: false,
      verificationEvidence: {
        kind: "git-diff",
        baseCommit: "abc",
        actualChangedPaths: ["src/index.ts"],
        outOfScopeViolations: [],
        commandsRun: [
          {
            command: "pnpm test",
            exitCode: 1,
            passed: false,
            timedOut: false,
            durationMs: 100,
            stdoutTail: "ok stdout",
            stderrTail: "err stderr",
          },
        ],
        allPassed: false,
      },
      reviewVerdict: {
        verdict: "needs_revision",
        reviewerRole: "reviewer",
        summary: "Fix contrast",
        findings: [
          {
            id: "f1",
            severity: "high",
            file: "TasksView.tsx",
            line: 513,
            problem: "Low contrast",
            requiredFix: "Use surface-matched token",
          },
        ],
      },
      stalled: false,
      planStatus: "none",
      failureStreak: 0,
      repairRound: 1,
      maxRepairRounds: 2,
      updatedAt: 1000,
    };
    const otherTask: TaskCardItem = { ...taskVerify, id: "t-other", title: "Other task" };

    for (const activeTheme of [darkTheme, lightTheme]) {
      clearHooks();
      const props = {
        theme: activeTheme,
        compact: true,
        locale: "zh" as const,
        runId: "run-w3f6",
        mode: "contract" as const,
        groups: {
          attention: [],
          active: [taskVerify, otherTask],
          waiting: [],
          queued: [],
          completed: [],
        },
        recentClosedRuns: [],
        focusedTaskId: "t-contrast",
        onClearFocusedTask,
        actionError: {
          scope: "tasks" as const,
          code: "ERR_TEST",
          message: "Action failed",
          hint: "Try again",
          nextSteps: ["Check logs"],
        },
        onDismissActionError: vi.fn(),
        onApproveTaskPlan: vi.fn(async () => undefined),
        onRetryTask: vi.fn(async () => undefined),
        onCancelTask: vi.fn(async () => undefined),
        onInspectActivityForTask: vi.fn(),
      };
      const initial = renderStateful(() => TasksView(props));
      expect(findByTestId(initial, "orch-tasks-focused-task-banner")).toHaveLength(1);
      expect(findByTestId(initial, "orch-task-card-t-contrast")).toHaveLength(1);
      expect(findByTestId(initial, "orch-task-card-t-other")).toHaveLength(0);
      (findByTestId(initial, "orch-task-card-t-contrast")[0]!.props.onPress as () => void)();
      const cardExpanded = renderStateful(() => TasksView(props));
      (findByTestId(cardExpanded, "orch-task-verify-toggle-t-contrast")[0]!.props.onPress as () => void)();
      const expanded = renderStateful(() => TasksView(props));
      assertContrastTree(expanded, activeTheme.colors.surface0, "root");
      (findByTestId(expanded, "orch-tasks-clear-task-focus-btn")[0]!.props.onPress as () => void)();
    }
    expect(onClearFocusedTask).toHaveBeenCalledTimes(2);
  });

  it("TaskCard shows one goal line, direct model(thinking) meta without duplicate role, human dependency titles, and empty model marker", () => {
    clearHooks();
    const baseProps = {
      theme: darkTheme,
      compact: true,
      locale: "en" as const,
      runId: "run-task-meta",
      mode: "contract" as const,
      recentClosedRuns: [],
      onApproveTaskPlan: vi.fn(async () => undefined),
      onRetryTask: vi.fn(async () => undefined),
      onCancelTask: vi.fn(async () => undefined),
      onInspectActivityForTask: vi.fn(),
    };
    const mainTask = {
      ...makeTask({
        id: "t-main",
        title: "Fix cache",
        role: "engineer-1",
        kind: "implementation",
        isolation: "worktree",
        group: "active",
        after: ["t-dep"],
      }),
      objective: "Prevent stale cache entries after invalidation",
      model: "gpt-5.4",
      thinking: "high",
    } as TaskCardItem;
    const depTask = makeTask({
      id: "t-dep",
      title: "Add cache index",
      status: "todo",
      group: "queued",
    });
    const noModelTask = {
      ...makeTask({
        id: "t-nomodel",
        title: "Ship docs",
        role: "writer-1",
        kind: "implementation",
        isolation: "shared-soft",
        status: "todo",
        group: "queued",
      }),
      model: null,
      thinking: null,
    } as TaskCardItem;
    const tree = renderStateful(() =>
      TasksView({
        ...baseProps,
        groups: {
          attention: [],
          active: [mainTask],
          queued: [depTask, noModelTask],
          completed: [],
        },
      }),
    );

    const card = findByTestId(tree, "orch-task-card-t-main")[0]!;
    // Collapsed header renders short title clamped to 2 lines, never dumping full objective
    const collapsedTitle = findByTestId(card, "orch-task-title-t-main")[0]!;
    expect(collectText(collapsedTitle)).toBe("Fix cache");
    expect(collapsedTitle.props.numberOfLines).toBe(2);
    expect(collapsedTitle.props.ellipsizeMode).toBe("tail");
    expect(collectText(card)).not.toContain("Prevent stale cache entries after invalidation");
    // No redundant status pill duplicated with outer Active/Queued group headers
    expect(findByTestId(card, "orch-task-substatus-t-main")).toHaveLength(0);
    // Role badge appears once; meta carries model(thinking) and isolation directly
    expect(collectText(card).split("engineer-1")).toHaveLength(2);
    const meta = findByTestId(card, "orch-task-meta-t-main")[0]!;
    expect(collectText(meta)).toBe(
      ` · ${tKey("en", "taskView.metaModelThinking", { model: "gpt-5.4", thinking: "high" })} · ${tKey("en", "taskView.isolationWorktree")}`,
    );
    expect(collectText(card)).not.toContain("implementation");
    expect(findByTestId(card, "orch-task-meta-t-main")[0]!.props.numberOfLines).toBeUndefined();

    // Dependencies and full description live inside the expanded detail section
    expect(findByTestId(card, "orch-task-deps-t-main")).toHaveLength(0);
    (card.props.onPress as () => void)();
    const expandedTree = renderStateful(() =>
      TasksView({
        ...baseProps,
        groups: {
          attention: [],
          active: [mainTask],
          queued: [depTask, noModelTask],
          completed: [],
        },
      }),
    );
    const expandedCard = findByTestId(expandedTree, "orch-task-card-t-main")[0]!;
    expect(findByTestId(expandedCard, "orch-task-title-t-main")[0]!.props.numberOfLines).toBeUndefined();
    expect(collectText(findByTestId(expandedCard, "orch-task-description-t-main")[0]!)).toBe(
      "Prevent stale cache entries after invalidation",
    );
    const deps = findByTestId(expandedCard, "orch-task-deps-t-main")[0]!;
    expect(collectText(deps)).toBe(
      tKey("en", "taskView.dependsOn", { titles: "Add cache index" }),
    );
    expect(collectText(deps)).not.toContain("t-dep");

    // Missing model falls back to empty marker instead of tier/profile strings
    const noModelCard = findByTestId(tree, "orch-task-card-t-nomodel")[0]!;
    expect(collectText(findByTestId(noModelCard, "orch-task-meta-t-nomodel")[0]!)).toBe(
      ` · ${tKey("en", "taskView.emptyValue")} · ${tKey("en", "taskView.isolationShared")}`,
    );
    expect(collectText(noModelCard)).not.toContain("Tier");
  });

  it("clamps long titles to 2 lines when collapsed, hides redundant active/queued pills, and shows concise sub-status badges only for retrying/awaitingApproval", () => {
    clearHooks();
    const longTitle =
      "Refactor the entire workspace command center task card layout to keep headers scannable across narrow viewports without truncating metadata";
    const multiLineObjective =
      "Line 1: Keep collapsed cards compact.\nLine 2: Show full details only after clicking.\nLine 3: Preserve dependencies and verification commands.";
    const activeNormal = makeTask({
      id: "t-long",
      title: longTitle,
      objective: multiLineObjective,
      role: "engineer-1",
      status: "doing",
      group: "active",
      repairRound: 0,
    });
    const activeRetrying = makeTask({
      id: "t-retry",
      title: "Fix flaky migration test",
      objective: "Investigate timeout in migration runner.",
      role: "engineer-2",
      status: "doing",
      group: "active",
      repairRound: 2,
    });
    const queuedPending = makeTask({
      id: "t-plan",
      title: "Approve schema refactor plan",
      objective: "Wait for brief approval.",
      role: "architect-1",
      status: "todo",
      group: "queued",
      planStatus: "pending",
    });

    const renderView = () =>
      renderStateful(() =>
        TasksView({
          theme: darkTheme,
          compact: false,
          locale: "zh",
          runId: "run-compact-cards",
          mode: "contract",
          groups: {
            attention: [],
            active: [activeNormal, activeRetrying],
            queued: [queuedPending],
            completed: [],
          },
          recentClosedRuns: [],
          onApproveTaskPlan: vi.fn(async () => undefined),
          onRetryTask: vi.fn(async () => undefined),
          onCancelTask: vi.fn(async () => undefined),
          onInspectActivityForTask: vi.fn(),
        }),
      );

    const collapsed = renderView();
    const longCard = findByTestId(collapsed, "orch-task-card-t-long")[0]!;
    const titleEl = findByTestId(longCard, "orch-task-title-t-long")[0]!;
    expect(titleEl.props.numberOfLines).toBe(2);
    expect(titleEl.props.ellipsizeMode).toBe("tail");
    expect(collectText(longCard)).not.toContain("Line 2: Show full details only after clicking.");
    // No redundant status pill for normal active card; cancel icon is borderless
    expect(findByTestId(longCard, "orch-task-substatus-t-long")).toHaveLength(0);
    const cancelBtn = findByTestId(longCard, "orch-task-cancel-t-long")[0]!;
    expect((cancelBtn.props.style as { borderWidth?: number }).borderWidth).toBe(0);
    expect((cancelBtn.props.style as { backgroundColor?: string }).backgroundColor).toBe("transparent");

    // Sub-status indicators appear when a card differs inside its group
    expect(collectText(findByTestId(collapsed, "orch-task-substatus-t-retry")[0]!)).toContain(
      tKey("zh", "taskStatus.retrying"),
    );
    expect(collectText(findByTestId(collapsed, "orch-task-substatus-t-plan")[0]!)).toContain(
      tKey("zh", "taskStatus.awaitingApproval"),
    );

    // Clicking the card expands full objective and removes the 2-line clamp
    (longCard.props.onPress as () => void)();
    const expanded = renderView();
    expect(findByTestId(expanded, "orch-task-title-t-long")[0]!.props.numberOfLines).toBeUndefined();
    expect(collectText(findByTestId(expanded, "orch-task-description-t-long")[0]!)).toBe(
      multiLineObjective,
    );
  });

  it("TaskCard offers compact reassign for escalated write tasks and high-risk/final reviews, invoking flat-role promise and keeping worktree", async () => {
    clearHooks();
    let resolveReassign!: () => void;
    const onReassignTask = vi.fn(
      (_taskId: string, _targetRole: string) =>
        new Promise<void>((resolve) => {
          resolveReassign = resolve;
        }),
    );
    const roleOptions = [{ id: "engineer" }, { id: "reviewer" }, { id: "engineer-2" }];
    const props = {
      theme: darkTheme,
      compact: true,
      locale: "en" as const,
      runId: "run-reassign",
      mode: "contract" as const,
      groups: {
        attention: [
          makeTask({
            id: "t-esc",
            title: "Escalated write",
            role: "engineer-1",
            kind: "implementation",
            isolation: "worktree",
            status: "escalated",
            group: "attention",
          }),
          {
            ...makeTask({
              id: "t-risk-review",
              title: "High-risk review",
              role: "reviewer-1",
              kind: "review",
              isolation: "read-only",
              status: "doing",
              group: "attention",
            }),
            riskGate: true,
            reviewScope: "task",
            model: "claude",
            thinking: "high",
          } as TaskCardItem,
          {
            ...makeTask({
              id: "t-final-review",
              title: "Final delivery review",
              role: "reviewer-2",
              kind: "review",
              isolation: "read-only",
              status: "doing",
              group: "attention",
            }),
            riskGate: false,
            reviewScope: "delivery",
          } as TaskCardItem,
          makeTask({
            id: "t-normal-review",
            title: "Normal review",
            role: "reviewer-1",
            kind: "review",
            isolation: "read-only",
            status: "doing",
            group: "attention",
          }),
        ],
        active: [
          makeTask({
            id: "t-write-doing",
            title: "Healthy write",
            role: "engineer-1",
            kind: "implementation",
            isolation: "worktree",
            status: "doing",
            group: "active",
          }),
        ],
        queued: [],
        completed: [],
      },
      recentClosedRuns: [],
      roleOptions,
      onReassignTask,
      onApproveTaskPlan: vi.fn(async () => undefined),
      onRetryTask: vi.fn(async () => undefined),
      onCancelTask: vi.fn(async () => undefined),
      onInspectActivityForTask: vi.fn(),
    };

    const tree = renderStateful(() => TasksView(props));
    for (const id of ["t-esc", "t-risk-review", "t-final-review"]) {
      const reassignBtn = findByTestId(tree, `orch-task-reassign-${id}`)[0]!;
      expect(collectText(reassignBtn)).toContain(tKey("en", "taskView.reassignRole"));
      expect(reassignBtn.props.accessibilityLabel).toBe(tKey("en", "taskView.reassignRole"));
      expect(findByTestId(tree, `orch-task-reassign-menu-${id}`)).toHaveLength(0);
      expect(findByTestId(tree, `orch-task-upgrade-${id}`)).toHaveLength(0);
    }
    for (const id of ["t-normal-review", "t-write-doing"]) {
      expect(findByTestId(tree, `orch-task-reassign-${id}`)).toHaveLength(0);
    }

    // Open menu on escalated write task and choose a flat role option
    (findByTestId(tree, "orch-task-reassign-t-esc")[0]!.props.onPress as () => void)();
    const menuTree = renderStateful(() => TasksView(props));
    expect(findByTestId(menuTree, "orch-task-reassign-menu-t-esc")).toHaveLength(1);
    const option = findByTestId(menuTree, "orch-task-reassign-option-t-esc-engineer")[0]!;
    expect(collectText(option)).toContain("engineer");
    (option.props.onPress as () => void)();
    expect(onReassignTask).toHaveBeenCalledTimes(1);
    expect(onReassignTask).toHaveBeenCalledWith("t-esc", "engineer");

    // Promise pending -> reassign control disabled/busy; menu closes
    const busyTree = renderStateful(() => TasksView(props));
    expect(findByTestId(busyTree, "orch-task-reassign-t-esc")[0]!.props.disabled).toBe(true);
    expect(findByTestId(busyTree, "orch-task-reassign-menu-t-esc")).toHaveLength(0);
    // Worktree isolation meta remains unchanged (no profile/upgrade route)
    expect(collectText(findByTestId(busyTree, "orch-task-meta-t-esc")[0]!)).toContain(
      tKey("en", "taskView.isolationWorktree"),
    );

    resolveReassign();
    await Promise.resolve();
    await Promise.resolve();
    const settled = renderStateful(() => TasksView(props));
    expect(findByTestId(settled, "orch-task-reassign-t-esc")[0]!.props.disabled).toBe(false);
  });
});
