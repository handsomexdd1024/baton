import { describe, expect, it, vi } from "vitest";
import { tKey } from "../client/i18n.js";

const stateSlots: unknown[] = [];
let stateCursor = 0;
const refSlots: Array<{ current: unknown }> = [];
let refCursor = 0;

function resetHooks() {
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

let mockLocale: "en" | "zh" = "en";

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
    useEffect: () => undefined,
    useRef: <T,>(initial: T) => ({ current: initial }),
  };
});

vi.mock("react-native", () => ({
  View: "View",
  Text: "Text",
  Pressable: "Pressable",
  ActivityIndicator: "ActivityIndicator",
}));

vi.mock("@getpaseo/plugin/client/ui", () => {
  const Modal = Object.assign(
    (props: Record<string, unknown>) => ({ type: "Modal", props }),
    { Content: "ModalContent" },
  );
  return {
    Modal,
    Icon: "Icon",
    ScrollView: "HostScrollView",
    TextInput: "HostTextInput",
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
}));

import { ConfirmModal } from "../client/components/ConfirmModal.js";
import { DraftNumericInput } from "../client/components/DraftNumericInput.js";
import {
  DETAIL_PANE_MAX_WIDTH,
  MASTER_PANE_MAX_WIDTH,
  MASTER_PANE_MIN_WIDTH,
  MasterDetailSplit,
} from "../client/components/MasterDetailSplit.js";
import {
  ActionButton,
  StatusBadge,
  TabBar,
  TierChip,
  WCAG_AA_TEXT_RATIO,
  contrastRatio,
  formatMemberModel,
} from "../client/ui-kit.js";
import { NextActionBanner } from "../client/command-center/NextActionBanner.js";
import {
  buildMemberGroups,
  isParkedWaitingMember,
  computeShowDeliverTab,
} from "../client/hooks/useOrchestratorState.js";
import { makeRunState, makeTopology } from "../../core/test/fixtures.js";
import type { TaskContract } from "@baton/protocol";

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

function resolveStyle(el: ElementNode): Record<string, unknown> {
  const raw = el.props.style;
  const resolved =
    typeof raw === "function"
      ? (raw as (s: { pressed: boolean }) => unknown)({ pressed: false })
      : raw;
  if (Array.isArray(resolved)) {
    return Object.assign({}, ...resolved.filter(Boolean));
  }
  return (resolved as Record<string, unknown> | undefined) ?? {};
}

const darkTheme = {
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
} as never;

const lightTheme = {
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
} as never;

describe("ConfirmModal", () => {
  it("renders danger and warning tones on Paseo Modal with >=44px buttons and WCAG AA contrast", () => {
    for (const theme of [darkTheme, lightTheme]) {
      for (const tone of ["danger", "warning"] as const) {
        resetHooks();
        mockLocale = "en";
        const onConfirm = vi.fn();
        const onCancel = vi.fn();
        const tree = renderStateful(() =>
          ConfirmModal({
            theme,
            layout: { compact: true } as never,
            open: true,
            title: "Close this run?",
            message: "Scheduling stops immediately.",
            detailLines: ["Run: run-123", "Open tasks: 2"],
            confirmLabel: "Close Run",
            cancelLabel: "Keep Running",
            tone,
            onConfirm,
            onCancel,
          }),
        );

        const modal = collectElements(tree, (el) => el.type === "Modal")[0]!;
        expect(modal.props.open).toBe(true);
        expect(modal.props.title).toBe("Close this run?");
        expect(findByTestId(tree, "orch-confirm-modal")).toHaveLength(1);
        expect(findByTestId(tree, "orch-confirm-modal-details")).toHaveLength(1);

        const confirmBtn = findByTestId(tree, "orch-confirm-modal-confirm")[0]!;
        const cancelBtn = findByTestId(tree, "orch-confirm-modal-cancel")[0]!;
        const confirmStyle = resolveStyle(confirmBtn);
        const cancelStyle = resolveStyle(cancelBtn);
        expect(Number(confirmStyle.minHeight)).toBeGreaterThanOrEqual(44);
        expect(Number(cancelStyle.minHeight)).toBeGreaterThanOrEqual(44);

        const confirmText = collectElements(confirmBtn, (el) => el.type === "Text")[0]!;
        const cancelText = collectElements(cancelBtn, (el) => el.type === "Text")[0]!;
        expect(
          contrastRatio(
            String(resolveStyle(confirmText).color),
            String(confirmStyle.backgroundColor),
          ),
        ).toBeGreaterThanOrEqual(WCAG_AA_TEXT_RATIO);
        expect(
          contrastRatio(
            String(resolveStyle(cancelText).color),
            String(cancelStyle.backgroundColor),
          ),
        ).toBeGreaterThanOrEqual(WCAG_AA_TEXT_RATIO);

        (cancelBtn.props.onPress as () => void)();
        expect(onCancel).toHaveBeenCalledTimes(1);
        (confirmBtn.props.onPress as () => void)();
        expect(onConfirm).toHaveBeenCalledTimes(1);
      }
    }
  });

  it("blocks duplicate confirm and dismissal while busy", () => {
    resetHooks();
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const tree = renderStateful(() =>
      ConfirmModal({
        theme: darkTheme,
        layout: { compact: false } as never,
        open: true,
        title: "Delete team?",
        message: "Cannot be undone.",
        busy: true,
        onConfirm,
        onCancel,
      }),
    );

    const modal = collectElements(tree, (el) => el.type === "Modal")[0]!;
    (modal.props.onOpenChange as (open: boolean) => void)(false);
    expect(onCancel).not.toHaveBeenCalled();

    const confirmBtn = findByTestId(tree, "orch-confirm-modal-confirm")[0]!;
    const cancelBtn = findByTestId(tree, "orch-confirm-modal-cancel")[0]!;
    expect(confirmBtn.props.disabled).toBe(true);
    expect(cancelBtn.props.disabled).toBe(true);
    (confirmBtn.props.onPress as () => void)();
    (cancelBtn.props.onPress as () => void)();
    expect(onConfirm).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
    expect(collectElements(confirmBtn, (el) => el.type === "ActivityIndicator")).toHaveLength(1);
  });
});

describe("MasterDetailSplit", () => {
  it("renders wide split at 1280px with clamped master pane (260-300px) and detail maxWidth 720", () => {
    resetHooks();
    const tree = renderStateful(() =>
      MasterDetailSplit({
        theme: darkTheme,
        layout: { compact: false } as never,
        initialWidth: 1280,
        masterWidth: 280,
        master: { type: "Text", props: { children: "Master" } } as never,
        detail: { type: "Text", props: { children: "Detail" } } as never,
      }),
    );

    expect(findByTestId(tree, "master-detail-split-wide")).toHaveLength(1);
    expect(findByTestId(tree, "master-detail-split-narrow")).toHaveLength(0);
    const masterStyle = resolveStyle(findByTestId(tree, "master-detail-split-master")[0]!);
    const detailStyle = resolveStyle(findByTestId(tree, "master-detail-split-detail")[0]!);
    expect(Number(masterStyle.width)).toBeGreaterThanOrEqual(MASTER_PANE_MIN_WIDTH);
    expect(Number(masterStyle.width)).toBeLessThanOrEqual(MASTER_PANE_MAX_WIDTH);
    expect(detailStyle.maxWidth).toBe(DETAIL_PANE_MAX_WIDTH);
    expect(detailStyle.flex).toBe(1);
    expect(detailStyle.minWidth).toBe(0);

    // Clamps out-of-range masterWidth
    resetHooks();
    const clampedTree = renderStateful(() =>
      MasterDetailSplit({
        theme: darkTheme,
        layout: { compact: false } as never,
        initialWidth: 1280,
        masterWidth: 500,
        master: null,
        detail: null,
      }),
    );
    expect(resolveStyle(findByTestId(clampedTree, "master-detail-split-master")[0]!).width).toBe(
      MASTER_PANE_MAX_WIDTH,
    );
  });

  it("falls back to single column at 390px and reacts to onLayout transitions without DOM", () => {
    resetHooks();
    const renderSplit = (compact = false) =>
      renderStateful(() =>
        MasterDetailSplit({
          theme: darkTheme,
          layout: { compact } as never,
          initialWidth: 390,
          master: { type: "Text", props: { children: "Master" } } as never,
          detail: { type: "Text", props: { children: "Detail" } } as never,
          fallback: { type: "View", props: { testID: "narrow-fallback" } } as never,
        }),
      );

    const narrow = renderSplit(false);
    expect(findByTestId(narrow, "master-detail-split-narrow")).toHaveLength(1);
    expect(findByTestId(narrow, "narrow-fallback")).toHaveLength(1);
    expect(findByTestId(narrow, "master-detail-split-wide")).toHaveLength(0);

    // Trigger RN onLayout resize to 1280px
    const root = findByTestId(narrow, "master-detail-split")[0]!;
    (root.props.onLayout as (e: { nativeEvent: { layout: { width: number } } }) => void)({
      nativeEvent: { layout: { width: 1280 } },
    });
    const wide = renderSplit(false);
    expect(findByTestId(wide, "master-detail-split-wide")).toHaveLength(1);
    expect(findByTestId(wide, "narrow-fallback")).toHaveLength(0);

    // Compact layout forces single-column even when measured width >= 840
    const compactAtWide = renderSplit(true);
    expect(findByTestId(compactAtWide, "master-detail-split-narrow")).toHaveLength(1);
    expect(findByTestId(compactAtWide, "narrow-fallback")).toHaveLength(1);
  });
});

describe("ui-kit & DraftNumericInput mobile touch targets (>=44px) and i18n", () => {
  it("enforces >=44px touch targets on compact interactive controls and localizes effort suffix", () => {
    const actionCompact = renderStateful(() =>
      ActionButton({
        theme: darkTheme,
        layout: { compact: true } as never,
        label: "Save",
        onPress: () => undefined,
      }),
    ) as ElementNode;
    expect(resolveStyle(actionCompact).minHeight).toBe(44);

    const actionDesktop = renderStateful(() =>
      ActionButton({
        theme: darkTheme,
        layout: { compact: false } as never,
        label: "Save",
        onPress: () => undefined,
      }),
    ) as ElementNode;
    expect(resolveStyle(actionDesktop).minHeight).toBe(38);

    const tabBarCompact = renderStateful(() =>
      TabBar({
        theme: darkTheme,
        layout: { compact: true } as never,
        tabs: [
          { id: "a", label: "A" },
          { id: "b", label: "B" },
        ],
        activeId: "a",
        onChange: () => undefined,
        testID: "t",
      }),
    );
    for (const id of ["t-a", "t-b"]) {
      expect(resolveStyle(findByTestId(tabBarCompact, id)[0]!).minHeight).toBe(44);
    }

    const tabBarDesktop = renderStateful(() =>
      TabBar({
        theme: darkTheme,
        layout: { compact: false } as never,
        tabs: [{ id: "a", label: "A" }],
        activeId: "a",
        onChange: () => undefined,
        testID: "td",
      }),
    );
    expect(resolveStyle(findByTestId(tabBarDesktop, "td-a")[0]!).minHeight).toBe(38);

    const clickableChipCompact = renderStateful(() =>
      TierChip({
        theme: darkTheme,
        layout: { compact: true } as never,
        label: "L2",
        onPress: () => undefined,
      }),
    ) as ElementNode;
    expect(resolveStyle(clickableChipCompact).minHeight).toBe(44);

    const readonlyChipCompact = renderStateful(() =>
      TierChip({
        theme: darkTheme,
        layout: { compact: true } as never,
        label: "L2",
      }),
    ) as ElementNode;
    expect(resolveStyle(readonlyChipCompact).minHeight).toBe(28);

    resetHooks();
    const numCompact = renderStateful(() =>
      DraftNumericInput({
        theme: darkTheme,
        layout: { compact: true } as never,
        label: "Max retries",
        value: 2,
        onChange: () => undefined,
      }),
    );
    expect(resolveStyle(collectElements(numCompact, (el) => el.type === "HostTextInput")[0]!).minHeight).toBe(44);

    resetHooks();
    const numDesktop = renderStateful(() =>
      DraftNumericInput({
        theme: darkTheme,
        layout: { compact: false } as never,
        label: "Max retries",
        value: 2,
        onChange: () => undefined,
      }),
    );
    expect(resolveStyle(collectElements(numDesktop, (el) => el.type === "HostTextInput")[0]!).minHeight).toBe(38);

    // Effort suffix preserves English regression compatibility and localizes zh
    expect(
      formatMemberModel({ provider: "byr", model: "deepseek-flash", reasoningEffort: "high" }, "en"),
    ).toBe("byr/deepseek-flash · effort high");
    expect(
      formatMemberModel({ provider: "byr", model: "deepseek-flash", reasoningEffort: "high" }, "zh"),
    ).toBe("byr/deepseek-flash · 思考深度 high");
  });
});

describe("Wave 3A hook projection helpers", () => {
  it("computeShowDeliverTab hides placeholder integrationBranch on L1/L2 and shows for L3 or merge queue", () => {
    expect(
      computeShowDeliverTab(
        { runId: "r-l1", mode: "delegation", integrationBranch: "orch/r-l1/main" },
        0,
      ),
    ).toBe(false);
    expect(
      computeShowDeliverTab(
        { runId: "r-l2", mode: "team", integrationBranch: "orch/r-l2/main" },
        0,
      ),
    ).toBe(false);
    expect(
      computeShowDeliverTab(
        { runId: "r-l3", mode: "contract", integrationBranch: "orch/r-l3/main" },
        0,
      ),
    ).toBe(true);
    expect(
      computeShowDeliverTab(
        { runId: "r-l2", mode: "team", integrationBranch: "orch/r-l2/main" },
        1,
      ),
    ).toBe(true);
    expect(
      computeShowDeliverTab(
        { runId: "r-l2", mode: "team", integrationBranch: "custom/int" },
        0,
      ),
    ).toBe(true);
    expect(
      computeShowDeliverTab(
        { runId: "r-l1", mode: "delegation", integrationBranch: "main", baseBranch: "main" },
        0,
      ),
    ).toBe(false);
    expect(
      computeShowDeliverTab(
        { runId: "r-l2", mode: "team", integrationBranch: "main", baseBranch: "main" },
        0,
      ),
    ).toBe(false);
    expect(
      computeShowDeliverTab(
        { runId: "r-l2", mode: "team", integrationBranch: " main ", baseBranch: "main" },
        0,
      ),
    ).toBe(false);
    expect(
      computeShowDeliverTab(
        { runId: "r-l2", mode: "team", integrationBranch: "orch/r-l2/int", baseBranch: "main" },
        0,
      ),
    ).toBe(true);
    expect(
      computeShowDeliverTab(
        { runId: "r-l3", mode: "contract", integrationBranch: "main", baseBranch: "main" },
        0,
      ),
    ).toBe(true);
    expect(computeShowDeliverTab(null, 0)).toBe(false);
  });

  it("Wave 3D: zh singletonToggle has no English enum leak and muted text on surface2 meets WCAG AA 4.5", () => {
    expect(tKey("zh", "teams.singletonToggle")).toBe("单例角色");

    const lightLowMuted = {
      colors: {
        surface0: "#ffffff",
        surface1: "#f9fafb",
        surface2: "#e8eaed",
        foreground: "#111312",
        foregroundMuted: "#6c737f",
        border: "#d1d5db",
        accent: "#2563eb",
        accentForeground: "#ffffff",
        statusSuccess: "#15803d",
        statusWarning: "#b45309",
        statusDanger: "#b91c1c",
      },
      fontSize: { sm: 12, base: 14, lg: 16 },
    } as never;

    // Sanity check that raw muted text on surface2 would fail 4.5:1 without clamping.
    expect(contrastRatio("#6c737f", "#e8eaed")).toBeLessThan(WCAG_AA_TEXT_RATIO);

    resetHooks();
    const badgeTree = renderStateful(() =>
      StatusBadge({
        theme: lightLowMuted,
        layout: { compact: true } as never,
        label: "idle",
        tone: "neutral",
      }),
    );
    const badgeText = collectElements(badgeTree, (el) => el.type === "Text")[0]!;
    expect(
      contrastRatio(String(resolveStyle(badgeText).color), "#e8eaed"),
    ).toBeGreaterThanOrEqual(WCAG_AA_TEXT_RATIO);

    resetHooks();
    const tabTree = renderStateful(() =>
      TabBar({
        theme: lightLowMuted,
        layout: { compact: true } as never,
        activeId: "a",
        onChange: () => undefined,
        tabs: [
          { id: "a", label: "Active", badge: 2 },
          { id: "b", label: "Inactive", badge: 5 },
        ],
        testID: "tabs",
      }),
    );
    const inactiveTab = findByTestId(tabTree, "tabs-b")[0]!;
    const inactiveTexts = collectElements(inactiveTab, (el) => el.type === "Text");
    expect(inactiveTexts).toHaveLength(2);
    expect(
      contrastRatio(String(resolveStyle(inactiveTexts[0]!).color), "#ffffff"),
    ).toBeGreaterThanOrEqual(WCAG_AA_TEXT_RATIO);
    expect(
      contrastRatio(String(resolveStyle(inactiveTexts[1]!).color), "#e8eaed"),
    ).toBeGreaterThanOrEqual(WCAG_AA_TEXT_RATIO);

    resetHooks();
    const bannerTree = renderStateful(() =>
      NextActionBanner({
        theme: lightLowMuted,
        layout: { compact: true } as never,
        locale: "zh",
        descriptor: {
          kind: "run_paused",
          tone: "warning",
          titleKey: "banner.pausedTitle",
          subtitleKey: "banner.pausedSubtitle",
          primaryCta: null,
        },
      }),
    );
    const bannerTexts = collectElements(bannerTree, (el) => el.type === "Text");
    expect(bannerTexts.length).toBeGreaterThanOrEqual(2);
    expect(
      contrastRatio(String(resolveStyle(bannerTexts[1]!).color), "#e8eaed"),
    ).toBeGreaterThanOrEqual(WCAG_AA_TEXT_RATIO);

    resetHooks();
    const numericTree = renderStateful(() =>
      DraftNumericInput({
        theme: lightLowMuted,
        layout: { compact: true } as never,
        label: "Max instances",
        value: 2,
        onChange: () => undefined,
      }),
    );
    const numericLabel = collectElements(numericTree, (el) => el.type === "Text")[0]!;
    expect(
      contrastRatio(String(resolveStyle(numericLabel).color), "#e8eaed"),
    ).toBeGreaterThanOrEqual(WCAG_AA_TEXT_RATIO);
  });

  it("buildMemberGroups resolves fallback topology, joins hosts/route.fallback, and sorts active vs retired", () => {
    const topo = makeTopology({
      name: "demo-team",
      tiers: {
        "core-builder": { summary: "Builds core features" },
        "fast-worker": { summary: "Quick tasks" },
      } as never,
      anchors: [
        {
          role: "lead",
          tier: "core-builder",
          toolPolicy: "lead-tools",
          instructions: "Lead architecture\nSecond line",
          canDelegate: false,
          maxConcurrent: 1,
        },
      ] as never,
    });
    const run = makeRunState({
      runId: "r-mem",
      teamName: "demo-team",
      teamTopology: undefined,
      members: {
        "retired-clean": {
          role: "retired-clean",
          tier: "fast-worker",
          agentRef: { agentId: "a-rc", hostId: "local", workspaceId: "ws-1" },
          transportMode: "direct-mcp",
          state: "retired",
          activeTaskId: null,
          activeAttemptId: null,
          degradedCapabilities: [],
          pendingDeliveries: [],
          spawnedAt: 100,
          lastSeenAt: 150,
        },
        "retired-open": {
          role: "retired-open",
          tier: "fast-worker",
          agentRef: { agentId: "a-ro", hostId: "local", workspaceId: "ws-1" },
          transportMode: "proxy-relay",
          state: "retired",
          activeTaskId: "t-open",
          activeAttemptId: null,
          degradedCapabilities: ["git-diff"],
          pendingDeliveries: [],
          spawnedAt: 100,
          lastSeenAt: 200,
        },
        lead: {
          role: "lead",
          tier: "core-builder",
          provider: "byr",
          model: "deepseek-flash",
          agentRef: { agentId: "a-lead", hostId: "win-1", workspaceId: "ws-1" },
          transportMode: "direct-mcp",
          state: "working",
          activeTaskId: "t-work",
          activeAttemptId: null,
          degradedCapabilities: [],
          pendingDeliveries: [],
          spawnedAt: 100,
          lastSeenAt: 300,
        },
        stalled: {
          role: "stalled",
          tier: "fast-worker",
          agentRef: { agentId: "a-st", hostId: "win-1", workspaceId: "ws-1" },
          transportMode: "direct-mcp",
          state: "stalled",
          activeTaskId: null,
          activeAttemptId: null,
          degradedCapabilities: [],
          pendingDeliveries: [],
          spawnedAt: 100,
          lastSeenAt: 250,
        },
      },
      tasks: {
        "t-open": {
          id: "t-open",
          title: "Finish open item",
          objective: "Finish open item",
          role: "retired-open",
          kind: "implementation",
          grade: "light",
          status: "todo",
          isolation: "shared-soft",
          after: [],
          inScope: [],
          outOfScope: [],
          acceptance: [],
          verifyCommands: [],
          activeAttemptId: null,
          attempts: [],
          failureStreak: 0,
          repairRound: 0,
          maxRepairRounds: 2,
          createdAt: 1,
          updatedAt: 2,
        } as unknown as TaskContract,
        "t-work": {
          id: "t-work",
          title: "Build module",
          objective: "Build module",
          role: "lead",
          kind: "implementation",
          grade: "contract",
          status: "doing",
          isolation: "worktree",
          after: [],
          inScope: [],
          outOfScope: [],
          acceptance: [],
          verifyCommands: [],
          activeAttemptId: null,
          attempts: [],
          failureStreak: 0,
          repairRound: 0,
          maxRepairRounds: 2,
          createdAt: 1,
          updatedAt: 2,
        } as unknown as TaskContract,
      },
    });

    const groups = buildMemberGroups(
      run,
      [topo],
      [
        { hostId: "local", label: "Linux Host", online: true },
        { hostId: "win-1", label: "Windows Box", online: false },
      ],
      [
        {
          seq: 1,
          runId: "r-mem",
          at: 500,
          type: "route.fallback",
          role: "lead",
          tier: "core-builder",
          fromModel: "m1",
          toModel: "m2",
          trigger: "timeout",
        } as never,
      ],
    );

    expect(groups.active.map((m) => m.role)).toEqual([
      "stalled",
      "lead",
      "retired-open",
    ]);
    expect(groups.retired.map((m) => m.role)).toEqual(["retired-clean"]);

    const lead = groups.active.find((m) => m.role === "lead")!;
    expect(lead.tierSummary).toBe("Builds core features");
    expect(lead.roleInstructionsHeadline).toBe("Lead architecture");
    expect(lead.hostLabel).toBe("Windows Box");
    expect(lead.hostOnline).toBe(false);
    expect(lead.lastFallbackNote).toBe("m1 -> m2 [timeout]");

    const retiredOpen = groups.active.find((m) => m.role === "retired-open")!;
    expect(retiredOpen.isRetired).toBe(true);
    expect(retiredOpen.hasOpenTasks).toBe(true);
    expect(retiredOpen.pendingTasks).toHaveLength(1);
    expect(retiredOpen.degradedCapabilities).toEqual(["git-diff"]);
  });

  it("W3-F4: treats parkLease attention + waiting_dependency as parked behind working and excluded from alert badge", () => {
    const groups = buildMemberGroups(
      {
        runId: "r-park",
        teamName: "agy-team",
        members: {
          parked: {
            role: "parked",
            tier: "core-builder",
            state: "attention",
            transportMode: "direct-mcp",
            agentRef: { agentId: "a-park", hostId: "local" },
            degradedCapabilities: [],
            lastSeenAt: 300,
          },
          worker: {
            role: "worker",
            tier: "core-builder",
            state: "working",
            transportMode: "direct-mcp",
            agentRef: { agentId: "a-work", hostId: "local" },
            degradedCapabilities: [],
            lastSeenAt: 100,
          },
          realAlert: {
            role: "realAlert",
            tier: "core-builder",
            state: "attention",
            transportMode: "direct-mcp",
            agentRef: { agentId: "a-alert", hostId: "local" },
            degradedCapabilities: [],
            lastSeenAt: 50,
          },
        },
        tasks: {
          t1: {
            id: "t1",
            title: "Blocked on upstream",
            role: "parked",
            status: "waiting_dependency",
            kind: "implementation",
          },
          t2: {
            id: "t2",
            title: "Coding now",
            role: "worker",
            status: "doing",
            kind: "implementation",
          },
          t3: {
            id: "t3",
            title: "Needs human",
            role: "realAlert",
            status: "doing",
            kind: "implementation",
          },
        },
        leases: {},
      } as never,
      [],
      [],
      [],
    );

    expect(groups.active.map((m) => m.role)).toEqual([
      "realAlert",
      "worker",
      "parked",
    ]);
    const parked = groups.active.find((m) => m.role === "parked")!;
    const realAlert = groups.active.find((m) => m.role === "realAlert")!;
    expect(isParkedWaitingMember(parked)).toBe(true);
    expect(isParkedWaitingMember(realAlert)).toBe(false);
  });

  it("W3-F9: ConfirmModal guards synchronous double-clicks and swallows async rejections cleanly", async () => {
    resetHooks();
    let rejectFn!: (err: Error) => void;
    const onConfirm = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectFn = reject;
        }),
    );
    const tree = renderStateful(() =>
      ConfirmModal({
        theme: darkTheme,
        layout: { compact: false },
        open: true,
        title: "Confirm",
        message: "Proceed?",
        onConfirm,
        onCancel: vi.fn(),
      }),
    );
    const btn = findByTestId(tree, "orch-confirm-modal-confirm")[0]!;
    (btn.props.onPress as () => void)();
    (btn.props.onPress as () => void)();
    expect(onConfirm).toHaveBeenCalledTimes(1);
    rejectFn(new Error("boom"));
    await Promise.resolve();
    await Promise.resolve();
  });

  it("W3-F9: MasterDetailSplit switches to wide mode at controlled width=840", () => {
    resetHooks();
    const tree = renderStateful(() =>
      MasterDetailSplit({
        theme: darkTheme,
        layout: { compact: false },
        width: 840,
        master: "M",
        detail: "D",
        fallback: "F",
      }),
    );
    expect(findByTestId(tree, "master-detail-split-wide")).toHaveLength(1);
    expect(findByTestId(tree, "master-detail-split-narrow")).toHaveLength(0);
  });
});
