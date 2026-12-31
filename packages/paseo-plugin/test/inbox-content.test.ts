import { describe, expect, it, vi } from "vitest";
import type { PluginTheme } from "@getpaseo/plugin";
import { tKey } from "../client/i18n.js";
import { MAX_ENTRY_TEXT_CHARS, ORCH_INBOX_VERSION, parseOrchestratorInbox } from "../client/inbox/parseInbox.js";
import { inboxEntrySchema, inboxRenderDataSchema, type InboxRenderData } from "../client/inbox/schema.js";
import { InboxCard, summarizeInboxBatch } from "../client/inbox/InboxCard.js";
import { InlineSharedNote, type InboxNoteReader } from "../client/inbox/InlineSharedNote.js";
import { createInboxTimelineTransformer } from "../client/inbox/transformer.js";
import { stripInboxMachinePrefix, tokenizeInboxTextAndNotes } from "../client/inbox/text.js";

const stateSlots: unknown[] = [];
const refSlots: Array<{ current: unknown }> = [];
let stateCursor = 0;
let refCursor = 0;
let locale: "en" | "zh" = "en";

function renderStateful<T>(fn: () => T): T {
  stateCursor = 0;
  refCursor = 0;
  return fn();
}
function clearHooks(): void {
  stateSlots.length = 0;
  refSlots.length = 0;
  stateCursor = 0;
  refCursor = 0;
}
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState: <T,>(initial: T | (() => T)) => {
      const index = stateCursor++;
      if (!(index in stateSlots)) {
        stateSlots[index] = typeof initial === "function" ? (initial as () => T)() : initial;
      }
      return [
        stateSlots[index] as T,
        (next: T | ((previous: T) => T)) => {
          stateSlots[index] = typeof next === "function"
            ? (next as (previous: T) => T)(stateSlots[index] as T)
            : next;
        },
      ] as const;
    },
    useRef: <T,>(initial: T) => {
      const index = refCursor++;
      if (!(index in refSlots)) refSlots[index] = { current: initial };
      return refSlots[index] as { current: T };
    },
    useEffect: () => undefined,
  };
});
vi.mock("react-native", () => ({
  View: "View",
  Text: "Text",
  Pressable: "Pressable",
  StyleSheet: { create: <T,>(styles: T): T => styles },
}));
const noteBody = `# Architecture note\n${"Full text is never shortened by a UI preview.\n".repeat(12)}Last line, unchanged.`;
vi.mock("@getpaseo/plugin/client", () => ({
  defineTranslations: (value: unknown) => value,
  useTranslation: () => ({ t: (key: string, vars?: Record<string, string | number>) => tKey(locale, key, vars) }),
  useRpc: () => async () => ({
    meta: {
      key: "architecture",
      title: "Architecture note",
      authorRole: "researcher",
      updatedByRole: "researcher",
      revision: 1,
      bytes: noteBody.length,
      createdAt: 1,
      updatedAt: 2,
    },
    body: noteBody,
  }),
}));

const theme: PluginTheme = {
  colors: {
    surface0: "#0b0d10", surface1: "#14181f", surface2: "#1d232c",
    border: "#2c3440", foreground: "#f0f4f8", foregroundMuted: "#8d99a6",
    accent: "#3b82f6", accentForeground: "#ffffff", statusSuccess: "#22c55e",
    statusWarning: "#f59e0b", statusDanger: "#ef4444",
  },
  fontSize: { sm: 12, base: 14, lg: 16 },
};
type ElementNode = { type: unknown; props: Record<string, unknown> & { children?: unknown } };
function elements(node: unknown, predicate: (node: ElementNode) => boolean, acc: ElementNode[] = []): ElementNode[] {
  if (!node || typeof node !== "object") return acc;
  if (Array.isArray(node)) {
    for (const child of node) elements(child, predicate, acc);
    return acc;
  }
  const nodeRecord = node as ElementNode;
  if (!nodeRecord.props || typeof nodeRecord.props !== "object") return acc;
  if (predicate(nodeRecord)) acc.push(nodeRecord);
  if ("children" in nodeRecord.props) elements(nodeRecord.props.children, predicate, acc);
  return acc;
}
function text(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!node || typeof node !== "object") return "";
  if (Array.isArray(node)) return node.map(text).join(" ");
  return "children" in (node as ElementNode).props ? text((node as ElementNode).props.children) : "";
}
function buttons(node: unknown): ElementNode[] {
  return elements(node, (item) => item.type === "Pressable" && item.props.accessibilityRole === "button");
}
function cardProps(entries: InboxRenderData["memberReports"]): never {
  return {
    theme,
    host: { id: "host", label: "Host" },
    layout: { compact: false },
    agentId: "captain",
    timestamp: new Date(1),
    item: {
      type: "plugin", version: ORCH_INBOX_VERSION, kind: "orch-inbox",
      data: {
        v: ORCH_INBOX_VERSION, parseFailed: false, batchId: "b1", batchSize: entries.length,
        runId: "run-1", kernelEvents: [], memberReports: entries, progressItems: [],
        progressCount: 0, hasDirective: false, complete: true, truncated: true, rawChars: 900,
      },
    },
  } as never;
}
const previewProps = { runId: "run-1", noteKey: "architecture", theme, testID: "orch-inbox-note-architecture" };
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("inbox full text and SharedNotes", () => {
  it("preserves unabridged content through parsing and the real transformer", () => {
    const longBody = `A real conclusion ${"x".repeat(800)} final-tail`;
    const xml = `<orchestrator_inbox run_id="run-1" batch_id="long"><member_reports><report role="engineer" kind="finding">${longBody}</report></member_reports></orchestrator_inbox>`;
    const entry = parseOrchestratorInbox(xml).memberReports[0]!;
    expect(entry.text.length).toBe(MAX_ENTRY_TEXT_CHARS);
    expect(entry.fullText).toBe(longBody);
    expect(inboxEntrySchema.parse(entry).fullText).toBe(longBody);
    const transformed = createInboxTimelineTransformer().transform({ item: { type: "user_message", text: xml }, phase: "complete" });
    const data = (transformed as { items: Array<{ data: InboxRenderData }> }).items[0]!.data;
    expect(inboxRenderDataSchema.parse(data).memberReports[0]?.fullText).toBe(longBody);
  });

  it("strips only the exact machine completion prefix and preserves all citation text", () => {
    const original = '[task_completed] Task "T1" completed by "engineer" (enqueued for merge). Summary: Read note:arch and note:implementation.';
    expect(stripInboxMachinePrefix(original)).toBe("Read note:arch and note:implementation.");
    expect(stripInboxMachinePrefix("Task finished normally. Summary: keep this sentence.")).toBe("Task finished normally. Summary: keep this sentence.");
    const actualText = stripInboxMachinePrefix(original) + " detail".repeat(40) + " note:last";
    const tokens = tokenizeInboxTextAndNotes(actualText);
    expect(tokens.filter((part) => part.kind === "note").map((part) => part.kind === "note" ? part.key : "")).toEqual(["arch", "implementation.", "last"]);
    expect(tokens.map((part) => part.kind === "text" ? part.text : `note:${part.key}`).join("")).toBe(actualText);
  });

  it("strips a realistic >80-character completion prefix before shortening the headline", () => {
    const longBody = `${"all work is verified ".repeat(30)} FINAL_TAIL`;
    const entry = {
      seq: 1,
      kind: "report",
      role: "engineer-1",
      taskId: "M3-task-with-a-long-title",
      leaseEpoch: null,
      refs: [],
      text: longBody,
      fullText: longBody,
    };
    const data = (cardProps([entry]) as { item: { data: InboxRenderData } }).item.data;
    const summary = summarizeInboxBatch(data);
    expect(summary.singleSourceRole).toBe("engineer-1");
    expect(summary.singleSourceHeadline).toBe(`${"all work is verified ".repeat(30)} FINAL_TAIL`.slice(0, 79) + "…");
    expect(summary.singleSourceHeadline).not.toContain("task_completed");
  });

  it("renders every original character in-place and hides zero-count groups", () => {
    clearHooks();
    const long = `A complete conclusion ${"retained ".repeat(100)} FINAL_TAIL`;
    const entry = { seq: 4, kind: "progress", role: "researcher", taskId: "T1", leaseEpoch: null, refs: [], text: long.slice(0, 400), fullText: long };
    const closed = renderStateful(() => InboxCard(cardProps([entry])));
    expect(text(closed)).not.toContain("Events 0");
    expect(text(closed)).not.toContain("Progress 0");
    const toggle = elements(closed, (item) => item.props.testID === "orch-inbox-card-b1")[0]!;
    (toggle.props.onPress as () => void)();
    const expanded = renderStateful(() => InboxCard(cardProps([entry])));
    expect(text(expanded)).toContain(long);
    expect(text(expanded)).not.toContain("Events (0)");
    expect(text(expanded)).not.toContain("Progress (0)");
  });

  it("reads an entire note in-place, and collapses it without navigation", async () => {
    clearHooks();
    const closed = renderStateful(() => InlineSharedNote(previewProps));
    expect((buttons(closed)[0]!.props.style as { minHeight: number }).minHeight).toBeGreaterThanOrEqual(44);
    (buttons(closed)[0]!.props.onPress as () => void)();
    await flush();
    const expanded = renderStateful(() => InlineSharedNote(previewProps));
    expect(text(expanded)).toContain(noteBody);
    expect(text(expanded)).toContain("Architecture note");
    (buttons(expanded)[0]!.props.onPress as () => void)();
    const collapsed = renderStateful(() => InlineSharedNote(previewProps));
    expect(text(collapsed)).not.toContain("Architecture note");
    expect(text(collapsed)).toContain("note:architecture");
  });

  it("keeps an unread-note error inside the bubble and lets retry recover it", async () => {
    clearHooks();
    const reader = vi.fn<InboxNoteReader>();
    reader.mockRejectedValueOnce(new Error("offline"));
    reader.mockResolvedValue({
      meta: {
        key: "architecture",
        title: "Architecture note",
        authorRole: "researcher",
        updatedByRole: "researcher",
        revision: 1,
        bytes: noteBody.length,
        createdAt: 1,
        updatedAt: 2,
      },
      body: noteBody,
    });
    const props = { ...previewProps, noteReader: reader };
    (buttons(renderStateful(() => InlineSharedNote(props)))[0]!.props.onPress as () => void)();
    await flush();
    const failed = renderStateful(() => InlineSharedNote(props));
    expect(text(failed)).toContain("Failed to load Shared Note: offline");
    (buttons(failed)[1]!.props.onPress as () => void)();
    await flush();
    const recovered = renderStateful(() => InlineSharedNote(props));
    expect(reader).toHaveBeenCalledTimes(2);
    expect(text(recovered)).toContain(noteBody);
  });
});
