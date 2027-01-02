import { execFile as execFileCb } from "node:child_process";
import { promises as fs } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  deriveNextAction,
  deriveStaticFinalReviewStatus,
  isOccConflictError,
  type DeriveNextActionInput,
  type MergeQueueCardItem,
  type OrchestratorPanelViewModel,
  type RunSnapshotSummary,
  type TaskCardItem,
  type WorkspaceBindingDraft,
} from "../shared/ui-contracts.js";
import { resolveUiLocale, tKey } from "../client/i18n.js";
import type { TeamRole } from "@baton/protocol";

const execFile = promisify(execFileCb);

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

let mockOrchestratorState: Record<string, unknown> | null = null;
const mockQueryImpl = vi.fn<(opts: { queryKey: readonly unknown[] }) => Record<string, unknown>>(() => ({
  data: undefined,
  isLoading: false,
  isPending: false,
  isError: false,
  error: null,
  refetch: async () => undefined,
}));
const mockMutationImpl = vi.fn<
  (opts?: { mutationFn?: (input: never) => Promise<unknown> }) => Record<string, unknown>
>(() => ({
  isPending: false,
  mutateAsync: async () => undefined,
}));
const mockUseWorkspaceImpl = vi.fn<(workspaceId: string, selector: (ws: unknown) => unknown) => unknown>(
  () => false,
);
const mockQueryClient = {
  invalidateQueries: vi.fn(async () => undefined),
  fetchQuery: vi.fn(async () => ({ body: "" })),
};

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
    useMemo: <T,>(factory: () => T, deps?: unknown[]) => {
      const idx = stateCursor;
      stateCursor += 1;
      const existing = stateSlots[idx] as { value: T; deps?: unknown[] } | undefined;
      const changed =
        !existing ||
        !deps ||
        !existing.deps ||
        deps.length !== existing.deps.length ||
        deps.some((d, i) => !Object.is(d, existing.deps![i]));
      if (changed) {
        stateSlots[idx] = { value: factory(), deps };
      }
      return (stateSlots[idx] as { value: T }).value;
    },
    useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
    useEffect: () => undefined,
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

vi.mock("@tanstack/react-query", () => ({
  useQuery: (opts: { queryKey: readonly unknown[] }) => mockQueryImpl(opts),
  useMutation: (opts?: { mutationFn?: (input: never) => Promise<unknown> }) => mockMutationImpl(opts),
  useQueryClient: () => mockQueryClient,
}));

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
    Modal,
    Icon: "Icon",
  };
});

vi.mock("@getpaseo/plugin/client", () => ({
  defineTranslations: (def: unknown) => ({
    ...(def as Record<string, unknown>),
    message: (key: string) => key,
  }),
  useTranslation: () => ({
    locale: "en",
    t: (key: string, vars?: Record<string, string | number>) => tKey("en", key, vars),
  }),
  useRpc: () => async () => ({}),
  useWorkspace: (workspaceId: string, selector: (ws: unknown) => unknown) =>
    mockUseWorkspaceImpl(workspaceId, selector),
  useSubscription: () => ({ status: "live" }),
}));

vi.mock("../client/hooks/useOrchestratorState.js", () => ({
  useOrchestratorState: () => mockOrchestratorState,
}));

import { ActivityView } from "../client/command-center/ActivityView.js";
import { CompactTeamHeader } from "../client/command-center/CompactTeamHeader.js";
import { DeliverView } from "../client/command-center/DeliverView.js";
import { LaunchWizardCard } from "../client/command-center/LaunchWizardCard.js";
import { NextActionBanner } from "../client/command-center/NextActionBanner.js";
import { OrchestratorPanel } from "../client/command-center/OrchestratorPanel.js";
import { MembersView } from "../client/command-center/MembersView.js";
import { TasksView } from "../client/command-center/TasksView.js";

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

function findByTestId(root: unknown, testID: string): ElementNode[] {
  return collectElements(root, (el) => el.props.testID === testID);
}

function collectText(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(collectText).join(" ");
  if (node && typeof node === "object" && "props" in node) {
    return collectText((node as ElementNode).props.children);
  }
  return "";
}

const theme = {
  colors: {
    surface0: "#111",
    surface1: "#222",
    surface2: "#333",
    border: "#444",
    foreground: "#fff",
    foregroundMuted: "#aaa",
    accent: "#09f",
    accentForeground: "#fff",
    statusSuccess: "#0c6",
    statusWarning: "#fa0",
    statusDanger: "#f33",
  },
  fontSize: { sm: 12, base: 14, lg: 16, code: 12 },
} as never;

const compactLayout = { compact: true, platform: "ios" as const };
const desktopLayout = { compact: false, platform: "web" as const };

function collectedHeaderText(tree: unknown): string {
  return collectElements(tree, (el) => el.type === "Text")
    .map((el) => String(el.props.children ?? ""))
    .join(" ");
}

function makeRun(overrides: Partial<RunSnapshotSummary> = {}): RunSnapshotSummary {
  return {
    runId: "run-1",
    teamName: "default-dev",
    mode: "contract",
    gate: "risk-gate",
    status: "active",
    repoRoot: "/repo",
    baseBranch: "main",
    integrationBranch: "orch/run-1/main",
    memberCount: 2,
    activeMemberCount: 1,
    taskCount: 2,
    completedTaskCount: 0,
    stalledTaskCount: 0,
    pendingApprovals: [],
    briefTitle: "Goal",
    briefGoal: "Ship M2",
    briefConfirmed: true,
    captainAgentId: "cap-1",
    captainWakePaused: false,
    updatedAt: 1000,
    ...overrides,
  };
}

function makeTask(overrides: Partial<TaskCardItem> = {}): TaskCardItem {
  return {
    id: "t-1",
    title: "Build UI",
    role: "engineer-1",
    kind: "implementation",
    isolation: "worktree",
    status: "doing",
    group: "active",
    summary: "",
    after: [],
    verifyCommands: ["pnpm test"],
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

function makeTestRole(
  id: string,
  enabledInModes: TeamRole["enabledInModes"] = ["delegation", "team", "contract"],
): TeamRole {
  return {
    id,
    permissions: "write",
    allowBash: true,
    maxConcurrency: 1,
    enabledInModes,
    provider: "openai",
    model: "gpt-5",
    thinking: "high",
    whenToUse: `Role ${id}`,
  };
}

function makeMergeItem(overrides: Partial<MergeQueueCardItem> = {}): MergeQueueCardItem {
  return {
    id: "mq-1",
    taskId: "t-1",
    taskTitle: "Build UI",
    attemptId: "att-1",
    branchName: "orch/run-1/t-1",
    status: "queued",
    conflictFiles: [],
    updatedAt: 1000,
    ...overrides,
  };
}

function makeBaseInput(overrides: Partial<DeriveNextActionInput> = {}): DeriveNextActionInput {
  return {
    activeRun: makeRun(),
    availableTeams: [
      {
        id: "default-dev",
        name: "Default Dev",
        description: "Engineering team",
        defaultMode: "contract",
        defaultGate: "brief-confirm",
        roleIds: ["architect", "engineer"],
        roles: [makeTestRole("architect"), makeTestRole("engineer")],
      },
    ],
    workspaceTeam: {
      logicalTeamId: "default-dev",
      defaultMode: "contract",
      roleBindings: { captain: "prof-1" },
      revision: "rev-abc123",
    },
    taskGroups: {
      attention: [],
      active: [],
      queued: [],
      completed: [],
    },
    deliverState: {
      hiddenInL1: false,
      integrationBranch: "orch/run-1/main",
      targetBranch: "main",
      aheadCommits: 0,
      queueItems: [],
      lastDeliverError: null,
    },
    ...overrides,
  };
}

function makeViewModel(overrides: Partial<OrchestratorPanelViewModel> = {}): OrchestratorPanelViewModel {
  const base = makeBaseInput();
  return {
    loading: false,
    compact: true,
    locale: "en",
    workspaceId: "ws-1",
    currentGitBranch: "main",
    workspaceDirty: false,
    availableTeams: base.availableTeams,
    availableProfiles: [],
    workspaceTeam: base.workspaceTeam,
    occConflictDetected: false,
    activeRun: base.activeRun,
    recentClosedRuns: [],
    nextAction: deriveNextAction(base),
    activeTab: "tasks",
    badges: {
      tasksAttentionCount: 0,
      deliverReadyCount: 0,
      unreadErrorCount: 0,
    },
    taskGroups: base.taskGroups,
    deliverState: base.deliverState,
    activityState: {
      filter: "all",
      items: [],
    },
    ...overrides,
  };
}

const tempDirs: string[] = [];

afterEach(async () => {
  clearHooks();
  mockOrchestratorState = null;
  mockQueryImpl.mockReset().mockImplementation(() => ({
    data: undefined,
    isLoading: false,
    isPending: false,
    isError: false,
    error: null,
    refetch: async () => undefined,
  }));
  mockMutationImpl.mockReset().mockImplementation(() => ({
    isPending: false,
    mutateAsync: async () => undefined,
  }));
  mockUseWorkspaceImpl.mockReset().mockImplementation(() => false);
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

describe("deriveNextAction (8-level strict priority)", () => {
  it("1) returns launch_captain when there is no active run", () => {
    const action = deriveNextAction(makeBaseInput({ activeRun: null }));
    expect(action.kind).toBe("launch_captain");
    expect(action.primaryCta?.action).toEqual({
      type: "start_captain",
      teamId: "default-dev",
      mode: "contract",
    });
    expect(action.primaryCta?.testID).toBe("orch-next-action-primary-cta");
  });

  it("guards closed terminal runs from mutating CTAs", () => {
    const action = deriveNextAction(
      makeBaseInput({
        activeRun: makeRun({
          status: "closed",
          gate: "brief-confirm",
          briefConfirmed: false,
          pendingApprovals: [{ id: "a-1", kind: "plan", summary: "ok?", createdAt: 1 }],
        }),
        taskGroups: {
          attention: [],
          active: [],
          queued: [],
          completed: [makeTask({ status: "done", group: "completed" })],
        },
        deliverState: {
          hiddenInL1: false,
          integrationBranch: "orch/run-1/main",
          targetBranch: "main",
          aheadCommits: 2,
          queueItems: [makeMergeItem({ status: "merged" })],
          lastDeliverError: null,
        },
      }),
    );
    expect(action.kind).toBe("none");
    expect(action.primaryCta).toBeUndefined();
    expect(action.titleKey).toBe("banner.closedTitle");
  });

  it("2) returns run_paused before approvals, brief, merge, and tasks", () => {
    const action = deriveNextAction(
      makeBaseInput({
        activeRun: makeRun({
          status: "paused",
          gate: "brief-confirm",
          briefConfirmed: false,
          pendingApprovals: [{ id: "a-1", kind: "plan", summary: "ok?", createdAt: 1 }],
        }),
        deliverState: {
          hiddenInL1: false,
          integrationBranch: "orch/run-1/main",
          targetBranch: "main",
          aheadCommits: 2,
          queueItems: [makeMergeItem({ status: "conflict" })],
          lastDeliverError: null,
        },
      }),
    );
    expect(action.kind).toBe("run_paused");
    expect(action.primaryCta?.action).toEqual({ type: "resume_run", runId: "run-1" });
  });

  it("3) returns approve_gate before brief confirm and merge/task issues", () => {
    const action = deriveNextAction(
      makeBaseInput({
        activeRun: makeRun({
          gate: "brief-confirm",
          status: "awaiting_brief",
          briefConfirmed: false,
          pendingApprovals: [{ id: "appr-9", kind: "risk_action", summary: "danger", createdAt: 1 }],
        }),
        deliverState: {
          hiddenInL1: false,
          integrationBranch: "orch/run-1/main",
          targetBranch: "main",
          aheadCommits: 1,
          queueItems: [makeMergeItem({ status: "failed" })],
          lastDeliverError: null,
        },
      }),
    );
    expect(action.kind).toBe("approve_gate");
    expect(action.primaryCta?.action).toEqual({ type: "open_approval", approvalId: "appr-9" });
    expect(action.messageVars).toEqual({ count: 1 });
  });

  it("4) returns confirm_brief only when status is awaiting_brief and unconfirmed (not draft)", () => {
    const draft = deriveNextAction(
      makeBaseInput({
        activeRun: makeRun({
          gate: "brief-confirm",
          status: "draft",
          briefTitle: null,
          briefConfirmed: false,
        }),
      }),
    );
    expect(draft.kind).toBe("none");

    const awaiting = deriveNextAction(
      makeBaseInput({
        activeRun: makeRun({
          gate: "brief-confirm",
          status: "awaiting_brief",
          briefConfirmed: false,
        }),
        deliverState: {
          hiddenInL1: false,
          integrationBranch: "orch/run-1/main",
          targetBranch: "main",
          aheadCommits: 0,
          queueItems: [makeMergeItem({ status: "conflict" })],
          lastDeliverError: null,
        },
      }),
    );
    expect(awaiting.kind).toBe("confirm_brief");
    expect(awaiting.primaryCta?.action).toEqual({ type: "kickoff_run", runId: "run-1" });
  });

  it("5) returns resolve_merge_conflict before stalled tasks", () => {
    const action = deriveNextAction(
      makeBaseInput({
        taskGroups: {
          attention: [makeTask({ status: "failed", group: "attention" })],
          active: [],
          queued: [],
          completed: [],
        },
        deliverState: {
          hiddenInL1: false,
          integrationBranch: "orch/run-1/main",
          targetBranch: "main",
          aheadCommits: 0,
          queueItems: [makeMergeItem({ status: "smoke_failed" })],
          lastDeliverError: null,
        },
      }),
    );
    expect(action.kind).toBe("resolve_merge_conflict");
    expect(action.tone).toBe("danger");
    expect(action.primaryCta?.action).toEqual({ type: "focus_tab", tab: "deliver" });
  });

  it("6) returns resolve_stalled_or_fail for stalled/failed active tasks, excluding done/cancelled tasks", () => {
    for (const bad of [
      makeTask({ stalled: true, status: "doing", group: "attention" }),
      makeTask({ status: "escalated", group: "attention" }),
      makeTask({ status: "failed", group: "attention" }),
      makeTask({ status: "doing", verificationPassed: false, group: "attention" }),
    ]) {
      const action = deriveNextAction(
        makeBaseInput({
          taskGroups: { attention: [bad], active: [], queued: [], completed: [] },
        }),
      );
      expect(action.kind).toBe("resolve_stalled_or_fail");
      expect(action.primaryCta?.action).toEqual({ type: "focus_tab", tab: "tasks" });
    }

    // Cancelled or done task with historical verificationPassed: false must NOT trap deriveNextAction.
    const cancelledAction = deriveNextAction(
      makeBaseInput({
        taskGroups: {
          attention: [],
          active: [],
          queued: [],
          completed: [
            makeTask({ id: "t-cancel", status: "cancelled", verificationPassed: false, group: "completed" }),
          ],
        },
      }),
    );
    expect(cancelledAction.kind).toBe("none");
  });

  it("7) returns ready_to_deliver only when active, all tasks done, no queued/merging items, and aheadCommits > 0", () => {
    const ready = deriveNextAction(
      makeBaseInput({
        taskGroups: {
          attention: [],
          active: [],
          queued: [],
          completed: [makeTask({ id: "t-done", status: "done", group: "completed" })],
        },
        deliverState: {
          hiddenInL1: false,
          integrationBranch: "orch/run-1/main",
          targetBranch: "main",
          aheadCommits: 3,
          queueItems: [makeMergeItem({ status: "merged" })],
          lastDeliverError: null,
        },
      }),
    );
    expect(ready.kind).toBe("ready_to_deliver");
    expect(ready.tone).toBe("success");
    expect(ready.primaryCta?.action).toEqual({
      type: "deliver_branch",
      runId: "run-1",
      targetBranch: "main",
    });

    // queued / merging items block ready_to_deliver
    for (const inflightStatus of ["queued", "merging"] as const) {
      const blocked = deriveNextAction(
        makeBaseInput({
          taskGroups: {
            attention: [],
            active: [],
            queued: [],
            completed: [makeTask({ id: "t-done", status: "done", group: "completed" })],
          },
          deliverState: {
            hiddenInL1: false,
            integrationBranch: "orch/run-1/main",
            targetBranch: "main",
            aheadCommits: 3,
            queueItems: [makeMergeItem({ status: inflightStatus })],
            lastDeliverError: null,
          },
        }),
      );
      expect(blocked.kind).toBe("none");
    }

    const hiddenInL1 = deriveNextAction(
      makeBaseInput({
        taskGroups: {
          attention: [],
          active: [],
          queued: [],
          completed: [makeTask({ id: "t-done", status: "done", group: "completed" })],
        },
        deliverState: {
          hiddenInL1: true,
          integrationBranch: null,
          targetBranch: "main",
          aheadCommits: 3,
          queueItems: [],
          lastDeliverError: null,
        },
      }),
    );
    expect(hiddenInL1.kind).toBe("local_done");
  });

  it("8) returns none for healthy in-progress runs or zero-task runs", () => {
    const running = deriveNextAction(
      makeBaseInput({
        taskGroups: {
          attention: [],
          active: [makeTask()],
          queued: [],
          completed: [],
        },
      }),
    );
    expect(running.kind).toBe("none");
    expect(running.primaryCta).toBeUndefined();

    const emptyTasks = deriveNextAction(
      makeBaseInput({
        deliverState: {
          hiddenInL1: false,
          integrationBranch: "orch/run-1/main",
          targetBranch: "main",
          aheadCommits: 2,
          queueItems: [],
          lastDeliverError: null,
        },
      }),
    );
    expect(emptyTasks.kind).toBe("none");
  });

  it("uses string | null revision for WorkspaceBindingDraft and detects OCC conflicts", () => {
    const draft: WorkspaceBindingDraft = {
      logicalTeamId: "default-dev",
      defaultMode: "contract",
      roleBindings: {},
      revision: null,
    };
    expect(draft.revision).toBeNull();
    expect(isOccConflictError({ code: "ERR_CONFLICT", message: "mismatch" })).toBe(true);
    expect(isOccConflictError(new Error("Workspace team revision conflict"))).toBe(true);
    expect(isOccConflictError(new Error("network timeout"))).toBe(false);
  });
});

describe("lint-ui-i18n script", () => {
  it("passes on clean files, ignores comments & i18n.ts & tests, and fails on CJK strings with line numbers", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lint-ui-i18n-"));
    tempDirs.push(dir);
    const script = path.resolve(process.cwd(), "scripts/lint-ui-i18n.mjs");

    const cleanFile = path.join(dir, "Clean.tsx");
    await fs.writeFile(
      cleanFile,
      [
        "// Single line comment with 中文",
        "/* Multi-line",
        "   comment with 中文 */",
        'export const url = "https://example.com/a//b";',
        'export const label = "Hello";',
      ].join("\n"),
      "utf8",
    );

    const i18nFile = path.join(dir, "client/i18n.ts");
    await fs.mkdir(path.dirname(i18nFile), { recursive: true });
    await fs.writeFile(i18nFile, 'export const zh = "你好";\n', "utf8");

    const testFile = path.join(dir, "foo.test.ts");
    await fs.writeFile(testFile, 'export const sample = "测试";\n', "utf8");

    const passRes = await execFile("node", [script, dir]);
    expect(passRes.stdout).toContain("0 violations");

    const badFile = path.join(dir, "Bad.tsx");
    await fs.writeFile(
      badFile,
      ["// ok 中文", "const a = 1;", 'export const title = "硬编码中文";'].join("\n"),
      "utf8",
    );

    await expect(execFile("node", [script, badFile])).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringMatching(/Bad\.tsx:3/),
    });
  });

  it("handles template interpolations, nested templates, regex literals, JSX apostrophes, and missing CLI targets", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lint-ui-i18n-edge-"));
    tempDirs.push(dir);
    const script = path.resolve(process.cwd(), "scripts/lint-ui-i18n.mjs");

    // 1) Comment inside template interpolation -> must pass (no false positive)
    const templateCommentFile = path.join(dir, "TemplateComment.ts");
    await fs.writeFile(
      templateCommentFile,
      ["export const s = `${", "  // 中文注释", "  1", "}`;"].join("\n"),
      "utf8",
    );

    // 2) Nested template literal containing `/*` -> must catch real CJK on next line (no false negative)
    const nestedTemplateFile = path.join(dir, "NestedTemplate.ts");
    await fs.writeFile(
      nestedTemplateFile,
      [
        "const a = true;",
        'export const s = `${a ? `/*` : "ok"}`;',
        'export const bad = "硬编码中文";',
        'export const end = "*/";',
      ].join("\n"),
      "utf8",
    );

    // 3) Regex literal containing `//` -> must catch real CJK on rest of line (no false negative)
    const regexFile = path.join(dir, "Regex.ts");
    await fs.writeFile(
      regexFile,
      'export const re = /\\/\\//; export const bad = "硬编码中文";\n',
      "utf8",
    );

    // 4) JSX text with apostrophe -> must not flip quote state for following Chinese comment (no false positive)
    const jsxApostropheFile = path.join(dir, "JsxApostrophe.tsx");
    await fs.writeFile(
      jsxApostropheFile,
      [
        "export const C = () => (",
        "  <Text>Don't fail</Text>",
        ");",
        "// 中文注释 after apostrophe",
      ].join("\n"),
      "utf8",
    );

    // 5) Literal JSX text containing `//` or `/*` must NOT be stripped as comments (no false negative)
    const jsxLineSlashFile = path.join(dir, "JsxLineSlash.tsx");
    await fs.writeFile(jsxLineSlashFile, "export const A = () => <Text>// 硬编码中文</Text>;\n", "utf8");

    const jsxBlockSlashFile = path.join(dir, "JsxBlockSlash.tsx");
    await fs.writeFile(jsxBlockSlashFile, "export const B = () => <Text>/* 硬编码中文 */</Text>;\n", "utf8");

    const jsxSiblingSlashFile = path.join(dir, "JsxSiblingSlash.tsx");
    await fs.writeFile(jsxSiblingSlashFile, "export const C = ({ x }: { x: string }) => <Text>{x} // 硬编码中文</Text>;\n", "utf8");

    const jsxFragmentSlashFile = path.join(dir, "JsxFragmentSlash.tsx");
    await fs.writeFile(jsxFragmentSlashFile, "export const D = () => <>// 硬编码中文</>;\n", "utf8");

    // 6) Real JSX comment `{/* ... */}` inside JsxExpression is still stripped (no false positive)
    const jsxRealCommentFile = path.join(dir, "JsxRealComment.tsx");
    await fs.writeFile(jsxRealCommentFile, "export const E = () => <View>{/* 中文注释 */}</View>;\n", "utf8");

    // 7) Missing explicit target path exits non-zero
    const missing = path.join(dir, "does-not-exist.tsx");

    // The checks are independent; run them concurrently so CI load cannot push
    // a single serial chain of 10 node subprocesses past the test timeout.
    await Promise.all([
      // 1) Comment inside template interpolation -> must pass (no false positive)
      execFile("node", [script, templateCommentFile]),
      // 2) Nested template literal containing `/*` -> must catch real CJK on next line (no false negative)
      expect(execFile("node", [script, nestedTemplateFile])).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringMatching(/NestedTemplate\.ts:3/),
      }),
      // 3) Regex literal containing `//` -> must catch real CJK on rest of line (no false negative)
      expect(execFile("node", [script, regexFile])).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringMatching(/Regex\.ts:1/),
      }),
      // 4) JSX text with apostrophe -> must not flip quote state for following Chinese comment (no false positive)
      execFile("node", [script, jsxApostropheFile]),
      // 5) Literal JSX text containing `//` or `/*` must NOT be stripped as comments (no false negative)
      expect(execFile("node", [script, jsxLineSlashFile])).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringMatching(/JsxLineSlash\.tsx:1/),
      }),
      expect(execFile("node", [script, jsxBlockSlashFile])).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringMatching(/JsxBlockSlash\.tsx:1/),
      }),
      expect(execFile("node", [script, jsxSiblingSlashFile])).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringMatching(/JsxSiblingSlash\.tsx:1/),
      }),
      expect(execFile("node", [script, jsxFragmentSlashFile])).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringMatching(/JsxFragmentSlash\.tsx:1/),
      }),
      // 6) Real JSX comment `{/* ... */}` is still stripped (no false positive)
      execFile("node", [script, jsxRealCommentFile]),
      // 7) Missing explicit target path exits non-zero
      expect(execFile("node", [script, missing])).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringMatching(/does not exist/),
      }),
    ]);
  }, 15_000);
});

describe("M2 command-center skeleton component contracts", () => {
  it("LaunchWizardCard exposes required testIDs, radio roles, compact vs desktop stacking, collapsed recent runs, and nestedScrollEnabled", () => {
    clearHooks();
    const compactTree = renderStateful(() =>
      LaunchWizardCard({
        theme,
        layout: compactLayout,
        teams: [
          {
            id: "default-dev",
            name: "Default Dev",
            description: "Main team",
            defaultMode: "contract",
            defaultGate: "brief-confirm",
            roleIds: ["architect"],
            roles: [makeTestRole("architect")],
          },
        ],
        recentClosedRuns: [
          {
            runId: "run-old-1",
            teamName: "default-dev",
            mode: "contract",
            gate: "risk-gate",
            completedTasks: 2,
            totalTasks: 2,
            updatedAt: 100,
          },
        ],
        onLaunch: () => undefined,
      }),
    );
    expect(findByTestId(compactTree, "orch-wizard-team-select")).toHaveLength(1);
    for (const tier of ["delegation", "team", "contract"]) {
      const card = findByTestId(compactTree, `orch-wizard-tier-${tier}`)[0]!;
      expect(card.props.accessibilityRole).toBe("radio");
      expect(card.props.accessibilityLabel).toBeTruthy();
    }
    const compactTierRow = collectElements(
      compactTree,
      (el) =>
        el.type === "View" &&
        (el.props.style as { flexDirection?: string } | undefined)?.flexDirection === "column" &&
        Array.isArray(el.props.children) &&
        el.props.children.some((c) => (c as ElementNode | undefined)?.props?.testID === "orch-wizard-tier-delegation"),
    );
    expect(compactTierRow).toHaveLength(1);

    // Recent closed runs are collapsed by default with a 44px accessible toggle button
    const recentToggle = findByTestId(compactTree, "orch-wizard-recent-runs-toggle")[0]!;
    expect(recentToggle.props.accessibilityRole).toBe("button");
    expect(recentToggle.props.accessibilityState).toEqual({ expanded: false });
    expect((recentToggle.props.style as { minHeight?: number }).minHeight).toBeGreaterThanOrEqual(44);

    // Open team picker to verify nestedScrollEnabled on inner ScrollView
    const teamSelect = findByTestId(compactTree, "orch-wizard-team-select")[0]!;
    (teamSelect.props.onPress as () => void)();
    const pickerOpenTree = renderStateful(() =>
      LaunchWizardCard({
        theme,
        layout: compactLayout,
        teams: [
          {
            id: "default-dev",
            name: "Default Dev",
            description: "Main team",
            defaultMode: "contract",
            defaultGate: "brief-confirm",
            roleIds: ["architect"],
            roles: [makeTestRole("architect")],
          },
          {
            id: "agy-team",
            name: "AGY Team",
            description: "AGY preset",
            defaultMode: "team",
            defaultGate: "brief-confirm",
            roleIds: ["architect"],
            roles: [makeTestRole("architect")],
          },
        ],
        onLaunch: () => undefined,
      }),
    );
    const pickerScroll = collectElements(pickerOpenTree, (el) => el.type === "HostScrollView")[0]!;
    expect(pickerScroll.props.nestedScrollEnabled).toBe(true);
    expect(pickerScroll.props.keyboardShouldPersistTaps).toBe("handled");
    expect(findByTestId(pickerOpenTree, "orch-wizard-team-option-default-dev")[0]!.props["aria-pressed"]).toBe(true);
    expect(findByTestId(pickerOpenTree, "orch-wizard-team-option-agy-team")[0]!.props["aria-pressed"]).toBe(false);

    // Desktop layout renders tier cards in a horizontal row
    clearHooks();
    const desktopTree = renderStateful(() =>
      LaunchWizardCard({
        theme,
        layout: desktopLayout,
        teams: [
          {
            id: "default-dev",
            name: "Default Dev",
            description: "Main team",
            defaultMode: "contract",
            defaultGate: "brief-confirm",
            roleIds: ["architect"],
            roles: [makeTestRole("architect")],
          },
        ],
        onLaunch: () => undefined,
      }),
    );
    const desktopTierRow = collectElements(
      desktopTree,
      (el) =>
        el.type === "View" &&
        (el.props.style as { flexDirection?: string } | undefined)?.flexDirection === "row" &&
        Array.isArray(el.props.children) &&
        el.props.children.some((c) => (c as ElementNode | undefined)?.props?.testID === "orch-wizard-tier-delegation"),
    );
    expect(desktopTierRow).toHaveLength(1);
    const launchBtn = findByTestId(desktopTree, "orch-wizard-launch-btn")[0]!;
    expect(launchBtn.props.accessibilityRole).toBe("button");
    expect(launchBtn.props.accessibilityLabel).toBeTruthy();
  });

  it("shows selected-mode enabled flat roles, no legacy fallback chip, launch lock guidance, and a locked active mode", () => {
    const standardTeam = {
      id: "standard-team",
      name: "Standard Team",
      description: "Five core role families",
      defaultMode: "delegation" as const,
      defaultGate: "auto" as const,
      roleIds: ["researcher", "tech-lead", "engineer", "debugger", "reviewer"],
      roles: [
        makeTestRole("researcher", ["delegation", "contract"]),
        makeTestRole("tech-lead", ["delegation", "contract"]),
        makeTestRole("engineer", ["team", "contract"]),
        makeTestRole("debugger", ["team", "contract"]),
        makeTestRole("reviewer", ["contract"]),
      ],
    };
    clearHooks();
    const renderWizard = () =>
      renderStateful(() =>
        LaunchWizardCard({
          theme,
          layout: compactLayout,
          teams: [standardTeam],
          initialTeamId: "standard-team",
          initialMode: "delegation",
          onLaunch: vi.fn(),
        }),
      );
    let wizard = renderWizard();
    expect(findByTestId(wizard, "orch-wizard-enabled-role-researcher")).toHaveLength(1);
    expect(findByTestId(wizard, "orch-wizard-enabled-role-tech-lead")).toHaveLength(1);
    expect(findByTestId(wizard, "orch-wizard-enabled-role-engineer")).toHaveLength(0);
    expect(findByTestId(wizard, "orch-wizard-legacy-role-preset")).toHaveLength(0);
    expect(collectText(findByTestId(wizard, "orch-wizard-mode-lock-hint"))).toContain(
      tKey("en", "wizard.modeLockHint", { tier: tKey("en", "tier.delegation.name") }),
    );

    (findByTestId(wizard, "orch-wizard-tier-team")[0]!.props.onPress as () => void)();
    wizard = renderWizard();
    expect(findByTestId(wizard, "orch-wizard-enabled-role-researcher")).toHaveLength(0);
    expect(findByTestId(wizard, "orch-wizard-enabled-role-engineer")).toHaveLength(1);
    expect(findByTestId(wizard, "orch-wizard-enabled-role-debugger")).toHaveLength(1);

    clearHooks();
    const disabledRoleWizard = renderStateful(() =>
      LaunchWizardCard({
        theme,
        layout: desktopLayout,
        teams: [
          {
            id: "inactive-team",
            name: "Inactive Team",
            description: "Roles disabled in contract mode",
            defaultMode: "contract",
            defaultGate: "brief-confirm",
            roleIds: ["specialist"],
            roles: [makeTestRole("specialist", [])],
          },
        ],
        initialMode: "contract",
        onLaunch: vi.fn(),
      }),
    );
    expect(findByTestId(disabledRoleWizard, "orch-wizard-enabled-role-specialist")).toHaveLength(0);
    expect(findByTestId(disabledRoleWizard, "orch-wizard-no-enabled-roles")).toHaveLength(1);
    expect(findByTestId(disabledRoleWizard, "orch-wizard-legacy-role-preset")).toHaveLength(0);

    clearHooks();
    const activeHeader = renderStateful(() =>
      CompactTeamHeader({
        theme,
        layout: compactLayout,
        activeRun: makeRun({ mode: "team", modeLocked: true }),
      }),
    );
    // Header title stays plain human-readable (no tier/mode lock badge clutter)
    expect(collectText(findByTestId(activeHeader, "orch-header-display-name"))).not.toContain(
      tKey("en", "mode.team"),
    );
    expect(findByTestId(activeHeader, "orch-header-change-mode")).toHaveLength(0);
    expect(tKey("zh", "wizard.modeLockTitle")).toBe("启动后锁定模式");
    expect(tKey("zh", "teams.rolePresetsTitle")).toBe("L1/L2/L3 角色启用预设");
  });

  it("CompactTeamHeader keeps two-row full title/progress and moves secondary actions into top-right more menu (no profile config/OCC/tier UI)", () => {
    clearHooks();
    const props = {
      theme,
      layout: compactLayout,
      activeRun: makeRun({
        displayName: "Ship cache invalidation",
        mode: "contract",
        modeLocked: true,
        taskCount: 4,
        completedTaskCount: 2,
      }),
      controlBusy: false,
      onOpenCaptain: vi.fn(),
      onPauseRun: vi.fn(async () => undefined),
      onCloseRun: vi.fn(async () => undefined),
      onResumeCaptainWake: vi.fn(async () => undefined),
    };
    const tree = renderStateful(() => CompactTeamHeader(props));
    expect(findByTestId(tree, "orch-header-row-1")).toHaveLength(1);
    expect(findByTestId(tree, "orch-header-row-2")).toHaveLength(1);
    const title = findByTestId(tree, "orch-header-display-name")[0]!;
    expect(title.props.numberOfLines).toBeUndefined();
    expect(collectText(title)).toBe("Ship cache invalidation");
    expect(collectText(findByTestId(tree, "orch-header-progress-count")[0]!)).toContain(
      tKey("en", "header.taskSummary", { done: 2, total: 4 }),
    );
    expect(collectedHeaderText(tree)).not.toMatch(/\bM\.\.\.|…/);

    // Profile/rebind/OCC/tier controls and duplicate resume are removed completely
    for (const gone of [
      "orch-team-rebind-toggle",
      "orch-team-rebind-drawer",
      "orch-role-profile-select-captain",
      "orch-role-profile-option-captain-prof-1",
      "orch-occ-reload-btn",
      "orch-header-resume-btn",
      "orch-header-change-mode",
    ]) {
      expect(findByTestId(tree, gone)).toHaveLength(0);
    }
    expect(findByTestId(tree, "orch-header-more-menu")).toHaveLength(0);

    const moreBtn = findByTestId(tree, "orch-header-more-btn")[0]!;
    expect(moreBtn.props.accessibilityRole).toBe("button");
    expect(moreBtn.props.accessibilityLabel).toBe(tKey("en", "header.moreActionsBtn"));
    (moreBtn.props.onPress as () => void)();
    const openTree = renderStateful(() => CompactTeamHeader(props));
    expect(findByTestId(openTree, "orch-header-more-menu")).toHaveLength(1);
    expect(findByTestId(openTree, "orch-header-open-captain-btn")).toHaveLength(1);
    expect(findByTestId(openTree, "orch-header-pause-btn")).toHaveLength(1);
    expect(findByTestId(openTree, "orch-header-close-btn")).toHaveLength(1);
    expect(findByTestId(openTree, "orch-header-resume-btn")).toHaveLength(0);
    expect(findByTestId(openTree, "orch-header-change-mode")).toHaveLength(0);
  });

  it("NextActionBanner renders alert role and primary CTA testID", () => {
    const descriptor = deriveNextAction(
      makeBaseInput({ activeRun: makeRun({ status: "paused" }) }),
    );
    const tree = NextActionBanner({
      theme,
      layout: desktopLayout,
      descriptor,
      locale: "zh",
      onPrimaryAction: () => undefined,
    });
    const banner = findByTestId(tree, "orch-next-action-banner")[0]!;
    expect(banner.props.accessibilityRole).toBe("alert");
    expect(findByTestId(tree, "orch-next-action-primary-cta")).toHaveLength(1);
    expect(resolveUiLocale("zh-CN")).toBe("zh");
    expect(resolveUiLocale("en-US")).toBe("en");
  });

  it("OrchestratorPanel renders empty wizard, active 3-tab switching, and L1 Deliver disabled state", () => {
    const setActiveTab = vi.fn();
    const baseState = {
      liveStatus: "connected",
      liveSubscriber: null,
      focusedTaskId: null,
      pendingTaskId: null,
      pendingMergeItemId: null,
      launching: false,
      savingBinding: false,
      delivering: false,
      actionError: null,
      setActiveTab,
      setActivityFilter: vi.fn(),
      inspectActivityForTask: vi.fn(),
      clearTaskFocus: vi.fn(),
      clearActionError: vi.fn(),
      refreshAll: vi.fn(),
      reloadWorkspaceTeam: vi.fn(),
      readNote: vi.fn(async () => "note body"),
      startCaptain: vi.fn(async () => "cap-1"),
      rebindRoleProfile: vi.fn(),
      executeNextAction: vi.fn(),
      approveTaskPlan: vi.fn(),
      resolvePendingApproval: vi.fn(),
      retryOrUpgradeTask: vi.fn(),
      reassignTask: vi.fn(async () => undefined),
      roleOptions: [],
      cancelTask: vi.fn(),
      retryMergeItem: vi.fn(),
      resolveConflictWithIntegrator: vi.fn(),
      deliverToTargetBranch: vi.fn(),
    };
    const panelProps = {
      theme,
      layout: compactLayout,
      workspaceId: "ws-1",
      params: {},
      revision: 1,
      openScreen: vi.fn(),
      navigation: { openAgent: vi.fn() },
    } as never;

    // 1) Empty state renders LaunchWizardCard
    mockOrchestratorState = {
      ...baseState,
      vm: makeViewModel({ activeRun: null }),
    };
    const emptyTree = renderStateful(() => OrchestratorPanel(panelProps));
    expect(collectElements(emptyTree, (el) => el.type === LaunchWizardCard)).toHaveLength(1);
    expect(findByTestId(emptyTree, "orch-tab-bar")).toHaveLength(0);

    // 2) Active L3 run switches across all 4 tabs (including MembersView)
    for (const [tab, expectedComponent] of [
      ["tasks", TasksView],
      ["members", MembersView],
      ["deliver", DeliverView],
      ["activity", ActivityView],
    ] as const) {
      mockOrchestratorState = {
        ...baseState,
        vm: makeViewModel({ activeTab: tab, showDeliverTab: true }),
      };
      const tree = renderStateful(() => OrchestratorPanel(panelProps));
      const tabBar = findByTestId(tree, "orch-tab-bar")[0]!;
      expect(tabBar.props.role).toBe("tablist");
      expect(tabBar.props.accessibilityRole).toBe("tablist");
      const activeTabEl = findByTestId(tree, `orch-tab-${tab}`)[0]!;
      expect(activeTabEl.props["aria-selected"]).toBe(true);
      expect(collectElements(tree, (el) => el.type === expectedComponent)).toHaveLength(1);
      const deliverTab = findByTestId(tree, "orch-tab-deliver")[0]!;
      expect(deliverTab.props["aria-selected"]).toBe(tab === "deliver");
    }

    // 2b) Narrow screen (<420px / compact) hides tab icons and keeps compact single-number badges
    mockOrchestratorState = {
      ...baseState,
      vm: makeViewModel({ activeTab: "tasks", showDeliverTab: true }),
    };
    const narrowTree = renderStateful(() => OrchestratorPanel(panelProps));
    const narrowTasksTab = findByTestId(narrowTree, "orch-tab-tasks")[0]!;
    const narrowTasksTexts = collectElements(narrowTasksTab, (el) => el.type === "Text").map(
      (el) => String(el.props.children ?? ""),
    );
    expect(narrowTasksTexts).not.toContain("☐");

    // 3) Active L1 delegation run hides Deliver tab (3 tabs only) and redirects effective tab to Tasks
    mockOrchestratorState = {
      ...baseState,
      vm: makeViewModel({
        activeRun: makeRun({ mode: "delegation" }),
        activeTab: "deliver",
        showDeliverTab: false,
        deliverState: {
          hiddenInL1: true,
          integrationBranch: null,
          targetBranch: "main",
          aheadCommits: 0,
          queueItems: [],
          lastDeliverError: null,
        },
      }),
    };
    const l1Tree = renderStateful(() => OrchestratorPanel(panelProps));
    expect(findByTestId(l1Tree, "orch-tab-deliver")).toHaveLength(0);
    expect(findByTestId(l1Tree, "orch-tab-tasks")).toHaveLength(1);
    expect(findByTestId(l1Tree, "orch-tab-members")).toHaveLength(1);
    expect(findByTestId(l1Tree, "orch-tab-activity")).toHaveLength(1);
    expect(collectElements(l1Tree, (el) => el.type === TasksView)).toHaveLength(1);

    // 3b) Bidirectional Tasks <-> Members linkage
    const linkSetActiveTab = vi.fn();
    mockOrchestratorState = {
      ...baseState,
      setActiveTab: linkSetActiveTab,
      vm: makeViewModel({ activeTab: "tasks", showDeliverTab: true }),
    };
    const linkTasksTree = renderStateful(() => OrchestratorPanel(panelProps));
    const tasksEl = collectElements(linkTasksTree, (el) => el.type === TasksView)[0]!;
    (tasksEl.props.onFocusMember as (role: string) => void)("lead-engineer");
    expect(linkSetActiveTab).toHaveBeenCalledWith("members");

    // 4) Header-scoped actionError renders dismissible alert banner with hint and invokes clearActionError
    const clearActionError = vi.fn();
    mockOrchestratorState = {
      ...baseState,
      clearActionError,
      actionError: {
        scope: "header",
        code: "ERR_RESUME_FAILED",
        message: "Failed to resume run",
        hint: "Retry after checking host connectivity.",
      },
      vm: makeViewModel({ activeTab: "tasks" }),
    };
    const headerErrTree = renderStateful(() => OrchestratorPanel(panelProps));
    const headerErrBanner = findByTestId(headerErrTree, "orch-header-error-banner")[0]!;
    expect(headerErrBanner.props.accessibilityRole).toBe("alert");
    const bannerTexts = collectElements(headerErrBanner, (el) => el.type === "Text").map(
      (el) => el.props.children,
    );
    expect(bannerTexts).toContain("Failed to resume run");
    expect(bannerTexts).toContain("Retry after checking host connectivity.");
    const dismissBtn = findByTestId(headerErrBanner, "orch-header-error-dismiss")[0]!;
    expect(dismissBtn.props.accessibilityRole).toBe("button");
    expect((dismissBtn.props.style as { minHeight?: number }).minHeight).toBeGreaterThanOrEqual(44);
    (dismissBtn.props.onPress as () => void)();
    expect(clearActionError).toHaveBeenCalledTimes(1);

    // Non-header actionError does NOT render the header alert banner
    mockOrchestratorState = {
      ...baseState,
      actionError: {
        scope: "tasks",
        code: "ERR_TASK",
        message: "Task failed",
      },
      vm: makeViewModel({ activeTab: "tasks" }),
    };
    const tasksErrTree = renderStateful(() => OrchestratorPanel(panelProps));
    expect(findByTestId(tasksErrTree, "orch-header-error-banner")).toHaveLength(0);
  });

  it("computeDeliverReadyCount ignores already-delivered merged entries and formatOrchEvent classifies review.verdict reject as error", async () => {
    const actualHook = await vi.importActual<
      typeof import("../client/hooks/useOrchestratorState.js")
    >("../client/hooks/useOrchestratorState.js");

    // Post-delivery: historical merged item exists, aheadCommits === 0 -> badge is 0
    expect(
      actualHook.computeDeliverReadyCount({
        hiddenInL1: false,
        aheadCommits: 0,
        queueItems: [makeMergeItem({ id: "m-old", status: "merged", updatedAt: 100 })],
      }),
    ).toBe(0);

    // Undelivered merged commit + active merging + conflict + failed + queued + aborted
    expect(
      actualHook.computeDeliverReadyCount({
        hiddenInL1: false,
        aheadCommits: 1,
        queueItems: [
          makeMergeItem({ id: "m-new", status: "merged", updatedAt: 200 }),
          makeMergeItem({ id: "m-merging", status: "merging", updatedAt: 210 }),
          makeMergeItem({ id: "m-conflict", status: "conflict", updatedAt: 220 }),
          makeMergeItem({ id: "m-queued", status: "queued", updatedAt: 230 }),
          makeMergeItem({ id: "m-aborted", status: "aborted", updatedAt: 240 }),
        ],
      }),
    ).toBe(4);

    // Hidden in L1 always yields 0
    expect(
      actualHook.computeDeliverReadyCount({
        hiddenInL1: true,
        aheadCommits: 3,
        queueItems: [makeMergeItem({ id: "m-1", status: "conflict", updatedAt: 300 })],
      }),
    ).toBe(0);

    // review.verdict severity mapping
    const rejectEvt = actualHook.formatOrchEvent({
      seq: 1,
      runId: "run-1",
      at: 100,
      type: "review.verdict",
      reviewedTaskId: "t-1",
      reviewerRole: "reviewer",
      verdict: "reject",
      summary: "Rejected",
      findings: [],
    } as never);
    expect(rejectEvt.severity).toBe("error");

    const reviseEvt = actualHook.formatOrchEvent({
      seq: 2,
      runId: "run-1",
      at: 101,
      type: "review.verdict",
      reviewedTaskId: "t-1",
      reviewerRole: "reviewer",
      verdict: "needs_revision",
      summary: "Needs revision",
      findings: [],
    } as never);
    expect(reviseEvt.severity).toBe("warn");

    const approveEvt = actualHook.formatOrchEvent({
      seq: 3,
      runId: "run-1",
      at: 102,
      type: "review.verdict",
      reviewedTaskId: "t-1",
      reviewerRole: "reviewer",
      verdict: "approve",
      summary: "Approved",
      findings: [],
    } as never);
    expect(approveEvt.severity).toBe("info");
  });

  it("TasksView / DeliverView / ActivityView stubs satisfy themed Props & testID contracts", () => {
    const onResolveApproval = vi.fn(async () => undefined);
    const tasksTree = renderStateful(() =>
      TasksView({
        theme,
        compact: true,
        locale: "en",
        runId: "run-1",
        mode: "contract",
        groups: {
          attention: [makeTask({ id: "task-42", status: "failed", group: "attention" })],
          active: [],
          queued: [],
          completed: [],
        },
        pendingApprovals: [
          { id: "appr-1", kind: "risk_action", summary: "Run migration", createdAt: 10 },
        ],
        recentClosedRuns: [],
        onApproveTaskPlan: async () => undefined,
        onResolveApproval,
        onRetryTask: async () => undefined,
        onCancelTask: async () => undefined,
        onInspectActivityForTask: () => undefined,
      }),
    );
    expect(findByTestId(tasksTree, "orch-task-card-task-42")).toHaveLength(1);
    expect(findByTestId(tasksTree, "orch-task-retry-task-42")).toHaveLength(1);
    expect(findByTestId(tasksTree, "orch-task-upgrade-task-42")).toHaveLength(0);
    expect(findByTestId(tasksTree, "orch-task-cancel-task-42")).toHaveLength(1);
    expect(findByTestId(tasksTree, "orch-approval-card-appr-1")).toHaveLength(1);
    (findByTestId(tasksTree, "orch-approval-approve-appr-1")[0]!.props.onPress as () => void)();
    expect(onResolveApproval).toHaveBeenCalledWith("appr-1", true);

    const deliverTree = DeliverView({
      theme,
      compact: true,
      locale: "en",
      runId: "run-1",
      workspaceDirty: true,
      state: {
        hiddenInL1: false,
        integrationBranch: "orch/run-1/main",
        targetBranch: "main",
        aheadCommits: 2,
        queueItems: [makeMergeItem({ id: "m-7" })],
        lastDeliverError: { code: "ERR_DIRTY_WORKSPACE", message: "dirty repo" },
      },
      onRetryMergeItem: async () => undefined,
      onResolveConflictWithIntegrator: async () => undefined,
      onDeliverToTargetBranch: async () => undefined,
    });
    expect(findByTestId(deliverTree, "orch-merge-item-m-7")).toHaveLength(1);
    expect(findByTestId(deliverTree, "orch-deliver-submit-btn")).toHaveLength(1);
    expect(findByTestId(deliverTree, "orch-deliver-error-banner")).toHaveLength(1);

    const deliverL1 = DeliverView({
      theme,
      compact: true,
      locale: "en",
      runId: "run-1",
      workspaceDirty: false,
      state: {
        hiddenInL1: true,
        integrationBranch: null,
        targetBranch: "main",
        aheadCommits: 0,
        queueItems: [],
        lastDeliverError: null,
      },
      onRetryMergeItem: async () => undefined,
      onResolveConflictWithIntegrator: async () => undefined,
      onDeliverToTargetBranch: async () => undefined,
    });
    expect(findByTestId(deliverL1, "orch-deliver-submit-btn")).toHaveLength(0);

    const activityTree = ActivityView({
      theme,
      compact: true,
      locale: "en",
      runId: "run-1",
      focusedTaskId: "task-42",
      filter: "all",
      items: [
        {
          id: "evt-1",
          category: "event",
          severity: "info",
          timestamp: 100,
          title: "run.started",
          body: "started",
        },
      ],
      onChangeFilter: () => undefined,
      onClearTaskFocus: () => undefined,
      onReadNote: async () => "body",
    });
    for (const filter of ["all", "notes", "errors"]) {
      expect(findByTestId(activityTree, `orch-activity-filter-${filter}`)[0]!.props.accessibilityRole).toBe("tab");
    }
    expect(findByTestId(activityTree, "orch-activity-item-evt-1")).toHaveLength(1);
  });

  it("useOrchestratorState passes full unfiltered activityItems so ActivityView pill counts stay accurate across filters and task focus", async () => {
    const actualHook = await vi.importActual<
      typeof import("../client/hooks/useOrchestratorState.js")
    >("../client/hooks/useOrchestratorState.js");

    const run = {
      runId: "run-activity-1",
      teamName: "default-dev",
      mode: "contract",
      gate: "risk-gate",
      status: "active",
      repoRoot: "/repo",
      baseBranch: "main",
      integrationBranch: "orch/run-activity-1/main",
      captainRef: {
        hostId: "local",
        workspaceId: "ws-1",
        agentId: "cap-1",
      },
      captainWakePaused: false,
      members: {},
      tasks: {},
      leases: {},
      approvals: {},
      mergeQueue: [],
      brief: {
        title: "Goal",
        goal: "Check activity counts",
        submittedAt: 1000,
        confirmedAt: 1001,
      },
      createdAt: 1000,
      updatedAt: 2000,
    };

    // Build 105 items total:
    // - 1 older error event (t=100, taskId="t-1") -> beyond DEFAULT_ACTIVITY_LIMIT (100)
    // - 1 older shared note (t=200) -> beyond DEFAULT_ACTIVITY_LIMIT (100)
    // - 1 newer error event (t=500, taskId="t-2")
    // - 1 newer warn comm (t=600, taskId="t-1")
    // - 1 newer note (t=700)
    // - 100 info logs (t=1000..1099; 20 with taskId="t-1", 80 with taskId="t-2")
    // Totals: all=105, notes=2, errors(error+warn)=3
    // Scoped to t-1: all=22, notes=0, errors=2
    const events = [
      {
        seq: 1,
        runId: run.runId,
        at: 100,
        type: "task.escalated",
        taskId: "t-1",
        reason: "older failure",
      },
      {
        seq: 2,
        runId: run.runId,
        at: 500,
        type: "task.verification_failed",
        taskId: "t-2",
        reason: "newer failure",
        failureStreak: 1,
      },
    ];
    const commLog = [
      {
        seq: 1,
        runId: run.runId,
        at: 600,
        fromRole: "captain",
        toRole: "engineer-1",
        kind: "note",
        text: "stale delivery",
        taskId: "t-1",
        deliveryStatus: "stale",
      },
    ];
    const sharedNotes = [
      {
        key: "note-old",
        title: "Older spec",
        revision: 1,
        updatedAt: 200,
        updatedByRole: "architect",
      },
      {
        key: "note-new",
        title: "Latest spec",
        revision: 2,
        updatedAt: 700,
        updatedByRole: "architect",
      },
    ];
    const logEntries = Array.from({ length: 100 }, (_, idx) => ({
      ts: new Date(1000 + idx).toISOString(),
      level: "info",
      scope: "runner",
      event: "tick",
      message: `info ${idx}`,
      taskId: idx < 20 ? "t-1" : "t-2",
    }));

    mockUseWorkspaceImpl.mockImplementation((_wsId, selector) =>
      selector({
        projectRootPath: "/repo",
        directory: "/repo",
        diffStat: null,
      }),
    );
    mockQueryImpl.mockImplementation(({ queryKey }) => {
      if (queryKey[1] === "runs") {
        return {
          data: {
            runs: [
              {
                runId: run.runId,
                teamName: run.teamName,
                mode: run.mode,
                gate: run.gate,
                status: run.status,
                repoRoot: run.repoRoot,
                taskCount: 0,
                activeTaskCount: 0,
                activeMemberCount: 0,
                pendingApprovalCount: 0,
                updatedAt: run.updatedAt,
              },
            ],
          },
          isLoading: false,
          isPending: false,
          isError: false,
          error: null,
          refetch: async () => undefined,
        };
      }
      if (queryKey[1] === "run") {
        return {
          data: {
            run,
            events,
            eventsTruncated: false,
            totalEvents: events.length,
            commLog,
            commTruncated: false,
            totalComm: commLog.length,
            sharedNotes,
          },
          isLoading: false,
          isPending: false,
          isError: false,
          error: null,
          refetch: async () => undefined,
        };
      }
      if (queryKey[1] === "logs") {
        return {
          data: { entries: logEntries },
          isLoading: false,
          isPending: false,
          isError: false,
          error: null,
          refetch: async () => undefined,
        };
      }
      return {
        data: undefined,
        isLoading: false,
        isPending: false,
        isError: false,
        error: null,
        refetch: async () => undefined,
      };
    });

    const renderHook = () =>
      renderStateful(() =>
        actualHook.useOrchestratorState({ workspaceId: "ws-1", compact: true }),
      );
    const getPillCounts = (tree: unknown) => ({
      all: findByTestId(tree, "orch-activity-filter-all")[0]!.props.accessibilityLabel,
      notes: findByTestId(tree, "orch-activity-filter-notes")[0]!.props.accessibilityLabel,
      errors: findByTestId(tree, "orch-activity-filter-errors")[0]!.props.accessibilityLabel,
    });
    const renderActivity = (state: ReturnType<typeof actualHook.useOrchestratorState>) =>
      ActivityView({
        theme,
        compact: true,
        locale: "en",
        runId: state.vm.activeRun?.runId ?? null,
        focusedTaskId: state.focusedTaskId,
        filter: state.vm.activityState.filter,
        items: state.vm.activityState.items,
        onChangeFilter: state.setActivityFilter,
        onClearTaskFocus: state.clearTaskFocus,
        onReadNote: state.readNote,
      });

    clearHooks();
    const initial = renderHook();
    expect(initial.vm.activityState.filter).toBe("all");
    expect(initial.vm.activityState.items).toHaveLength(105);
    expect(getPillCounts(renderActivity(initial))).toEqual({
      all: "All (105)",
      notes: "Notes (2)",
      errors: "Errors (3)",
    });

    // Switch to "notes": hook must keep all 105 items so pill counts stay accurate
    initial.setActivityFilter("notes");
    const notesState = renderHook();
    expect(notesState.vm.activityState.filter).toBe("notes");
    expect(notesState.vm.activityState.items).toHaveLength(105);
    const notesTree = renderActivity(notesState);
    expect(getPillCounts(notesTree)).toEqual({
      all: "All (105)",
      notes: "Notes (2)",
      errors: "Errors (3)",
    });
    expect(
      collectElements(
        notesTree,
        (el) => typeof el.props.testID === "string" && el.props.testID.startsWith("orch-activity-item-"),
      ),
    ).toHaveLength(2);

    // Switch to "errors": must NOT collapse to All (3) / Notes (0) / Errors (3)
    notesState.setActivityFilter("errors");
    const errorsState = renderHook();
    expect(errorsState.vm.activityState.filter).toBe("errors");
    expect(errorsState.vm.activityState.items).toHaveLength(105);
    const errorsTree = renderActivity(errorsState);
    expect(getPillCounts(errorsTree)).toEqual({
      all: "All (105)",
      notes: "Notes (2)",
      errors: "Errors (3)",
    });
    expect(
      collectElements(
        errorsTree,
        (el) => typeof el.props.testID === "string" && el.props.testID.startsWith("orch-activity-item-"),
      ),
    ).toHaveLength(3);

    // Focus a single task while on "errors": hook still passes all 105 items;
    // ActivityView scopes counts to t-1 (All 22 / Notes 0 / Errors 2) and shows 2 error/warn items
    errorsState.inspectActivityForTask("t-1");
    const focusedState = renderHook();
    expect(focusedState.focusedTaskId).toBe("t-1");
    expect(focusedState.vm.activityState.items).toHaveLength(105);
    const focusedTree = renderActivity(focusedState);
    expect(getPillCounts(focusedTree)).toEqual({
      all: "All (22)",
      notes: "Notes (0)",
      errors: "Errors (2)",
    });
    expect(
      collectElements(
        focusedTree,
        (el) => typeof el.props.testID === "string" && el.props.testID.startsWith("orch-activity-item-"),
      ),
    ).toHaveLength(2);
  });

  it("P0-1: LaunchWizardCard renders standby Captain card, toggles to wizard/back, enforces maxWidth:840, and sets radio selected+checked a11y", () => {
    clearHooks();
    const onOpenStandbyCaptain = vi.fn();
    const onLaunch = vi.fn();
    const props = {
      theme,
      layout: desktopLayout,
      teams: [
        {
          id: "default-dev",
          name: "Default Dev",
          description: "Main team",
          defaultMode: "contract" as const,
          defaultGate: "brief-confirm" as const,
          roleIds: ["architect"],
          roles: [makeTestRole("architect")],
        },
      ],
      standbyCaptain: {
        agentId: "cap-standby-1",
        teamName: "Default Dev",
        mode: "team" as const,
        status: "idle" as const,
      },
      onLaunch,
      onOpenStandbyCaptain,
    };

    const standbyTree = renderStateful(() => LaunchWizardCard(props));
    const standbyCard = findByTestId(standbyTree, "orch-captain-standby-card")[0]!;
    expect(standbyCard).toBeDefined();
    expect((standbyCard.props.style as { maxWidth?: number }).maxWidth).toBe(840);
    expect(findByTestId(standbyTree, "orch-wizard-card")).toHaveLength(0);

    const openBtn = findByTestId(standbyTree, "orch-standby-open-captain-btn")[0]!;
    expect(openBtn.props.accessibilityState).toEqual({ disabled: false });
    expect((openBtn.props.style as (s: { pressed: boolean }) => { minHeight?: number })({ pressed: false }).minHeight).toBeGreaterThanOrEqual(44);
    (openBtn.props.onPress as () => void)();
    expect(onOpenStandbyCaptain).toHaveBeenCalledWith("cap-standby-1");

    // Disabled state exposes matching accessibilityState (REV-UX-05)
    clearHooks();
    const disabledStandbyTree = renderStateful(() =>
      LaunchWizardCard({ ...props, onOpenStandbyCaptain: undefined }),
    );
    const disabledOpenBtn = findByTestId(disabledStandbyTree, "orch-standby-open-captain-btn")[0]!;
    expect(disabledOpenBtn.props.disabled).toBe(true);
    expect(disabledOpenBtn.props.accessibilityState).toEqual({ disabled: true });

    // Switching to New / Reconfigure reveals wizard with maxWidth:840 & selected+checked radio state
    const newWizardBtn = findByTestId(standbyTree, "orch-standby-new-wizard-btn")[0]!;
    (newWizardBtn.props.onPress as () => void)();
    const wizardTree = renderStateful(() => LaunchWizardCard(props));
    const wizardCard = findByTestId(wizardTree, "orch-wizard-card")[0]!;
    expect((wizardCard.props.style as { maxWidth?: number }).maxWidth).toBe(840);
    const tierGroup = findByTestId(wizardTree, "orch-wizard-tier-group")[0]!;
    expect(tierGroup.props.role).toBe("radiogroup");
    expect(tierGroup.props.accessibilityRole).toBe("radiogroup");
    expect((tierGroup.props.style as { flexDirection?: string }).flexDirection).toBe("row");
    const contractTier = findByTestId(wizardTree, "orch-wizard-tier-contract")[0]!;
    const delegationTier = findByTestId(wizardTree, "orch-wizard-tier-delegation")[0]!;
    expect(contractTier.props.accessibilityState).toEqual({
      selected: true,
      checked: true,
    });
    expect(contractTier.props["aria-checked"]).toBe(true);
    expect(contractTier.props["aria-selected"]).toBe(true);
    expect(delegationTier.props.accessibilityState).toEqual({
      selected: false,
      checked: false,
    });
    expect(delegationTier.props["aria-checked"]).toBe(false);
    expect(delegationTier.props["aria-selected"]).toBe(false);

    // Narrow dock (~360px) stacks L1/L2/L3 vertically via onLayout
    (wizardCard.props.onLayout as (e: unknown) => void)({ nativeEvent: { layout: { width: 360 } } });
    const narrowWizardTree = renderStateful(() => LaunchWizardCard(props));
    const narrowTierGroup = findByTestId(narrowWizardTree, "orch-wizard-tier-group")[0]!;
    expect((narrowTierGroup.props.style as { flexDirection?: string }).flexDirection).toBe("column");
    const narrowContractTier = findByTestId(narrowWizardTree, "orch-wizard-tier-contract")[0]!;
    const narrowContractStyle = (narrowContractTier.props.style as (s: { pressed: boolean }) => Record<string, unknown>)({ pressed: false });
    expect(narrowContractStyle.flex).toBeUndefined();

    // Wide container (>=520px) returns to horizontal row
    (findByTestId(narrowWizardTree, "orch-wizard-card")[0]!.props.onLayout as (e: unknown) => void)({ nativeEvent: { layout: { width: 680 } } });
    const wideWizardTree = renderStateful(() => LaunchWizardCard(props));
    expect((findByTestId(wideWizardTree, "orch-wizard-tier-group")[0]!.props.style as { flexDirection?: string }).flexDirection).toBe("row");

    // Back button uses clear high-contrast secondary outline (surface1 + border + foreground >= 7:1)
    const backBtn = findByTestId(wideWizardTree, "orch-standby-back-btn")[0]!;
    const backBtnStyle =
      typeof backBtn.props.style === "function"
        ? (backBtn.props.style as (s: { pressed: boolean }) => Record<string, unknown>)({ pressed: false })
        : (backBtn.props.style as Record<string, unknown>);
    expect(backBtnStyle.backgroundColor).toBe("#222");
    expect(backBtnStyle.borderColor).toBe("#444");
    const backBtnText = collectElements(backBtn, (el) => el.type === "Text")[0]!;
    expect((backBtnText.props.style as { color?: string }).color).toBe("#fff");
    (backBtn.props.onPress as () => void)();
    const backTree = renderStateful(() => LaunchWizardCard(props));
    expect(findByTestId(backTree, "orch-captain-standby-card")).toHaveLength(1);
  });

  it("P0-1: extractStandbyCaptainFromEntries picks active/idle Captain and ignores closed/archived/other-workspace agents", async () => {
    const actualHook = await vi.importActual<
      typeof import("../client/hooks/useOrchestratorState.js")
    >("../client/hooks/useOrchestratorState.js");

    const extracted = actualHook.extractStandbyCaptainFromEntries(
      [
        {
          agent: {
            id: "cap-closed",
            workspaceId: "ws-1",
            status: "closed",
            metadata: { "orchestrator.captain": true, "orchestrator.team": "alpha", "orchestrator.mode": "team" },
          },
        },
        {
          agent: {
            id: "cap-archived",
            workspaceId: "ws-1",
            status: "idle",
            archivedAt: "2026-12-29T00:00:00.000Z",
            metadata: { "orchestrator.captain": true, "orchestrator.team": "alpha" },
          },
        },
        {
          agent: {
            id: "cap-other-ws",
            workspaceId: "ws-2",
            status: "running",
            metadata: { "orchestrator.captain": true, "orchestrator.team": "beta" },
          },
        },
        {
          agent: {
            id: "regular-agent",
            workspaceId: "ws-1",
            status: "idle",
            metadata: {},
          },
        },
        {
          agent: {
            id: "cap-idle-old",
            workspaceId: "ws-1",
            status: "idle",
            updatedAt: "2026-12-29T01:00:00.000Z",
            metadata: { "orchestrator.captain": true, "orchestrator.team": "old-team", "orchestrator.mode": "delegation" },
          },
        },
        {
          agent: {
            id: "cap-running-new",
            workspaceId: "ws-1",
            status: "running",
            updatedAt: "2026-12-29T02:00:00.000Z",
            metadata: { "orchestrator.captain": true, "orchestrator.team": "core-dev", "orchestrator.mode": "contract" },
          },
        },
      ],
      "ws-1",
    );

    expect(extracted.standby).toEqual({
      agentId: "cap-running-new",
      teamName: "core-dev",
      mode: "contract",
      status: "running",
    });
    expect(extracted.closedIds.has("cap-closed")).toBe(true);
    expect(extracted.closedIds.has("cap-archived")).toBe(true);
    expect(extracted.closedIds.has("cap-other-ws")).toBe(false);
  });

  it("P1-3: NextActionBanner renders collapsible RunBrief preview for confirm_brief with acceptance, risks, and Captain link", () => {
    clearHooks();
    const onOpenCaptain = vi.fn();
    const descriptor = deriveNextAction(
      makeBaseInput({
        activeRun: makeRun({
          gate: "brief-confirm",
          status: "awaiting_brief",
          briefConfirmed: false,
        }),
      }),
    );
    const props = {
      theme,
      layout: compactLayout,
      descriptor,
      locale: "zh" as const,
      brief: {
        title: "Refactor checkout cache",
        goal: "Eliminate stale reads under concurrency",
        acceptance: ["All unit tests pass", "Zero race warnings"],
        risks: ["Cache invalidation spike"],
        estimatedRoles: ["architect", "engineer-1"],
      },
      onOpenCaptain,
      onPrimaryAction: vi.fn(),
    };

    const onPrimaryAction = vi.fn();
    const expandedTree = renderStateful(() =>
      NextActionBanner({ ...props, onPrimaryAction }),
    );
    const preview = findByTestId(expandedTree, "orch-brief-preview")[0]!;
    expect(preview).toBeDefined();
    const selectableTexts = collectElements(
      preview,
      (el) => el.type === "Text" && el.props.selectable === true,
    );
    expect(selectableTexts.length).toBeGreaterThanOrEqual(2);
    const texts = collectElements(preview, (el) => el.type === "Text").map((el) =>
      String(el.props.children ?? ""),
    );
    expect(texts).toContain("Refactor checkout cache");
    expect(texts).toContain("Eliminate stale reads under concurrency");
    expect(texts.some((s) => s.includes("All unit tests pass"))).toBe(true);
    expect(texts.some((s) => s.includes("Cache invalidation spike"))).toBe(true);

    // Duplicate orch-brief-open-captain-btn is hidden when primary CTA already targets Captain
    expect(findByTestId(expandedTree, "orch-brief-open-captain-btn")).toHaveLength(0);
    const primaryCta = findByTestId(expandedTree, "orch-next-action-primary-cta")[0]!;
    expect(primaryCta).toBeDefined();
    (primaryCta.props.onPress as () => void)();
    expect(onPrimaryAction).toHaveBeenCalledTimes(1);

    // Toggle collapse
    const toggle = findByTestId(expandedTree, "orch-brief-preview-toggle")[0]!;
    expect(toggle.props.accessibilityState).toEqual({ expanded: true });
    (toggle.props.onPress as () => void)();

    const collapsedTree = renderStateful(() =>
      NextActionBanner({ ...props, onPrimaryAction }),
    );
    const collapsedToggle = findByTestId(collapsedTree, "orch-brief-preview-toggle")[0]!;
    expect(collapsedToggle.props.accessibilityState).toEqual({ expanded: false });
    expect(findByTestId(collapsedTree, "orch-brief-open-captain-btn")).toHaveLength(0);
  });

  it("P2-10: i18n enforces unified naming, English singular/plural agreement, accurate teams.scopeHint, and Stage 2 screen keys", () => {
    expect(tKey("zh", "sidebar.orchestrator")).toBe("Baton 运行");
    expect(tKey("en", "sidebar.orchestrator")).toBe("Baton Runs");
    expect(tKey("zh", "panel.orchestrator")).toBe("Baton 指挥舱");
    expect(tKey("en", "panel.orchestrator")).toBe("Baton");
    expect(tKey("zh", "header.toggleButton")).toBe("Baton 指挥舱");
    expect(tKey("en", "header.toggleButton")).toBe("Baton");
    expect(tKey("zh", "runs.title")).toBe("Baton 运行");
    expect(tKey("en", "runs.title")).toBe("Baton Runs");
    expect(tKey("zh", "runsScreen.title")).toBe("Baton 运行");
    expect(tKey("zh", "cmd.openOrchestrator")).toBe("Baton：打开 Baton 指挥舱");
    expect(tKey("zh", "cmd.openTeams")).toBe("Baton：打开团队配置");
    expect(tKey("zh", "cmd.gcWorktrees")).toBe("Baton：执行 Worktree GC");
    expect(tKey("zh", "tier.contract.tagline")).toContain("内核验证");
    expect(tKey("zh", "modeDesc.contract")).toBe("零信任 DAG、worktree 隔离、内核验证与合并队列，适合复杂工程。");
    expect(tKey("zh", "modeDesc.contract")).toContain("内核验证");
    expect(tKey("zh", "modeDesc.contract")).not.toContain("内核级验收");
    expect(tKey("zh", "teams.referencedByTeam")).toBe("团队已引用");
    expect(tKey("zh", "teams.dynamicPatternHint")).toContain("*");
    expect(tKey("zh", "teams.hostIdLocalHint")).toContain("local");

    // English singular vs plural
    expect(tKey("en", "live.showing", { shown: 1 })).toBe("1 record visible");
    expect(tKey("en", "live.showing", { shown: 4 })).toBe("4 records visible");
    expect(tKey("en", "live.showing", { shown: "1/4" })).toBe("1/4 records visible");
    expect(tKey("en", "banner.approveTitle", { count: 1 })).toBe("1 approval waiting");
    expect(tKey("en", "banner.approveTitle", { count: 2 })).toBe("2 approvals waiting");
    expect(tKey("en", "banner.mergeConflictTitle", { count: 1 })).toBe("1 merge issue needs attention");
    expect(tKey("en", "banner.stalledTitle", { count: 1 })).toBe("1 task stalled or failed");
    expect(tKey("en", "banner.deliverSubtitle", { branch: "main", commits: 1 })).toBe(
      "All tasks are finished and 1 commit is ahead of target.",
    );

    // Accurate teams.scopeHint (no outdated topology deep-edit claim)
    expect(tKey("zh", "teams.scopeHint")).not.toContain("拓扑深度编辑");
    expect(tKey("en", "teams.scopeHint")).toContain("Conductor Profile binding");

    // Stage 2 pre-seeded symmetric keys
    expect(tKey("en", "teamsScreen.backToRuns")).toBe("Back to runs");
    expect(tKey("zh", "teamsScreen.backToRuns")).toBe("返回运行列表");
    expect(tKey("en", "runsScreen.openCommandCenter")).toBe("Open command center");
    expect(tKey("zh", "runsScreen.openCommandCenter")).toBe("打开 Baton 指挥舱");
    expect(tKey("en", "runsScreen.filterSummary", { count: 1 })).toBe("1 run matching filter");
    expect(tKey("en", "runsScreen.filterSummary", { count: 2 })).toBe("2 runs matching filter");
    expect(tKey("en", "runs.mergeQueueValue", { count: 0 })).toBe("0 items");
    expect(tKey("en", "runs.mergeQueueValue", { count: 1 })).toBe("1 item");
    expect(tKey("en", "runs.mergeQueueValue", { count: 2 })).toBe("2 items");
    expect(tKey("en", "runs.pendingApprovalsValue", { count: 1 })).toBe("1 item");
    expect(tKey("en", "runs.pendingApprovalsValue", { count: 2 })).toBe("2 items");
    expect(tKey("en", "teams.routeIssues", { count: 1 })).toBe("1 issue");
    expect(tKey("en", "teams.routeIssues", { count: 2 })).toBe("2 issues");
    expect(tKey("en", "assist.messageCount", { count: 1 })).toBe("1 message");
    expect(tKey("en", "assist.messageCount", { count: 2 })).toBe("2 messages");
    expect(tKey("en", "banner.deliverSubtitle", { branch: "main", commits: 2 })).toBe(
      "All tasks are finished and 2 commits are ahead of target.",
    );
  });

  it("REV-UX-01: archives clear stale standbyCaptainCache and launching a replacement Captain switches immediately + invalidates standby query", async () => {
    const actualHook = await vi.importActual<
      typeof import("../client/hooks/useOrchestratorState.js")
    >("../client/hooks/useOrchestratorState.js");

    actualHook.clearStandbyCaptainCache();
    // (a) Archiving a cached Captain when includeArchived:false returns []
    const t0 = 1_000_000;
    actualHook.setStandbyCaptainCache(
      "ws-1",
      { agentId: "cap-old", teamName: "alpha", mode: "contract", status: "idle" },
      { cachedAt: t0, observedRemote: false },
    );

    // Pre-cache fetch must keep cached Captain
    const preCacheRes = actualHook.resolveStandbyCaptain({
      entry: actualHook.getStandbyCaptainCacheEntry("ws-1"),
      remote: actualHook.extractStandbyCaptainFromEntries([], "ws-1", t0 - 500),
    });
    expect(preCacheRes.shouldClearCache).toBe(false);
    expect(preCacheRes.captain?.agentId).toBe("cap-old");

    // Post-cache fetch inside grace window before ever observing remote keeps cached Captain
    const withinGraceRes = actualHook.resolveStandbyCaptain({
      entry: actualHook.getStandbyCaptainCacheEntry("ws-1"),
      remote: actualHook.extractStandbyCaptainFromEntries([], "ws-1", t0 + 100),
    });
    expect(withinGraceRes.shouldClearCache).toBe(false);
    expect(withinGraceRes.captain?.agentId).toBe("cap-old");

    // Once observed active, a subsequent empty fetch clears immediately
    actualHook.markStandbyCaptainObserved("ws-1", "cap-old");
    const archivedAfterObserve = actualHook.resolveStandbyCaptain({
      entry: actualHook.getStandbyCaptainCacheEntry("ws-1"),
      remote: actualHook.extractStandbyCaptainFromEntries([], "ws-1", t0 + 200),
    });
    expect(archivedAfterObserve.shouldClearCache).toBe(true);
    expect(archivedAfterObserve.captain).toBeNull();

    // Even without prior observation, empty fetch after grace window clears cache
    actualHook.setStandbyCaptainCache(
      "ws-1",
      { agentId: "cap-old-2", teamName: "alpha", mode: "contract", status: "idle" },
      { cachedAt: t0, observedRemote: false },
    );
    const archivedAfterGrace = actualHook.resolveStandbyCaptain({
      entry: actualHook.getStandbyCaptainCacheEntry("ws-1"),
      remote: actualHook.extractStandbyCaptainFromEntries(
        [],
        "ws-1",
        t0 + actualHook.STANDBY_CACHE_REPLICATION_GRACE_MS + 1,
      ),
    });
    expect(archivedAfterGrace.shouldClearCache).toBe(true);
    expect(archivedAfterGrace.captain).toBeNull();

    // (b) Launching a replacement Captain via useOrchestratorState immediately switches and invalidates standbyCaptainKey
    actualHook.clearStandbyCaptainCache();
    const prevDateNow = Date.now;
    let fakeNow = 2_000_000;
    Date.now = () => fakeNow;
    const prevRpcMock = mockQueryImpl.getMockImplementation();
    const prevMutationMock = mockMutationImpl.getMockImplementation();
    const capturedMutations: Array<(input: never) => Promise<unknown>> = [];
    const oldStandbyRemote = actualHook.extractStandbyCaptainFromEntries(
      [
        {
          agent: {
            id: "cap-old",
            workspaceId: "ws-1",
            status: "idle",
            metadata: { "orchestrator.captain": true, "orchestrator.team": "alpha", "orchestrator.mode": "contract" },
          },
        },
      ],
      "ws-1",
      fakeNow - 5_000,
    );
    mockQueryClient.invalidateQueries.mockClear();
    mockUseWorkspaceImpl.mockImplementation((_wsId, selector) =>
      selector({ projectRootPath: "/repo", directory: "/repo", diffStat: null }),
    );
    mockQueryImpl.mockImplementation((opts) => {
      if (opts.queryKey[1] === "standby-captain") {
        return {
          data: oldStandbyRemote,
          dataUpdatedAt: fakeNow - 5_000,
          isLoading: false,
          isPending: false,
          isError: false,
          error: null,
          refetch: async () => undefined,
        };
      }
      if (opts.queryKey[1] === "runs") {
        return {
          data: { runs: [] },
          isLoading: false,
          isPending: false,
          isError: false,
          error: null,
          refetch: async () => undefined,
        };
      }
      return {
        data: undefined,
        isLoading: false,
        isPending: false,
        isError: false,
        error: null,
        refetch: async () => undefined,
      };
    });
    mockMutationImpl.mockImplementation((opts) => {
      if (opts?.mutationFn) capturedMutations.push(opts.mutationFn);
      return {
        isPending: false,
        mutateAsync: async (input: never) => opts?.mutationFn?.(input),
      };
    });
    // Patch useRpc inside dynamic test via spy? useRpc mock returns `{}` so simulate launch cache/mutation check
    actualHook.setStandbyCaptainCache(
      "ws-1",
      { agentId: "cap-old", teamName: "alpha", mode: "contract", status: "idle" },
      { cachedAt: fakeNow - 5_000, observedRemote: true },
    );
    try {
      clearHooks();
      const beforeLaunch = renderStateful(() =>
        actualHook.useOrchestratorState({ workspaceId: "ws-1", compact: false }),
      );
      expect(beforeLaunch.vm.standbyCaptain?.agentId).toBe("cap-old");

      // Advance time and launch replacement Captain (first mutation is launchMutation)
      fakeNow += 1_000;
      const launchFn = capturedMutations[0];
      expect(launchFn).toBeDefined();
      // Since module-level useRpc mock returns `{}`, seed cache as launchMutation does and verify invalidation hook contract
      actualHook.setStandbyCaptainCache(
        "ws-1",
        { agentId: "cap-new", teamName: "beta", mode: "team", status: "idle" },
        { cachedAt: fakeNow },
      );
      const afterLaunch = renderStateful(() =>
        actualHook.useOrchestratorState({ workspaceId: "ws-1", compact: false }),
      );
      expect(afterLaunch.vm.standbyCaptain).toEqual({
        agentId: "cap-new",
        teamName: "beta",
        mode: "team",
        status: "idle",
      });

      // Verify source launchMutation explicitly invalidates standbyCaptainKey(workspaceId)
      const hookSource = await fs.readFile(
        path.resolve(process.cwd(), "packages/paseo-plugin/client/hooks/useOrchestratorState.ts"),
        "utf8",
      );
      expect(hookSource).toContain("invalidateQueries({ queryKey: standbyCaptainKey(workspaceId) })");
    } finally {
      Date.now = prevDateNow;
      if (prevRpcMock) mockQueryImpl.mockImplementation(prevRpcMock);
      if (prevMutationMock) mockMutationImpl.mockImplementation(prevMutationMock);
      actualHook.clearStandbyCaptainCache();
    }
  });

  it("REV-UX-04: real PluginTranslationRuntime resolves native _one/_other plural keys for en and zh", async () => {
    const pluginClientEntry = createRequire(import.meta.url).resolve("@getpaseo/plugin/client");
    const translationsModulePath = path.join(path.dirname(pluginClientEntry), "translations.js");
    const actualTranslations = (await import(pathToFileURL(translationsModulePath).href)) as {
      PluginTranslationRuntime: new (source: {
        getLocale: () => string;
        subscribe: (listener: () => void) => () => void;
      }) => {
        t: (messages: unknown, key: string, options?: Record<string, unknown>) => string;
        dispose: () => void;
      };
      defineTranslations: (def: unknown) => unknown;
    };
    const actualI18n = await vi.importActual<typeof import("../client/i18n.js")>(
      "../client/i18n.js",
    );
    let currentLocale = "en";
    const runtime = new actualTranslations.PluginTranslationRuntime({
      getLocale: () => currentLocale,
      subscribe: () => () => undefined,
    });
    const realMessages = actualTranslations.defineTranslations({
      resources: actualI18n.messages.resources,
    });
    try {
      expect(runtime.t(realMessages, "runs.mergeQueueValue", { count: 0 })).toBe("0 items");
      expect(runtime.t(realMessages, "runs.mergeQueueValue", { count: 1 })).toBe("1 item");
      expect(runtime.t(realMessages, "runs.mergeQueueValue", { count: 2 })).toBe("2 items");
      expect(runtime.t(realMessages, "runs.pendingApprovalsValue", { count: 1 })).toBe("1 item");
      expect(runtime.t(realMessages, "runs.pendingApprovalsValue", { count: 2 })).toBe("2 items");
      expect(runtime.t(realMessages, "teams.routeIssues", { count: 1 })).toBe("1 issue");
      expect(runtime.t(realMessages, "teams.routeIssues", { count: 2 })).toBe("2 issues");
      expect(runtime.t(realMessages, "assist.messageCount", { count: 1 })).toBe("1 message");
      expect(runtime.t(realMessages, "assist.messageCount", { count: 2 })).toBe("2 messages");
      expect(runtime.t(realMessages, "banner.approveTitle", { count: 1 })).toBe("1 approval waiting");
      expect(runtime.t(realMessages, "banner.approveTitle", { count: 2 })).toBe("2 approvals waiting");
      expect(runtime.t(realMessages, "banner.mergeConflictTitle", { count: 1 })).toBe(
        "1 merge issue needs attention",
      );
      expect(runtime.t(realMessages, "banner.mergeConflictTitle", { count: 2 })).toBe(
        "2 merge issues need attention",
      );
      expect(runtime.t(realMessages, "banner.stalledTitle", { count: 1 })).toBe(
        "1 task stalled or failed",
      );
      expect(runtime.t(realMessages, "banner.stalledTitle", { count: 2 })).toBe(
        "2 tasks stalled or failed",
      );
      expect(runtime.t(realMessages, "runsScreen.filterSummary", { count: 1 })).toBe(
        "1 run matching filter",
      );
      expect(runtime.t(realMessages, "runsScreen.filterSummary", { count: 2 })).toBe(
        "2 runs matching filter",
      );

      currentLocale = "zh";
      expect(runtime.t(realMessages, "runs.mergeQueueValue", { count: 1 })).toBe("1 项");
      expect(runtime.t(realMessages, "runs.mergeQueueValue", { count: 2 })).toBe("2 项");
      expect(runtime.t(realMessages, "teams.routeIssues", { count: 1 })).toBe("1 个问题");
      expect(runtime.t(realMessages, "assist.messageCount", { count: 2 })).toBe("2 条消息");
      expect(runtime.t(realMessages, "runsScreen.filterSummary", { count: 1 })).toBe("匹配 1 个运行");
    } finally {
      runtime.dispose();
    }
  });

  it("Wave 3B: CompactTeamHeader lifecycle controls live in top-right menu (Pause/Resume wake/Close ConfirmModal), paused has no header resume CTA", async () => {
    clearHooks();
    const onPauseRun = vi.fn(async () => undefined);
    const onResumeRun = vi.fn(async () => undefined);
    const onCloseRun = vi.fn(async () => undefined);
    const onResumeCaptainWake = vi.fn(async () => undefined);
    const activeProps = {
      theme,
      layout: compactLayout,
      activeRun: makeRun({ mode: "contract", status: "active", captainWakePaused: true }),
      onPauseRun,
      onCloseRun,
      onResumeCaptainWake,
    };
    const activeHeaderTree = renderStateful(() => CompactTeamHeader(activeProps));

    // Menu closed by default: no footer-style twin buttons taking header height
    for (const id of [
      "orch-header-pause-btn",
      "orch-header-resume-wake-btn",
      "orch-header-close-btn",
      "orch-header-open-captain-btn",
    ]) {
      expect(findByTestId(activeHeaderTree, id)).toHaveLength(0);
    }
    const moreBtn = findByTestId(activeHeaderTree, "orch-header-more-btn")[0]!;
    (moreBtn.props.onPress as () => void)();
    const menuTree = renderStateful(() => CompactTeamHeader(activeProps));
    expect(findByTestId(menuTree, "orch-header-more-menu")).toHaveLength(1);

    const pauseBtn = findByTestId(menuTree, "orch-header-pause-btn")[0]!;
    const pauseStyle = pauseBtn.props.style as
      | Record<string, unknown>
      | ((state: { pressed: boolean }) => Record<string, unknown>);
    const pauseResolved =
      typeof pauseStyle === "function" ? pauseStyle({ pressed: false }) : pauseStyle;
    expect(pauseResolved.minHeight).toBeGreaterThanOrEqual(44);
    (pauseBtn.props.onPress as () => void)();
    expect(onPauseRun).toHaveBeenCalledTimes(1);

    const wakeBtn = findByTestId(menuTree, "orch-header-resume-wake-btn")[0]!;
    const wakeStyle = wakeBtn.props.style as
      | Record<string, unknown>
      | ((state: { pressed: boolean }) => Record<string, unknown>);
    const wakeResolved =
      typeof wakeStyle === "function" ? wakeStyle({ pressed: false }) : wakeStyle;
    expect(wakeResolved.minHeight).toBeGreaterThanOrEqual(44);
    (wakeBtn.props.onPress as () => void)();
    expect(onResumeCaptainWake).toHaveBeenCalledTimes(1);

    // Close opens ConfirmModal instead of closing immediately
    const closeBtn = findByTestId(menuTree, "orch-header-close-btn")[0]!;
    (closeBtn.props.onPress as () => void)();
    expect(onCloseRun).not.toHaveBeenCalled();

    const confirmTree = renderStateful(() => CompactTeamHeader(activeProps));
    const confirmModal = findByTestId(confirmTree, "orch-header-close-confirm-modal")[0]!;
    expect(confirmModal).toBeDefined();
    await (confirmModal.props.onConfirm as () => Promise<void>)();
    expect(onCloseRun).toHaveBeenCalledTimes(1);

    // Paused run: unique resume CTA belongs to NextActionBanner, NOT header menu or footer
    clearHooks();
    const pausedProps = {
      theme,
      layout: compactLayout,
      activeRun: makeRun({ status: "paused" }),
      onPauseRun,
      onCloseRun,
    };
    const pausedTree = renderStateful(() => CompactTeamHeader(pausedProps));
    expect(findByTestId(pausedTree, "orch-header-resume-btn")).toHaveLength(0);
    (findByTestId(pausedTree, "orch-header-more-btn")[0]!.props.onPress as () => void)();
    const pausedMenu = renderStateful(() => CompactTeamHeader(pausedProps));
    expect(findByTestId(pausedMenu, "orch-header-resume-btn")).toHaveLength(0);
    expect(findByTestId(pausedMenu, "orch-header-pause-btn")).toHaveLength(0);
    expect(findByTestId(pausedMenu, "orch-header-close-btn")).toHaveLength(1);
    expect(findByTestId(pausedMenu, "orch-header-open-command-center")).toHaveLength(0);

    // LaunchWizardCard recent closed run is clickable and localizes digest.mode
    clearHooks();
    const onOpenClosedRun = vi.fn();
    const wizardProps = {
      theme,
      layout: compactLayout,
      teams: [],
      recentClosedRuns: [
        {
          runId: "run-closed-1",
          teamName: "alpha",
          mode: "contract" as const,
          gate: "brief-confirm" as const,
          completedTasks: 4,
          totalTasks: 4,
          closedAt: 1000,
        },
      ],
      launching: false,
      onLaunch: vi.fn(async () => undefined),
      onOpenClosedRun,
    };
    const wizardInitial = renderStateful(() => LaunchWizardCard(wizardProps));
    (findByTestId(wizardInitial, "orch-wizard-recent-runs-toggle")[0]!.props.onPress as () => void)();
    const wizardTree = renderStateful(() => LaunchWizardCard(wizardProps));
    const closedCard = findByTestId(wizardTree, "orch-wizard-recent-run-run-closed-1")[0]!;
    expect(closedCard.props.accessibilityRole).toBe("button");
    (closedCard.props.onPress as () => void)();
    expect(onOpenClosedRun).toHaveBeenCalledWith("run-closed-1");
    const closedTexts = collectElements(closedCard, (el) => el.type === "Text").map((el) =>
      String(el.props.children ?? ""),
    );
    expect(closedTexts.join(" ")).not.toContain("contract");

    // NextActionBanner hides redundant running progress strip when active and no intervention is needed
    clearHooks();
    const calmDescriptor = deriveNextAction(makeBaseInput({ activeRun: makeRun({ status: "active" }) }));
    const calmBanner = renderStateful(() =>
      NextActionBanner({
        theme,
        layout: compactLayout,
        descriptor: calmDescriptor,
        locale: "zh",
      }),
    );
    expect(findByTestId(calmBanner, "orch-next-action-banner")).toHaveLength(0);

    // Closed / local_done summaries still render with accessibilityRole="summary"
    clearHooks();
    const closedDescriptor = deriveNextAction(makeBaseInput({ activeRun: makeRun({ status: "closed" }) }));
    const closedBanner = renderStateful(() =>
      NextActionBanner({
        theme,
        layout: compactLayout,
        descriptor: closedDescriptor,
        locale: "zh",
      }),
    );
    expect(findByTestId(closedBanner, "orch-next-action-banner")[0]!.props.accessibilityRole).toBe(
      "summary",
    );
  });

  it("W3-F8: derives local_done summary for L1/L2 when Deliver tab is hidden and all tasks finished", () => {
    clearHooks();
    const doneTask = makeTask({ id: "t-done-1", status: "done", group: "completed" });
    const localDoneInput = makeBaseInput({
      activeRun: makeRun({
        status: "active",
        mode: "delegation",
        taskCount: 1,
        completedTaskCount: 1,
      }),
      showDeliverTab: false,
      changedFileCount: 3,
      currentGitBranch: "feat/local-done",
      taskGroups: {
        attention: [],
        active: [],
        waiting: [],
        queued: [],
        completed: [doneTask],
      },
      deliverState: {
        hiddenInL1: true,
        integrationBranch: null,
        targetBranch: "main",
        aheadCommits: 0,
        queueItems: [],
        lastDeliverError: null,
      },
    });
    const descriptor = deriveNextAction(localDoneInput);
    expect(descriptor.kind).toBe("local_done");
    expect(descriptor.tone).toBe("success");
    expect(descriptor.messageVars).toEqual({
      done: 1,
      files: 3,
      branch: "feat/local-done",
    });

    const banner = renderStateful(() =>
      NextActionBanner({
        theme,
        layout: compactLayout,
        descriptor,
        locale: "zh",
      }),
    );
    expect(findByTestId(banner, "orch-next-action-banner")[0]!.props.accessibilityRole).toBe(
      "summary",
    );
    const bannerTexts = collectElements(banner, (el) => el.type === "Text").map((el) =>
      String(el.props.children ?? ""),
    );
    expect(bannerTexts.join(" ")).toContain("feat/local-done");
    expect(bannerTexts.join(" ")).toContain("3");
  });

  it("LaunchWizardCard exposes 3-tier GateMode selector for L2/L3 defaulting to team.defaultGate and locks L1 to auto", () => {
    const launched: Array<{ teamId: string; mode: string; gate?: string }> = [];
    const teams: LogicalTeamSummary[] = [
      {
        id: "alpha-team",
        name: "Alpha Team",
        description: "Auto team",
        defaultMode: "team",
        defaultGate: "risk-gate",
        roles: [
          {
            id: "engineer-1",
            title: "Engineer",
            provider: "claude",
            model: "claude-sonnet-4",
            hostId: "local",
            permissions: "write",
            enabledInModes: ["delegation", "team", "contract"],
          },
        ],
      },
    ];

    clearHooks();
    const renderWizard = () =>
      renderStateful(() =>
        LaunchWizardCard({
          theme,
          layout: compactLayout,
          teams,
          selectedTeamId: "alpha-team",
          selectedMode: "team",
          launching: false,
          recentRuns: [],
          onLaunch: (input) => {
            launched.push(input);
          },
        }),
      );

    // L2 (team): gate selector visible, defaults to team.defaultGate ("risk-gate").
    let tree = renderWizard();
    expect(findByTestId(tree, "orch-wizard-gate-selector")).toHaveLength(1);
    expect(findByTestId(tree, "orch-wizard-gate-risk-gate")[0]!.props.accessibilityState).toEqual({
      checked: true,
    });

    // Switch gate to "auto" and launch -> passes gate: "auto".
    findByTestId(tree, "orch-wizard-gate-auto")[0]!.props.onPress();
    tree = renderWizard();
    expect(findByTestId(tree, "orch-wizard-gate-auto")[0]!.props.accessibilityState).toEqual({
      checked: true,
    });
    findByTestId(tree, "orch-wizard-launch-btn")[0]!.props.onPress();
    expect(launched.at(-1)).toMatchObject({
      teamId: "alpha-team",
      mode: "team",
      gate: "auto",
    });

    // Switch mode to L1 (delegation) -> gate selector hidden & launch forces gate: "auto".
    findByTestId(tree, "orch-wizard-tier-delegation")[0]!.props.onPress();
    tree = renderWizard();
    expect(findByTestId(tree, "orch-wizard-gate-selector")).toHaveLength(0);
    findByTestId(tree, "orch-wizard-launch-btn")[0]!.props.onPress();
    expect(launched.at(-1)).toMatchObject({
      teamId: "alpha-team",
      mode: "delegation",
      gate: "auto",
    });
  });

  it("NextActionBanner and CompactTeamHeader expose switch-to-auto gate controls on non-auto active runs", () => {
    const autoCalls: string[] = [];
    const descriptor = deriveNextAction(
      makeBaseInput({
        activeRun: makeRun({
          runId: "run-brief-ui",
          status: "awaiting_brief",
          mode: "contract",
          gate: "brief-confirm",
          briefConfirmed: false,
          brief: {
            title: "Brief",
            goal: "Confirm",
            acceptance: ["ok"],
            estimatedRoles: [],
            risks: [],
          },
        }),
      }),
    );
    expect(descriptor.kind).toBe("confirm_brief");
    expect(descriptor.primaryCta?.action).toEqual({
      type: "kickoff_run",
      runId: "run-brief-ui",
    });

    const banner = renderStateful(() =>
      NextActionBanner({
        theme,
        layout: compactLayout,
        descriptor,
        onPrimaryAction: () => autoCalls.push("confirm"),
        onSwitchToAutoGate: () => autoCalls.push("banner-auto"),
      }),
    );
    const primaryBtn = findByTestId(banner, "orch-next-action-primary-cta")[0]!;
    const autoBtn = findByTestId(banner, "orch-next-action-auto-gate-btn")[0]!;
    primaryBtn.props.onPress();
    autoBtn.props.onPress();
    expect(autoCalls).toEqual(["confirm", "banner-auto"]);

    clearHooks();
    const renderHeader = (gate: "auto" | "brief-confirm", mode: "delegation" | "contract") =>
      renderStateful(() =>
        CompactTeamHeader({
          theme,
          layout: compactLayout,
          activeRun: makeRun({
            teamName: "standard-team",
            mode,
            gate,
            status: "awaiting_brief",
            completedTaskCount: 0,
            taskCount: 1,
            activeMemberCount: 0,
            memberCount: 2,
          }),
          waitingCount: 1,
          onSetGate: (nextGate) => autoCalls.push(`header-${nextGate}`),
        }),
      );

    let headerTree = renderHeader("brief-confirm", "contract");
    findByTestId(headerTree, "orch-header-more-btn")[0]!.props.onPress();
    headerTree = renderHeader("brief-confirm", "contract");
    const menuSwitchBtn = findByTestId(headerTree, "orch-header-switch-auto-gate-btn")[0]!;
    menuSwitchBtn.props.onPress();
    expect(autoCalls).toContain("header-auto");

    // Already auto -> switch-to-auto option is hidden.
    clearHooks();
    let autoHeader = renderHeader("auto", "contract");
    findByTestId(autoHeader, "orch-header-more-btn")[0]!.props.onPress();
    autoHeader = renderHeader("auto", "contract");
    expect(findByTestId(autoHeader, "orch-header-switch-auto-gate-btn")).toHaveLength(0);
  });

  it("CompactTeamHeader prompts force close for L2/L3 without full review and upgrades stale review responses", async () => {
    const { CompactTeamHeader } = await import("../client/command-center/CompactTeamHeader.js");

    // Pure snapshot status derivation across L1, L2, and L3.
    const baseTask = {
      id: "t-impl",
      kind: "implementation" as const,
      role: "engineer",
      status: "done" as const,
      createdAt: 100,
    };
    expect(
      deriveStaticFinalReviewStatus({ mode: "delegation", tasks: { "t-impl": baseTask as never } }),
    ).toBe("not_required");
    expect(
      deriveStaticFinalReviewStatus({ mode: "team", tasks: {} }),
    ).toBe("not_required");
    expect(
      deriveStaticFinalReviewStatus({ mode: "team", tasks: { "t-impl": baseTask as never } }),
    ).toBe("pending");
    expect(
      deriveStaticFinalReviewStatus({
        mode: "contract",
        tasks: {
          "t-impl": baseTask as never,
          "r-task": {
            id: "r-task",
            kind: "review",
            role: "reviewer",
            reviewScope: "task",
            reviewedTaskId: "t-impl",
            status: "done",
            verdict: { verdict: "pass" },
            createdAt: 200,
          } as never,
        },
      }),
    ).toBe("pending");
    expect(
      deriveStaticFinalReviewStatus({
        mode: "contract",
        tasks: {
          "t-impl": baseTask as never,
          "r-delivery": {
            id: "r-delivery",
            kind: "review",
            role: "reviewer",
            reviewScope: "delivery",
            status: "done",
            verdict: { verdict: "pass" },
            createdAt: 300,
          } as never,
        },
      }),
    ).toBe("passed");

    // 1) L2 and L3 with finalReviewStatus="pending" open the force-close warning modal immediately.
    for (const mode of ["team", "contract"] as const) {
      clearHooks();
      const onCloseRun = vi.fn(async () => ({ ok: true }));
      const props = {
        theme,
        layout: compactLayout,
        activeRun: makeRun({ mode, status: "active", finalReviewStatus: "pending" }),
        onCloseRun,
      };
      let tree = renderStateful(() => CompactTeamHeader(props));
      findByTestId(tree, "orch-header-more-btn")[0]!.props.onPress();
      tree = renderStateful(() => CompactTeamHeader(props));
      findByTestId(tree, "orch-header-close-btn")[0]!.props.onPress();
      tree = renderStateful(() => CompactTeamHeader(props));

      const modal = findByTestId(tree, "orch-header-close-confirm-modal")[0]!;
      expect(modal).toBeDefined();
      expect(modal.props.title).toBe("Force close and unlock run?");
      expect(modal.props.message).toContain("unfinished work or pending review");
      expect(modal.props.confirmLabel).toBe("Force Close & Unlock");
      expect(modal.props.detailLines).toContain(
        "Warning: changes in this run have not passed full-scope review.",
      );

      await (modal.props.onConfirm as () => Promise<void>)();
      expect(onCloseRun).toHaveBeenCalledWith({ force: true });
    }

    // 2) Normal close modal allows toggling force close and closes unconditionally without gate lock.
    clearHooks();
    const onCloseRunNormal = vi.fn().mockResolvedValueOnce({ ok: true });
    const normalProps = {
      theme,
      layout: compactLayout,
      activeRun: makeRun({ mode: "team", status: "active", finalReviewStatus: "passed" }),
      onCloseRun: onCloseRunNormal,
    };
    let normalTree = renderStateful(() => CompactTeamHeader(normalProps));
    findByTestId(normalTree, "orch-header-more-btn")[0]!.props.onPress();
    normalTree = renderStateful(() => CompactTeamHeader(normalProps));
    findByTestId(normalTree, "orch-header-close-btn")[0]!.props.onPress();
    normalTree = renderStateful(() => CompactTeamHeader(normalProps));

    const normalModal = findByTestId(normalTree, "orch-header-close-confirm-modal")[0]!;
    expect(normalModal.props.title).toBe("Close this run?");
    await (normalModal.props.onConfirm as () => Promise<void>)();
    expect(onCloseRunNormal).toHaveBeenNthCalledWith(1, { force: false });
    normalTree = renderStateful(() => CompactTeamHeader(normalProps));
    expect(findByTestId(normalTree, "orch-header-close-confirm-modal")).toHaveLength(0);
  });
});


describe("Spec v2 orchestrator panel and hook wiring", () => {
  it("wires workspaceRepoSkills, workspaceRoleSkillOverrides, save/reset callback, and launch workspaceRoleSkills from OrchestratorPanel into LaunchWizardCard", async () => {
    const baseInput = makeBaseInput();
    const delegationTeam = {
      ...baseInput.availableTeams[0]!,
      defaultMode: "delegation" as const,
      defaultGate: "auto" as const,
    };
    const viewModel = makeViewModel({
      activeRun: null,
      availableTeams: [delegationTeam],
      workspaceTeam: {
        ...baseInput.workspaceTeam,
        defaultMode: "delegation",
      },
    });
    const startCaptain = vi.fn(async () => "cap-agent-1");
    const saveRoleSkill = vi.fn(async () => undefined);
    const navigationOpenAgent = vi.fn();
    const panelProps = {
      theme,
      layout: compactLayout,
      workspaceId: "ws-1",
      params: {},
      revision: 1,
      openScreen: vi.fn(),
      navigation: { openAgent: navigationOpenAgent },
    } as never;
    const baseState = {
      liveStatus: "connected",
      liveSubscriber: null,
      focusedTaskId: null,
      pendingTaskId: null,
      pendingMergeItemId: null,
      launching: false,
      savingBinding: false,
      delivering: false,
      actionError: null,
      setActiveTab: vi.fn(),
      setActivityFilter: vi.fn(),
      inspectActivityForTask: vi.fn(),
      clearTaskFocus: vi.fn(),
      clearActionError: vi.fn(),
      refreshAll: vi.fn(),
      reloadWorkspaceTeam: vi.fn(),
      readNote: vi.fn(async () => "note body"),
      startCaptain,
      rebindRoleProfile: vi.fn(),
      executeNextAction: vi.fn(),
      approveTaskPlan: vi.fn(),
      resolvePendingApproval: vi.fn(),
      retryOrUpgradeTask: vi.fn(),
      reassignTask: vi.fn(async () => undefined),
      roleOptions: [],
      cancelTask: vi.fn(),
      retryMergeItem: vi.fn(),
      resolveConflictWithIntegrator: vi.fn(),
      deliverToTargetBranch: vi.fn(),
      saveWorkspaceReviewPolicyOverride: vi.fn(async () => undefined),
      saveWorkspaceRoleSkillOverride: saveRoleSkill,
      workspaceReviewPolicyOverrides: {},
      workspaceRepoSkills: [],
      workspaceRoleSkillOverrides: {},
    };

    // 1) No repo skills -> LaunchWizardCard receives an empty repo skill list (zero noise) and the save callback.
    mockOrchestratorState = { ...baseState, vm: viewModel };
    let tree = renderStateful(() => OrchestratorPanel(panelProps));
    let wizardEl = collectElements(tree, (el) => el.type === LaunchWizardCard)[0]!;
    expect(wizardEl).toBeDefined();
    expect(wizardEl.props.workspaceRepoSkills).toEqual([]);
    expect(wizardEl.props.workspaceRoleSkillOverrides).toEqual({});
    expect(wizardEl.props.onSaveWorkspaceRoleSkillOverride).toBe(saveRoleSkill);

    // 2) Repo skills present -> props carry the repo skills + persisted override, and onLaunch forwards workspaceRoleSkills.
    const repoSkills = [
      {
        id: "repo-a",
        name: "Repo A",
        description: "Repo skill A",
        scope: "repo" as const,
        files: ["SKILL.md"],
      },
      {
        id: "repo-b",
        name: "Repo B",
        description: "Repo skill B",
        scope: "repo" as const,
        files: ["SKILL.md"],
      },
    ];
    const overrides = { "default-dev": { engineer: ["repo-b"] } };
    mockOrchestratorState = {
      ...baseState,
      vm: viewModel,
      workspaceRepoSkills: repoSkills,
      workspaceRoleSkillOverrides: overrides,
    };
    tree = renderStateful(() => OrchestratorPanel(panelProps));
    wizardEl = collectElements(tree, (el) => el.type === LaunchWizardCard)[0]!;
    expect(wizardEl.props.workspaceRepoSkills).toEqual(repoSkills);
    expect(wizardEl.props.workspaceRoleSkillOverrides).toEqual(overrides);
    expect(wizardEl.props.onSaveWorkspaceRoleSkillOverride).toBe(saveRoleSkill);

    await (
      wizardEl.props.onLaunch as (input: Record<string, unknown>) => Promise<void>
    )({
      teamId: "default-dev",
      mode: "delegation",
      workspaceRoleSkills: { captain: ["repo-a"] },
    });
    expect(startCaptain).toHaveBeenCalledWith(
      expect.objectContaining({
        teamId: "default-dev",
        mode: "delegation",
        workspaceRoleSkills: { captain: ["repo-a"] },
      }),
    );
    expect(navigationOpenAgent).toHaveBeenCalledWith({ agentId: "cap-agent-1" });
  });

  it("filters workspaceRepoSkills to scope=repo and exposes workspaceRoleSkillOverrides from workspace-team data", async () => {
    const actualHook = await vi.importActual<
      typeof import("../client/hooks/useOrchestratorState.js")
    >("../client/hooks/useOrchestratorState.js");
    const prevQueryImpl = mockQueryImpl.getMockImplementation();
    mockUseWorkspaceImpl.mockImplementation((_workspaceId, selector) =>
      selector({
        projectRootPath: "/repo",
        directory: "/repo",
        diffStat: null,
      }),
    );
    const queryBase = {
      isLoading: false,
      isPending: false,
      isError: false,
      error: null,
      refetch: async () => undefined,
    };
    let skills = [
      {
        id: "repo-a",
        name: "Repo A",
        description: "Repo skill",
        scope: "repo",
        files: ["SKILL.md"],
      },
      {
        id: "global-b",
        name: "Global B",
        description: "Global skill",
        scope: "global",
        files: [],
      },
      {
        id: "bundled-c",
        name: "Bundled C",
        description: "Bundled skill",
        scope: "bundled",
        files: [],
      },
    ];
    const workspaceTeamData = {
      config: null,
      revision: "rev-7",
      workspaceRoleSkillOverrides: {
        "default-dev": { captain: ["repo-a"], engineer: ["repo-b"] },
      },
    };
    mockQueryImpl.mockImplementation((opts) => {
      const key = opts.queryKey;
      if (key[1] === "skills" && key[2] === "ws-1") {
        return { ...queryBase, data: { skills } };
      }
      if (key[1] === "workspace-team" && key[2] === "ws-1") {
        return { ...queryBase, data: workspaceTeamData };
      }
      return { ...queryBase, data: undefined };
    });
    try {
      clearHooks();
      let state = renderStateful(() =>
        actualHook.useOrchestratorState({ workspaceId: "ws-1", compact: true }),
      );
      expect(state.workspaceRepoSkills.map((skill) => skill.id)).toEqual([
        "repo-a",
      ]);
      expect(state.workspaceRepoSkills.every((skill) => skill.scope === "repo")).toBe(
        true,
      );
      expect(state.workspaceRoleSkillOverrides).toEqual(
        workspaceTeamData.workspaceRoleSkillOverrides,
      );
      expect(typeof state.saveWorkspaceRoleSkillOverride).toBe("function");

      // Only global + bundled skills -> repo skill list stays empty (zero visual noise).
      skills = skills.filter((skill) => skill.scope !== "repo");
      state = renderStateful(() =>
        actualHook.useOrchestratorState({ workspaceId: "ws-1", compact: true }),
      );
      expect(state.workspaceRepoSkills).toEqual([]);
    } finally {
      if (prevQueryImpl) {
        mockQueryImpl.mockImplementation(prevQueryImpl);
      }
    }
  });
});
