import { test, expect } from "@playwright/test";
import { attachScreenshot, expectAccessibleButton } from "../fixtures/app";
import {
  INBOX_FIXTURE_ORIGIN,
  INBOX_FIXTURE_URL,
  openInboxFixture,
} from "../fixtures/inbox-fixture";

type FixtureExpected = {
  machinePrefix: string;
  fullReportText: string;
  reportBody: string;
  noteBodies: Record<string, { title: string; body: string }>;
};

async function readFixtureState(page: import("@playwright/test").Page) {
  return page.evaluate(() => {
    const fixtureWindow = window as unknown as {
      __inboxFixture?: {
        expected: FixtureExpected;
        noteReadCalls: Array<{ name: string; input: unknown }>;
      };
    };
    return {
      expected: fixtureWindow.__inboxFixture?.expected ?? null,
      noteReadCalls: fixtureWindow.__inboxFixture?.noteReadCalls ?? [],
      url: window.location.href,
      historyLength: window.history.length,
    };
  });
}

test.afterEach(async ({ page }, testInfo) => {
  if (testInfo.status === testInfo.expectedStatus) return;
  try {
    await attachScreenshot(page, testInfo, "inbox-fixture-failure");
  } catch {
    // Page may already be closed.
  }
});

test.describe("offline inbox-fixture rendered by real InboxCard React source", () => {
  test("long machine-prefixed report strips prefix before expand, inline note RPC loads full body only after expand, and card toggle is navigation-free", async ({
    page,
  }, testInfo) => {
    const requests: string[] = [];
    page.on("request", (request) => {
      requests.push(request.url());
    });
    await openInboxFixture(page);
    await expect(page).toHaveTitle(/inbox-fixture/);

    // Real React component tree rendered by the offline page (not a static copy).
    const reactMounted = await page.evaluate(() => {
      const card = document.querySelector('[data-testid="inbox-card"]');
      if (!card) return false;
      return Object.keys(card).some(
        (key) => key.startsWith("__reactFiber$") || key.startsWith("__reactProps$"),
      );
    });
    expect(reactMounted, "real React tree mounted in inbox-fixture").toBe(true);

    const initial = await readFixtureState(page);
    expect(initial.expected, "fixture expected payload").toBeTruthy();
    expect(initial.expected!.reportBody.length).toBeGreaterThan(600);
    expect(initial.expected!.fullReportText).toContain(initial.expected!.machinePrefix);
    expect(initial.noteReadCalls).toHaveLength(0);
    expect(page.url()).toBe(INBOX_FIXTURE_URL);

    const card = page.getByTestId("inbox-card");
    const cardToggle = page.getByTestId("orch-inbox-card-batch-inbox-fixture");
    await expect(card).toBeVisible();
    await expect(cardToggle).toBeVisible();
    await expect(cardToggle).toHaveAttribute("role", "button");
    await expect(cardToggle).toHaveAttribute("aria-expanded", "false");
    await expect(page.getByTestId("orch-inbox-role-badge-engineer")).toBeVisible();
    await expect(page.getByTestId("inbox-entry-reports-0")).toHaveCount(0);
    await expect(page.getByTestId("orch-inbox-note-reports-arch-plan")).toHaveCount(0);

    // Collapsed headline strips the machine prefix and never shows the long tail.
    const headline = page.getByTestId("orch-inbox-single-headline");
    await expect(headline).toBeVisible();
    const headlineText = await headline.innerText();
    expect(headlineText).toContain("A complete report conclusion");
    expect(headlineText).not.toContain("[task_completed]");
    expect(headlineText).not.toContain("REPORT_TAIL_MARKER");
    const cardTextCollapsed = await card.innerText();
    expect(cardTextCollapsed).not.toContain("[task_completed]");
    expect(cardTextCollapsed).not.toContain(initial.expected!.machinePrefix);
    expect(cardTextCollapsed).not.toContain("Summary:");
    expect(cardTextCollapsed).not.toContain("REPORT_TAIL_MARKER");

    // Empty event/progress sections are not rendered; only Reports exists.
    expect(cardTextCollapsed).toContain("Reports");
    expect(cardTextCollapsed).not.toMatch(/\bEvents\b/);
    expect(cardTextCollapsed).not.toMatch(/\bProgress\b/);

    // Expand card: URL and history stay put (no forced navigation).
    const historyBefore = initial.historyLength;
    await cardToggle.click();
    await expect(cardToggle).toHaveAttribute("aria-expanded", "true");
    await expect(page.getByTestId("inbox-entry-reports-0")).toBeVisible();
    expect(page.url()).toBe(INBOX_FIXTURE_URL);
    expect(historyBefore).toBeGreaterThanOrEqual(1);

    const entry = page.getByTestId("inbox-entry-reports-0");
    const entryText = (await entry.innerText()).replace(/\s+/g, " ");
    const expectedReport = `${initial.expected!.reportBody} note:arch-plan`;
    expect(
      entryText,
      "expanded entry must contain the original long text after prefix stripping",
    ).toContain(expectedReport);
    expect(entryText).toContain("REPORT_TAIL_MARKER");
    expect(entryText).not.toContain("[task_completed]");
    expect(entryText).not.toContain("Summary:");
    expect(entryText).not.toContain(initial.expected!.machinePrefix);
    const cardTextExpanded = await card.innerText();
    expect(cardTextExpanded).not.toContain(initial.expected!.machinePrefix);

    // Inline note chip exists, but no note RPC and no body until the chip is clicked.
    // The ref list also names arch-plan, so the ref chip must be deduplicated.
    await expect(page.getByTestId("orch-inbox-note-reports-arch-plan")).toHaveCount(1);
    const inlineNote = page.getByTestId("orch-inbox-note-reports-arch-plan");
    const inlineNoteButton = inlineNote.getByRole("button");
    await expectAccessibleButton(inlineNoteButton, "Inline note arch-plan");
    await expect(inlineNoteButton).toHaveAttribute("aria-label", "Open Shared Note arch-plan");
    await expect(page.getByTestId("orch-inbox-note-reports-arch-plan-body")).toHaveCount(0);
    expect((await readFixtureState(page)).noteReadCalls).toHaveLength(0);

    await inlineNoteButton.click();
    const inlineNoteBody = page.getByTestId("orch-inbox-note-reports-arch-plan-body");
    await expect(inlineNoteBody).toBeVisible({ timeout: 10_000 });
    await expect(inlineNoteButton).toHaveAttribute("aria-label", "Collapse Shared Note arch-plan");
    // Note chip stops propagation: clicking a note does not collapse the card.
    await expect(cardToggle).toHaveAttribute("aria-expanded", "true");
    await expect(entry).toBeVisible();

    const afterInlineRequest = await readFixtureState(page);
    expect(afterInlineRequest.noteReadCalls).toEqual([
      { name: "orch.note.read", input: { runId: "run-inbox-fixture", key: "arch-plan" } },
    ]);
    const expectedPlan = initial.expected!.noteBodies["arch-plan"]!;
    const bodyText = await inlineNoteBody.innerText();
    expect(bodyText).toContain(expectedPlan.title);
    for (const line of expectedPlan.body.split("\n")) {
      if (line.trim().length > 0) expect(bodyText).toContain(line.trim());
    }
    expect(bodyText).toContain("NOTE_FINAL_TAIL_MARKER");

    // Collapse note hides body; re-expanding from cached state does not re-request.
    await inlineNoteButton.click();
    await expect(inlineNoteBody).toHaveCount(0);
    await expect(inlineNoteButton).toHaveAttribute("aria-label", "Open Shared Note arch-plan");
    expect((await readFixtureState(page)).noteReadCalls).toHaveLength(1);
    await inlineNoteButton.click();
    await expect(inlineNoteBody).toBeVisible();
    await expect(
      inlineNoteBody,
    ).toContainText("Full shared-note paragraph retained byte-for-byte.");
    await inlineNoteButton.click();
    await expect(inlineNoteBody).toHaveCount(0);
    expect((await readFixtureState(page)).noteReadCalls).toHaveLength(1);

    // Ref chip for arch-detail reads its own full note body through the same RPC mock.
    const detailNote = page.getByTestId("orch-inbox-note-reports-arch-detail");
    await expect(detailNote).toBeVisible();
    const detailNoteButton = detailNote.getByRole("button");
    await expectAccessibleButton(detailNoteButton, "Ref note arch-detail");
    expect((await detailNote.innerText()).replace(/\s+/g, " ")).toContain(
      "note:arch-detail",
    );
    const detailBody = page.getByTestId("orch-inbox-note-reports-arch-detail-body");
    await expect(detailBody).toHaveCount(0);
    expect((await readFixtureState(page)).noteReadCalls).toHaveLength(1);
    await detailNoteButton.click();
    await expect(detailBody).toBeVisible();
    expect((await readFixtureState(page)).noteReadCalls).toHaveLength(2);
    expect((await readFixtureState(page)).noteReadCalls[1]).toEqual({
      name: "orch.note.read",
      input: { runId: "run-inbox-fixture", key: "arch-detail" },
    });
    const detailExpected = initial.expected!.noteBodies["arch-detail"]!;
    const detailText = await detailBody.innerText();
    expect(detailText).toContain(detailExpected.title);
    expect(detailText).toContain("Source anchor: note:arch-detail");
    expect(detailText).toContain("DETAIL_NOTE_FINAL_TAIL");
    await detailNoteButton.click();
    await expect(detailBody).toHaveCount(0);
    // Detail note collapse does not touch arch-plan note body.
    await expect(inlineNoteBody).toHaveCount(0);

    await attachScreenshot(page, testInfo, "inbox-fixture-expanded");

    // Collapse card: entry and notes disappear, no navigation happened.
    await cardToggle.click();
    await expect(cardToggle).toHaveAttribute("aria-expanded", "false");
    await expect(page.getByTestId("inbox-entry-reports-0")).toHaveCount(0);
    await expect(page.getByTestId("orch-inbox-note-reports-arch-detail")).toHaveCount(0);
    expect(page.url()).toBe(INBOX_FIXTURE_URL);
    expect(await page.evaluate(() => history.length)).toBe(historyBefore);

    // Offline isolated: only the local fixture document is requested, no Paseo/network.
    expect(requests.length).toBeGreaterThanOrEqual(1);
    for (const url of requests) {
      expect(url.startsWith(INBOX_FIXTURE_ORIGIN), `no external request: ${url}`).toBe(true);
    }
    const finalState = await readFixtureState(page);
    expect(finalState.noteReadCalls).toHaveLength(2);
  });
});
