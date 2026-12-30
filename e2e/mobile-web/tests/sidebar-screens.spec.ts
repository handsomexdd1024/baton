import {
  attachScreenshot,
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

    await page.getByTestId("teams-tab-routes").click();
    await expect(page.getByTestId("teams-tab-routes")).toBeVisible();
    await expect(page.getByTestId("teams-sub-tabs")).toBeHidden();
    await expectContainerNoHorizontalOverflow(
      page,
      "teams-screen",
      "Teams routes tab",
    );
    await attachScreenshot(page, testInfo, "teams-routes-tab");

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
