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
    await openApp(page, daemon);
    await openSidebar(page);

    await page.getByTestId("plugin-sidebar-baton-sidebar-teams").click();
    await expect(page).toHaveURL(
      new RegExp(`/h/${daemon.serverId}/plugin/baton/surface/teams`),
    );
    await waitForSidebarClosed(page);
    await expect(page.getByTestId("plugin-surface-title")).toBeVisible();
    await expect(page.getByTestId("teams-screen")).toBeVisible();
    await expect(page.getByTestId("teams-screen-tabs")).toBeVisible();
    await expect(page.getByTestId("teams-tab-add")).toBeVisible();
    await expect(page.getByTestId("teams-tab-routes")).toBeVisible();
    await expect(page.getByTestId("teams-sub-tabs")).toBeVisible();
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
    await expect(page.getByTestId("teams-assist-validation-banner")).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.getByTestId("teams-assist-diff-list")).toBeVisible();
    await expect(page.getByTestId("teams-assist-open-session-btn")).toHaveCount(0);
    await expectAccessibleButton(
      page.getByTestId("teams-assist-apply-btn"),
      "Assist apply button",
    );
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
    const beforeDiffText = await page.getByTestId("teams-assist-diff-list").innerText();
    const beforeChangeCountMatch = beforeDiffText.match(/Proposed Changes \((\d+)\)/);
    const beforeChangeCount = beforeChangeCountMatch
      ? Number.parseInt(beforeChangeCountMatch[1]!, 10)
      : 0;
    expect(beforeChangeCount).toBeGreaterThan(0);
    await attachScreenshot(page, testInfo, `teams-assist-diff-${scheme}`);

    // Discard clears pending preview without mutating config.
    await page.getByTestId("teams-assist-discard-btn").click();
    await expect(page.getByTestId("teams-assist-diff-list")).toHaveCount(0);

    // Re-preview cost_saver and strongly assert Apply completes without auto-save conflict/race.
    await page.getByTestId("teams-assist-recipe-cost_saver").click();
    await expect(page.getByTestId("teams-assist-validation-banner")).toBeVisible({
      timeout: 15_000,
    });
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

    await page.getByTestId("teams-tab-routes").click();
    await expect(page.getByTestId("teams-tab-routes")).toBeVisible();
    await expect(page.getByTestId("teams-sub-tabs")).toBeHidden();
    await expectContainerNoHorizontalOverflow(
      page,
      "teams-screen",
      "Teams routes tab",
    );
    await attachScreenshot(page, testInfo, "teams-routes-tab");

    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.getByTestId("teams-screen")).toBeVisible({ timeout: 20_000 });
    await page.getByTestId("teams-assist-toggle-btn").click();
    await expect(page.getByTestId("teams-assist-card")).toBeVisible();
    await page.getByTestId("teams-assist-recipe-cost_saver").click();
    await expect(page.getByTestId("teams-assist-validation-banner")).toBeVisible({
      timeout: 15_000,
    });
    // Wait for diff list after reload and assert applied changes persisted (strictly fewer changes
    // than before Apply; remaining ops are unconditional no-op `low -> low` / stallTriage echoes).
    const afterDiffList = page.getByTestId("teams-assist-diff-list");
    const afterDiffCount =
      (await afterDiffList.count()) > 0
        ? Number.parseInt(
            (await afterDiffList.innerText()).match(/Proposed Changes \((\d+)\)/)?.[1] ?? "0",
            10,
          )
        : 0;
    expect(
      afterDiffCount,
      `Expected persisted cost_saver reload diff (${afterDiffCount}) < initial (${beforeChangeCount})`,
    ).toBeLessThan(beforeChangeCount);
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
  });
});
