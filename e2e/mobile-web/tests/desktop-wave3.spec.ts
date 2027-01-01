import {
  attachScreenshot,
  DESKTOP_VIEWPORT,
  expectAccessibleButton,
  expectContainerNoHorizontalOverflow,
  expectThemeReadable,
  openApp,
  openOrchestratorPanelFromDesktopHeader,
  openSidebar,
  workspaceDeck,
} from "../fixtures/app";
import {
  assertRoleEditorFlatControls,
  readWorkbenchGeometry,
} from "../fixtures/workbench-helpers";
import { expect, test } from "../fixtures/test";

test.describe("Wave 3 desktop 1280x800 light verification", () => {
  test("Teams workbench replaces overview/route splits with flat role editor, AI drawer opens from menu, and ConfirmModal guards reset/remove", async ({
    page,
    daemon,
    seededMatrix,
  }, testInfo) => {
    expect(seededMatrix.activeWorkspace.workspaceId).toBeTruthy();
    await page.setViewportSize(DESKTOP_VIEWPORT);
    await openApp(page, daemon);
    await openSidebar(page);
    await page.getByTestId("plugin-sidebar-baton-sidebar-teams").click();
    await expect(page).toHaveURL(
      new RegExp(`/h/${daemon.serverId}/plugin/baton/surface/teams`),
    );

    const teamsScreen = page.getByTestId("teams-screen");
    await expect(teamsScreen).toBeVisible({ timeout: 15_000 });

    // Retired overview/tabs/route-split UI is gone; two-column flat workbench is mounted.
    for (const retired of [
      "teams-overview-card",
      "teams-screen-tabs",
      "teams-tab-routes",
      "teams-sub-tabs",
      "teams-health-tiers-btn",
      "teams-health-anchors-btn",
      "teams-health-dynamic-btn",
    ]) {
      await expect(page.getByTestId(retired), `retired ${retired}`).toHaveCount(0);
    }
    await expect(page.getByTestId("teams-workbench")).toBeVisible();
    await expect(page.getByTestId("teams-roles-column")).toBeVisible();
    await expect(page.getByTestId("teams-role-editor-column")).toBeVisible();
    const geometry = await readWorkbenchGeometry(page);
    expect(geometry.editorColumn, "editor column geometry").toBeTruthy();
    expect(geometry.editorColumn!.width).toBeLessThanOrEqual(680.5);
    expect(geometry.editorColumn!.maxWidth).toBe("680px");

    // Top-right AI designer drawer lives in the [⋯] menu, defaults collapsed,
    // toggles open, and persists across role/team changes.
    await page.getByTestId("teams-more-btn").click();
    await expect(page.getByTestId("teams-more-menu")).toBeVisible();
    const aiToggle = page.getByTestId("teams-assist-toggle-btn");
    await expectAccessibleButton(aiToggle, "Teams AI drawer toggle");
    await expect(page.getByTestId("teams-assist-card")).toHaveCount(0);
    await aiToggle.click();
    await expect(page.getByTestId("teams-assist-card")).toBeVisible();
    // Host Modal animates its opacity in; wait for it to be fully painted
    // before running contrast sampling or interacting with its content.
    const assistCard = page.getByTestId("teams-assist-card");
    await expect
      .poll(() =>
        assistCard.evaluate((el) => {
          let op = 1;
          let cur: Element | null = el;
          while (cur) {
            const v = Number.parseFloat(getComputedStyle(cur).opacity);
            if (Number.isFinite(v)) op *= v;
            cur = cur.parentElement;
          }
          return op;
        }),
      )
      .toBeGreaterThan(0.95);
    await expectThemeReadable(page, page.getByTestId("teams-assist-card"), "light", {
      label: "Teams AI drawer (desktop)",
    });

    // Stage 3B: quick recipe chips -> semantic diff preview -> validation banner -> discard loop.
    for (const recipeId of [
      "cost_saver",
      "max_quality",
      "fast_iteration",
      "enable_hetero_review",
    ] as const) {
      await expectAccessibleButton(
        page.getByTestId(`teams-assist-recipe-${recipeId}`),
        `Desktop assist recipe ${recipeId}`,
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
      "Desktop assist apply button",
    );
    await expectAccessibleButton(
      page.getByTestId("teams-assist-discard-btn"),
      "Desktop assist discard button",
    );
    await expectContainerNoHorizontalOverflow(
      page,
      assistCard,
      "Teams AI drawer diff (desktop)",
    );
    await expectThemeReadable(page, assistCard, "light", {
      label: "Teams AI drawer diff (desktop)",
    });
    // F-03/F-05: Assert zero CJK leakage inside desktop EN-US AI drawer preview.
    const desktopAssistText = await assistCard.innerText();
    expect(
      desktopAssistText,
      "Desktop EN-US Teams AI drawer must not contain CJK text",
    ).not.toMatch(/[\u4e00-\u9fff]/);
    await attachScreenshot(page, testInfo, "desktop-teams-assist-diff");
    await page.getByTestId("teams-assist-discard-btn").click();
    await expect(page.getByTestId("teams-assist-diff-list")).toHaveCount(0);

    // The AI drawer is a host Modal dialog: close it before changing the
    // underlying workbench selection, then reopen it from the [⋯] menu.
    await page.getByTestId("teams-assist-close-btn").click();
    await expect(assistCard).toHaveCount(0);
    await page.getByTestId("teams-role-option-researcher").click();
    const teamOptions = page.locator('[data-testid^="teams-team-option-"]');
    const initialTeamCount = await teamOptions.count();
    await teamOptions.nth(1).click();
    await teamOptions.first().click();
    await expect(page.getByTestId("teams-role-id-input")).toHaveValue("researcher");
    await page.getByTestId("teams-more-btn").click();
    await expect(page.getByTestId("teams-more-menu")).toBeVisible();
    await page.getByTestId("teams-assist-toggle-btn").click();
    await expect(assistCard).toBeVisible();

    // Close AI drawer.
    await page.getByTestId("teams-assist-close-btn").click();
    await expect(assistCard).toHaveCount(0);

    // Danger Zone ConfirmModal on Reset Defaults (cancel = no-op).
    await page.getByTestId("teams-more-btn").click();
    await expect(page.getByTestId("teams-more-menu")).toBeVisible();
    await page.getByTestId("teams-reset-defaults-btn").click();
    const resetModal = page.getByTestId("orch-confirm-modal");
    await expect(resetModal).toBeVisible();
    await expect
      .poll(() =>
        resetModal.evaluate((el) => {
          let op = 1;
          let cur: Element | null = el;
          while (cur) {
            const v = Number.parseFloat(getComputedStyle(cur).opacity);
            if (Number.isFinite(v)) op *= v;
            cur = cur.parentElement;
          }
          return op;
        }),
      )
      .toBeGreaterThan(0.95);
    await expectThemeReadable(page, resetModal, "light", {
      label: "Teams reset ConfirmModal",
    });
    // Single-team reset uses the v1.5.0 scoped confirmation copy and keeps
    // sibling teams untouched.
    await expect(
      page.getByText(/Reset current team to defaults\?|确认重置当前团队？/),
    ).toBeVisible();
    await expect(resetModal).toContainText(
      /Only “.*” will be reset|仅将当前选中的「.*」恢复/,
    );
    await expectAccessibleButton(
      page.getByTestId("orch-confirm-modal-cancel"),
      "Reset defaults cancel",
    );
    await expectAccessibleButton(
      page.getByTestId("orch-confirm-modal-confirm"),
      "Reset defaults confirm",
    );
    await page.getByTestId("orch-confirm-modal-cancel").click();
    await expect(resetModal).toHaveCount(0);
    await expect(page.getByTestId("teams-workbench")).toBeVisible();

    // Clone a temporary team, then test Remove Team ConfirmModal:
    // cancel preserves the cloned team; confirm removes only that scratch team.
    await page.getByTestId("teams-clone-team-btn").click();
    await expect(teamOptions).toHaveCount(initialTeamCount + 1);
    await page.getByTestId("teams-more-btn").click();
    await expect(page.getByTestId("teams-more-menu")).toBeVisible();
    const removeTeamBtn = page.getByTestId("teams-remove-team-btn");
    await expectAccessibleButton(removeTeamBtn, "Remove team menu item");
    await removeTeamBtn.click();
    const removeModal = page.getByTestId("orch-confirm-modal");
    await expect(removeModal).toBeVisible();
    await expectAccessibleButton(
      page.getByTestId("orch-confirm-modal-cancel"),
      "Remove team cancel",
    );
    await page.getByTestId("orch-confirm-modal-cancel").click();
    await expect(removeModal).toHaveCount(0);
    await expect(teamOptions).toHaveCount(initialTeamCount + 1);
    await page.getByTestId("teams-more-btn").click();
    await expect(page.getByTestId("teams-more-menu")).toBeVisible();
    await removeTeamBtn.click();
    await expect(removeModal).toBeVisible();
    await page.getByTestId("orch-confirm-modal-confirm").click();
    await expect(removeModal).toHaveCount(0);
    await expect(teamOptions).toHaveCount(initialTeamCount);
    await page.waitForTimeout(700);
    await teamOptions.first().click();
    await expect(page.getByTestId("teams-workbench")).toBeVisible();

    // Flat direct binding, custom-model toggle, and five explicit thinking controls.
    await assertRoleEditorFlatControls(page, "researcher");

    await expectContainerNoHorizontalOverflow(page, teamsScreen, "TeamsScreen desktop");
    await expectThemeReadable(page, teamsScreen, "light", {
      label: "TeamsScreen desktop",
    });
    await attachScreenshot(page, testInfo, "desktop-teams-workbench");
  });

  test("RunsScreen ConfirmModal guards Close and GC without mutating state on cancel", async ({
    page,
    daemon,
    seededMatrix,
  }, testInfo) => {
    await page.setViewportSize(DESKTOP_VIEWPORT);
    await openApp(page, daemon);
    await openSidebar(page);
    await page
      .getByTestId("plugin-sidebar-baton-sidebar-orchestrator")
      .click();
    await expect(page).toHaveURL(
      new RegExp(`/h/${daemon.serverId}/plugin/baton/surface/runs`),
    );

    const runsScreen = page.getByTestId("runs-screen");
    await expect(runsScreen).toBeVisible({ timeout: 15_000 });
    await expect(
      page.getByTestId(`run-card-${seededMatrix.activeRunId}`),
    ).toBeVisible({ timeout: 10_000 });

    // Global GC ConfirmModal cancel = no-op.
    await page.getByTestId("runs-global-gc-btn").click();
    const gcModal = page.getByTestId("orch-confirm-modal");
    await expect(gcModal).toBeVisible();
    await expect
      .poll(() =>
        gcModal.evaluate((el) => {
          let op = 1;
          let cur: Element | null = el;
          while (cur) {
            const v = Number.parseFloat(getComputedStyle(cur).opacity);
            if (Number.isFinite(v)) op *= v;
            cur = cur.parentElement;
          }
          return op;
        }),
      )
      .toBeGreaterThan(0.95);
    await expectThemeReadable(page, gcModal, "light", { label: "Runs GC ConfirmModal" });
    await page.getByTestId("orch-confirm-modal-cancel").click();
    await expect(gcModal).toHaveCount(0);

    // Global GC ConfirmModal confirm closes cleanly and leaves protected active/paused Run visible.
    await page.getByTestId("runs-global-gc-btn").click();
    await expect(gcModal).toBeVisible();
    await page.getByTestId("orch-confirm-modal-confirm").click();
    await expect(gcModal).toHaveCount(0);
    await expect(
      page.getByTestId(`run-card-${seededMatrix.activeRunId}`),
    ).toBeVisible();

    // Run Close ConfirmModal cancel keeps the run card visible under Paused tab.
    await page.getByTestId("runs-screen-tabs-paused").click();
    const closeBtn = page.getByTestId(`run-close-btn-${seededMatrix.activeRunId}`);
    await expect(closeBtn).toBeVisible();
    await closeBtn.click();
    const closeModal = page.getByTestId("orch-confirm-modal");
    await expect(closeModal).toBeVisible();
    await page.getByTestId("orch-confirm-modal-cancel").click();
    await expect(closeModal).toHaveCount(0);
    await expect(
      page.getByTestId(`run-card-${seededMatrix.activeRunId}`),
    ).toBeVisible();

    await expectContainerNoHorizontalOverflow(page, runsScreen, "RunsScreen desktop");
    await expectThemeReadable(page, runsScreen, "light", { label: "RunsScreen desktop" });
    await attachScreenshot(page, testInfo, "desktop-runs-screen");
  });

  test("OrchestratorPanel desktop shows MembersView, dynamic Deliver tab (L3 vs L1), and Close ConfirmModal", async ({
    page,
    daemon,
    seededMatrix,
  }, testInfo) => {
    await page.setViewportSize(DESKTOP_VIEWPORT);
    await openApp(page, daemon);

    // L3 workspace shows all 4 tabs including Deliver.
    await page.goto(
      `${daemon.origin}/h/${seededMatrix.activeWorkspace.serverId}/workspace/${seededMatrix.activeWorkspace.workspaceId}`,
      { waitUntil: "domcontentloaded" },
    );
    await openOrchestratorPanelFromDesktopHeader(page, seededMatrix.activeWorkspace);
    const activeDeck = workspaceDeck(page, seededMatrix.activeWorkspace);
    await expect(activeDeck.getByTestId("orch-compact-team-header")).toBeVisible({
      timeout: 15_000,
    });
    await expect(activeDeck.getByTestId("orch-tab-tasks")).toBeVisible();
    await expect(activeDeck.getByTestId("orch-tab-members")).toBeVisible();
    await expect(activeDeck.getByTestId("orch-tab-deliver")).toBeVisible();
    await expect(activeDeck.getByTestId("orch-tab-activity")).toBeVisible();

    // MembersView groups active & collapsed retired members, with reverse jump.
    await activeDeck.getByTestId("orch-tab-members").click();
    const membersView = activeDeck.getByTestId("orch-members-view");
    await expect(membersView).toBeVisible();
    await expect(activeDeck.getByTestId("orch-members-captain-card")).toBeVisible();
    await expect(activeDeck.getByTestId("orch-member-card-old-helper")).toHaveCount(0);
    await activeDeck.getByTestId("orch-members-retired-toggle").click();
    await expect(activeDeck.getByTestId("orch-member-card-old-helper")).toBeVisible();
    await expectThemeReadable(page, membersView, "light", {
      label: "MembersView desktop",
    });
    await attachScreenshot(page, testInfo, "desktop-members-view");

    // Close Run ConfirmModal (in header [⋯] menu) cancel leaves Run open.
    await activeDeck.getByTestId("orch-header-more-btn").click();
    await expect(activeDeck.getByTestId("orch-header-more-menu")).toBeVisible();
    await activeDeck.getByTestId("orch-header-close-btn").click();
    const closeModal = page.getByTestId("orch-header-close-confirm-modal");
    await expect(closeModal).toBeVisible();
    await expectAccessibleButton(page.getByTestId("orch-header-close-cancel-btn"), "Cancel close");
    await page.getByTestId("orch-header-close-cancel-btn").click();
    await expect(closeModal).toHaveCount(0);
    await expect(activeDeck.getByTestId("orch-compact-team-header")).toBeVisible();

    // L1 workspace hides Deliver tab (3 tabs total).
    await page.goto(
      `${daemon.origin}/h/${seededMatrix.l1Workspace.serverId}/workspace/${seededMatrix.l1Workspace.workspaceId}`,
      { waitUntil: "domcontentloaded" },
    );
    await openOrchestratorPanelFromDesktopHeader(page, seededMatrix.l1Workspace);
    const l1Deck = workspaceDeck(page, seededMatrix.l1Workspace);
    await expect(l1Deck.getByTestId("orch-compact-team-header")).toBeVisible({
      timeout: 15_000,
    });
    await expect(l1Deck.getByTestId("orch-tab-tasks")).toBeVisible();
    await expect(l1Deck.getByTestId("orch-tab-members")).toBeVisible();
    await expect(l1Deck.getByTestId("orch-tab-activity")).toBeVisible();
    await expect(l1Deck.getByTestId("orch-tab-deliver")).toHaveCount(0);
    await expectThemeReadable(page, l1Deck.getByTestId("orch-panel-root"), "light", {
      label: "L1 OrchestratorPanel desktop",
    });
    await attachScreenshot(page, testInfo, "desktop-l1-no-deliver");
  });
});
