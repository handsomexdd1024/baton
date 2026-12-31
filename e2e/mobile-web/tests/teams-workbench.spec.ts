import {
  attachScreenshot,
  DESKTOP_VIEWPORT,
  MOBILE_VIEWPORT,
  openApp,
  openSidebar,
} from "../fixtures/app";
import { expect, test } from "../fixtures/test";
import {
  assertRoleEditorFlatControls,
  assertWorkbenchGeometryAndIndependentScroll,
  assertWorkbenchSurfaceQuality,
  createScratchTeamWithLongRoleList,
  measureScrollHost,
  removeScratchTeam,
} from "../fixtures/workbench-helpers";

async function openTeamsSurface(page: Parameters<typeof openApp>[0], daemon: Parameters<typeof openApp>[1]) {
  await openApp(page, daemon);
  await openSidebar(page);
  await page.getByTestId("plugin-sidebar-baton-sidebar-teams").click();
  await expect(page).toHaveURL(
    new RegExp(`/h/${daemon.serverId}/plugin/baton/surface/teams`),
  );
  await expect(page.getByTestId("teams-screen")).toBeVisible({ timeout: 15_000 });
}

test.describe("Teams flat workbench geometry at desktop 1280x800", () => {
  test.use({ viewport: DESKTOP_VIEWPORT });

  test("two-column workbench scrolls roles/editor independently, keeps header/right fixed, and exposes flat role controls", async ({
    page,
    daemon,
    seededMatrix,
  }, testInfo) => {
    const scheme = testInfo.project.use.colorScheme === "dark" ? "dark" : "light";
    expect(seededMatrix.activeWorkspace.workspaceId).toBeTruthy();
    await openTeamsSurface(page, daemon);

    const teamsScreen = page.getByTestId("teams-screen");
    // Seeded standard team roles carry the configured flat host/provider/model
    // binding (local / cost-saver-e2e / e2e-quality).
    await assertRoleEditorFlatControls(page, "researcher");

    const scratch = await createScratchTeamWithLongRoleList(page, {
      maxAddedRoles: 14,
      minAddedRoles: 6,
      minOverflowPx: 40,
    });
    await expect(
      page.locator('[data-testid^="teams-team-option-"]'),
    ).toHaveCount(scratch.teamOptionsAfter);
    expect(
      scratch.addedRoles,
      "real Add Role button clones roles for the long list",
    ).toBeGreaterThanOrEqual(6);

    const geometry = await assertWorkbenchGeometryAndIndependentScroll(
      page,
      "teams-workbench-desktop",
    );
    await assertWorkbenchSurfaceQuality(
      page,
      teamsScreen,
      "Teams workbench desktop 1280x800",
      scheme,
    );

    const rolesScroll = await measureScrollHost(page, "teams-roles-scroll");
    const editorScroll = await measureScrollHost(page, "teams-role-editor-scroll");
    console.log(
      "[teams-workbench]",
      JSON.stringify({
        label: "desktop-1280x800",
        addedRealRoles: scratch.addedRoles,
        geometry,
        rolesScroll,
        editorScroll,
      }),
    );
    await attachScreenshot(page, testInfo, "teams-workbench-desktop-geometry");

    await removeScratchTeam(page);
    await expect(page.getByTestId("teams-screen")).toBeVisible();
    await expect(
      page.locator('[data-testid^="teams-team-option-"]'),
    ).toHaveCount(scratch.teamOptionsBefore);
  });
});

test.describe("Teams flat workbench geometry at mobile 390x844", () => {
  test.use({ viewport: MOBILE_VIEWPORT });

  test("two-column workbench scrolls roles/editor independently, keeps header/right fixed, and exposes flat role controls", async ({
    page,
    daemon,
    seededMatrix,
  }, testInfo) => {
    const scheme = testInfo.project.use.colorScheme === "dark" ? "dark" : "light";
    expect(seededMatrix.activeWorkspace.workspaceId).toBeTruthy();
    await openTeamsSurface(page, daemon);

    const teamsScreen = page.getByTestId("teams-screen");
    await assertRoleEditorFlatControls(page, "researcher");

    const scratch = await createScratchTeamWithLongRoleList(page, {
      maxAddedRoles: 14,
      minAddedRoles: 6,
      minOverflowPx: 40,
    });
    await expect(
      page.locator('[data-testid^="teams-team-option-"]'),
    ).toHaveCount(scratch.teamOptionsAfter);
    expect(
      scratch.addedRoles,
      "real Add Role button clones roles for the long list",
    ).toBeGreaterThanOrEqual(6);

    const geometry = await assertWorkbenchGeometryAndIndependentScroll(
      page,
      "teams-workbench-mobile",
    );
    await assertWorkbenchSurfaceQuality(
      page,
      teamsScreen,
      "Teams workbench mobile 390x844",
      scheme,
    );

    const rolesScroll = await measureScrollHost(page, "teams-roles-scroll");
    const editorScroll = await measureScrollHost(page, "teams-role-editor-scroll");
    console.log(
      "[teams-workbench]",
      JSON.stringify({
        label: "mobile-390x844",
        addedRealRoles: scratch.addedRoles,
        geometry,
        rolesScroll,
        editorScroll,
      }),
    );
    await attachScreenshot(page, testInfo, "teams-workbench-mobile-geometry");

    await removeScratchTeam(page);
    await expect(page.getByTestId("teams-screen")).toBeVisible();
    await expect(
      page.locator('[data-testid^="teams-team-option-"]'),
    ).toHaveCount(scratch.teamOptionsBefore);
  });
});
