import {
  attachScreenshot,
  openApp,
  openSidebar,
  waitForElementBoxStable,
} from "../fixtures/app";
import { expect, test } from "../fixtures/test";

test.describe("plugin execution approval at 390x844", () => {
  test("declining keeps Baton UI unloaded", async ({ page, daemon }, testInfo) => {
    await openApp(page, daemon, { decision: "decline" });

    await expect(page.getByTestId("plugin-execution-approval")).toBeHidden();
    await openSidebar(page);
    await expect(page.getByTestId("sidebar-workspaces-section-header")).toBeVisible();

    await expect(
      page.locator('[data-testid^="plugin-sidebar-baton"]'),
    ).toHaveCount(0);
    await expect(page.getByTestId("sidebar-plugins-header")).toHaveCount(0);
    await expect(page.getByTestId("sidebar-plugins")).toHaveCount(0);

    await page.getByTestId("sidebar-more").click();
    await expect(page.getByTestId("sidebar-more-sheet-content")).toBeVisible();
    await waitForElementBoxStable(page, "sidebar-more-sheet-content");
    await expect(page.getByTestId("sidebar-more-archived")).toBeVisible();
    await expect(page.getByTestId("sidebar-more-archived")).toBeInViewport({
      timeout: 5_000,
    });
    await expect(page.getByTestId("sidebar-add-project")).toBeInViewport({
      timeout: 5_000,
    });
    // Paseo 0.23.0 renders the built-in "Plugins" menuitem inside the More
    // bottom sheet with testID "sidebar-plugins"; ensure no Baton plugin
    // entries or plugin sidebar section header are mounted, and that any
    // "sidebar-plugins" node is strictly that single host menuitem.
    const moreSheet = page.getByTestId("sidebar-more-sheet-content");
    await expect(
      page.locator('[data-testid^="plugin-sidebar-baton"]'),
    ).toHaveCount(0);
    await expect(page.getByTestId("sidebar-plugins-header")).toHaveCount(0);
    const allSidebarPlugins = page.getByTestId("sidebar-plugins");
    const pluginsCount = await allSidebarPlugins.count();
    expect(pluginsCount).toBeLessThanOrEqual(1);
    if (pluginsCount === 1) {
      const sheetSidebarPlugins = moreSheet.getByTestId("sidebar-plugins");
      await expect(sheetSidebarPlugins).toHaveCount(1);
      await expect(sheetSidebarPlugins).toHaveAttribute("role", "menuitem");
      await expect(sheetSidebarPlugins).toHaveText(/^Plugins$/);
    }

    await attachScreenshot(page, testInfo, "declined-sidebar-more");
  });

  test("allowing loads the client and exposes accessible sidebar entries", async ({ page, daemon }, testInfo) => {
    await openApp(page, daemon, { decision: "allow" });

    const orchestratorRow = page.getByTestId(
      "plugin-sidebar-baton-sidebar-orchestrator",
    );
    const teamsRow = page.getByTestId(
      "plugin-sidebar-baton-sidebar-teams",
    );
    await expect(orchestratorRow).toHaveCount(1);
    await expect(teamsRow).toHaveCount(1);

    await openSidebar(page);
    await expect(orchestratorRow).toBeVisible();
    await expect(teamsRow).toBeVisible();
    await expect(orchestratorRow).toHaveAttribute("role", "button");
    await expect(orchestratorRow).toHaveAttribute("aria-label", "Baton Runs");
    await expect(teamsRow).toHaveAttribute("role", "button");
    await expect(teamsRow).toHaveAttribute("aria-label", "Teams");

    await attachScreenshot(page, testInfo, "allowed-sidebar-plugins");
  });
});
