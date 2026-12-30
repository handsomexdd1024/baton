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
import { expect, test } from "../fixtures/test";

test.describe("Wave 3 desktop 1280x800 light verification", () => {
  test("TeamsScreen renders compact overview <=240px, global AI drawer across tabs, MasterDetailSplit, and ConfirmModal", async ({
    page,
    daemon,
  }, testInfo) => {
    await page.setViewportSize(DESKTOP_VIEWPORT);
    await openApp(page, daemon);
    await openSidebar(page);
    await page.getByTestId("plugin-sidebar-baton-sidebar-teams").click();
    await expect(page).toHaveURL(
      new RegExp(`/h/${daemon.serverId}/plugin/baton/surface/teams`),
    );

    const teamsScreen = page.getByTestId("teams-screen");
    await expect(teamsScreen).toBeVisible({ timeout: 15_000 });

    // Overview card height stays compact (<= 240px) at 1280x800.
    const overviewCard = page.getByTestId("teams-overview-card");
    await expect(overviewCard).toBeVisible();
    const overviewBox = await overviewCard.boundingBox();
    expect(overviewBox, "teams-overview-card bounding box").toBeTruthy();
    expect(
      overviewBox!.height,
      `teams-overview-card height ${overviewBox!.height.toFixed(1)}px must be <= 240px`,
    ).toBeLessThanOrEqual(240);

    // Top-right AI designer drawer defaults collapsed, toggles open, and persists across tabs.
    const aiToggle = page.getByTestId("teams-assist-toggle-btn");
    await expect(aiToggle).toBeVisible();
    await expect(page.getByTestId("teams-assist-card")).toHaveCount(0);
    await aiToggle.click();
    await expect(page.getByTestId("teams-assist-card")).toBeVisible();
    await expectThemeReadable(page, page.getByTestId("teams-assist-card"), "light", {
      label: "Teams AI drawer (desktop)",
    });

    // Stage 3B: quick recipe chips -> semantic diff preview -> validation banner -> discard loop.
    const assistCard = page.getByTestId("teams-assist-card");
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

    // Switch to Host Routes tab while drawer stays open across tabs.
    await page.getByTestId("teams-tab-routes").click();
    await expect(page.getByTestId("teams-assist-card")).toBeVisible();
    await expect(page.getByTestId("teams-routes-split-wide")).toBeVisible();
    const routesMaster = page.getByTestId("teams-routes-split-master");
    const routesDetail = page.getByTestId("teams-routes-split-detail");
    const routesMasterBox = await routesMaster.boundingBox();
    const routesDetailBox = await routesDetail.boundingBox();
    expect(routesMasterBox && routesDetailBox).toBeTruthy();
    expect(routesMasterBox!.width).toBeGreaterThanOrEqual(259);
    expect(routesMasterBox!.width).toBeLessThanOrEqual(301);
    expect(routesDetailBox!.x).toBeGreaterThanOrEqual(
      routesMasterBox!.x + routesMasterBox!.width - 1,
    );
    expect(routesDetailBox!.width).toBeLessThanOrEqual(721);

    // Routes reset ConfirmModal: cancel leaves page intact.
    await page.getByTestId("routes-reset-defaults-btn").click();
    const routesConfirm = page.getByTestId("orch-confirm-modal");
    await expect(routesConfirm).toBeVisible();
    await expect
      .poll(() =>
        routesConfirm.evaluate((el) => {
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
    await expectThemeReadable(page, routesConfirm, "light", {
      label: "Routes reset ConfirmModal",
    });
    await page.getByTestId("orch-confirm-modal-cancel").click();
    await expect(routesConfirm).toHaveCount(0);
    await expect(page.getByTestId("teams-routes-split-wide")).toBeVisible();

    await attachScreenshot(page, testInfo, "desktop-teams-routes-split");

    // Close AI drawer and return to first team tab.
    await page.getByTestId("teams-assist-close-btn").click();
    await expect(page.getByTestId("teams-assist-card")).toHaveCount(0);
    const firstTeamTab = page
      .getByTestId("teams-screen-tabs")
      .getByRole("tab")
      .first();
    await firstTeamTab.click();
    await expect(overviewCard).toBeVisible();

    // Danger Zone ConfirmModal on Reset Defaults (cancel = no-op).
    await page.getByTestId("teams-reset-defaults-btn").click();
    const resetModal = page.getByTestId("orch-confirm-modal");
    await expect(resetModal).toBeVisible();
    await page.getByTestId("orch-confirm-modal-cancel").click();
    await expect(resetModal).toHaveCount(0);

    // Clone a temporary team via teams-tab-add, then test Remove Team ConfirmModal:
    // cancel preserves the cloned tab; confirm actually removes it without touching seeded teams.
    const tabList = page.getByTestId("teams-screen-tabs").getByRole("tab");
    const initialTabCount = await tabList.count();
    await page.getByTestId("teams-tab-add").click();
    await expect(tabList).toHaveCount(initialTabCount + 1);
    const removeTeamBtn = page.getByTestId("teams-remove-team-btn");
    await expect(removeTeamBtn).toBeVisible();
    await removeTeamBtn.click();
    const removeModal = page.getByTestId("orch-confirm-modal");
    await expect(removeModal).toBeVisible();
    await page.getByTestId("orch-confirm-modal-cancel").click();
    await expect(removeModal).toHaveCount(0);
    await expect(tabList).toHaveCount(initialTabCount + 1);
    await removeTeamBtn.click();
    await expect(removeModal).toBeVisible();
    await page.getByTestId("orch-confirm-modal-confirm").click();
    await expect(removeModal).toHaveCount(0);
    await expect(tabList).toHaveCount(initialTabCount);
    await firstTeamTab.click();
    await expect(overviewCard).toBeVisible();

    // Check MasterDetailSplit on Tiers, Anchors, and Dynamic sub-tabs via health summary jumps.
    for (const [btnId, splitId] of [
      ["teams-health-tiers-btn", "teams-tiers-split"],
      ["teams-health-anchors-btn", "teams-anchors-split"],
      ["teams-health-dynamic-btn", "teams-dynamic-split"],
    ] as const) {
      await page.getByTestId(btnId).click();
      const wide = page.getByTestId(`${splitId}-wide`);
      await expect(wide).toBeVisible();
      const master = page.getByTestId(`${splitId}-master`);
      const detail = page.getByTestId(`${splitId}-detail`);
      const mBox = await master.boundingBox();
      const dBox = await detail.boundingBox();
      expect(mBox && dBox, `${splitId} boxes`).toBeTruthy();
      expect(mBox!.width).toBeGreaterThanOrEqual(259);
      expect(mBox!.width).toBeLessThanOrEqual(301);
      expect(dBox!.x).toBeGreaterThanOrEqual(mBox!.x + mBox!.width - 1);
      expect(dBox!.width).toBeLessThanOrEqual(721);
      await expectContainerNoHorizontalOverflow(page, wide, `${splitId} wide`);
      await expectThemeReadable(page, wide, "light", { label: `${splitId} wide` });
      if (splitId === "teams-tiers-split") {
        await attachScreenshot(page, testInfo, "desktop-teams-tiers-split");
      }
      // Return to Overview sub-tab for next health shortcut click.
      await page.getByTestId("teams-sub-tabs").getByRole("tab").first().click();
      await expect(overviewCard).toBeVisible();
    }

    await expectContainerNoHorizontalOverflow(page, teamsScreen, "TeamsScreen desktop");
    await expectThemeReadable(page, teamsScreen, "light", {
      label: "TeamsScreen desktop",
    });
    await attachScreenshot(page, testInfo, "desktop-teams-overview");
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

    // Close Run ConfirmModal cancel leaves Run open.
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
