import { describe, expect, it, vi } from "vitest";
import type { PluginTheme } from "@getpaseo/plugin";
import type { ActivityTimelineItem } from "../shared/ui-contracts.js";
import { tKey } from "../client/i18n.js";
import {
  MAX_ENTRIES_PER_SECTION,
  MAX_KEEPALIVE_GROUP_ENTRIES,
  ORCH_INBOX_KIND,
  ORCH_INBOX_VERSION,
  isPureKeepaliveBatch,
  parseOrchestratorInbox,
} from "../client/inbox/parseInbox.js";
import {
  inboxRenderDataSchema,
  type InboxEntryData,
  type InboxRenderData,
} from "../client/inbox/schema.js";
import {
  createInboxTimelineTransformer,
  foldConsecutiveKeepaliveItems,
  isPureKeepaliveAckText,
  type TimelinePluginInboxItem,
} from "../client/inbox/transformer.js";

const stateSlots: unknown[] = [];
let stateCursor = 0;
const refSlots: Array<{ current: unknown }> = [];
let refCursor = 0;

function resetHookCursors(): void {
  stateCursor = 0;
  refCursor = 0;
}

function clearHooks(): void {
  stateSlots.length = 0;
  refSlots.length = 0;
  stateCursor = 0;
  refCursor = 0;
}

function renderStateful<T>(fn: () => T): T {
  resetHookCursors();
  return fn();
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

let activeLocale: "en" | "zh" = "en";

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
    useEffect: () => undefined,
  };
});

vi.mock("react-native", () => ({
  View: "View",
  Text: "Text",
  Pressable: "Pressable",
  ActivityIndicator: "ActivityIndicator",
  StyleSheet: {
    create: <T,>(styles: T) => styles,
  },
}));

vi.mock("@getpaseo/plugin/client", () => ({
  defineTranslations: (def: unknown) => ({
    ...(def as Record<string, unknown>),
    message: (key: string) => key,
  }),
  useTranslation: () => ({
    locale: activeLocale,
    t: (key: string, vars?: Record<string, string | number>) =>
      tKey(activeLocale, key, vars),
  }),
}));

import {
  ACTIVITY_PAGE_SIZE,
  ActivityView,
  filterActivityItems,
} from "../client/command-center/ActivityView.js";
import { InboxCard, summarizeInboxBatch } from "../client/inbox/InboxCard.js";
import { clearInboxNavigator, setInboxNavigator } from "../client/inbox/runtime.js";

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
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!node || typeof node !== "object") return "";
  if (Array.isArray(node)) return node.map(collectText).join(" ");
  const el = node as ElementNode;
  if (el.props && "children" in el.props) {
    return collectText(el.props.children);
  }
  return "";
}

function flattenStyle(style: unknown): Record<string, unknown> {
  if (!style) return {};
  if (Array.isArray(style)) {
    return style.reduce<Record<string, unknown>>(
      (acc, part) => ({ ...acc, ...flattenStyle(part) }),
      {},
    );
  }
  if (typeof style === "object") return style as Record<string, unknown>;
  return {};
}

const darkTheme: PluginTheme = {
  colors: {
    surface0: "#0b0d10",
    surface1: "#14181f",
    surface2: "#1d232c",
    border: "#2c3440",
    foreground: "#f0f4f8",
    foregroundMuted: "#8d99a6",
    accent: "#3b82f6",
    accentForeground: "#ffffff",
    statusSuccess: "#22c55e",
    statusWarning: "#f59e0b",
    statusDanger: "#ef4444",
  },
  fontSize: { sm: 12, base: 14, lg: 16 },
};

const lightTheme: PluginTheme = {
  colors: {
    surface0: "#f8fafc",
    surface1: "#ffffff",
    surface2: "#f1f5f9",
    border: "#cbd5e1",
    foreground: "#0f172a",
    foregroundMuted: "#64748b",
    accent: "#2563eb",
    accentForeground: "#ffffff",
    statusSuccess: "#16a34a",
    statusWarning: "#d97706",
    statusDanger: "#dc2626",
  },
  fontSize: { sm: 12, base: 14, lg: 16 },
};

function makeItem(overrides: Partial<ActivityTimelineItem> & { id: string }): ActivityTimelineItem {
  return {
    category: "event",
    severity: "info",
    timestamp: 1000,
    title: overrides.id,
    body: `body for ${overrides.id}`,
    ...overrides,
  };
}

function makeInboxEntry(overrides: Partial<InboxEntryData> = {}): InboxEntryData {
  return {
    seq: 1,
    kind: "progress",
    role: "architect",
    taskId: "t-1",
    leaseEpoch: 1,
    refs: [],
    text: "Default entry text",
    ...overrides,
  };
}

function makeInboxData(overrides: Partial<InboxRenderData> = {}): InboxRenderData {
  return {
    v: ORCH_INBOX_VERSION,
    parseFailed: false,
    batchId: "batch-1",
    batchSize: 1,
    runId: "run-abcdef123456",
    kernelEvents: [],
    memberReports: [],
    progressItems: [],
    progressCount: 0,
    hasDirective: false,
    complete: true,
    truncated: false,
    rawChars: 120,
    ...overrides,
  };
}

function makeInboxCardProps(
  data: InboxRenderData,
  options: { theme?: PluginTheme; compact?: boolean } = {},
) {
  return {
    theme: options.theme ?? darkTheme,
    host: { id: "host-1", label: "Host" },
    layout: { compact: options.compact ?? false, platform: "web" as const },
    agentId: "agent-captain",
    item: {
      type: "plugin" as const,
      kind: ORCH_INBOX_KIND,
      version: ORCH_INBOX_VERSION,
      data,
    },
    timestamp: new Date(2026, 0, 1, 9, 15, 30),
  } as never;
}

describe("ActivityView", () => {
  it("filters deterministically by segment and focused taskId (newest first)", () => {
    const items: ActivityTimelineItem[] = [
      makeItem({ id: "e1", category: "event", severity: "info", timestamp: 100, taskId: "t1" }),
      makeItem({ id: "n1", category: "note", severity: "info", timestamp: 200, noteKey: "spec", taskId: "t1" }),
      makeItem({ id: "w1", category: "log", severity: "warn", timestamp: 300, taskId: "t2" }),
      makeItem({ id: "err1", category: "log", severity: "error", timestamp: 250, taskId: "t1" }),
    ];

    expect(filterActivityItems(items, "all", null).map((i) => i.id)).toEqual([
      "w1",
      "err1",
      "n1",
      "e1",
    ]);
    expect(filterActivityItems(items, "notes", null).map((i) => i.id)).toEqual(["n1"]);
    expect(filterActivityItems(items, "errors", null).map((i) => i.id)).toEqual([
      "w1",
      "err1",
    ]);
    expect(filterActivityItems(items, "all", "t1").map((i) => i.id)).toEqual([
      "err1",
      "n1",
      "e1",
    ]);
    expect(filterActivityItems(items, "errors", "t1").map((i) => i.id)).toEqual(["err1"]);
    expect(filterActivityItems(items, "notes", "t2")).toEqual([]);
  });

  it("renders three-state filter pills, counts, and taskId focus chip with clear button", () => {
    clearHooks();
    activeLocale = "en";
    const onChangeFilter = vi.fn();
    const onClearTaskFocus = vi.fn();
    const items: ActivityTimelineItem[] = [
      makeItem({ id: "evt-1", category: "event", severity: "info", timestamp: 10, taskId: "t-9" }),
      makeItem({ id: "note-1", category: "note", severity: "info", timestamp: 20, noteKey: "plan", taskId: "t-9" }),
      makeItem({ id: "log-err", category: "log", severity: "error", timestamp: 30, taskId: "t-9" }),
      makeItem({ id: "other-err", category: "log", severity: "error", timestamp: 40, taskId: "t-2" }),
    ];

    const tree = renderStateful(() =>
      ActivityView({
        theme: darkTheme,
        compact: true,
        locale: "en",
        runId: "run-1",
        focusedTaskId: "t-9",
        filter: "all",
        items,
        onChangeFilter,
        onClearTaskFocus,
      }),
    );

    const allTab = findByTestId(tree, "orch-activity-filter-all")[0]!;
    const notesTab = findByTestId(tree, "orch-activity-filter-notes")[0]!;
    const errorsTab = findByTestId(tree, "orch-activity-filter-errors")[0]!;

    expect(allTab.props.accessibilityRole).toBe("tab");
    expect(allTab.props.accessibilityState).toEqual({ selected: true });
    expect(collectText(allTab)).toContain("3");

    expect(notesTab.props.accessibilityRole).toBe("tab");
    expect(notesTab.props.accessibilityState).toEqual({ selected: false });
    expect(collectText(notesTab)).toContain("1");

    expect(errorsTab.props.accessibilityRole).toBe("tab");
    expect(errorsTab.props.accessibilityState).toEqual({ selected: false });
    expect(collectText(errorsTab)).toContain("1");

    (notesTab.props.onPress as () => void)();
    (errorsTab.props.onPress as () => void)();
    expect(onChangeFilter).toHaveBeenNthCalledWith(1, "notes");
    expect(onChangeFilter).toHaveBeenNthCalledWith(2, "errors");

    const clearBtn = findByTestId(tree, "orch-activity-clear-focus-btn")[0]!;
    expect(clearBtn.props.accessibilityRole).toBe("button");
    expect(collectText(clearBtn)).toContain("t-9");
    (clearBtn.props.onPress as () => void)();
    expect(onClearTaskFocus).toHaveBeenCalledTimes(1);

    expect(findByTestId(tree, "orch-activity-item-other-err")).toHaveLength(0);
    expect(findByTestId(tree, "orch-activity-item-log-err")).toHaveLength(1);
    expect(flattenStyle(allTab.props.style).minHeight).toBe(44);
  });

  it("fetches note details lazily via onReadNote with loading, local cache, runId scoping, and error retry", async () => {
    clearHooks();
    activeLocale = "en";

    let resolveFirst!: (val: string | null) => void;
    const onReadNote = vi
      .fn<(key: string) => Promise<string | null>>()
      .mockImplementationOnce(
        () =>
          new Promise<string | null>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockRejectedValueOnce(new Error("RPC offline"))
      .mockResolvedValueOnce("recovered body");

    const noteItem = makeItem({
      id: "note-spec",
      category: "note",
      severity: "info",
      timestamp: 500,
      title: "Architecture Spec",
      body: "Architecture Spec",
      noteKey: "arch-spec",
    });

    const renderWithRun = (runId: string) =>
      renderStateful(() =>
        ActivityView({
          theme: lightTheme,
          compact: false,
          locale: "en",
          runId,
          focusedTaskId: null,
          filter: "notes",
          items: [noteItem],
          onChangeFilter: () => undefined,
          onClearTaskFocus: () => undefined,
          onReadNote,
        }),
      );

    // Collapsed initially: no fetch yet.
    const initial = renderWithRun("run-A");
    expect(onReadNote).not.toHaveBeenCalled();

    // First expand: transitions to loading state and invokes onReadNote on microtask.
    const itemEl = findByTestId(initial, "orch-activity-item-note-spec")[0]!;
    expect(itemEl.props.accessibilityRole).toBe("button");
    (itemEl.props.onPress as () => void)();
    await flushMicrotasks();

    const loadingTree = renderWithRun("run-A");
    expect(onReadNote).toHaveBeenCalledTimes(1);
    expect(onReadNote).toHaveBeenCalledWith("arch-spec");
    expect(findByTestId(loadingTree, "orch-activity-note-loading-note-spec")).toHaveLength(1);

    // Resolve fetch: caches and displays body.
    resolveFirst("Full spec content v2");
    await flushMicrotasks();

    const loadedTree = renderWithRun("run-A");
    const bodyEl = findByTestId(loadedTree, "orch-activity-note-body-note-spec")[0]!;
    expect(collectText(bodyEl)).toBe("Full spec content v2");

    // Collapse then re-expand: serves from local cache without re-fetching.
    (findByTestId(loadedTree, "orch-activity-item-note-spec")[0]!.props.onPress as () => void)();
    const collapsedAgain = renderWithRun("run-A");
    (findByTestId(collapsedAgain, "orch-activity-item-note-spec")[0]!.props.onPress as () => void)();
    const reexpanded = renderWithRun("run-A");
    expect(onReadNote).toHaveBeenCalledTimes(1);
    expect(collectText(findByTestId(reexpanded, "orch-activity-note-body-note-spec")[0]!)).toBe(
      "Full spec content v2",
    );

    // Switching runId resets expansion cleanly and scopes cache; failure renders error + retry.
    const runBInitial = renderWithRun("run-B");
    expect(findByTestId(runBInitial, "orch-activity-item-note-spec")[0]!.props.accessibilityState).toEqual({
      expanded: false,
    });
    expect(findByTestId(runBInitial, "orch-activity-note-body-note-spec")).toHaveLength(0);
    (findByTestId(runBInitial, "orch-activity-item-note-spec")[0]!.props.onPress as () => void)();
    await flushMicrotasks();

    expect(onReadNote).toHaveBeenCalledTimes(2);
    const errorTree = renderWithRun("run-B");
    const errEl = findByTestId(errorTree, "orch-activity-note-error-note-spec")[0]!;
    expect(collectText(errEl)).toContain("RPC offline");

    // F-01: retry button must NOT be nested inside orch-activity-item-{id}.
    const runBHeaderBtn = findByTestId(errorTree, "orch-activity-item-note-spec")[0]!;
    expect(findByTestId(runBHeaderBtn, "orch-activity-note-retry-note-spec")).toHaveLength(0);
    expect(runBHeaderBtn.props.accessibilityState).toEqual({ expanded: true });

    // Retry succeeds, keeps the item expanded, and updates body.
    const retryBtn = findByTestId(errorTree, "orch-activity-note-retry-note-spec")[0]!;
    (retryBtn.props.onPress as () => void)();
    await flushMicrotasks();

    const recoveredTree = renderWithRun("run-B");
    expect(onReadNote).toHaveBeenCalledTimes(3);
    expect(findByTestId(recoveredTree, "orch-activity-item-note-spec")[0]!.props.accessibilityState).toEqual({
      expanded: true,
    });
    expect(collectText(findByTestId(recoveredTree, "orch-activity-note-body-note-spec")[0]!)).toBe(
      "recovered body",
    );
  });

  it("handles note timestamp cache bust, sync throw recovery, and null response fallback (F-03)", async () => {
    clearHooks();
    activeLocale = "en";

    const onReadNote = vi
      .fn<(key: string) => Promise<string | null>>()
      .mockResolvedValueOnce("rev 1 body")
      .mockResolvedValueOnce("rev 2 body")
      .mockImplementationOnce(() => {
        throw new Error("sync boom");
      })
      .mockResolvedValueOnce("after sync throw")
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce("after null");

    const renderNote = (timestamp: number) =>
      renderStateful(() =>
        ActivityView({
          theme: lightTheme,
          compact: false,
          locale: "en",
          runId: "run-cache",
          focusedTaskId: null,
          filter: "notes",
          items: [
            makeItem({
              id: "note-rev",
              category: "note",
              severity: "info",
              timestamp,
              title: "Live Note",
              body: "initial preview",
              noteKey: "live-note",
            }),
          ],
          onChangeFilter: () => undefined,
          onClearTaskFocus: () => undefined,
          onReadNote,
        }),
      );

    // Revision 1 fetch caches under timestamp 100.
    const t1 = renderNote(100);
    (findByTestId(t1, "orch-activity-item-note-rev")[0]!.props.onPress as () => void)();
    await flushMicrotasks();
    expect(collectText(findByTestId(renderNote(100), "orch-activity-note-body-note-rev")[0]!)).toBe(
      "rev 1 body",
    );
    expect(onReadNote).toHaveBeenCalledTimes(1);

    // Newer revision timestamp 200 busts cache on next expand.
    (findByTestId(renderNote(200), "orch-activity-item-note-rev")[0]!.props.onPress as () => void)();
    (findByTestId(renderNote(200), "orch-activity-item-note-rev")[0]!.props.onPress as () => void)();
    await flushMicrotasks();
    expect(onReadNote).toHaveBeenCalledTimes(2);
    expect(collectText(findByTestId(renderNote(200), "orch-activity-note-body-note-rev")[0]!)).toBe(
      "rev 2 body",
    );

    // Sync throw at timestamp 300 routes into error state, clears loading, and retry succeeds.
    (findByTestId(renderNote(300), "orch-activity-item-note-rev")[0]!.props.onPress as () => void)();
    (findByTestId(renderNote(300), "orch-activity-item-note-rev")[0]!.props.onPress as () => void)();
    await flushMicrotasks();
    const throwTree = renderNote(300);
    expect(onReadNote).toHaveBeenCalledTimes(3);
    expect(findByTestId(throwTree, "orch-activity-note-loading-note-rev")).toHaveLength(0);
    expect(collectText(findByTestId(throwTree, "orch-activity-note-error-note-rev")[0]!)).toContain(
      "sync boom",
    );
    (findByTestId(throwTree, "orch-activity-note-retry-note-rev")[0]!.props.onPress as () => void)();
    await flushMicrotasks();
    expect(onReadNote).toHaveBeenCalledTimes(4);
    expect(collectText(findByTestId(renderNote(300), "orch-activity-note-body-note-rev")[0]!)).toBe(
      "after sync throw",
    );

    // Null response at timestamp 400 keeps item.body and does NOT cache "".
    (findByTestId(renderNote(400), "orch-activity-item-note-rev")[0]!.props.onPress as () => void)();
    (findByTestId(renderNote(400), "orch-activity-item-note-rev")[0]!.props.onPress as () => void)();
    await flushMicrotasks();
    expect(onReadNote).toHaveBeenCalledTimes(5);
    expect(collectText(findByTestId(renderNote(400), "orch-activity-note-body-note-rev")[0]!)).toBe(
      "initial preview",
    );

    // Re-expanding retries fetch because null was not cached.
    (findByTestId(renderNote(400), "orch-activity-item-note-rev")[0]!.props.onPress as () => void)();
    (findByTestId(renderNote(400), "orch-activity-item-note-rev")[0]!.props.onPress as () => void)();
    await flushMicrotasks();
    expect(onReadNote).toHaveBeenCalledTimes(6);
    expect(collectText(findByTestId(renderNote(400), "orch-activity-note-body-note-rev")[0]!)).toBe(
      "after null",
    );
  });

  it("paginates at 100 items by default, loads earlier batches, and resets on filter change", () => {
    clearHooks();
    activeLocale = "en";
    const items: ActivityTimelineItem[] = Array.from({ length: 150 }, (_, idx) =>
      makeItem({
        id: `evt-${idx}`,
        timestamp: 1000 + idx,
        severity: idx % 2 === 0 ? "info" : "error",
      }),
    );

    const renderPage = (filter: "all" | "notes" | "errors") =>
      renderStateful(() =>
        ActivityView({
          theme: darkTheme,
          compact: false,
          locale: "en",
          runId: "run-page",
          focusedTaskId: null,
          filter,
          items,
          onChangeFilter: () => undefined,
          onClearTaskFocus: () => undefined,
        }),
      );

    expect(ACTIVITY_PAGE_SIZE).toBe(100);
    const page1 = renderPage("all");
    const page1Items = collectElements(
      page1,
      (el) => typeof el.props.testID === "string" && el.props.testID.startsWith("orch-activity-item-"),
    );
    expect(page1Items).toHaveLength(100);
    // Newest first: evt-149 is first.
    expect(page1Items[0]!.props.testID).toBe("orch-activity-item-evt-149");
    const loadBtn = findByTestId(page1, "orch-activity-load-earlier-btn")[0]!;
    expect(loadBtn.props.accessibilityRole).toBe("button");
    expect(collectText(loadBtn)).toContain("+50");

    // Load earlier reveals remaining 50 items and removes the button.
    (loadBtn.props.onPress as () => void)();
    const page2 = renderPage("all");
    const page2Items = collectElements(
      page2,
      (el) => typeof el.props.testID === "string" && el.props.testID.startsWith("orch-activity-item-"),
    );
    expect(page2Items).toHaveLength(150);
    expect(findByTestId(page2, "orch-activity-load-earlier-btn")).toHaveLength(0);

    // Filter switch renders cleanly (errors subset has 75 items < 100).
    const errorPage = renderPage("errors");
    const errorItems = collectElements(
      errorPage,
      (el) => typeof el.props.testID === "string" && el.props.testID.startsWith("orch-activity-item-"),
    );
    expect(errorItems).toHaveLength(75);
    expect(findByTestId(errorPage, "orch-activity-load-earlier-btn")).toHaveLength(0);

    // F-04: round-tripping all (150) -> errors -> all must reset back to 100.
    const roundTripAll = renderPage("all");
    const roundTripItems = collectElements(
      roundTripAll,
      (el) => typeof el.props.testID === "string" && el.props.testID.startsWith("orch-activity-item-"),
    );
    expect(roundTripItems).toHaveLength(100);
    expect(findByTestId(roundTripAll, "orch-activity-load-earlier-btn")).toHaveLength(1);
  });

  it("applies light and dark theme tokens and expands item details", () => {
    clearHooks();
    activeLocale = "zh";
    const items: ActivityTimelineItem[] = [
      makeItem({
        id: "log-1",
        category: "log",
        severity: "warn",
        timestamp: 2000,
        title: "rpc:retry",
        body: "Retrying request",
        details: { attempt: 2, code: "TIMEOUT" },
      }),
    ];

    const darkTree = renderStateful(() =>
      ActivityView({
        theme: darkTheme,
        compact: false,
        locale: "zh",
        runId: "run-1",
        focusedTaskId: null,
        filter: "all",
        items,
        onChangeFilter: () => undefined,
        onClearTaskFocus: () => undefined,
      }),
    );
    const darkCard = findByTestId(darkTree, "orch-activity-card-log-1")[0]!;
    expect(flattenStyle(darkCard.props.style)).toMatchObject({
      backgroundColor: darkTheme.colors.surface1,
      borderColor: darkTheme.colors.statusWarning,
    });
    const darkItem = findByTestId(darkTree, "orch-activity-item-log-1")[0]!;

    (darkItem.props.onPress as () => void)();
    const expanded = renderStateful(() =>
      ActivityView({
        theme: lightTheme,
        compact: true,
        locale: "zh",
        runId: "run-1",
        focusedTaskId: null,
        filter: "all",
        items,
        onChangeFilter: () => undefined,
        onClearTaskFocus: () => undefined,
      }),
    );
    const lightCard = findByTestId(expanded, "orch-activity-card-log-1")[0]!;
    expect(flattenStyle(lightCard.props.style)).toMatchObject({
      backgroundColor: lightTheme.colors.surface1,
    });
    const lightItem = findByTestId(expanded, "orch-activity-item-log-1")[0]!;
    // F-01: details JSON panel must be a sibling outside orch-activity-item-{id}.
    expect(findByTestId(lightItem, "orch-activity-item-details-log-1")).toHaveLength(0);
    const detailsEl = findByTestId(expanded, "orch-activity-item-details-log-1")[0]!;
    expect(collectText(detailsEl)).toContain('"attempt": 2');
    expect(collectText(detailsEl)).toContain('"code": "TIMEOUT"');
  });

  it("renders localized empty state when no items match", () => {
    clearHooks();
    const tree = renderStateful(() =>
      ActivityView({
        theme: lightTheme,
        compact: true,
        locale: "en",
        runId: "run-1",
        focusedTaskId: null,
        filter: "notes",
        items: [],
        onChangeFilter: () => undefined,
        onClearTaskFocus: () => undefined,
      }),
    );
    expect(findByTestId(tree, "orch-activity-empty")).toHaveLength(1);
    expect(collectText(tree)).toContain(tKey("en", "activity.emptyTitle"));
  });
});

describe("InboxCard & summarizeInboxBatch", () => {
  it("detects single real member source vs mixed/system sources and classifies categories", () => {
    const single = summarizeInboxBatch(
      makeInboxData({
        memberReports: [
          makeInboxEntry({
            role: "architect",
            kind: "done",
            text: "  Schema   frozen\nsecond line ignored",
          }),
          makeInboxEntry({
            role: "Architect",
            kind: "question",
            text: "Confirm API version?",
          }),
        ],
        progressItems: [
          makeInboxEntry({
            role: "architect",
            kind: "progress",
            text: "Updating docs",
          }),
        ],
      }),
    );
    expect(single.itemCount).toBe(3);
    expect(single.singleSourceRole).toBe("architect");
    expect(single.singleSourceHeadline).toBe("Schema frozen");
    expect(single.countsByCategory).toEqual({
      done: 1,
      blocked: 0,
      question: 1,
      system: 1,
    });

    const mixed = summarizeInboxBatch(
      makeInboxData({
        kernelEvents: [
          makeInboxEntry({ role: "kernel", kind: "blocker", text: "Merge conflict" }),
        ],
        memberReports: [
          makeInboxEntry({ role: "engineer-1", kind: "done", text: "Patch ready" }),
          makeInboxEntry({ role: "reviewer", kind: "approval", text: "Needs sign-off" }),
        ],
      }),
    );
    expect(mixed.singleSourceRole).toBeNull();
    expect(mixed.singleSourceHeadline).toBeNull();
    expect(mixed.countsByCategory).toEqual({
      done: 1,
      blocked: 1,
      question: 1,
      system: 0,
    });

    const captainOnly = summarizeInboxBatch(
      makeInboxData({
        memberReports: [makeInboxEntry({ role: "captain", kind: "progress", text: "tick" })],
      }),
    );
    expect(captainOnly.singleSourceRole).toBeNull();

    const longHeadline = summarizeInboxBatch(
      makeInboxData({
        memberReports: [makeInboxEntry({ role: "qa-1", kind: "progress", text: "A".repeat(120) })],
      }),
    );
    expect(longHeadline.singleSourceRole).toBe("qa-1");
    expect(longHeadline.singleSourceHeadline?.length).toBe(80);
    expect(longHeadline.singleSourceHeadline?.endsWith("…")).toBe(true);

    const failed = summarizeInboxBatch(
      makeInboxData({
        parseFailed: true,
        memberReports: [makeInboxEntry({ role: "architect", kind: "done", text: "ok" })],
      }),
    );
    expect(failed.singleSourceRole).toBeNull();
  });

  it("renders single-source role badge & single-line headline while collapsed, and toggles via orch-inbox-card-{batchId}", () => {
    clearHooks();
    activeLocale = "en";
    const data = makeInboxData({
      batchId: "b-arch-7",
      batchSize: 1,
      memberReports: [
        makeInboxEntry({
          role: "architect",
          kind: "done",
          text: "Frozen UI contracts ready for slice C",
        }),
      ],
    });

    const collapsed = renderStateful(() => InboxCard(makeInboxCardProps(data, { theme: darkTheme })));
    const cardBtn = findByTestId(collapsed, "orch-inbox-card-b-arch-7")[0]!;
    expect(cardBtn.props.accessibilityRole).toBe("button");
    expect(cardBtn.props.accessibilityState).toEqual({ expanded: false });
    expect(String(cardBtn.props.accessibilityLabel)).toContain("architect");

    const badge = findByTestId(collapsed, "orch-inbox-role-badge-architect")[0]!;
    expect(collectText(badge)).toContain("architect");

    const headline = findByTestId(collapsed, "orch-inbox-single-headline")[0]!;
    expect(headline.props.numberOfLines).toBe(1);
    expect(collectText(headline)).toBe("Frozen UI contracts ready for slice C");

    expect(findByTestId(collapsed, "orch-inbox-mixed-badge")).toHaveLength(0);
    expect(findByTestId(collapsed, "orch-inbox-count-done")).toHaveLength(0);

    // Expand via orch-inbox-card-{batchId}
    (cardBtn.props.onPress as () => void)();
    const expanded = renderStateful(() => InboxCard(makeInboxCardProps(data, { theme: darkTheme })));
    expect(findByTestId(expanded, "orch-inbox-card-b-arch-7")[0]!.props.accessibilityState).toEqual({
      expanded: true,
    });
    expect(findByTestId(expanded, "orch-inbox-single-headline")).toHaveLength(0);
    expect(findByTestId(expanded, "inbox-entry-reports-0")).toHaveLength(1);

    // Collapse back cleanly.
    (findByTestId(expanded, "orch-inbox-card-b-arch-7")[0]!.props.onPress as () => void)();
    const recollapsed = renderStateful(() => InboxCard(makeInboxCardProps(data, { theme: darkTheme })));
    expect(findByTestId(recollapsed, "orch-inbox-card-b-arch-7")[0]!.props.accessibilityState).toEqual({
      expanded: false,
    });
  });

  it("renders mixed-source count chips (done/blocked/question/system) and distinct role colors", () => {
    clearHooks();
    activeLocale = "zh";
    const mixedData = makeInboxData({
      batchId: "b-mix-1",
      kernelEvents: [
        makeInboxEntry({ role: "kernel", kind: "notice", text: "Heartbeat tick" }),
      ],
      memberReports: [
        makeInboxEntry({ role: "engineer-1", kind: "done", text: "Build green" }),
        makeInboxEntry({ role: "engineer-2", kind: "blocker", text: "Missing fixture" }),
        makeInboxEntry({ role: "reviewer", kind: "question", text: "Confirm scope?" }),
      ],
    });

    const tree = renderStateful(() =>
      InboxCard(makeInboxCardProps(mixedData, { theme: lightTheme, compact: true })),
    );
    expect(findByTestId(tree, "orch-inbox-card-b-mix-1")).toHaveLength(1);
    expect(findByTestId(tree, "orch-inbox-mixed-badge")).toHaveLength(1);
    expect(collectText(findByTestId(tree, "orch-inbox-mixed-badge")[0]!)).toContain("4");
    expect(findByTestId(tree, "orch-inbox-count-done")).toHaveLength(1);
    expect(findByTestId(tree, "orch-inbox-count-blocked")).toHaveLength(1);
    expect(findByTestId(tree, "orch-inbox-count-question")).toHaveLength(1);
    expect(findByTestId(tree, "orch-inbox-count-system")).toHaveLength(1);
    expect(findByTestId(tree, "orch-inbox-role-badge-engineer-1")).toHaveLength(0);

    // Role tone differentiation: reviewer uses statusWarning, integrator uses statusSuccess.
    clearHooks();
    const reviewerTree = renderStateful(() =>
      InboxCard(
        makeInboxCardProps(
          makeInboxData({
            batchId: "b-rev",
            memberReports: [makeInboxEntry({ role: "reviewer", kind: "done", text: "LGTM" })],
          }),
          { theme: lightTheme },
        ),
      ),
    );
    expect(
      flattenStyle(findByTestId(reviewerTree, "orch-inbox-role-badge-reviewer")[0]!.props.style)
        .borderColor,
    ).toBe(lightTheme.colors.statusWarning);

    clearHooks();
    const integratorTree = renderStateful(() =>
      InboxCard(
        makeInboxCardProps(
          makeInboxData({
            batchId: "b-int",
            memberReports: [makeInboxEntry({ role: "integrator", kind: "merged", text: "Merged" })],
          }),
          { theme: lightTheme },
        ),
      ),
    );
    expect(
      flattenStyle(findByTestId(integratorTree, "orch-inbox-role-badge-integrator")[0]!.props.style)
        .borderColor,
    ).toBe(lightTheme.colors.statusSuccess);
  });

  it("falls back deterministically when batchId is null", () => {
    clearHooks();
    const tree = renderStateful(() =>
      InboxCard(makeInboxCardProps(makeInboxData({ batchId: null, runId: null }))),
    );
    expect(findByTestId(tree, "orch-inbox-card-unknown")).toHaveLength(1);
  });

  it("exposes only one accessibilityRole='button' on collapsed header and hides legacy toggle from a11y (F-02)", () => {
    clearHooks();
    activeLocale = "en";
    const data = makeInboxData({
      batchId: "b-a11y-1",
      memberReports: [
        makeInboxEntry({ role: "architect", kind: "done", text: "Single interactive button" }),
      ],
    });
    const tree = renderStateful(() => InboxCard(makeInboxCardProps(data, { theme: darkTheme })));
    const buttons = collectElements(tree, (el) => el.props.accessibilityRole === "button");
    expect(buttons).toHaveLength(1);
    expect(buttons[0]!.props.testID).toBe("orch-inbox-card-b-a11y-1");

    const legacyToggle = findByTestId(tree, "inbox-card-toggle")[0]!;
    expect(legacyToggle.props.accessibilityRole).toBeUndefined();
    expect(legacyToggle.props.accessibilityLabel).toBeUndefined();
    expect(legacyToggle.props.accessible).toBe(false);
    expect(legacyToggle.props.importantForAccessibility).toBe("no");
    expect(legacyToggle.props.pointerEvents).toBe("none");
    expect(legacyToggle.props.disabled).toBe(true);
  });

  it("guards singleSourceRole on incomplete/dropped batches, trims headlines before split, and classifies server notices (F-05)", () => {
    // Incomplete batch -> singleSourceRole must be null.
    const incomplete = summarizeInboxBatch(
      makeInboxData({
        complete: false,
        batchSize: 1,
        memberReports: [makeInboxEntry({ role: "architect", kind: "done", text: "partial" })],
      }),
    );
    expect(incomplete.singleSourceRole).toBeNull();

    // Dropped entries (batchSize > rawEntries.length) -> singleSourceRole must be null.
    const droppedBatch = summarizeInboxBatch(
      makeInboxData({
        complete: true,
        batchSize: 3,
        memberReports: [makeInboxEntry({ role: "architect", kind: "done", text: "only 1 of 3" })],
      }),
    );
    expect(droppedBatch.singleSourceRole).toBeNull();

    // Dropped progress items (progressCount > progressItems.length) -> singleSourceRole must be null.
    const droppedProgress = summarizeInboxBatch(
      makeInboxData({
        complete: true,
        batchSize: 1,
        progressCount: 5,
        progressItems: [makeInboxEntry({ role: "architect", kind: "progress", text: "1 of 5" })],
      }),
    );
    expect(droppedProgress.singleSourceRole).toBeNull();

    // Text-only truncation with all entries present still allows singleSourceRole.
    const textTruncated = summarizeInboxBatch(
      makeInboxData({
        complete: true,
        truncated: true,
        batchSize: 1,
        progressCount: 0,
        memberReports: [
          makeInboxEntry({ role: "architect", kind: "done", text: "\n  Schema frozen\nsecond line" }),
        ],
      }),
    );
    expect(textTruncated.singleSourceRole).toBe("architect");
    expect(textTruncated.singleSourceHeadline).toBe("Schema frozen");

    // Blank first report falls back to next non-empty progress item headline.
    const fallbackHeadline = summarizeInboxBatch(
      makeInboxData({
        complete: true,
        batchSize: 2,
        progressCount: 1,
        memberReports: [makeInboxEntry({ role: "engineer-1", kind: "progress", text: "  \n  " })],
        progressItems: [makeInboxEntry({ role: "engineer-1", kind: "progress", text: "\nReady for review" })],
      }),
    );
    expect(fallbackHeadline.singleSourceRole).toBe("engineer-1");
    expect(fallbackHeadline.singleSourceHeadline).toBe("Ready for review");

    // Real server notice kinds classification.
    const serverNotices = summarizeInboxBatch(
      makeInboxData({
        batchSize: 5,
        kernelEvents: [
          makeInboxEntry({ role: "kernel", kind: "merge_succeeded", text: "ok" }),
          makeInboxEntry({ role: "kernel", kind: "merge_delivered", text: "ok" }),
          makeInboxEntry({ role: "kernel", kind: "host_offline", text: "host down" }),
          makeInboxEntry({ role: "kernel", kind: "member_offline", text: "member down" }),
          makeInboxEntry({ role: "kernel", kind: "task_escalated", text: "escalated" }),
        ],
      }),
    );
    expect(serverNotices.countsByCategory).toEqual({
      done: 2,
      blocked: 3,
      question: 0,
      system: 0,
    });
  });

  it("adds compact touch height and accessibilityLabel to InboxCard footer buttons (F-06)", () => {
    setInboxNavigator({
      canOpen: true,
      canOpenRun: true,
      canOpenBoard: true,
      openRun: () => true,
      openBoard: async () => true,
    });
    try {
      clearHooks();
      activeLocale = "en";
      const data = makeInboxData({
        batchId: "b-footer",
        runId: "run-footer-1",
        memberReports: [makeInboxEntry({ role: "architect", kind: "done", text: "done" })],
      });

      const compactCollapsed = renderStateful(() =>
        InboxCard(makeInboxCardProps(data, { theme: darkTheme, compact: true })),
      );
      (findByTestId(compactCollapsed, "orch-inbox-card-b-footer")[0]!.props.onPress as () => void)();
      const compactExpanded = renderStateful(() =>
        InboxCard(makeInboxCardProps(data, { theme: darkTheme, compact: true })),
      );

      const openRunBtn = findByTestId(compactExpanded, "inbox-open-run")[0]!;
      const openBoardBtn = findByTestId(compactExpanded, "inbox-open-board")[0]!;
      expect(flattenStyle(openRunBtn.props.style)).toMatchObject({
        minHeight: 44,
        justifyContent: "center",
      });
      expect(openRunBtn.props.accessibilityLabel).toBe(tKey("en", "inbox.open"));
      expect(flattenStyle(openBoardBtn.props.style)).toMatchObject({
        minHeight: 44,
        justifyContent: "center",
      });
      expect(openBoardBtn.props.accessibilityLabel).toBe(tKey("en", "panel.board"));

      const comfortExpanded = renderStateful(() =>
        InboxCard(makeInboxCardProps(data, { theme: darkTheme, compact: false })),
      );
      expect(flattenStyle(findByTestId(comfortExpanded, "inbox-open-run")[0]!.props.style)).toMatchObject({
        minHeight: 36,
      });
    } finally {
      clearInboxNavigator();
    }
  });
});

describe("v1.1 keepalive inbox parsing, folding & UI", () => {
  const ts1 = new Date(2026, 11, 29, 12, 0, 0).getTime();
  const ts2 = new Date(2026, 11, 29, 12, 3, 30).getTime();
  const ts3 = new Date(2026, 11, 29, 12, 7, 0).getTime();

  function makeKeepaliveXml(options: {
    batchId: string;
    runId?: string;
    actionRequired?: string;
    elapsedMs?: number;
    diffLines?: number;
    diffBytes?: number;
    activeLeases?: number;
    timestampMs?: number;
    progressText?: string;
    kernelEventText?: string;
    memberReportText?: string;
    childHeartbeat?: boolean;
  }): string {
    const attrs = [
      `batch_id="${options.batchId}"`,
      `run_id="${options.runId ?? "run-ka-1"}"`,
      `kind="keepalive"`,
      `action_required="${options.actionRequired ?? "false"}"`,
    ];
    if (!options.childHeartbeat) {
      if (options.elapsedMs !== undefined) attrs.push(`elapsed_ms="${options.elapsedMs}"`);
      if (options.diffLines !== undefined) attrs.push(`diff_lines="${options.diffLines}"`);
      if (options.diffBytes !== undefined) attrs.push(`diff_bytes="${options.diffBytes}"`);
      if (options.activeLeases !== undefined) attrs.push(`active_leases="${options.activeLeases}"`);
      if (options.timestampMs !== undefined) attrs.push(`timestamp_ms="${options.timestampMs}"`);
    }
    const parts: string[] = [`<orchestrator_inbox ${attrs.join(" ")}>`];
    if (options.childHeartbeat) {
      parts.push(
        `  <heartbeat elapsed_ms="${options.elapsedMs ?? 0}" diff_lines="${options.diffLines ?? 0}" diff_bytes="${options.diffBytes ?? 0}" active_leases="${options.activeLeases ?? 1}" ts="${options.timestampMs ?? ts1}" />`,
      );
    }
    if (options.kernelEventText) {
      parts.push(
        `  <kernel_events><event seq="1" kind="task_done" role="kernel">${options.kernelEventText}</event></kernel_events>`,
      );
    }
    if (options.memberReportText) {
      parts.push(
        `  <member_reports><report seq="2" kind="blocker" role="engineer-1">${options.memberReportText}</report></member_reports>`,
      );
    }
    if (options.progressText) {
      parts.push(
        `  <progress_summary count="1"><item seq="3" kind="progress" role="engineer-1">${options.progressText}</item></progress_summary>`,
      );
    }
    parts.push("  <handling_directive>Reply ACK only when no anomalies.</handling_directive>");
    parts.push("</orchestrator_inbox>");
    return parts.join("\n");
  }

  it("parses keepalive kind, action_required=false, and metadata without leaking raw XML", () => {
    const parsed = parseOrchestratorInbox(
      makeKeepaliveXml({
        batchId: "ka-1",
        elapsedMs: 210_000,
        diffLines: 42,
        diffBytes: 1536,
        activeLeases: 2,
        timestampMs: ts1,
        progressText: "Building parser module",
      }),
    )!;
    expect(parsed.inboxKind).toBe("keepalive");
    expect(parsed.actionRequired).toBe(false);
    expect(parsed.complete).toBe(true);
    expect(parsed.keepaliveMeta).toEqual({
      elapsedMs: 210_000,
      diffLines: 42,
      diffBytes: 1536,
      activeLeases: 2,
      timestampMs: ts1,
    });
    expect(isPureKeepaliveBatch(parsed)).toBe(true);
    expect(JSON.stringify(parsed)).not.toContain("<orchestrator_inbox");

    // Child <heartbeat .../> tag fallback metadata
    const childParsed = parseOrchestratorInbox(
      makeKeepaliveXml({
        batchId: "ka-hb",
        childHeartbeat: true,
        elapsedMs: 180_000,
        diffLines: 10,
        diffBytes: 512,
        activeLeases: 1,
        timestampMs: ts2,
      }),
    )!;
    expect(childParsed.keepaliveMeta).toEqual({
      elapsedMs: 180_000,
      diffLines: 10,
      diffBytes: 512,
      activeLeases: 1,
      timestampMs: ts2,
    });

    // Guardrails: action_required="true" or non-empty kernelEvents / memberReports must NOT be pure keepalive
    expect(
      isPureKeepaliveBatch(
        parseOrchestratorInbox(
          makeKeepaliveXml({ batchId: "ka-act", actionRequired: "true" }),
        )!,
      ),
    ).toBe(false);
    expect(
      isPureKeepaliveBatch(
        parseOrchestratorInbox(
          makeKeepaliveXml({ batchId: "ka-ev", kernelEventText: "Task done" }),
        )!,
      ),
    ).toBe(false);
    expect(
      isPureKeepaliveBatch(
        parseOrchestratorInbox(
          makeKeepaliveXml({ batchId: "ka-rep", memberReportText: "Blocked!" }),
        )!,
      ),
    ).toBe(false);

    // Normal batches keep fail-safe defaults
    const normal = parseOrchestratorInbox(
      '<orchestrator_inbox batch_id="norm-1" run_id="run-1"><member_reports><report seq="1" kind="done" role="engineer-1">ok</report></member_reports></orchestrator_inbox>',
    )!;
    expect(normal.inboxKind).toBe("batch");
    expect(normal.actionRequired).toBe(true);
    expect(normal.keepaliveMeta).toBeNull();
    expect(isPureKeepaliveBatch(normal)).toBe(false);
  });

  it("classifies pure ACK assistant replies strictly", () => {
    expect(isPureKeepaliveAckText("ACK")).toBe(true);
    expect(isPureKeepaliveAckText("  ack. ")).toBe(true);
    expect(isPureKeepaliveAckText("ACK - no action required.")).toBe(true);
    expect(isPureKeepaliveAckText("OK, acknowledged")).toBe(true);

    expect(isPureKeepaliveAckText("")).toBe(false);
    expect(isPureKeepaliveAckText("ACK\nChecked orch_status and found a blocker")).toBe(false);
    expect(isPureKeepaliveAckText("Need user approval before merging")).toBe(false);
    expect(isPureKeepaliveAckText("ACK, but engineer-1 failed tests")).toBe(false);
  });

  it("folds consecutive pure keepalive batches and trailing ACKs while preserving barriers", () => {
    const timeline = [
      // Standalone ACK before any keepalive must stay untouched
      { type: "assistant_message", id: "ack-solo", text: "ACK", timestamp: ts1 - 5000 },
      {
        type: "user_message",
        text: makeKeepaliveXml({
          batchId: "ka-1",
          elapsedMs: 180_000,
          diffLines: 12,
          diffBytes: 400,
          timestampMs: ts1,
          progressText: "Step 1",
        }),
        timestamp: ts1,
      },
      { type: "assistant_message", id: "ack-1", text: "ACK", timestamp: ts1 + 1000 },
      {
        type: "user_message",
        text: makeKeepaliveXml({
          batchId: "ka-2",
          elapsedMs: 390_000,
          diffLines: 30,
          diffBytes: 1200,
          timestampMs: ts2,
          progressText: "Step 2",
        }),
        timestamp: ts2,
      },
      { type: "assistant_message", id: "ack-2", text: "ACK - no action needed", timestamp: ts2 + 1000 },
      {
        type: "user_message",
        text: makeKeepaliveXml({
          batchId: "ka-3",
          elapsedMs: 600_000,
          diffLines: 55,
          diffBytes: 2048,
          timestampMs: ts3,
          progressText: "Step 3",
        }),
        timestamp: ts3,
      },
      { type: "assistant_message", id: "ack-3", text: "ACK", timestamp: ts3 + 500 },
      // Substantive message breaks the group
      { type: "assistant_message", id: "real-1", text: "Review completed, ready to merge." },
      // Actionable keepalive (with kernelEvent) breaks/never folds as pure keepalive
      {
        type: "user_message",
        text: makeKeepaliveXml({
          batchId: "ka-alert",
          kernelEventText: "task_done t-9",
          timestampMs: ts3 + 10_000,
        }),
      },
      // Different runId starts a separate group
      {
        type: "user_message",
        text: makeKeepaliveXml({
          batchId: "ka-other-a",
          runId: "run-ka-2",
          timestampMs: ts3 + 20_000,
        }),
      },
      {
        type: "user_message",
        text: makeKeepaliveXml({
          batchId: "ka-other-b",
          runId: "run-ka-3",
          timestampMs: ts3 + 30_000,
        }),
      },
    ];

    const folded = foldConsecutiveKeepaliveItems(timeline);
    expect(folded).toHaveLength(6);
    expect((folded[0] as { id?: string }).id).toBe("ack-solo");

    const group = folded[1] as TimelinePluginInboxItem;
    expect(group.type).toBe("plugin");
    expect(group.kind).toBe(ORCH_INBOX_KIND);
    expect(group.version).toBe(ORCH_INBOX_VERSION);
    expect(group.id).toBe("orch-inbox:keepalive-group:ka-1");
    expect(group.data.keepaliveCount).toBe(3);
    expect(group.data.keepaliveAckCount).toBe(3);
    expect(group.data.keepaliveLatestAt).toBe(ts3 + 500);
    expect(group.data.keepaliveSummary).toBe("Step 3");
    expect(group.data.keepaliveMeta).toEqual({
      elapsedMs: 600_000,
      diffLines: 55,
      diffBytes: 2048,
      activeLeases: null,
      timestampMs: ts3,
    });
    expect(group.data.keepaliveEntries).toHaveLength(3);
    expect(group.data.keepaliveEntries!.map((e) => e.acked)).toEqual([true, true, true]);
    expect(inboxRenderDataSchema.safeParse(group.data).success).toBe(true);

    // Non-ACK assistant message preserved
    expect((folded[2] as { id?: string }).id).toBe("real-1");
    // Actionable keepalive kept intact as non-pure inbox item
    const alertItem = folded[3] as TimelinePluginInboxItem;
    expect(alertItem.type).toBe("plugin");
    expect(isPureKeepaliveBatch(alertItem.data)).toBe(false);
    expect(alertItem.data.kernelEvents).toHaveLength(1);
    // Different runIds stayed separate
    expect((folded[4] as TimelinePluginInboxItem).data.runId).toBe("run-ka-2");
    expect((folded[5] as TimelinePluginInboxItem).data.runId).toBe("run-ka-3");
  });

  it("caps collapsed keepaliveEntries at MAX_KEEPALIVE_GROUP_ENTRIES while keeping latest items", () => {
    const total = MAX_KEEPALIVE_GROUP_ENTRIES + 5;
    const timeline = Array.from({ length: total }, (_, idx) => ({
      type: "user_message" as const,
      text: makeKeepaliveXml({
        batchId: `ka-${idx}`,
        timestampMs: ts1 + idx * 1000,
        progressText: `tick-${idx}`,
      }),
    }));
    const folded = foldConsecutiveKeepaliveItems(timeline);
    expect(folded).toHaveLength(1);
    const group = folded[0] as TimelinePluginInboxItem;
    expect(group.data.keepaliveCount).toBe(total);
    expect(group.data.truncated).toBe(true);
    expect(group.data.keepaliveEntries).toHaveLength(MAX_KEEPALIVE_GROUP_ENTRIES);
    expect(group.data.keepaliveEntries!.at(-1)!.batchId).toBe(`ka-${total - 1}`);
    expect(inboxRenderDataSchema.safeParse(group.data).success).toBe(true);
  });

  it("renders folded keepalive batch as a thin gray expandable status bar in en and zh", () => {
    const transformer = createInboxTimelineTransformer();
    const transformed = transformer.transform({
      item: {
        type: "user_message",
        text: makeKeepaliveXml({
          batchId: "ka-single",
          elapsedMs: 252_000,
          diffLines: 18,
          diffBytes: 4096,
          timestampMs: ts2,
        }),
      },
      phase: "complete",
    }) as { items: TimelinePluginInboxItem[] };
    expect(inboxRenderDataSchema.safeParse(transformed.items[0]!.data).success).toBe(true);

    // Fold 3 keepalives + ACKs
    const [grouped] = foldConsecutiveKeepaliveItems([
      transformed.items[0]!,
      { type: "assistant_message", text: "ACK", timestamp: ts2 + 500 },
      {
        type: "user_message",
        text: makeKeepaliveXml({
          batchId: "ka-2",
          elapsedMs: 420_000,
          diffLines: 24,
          diffBytes: 8192,
          timestampMs: ts3,
          progressText: "Waiting on test suite",
        }),
      },
      { type: "assistant_message", text: "ACK", timestamp: ts3 + 500 },
      {
        type: "user_message",
        text: makeKeepaliveXml({
          batchId: "ka-3",
          elapsedMs: 600_000,
          diffLines: 36,
          diffBytes: 12288,
          timestampMs: ts3 + 1000,
        }),
      },
    ]) as [TimelinePluginInboxItem];

    // English collapsed bar
    clearHooks();
    activeLocale = "en";
    const enCollapsed = renderStateful(() =>
      InboxCard(makeInboxCardProps(grouped.data, { theme: darkTheme, compact: false })),
    );
    const bar = findByTestId(enCollapsed, "orch-inbox-keepalive-bar")[0]!;
    expect(collectText(bar)).toBe(tKey("en", "inbox.keepaliveBar", { count: 3 }));
    expect(findByTestId(enCollapsed, "orch-inbox-keepalive-ack-badge")).toHaveLength(1);
    expect(findByTestId(enCollapsed, "orch-inbox-keepalive-details")).toHaveLength(0);
    expect(collectElements(enCollapsed, (el) => el.props.accessibilityRole === "button")).toHaveLength(1);
    // Ensure thin gray styling uses muted theme tokens
    expect(flattenStyle(bar.props.style).color).toBe(darkTheme.colors.foregroundMuted);

    // Click to expand raw structured entries (no raw XML)
    const toggleBtn = findByTestId(enCollapsed, "orch-inbox-card-ka-single")[0]!;
    (toggleBtn.props.onPress as () => void)();
    const enExpanded = renderStateful(() =>
      InboxCard(makeInboxCardProps(grouped.data, { theme: darkTheme, compact: false })),
    );
    const details = findByTestId(enExpanded, "orch-inbox-keepalive-details")[0]!;
    expect(findByTestId(details, "orch-inbox-keepalive-entry-0")).toHaveLength(1);
    expect(findByTestId(details, "orch-inbox-keepalive-entry-1")).toHaveLength(1);
    expect(findByTestId(details, "orch-inbox-keepalive-entry-2")).toHaveLength(1);
    expect(collectText(details)).toContain(tKey("en", "inbox.keepaliveNoAction"));
    expect(collectText(details)).toContain("Waiting on test suite");
    expect(collectText(details)).not.toContain("<orchestrator_inbox");

    // Chinese collapsed bar + compact hit height
    clearHooks();
    activeLocale = "zh";
    const zhCollapsed = renderStateful(() =>
      InboxCard(makeInboxCardProps(grouped.data, { theme: lightTheme, compact: true })),
    );
    expect(collectText(findByTestId(zhCollapsed, "orch-inbox-keepalive-bar")[0]!)).toBe(
      tKey("zh", "inbox.keepaliveBar", { count: 3 }),
    );
    expect(
      flattenStyle(findByTestId(zhCollapsed, "orch-inbox-card-ka-single")[0]!.props.style)
        .minHeight,
    ).toBe(44);
  });

  it("exposes symmetric v1.1 en/zh i18n keys for naming, waiting_dependency, and keepalive", () => {
    const keys = [
      "naming.autoLabel",
      "naming.customLabel",
      "naming.placeholder",
      "naming.resetAuto",
      "naming.derivedHint",
      "naming.customOverrideHint",
      "taskStatus.waitingDependency",
      "taskStatus.waitingDependencyHint",
      "taskStatus.parked",
      "taskStatus.parkedHint",
      "taskStatus.stalled",
      "taskStatus.resumeInPlace",
      "tasks.groupWaiting",
      "live.keepaliveActive",
      "live.keepalivePaused",
      "inbox.keepaliveBar",
      "inbox.keepaliveSingle",
      "inbox.keepaliveNoAction",
      "inbox.keepaliveAcked",
      "inbox.keepaliveLatest",
      "inbox.keepaliveElapsed",
      "inbox.keepaliveDiff",
      "inbox.keepaliveDiffLines",
      "inbox.keepaliveDiffBytes",
      "inbox.keepaliveExpandList",
      "inbox.keepaliveCollapseList",
      "inbox.keepaliveA11y",
    ];
    for (const key of keys) {
      expect(tKey("en", key, { count: 3, time: "12:00:00", elapsed: "3m", lines: 12, bytes: "4 KB" })).not.toBe(key);
      expect(tKey("zh", key, { count: 3, time: "12:00:00", elapsed: "3m", lines: 12, bytes: "4 KB" })).not.toBe(key);
    }
    expect(tKey("en", "inbox.keepaliveBar", { count: 3 })).toBe("Keepalive & progress sync (3x)");
    expect(tKey("zh", "inbox.keepaliveBar", { count: 3 })).toBe("缓存保活与进度同步 (3次)");
  });

  it("does not swallow extra consecutive ACK messages after an already-acked keepalive (F-02)", () => {
    const ka1 = {
      type: "user_message" as const,
      text: makeKeepaliveXml({
        batchId: "ka-double-ack",
        timestampMs: ts1,
        progressText: "Working",
      }),
      timestamp: ts1,
    };
    const ack1 = { type: "assistant_message" as const, id: "ack-1", text: "ACK", timestamp: ts1 + 100 };
    const ack2 = { type: "assistant_message" as const, id: "ack-2", text: "ACK", timestamp: ts1 + 200 };

    const folded = foldConsecutiveKeepaliveItems([ka1, ack1, ack2]);
    expect(folded).toHaveLength(2);
    const group = folded[0] as TimelinePluginInboxItem;
    expect(group.data.keepaliveCount).toBe(1);
    expect(group.data.keepaliveAckCount).toBe(1);
    expect(group.data.keepaliveCount! >= group.data.keepaliveAckCount!).toBe(true);
    expect((folded[1] as { id?: string }).id).toBe("ack-2");

    // Re-folding an already-acked keepalive followed by another ACK preserves the extra ACK
    const refolded = foldConsecutiveKeepaliveItems([group, ack2]);
    expect(refolded).toHaveLength(2);
    const refoldedGroup = refolded[0] as TimelinePluginInboxItem;
    expect(refoldedGroup.data.keepaliveCount).toBe(1);
    expect(refoldedGroup.data.keepaliveAckCount).toBe(1);
    expect((refolded[1] as { id?: string }).id).toBe("ack-2");
  });

  it("disambiguates no-batch_id keepalive IDs within the same run and keeps re-folding idempotent (F-03)", () => {
    const transformer = createInboxTimelineTransformer();
    const xmlA = [
      `<orchestrator_inbox kind="keepalive" action_required="false" run_id="run-same" idle_ms="300000" at="${ts1}">`,
      '  <keepalive_leases count="1"><lease attemptId="att-1" taskId="t-1" role="engineer-1" elapsedSec="120" dirtyBytes="512">working A</lease></keepalive_leases>',
      "</orchestrator_inbox>",
    ].join("\n");
    const xmlB = [
      `<orchestrator_inbox kind="keepalive" action_required="false" run_id="run-same" idle_ms="600000" at="${ts2}">`,
      '  <keepalive_leases count="1"><lease attemptId="att-1" taskId="t-1" role="engineer-1" elapsedSec="420" dirtyBytes="1024">working B</lease></keepalive_leases>',
      "</orchestrator_inbox>",
    ].join("\n");

    const itemA = (transformer.transform({ item: { type: "user_message", text: xmlA }, phase: "complete" }) as { items: TimelinePluginInboxItem[] }).items[0]!;
    const itemB = (transformer.transform({ item: { type: "user_message", text: xmlB }, phase: "complete" }) as { items: TimelinePluginInboxItem[] }).items[0]!;
    expect(itemA.id).not.toBe(itemB.id);
    expect(itemA.id.startsWith("orch-inbox:run-same:")).toBe(true);
    expect(itemB.id.startsWith("orch-inbox:run-same:")).toBe(true);

    // Separated groups in the same run stay distinct
    const separated = foldConsecutiveKeepaliveItems([
      itemA,
      { type: "assistant_message", id: "real-msg", text: "Checkpoint done." },
      itemB,
    ]);
    expect(separated).toHaveLength(3);
    expect((separated[0] as TimelinePluginInboxItem).id).not.toBe(
      (separated[2] as TimelinePluginInboxItem).id,
    );

    // Re-folding an already-folded group does not double-prefix keepalive-group:
    const once = foldConsecutiveKeepaliveItems([
      itemA,
      { type: "assistant_message", text: "ACK", timestamp: ts1 + 100 },
      itemB,
    ]);
    expect(once).toHaveLength(1);
    const onceGroup = once[0] as TimelinePluginInboxItem;
    expect(onceGroup.id.startsWith("orch-inbox:keepalive-group:")).toBe(true);
    expect(onceGroup.id).not.toContain("keepalive-group:keepalive-group:");

    const twice = foldConsecutiveKeepaliveItems(once);
    expect(twice).toHaveLength(1);
    expect((twice[0] as TimelinePluginInboxItem).id).toBe(onceGroup.id);
    expect((twice[0] as TimelinePluginInboxItem).id).not.toContain("keepalive-group:keepalive-group:");
  });

  it("parses backend formatCaptainKeepaliveInbox XML and nested <keepalive><heartbeat/></keepalive> (F-04)", () => {
    const backendXml = [
      `<orchestrator_inbox kind="keepalive" action_required="false" run_id="run-backend" active_leases="2" basis="turn_ended" idle_ms="300000" at="${ts1}" reason="prefix_cache_keepalive">`,
      '  <keepalive_leases count="2">',
      '    <lease attemptId="att-1" taskId="t-1" role="engineer-1" elapsedSec="120" dirtyBytes="1024">engineer-1 working on t-1 for 2m, 1024 bytes changed</lease>',
      '    <lease attemptId="att-2" taskId="t-2" role="engineer-2" elapsedSec="60" dirtyBytes="256">engineer-2 working on t-2 for 1m, 256 bytes changed</lease>',
      "  </keepalive_leases>",
      '  <handling_directive>Keepalive/progress heartbeat only (action_required="false").</handling_directive>',
      "</orchestrator_inbox>",
    ].join("\n");

    const parsed = parseOrchestratorInbox(backendXml)!;
    expect(parsed.inboxKind).toBe("keepalive");
    expect(parsed.actionRequired).toBe(false);
    expect(parsed.complete).toBe(true);
    expect(parsed.keepaliveMeta).toEqual({
      elapsedMs: 300_000,
      diffLines: null,
      diffBytes: 1280,
      activeLeases: 2,
      timestampMs: ts1,
    });
    expect(parsed.progressCount).toBe(2);
    expect(parsed.progressItems).toHaveLength(2);
    expect(parsed.progressItems[0]).toMatchObject({
      kind: "lease",
      role: "engineer-1",
      taskId: "t-1",
      text: "engineer-1 working on t-1 for 2m, 1024 bytes changed",
    });
    expect(isPureKeepaliveBatch(parsed)).toBe(true);

    // Without root idle_ms, aggregate max(elapsedSec*1000) from leases
    const noIdleXml = [
      `<orchestrator_inbox kind="keepalive" action_required="false" run_id="run-no-idle">`,
      '  <keepalive_leases count="2">',
      '    <lease attemptId="att-1" taskId="t-1" role="engineer-1" elapsedSec="45">working 1</lease>',
      '    <lease attemptId="att-2" taskId="t-2" role="engineer-2" elapsedSec="90">working 2</lease>',
      "  </keepalive_leases>",
      "</orchestrator_inbox>",
    ].join("\n");
    const noIdleParsed = parseOrchestratorInbox(noIdleXml)!;
    expect(noIdleParsed.keepaliveMeta).toEqual({
      elapsedMs: 90_000,
      diffLines: null,
      diffBytes: null,
      activeLeases: 2,
      timestampMs: null,
    });

    // Nested attribute-less <keepalive><heartbeat .../></keepalive> must not short-circuit to null
    const nestedXml = [
      '<orchestrator_inbox batch_id="ka-nested" run_id="run-nested" kind="keepalive" action_required="false">',
      `  <keepalive><heartbeat elapsed_ms="150000" diff_lines="7" diff_bytes="512" active_leases="1" ts="${ts2}"/></keepalive>`,
      "</orchestrator_inbox>",
    ].join("\n");
    const nestedParsed = parseOrchestratorInbox(nestedXml)!;
    expect(nestedParsed.keepaliveMeta).toEqual({
      elapsedMs: 150_000,
      diffLines: 7,
      diffBytes: 512,
      activeLeases: 1,
      timestampMs: ts2,
    });
  });

  it("renders bytes-only/lines-only diffs cleanly, isolates null runIds, and tracks progressItems truncation (F-05)", () => {
    // 1) Bytes-only diff must NOT fabricate "0 lines"
    clearHooks();
    activeLocale = "en";
    const bytesOnlyData = makeInboxData({
      batchId: "ka-bytes",
      inboxKind: "keepalive",
      actionRequired: false,
      keepaliveCount: 1,
      keepaliveAckCount: 0,
      keepaliveLatestAt: ts1,
      keepaliveSummary: null,
      keepaliveMeta: {
        elapsedMs: 180_000,
        diffLines: null,
        diffBytes: 1024,
        activeLeases: 1,
        timestampMs: ts1,
      },
      keepaliveEntries: [
        {
          batchId: "ka-bytes",
          timestampMs: ts1,
          acked: false,
          ackText: null,
          summary: "",
          meta: {
            elapsedMs: 180_000,
            diffLines: null,
            diffBytes: 1024,
            activeLeases: 1,
            timestampMs: ts1,
          },
        },
      ],
    });
    const enBytesTree = renderStateful(() =>
      InboxCard(makeInboxCardProps(bytesOnlyData, { theme: darkTheme })),
    );
    const enSummaryText = collectText(findByTestId(enBytesTree, "orch-inbox-keepalive-summary")[0]!);
    expect(enSummaryText).toContain("1.0 KB");
    expect(enSummaryText).not.toContain("0 lines");

    // Expand and verify detail line too
    (findByTestId(enBytesTree, "orch-inbox-card-ka-bytes")[0]!.props.onPress as () => void)();
    const enExpanded = renderStateful(() =>
      InboxCard(makeInboxCardProps(bytesOnlyData, { theme: darkTheme })),
    );
    const enEntryText = collectText(findByTestId(enExpanded, "orch-inbox-keepalive-entry-0")[0]!);
    expect(enEntryText).toContain("1.0 KB");
    expect(enEntryText).not.toContain("0 lines");

    // Lines-only in zh must NOT fabricate "0 B"
    clearHooks();
    activeLocale = "zh";
    const linesOnlyData = makeInboxData({
      batchId: "ka-lines",
      inboxKind: "keepalive",
      actionRequired: false,
      keepaliveCount: 1,
      keepaliveAckCount: 0,
      keepaliveLatestAt: ts1,
      keepaliveSummary: null,
      keepaliveMeta: {
        elapsedMs: null,
        diffLines: 14,
        diffBytes: null,
        activeLeases: 1,
        timestampMs: ts1,
      },
    });
    const zhLinesTree = renderStateful(() =>
      InboxCard(makeInboxCardProps(linesOnlyData, { theme: lightTheme })),
    );
    const zhSummaryText = collectText(findByTestId(zhLinesTree, "orch-inbox-keepalive-summary")[0]!);
    expect(zhSummaryText).toBe("变动 14 行");
    expect(zhSummaryText).not.toContain("0 B");

    // 2) null runId keepalives must NOT merge into named runs (and vice versa)
    const namedRunKa = {
      type: "user_message" as const,
      text: makeKeepaliveXml({ batchId: "ka-named", runId: "run-named", timestampMs: ts1 }),
      timestamp: ts1,
    };
    const nullRunKa: TimelinePluginInboxItem = {
      type: "plugin",
      id: "orch-inbox:null-1",
      kind: ORCH_INBOX_KIND,
      version: ORCH_INBOX_VERSION,
      data: makeInboxData({
        batchId: "ka-null",
        runId: null,
        inboxKind: "keepalive",
        actionRequired: false,
        keepaliveCount: 1,
        keepaliveAckCount: 0,
      }),
      timestamp: ts2,
    };
    const isolated = foldConsecutiveKeepaliveItems([namedRunKa, nullRunKa, namedRunKa]);
    expect(isolated).toHaveLength(3);
    expect((isolated[0] as TimelinePluginInboxItem).data.runId).toBe("run-named");
    expect((isolated[1] as TimelinePluginInboxItem).data.runId).toBeNull();
    expect((isolated[2] as TimelinePluginInboxItem).data.runId).toBe("run-named");

    // 3) groupTruncated must be true when progressItems exceeds MAX_ENTRIES_PER_SECTION
    const manyProgressKa = Array.from({ length: MAX_ENTRIES_PER_SECTION + 2 }, (_, idx) => ({
      type: "user_message" as const,
      text: makeKeepaliveXml({
        batchId: `ka-prog-${idx}`,
        runId: "run-prog",
        timestampMs: ts1 + idx * 1000,
        progressText: `p-${idx}`,
      }),
    }));
    const [progGroup] = foldConsecutiveKeepaliveItems(manyProgressKa) as [TimelinePluginInboxItem];
    expect(progGroup.data.progressItems).toHaveLength(MAX_ENTRIES_PER_SECTION);
    expect(progGroup.data.truncated).toBe(true);
    expect(inboxRenderDataSchema.safeParse(progGroup.data).success).toBe(true);
  });

  it("parses, validates, and renders <inbox_overflow remaining=\"X\" hint=\"...\" /> without raw XML or i18n violations", () => {
    const hint = "Remaining items queued; they will piggyback on your next orch_* tool call.";
    const overflowXml = [
      '<orchestrator_inbox batch_id="batch-ovf" batch_size="6" run_id="run-ovf">',
      '  <progress_summary count="1">',
      '    <item seq="1" kind="progress" role="engineer-1" taskId="T1">page 1 item</item>',
      "  </progress_summary>",
      '  <handling_directive>Finish and stay idle.</handling_directive>',
      `  <inbox_overflow remaining="4" hint="${hint}" />`,
      "</orchestrator_inbox>",
    ].join("\n");

    const parsed = parseOrchestratorInbox(overflowXml)!;
    expect(parsed.complete).toBe(true);
    expect(parsed.overflow).toEqual({ remaining: 4, hint });

    // Missing or remaining="0" overflow yields null
    const noOverflowXml = [
      '<orchestrator_inbox batch_id="batch-no-ovf" batch_size="1" run_id="run-ovf">',
      '  <progress_summary count="1"><item seq="1" kind="progress" role="engineer-1">done</item></progress_summary>',
      "</orchestrator_inbox>",
    ].join("\n");
    expect(parseOrchestratorInbox(noOverflowXml)!.overflow).toBeNull();
    const zeroOverflowXml = noOverflowXml.replace(
      "</orchestrator_inbox>",
      '  <inbox_overflow remaining="0" hint="none" />\n</orchestrator_inbox>',
    );
    expect(parseOrchestratorInbox(zeroOverflowXml)!.overflow).toBeNull();

    // Schema accepts overflow object, null, and undefined; rejects negative remaining
    const data = makeInboxData({
      batchId: "batch-ovf",
      progressItems: parsed.progressItems,
      progressCount: parsed.progressCount,
      overflow: parsed.overflow,
    });
    expect(inboxRenderDataSchema.safeParse(data).success).toBe(true);
    expect(inboxRenderDataSchema.safeParse({ ...data, overflow: null }).success).toBe(true);
    expect(inboxRenderDataSchema.safeParse({ ...data, overflow: undefined }).success).toBe(true);
    expect(
      inboxRenderDataSchema.safeParse({ ...data, overflow: { remaining: -1, hint } }).success,
    ).toBe(false);

    // InboxCard renders compact +4 badge while collapsed and overflow hint block when expanded
    clearHooks();
    activeLocale = "en";
    const collapsed = renderStateful(() =>
      InboxCard(makeInboxCardProps(data, { theme: darkTheme })),
    );
    const badge = findByTestId(collapsed, "orch-inbox-overflow-badge")[0]!;
    expect(collectText(badge)).toBe("+4");
    expect(findByTestId(collapsed, "orch-inbox-overflow")).toHaveLength(0);

    (findByTestId(collapsed, "orch-inbox-card-batch-ovf")[0]!.props.onPress as () => void)();
    const expanded = renderStateful(() =>
      InboxCard(makeInboxCardProps(data, { theme: lightTheme })),
    );
    const overflowBlock = findByTestId(expanded, "orch-inbox-overflow")[0]!;
    const overflowText = collectText(overflowBlock);
    expect(overflowText).toContain("+4 queued");
    expect(overflowText).toContain(hint);
    expect(overflowText).not.toContain("<inbox_overflow");

    // F-03: End-to-end wiring via createInboxTimelineTransformer -> inboxRenderDataSchema -> InboxCard
    const transformer = createInboxTimelineTransformer();
    const transformed = transformer.transform({
      item: { type: "user_message", text: overflowXml },
      phase: "complete",
    } as Parameters<typeof transformer.transform>[0]);
    const pluginItem = transformed?.items?.[0] as TimelinePluginInboxItem | undefined;
    expect(pluginItem?.kind).toBe(ORCH_INBOX_KIND);
    expect(pluginItem?.data.overflow).toEqual({ remaining: 4, hint });
    expect(inboxRenderDataSchema.safeParse(pluginItem?.data).success).toBe(true);

    clearHooks();
    const e2eCollapsed = renderStateful(() =>
      InboxCard(makeInboxCardProps(pluginItem!.data, { theme: darkTheme })),
    );
    expect(collectText(findByTestId(e2eCollapsed, "orch-inbox-overflow-badge")[0]!)).toBe("+4");
    (findByTestId(e2eCollapsed, "orch-inbox-card-batch-ovf")[0]!.props.onPress as () => void)();
    const e2eExpanded = renderStateful(() =>
      InboxCard(makeInboxCardProps(pluginItem!.data, { theme: lightTheme })),
    );
    const e2eOverflowText = collectText(findByTestId(e2eExpanded, "orch-inbox-overflow")[0]!);
    expect(e2eOverflowText).toContain("+4 queued");
    expect(e2eOverflowText).toContain(hint);
    expect(e2eOverflowText).not.toContain("<inbox_overflow");

    // Non-overflow batch through transformer omits overflow cleanly
    const plainTransformed = transformer.transform({
      item: { type: "user_message", text: noOverflowXml },
      phase: "complete",
    } as Parameters<typeof transformer.transform>[0]);
    const plainPluginItem = plainTransformed?.items?.[0] as TimelinePluginInboxItem | undefined;
    expect(plainPluginItem?.data.overflow).toBeUndefined();
    expect(inboxRenderDataSchema.safeParse(plainPluginItem?.data).success).toBe(true);
  });

  it("Wave 3B: ActivityView localizes category/severity in zh with selectable details; InboxCard localizes overflow and ensures WCAG AA >= 4.5:1", async () => {
    const { WCAG_AA_TEXT_RATIO, contrastRatio } = await import("../client/ui-kit.js");
    const assertContrast = (node: unknown, bg: string) => {
      if (Array.isArray(node)) {
        for (const c of node) assertContrast(c, bg);
        return;
      }
      if (!node || typeof node !== "object" || !("type" in node) || !("props" in node)) return;
      const el = node as { type: unknown; props: Record<string, unknown> };
      const rawStyle = typeof el.props.style === "function" ? el.props.style({ pressed: false }) : el.props.style;
      const style = Array.isArray(rawStyle)
        ? Object.assign({}, ...rawStyle.filter((x): x is Record<string, unknown> => typeof x === "object" && x !== null))
        : (typeof rawStyle === "object" && rawStyle !== null ? (rawStyle as Record<string, unknown>) : {});
      const nextBg = typeof style.backgroundColor === "string" ? style.backgroundColor : bg;
      if (el.type === "Text" && typeof style.color === "string") {
        const ratio = contrastRatio(style.color, nextBg);
        expect(
          ratio,
          `Text "${collectText(el)}" color ${style.color} on ${nextBg} ratio ${ratio.toFixed(2)} < ${WCAG_AA_TEXT_RATIO}`,
        ).toBeGreaterThanOrEqual(WCAG_AA_TEXT_RATIO);
      }
      assertContrast(el.props.children, nextBg);
    };
    const assertNoNestedBtn = (node: unknown, insideBtn: boolean) => {
      if (Array.isArray(node)) {
        for (const c of node) assertNoNestedBtn(c, insideBtn);
        return;
      }
      if (!node || typeof node !== "object" || !("type" in node) || !("props" in node)) return;
      const el = node as { props: Record<string, unknown> };
      const isBtn = el.props.accessibilityRole === "button";
      expect(isBtn && insideBtn, `Nested button at ${String(el.props.testID)}`).toBe(false);
      assertNoNestedBtn(el.props.children, insideBtn || isBtn);
    };

    activeLocale = "zh";
    try {
      clearHooks();
      const items: ActivityTimelineItem[] = [
        {
          id: "act-ev-1",
          category: "event",
          severity: "warn",
          title: "Retry triggered",
          body: "Attempt failed, scheduling retry",
          timestamp: 1000,
          details: { attempt: 1, reason: "timeout" },
        },
        {
          id: "act-rep-1",
          category: "comm",
          severity: "error",
          title: "Blocker reported",
          body: "Missing dependency",
          timestamp: 2000,
        },
      ];
      const actInitial = renderStateful(() =>
        ActivityView({
          theme: darkTheme,
          compact: true,
          locale: "zh",
          runId: "run-1",
          items,
          filter: "all",
          onChangeFilter: vi.fn(),
        }),
      );
      assertNoNestedBtn(actInitial, false);
      const actText = collectText(actInitial);
      expect(actText).toContain("事件");
      expect(actText).toContain("沟通");
      expect(actText).toContain("警告");
      expect(actText).toContain("错误");

      (findByTestId(actInitial, "orch-activity-item-act-ev-1")[0]!.props.onPress as () => void)();
      const actExpanded = renderStateful(() =>
        ActivityView({
          theme: darkTheme,
          compact: true,
          locale: "zh",
          runId: "run-1",
          items,
          filter: "all",
          onChangeFilter: vi.fn(),
        }),
      );
      const detailsBox = findByTestId(actExpanded, "orch-activity-item-details-act-ev-1")[0]!;
      const selectableJson = collectElements(
        detailsBox,
        (el) => el.type === "Text" && el.props.selectable === true,
      );
      expect(selectableJson.length).toBeGreaterThanOrEqual(1);

      // InboxCard zh overflow & dual-theme contrast across surface0/1/2
      const inboxData = parseOrchestratorInbox(
        `<orchestrator_inbox run_id="run-1" batch_id="b-zh-1" timestamp="2026-12-30T10:00:00Z">
          <member_report role="lead-engineer" kind="progress">Working on Wave 3B</member_report>
          <inbox_overflow remaining="4" hint="Wait for next wake" />
        </orchestrator_inbox>`,
      );
      for (const theme of [darkTheme, lightTheme]) {
        clearHooks();
        const collapsed = renderStateful(() =>
          InboxCard(makeInboxCardProps(inboxData, { theme })),
        );
        assertNoNestedBtn(collapsed, false);
        assertContrast(collapsed, theme.colors.surface0);

        (findByTestId(collapsed, "orch-inbox-card-b-zh-1")[0]!.props.onPress as () => void)();
        const expanded = renderStateful(() =>
          InboxCard(makeInboxCardProps(inboxData, { theme })),
        );
        assertNoNestedBtn(expanded, false);
        assertContrast(expanded, theme.colors.surface0);

        const ovfText = collectText(findByTestId(expanded, "orch-inbox-overflow")[0]!);
        expect(ovfText).toContain("+4 条排队中");
        expect(ovfText).not.toContain("queued");
      }
    } finally {
      activeLocale = "en";
    }
  });
});
