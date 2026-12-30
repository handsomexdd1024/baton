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
      onRetryOrUpgradeTask: vi.fn(async () => undefined),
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
    // Cancel is visible on non-terminal tasks
    expect(findByTestId(initial, "orch-task-cancel-t-att")).toHaveLength(1);

    const completedToggle = findByTestId(initial, "orch-tasks-completed-toggle")[0]!;
    expect(completedToggle.props.accessibilityRole).toBe("button");
    expect(completedToggle.props.accessibilityState).toEqual({ expanded: false });
    expect((completedToggle.props.style as { minHeight?: number }).minHeight).toBeGreaterThanOrEqual(44);

    const recentToggle = findByTestId(initial, "orch-tasks-recent-runs-toggle")[0]!;
    expect(recentToggle.props.accessibilityRole).toBe("button");
    expect(recentToggle.props.accessibilityState).toEqual({ expanded: false });
    expect((recentToggle.props.style as { minHeight?: number }).minHeight).toBeGreaterThanOrEqual(44);

    const verifyToggle = findByTestId(initial, "orch-task-verify-toggle-t-att")[0]!;
    expect((verifyToggle.props.style as { minHeight?: number }).minHeight).toBeGreaterThanOrEqual(44);

    // Expand all three
    (completedToggle.props.onPress as () => void)();
    (recentToggle.props.onPress as () => void)();
    (verifyToggle.props.onPress as () => void)();

    const expanded = renderStateful(() => TasksView(props));
    expect(findByTestId(expanded, "orch-task-card-t-done")).toHaveLength(1);
    expect(findByTestId(expanded, "orch-task-card-t-cancelled")).toHaveLength(1);
    // Terminal completed/cancelled tasks hide retry/upgrade/cancel and retain inspect-activity (M2A-03)
    for (const terminalId of ["t-done", "t-cancelled"]) {
      expect(findByTestId(expanded, `orch-task-retry-${terminalId}`)).toHaveLength(0);
      expect(findByTestId(expanded, `orch-task-upgrade-${terminalId}`)).toHaveLength(0);
      expect(findByTestId(expanded, `orch-task-cancel-${terminalId}`)).toHaveLength(0);
      expect(findByTestId(expanded, `orch-task-activity-${terminalId}`)).toHaveLength(1);
    }
    expect(findByTestId(expanded, "orch-recent-run-run-prev-1")).toHaveLength(1);
    expect(findByTestId(expanded, "orch-task-verify-list-t-att")).toHaveLength(1);
    expect(collectText(findByTestId(expanded, "orch-task-verify-list-t-att")[0])).toContain(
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
    const tree = renderStateful(() =>
      TasksView({
        theme: lightTheme,
        compact: true,
        locale: "en",
        runId: "run-1",
        mode: "contract",
        groups: {
          attention: [
            makeTask({
              id: "t-plan",
              status: "todo",
              group: "attention",
              planStatus: "pending",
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
        onRetryOrUpgradeTask: vi.fn(async () => undefined),
        onCancelTask: vi.fn(async () => undefined),
        onInspectActivityForTask: vi.fn(),
      }),
    );

    const planBox = findByTestId(tree, "orch-task-plan-box-t-plan")[0]!;
    const planScroll = collectElements(planBox, (el) => el.type === "HostScrollView")[0]!;
    expect(planScroll.props.keyboardShouldPersistTaps).toBe("handled");
    expect(planScroll.props.nestedScrollEnabled).toBe(true);

    (findByTestId(tree, "orch-task-plan-approve-t-plan")[0]!.props.onPress as () => void)();
    expect(onApproveTaskPlan).toHaveBeenCalledWith("t-plan", true);
    // Allow plan approval promise to settle so cross-card lock releases for t-plan
    await Promise.resolve();
    await Promise.resolve();

    (findByTestId(tree, "orch-approval-approve-appr-risk-1")[0]!.props.onPress as () => void)();
    expect(onResolveApproval).toHaveBeenCalledWith("appr-risk-1", true);
  });

  it("guards retry/upgrade/cancel against double-taps, honors pendingTaskId, links to Activity, and surfaces errors inline", async () => {
    let resolveRetry!: () => void;
    const onRetryOrUpgradeTask = vi.fn(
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
      onRetryOrUpgradeTask,
      onCancelTask,
      onInspectActivityForTask,
    };

    const tree = renderStateful(() => TasksView(props));
    const retryBtn = findByTestId(tree, "orch-task-retry-t-busy")[0]!;
    const upgradeBtn = findByTestId(tree, "orch-task-upgrade-t-busy")[0]!;

    // Trigger synchronous double-tap before Promise resolves
    (retryBtn.props.onPress as () => void)();
    (retryBtn.props.onPress as () => void)();
    (upgradeBtn.props.onPress as () => void)();
    expect(onRetryOrUpgradeTask).toHaveBeenCalledTimes(1);
    expect(onRetryOrUpgradeTask).toHaveBeenCalledWith("t-busy", false);

    // Re-render while in flight: retry & upgrade are disabled/busy
    const busyTree = renderStateful(() => TasksView(props));
    expect(findByTestId(busyTree, "orch-task-retry-t-busy")[0]!.props.disabled).toBe(true);
    expect(findByTestId(busyTree, "orch-task-upgrade-t-busy")[0]!.props.disabled).toBe(true);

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

    // Inspect activity link works even on error state
    (findByTestId(errTree, "orch-task-activity-t-busy")[0]!.props.onPress as () => void)();
    expect(onInspectActivityForTask).toHaveBeenCalledWith("t-busy");

    // External prop pendingTaskId also disables buttons
    const extBusy = renderStateful(() =>
      TasksView({ ...props, pendingTaskId: "t-busy" }),
    );
    expect(findByTestId(extBusy, "orch-task-retry-t-busy")[0]!.props.disabled).toBe(true);
    expect(findByTestId(extBusy, "orch-task-upgrade-t-busy")[0]!.props.disabled).toBe(true);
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
      onRetryOrUpgradeTask: vi.fn(async () => undefined),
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
    const compactActions = collectElements(
      lightCard,
      (el) =>
        el.type === "View" &&
        (el.props.style as { flexDirection?: string } | undefined)?.flexDirection === "column" &&
        Array.isArray(el.props.children) &&
        el.props.children.some(
          (c) => (c as ElementNode | undefined)?.props?.testID === "orch-task-retry-t-theme",
        ),
    );
    expect(compactActions).toHaveLength(1);
    for (const id of [
      "orch-task-retry-t-theme",
      "orch-task-upgrade-t-theme",
      "orch-task-cancel-t-theme",
      "orch-task-activity-t-theme",
    ]) {
      const btn = findByTestId(lightCard, id)[0]!;
      expect((btn.props.style as { minHeight?: number }).minHeight).toBeGreaterThanOrEqual(44);
    }

    const darkTree = renderStateful(() =>
      TasksView({ ...baseProps, theme: darkTheme }),
    );
    const darkCard = findByTestId(darkTree, "orch-task-card-t-theme")[0]!;
    expect((darkCard.props.style as { backgroundColor?: string }).backgroundColor).toBe(
      "#141a22",
    );

    // M2A-01: compact header column container must NOT have flex: 1 on its text child
    const compactHeader = collectElements(
      lightCard,
      (el) =>
        el.type === "View" &&
        (el.props.style as { flexDirection?: string; justifyContent?: string } | undefined)
          ?.flexDirection === "column" &&
        (el.props.style as { justifyContent?: string } | undefined)?.justifyContent ===
          "space-between",
    )[0]!;
    expect(compactHeader).toBeDefined();
    const headerChildren = Array.isArray(compactHeader.props.children)
      ? compactHeader.props.children
      : [compactHeader.props.children];
    for (const child of headerChildren) {
      if (child && typeof child === "object" && "props" in child) {
        const style = (child as ElementNode).props.style as
          | { flex?: number; alignSelf?: string }
          | undefined;
        expect(style?.flex).not.toBe(1);
      }
    }
    const headerTextChild = headerChildren[0] as ElementNode;
    expect((headerTextChild.props.style as { alignSelf?: string }).alignSelf).toBe("stretch");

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
    const onRetryOrUpgradeTask = vi.fn(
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
      onRetryOrUpgradeTask,
      onCancelTask: vi.fn(async () => undefined),
      onInspectActivityForTask: vi.fn(),
    };

    // 1) Multi-task concurrency: starting t-b must NOT unlock t-a
    const tree1 = renderStateful(() => TasksView(props));
    (findByTestId(tree1, "orch-task-retry-t-a")[0]!.props.onPress as () => void)();
    (findByTestId(tree1, "orch-task-retry-t-b")[0]!.props.onPress as () => void)();
    (findByTestId(tree1, "orch-task-retry-t-a")[0]!.props.onPress as () => void)();
    expect(onRetryOrUpgradeTask).toHaveBeenCalledTimes(2);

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
    (findByTestId(tree3, "orch-task-plan-approve-t-plan")[0]!.props.onPress as () => void)();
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
        onRetryOrUpgradeTask: vi.fn(async () => undefined),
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
        onRetryOrUpgradeTask: vi.fn(async () => undefined),
        onCancelTask: vi.fn(async () => undefined),
        onInspectActivityForTask: vi.fn(),
      }),
    );

    const waitingGroup = findByTestId(tree, "orch-tasks-group-waiting")[0]!;
    expect(waitingGroup).toBeDefined();
    expect(collectText(waitingGroup)).toContain(tKey("zh", "tasks.groupWaiting", { count: 1 }));
    expect(collectText(waitingGroup)).toContain(tKey("zh", "taskStatus.waitingDependency"));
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
        onRetryOrUpgradeTask: vi.fn(async () => undefined),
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
          onRetryOrUpgradeTask: vi.fn(async () => undefined),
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
      const pillText = collectElements(
        waitingCard,
        (el) =>
          el.type === "Text" &&
          String(el.props.children ?? "") === tKey("zh", "taskStatus.waitingDependency"),
      )[0]!;
      expect(
        contrastRatio(
          String((pillText.props.style as { color?: string }).color),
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
      onRetryOrUpgradeTask: vi.fn(async () => undefined),
      onCancelTask: vi.fn(async () => undefined),
      onInspectActivityForTask: vi.fn(),
    };

    const tree = renderStateful(() => TasksView(props));

    for (const id of ["t-failed", "t-stalled", "t-escalated", "t-revise"]) {
      expect(findByTestId(tree, `orch-task-retry-${id}`)).toHaveLength(1);
      expect(findByTestId(tree, `orch-task-upgrade-${id}`)).toHaveLength(1);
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
      const card = findByTestId(tree, `orch-task-card-${id}`)[0]!;
      const pairRow = collectElements(
        card,
        (el) =>
          el.type === "View" &&
          (el.props.style as { flexDirection?: string } | undefined)?.flexDirection === "row" &&
          findByTestId(el, `orch-task-cancel-${id}`).length === 1 &&
          findByTestId(el, `orch-task-activity-${id}`).length === 1,
      );
      expect(pairRow).toHaveLength(1);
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
      onRetryOrUpgradeTask: vi.fn(async () => undefined),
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

    // Relaxed verify guard shows toggle even with empty verifyCommands, with contextual a11y label
    const verifyToggle = findByTestId(tree, "orch-task-verify-toggle-t-git")[0]!;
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
    (findByTestId(withCompleted, "orch-task-verify-toggle-t-art")[0]!.props.onPress as () => void)();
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
        onRetryOrUpgradeTask: vi.fn(async () => undefined),
        onCancelTask: vi.fn(async () => undefined),
        onInspectActivityForTask: vi.fn(),
      };
      const initial = renderStateful(() => TasksView(props));
      expect(findByTestId(initial, "orch-tasks-focused-task-banner")).toHaveLength(1);
      expect(findByTestId(initial, "orch-task-card-t-contrast")).toHaveLength(1);
      expect(findByTestId(initial, "orch-task-card-t-other")).toHaveLength(0);
      (findByTestId(initial, "orch-task-verify-toggle-t-contrast")[0]!.props.onPress as () => void)();
      const expanded = renderStateful(() => TasksView(props));
      assertContrastTree(expanded, activeTheme.colors.surface0, "root");
      (findByTestId(expanded, "orch-tasks-clear-task-focus-btn")[0]!.props.onPress as () => void)();
    }
    expect(onClearFocusedTask).toHaveBeenCalledTimes(2);
  });
});
