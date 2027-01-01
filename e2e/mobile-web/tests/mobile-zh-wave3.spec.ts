import {
  attachScreenshot,
  expectAccessibleButton,
  expectContainerNoHorizontalOverflow,
  expectNoEnglishEnumLeaks,
  expectThemeReadable,
  openApp,
  openOrchestratorPanelFromLauncher,
  openSidebar,
  openWorkspace,
  waitForSidebarClosed,
  workspaceDeck,
} from "../fixtures/app";
import { THINKING_CHOICES } from "../fixtures/workbench-helpers";
import { expect, test } from "../fixtures/test";

test.describe("Wave 3 zh-CN mobile 390x844 localization, touch targets, and contrast", () => {
  test("OrchestratorPanel Tasks, Members, Deliver, and Activity have zero English enum leaks, >=44px controls, and WCAG AA contrast", async ({
    page,
    daemon,
    seededMatrix,
  }, testInfo) => {
    await openApp(page, daemon);
    await openWorkspace(page, seededMatrix.activeWorkspace);
    await openOrchestratorPanelFromLauncher(page, seededMatrix.activeWorkspace);
    const deck = workspaceDeck(page, seededMatrix.activeWorkspace);
    const panel = deck.getByTestId("orch-panel-root");

    await expect(deck.getByTestId("orch-compact-team-header")).toBeVisible({
      timeout: 15_000,
    });

    // TasksView (zh-CN)
    const tasksView = deck.getByTestId("orch-tasks-view");
    await expect(tasksView).toBeVisible();
    await deck.getByTestId("orch-header-more-btn").click();
    await expect(deck.getByTestId("orch-header-more-menu")).toBeVisible();
    await expectAccessibleButton(
      deck.getByTestId("orch-header-open-captain-btn"),
      "zh header open conductor",
    );
    await expectAccessibleButton(
      deck.getByTestId("orch-header-close-btn"),
      "zh header close run",
    );
    await deck.getByTestId("orch-header-more-btn").click();
    await expect(deck.getByTestId("orch-header-more-menu")).toHaveCount(0);
    await expectContainerNoHorizontalOverflow(page, panel, "zh TasksView panel");
    await expectThemeReadable(page, panel, "light", { label: "zh TasksView" });
    await expectNoEnglishEnumLeaks(page, panel, "zh TasksView");
    await attachScreenshot(page, testInfo, "zh-tasks-view");

    // MembersView (zh-CN)
    await deck.getByTestId("orch-tab-members").click();
    const membersView = deck.getByTestId("orch-members-view");
    await expect(membersView).toBeVisible();
    const retiredToggle = deck.getByTestId("orch-members-retired-toggle");
    await expectAccessibleButton(retiredToggle, "zh retired members toggle");
    await retiredToggle.click();
    await expect(deck.getByTestId("orch-member-card-old-helper")).toBeVisible();
    await expectContainerNoHorizontalOverflow(page, panel, "zh MembersView panel");
    await expectThemeReadable(page, membersView, "light", { label: "zh MembersView" });
    await expectNoEnglishEnumLeaks(page, membersView, "zh MembersView");
    await attachScreenshot(page, testInfo, "zh-members-view");

    // DeliverView (zh-CN)
    await deck.getByTestId("orch-tab-deliver").click();
    const deliverView = deck.getByTestId("orch-deliver-view");
    await expect(deliverView).toBeVisible();
    await expectAccessibleButton(
      deck.getByTestId("orch-deliver-submit-btn"),
      "zh deliver submit button",
    );
    await expectContainerNoHorizontalOverflow(page, panel, "zh DeliverView panel");
    await expectThemeReadable(page, deliverView, "light", { label: "zh DeliverView" });
    await expectNoEnglishEnumLeaks(page, deliverView, "zh DeliverView");
    await attachScreenshot(page, testInfo, "zh-deliver-view");

    // ActivityView (zh-CN)
    await deck.getByTestId("orch-tab-activity").click();
    const activityView = deck.getByTestId("orch-activity-view");
    await expect(activityView).toBeVisible();
    await expectContainerNoHorizontalOverflow(page, panel, "zh ActivityView panel");
    await expectThemeReadable(page, activityView, "light", { label: "zh ActivityView" });
    await expectNoEnglishEnumLeaks(page, activityView, "zh ActivityView");
    await attachScreenshot(page, testInfo, "zh-activity-view");
  });

  test("RunsScreen and TeamsScreen (zh-CN) have zero English enum leaks, >=44px controls, and zero overflow", async ({
    page,
    daemon,
    seededMatrix,
  }, testInfo) => {
    await openApp(page, daemon);
    await openSidebar(page);
    await page
      .getByTestId("plugin-sidebar-baton-sidebar-orchestrator")
      .click();
    await waitForSidebarClosed(page);

    // RunsScreen (zh-CN)
    const runsScreen = page.getByTestId("runs-screen");
    await expect(runsScreen).toBeVisible({ timeout: 15_000 });
    await expect(
      page.getByTestId(`run-card-${seededMatrix.activeRunId}`),
    ).toBeVisible({ timeout: 10_000 });
    await expectAccessibleButton(
      page.getByTestId("runs-new-captain-toggle"),
      "zh runs new conductor toggle",
    );
    await expectAccessibleButton(
      page.getByTestId("runs-global-gc-btn"),
      "zh runs global gc button",
    );
    await expectContainerNoHorizontalOverflow(page, runsScreen, "zh RunsScreen");
    await expectThemeReadable(page, runsScreen, "light", { label: "zh RunsScreen" });
    await expectNoEnglishEnumLeaks(page, runsScreen, "zh RunsScreen");
    await attachScreenshot(page, testInfo, "zh-runs-screen");

    // TeamsScreen (zh-CN) — Overview, Tiers, Anchors, Dynamic, and Host Routes
    // Navigate back from RunsScreen so mobile menu button is accessible.
    await page.getByTestId("header-back-button").click();
    await expect(page.getByTestId("new-workspace-header")).toBeVisible();
    await openSidebar(page);
    await page.getByTestId("plugin-sidebar-baton-sidebar-teams").click();
    await waitForSidebarClosed(page);
    const teamsScreen = page.getByTestId("teams-screen");
    await expect(teamsScreen).toBeVisible({ timeout: 15_000 });
    await page.getByTestId("teams-more-btn").click();
    await expect(page.getByTestId("teams-more-menu")).toBeVisible();
    await expectAccessibleButton(
      page.getByTestId("teams-assist-toggle-btn"),
      "zh teams AI drawer toggle",
    );
    await expectContainerNoHorizontalOverflow(page, teamsScreen, "zh TeamsScreen overview");
    await expectThemeReadable(page, teamsScreen, "light", {
      label: "zh TeamsScreen overview",
    });
    await expectNoEnglishEnumLeaks(page, teamsScreen, "zh TeamsScreen overview");
    await attachScreenshot(page, testInfo, "zh-teams-overview");

    // Stage 3B: AI drawer quick recipe preview in zh-CN (zero English enum leaks, >=44px controls, contrast).
    await page.getByTestId("teams-assist-toggle-btn").click();
    const zhAssistCard = page.getByTestId("teams-assist-card");
    await expect(zhAssistCard).toBeVisible();
    for (const recipeId of [
      "cost_saver",
      "max_quality",
      "fast_iteration",
      "enable_hetero_review",
    ] as const) {
      await expectAccessibleButton(
        page.getByTestId(`teams-assist-recipe-${recipeId}`),
        `zh assist recipe ${recipeId}`,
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
      "zh assist apply button",
    );
    await expectAccessibleButton(
      page.getByTestId("teams-assist-discard-btn"),
      "zh assist discard button",
    );
    await expectContainerNoHorizontalOverflow(page, zhAssistCard, "zh Teams AI drawer diff");
    await expectThemeReadable(page, zhAssistCard, "light", {
      label: "zh Teams AI drawer diff",
    });
    await expectNoEnglishEnumLeaks(page, zhAssistCard, "zh Teams AI drawer diff");
    // F-03/F-05: Assert zero English diff prose or raw recipe IDs inside zh-CN diff list.
    const zhDiffText = await zhAssistCard.innerText();
    expect(
      zhDiffText,
      "zh-CN Teams AI drawer must not leak English diff prose",
    ).not.toMatch(/\b(Updated tier|Added|Removed|cost_saver|max_quality|fast_iteration|enable_hetero_review)\b/);
    await attachScreenshot(page, testInfo, "zh-teams-assist-diff");
    await page.getByTestId("teams-assist-discard-btn").click();
    await expect(page.getByTestId("teams-assist-diff-list")).toHaveCount(0);
    await page.getByTestId("teams-assist-close-btn").click();
    await expect(zhAssistCard).toHaveCount(0);

    // Flat workbench: role list, direct binding editor, custom-model toggle,
    // and six explicit reasoning levels plus the default choice — no retired tabs.
    await expect(page.getByTestId("teams-workbench")).toBeVisible();
    await expect(page.getByTestId("teams-roles-column")).toBeVisible();
    await expect(page.getByTestId("teams-role-editor-column")).toBeVisible();
    await expect(page.getByTestId("teams-tab-routes")).toHaveCount(0);
    await expect(page.getByTestId("teams-sub-tabs")).toHaveCount(0);
    await expect(page.getByTestId("teams-health-anchors-btn")).toHaveCount(0);
    await expect(page.getByTestId("teams-health-dynamic-btn")).toHaveCount(0);
    const researcherRow = page.getByTestId("teams-role-option-researcher");
    await expectAccessibleButton(researcherRow, "zh researcher role row");
    await researcherRow.click();
    await expect(page.getByTestId("teams-role-id-input")).toHaveValue("researcher");
    await expect(page.getByTestId("teams-host-choice-local")).toBeVisible();
    await expect(page.getByTestId("teams-provider-choice-cost-saver-e2e")).toBeVisible();
    await expect(page.getByTestId("teams-model-choice-e2e-quality")).toBeVisible();
    await expect(page.getByTestId("teams-custom-model-input")).toHaveCount(0);
    const customModelToggle = page.getByTestId("teams-custom-model-toggle");
    await expect(customModelToggle).toBeVisible();
    await customModelToggle.click();
    await expect(page.getByTestId("teams-custom-model-input")).toBeVisible();
    await customModelToggle.click();
    await expect(page.getByTestId("teams-custom-model-input")).toHaveCount(0);
    for (const choice of THINKING_CHOICES) {
      await expectAccessibleButton(
        page.getByTestId(`teams-thinking-choice-${choice}`),
        `zh thinking choice ${choice}`,
      );
    }
    await expectContainerNoHorizontalOverflow(page, teamsScreen, "zh TeamsScreen workbench");
    await expectThemeReadable(page, teamsScreen, "light", {
      label: "zh TeamsScreen workbench",
    });
    await expectNoEnglishEnumLeaks(page, teamsScreen, "zh TeamsScreen workbench");
    await attachScreenshot(page, testInfo, "zh-teams-workbench");
  });
});
