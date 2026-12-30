import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CaptainCardSummary,
  MemberCardItem,
  MemberGroups,
  MembersViewProps,
} from "../shared/ui-contracts.js";
import { tKey } from "../client/i18n.js";

const stateSlots: unknown[] = [];
let stateCursor = 0;
const refSlots: Array<{ current: unknown }> = [];
let refCursor = 0;

function resetHooks() {
  stateCursor = 0;
  refCursor = 0;
}

function clearHooks() {
  stateSlots.length = 0;
  refSlots.length = 0;
  stateCursor = 0;
  refCursor = 0;
}

function renderStateful<T>(fn: () => T): T {
  resetHooks();
  return fn();
}

let mockLocale: "en" | "zh" = "zh";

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
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  ScrollView: "HostScrollView",
  Icon: "Icon",
}));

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

import { MembersView } from "../client/command-center/MembersView.js";
import { WCAG_AA_TEXT_RATIO, contrastRatio } from "../client/ui-kit.js";

interface TestElement {
  type: unknown;
  props: Record<string, unknown>;
}

function isEl(node: unknown): node is TestElement {
  return typeof node === "object" && node !== null && "type" in node && "props" in node;
}

function collectElements(root: unknown, pred: (el: TestElement) => boolean): TestElement[] {
  const out: TestElement[] = [];
  const walk = (node: unknown) => {
    if (Array.isArray(node)) {
      for (const child of node) walk(child);
      return;
    }
    if (!isEl(node)) return;
    if (pred(node)) out.push(node);
    walk(node.props.children);
  };
  walk(root);
  return out;
}

function findByTestId(root: unknown, id: string): TestElement[] {
  return collectElements(root, (el) => el.props.testID === id);
}

function collectText(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(collectText).join(" ");
  if (!isEl(node)) return "";
  return collectText(node.props.children);
}

function resolveStyle(el: TestElement): Record<string, unknown> {
  const raw = typeof el.props.style === "function" ? el.props.style({ pressed: false }) : el.props.style;
  if (Array.isArray(raw)) {
    return Object.assign({}, ...raw.filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null));
  }
  return typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
}

function assertNoNestedButtons(root: unknown) {
  const walk = (node: unknown, insideButton: boolean) => {
    if (Array.isArray(node)) {
      for (const child of node) walk(child, insideButton);
      return;
    }
    if (!isEl(node)) return;
    const isBtn = node.props.accessibilityRole === "button";
    if (isBtn && insideButton) {
      throw new Error(`Nested accessibilityRole="button" detected at testID=${String(node.props.testID ?? "unknown")}`);
    }
    walk(node.props.children, insideButton || isBtn);
  };
  walk(root, false);
}

function assertAllTextContrast(root: unknown, baseBg: string) {
  const walk = (node: unknown, bg: string) => {
    if (Array.isArray(node)) {
      for (const child of node) walk(child, bg);
      return;
    }
    if (!isEl(node)) return;
    const style = resolveStyle(node);
    const nextBg = typeof style.backgroundColor === "string" ? style.backgroundColor : bg;
    if (node.type === "Text" && typeof style.color === "string") {
      const ratio = contrastRatio(style.color, nextBg);
      expect(
        ratio,
        `Text "${collectText(node)}" color ${style.color} on ${nextBg} ratio ${ratio.toFixed(2)} < ${WCAG_AA_TEXT_RATIO}`,
      ).toBeGreaterThanOrEqual(WCAG_AA_TEXT_RATIO);
    }
    walk(node.props.children, nextBg);
  };
  walk(root, baseBg);
}

const darkTheme = {
  colors: {
    surface0: "#141414",
    surface1: "#1c1c1c",
    surface2: "#262626",
    border: "#343434",
    foreground: "#fafafa",
    foregroundMuted: "#9a9a9a",
    accent: "#60a5fa",
    accentForeground: "#0b1220",
    statusSuccess: "#4ade80",
    statusWarning: "#fbbf24",
    statusDanger: "#f87171",
  },
  fontSize: { sm: 12, base: 14, lg: 16, code: 12 },
} as unknown as MembersViewProps["theme"];

const lightTheme = {
  colors: {
    surface0: "#ffffff",
    surface1: "#f5f5f5",
    surface2: "#ebebeb",
    border: "#d4d4d4",
    foreground: "#171717",
    foregroundMuted: "#525252",
    accent: "#2563eb",
    accentForeground: "#ffffff",
    statusSuccess: "#16a34a",
    statusWarning: "#d97706",
    statusDanger: "#dc2626",
  },
  fontSize: { sm: 12, base: 14, lg: 16, code: 12 },
} as unknown as MembersViewProps["theme"];

function makeCaptain(overrides?: Partial<CaptainCardSummary>): CaptainCardSummary {
  return {
    agentId: "cap-agent-1",
    hostId: "local",
    hostLabel: "Local Host",
    tier: "captain",
    provider: "claude",
    model: "claude-opus-4-6",
    wakePaused: false,
    ...overrides,
  };
}

function makeMember(overrides?: Partial<MemberCardItem>): MemberCardItem {
  return {
    role: "lead-engineer",
    tier: "core-builder",
    tierSummary: "Core builder",
    roleInstructionsHeadline: "Implements Wave 3B core components",
    state: "working",
    provider: "claude",
    model: "claude-sonnet-4-5",
    reasoningEffort: "high",
    hostId: "local",
    hostLabel: "Local Host",
    hostOnline: true,
    transportMode: "direct-mcp",
    agentId: "agent-eng-1",
    degradedCapabilities: [],
    activeTasks: [
      { id: "t-101", title: "Build MembersView", status: "doing", kind: "implementation", stalled: false },
    ],
    pendingTasks: [
      { id: "t-102", title: "Update tests", status: "todo", kind: "implementation", stalled: false },
    ],
    completedTaskCount: 1,
    lastSeenAt: 1000,
    hasOpenTasks: true,
    isRetired: false,
    ...overrides,
  };
}

function makeProps(overrides?: Partial<MembersViewProps>): MembersViewProps {
  const groups: MemberGroups = {
    active: [
      makeMember(),
      makeMember({
        role: "verifier",
        tier: "reviewer",
        tierSummary: "Independent verifier",
        roleInstructionsHeadline: "Reviews Wave 3B changes",
        state: "stalled",
        hostId: "host-remote",
        hostLabel: "Remote GPU",
        hostOnline: false,
        agentId: "agent-rev-1",
        lastFallbackNote: "fallback: flash-lite",
        activeTasks: [
          { id: "t-202", title: "Review Wave 3B", status: "doing", kind: "review", stalled: false },
        ],
        pendingTasks: [],
        completedTaskCount: 0,
        hasOpenTasks: true,
        isRetired: true,
      }),
    ],
    retired: [
      makeMember({
        role: "scout-1",
        tier: "fast-scout",
        tierSummary: "Fast scout",
        roleInstructionsHeadline: "Initial codebase exploration",
        state: "retired",
        agentId: "agent-scout-1",
        activeTasks: [],
        pendingTasks: [],
        completedTaskCount: 3,
        hasOpenTasks: false,
        isRetired: true,
      }),
    ],
  };
  return {
    theme: darkTheme,
    compact: true,
    locale: "zh",
    runId: "run-1",
    captain: makeCaptain(),
    groups,
    focusedRole: null,
    onClearFocusedRole: vi.fn(),
    onOpenSession: vi.fn(),
    onJumpToTask: vi.fn(),
    onFilterTasksByRole: vi.fn(),
    onUpgradeMember: vi.fn(async () => undefined),
    onResumeCaptainWake: vi.fn(async () => undefined),
    ...overrides,
  };
}

describe("MembersView", () => {
  beforeEach(() => {
    clearHooks();
    mockLocale = "zh";
  });

  it("renders pinned Captain summary, active+open-task members, and collapsed retired section", () => {
    const props = makeProps({ captain: makeCaptain({ wakePaused: true }) });
    const tree = renderStateful(() => MembersView(props));

    assertNoNestedButtons(tree);

    const captainCard = findByTestId(tree, "orch-members-captain-card")[0]!;
    expect(captainCard).toBeDefined();
    expect(captainCard.props.accessibilityRole).toBe("summary");
    expect(collectText(captainCard)).toContain("claude/claude-opus-4-6");
    expect(findByTestId(captainCard, "orch-members-captain-wake-badge")).toHaveLength(1);
    expect(findByTestId(captainCard, "orch-members-captain-resume-wake-btn")).toHaveLength(1);

    // Primary group contains both active engineer and retired-with-open-task verifier
    expect(findByTestId(tree, "orch-member-card-lead-engineer")).toHaveLength(1);
    expect(findByTestId(tree, "orch-member-card-verifier")).toHaveLength(1);
    expect(findByTestId(tree, "orch-member-retired-open-verifier")).toHaveLength(1);

    // Pure retired scout is hidden until toggled open
    expect(findByTestId(tree, "orch-member-card-scout-1")).toHaveLength(0);
    const retiredToggle = findByTestId(tree, "orch-members-retired-toggle")[0]!;
    expect(retiredToggle.props.accessibilityRole).toBe("button");
    expect(retiredToggle.props.accessibilityState).toEqual({ expanded: false });
    expect((resolveStyle(retiredToggle).minHeight as number) >= 44).toBe(true);

    (retiredToggle.props.onPress as () => void)();
    const expandedTree = renderStateful(() => MembersView(props));
    expect(findByTestId(expandedTree, "orch-member-card-scout-1")).toHaveLength(1);
    expect(findByTestId(expandedTree, "orch-members-retired-toggle")[0]!.props.accessibilityState).toEqual({
      expanded: true,
    });
  });

  it("wires quick actions with >=44px touch targets and highlights focusedRole", async () => {
    const onOpenSession = vi.fn();
    const onJumpToTask = vi.fn();
    const onFilterTasksByRole = vi.fn();
    const onUpgradeMember = vi.fn(async () => undefined);
    const onClearFocusedRole = vi.fn();
    const onResumeCaptainWake = vi.fn(async () => undefined);
    const props = makeProps({
      captain: makeCaptain({ wakePaused: true }),
      focusedRole: "verifier",
      onOpenSession,
      onJumpToTask,
      onFilterTasksByRole,
      onUpgradeMember,
      onClearFocusedRole,
      onResumeCaptainWake,
    });

    const tree = renderStateful(() => MembersView(props));

    const highlightedCard = findByTestId(tree, "orch-member-card-verifier")[0]!;
    expect(resolveStyle(highlightedCard).borderColor).toBe(darkTheme.colors.accent);
    expect(findByTestId(highlightedCard, "orch-member-fallback-verifier")).toHaveLength(1);
    expect(collectText(highlightedCard)).toContain("fallback: flash-lite");

    const clearFocusBtn = findByTestId(tree, "orch-members-clear-focus-btn")[0]!;
    (clearFocusBtn.props.onPress as () => void)();
    expect(onClearFocusedRole).toHaveBeenCalledTimes(1);

    const openCapBtn = findByTestId(tree, "orch-members-captain-open-btn")[0]!;
    expect((resolveStyle(openCapBtn).minHeight as number) >= 44).toBe(true);
    (openCapBtn.props.onPress as () => void)();
    expect(onOpenSession).toHaveBeenCalledWith("cap-agent-1", "local");

    const resumeWakeBtn = findByTestId(tree, "orch-members-captain-resume-wake-btn")[0]!;
    expect((resolveStyle(resumeWakeBtn).minHeight as number) >= 44).toBe(true);
    (resumeWakeBtn.props.onPress as () => void)();
    expect(onResumeCaptainWake).toHaveBeenCalledTimes(1);

    const jumpTaskBtn = findByTestId(tree, "orch-member-jump-task-lead-engineer")[0]!;
    expect((resolveStyle(jumpTaskBtn).minHeight as number) >= 44).toBe(true);
    (jumpTaskBtn.props.onPress as () => void)();
    expect(onJumpToTask).toHaveBeenCalledWith("t-101");

    const openSessionBtn = findByTestId(tree, "orch-member-open-session-verifier")[0]!;
    expect((resolveStyle(openSessionBtn).minHeight as number) >= 44).toBe(true);
    (openSessionBtn.props.onPress as () => void)();
    expect(onOpenSession).toHaveBeenCalledWith("agent-rev-1", "host-remote");

    const viewTasksBtn = findByTestId(tree, "orch-member-view-tasks-lead-engineer")[0]!;
    expect((resolveStyle(viewTasksBtn).minHeight as number) >= 44).toBe(true);
    expect(collectText(viewTasksBtn)).toContain("(2)");
    (viewTasksBtn.props.onPress as () => void)();
    expect(onFilterTasksByRole).toHaveBeenCalledWith("lead-engineer");

    const upgradeBtn = findByTestId(tree, "orch-member-upgrade-lead-engineer")[0]!;
    expect((resolveStyle(upgradeBtn).minHeight as number) >= 44).toBe(true);
    (upgradeBtn.props.onPress as () => void)();
    await Promise.resolve();
    expect(onUpgradeMember).toHaveBeenCalledWith("lead-engineer", "t-101");
  });

  it("meets WCAG AA >= 4.5:1 contrast across dark and light themes and leaks no raw zh enums", () => {
    for (const theme of [darkTheme, lightTheme]) {
      clearHooks();
      const props = makeProps({ theme, focusedRole: "lead-engineer" });
      const initial = renderStateful(() => MembersView(props));
      assertAllTextContrast(initial, theme.colors.surface0);
      assertNoNestedButtons(initial);

      (findByTestId(initial, "orch-members-retired-toggle")[0]!.props.onPress as () => void)();
      const expanded = renderStateful(() => MembersView(props));
      assertAllTextContrast(expanded, theme.colors.surface0);
      assertNoNestedButtons(expanded);

      const zhText = collectText(expanded);
      expect(zhText).not.toMatch(/\b(working|blocked|idle|waiting_dependency)\b/);
    }
  });

  it("W3-F3: renders dismissible members actionError banner and disables upgrade when canUpgrade=false", () => {
    const onDismiss = vi.fn();
    const onUpgrade = vi.fn(async () => undefined);
    for (const theme of [darkTheme, lightTheme]) {
      clearHooks();
      const props = makeProps({
        theme,
        actionError: {
          scope: "members",
          code: "ERR_NO_UPGRADE_TIER",
          message: "No upgrade tier configured",
          hint: "Add upgradeTiers to topology",
        },
        onDismissActionError: onDismiss,
        onUpgradeMember: onUpgrade,
        groups: {
          active: [makeMember({ canUpgrade: false })],
          retired: [],
        },
      });
      const tree = renderStateful(() => MembersView(props));
      assertAllTextContrast(tree, theme.colors.surface0);
      expect(findByTestId(tree, "orch-members-error-banner")).toHaveLength(1);
      expect(collectText(tree)).toContain("No upgrade tier configured");
      const dismissBtn = findByTestId(tree, "orch-members-error-dismiss")[0]!;
      (dismissBtn.props.onPress as () => void)();
      const upgradeBtn = findByTestId(tree, "orch-member-upgrade-lead-engineer")[0]!;
      expect(upgradeBtn.props.disabled).toBe(true);
    }
    expect(onDismiss).toHaveBeenCalledTimes(2);
  });
});
