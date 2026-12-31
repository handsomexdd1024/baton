/**
 * Browser entry for the offline `inbox-fixture` HTML page.
 *
 * It parses real inbox XML through `parseOrchestratorInbox`, validates with the
 * production zod schema, and renders the repository's real `InboxCard` (which
 * imports real `InlineSharedNote`) with React directly into the local page.
 * The `useRpc(orch.note.read)` host binding is mocked, so note bodies are read
 * through the real component RPC path without any Paseo server.
 */
import React from "react";
import { createRoot } from "react-dom/client";
import { InboxCard } from "../../../packages/paseo-plugin/client/inbox/InboxCard.js";
import { ORCH_INBOX_VERSION, parseOrchestratorInbox } from "../../../packages/paseo-plugin/client/inbox/parseInbox.js";
import {
  inboxRenderDataSchema,
  type InboxRenderData,
} from "../../../packages/paseo-plugin/client/inbox/schema.js";

const MACHINE_PREFIX =
  '[task_completed] Task "T1" completed by "engineer" (enqueued for merge). Summary: ';
const REPORT_BODY =
  `A complete report conclusion ${"retained-token ".repeat(45)}REPORT_TAIL_MARKER`;
const FULL_REPORT_TEXT = `${MACHINE_PREFIX}${REPORT_BODY} note:arch-plan`;
const NOTE_BODY = `# Architecture Plan\n${"Full shared-note paragraph retained byte-for-byte.\n".repeat(16)}NOTE_FINAL_TAIL_MARKER`;
const DETAIL_NOTE_BODY = `# Detail Note\nSource anchor: note:arch-detail\nDETAIL_NOTE_FINAL_TAIL`;

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

const xml = [
  '<orchestrator_inbox batch_id="batch-inbox-fixture" batch_size="1" run_id="run-inbox-fixture">',
  "  <member_reports>",
  `    <report seq="4" kind="finding" role="engineer" taskId="task-long" leaseEpoch="1" refs="note:arch-plan,note:arch-detail">${escapeXml(FULL_REPORT_TEXT)}</report>`,
  "  </member_reports>",
  "</orchestrator_inbox>",
].join("\n");

const parsed = parseOrchestratorInbox(xml);
if (parsed === null) throw new Error("inbox-fixture failed to parse inbox XML");
const data: InboxRenderData = inboxRenderDataSchema.parse({
  v: ORCH_INBOX_VERSION,
  parseFailed: false,
  ...parsed,
});

const noteBodies: Record<string, { title: string; body: string }> = {
  "arch-plan": { title: "Architecture Plan", body: NOTE_BODY },
  "arch-detail": { title: "Detail Note", body: DETAIL_NOTE_BODY },
};

type FixtureWindow = Window & {
  __inboxFixture?: {
    expected: {
      machinePrefix: string;
      fullReportText: string;
      reportBody: string;
      noteBodies: typeof noteBodies;
    };
    noteReadCalls: Array<{ name: string; input: unknown }>;
  };
  __inboxFixtureReadNote?: (input: {
    runId: string;
    key: string;
  }) => Promise<unknown>;
};

const fixtureWindow = window as unknown as FixtureWindow;
const noteReadCalls: Array<{ name: string; input: unknown }> = [];
fixtureWindow.__inboxFixture = {
  expected: {
    machinePrefix: MACHINE_PREFIX,
    fullReportText: FULL_REPORT_TEXT,
    reportBody: REPORT_BODY,
    noteBodies,
  },
  noteReadCalls,
};
fixtureWindow.__inboxFixtureReadNote = async (input) => {
  const note = noteBodies[input.key];
  if (!note) throw new Error(`inbox-fixture has no note "${input.key}"`);
  return {
    meta: {
      key: input.key,
      title: note.title,
      authorRole: "researcher",
      updatedByRole: "researcher",
      revision: 1,
      bytes: note.body.length,
      createdAt: 1,
      updatedAt: 2,
    },
    body: note.body,
  };
};

const theme = {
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

const props = {
  theme,
  host: { id: "host-inbox-fixture", label: "Host" },
  layout: { compact: false },
  agentId: "captain",
  timestamp: new Date(1),
  item: {
    type: "plugin",
    version: ORCH_INBOX_VERSION,
    kind: "orch-inbox",
    data,
  },
};

const root = document.getElementById("root");
if (!root) throw new Error("inbox-fixture root node missing");
createRoot(root).render(
  React.createElement(
    InboxCard as unknown as React.ComponentType<Record<string, unknown>>,
    props,
  ),
);
