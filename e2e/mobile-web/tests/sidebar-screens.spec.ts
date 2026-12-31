import {
  attachScreenshot,
  expectAccessibleButton,
  expectContainerNoHorizontalOverflow,
  expectElementFitsViewport,
  expectNoHorizontalOverflow,
  expectThemeReadable,
  openApp,
  openSidebar,
  waitForSidebarClosed,
} from "../fixtures/app";
import { expect, test } from "../fixtures/test";

function resolveExpectedScheme(
  colorScheme: "light" | "dark" | "no-preference" | null | undefined,
): "light" | "dark" {
  return colorScheme === "dark" ? "dark" : "light";
}

test.describe("Teams and Runs screens on compact mobile layout", () => {
  test("sidebar navigation, tab switching, seeded runs, and back navigation", async ({
    page,
    daemon,
    seededMatrix,
  }, testInfo) => {
    const scheme = resolveExpectedScheme(testInfo.project.use.colorScheme);
    try {
      await openApp(page, daemon);
    await openSidebar(page);

    await page.getByTestId("plugin-sidebar-baton-sidebar-teams").click();
    await expect(page).toHaveURL(
      new RegExp(`/h/${daemon.serverId}/plugin/baton/surface/teams`),
    );
    await waitForSidebarClosed(page);
    await expect(page.getByTestId("plugin-surface-title")).toBeVisible();
    await expect(page.getByTestId("teams-screen")).toBeVisible();
    await expect(page.getByTestId("teams-workbench")).toBeVisible();
    await expect(page.getByTestId("teams-roles-column")).toBeVisible();
    await expect(page.getByTestId("teams-roles-scroll")).toBeVisible();
    await expect(page.getByTestId("teams-role-editor-column")).toBeVisible();
    await expect(page.getByTestId("teams-role-editor-scroll")).toBeVisible();
    await expect(page.getByTestId("teams-screen-tabs")).toHaveCount(0);
    await expect(page.getByTestId("teams-tab-routes")).toHaveCount(0);
    await expect(page.getByTestId("teams-sub-tabs")).toHaveCount(0);
    await expectElementFitsViewport(page, "teams-screen");
    await expectContainerNoHorizontalOverflow(
      page,
      "teams-screen",
      "Teams screen",
    );
    await expectThemeReadable(page, "teams-screen", scheme, {
      label: "Teams screen",
    });
    await attachScreenshot(page, testInfo, "teams-screen");

    // Stage 3B: AI drawer quick recipe -> semantic diff preview -> validation banner -> discard / apply loop.
    await page.getByTestId("teams-more-btn").click();
    await expect(page.getByTestId("teams-more-menu")).toBeVisible();
    const aiToggle = page.getByTestId("teams-assist-toggle-btn");
    await expectAccessibleButton(aiToggle, "Teams AI drawer toggle");
    await aiToggle.click();
    const assistCard = page.getByTestId("teams-assist-card");
    await expect(assistCard).toBeVisible();
    for (const recipeId of [
      "cost_saver",
      "max_quality",
      "fast_iteration",
      "enable_hetero_review",
    ] as const) {
      await expectAccessibleButton(
        page.getByTestId(`teams-assist-recipe-${recipeId}`),
        `Assist recipe ${recipeId}`,
      );
    }
    await page.getByTestId("teams-assist-recipe-cost_saver").click();
    const previewBanner = page.getByTestId("teams-assist-validation-banner");
    await expect(previewBanner).toBeVisible({
      timeout: 15_000,
    });
    await expect(previewBanner).toContainText("Validation passed");
    await expect(page.getByTestId("teams-assist-diff-list")).toBeVisible();
    await expect(page.getByTestId("teams-assist-open-session-btn")).toHaveCount(0);
    await expectAccessibleButton(
      page.getByTestId("teams-assist-apply-btn"),
      "Assist apply button",
    );
    await expect(page.getByTestId("teams-assist-apply-btn")).toBeEnabled();
    await expectAccessibleButton(
      page.getByTestId("teams-assist-discard-btn"),
      "Assist discard button",
    );
    await expectContainerNoHorizontalOverflow(
      page,
      assistCard,
      `Teams AI drawer diff (${scheme})`,
    );
    await expectThemeReadable(page, assistCard, scheme, {
      label: `Teams AI drawer diff (${scheme})`,
    });
    // F-03/F-05: Assert zero CJK leakage inside EN-US AI drawer preview.
    const enAssistText = await assistCard.innerText();
    expect(
      enAssistText,
      `EN-US Teams AI drawer (${scheme}) must not contain CJK text`,
    ).not.toMatch(/[\u4e00-\u9fff]/);
    const assistDiffItems = assistCard.locator(
      '[data-testid="teams-assist-diff-list"] [data-testid^="teams-assist-diff-"]',
    );
    const beforeChangeCount = await assistDiffItems.count();
    expect(beforeChangeCount).toBeGreaterThan(0);
    await expect(assistCard).toContainText(`Proposed Changes (${beforeChangeCount})`);
    await attachScreenshot(page, testInfo, `teams-assist-diff-${scheme}`);

    // Discard clears pending preview without mutating config.
    await page.getByTestId("teams-assist-discard-btn").click();
    await expect(page.getByTestId("teams-assist-diff-list")).toHaveCount(0);

    // Re-preview cost_saver and strongly assert Apply completes without auto-save conflict/race.
    await page.getByTestId("teams-assist-recipe-cost_saver").click();
    await expect(page.getByTestId("teams-assist-validation-banner")).toBeVisible({
      timeout: 15_000,
    });
    await expect(previewBanner).toContainText("Validation passed");
    const applyBtn = page.getByTestId("teams-assist-apply-btn");
    await expect(applyBtn).toBeEnabled({ timeout: 10_000 });
    await applyBtn.click();
    await expect(page.getByTestId("teams-assist-diff-list")).toHaveCount(0, {
      timeout: 15_000,
    });
    await expect(assistCard).toContainText(/applied/i, { timeout: 10_000 });
    // Wait past the 500ms auto-save debounce and confirm zero auto-save failure or conflict.
    await page.waitForTimeout(700);
    const afterApplyText = await page.getByTestId("teams-screen").innerText();
    expect(afterApplyText).not.toMatch(/auto-save failed|err_conflict|save conflict/i);

    // Verify change persists across tab switch and page reload.
    await page.getByTestId("teams-assist-close-btn").click();
    await expect(assistCard).toHaveCount(0);

    await expect(page.getByTestId("teams-workbench")).toBeVisible();
    await expect(page.getByTestId("teams-role-editor-scroll")).toBeVisible();
    await expect(page.getByTestId("teams-role-id-input")).toBeVisible();
    await expectContainerNoHorizontalOverflow(
      page,
      "teams-screen",
      "Teams workbench after assist apply",
    );
    await attachScreenshot(page, testInfo, "teams-workbench");

    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.getByTestId("teams-screen")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId("teams-workbench")).toBeVisible();
    // Applied flat-role changes persist across reload: cost_saver moved the
    // seeded researcher to the lower-cost e2e-fast model and low thinking.
    await page.getByTestId("teams-role-option-researcher").click();
    await expect(page.getByTestId("teams-role-id-input")).toHaveValue("researcher");
    await expect(page.getByTestId("teams-model-choice-e2e-fast")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(page.getByTestId("teams-thinking-choice-low")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(page.getByTestId("teams-thinking-choice-medium")).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    await page.getByTestId("teams-more-btn").click();
    await expect(page.getByTestId("teams-more-menu")).toBeVisible();
    await page.getByTestId("teams-assist-toggle-btn").click();
    await expect(page.getByTestId("teams-assist-card")).toBeVisible();
    // Applied diff stays hidden; the persisted values above are the proof that
    // apply saved, not a stale pending preview.
    await expect(page.getByTestId("teams-assist-diff-list")).toHaveCount(0);
    await page.getByTestId("teams-assist-close-btn").click();
    await expect(page.getByTestId("teams-assist-card")).toHaveCount(0);

    await page.getByTestId("header-back-button").click();
    await expect(page).toHaveURL(new RegExp(`/new\\?serverId=${daemon.serverId}`));
    await expect(page.getByTestId("new-workspace-header")).toBeVisible();

    await openSidebar(page);
    await page
      .getByTestId("plugin-sidebar-baton-sidebar-orchestrator")
      .click();
    await expect(page).toHaveURL(
      new RegExp(`/h/${daemon.serverId}/plugin/baton/surface/runs`),
    );
    await waitForSidebarClosed(page);
    await expect(page.getByTestId("runs-screen")).toBeVisible();
    await expect(page.getByTestId("runs-screen-tabs")).toBeVisible();
    await expect(page.getByTestId("runs-screen-tabs-all")).toBeVisible();
    await expect(page.getByTestId("runs-screen-tabs-active")).toBeVisible();
    await expect(page.getByTestId("runs-screen-tabs-paused")).toBeVisible();
    await expect(page.getByTestId("runs-screen-tabs-closed")).toBeVisible();
    await expectElementFitsViewport(page, "runs-screen");
    await expectContainerNoHorizontalOverflow(page, "runs-screen", "Runs screen");

    // Seeded active and closed runs must both be visible on the All tab.
    await expect(
      page.getByTestId(`run-card-${seededMatrix.activeRunId}`),
    ).toBeVisible({ timeout: 10_000 });
    await expect(
      page.getByTestId(`run-card-${seededMatrix.closedRunId}`),
    ).toBeVisible({ timeout: 10_000 });
    await expectThemeReadable(page, "runs-screen", scheme, {
      label: "Runs screen (seeded all)",
    });
    await attachScreenshot(page, testInfo, "runs-screen-seeded-all");

    await page.getByTestId("runs-screen-tabs-closed").click();
    await expect(
      page.getByTestId(`run-card-${seededMatrix.closedRunId}`),
    ).toBeVisible();
    await expect(
      page.getByTestId(`run-card-${seededMatrix.activeRunId}`),
    ).toHaveCount(0);
    await expectNoHorizontalOverflow(page, "Runs closed filter");
    await attachScreenshot(page, testInfo, "runs-screen-closed-filter");

    // After daemon restart, OrchestratorEngine cold-boot reconciliation moves
    // previously active seeded runs to `paused`, so Paused surfaces both.
    await page.getByTestId("runs-screen-tabs-paused").click();
    await expect(
      page.getByTestId(`run-card-${seededMatrix.activeRunId}`),
    ).toBeVisible();
    await expect(
      page.getByTestId(`run-card-${seededMatrix.l1RunId}`),
    ).toBeVisible();
    await expect(
      page.getByTestId(`run-card-${seededMatrix.closedRunId}`),
    ).toHaveCount(0);
    await expectNoHorizontalOverflow(page, "Runs paused filter");
    await attachScreenshot(page, testInfo, "runs-screen-paused-filter");

    // Active tab is empty right after cold-boot reconciliation.
    await page.getByTestId("runs-screen-tabs-active").click();
    await expect(
      page.getByTestId(`run-card-${seededMatrix.activeRunId}`),
    ).toHaveCount(0);
    await expect(
      page.getByTestId(`run-card-${seededMatrix.closedRunId}`),
    ).toHaveCount(0);
    await expectNoHorizontalOverflow(page, "Runs active filter");
    await attachScreenshot(page, testInfo, "runs-screen-active-filter");
    } finally {
      // Restore the worker-shared seeded teams after this test applies the
      // `cost_saver` recipe, so subsequent specs start from the clean baseline.
      await daemon.restoreSeededTeams(seededMatrix);
    }
  });
});
