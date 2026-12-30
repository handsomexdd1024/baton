import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  DeliverViewProps,
  MergeQueueCardItem,
} from "../shared/ui-contracts.js";
import { tKey } from "../client/i18n.js";

const stateSlots: unknown[] = [];
let stateCursor = 0;
const refSlots: Array<{ current: unknown }> = [];
let refCursor = 0;

function clearHooks() {
  stateSlots.length = 0;
  stateCursor = 0;
  refSlots.length = 0;
  refCursor = 0;
}

function renderStateful<T>(fn: () => T): T {
  stateCursor = 0;
  refCursor = 0;
  return fn();
}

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
  };
});

vi.mock("react-native", () => ({
  View: "View",
  Text: "Text",
  Pressable: "Pressable",
  ActivityIndicator: "ActivityIndicator",
}));

vi.mock("@getpaseo/plugin/client", () => ({
  defineTranslations: (def: unknown) => ({
    ...(def as Record<string, unknown>),
    message: (key: string) => key,
  }),
  useTranslation: () => ({
    locale: "en",
    t: (key: string, vars?: Record<string, string | number>) =>
      tKey("en", key, vars),
  }),
}));

import { DeliverView } from "../client/command-center/DeliverView.js";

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
    if ("children" in el.props) {
      collectElements(el.props.children, predicate, acc);
    }
  }
  return acc;
}

function findByTestId(node: unknown, testID: string): ElementNode[] {
  return collectElements(node, (el) => el.props.testID === testID);
}

function collectText(node: unknown): string {
  if (node === null || node === undefined || typeof node === "boolean") {
    return "";
  }
  if (typeof node === "string" || typeof node === "number") {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map(collectText).join(" ");
  }
  if (typeof node === "object" && "props" in (node as ElementNode)) {
    return collectText((node as ElementNode).props?.children);
  }
  return "";
}

function resolveStyle(el: ElementNode, pressed = false): Record<string, unknown> {
  const raw = el.props.style;
  if (typeof raw === "function") {
    return (raw as (state: { pressed: boolean }) => Record<string, unknown>)({
      pressed,
    });
  }
  return (raw as Record<string, unknown>) ?? {};
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const darkTheme = {
  colors: {
    surface0: "#0b0d12",
    surface1: "#141821",
    surface2: "#1d2330",
    border: "#2a3344",
    foreground: "#f4f6fb",
    foregroundMuted: "#9aa5b8",
    accent: "#4c8dff",
    accentForeground: "#ffffff",
    statusDanger: "#f05252",
    statusWarning: "#f59e0b",
    statusSuccess: "#10b981",
  },
  fontSize: { sm: 12, base: 14, lg: 16 },
} as unknown as DeliverViewProps["theme"];

const lightTheme = {
  colors: {
    surface0: "#f8fafc",
    surface1: "#ffffff",
    surface2: "#f1f5f9",
    border: "#cbd5e1",
    foreground: "#0f172a",
    foregroundMuted: "#475569",
    accent: "#2563eb",
    accentForeground: "#ffffff",
    statusDanger: "#dc2626",
    statusWarning: "#d97706",
    statusSuccess: "#059669",
  },
  fontSize: { sm: 12, base: 14, lg: 16 },
} as unknown as DeliverViewProps["theme"];

function makeItem(
  overrides: Partial<MergeQueueCardItem> = {},
): MergeQueueCardItem {
  return {
    id: "m-1",
    taskId: "task-1",
    taskTitle: "Implement DeliverView",
    attemptId: "att-1",
    branchName: "orch/run-1/task-1",
    status: "queued",
    conflictFiles: [],
    updatedAt: 1000,
    ...overrides,
  };
}

function makeProps(
  overrides: Partial<DeliverViewProps> = {},
): DeliverViewProps {
  return {
    theme: darkTheme,
    compact: false,
    locale: "en",
    runId: "run-1",
    workspaceDirty: false,
    state: {
      hiddenInL1: false,
      integrationBranch: "orch/run-1/main",
      targetBranch: "main",
      aheadCommits: 3,
      queueItems: [],
      lastDeliverError: null,
    },
    onRetryMergeItem: async () => undefined,
    onResolveConflictWithIntegrator: async () => undefined,
    onDeliverToTargetBranch: async () => undefined,
    ...overrides,
  };
}

afterEach(() => {
  clearHooks();
});

describe("DeliverView (M2-Slice-B)", () => {
  it("renders L1 hidden empty guard and omits queue, dirty warning, error banner, and deliver button", () => {
    const props = makeProps({
      locale: "zh",
      compact: true,
      workspaceDirty: true,
      state: {
        hiddenInL1: true,
        integrationBranch: null,
        targetBranch: "main",
        aheadCommits: 0,
        queueItems: [makeItem({ id: "m-1", status: "conflict" })],
        lastDeliverError: { code: "ERR_TEST", message: "should hide" },
      },
    });
    const tree = renderStateful(() => DeliverView(props));

    const root = findByTestId(tree, "orch-deliver-view");
    expect(root).toHaveLength(1);
    expect(root[0]!.props.accessibilityRole).toBe("summary");
    expect(collectText(tree)).toContain(tKey("zh", "deliver.l1HiddenTitle"));
    expect(collectText(tree)).toContain(tKey("zh", "deliver.l1HiddenDesc"));

    expect(findByTestId(tree, "orch-deliver-submit-btn")).toHaveLength(0);
    expect(findByTestId(tree, "orch-deliver-dirty-warning")).toHaveLength(0);
    expect(findByTestId(tree, "orch-deliver-error-banner")).toHaveLength(0);
    expect(findByTestId(tree, "orch-merge-item-m-1")).toHaveLength(0);
  });

  it("renders integration branch summary, ahead commits badge, and empty queue state", () => {
    const props = makeProps({
      locale: "en",
      state: {
        hiddenInL1: false,
        integrationBranch: "orch/run-9/release",
        targetBranch: "release",
        aheadCommits: 5,
        queueItems: [],
        lastDeliverError: null,
      },
    });
    const tree = renderStateful(() => DeliverView(props));

    const summary = findByTestId(tree, "orch-deliver-branch-summary")[0]!;
    expect(collectText(summary)).toContain(
      tKey("en", "deliver.branchSummary", {
        integration: "orch/run-9/release",
        target: "release",
        commits: 5,
      }),
    );

    const badge = findByTestId(tree, "orch-deliver-ahead-badge")[0]!;
    expect(collectText(badge)).toContain("+5");
    expect(resolveStyle(badge).borderColor).toBe(darkTheme.colors.statusSuccess);

    const empty = findByTestId(tree, "orch-deliver-empty-queue")[0]!;
    expect(collectText(empty)).toContain(tKey("en", "deliver.emptyQueue"));
  });

  it("falls back to targetBranch in summary when integrationBranch is null", () => {
    const props = makeProps({
      state: {
        hiddenInL1: false,
        integrationBranch: null,
        targetBranch: "develop",
        aheadCommits: 0,
        queueItems: [],
        lastDeliverError: null,
      },
    });
    const tree = renderStateful(() => DeliverView(props));

    expect(collectText(findByTestId(tree, "orch-deliver-branch-summary")[0]!)).toContain(
      tKey("en", "deliver.branchSummary", {
        integration: "develop",
        target: "develop",
        commits: 0,
      }),
    );
    expect(
      resolveStyle(findByTestId(tree, "orch-deliver-ahead-badge")[0]!).borderColor,
    ).toBe(darkTheme.colors.foregroundMuted);
  });

  it("styles all queue statuses using dark and light theme tokens", () => {
    const statuses: MergeQueueCardItem["status"][] = [
      "queued",
      "merging",
      "merged",
      "aborted",
      "conflict",
      "failed",
      "smoke_failed",
    ];
    const items = statuses.map((status, idx) =>
      makeItem({
        id: `m-${status}`,
        taskId: `task-${idx}`,
        taskTitle: `Task ${status}`,
        status,
        conflictFiles: status === "conflict" ? ["src/a.ts", "src/b.ts"] : [],
        error:
          status === "failed" || status === "smoke_failed"
            ? `${status} detail`
            : undefined,
      }),
    );

    for (const theme of [darkTheme, lightTheme]) {
      clearHooks();
      const tree = renderStateful(() =>
        DeliverView(
          makeProps({
            theme,
            state: {
              hiddenInL1: false,
              integrationBranch: "orch/run-1/main",
              targetBranch: "main",
              aheadCommits: 1,
              queueItems: items,
              lastDeliverError: null,
            },
          }),
        ),
      );

      for (const status of ["conflict", "failed", "smoke_failed"] as const) {
        const card = findByTestId(tree, `orch-merge-item-m-${status}`)[0]!;
        expect(card.props.accessibilityRole).toBe("summary");
        expect(resolveStyle(card).borderColor).toBe(theme.colors.statusDanger);
        expect(findByTestId(tree, `orch-merge-retry-m-${status}`)).toHaveLength(1);
        expect(findByTestId(tree, `orch-merge-resolve-m-${status}`)).toHaveLength(1);
      }

      expect(
        resolveStyle(findByTestId(tree, "orch-merge-item-m-queued")[0]!).borderColor,
      ).toBe(theme.colors.accent);
      expect(
        resolveStyle(findByTestId(tree, "orch-merge-item-m-merging")[0]!).borderColor,
      ).toBe(theme.colors.statusWarning);
      expect(
        resolveStyle(findByTestId(tree, "orch-merge-item-m-merged")[0]!).borderColor,
      ).toBe(theme.colors.statusSuccess);
      expect(
        resolveStyle(findByTestId(tree, "orch-merge-item-m-aborted")[0]!).borderColor,
      ).toBe(theme.colors.border);

      for (const status of ["queued", "merging", "merged", "aborted"] as const) {
        expect(findByTestId(tree, `orch-merge-retry-m-${status}`)).toHaveLength(0);
        expect(findByTestId(tree, `orch-merge-resolve-m-${status}`)).toHaveLength(0);
      }

      const conflicts = findByTestId(tree, "orch-merge-conflicts-m-conflict")[0]!;
      expect(collectText(conflicts)).toContain("src/a.ts");
      expect(collectText(conflicts)).toContain("src/b.ts");

      const smokeErr = findByTestId(tree, "orch-merge-error-m-smoke_failed")[0]!;
      expect(smokeErr.props.accessibilityRole).toBe("alert");
      expect(collectText(smokeErr)).toContain("smoke_failed detail");

      expect(
        resolveStyle(findByTestId(tree, "orch-deliver-ahead-badge")[0]!).borderColor,
      ).toBe(theme.colors.statusDanger);
    }
  });

  it("prevents double-click on Retry and Resolve and re-enables after settlement", async () => {
    const retryDeferred = createDeferred<void>();
    const onRetryMergeItem = vi.fn(() => retryDeferred.promise);
    const onResolveConflictWithIntegrator = vi.fn(async () => undefined);

    const props = makeProps({
      state: {
        hiddenInL1: false,
        integrationBranch: "orch/run-1/main",
        targetBranch: "main",
        aheadCommits: 1,
        queueItems: [
          makeItem({ id: "m-err", status: "conflict", conflictFiles: ["a.ts"] }),
          makeItem({ id: "m-other", status: "failed", error: "boom" }),
        ],
        lastDeliverError: null,
      },
      onRetryMergeItem,
      onResolveConflictWithIntegrator,
    });

    // Initial render and double synchronous click on Retry
    let tree = renderStateful(() => DeliverView(props));
    const retryBtn = findByTestId(tree, "orch-merge-retry-m-err")[0]!;
    (retryBtn.props.onPress as () => void)();
    (retryBtn.props.onPress as () => void)();
    expect(onRetryMergeItem).toHaveBeenCalledTimes(1);
    expect(onRetryMergeItem).toHaveBeenCalledWith("m-err");

    // Re-render while in-flight: both buttons on m-err are disabled/busy; m-other remains enabled
    tree = renderStateful(() => DeliverView(props));
    expect(findByTestId(tree, "orch-merge-retry-m-err")[0]!.props.disabled).toBe(true);
    expect(
      findByTestId(tree, "orch-merge-retry-m-err")[0]!.props.accessibilityState,
    ).toEqual({ disabled: true, busy: true });
    expect(findByTestId(tree, "orch-merge-resolve-m-err")[0]!.props.disabled).toBe(true);
    expect(findByTestId(tree, "orch-merge-retry-m-other")[0]!.props.disabled).toBe(false);

    // Cross-action click while pending is ignored
    (findByTestId(tree, "orch-merge-resolve-m-err")[0]!.props.onPress as () => void)();
    expect(onResolveConflictWithIntegrator).toHaveBeenCalledTimes(0);

    // Settle and verify re-enabled and Resolve works
    retryDeferred.resolve();
    await Promise.resolve();
    await Promise.resolve();

    tree = renderStateful(() => DeliverView(props));
    expect(findByTestId(tree, "orch-merge-retry-m-err")[0]!.props.disabled).toBe(false);
    const resolveBtn = findByTestId(tree, "orch-merge-resolve-m-err")[0]!;
    (resolveBtn.props.onPress as () => void)();
    (resolveBtn.props.onPress as () => void)();
    expect(onResolveConflictWithIntegrator).toHaveBeenCalledTimes(1);
    expect(onResolveConflictWithIntegrator).toHaveBeenCalledWith("m-err");
  });

  it("re-enables recovery actions after a rejected callback and honors controlled pendingItemId", async () => {
    const onRetryMergeItem = vi.fn(async () => {
      throw new Error("network down");
    });

    const props = makeProps({
      pendingItemId: "m-locked",
      state: {
        hiddenInL1: false,
        integrationBranch: "orch/run-1/main",
        targetBranch: "main",
        aheadCommits: 1,
        queueItems: [
          makeItem({ id: "m-locked", status: "failed" }),
          makeItem({ id: "m-open", status: "smoke_failed" }),
        ],
        lastDeliverError: null,
      },
      onRetryMergeItem,
    });

    let tree = renderStateful(() => DeliverView(props));
    expect(findByTestId(tree, "orch-merge-retry-m-locked")[0]!.props.disabled).toBe(true);
    expect(findByTestId(tree, "orch-merge-resolve-m-locked")[0]!.props.disabled).toBe(true);

    const openRetry = findByTestId(tree, "orch-merge-retry-m-open")[0]!;
    (openRetry.props.onPress as () => void)();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    tree = renderStateful(() => DeliverView(props));
    expect(findByTestId(tree, "orch-merge-retry-m-open")[0]!.props.disabled).toBe(false);
    expect(onRetryMergeItem).toHaveBeenCalledTimes(1);
  });

  it("renders dirty workspace warning below Deliver CTA when workspaceDirty is true", () => {
    const cleanTree = renderStateful(() =>
      DeliverView(makeProps({ workspaceDirty: false })),
    );
    expect(findByTestId(cleanTree, "orch-deliver-dirty-warning")).toHaveLength(0);

    clearHooks();
    const dirtyTree = renderStateful(() =>
      DeliverView(makeProps({ workspaceDirty: true, locale: "zh" })),
    );
    const warning = findByTestId(dirtyTree, "orch-deliver-dirty-warning")[0]!;
    expect(warning.props.accessibilityRole).toBe("alert");
    expect(resolveStyle(warning).borderColor).toBe(darkTheme.colors.statusWarning);
    expect(collectText(warning)).toContain(tKey("zh", "deliver.dirtyWarning"));
  });

  it("submits Deliver with targetBranch, guards double-click, and renders error banner with hint", async () => {
    const deliverDeferred = createDeferred<void>();
    const onDeliverToTargetBranch = vi.fn(() => deliverDeferred.promise);

    const props = makeProps({
      state: {
        hiddenInL1: false,
        integrationBranch: "orch/run-1/main",
        targetBranch: "release/v2",
        aheadCommits: 4,
        queueItems: [makeItem({ id: "m-ok", status: "merged" })],
        lastDeliverError: {
          code: "ERR_DIRTY_WORKSPACE",
          message: "Working tree has uncommitted files",
          hint: "Commit or stash changes before retrying.",
        },
      },
      onDeliverToTargetBranch,
    });

    let tree = renderStateful(() => DeliverView(props));

    const banner = findByTestId(tree, "orch-deliver-error-banner")[0]!;
    expect(banner.props.accessibilityRole).toBe("alert");
    expect(resolveStyle(banner).borderColor).toBe(darkTheme.colors.statusDanger);
    expect(collectText(banner)).toContain("ERR_DIRTY_WORKSPACE");
    expect(collectText(banner)).toContain("Working tree has uncommitted files");
    expect(collectText(banner)).toContain(
      "Commit or stash changes before retrying.",
    );

    const submitBtn = findByTestId(tree, "orch-deliver-submit-btn")[0]!;
    expect(submitBtn.props.accessibilityRole).toBe("button");
    expect(submitBtn.props.accessibilityLabel).toBe(
      tKey("en", "deliver.submitBtn", { branch: "release/v2" }),
    );
    expect(resolveStyle(submitBtn).minHeight).toBeGreaterThanOrEqual(44);

    // Double synchronous press calls callback once
    (submitBtn.props.onPress as () => void)();
    (submitBtn.props.onPress as () => void)();
    expect(onDeliverToTargetBranch).toHaveBeenCalledTimes(1);
    expect(onDeliverToTargetBranch).toHaveBeenCalledWith("release/v2");

    // Re-render while delivering: disabled + busy + submitting text
    tree = renderStateful(() => DeliverView(props));
    const busyBtn = findByTestId(tree, "orch-deliver-submit-btn")[0]!;
    expect(busyBtn.props.disabled).toBe(true);
    expect(busyBtn.props.accessibilityState).toEqual({
      disabled: true,
      busy: true,
    });
    expect(collectText(busyBtn)).toContain(tKey("en", "deliver.submitting"));

    // Resolve and verify re-enabled
    deliverDeferred.resolve();
    await Promise.resolve();
    await Promise.resolve();

    tree = renderStateful(() => DeliverView(props));
    expect(findByTestId(tree, "orch-deliver-submit-btn")[0]!.props.disabled).toBe(
      false,
    );

    // Controlled delivering prop also disables button
    clearHooks();
    const controlledTree = renderStateful(() =>
      DeliverView(makeProps({ delivering: true })),
    );
    expect(
      findByTestId(controlledTree, "orch-deliver-submit-btn")[0]!.props.disabled,
    ).toBe(true);
  });

  it("stacks failure recovery actions vertically on compact screens and horizontally on desktop", () => {
    const queue = [makeItem({ id: "m-1", status: "conflict" })];

    const compactTree = renderStateful(() =>
      DeliverView(
        makeProps({
          compact: true,
          state: {
            hiddenInL1: false,
            integrationBranch: "orch/run-1/main",
            targetBranch: "main",
            aheadCommits: 1,
            queueItems: queue,
            lastDeliverError: null,
          },
        }),
      ),
    );
    const compactCard = findByTestId(compactTree, "orch-merge-item-m-1")[0]!;
    const compactActionRows = collectElements(
      compactCard,
      (el) =>
        el.type === "View" && resolveStyle(el).flexDirection === "column",
    );
    expect(compactActionRows.length).toBeGreaterThan(0);
    expect(
      resolveStyle(findByTestId(compactTree, "orch-merge-retry-m-1")[0]!).minHeight,
    ).toBeGreaterThanOrEqual(44);
    expect(
      resolveStyle(findByTestId(compactTree, "orch-merge-resolve-m-1")[0]!).minHeight,
    ).toBeGreaterThanOrEqual(44);
    expect(
      resolveStyle(findByTestId(compactTree, "orch-deliver-submit-btn")[0]!).minHeight,
    ).toBeGreaterThanOrEqual(44);

    clearHooks();
    const desktopTree = renderStateful(() =>
      DeliverView(
        makeProps({
          compact: false,
          state: {
            hiddenInL1: false,
            integrationBranch: "orch/run-1/main",
            targetBranch: "main",
            aheadCommits: 1,
            queueItems: queue,
            lastDeliverError: null,
          },
        }),
      ),
    );
    const desktopCard = findByTestId(desktopTree, "orch-merge-item-m-1")[0]!;
    const desktopRowViews = collectElements(
      desktopCard,
      (el) =>
        el.type === "View" &&
        resolveStyle(el).flexDirection === "row" &&
        findByTestId(el, "orch-merge-retry-m-1").length === 1 &&
        findByTestId(el, "orch-merge-resolve-m-1").length === 1,
    );
    expect(desktopRowViews).toHaveLength(1);
  });

  it("P1-5: hoists submit CTA, dirty warning, and error banner inside the top summary card above the merge queue", () => {
    const tree = renderStateful(() =>
      DeliverView(
        makeProps({
          compact: true,
          workspaceDirty: true,
          state: {
            hiddenInL1: false,
            integrationBranch: "orch/run-1/main",
            targetBranch: "main",
            aheadCommits: 2,
            queueItems: [
              makeItem({ id: "m-1", status: "merged" }),
              makeItem({ id: "m-2", status: "merged" }),
            ],
            lastDeliverError: {
              code: "ERR_CONFLICT",
              message: "Rebase conflict",
              hint: "Resolve before delivering.",
            },
          },
        }),
      ),
    );

    const summaryCard = findByTestId(tree, "orch-deliver-branch-summary")[0]!;
    expect(findByTestId(summaryCard, "orch-deliver-submit-btn")).toHaveLength(1);
    expect(findByTestId(summaryCard, "orch-deliver-dirty-warning")).toHaveLength(1);
    expect(findByTestId(summaryCard, "orch-deliver-error-banner")).toHaveLength(1);

    const queue = findByTestId(tree, "orch-deliver-queue")[0]!;
    expect(findByTestId(queue, "orch-deliver-submit-btn")).toHaveLength(0);
    expect(findByTestId(queue, "orch-deliver-dirty-warning")).toHaveLength(0);
    expect(findByTestId(queue, "orch-deliver-error-banner")).toHaveLength(0);
  });

  it("Wave 3B: enforces all 4 pre-flight blockers, localizes 7 queue statuses in zh, and has no nested buttons", () => {
    const allSevenStatuses = [
      "queued",
      "merging",
      "merged",
      "conflict",
      "smoke_failed",
      "failed",
      "aborted",
    ] as const;

    const blockedTree = renderStateful(() =>
      DeliverView(
        makeProps({
          locale: "zh",
          runStatus: "paused",
          workspaceDirty: true,
          state: {
            hiddenInL1: false,
            integrationBranch: "orch/run-1/main",
            targetBranch: "main",
            aheadCommits: 0,
            queueItems: allSevenStatuses.map((status, idx) =>
              makeItem({ id: `q-${idx}`, taskTitle: `Task ${idx}`, status }),
            ),
            lastDeliverError: null,
          },
        }),
      ),
    );

    const submitBtn = findByTestId(blockedTree, "orch-deliver-submit-btn")[0]!;
    expect(submitBtn.props.disabled).toBe(true);
    expect(submitBtn.props.accessibilityState).toMatchObject({ disabled: true });
    expect(findByTestId(blockedTree, "orch-deliver-dirty-warning")).toHaveLength(1);

    const blockersBox = findByTestId(blockedTree, "orch-deliver-blockers")[0]!;
    const blockerText = collectText(blockersBox);
    // All 4 blockers present
    expect(blockerText).toContain(tKey("zh", "runs.statusPaused"));
    expect(blockerText).toContain("5"); // queued, merging, conflict, smoke_failed, failed
    expect(blockerText).toContain(tKey("zh", "deliver.blockerDirtyWorkspace"));
    expect(blockerText).toContain("main");

    // All 7 merge statuses localized in zh without leaking raw English enum keys
    const queueText = collectText(findByTestId(blockedTree, "orch-deliver-queue")[0]!);
    for (const status of allSevenStatuses) {
      expect(queueText).toContain(tKey("zh", `mergeStatus.${status}`));
      expect(queueText).not.toMatch(new RegExp(`\\b${status}\\b`));
    }

    // No nested accessibilityRole="button"
    const walkNested = (node: unknown, insideBtn: boolean) => {
      if (Array.isArray(node)) {
        for (const c of node) walkNested(c, insideBtn);
        return;
      }
      if (!node || typeof node !== "object" || !("type" in node) || !("props" in node)) return;
      const el = node as { props: Record<string, unknown> };
      const isBtn = el.props.accessibilityRole === "button";
      expect(isBtn && insideBtn, `Nested button at ${String(el.props.testID)}`).toBe(false);
      walkNested(el.props.children, insideBtn || isBtn);
    };
    walkNested(blockedTree, false);

    // Ready state enables submit button and hides blockers box
    const readyTree = renderStateful(() =>
      DeliverView(
        makeProps({
          locale: "zh",
          runStatus: "active",
          workspaceDirty: false,
          state: {
            hiddenInL1: false,
            integrationBranch: "orch/run-1/main",
            targetBranch: "main",
            aheadCommits: 2,
            queueItems: [makeItem({ id: "q-ok", status: "merged" })],
            lastDeliverError: null,
          },
        }),
      ),
    );
    expect(findByTestId(readyTree, "orch-deliver-submit-btn")[0]!.props.disabled).toBe(false);
    expect(findByTestId(readyTree, "orch-deliver-blockers")).toHaveLength(0);
  });
});
