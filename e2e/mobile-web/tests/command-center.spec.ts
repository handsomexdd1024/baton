import {
  attachScreenshot,
  clickCommandCenterAction,
  expectContainerNoHorizontalOverflow,
  expectElementFitsViewport,
  expectNoHorizontalOverflow,
  openApp,
  openCommandCenter,
  openWorkspace,
} from "../fixtures/app";
import { expect, test } from "../fixtures/test";

const M2_ORCHESTRATOR_COMMANDS = [
  "Baton: Open Command Center",
  "Baton: Open Teams",
  "Baton: Run Worktree GC",
];

const DEPRECATED_PRE_M2_COMMANDS = [
  // Legacy Captain wording is retired; neither the old nor the Conductor
  // wording should surface as a separate command outside the 3 M2 actions.
  "Baton: New Captain Session",
  "Baton: New Conductor Session",
  "Baton: Open Runs",
  "Baton: Open Workspace Team Tab",
  "Baton: Open DAG Tasks",
  "Baton: Open Merge Queue",
  "Baton: Open Comm Feed & Notes",
];

test.describe("Command Center integration at 390x844 (M2)", () => {
  test("workspace Command Center exposes only 3 M2 actions and opens unified OrchestratorPanel", async ({
    page,
    daemon,
    workspace,
  }, testInfo) => {
    await openApp(page, daemon);
    await openWorkspace(page, workspace);
    await openCommandCenter(page);

    await expect(page.getByTestId("command-center-panel")).toBeVisible();
    const results = page.getByTestId("command-center-results");
    for (const title of M2_ORCHESTRATOR_COMMANDS) {
      await expect(results.getByText(title, { exact: true })).toBeVisible();
    }
    for (const legacyTitle of DEPRECATED_PRE_M2_COMMANDS) {
      await expect(results.getByText(legacyTitle, { exact: true })).toHaveCount(0);
    }
    await expectElementFitsViewport(page, "command-center-panel");
    await expectNoHorizontalOverflow(page, "Command Center");

    const searchInput = page.getByTestId("command-center-input");
    await searchInput.fill("Baton");
    await expect(searchInput).toHaveValue("Baton");
    for (const title of M2_ORCHESTRATOR_COMMANDS) {
      await expect(results.getByText(title, { exact: true })).toBeVisible();
    }
    await attachScreenshot(page, testInfo, "command-center-actions");

    await clickCommandCenterAction(page, "Baton: Open Command Center");
    await expect(page.getByTestId("command-center-panel")).toBeHidden();
    await expect(page.getByTestId("orch-panel-root")).toBeVisible({
      timeout: 15_000,
    });
    await expectContainerNoHorizontalOverflow(
      page,
      "orch-panel-root",
      "OrchestratorPanel opened from Command Center",
    );
    await attachScreenshot(page, testInfo, "command-center-opened-orchestrator");
  });

  test("Command Center Open Teams navigates to the Teams screen", async ({
    page,
    daemon,
    workspace,
  }, testInfo) => {
    await openApp(page, daemon);
    await openWorkspace(page, workspace);
    await openCommandCenter(page);

    await clickCommandCenterAction(page, "Baton: Open Teams");
    await expect(page).toHaveURL(
      new RegExp(`/h/${daemon.serverId}/plugin/baton/surface/teams`),
    );
    await expect(page.getByTestId("teams-screen")).toBeVisible({ timeout: 10_000 });
    await expectNoHorizontalOverflow(page, "Teams screen from Command Center");
    await attachScreenshot(page, testInfo, "command-center-opened-teams");
  });
});
