import {
  DESKTOP_VIEWPORT,
  MOBILE_VIEWPORT,
  attachScreenshot,
  expectAccessibleButton,
  expectContainerNoHorizontalOverflow,
  expectElementFitsViewport,
  expectNoHorizontalOverflow,
  expectThemeReadable,
  openApp,
  openOrchestratorPanelFromDesktopHeader,
  openOrchestratorPanelFromLauncher,
  openOrchestratorPanelFromMobileHeader,
  openWorkspace,
  workspaceDeck,
} from "../fixtures/app";
import { expect, test } from "../fixtures/test";

const DEPRECATED_PANEL_IDS = ["team-runs", "dag", "merge", "board", "logs"];

function resolveExpectedScheme(
  colorScheme: "light" | "dark" | "no-preference" | null | undefined,
): "light" | "dark" {
  return colorScheme === "dark" ? "dark" : "light";
}

test.describe("M2 unified OrchestratorPanel at 390x844 (light/dark dual theme)", () => {
  test("launcher exposes single panel, header toggles open command center, and empty wizard stacks compactly", async ({
    page,
    daemon,
    workspace,
  }, testInfo) => {
    const scheme = resolveExpectedScheme(testInfo.project.use.colorScheme);
    await openApp(page, daemon);
    await openWorkspace(page, workspace);

    // Unified 5-in-1 panel entry replaces the 5 legacy panel entries.
    await expect(
      page.getByTestId("workspace-new-tab-plugin:baton:orchestrator"),
    ).toBeVisible();
    for (const legacyId of DEPRECATED_PANEL_IDS) {
      await expect(
        page.getByTestId(`workspace-new-tab-plugin:baton:${legacyId}`),
      ).toHaveCount(0);
    }
    await expectNoHorizontalOverflow(page, "Workspace panel launcher");
    await attachScreenshot(page, testInfo, "workspace-launcher");

    // Mobile header menu opens the unified panel.
    await openOrchestratorPanelFromMobileHeader(page, workspace);
    const emptyDeck = workspaceDeck(page, workspace);
    const panelRoot = emptyDeck.getByTestId("orch-panel-root");
    await expect(panelRoot).toBeVisible();
    await expect(panelRoot).toHaveAttribute("aria-label", /.+/);
    await expectElementFitsViewport(page, panelRoot);
    await expectContainerNoHorizontalOverflow(
      page,
      panelRoot,
      "OrchestratorPanel empty wizard",
    );
    await expectThemeReadable(page, panelRoot, scheme, {
      label: "OrchestratorPanel empty wizard",
    });

    // Verify LaunchWizardCard testIDs, radio roles, and single-column stacking.
    const wizardCard = emptyDeck.getByTestId("orch-wizard-card");
    await expect(wizardCard).toBeVisible();
    const teamSelect = emptyDeck.getByTestId("orch-wizard-team-select");
    await expect(teamSelect).toHaveAttribute("role", "button");
    await teamSelect.click();
    const standardTeamOption = emptyDeck.getByTestId(
      "orch-wizard-team-option-standard-team",
    );
    await expect(standardTeamOption).toBeVisible();
    await expect(standardTeamOption).toHaveAttribute("aria-pressed", "true");
    await expect(
      emptyDeck.getByTestId("orch-wizard-team-option-mixed-team"),
    ).toHaveCount(0);
    await expect(
      emptyDeck.getByTestId("orch-wizard-team-option-agy-team"),
    ).toHaveCount(0);
    await standardTeamOption.click();
    await expect(teamSelect).toContainText("standard-team");

    const tierDelegation = emptyDeck.getByTestId("orch-wizard-tier-delegation");
    const tierTeam = emptyDeck.getByTestId("orch-wizard-tier-team");
    const tierContract = emptyDeck.getByTestId("orch-wizard-tier-contract");
    for (const tier of [tierDelegation, tierTeam, tierContract]) {
      await expect(tier).toBeVisible();
      await expect(tier).toHaveAttribute("role", "radio");
      await expect(tier).toHaveAttribute("aria-label", /.+/);
      const box = await tier.boundingBox();
      expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
    }
    const delBox = await tierDelegation.boundingBox();
    const teamBox = await tierTeam.boundingBox();
    const conBox = await tierContract.boundingBox();
    expect(delBox && teamBox && conBox).toBeTruthy();
    expect(teamBox!.y).toBeGreaterThanOrEqual(delBox!.y + delBox!.height - 1);
    expect(conBox!.y).toBeGreaterThanOrEqual(teamBox!.y + teamBox!.height - 1);

    const delegationBorderBefore = await tierDelegation.evaluate(
      (el) => getComputedStyle(el).borderColor,
    );
    const contractBorderBefore = await tierContract.evaluate(
      (el) => getComputedStyle(el).borderColor,
    );
    await tierDelegation.click();
    // React Native Web does not emit `aria-checked` from `accessibilityState.checked`
    // alone; assert the real rendered selection border flips to L1 Delegation.
    await expect
      .poll(() => tierDelegation.evaluate((el) => getComputedStyle(el).borderColor))
      .not.toBe(delegationBorderBefore);
    await expect
      .poll(() => tierContract.evaluate((el) => getComputedStyle(el).borderColor))
      .not.toBe(contractBorderBefore);
    await expectAccessibleButton(
      emptyDeck.getByTestId("orch-wizard-launch-btn"),
      "Wizard launch button",
    );
    await expectAccessibleButton(
      emptyDeck.getByTestId("orch-wizard-open-teams-btn"),
      "Wizard open teams button",
    );
    await expectContainerNoHorizontalOverflow(
      page,
      wizardCard,
      "LaunchWizardCard compact stack",
    );
    await expectThemeReadable(page, wizardCard, scheme, {
      label: "LaunchWizardCard compact stack",
    });
    await attachScreenshot(page, testInfo, "wizard-compact");
  });

  test("seeded wizard workspace loads orchestrator.teamConfig and expands recent closed runs", async ({
    page,
    daemon,
    seededMatrix,
  }, testInfo) => {
    const scheme = resolveExpectedScheme(testInfo.project.use.colorScheme);
    const expectedConfig =
      seededMatrix.teamConfigs[seededMatrix.wizardWorkspace.workspaceId];
    expect(expectedConfig, "wizardWorkspace teamConfig fixture").toBeDefined();
    expect(expectedConfig!.baseTemplate).toBe("standard-team-wizard-seeded");
    expect(expectedConfig!.topology.name).toBe(expectedConfig!.baseTemplate);
    expect(expectedConfig!.topology.defaultMode).toBe("team");
    // Flat roles carry their own direct binding and mode eligibility.
    expect(expectedConfig!.topology.roles.map((role) => role.id)).toEqual([
      "researcher",
      "tech-lead",
      "engineer",
      "debugger",
      "reviewer",
      "specialist",
    ]);
    expect(
      expectedConfig!.topology.roles.every(
        (role) =>
          role.host === "local" &&
          role.provider === "cost-saver-e2e" &&
          role.model === "e2e-quality",
      ),
    ).toBe(true);

    await openApp(page, daemon);
    await openWorkspace(page, seededMatrix.wizardWorkspace);
    await openOrchestratorPanelFromLauncher(page, seededMatrix.wizardWorkspace);
    const wizardDeck = workspaceDeck(page, seededMatrix.wizardWorkspace);
    const panelRoot = wizardDeck.getByTestId("orch-panel-root");
    const wizardCard = wizardDeck.getByTestId("orch-wizard-card");
    await expect(wizardCard).toBeVisible({ timeout: 15_000 });

    // A native standard-team clone with non-default name and mode proves Paseo
    // reloaded authoritative orchestrator.teamConfig metadata and Select state.
    const teamSelect = wizardDeck.getByTestId("orch-wizard-team-select");
    await expect(teamSelect).toContainText(expectedConfig!.baseTemplate);
    await teamSelect.click();
    await expect(
      wizardDeck.getByTestId("orch-wizard-team-option-standard-team"),
    ).toBeVisible();
    const clonedTeamOption = wizardDeck.getByTestId(
      `orch-wizard-team-option-${expectedConfig!.baseTemplate}`,
    );
    await expect(clonedTeamOption).toBeVisible();
    await expect(clonedTeamOption).toHaveAttribute("aria-pressed", "true");
    await clonedTeamOption.click();

    // Non-default tier ("team" vs standard-team's default "contract")
    // proves the seeded topology defaultMode reached LaunchWizardCard.
    const launchBtn = wizardDeck.getByTestId("orch-wizard-launch-btn");
    const accentBg = await launchBtn.evaluate(
      (el) => getComputedStyle(el).backgroundColor,
    );
    const tierDelegation = wizardDeck.getByTestId("orch-wizard-tier-delegation");
    const tierTeam = wizardDeck.getByTestId("orch-wizard-tier-team");
    const tierContract = wizardDeck.getByTestId("orch-wizard-tier-contract");
    await expect
      .poll(() => tierTeam.evaluate((el) => getComputedStyle(el).borderColor))
      .toBe(accentBg);
    await expect
      .poll(() =>
        tierDelegation.evaluate((el) => getComputedStyle(el).borderColor),
      )
      .not.toBe(accentBg);
    await expect
      .poll(() => tierContract.evaluate((el) => getComputedStyle(el).borderColor))
      .not.toBe(accentBg);

    // Recent closed runs section renders and expands on the wizard workspace.
    const recentToggle = wizardDeck.getByTestId("orch-wizard-recent-runs-toggle");
    await expectAccessibleButton(
      recentToggle,
      "Wizard recent closed runs toggle",
    );
    await recentToggle.click();
    await expect(
      wizardCard.getByText(
        new RegExp(`${expectedConfig!.topology.name}\\s*·\\s*Contract\\s*·\\s*2/2`),
      ),
    ).toBeVisible();

    await expectContainerNoHorizontalOverflow(
      page,
      panelRoot,
      "Seeded wizard OrchestratorPanel",
    );
    await expectContainerNoHorizontalOverflow(
      page,
      wizardCard,
      "Seeded LaunchWizardCard",
    );
    await expectThemeReadable(page, wizardCard, scheme, {
      label: "Seeded LaunchWizardCard",
    });
    await attachScreenshot(page, testInfo, "seeded-wizard-teamconfig");
  });

  test("desktop 1280x800 inline header toggle opens OrchestratorPanel from fresh workspace", async ({
    page,
    daemon,
    workspace,
  }, testInfo) => {
    await page.setViewportSize(DESKTOP_VIEWPORT);
    await openApp(page, daemon);
    await page.goto(
      `${daemon.origin}/h/${workspace.serverId}/workspace/${workspace.workspaceId}`,
      { waitUntil: "domcontentloaded" },
    );
    const deck = workspaceDeck(page, workspace);
    await expect(deck.getByTestId("workspace-header-title")).toBeVisible({
      timeout: 15_000,
    });
    await expect(deck.getByTestId("orch-panel-root")).toHaveCount(0);
    await openOrchestratorPanelFromDesktopHeader(page, workspace);
    await expect(deck.getByTestId("orch-panel-root").first()).toBeVisible();
    await attachScreenshot(page, testInfo, "desktop-header-toggle-opened");
    await page.setViewportSize(MOBILE_VIEWPORT);
  });

  test("seeded active L3 run renders header, NextActionBanner, TasksView, and closed history", async ({
    page,
    daemon,
    seededMatrix,
  }, testInfo) => {
    const scheme = resolveExpectedScheme(testInfo.project.use.colorScheme);
    await openApp(page, daemon);
    await openWorkspace(page, seededMatrix.activeWorkspace);
    await openOrchestratorPanelFromLauncher(page, seededMatrix.activeWorkspace);
    const activeDeck = workspaceDeck(page, seededMatrix.activeWorkspace);

    const activePanel = activeDeck.getByTestId("orch-panel-root");
    const compactHeader = activeDeck.getByTestId("orch-compact-team-header");
    await expect(activePanel).toBeVisible();
    await expect(compactHeader).toBeVisible({ timeout: 15_000 });
    await expectContainerNoHorizontalOverflow(
      page,
      compactHeader,
      "CompactTeamHeader at 390x844",
    );
    await expectThemeReadable(page, activePanel, scheme, {
      label: "Seeded active L3 OrchestratorPanel",
    });

    // Secondary header actions live in the [⋯] menu; Open Conductor is accessible
    // and the removed per-role Profile rebind drawer is not mounted anywhere.
    const moreBtn = activeDeck.getByTestId("orch-header-more-btn");
    await expectAccessibleButton(moreBtn, "Header more actions button");
    await moreBtn.click();
    await expect(activeDeck.getByTestId("orch-header-more-menu")).toBeVisible();
    await expectAccessibleButton(
      activeDeck.getByTestId("orch-header-open-captain-btn"),
      "Header open Conductor button",
    );
    await moreBtn.click();
    await expect(activeDeck.getByTestId("orch-header-more-menu")).toHaveCount(0);
    await expect(
      activeDeck.getByTestId("orch-team-rebind-toggle"),
    ).toHaveCount(0);
    await expect(
      activeDeck.getByTestId("orch-team-rebind-drawer"),
    ).toHaveCount(0);
    await expect(
      activeDeck.getByTestId("orch-role-profile-select-captain"),
    ).toHaveCount(0);

    // NextActionBanner prioritizes run_paused after real cold-boot reconciliation
    // (daemon restart updates bootId), surfacing the Resume Run primary CTA.
    const banner = activeDeck.getByTestId("orch-next-action-banner");
    await expect(banner).toBeVisible();
    await expect(banner).toHaveAttribute("role", "alert");
    await expect(banner).toHaveAttribute("aria-label", /.+/);
    await expect(banner).toContainText("Run is paused");
    const cta = activeDeck.getByTestId("orch-next-action-primary-cta");
    await expectAccessibleButton(cta, "Active run NextActionBanner CTA");
    await expect(cta).toContainText("Resume Run");
    await expectContainerNoHorizontalOverflow(
      page,
      banner,
      "NextActionBanner active run",
    );
    await expectThemeReadable(page, banner, scheme, {
      label: "NextActionBanner active (run_paused)",
    });

    // 3-Tab segmented bar roles, overflow, and L3 Deliver tab enabled.
    const tabBar = activeDeck.getByTestId("orch-tab-bar");
    await expect(tabBar).toBeVisible();
    await expectContainerNoHorizontalOverflow(
      page,
      tabBar,
      "3-Tab segmented bar",
    );
    const tabTasks = activeDeck.getByTestId("orch-tab-tasks");
    const tabDeliver = activeDeck.getByTestId("orch-tab-deliver");
    const tabActivity = activeDeck.getByTestId("orch-tab-activity");
    for (const tab of [tabTasks, tabDeliver, tabActivity]) {
      await expect(tab).toBeVisible();
      await expect(tab).toHaveAttribute("role", "tab");
      const box = await tab.boundingBox();
      expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
    }
    await expect(tabDeliver).toBeEnabled();

    // TasksView: pending approval, attention group, active/queued, verify toggle, completed & closed history.
    const tasksView = activeDeck.getByTestId("orch-tasks-view");
    await expect(tasksView).toBeVisible();
    await expect(
      activeDeck.getByTestId("orch-approval-card-appr-plan-1"),
    ).toBeVisible();
    await expectAccessibleButton(
      activeDeck.getByTestId("orch-approval-approve-appr-plan-1"),
      "Approval approve button",
    );
    await expectAccessibleButton(
      activeDeck.getByTestId("orch-approval-reject-appr-plan-1"),
      "Approval reject button",
    );

    await expect(
      activeDeck.getByTestId("orch-tasks-group-attention"),
    ).toBeVisible();
    await expect(
      activeDeck.getByTestId("orch-task-card-task-failed"),
    ).toBeVisible();
    await expectAccessibleButton(
      activeDeck.getByTestId("orch-task-retry-task-failed"),
      "Task retry button",
    );
    await expectAccessibleButton(
      activeDeck.getByTestId("orch-task-cancel-task-failed"),
      "Task cancel button",
    );
    // Removed tier/profile upgrade action must not exist on flat-role cards.
    await expect(
      activeDeck.getByTestId("orch-task-upgrade-task-failed"),
    ).toHaveCount(0);
    // Expand the card Pressable first, then read its detail/dependencies/dynamic UI.
    await activeDeck.getByTestId("orch-task-expand-task-failed").click();
    await expect(
      activeDeck.getByTestId("orch-task-detail-task-failed"),
    ).toBeVisible();
    await expectAccessibleButton(
      activeDeck.getByTestId("orch-task-activity-task-failed"),
      "Task view activity button",
    );

    await expect(
      activeDeck.getByTestId("orch-task-card-task-plan-pending"),
    ).toBeVisible();
    await activeDeck.getByTestId("orch-task-expand-task-plan-pending").click();
    await expect(
      activeDeck.getByTestId("orch-task-detail-task-plan-pending"),
    ).toBeVisible();
    await expect(
      activeDeck.getByTestId("orch-task-plan-box-task-plan-pending"),
    ).toBeVisible();
    await expectAccessibleButton(
      activeDeck.getByTestId("orch-task-plan-approve-task-plan-pending"),
      "Task plan approve button",
    );
    await expectAccessibleButton(
      activeDeck.getByTestId("orch-task-plan-reject-task-plan-pending"),
      "Task plan reject button",
    );

    await expect(activeDeck.getByTestId("orch-tasks-group-active")).toBeVisible();
    const activeCard = activeDeck.getByTestId("orch-task-card-task-active");
    await expect(activeCard).toBeVisible();
    // Collapsed active card hides redundant status pill, hides full description, and clamps long title to <= 2 lines.
    await expect(
      activeDeck.getByTestId("orch-task-substatus-task-active"),
    ).toHaveCount(0);
    await expect(
      activeDeck.getByTestId("orch-task-description-task-active"),
    ).toHaveCount(0);
    const activeTitle = activeDeck.getByTestId("orch-task-title-task-active");
    await expect(activeTitle).toBeVisible();
    const collapsedMetrics = await activeTitle.evaluate((el) => {
      const style = window.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      const lineHeight = parseFloat(style.lineHeight) || 20;
      return {
        height: rect.height,
        lineHeight,
        webkitLineClamp: style.getPropertyValue("-webkit-line-clamp"),
      };
    });
    expect(collapsedMetrics.height).toBeLessThanOrEqual(
      collapsedMetrics.lineHeight * 2 + 6,
    );
    await activeDeck.getByTestId("orch-task-expand-task-active").click();
    await expect(
      activeDeck.getByTestId("orch-task-description-task-active"),
    ).toBeVisible();
    const expandedHeight = await activeTitle.evaluate(
      (el) => el.getBoundingClientRect().height,
    );
    expect(expandedHeight).toBeGreaterThan(collapsedMetrics.height);
    await activeDeck.getByTestId("orch-task-expand-task-active").click();
    await expect(
      activeDeck.getByTestId("orch-task-description-task-active"),
    ).toHaveCount(0);

    await expect(activeDeck.getByTestId("orch-tasks-group-queued")).toBeVisible();
    await expect(
      activeDeck.getByTestId("orch-task-card-task-queued"),
    ).toBeVisible();

    // Verify commands default collapsed, expand cleanly inside the expanded card detail.
    const verifyToggle = activeDeck.getByTestId(
      "orch-task-verify-toggle-task-failed",
    );
    await expect(
      activeDeck.getByTestId("orch-task-verify-list-task-failed"),
    ).toHaveCount(0);
    await verifyToggle.click();
    await expect(
      activeDeck.getByTestId("orch-task-verify-list-task-failed"),
    ).toBeVisible();
    await verifyToggle.click();
    await expect(
      activeDeck.getByTestId("orch-task-verify-list-task-failed"),
    ).toHaveCount(0);
    await activeDeck.getByTestId("orch-task-expand-task-failed").click();
    await expect(
      activeDeck.getByTestId("orch-task-detail-task-failed"),
    ).toHaveCount(0);

    // Completed group default collapsed, expand cleanly.
    await expect(activeDeck.getByTestId("orch-task-card-task-done")).toHaveCount(
      0,
    );
    await activeDeck.getByTestId("orch-tasks-completed-toggle").click();
    await expect(activeDeck.getByTestId("orch-task-card-task-done")).toBeVisible();

    // Recent closed runs default collapsed, expands to reveal seeded closed run.
    await expect(
      activeDeck.getByTestId(`orch-recent-run-${seededMatrix.closedRunId}`),
    ).toHaveCount(0);
    await activeDeck.getByTestId("orch-tasks-recent-runs-toggle").click();
    await expect(
      activeDeck.getByTestId(`orch-recent-run-${seededMatrix.closedRunId}`),
    ).toBeVisible();

    await expectContainerNoHorizontalOverflow(
      page,
      tasksView,
      "Seeded TasksView at 390x844",
    );
    await expectContainerNoHorizontalOverflow(
      page,
      activePanel,
      "Seeded OrchestratorPanel with expanded TasksView",
    );
    await attachScreenshot(page, testInfo, "seeded-tasks-expanded");
  });

  test("DeliverView renders conflict and merged queue items, and L1 hides Deliver tab", async ({
    page,
    daemon,
    seededMatrix,
  }, testInfo) => {
    const scheme = resolveExpectedScheme(testInfo.project.use.colorScheme);
    await openApp(page, daemon);
    await openWorkspace(page, seededMatrix.activeWorkspace);
    await openOrchestratorPanelFromLauncher(page, seededMatrix.activeWorkspace);
    const activeDeck = workspaceDeck(page, seededMatrix.activeWorkspace);

    await expect(activeDeck.getByTestId("orch-compact-team-header")).toBeVisible({
      timeout: 15_000,
    });
    await activeDeck.getByTestId("orch-tab-deliver").click();

    const deliverView = activeDeck.getByTestId("orch-deliver-view");
    await expect(deliverView).toBeVisible();
    await expect(
      activeDeck.getByTestId("orch-deliver-branch-summary"),
    ).toBeVisible();
    await expect(
      activeDeck.getByTestId("orch-deliver-ahead-badge"),
    ).toBeVisible();
    await expect(
      activeDeck.getByTestId("orch-merge-item-mq-conflict-1"),
    ).toBeVisible();
    await expect(
      activeDeck.getByTestId("orch-merge-status-mq-conflict-1"),
    ).toBeVisible();
    await expect(
      activeDeck.getByTestId("orch-merge-conflicts-mq-conflict-1"),
    ).toBeVisible();
    const mergeError = activeDeck.getByTestId("orch-merge-error-mq-conflict-1");
    await expect(mergeError).toBeVisible();
    await expect(mergeError).toHaveAttribute("role", "alert");
    await expect(mergeError).toContainText(
      "Automatic rebase encountered 2 conflicting files.",
    );
    await expectAccessibleButton(
      activeDeck.getByTestId("orch-merge-retry-mq-conflict-1"),
      "Merge retry button",
    );
    await expectAccessibleButton(
      activeDeck.getByTestId("orch-merge-resolve-mq-conflict-1"),
      "Merge resolve button",
    );
    await expect(
      activeDeck.getByTestId("orch-merge-item-mq-merged-1"),
    ).toBeVisible();

    const deliverBtn = activeDeck.getByTestId("orch-deliver-submit-btn");
    await expectAccessibleButton(deliverBtn, "Deliver submit button");

    await expectContainerNoHorizontalOverflow(
      page,
      deliverView,
      "DeliverView at 390x844",
    );
    await expectContainerNoHorizontalOverflow(
      page,
      activeDeck.getByTestId("orch-panel-root"),
      "OrchestratorPanel DeliverView at 390x844",
    );
    await expectThemeReadable(page, deliverView, scheme, {
      label: "DeliverView",
    });
    await attachScreenshot(page, testInfo, "seeded-deliver-view");

    // Verify L3 active run exposes 4 tabs including Deliver.
    await expect(activeDeck.getByTestId("orch-tab-tasks")).toBeVisible();
    await expect(activeDeck.getByTestId("orch-tab-members")).toBeVisible();
    await expect(activeDeck.getByTestId("orch-tab-deliver")).toBeVisible();
    await expect(activeDeck.getByTestId("orch-tab-activity")).toBeVisible();

    // Verify L1 delegation dynamically hides the Deliver tab (3 tabs) and renders without overflow.
    await openWorkspace(page, seededMatrix.l1Workspace);
    await openOrchestratorPanelFromLauncher(page, seededMatrix.l1Workspace);
    const l1Deck = workspaceDeck(page, seededMatrix.l1Workspace);
    const l1Panel = l1Deck.getByTestId("orch-panel-root");
    const l1Header = l1Deck.getByTestId("orch-compact-team-header");
    await expect(l1Header).toBeVisible({ timeout: 15_000 });
    await expect(l1Deck.getByTestId("orch-tab-tasks")).toBeVisible();
    await expect(l1Deck.getByTestId("orch-tab-members")).toBeVisible();
    await expect(l1Deck.getByTestId("orch-tab-activity")).toBeVisible();
    await expect(l1Deck.getByTestId("orch-tab-deliver")).toHaveCount(0);
    await expectContainerNoHorizontalOverflow(
      page,
      l1Header,
      "L1 CompactTeamHeader",
    );
    await expectContainerNoHorizontalOverflow(
      page,
      l1Deck.getByTestId("orch-next-action-banner"),
      "L1 NextActionBanner",
    );
    await expectContainerNoHorizontalOverflow(
      page,
      l1Deck.getByTestId("orch-tasks-view"),
      "L1 TasksView",
    );
    await expectContainerNoHorizontalOverflow(
      page,
      l1Panel,
      "L1 OrchestratorPanel",
    );
    await expectThemeReadable(page, l1Panel, scheme, {
      label: "L1 workspace OrchestratorPanel",
    });
    await attachScreenshot(page, testInfo, "seeded-l1-deliver-hidden");
  });

  test("MembersView groups active/retired members, jumps bidirectionally with TasksView, and ConfirmModal guards Close", async ({
    page,
    daemon,
    seededMatrix,
  }, testInfo) => {
    const scheme = resolveExpectedScheme(testInfo.project.use.colorScheme);
    await openApp(page, daemon);
    await openWorkspace(page, seededMatrix.activeWorkspace);
    await openOrchestratorPanelFromLauncher(page, seededMatrix.activeWorkspace);
    const activeDeck = workspaceDeck(page, seededMatrix.activeWorkspace);
    const panelRoot = activeDeck.getByTestId("orch-panel-root");

    await expect(activeDeck.getByTestId("orch-compact-team-header")).toBeVisible({
      timeout: 15_000,
    });

    // Expand the task card first, then verify KernelVerifier evidence expands cleanly.
    await activeDeck.getByTestId("orch-task-expand-task-failed").click();
    await expect(
      activeDeck.getByTestId("orch-task-detail-task-failed"),
    ).toBeVisible();
    const outerVerifyToggle = activeDeck.getByTestId("orch-task-verify-toggle-task-failed");
    await expectAccessibleButton(outerVerifyToggle, "Failed task verification toggle");
    await outerVerifyToggle.click();
    const verifyCmd = activeDeck.getByTestId("orch-task-verify-cmd-task-failed-0");
    await expect(verifyCmd).toBeVisible();
    // Failed command output defaults to expanded; verify collapse & re-expand toggle works.
    const stderrLine = activeDeck.getByTestId("orch-task-verify-stderr-task-failed-0");
    await expect(stderrLine).toContainText("Expected status active, received pending");
    const verifyToggle = activeDeck.getByTestId("orch-task-verify-cmd-toggle-task-failed-0");
    await verifyToggle.click();
    await expect(stderrLine).toHaveCount(0);
    await verifyToggle.click();
    await expect(stderrLine).toContainText("Expected status active, received pending");

    // Switch to Members tab and assert layered groups + contrast + zero overflow.
    await activeDeck.getByTestId("orch-tab-members").click();
    const membersView = activeDeck.getByTestId("orch-members-view");
    await expect(membersView).toBeVisible();
    await expect(activeDeck.getByTestId("orch-members-captain-card")).toBeVisible();
    await expect(activeDeck.getByTestId("orch-members-group-active")).toBeVisible();
    await expect(activeDeck.getByTestId("orch-member-card-engineer-1")).toBeVisible();
    await expect(activeDeck.getByTestId("orch-member-card-engineer-2")).toBeVisible();

    // Retired member is collapsed by default and expands on toggle click.
    await expect(activeDeck.getByTestId("orch-member-card-old-helper")).toHaveCount(0);
    const retiredToggle = activeDeck.getByTestId("orch-members-retired-toggle");
    await expectAccessibleButton(retiredToggle, "Retired members toggle");
    await retiredToggle.click();
    await expect(activeDeck.getByTestId("orch-member-card-old-helper")).toBeVisible();

    await expectContainerNoHorizontalOverflow(page, membersView, "MembersView at 390x844");
    await expectContainerNoHorizontalOverflow(page, panelRoot, "OrchestratorPanel MembersView at 390x844");
    await expectThemeReadable(page, membersView, scheme, { label: "MembersView" });
    await attachScreenshot(page, testInfo, "seeded-members-view");

    // Reverse jump from member active task to TasksView focused task banner.
    await activeDeck.getByTestId("orch-member-jump-task-engineer-1").click();
    await expect(activeDeck.getByTestId("orch-tasks-view")).toBeVisible();
    await expect(activeDeck.getByTestId("orch-tasks-focused-task-banner")).toBeVisible();

    // Jump from member "view tasks" back to TasksView focused role banner.
    await activeDeck.getByTestId("orch-tab-members").click();
    await activeDeck.getByTestId("orch-member-view-tasks-engineer-2").click();
    await expect(activeDeck.getByTestId("orch-tasks-view")).toBeVisible();
    await expect(activeDeck.getByTestId("orch-tasks-focused-role-banner")).toBeVisible();

    // ConfirmModal guards CompactTeamHeader Close action inside the [⋯] menu (cancel = no-op).
    const headerMoreBtn = activeDeck.getByTestId("orch-header-more-btn");
    await expectAccessibleButton(headerMoreBtn, "Header more actions button");
    await headerMoreBtn.click();
    await expect(activeDeck.getByTestId("orch-header-more-menu")).toBeVisible();
    const closeBtn = activeDeck.getByTestId("orch-header-close-btn");
    await expectAccessibleButton(closeBtn, "Header close run button");
    await closeBtn.click();
    const closeModal = page.getByTestId("orch-header-close-confirm-modal");
    await expect(closeModal).toBeVisible();
    const cancelBtn = page.getByTestId("orch-header-close-cancel-btn");
    const confirmBtn = page.getByTestId("orch-header-close-confirm-btn");
    await expectAccessibleButton(cancelBtn, "ConfirmModal cancel");
    await expectAccessibleButton(confirmBtn, "ConfirmModal confirm");
    await expectThemeReadable(page, closeModal, scheme, { label: "Close Run ConfirmModal" });
    await cancelBtn.click();
    await expect(closeModal).toHaveCount(0);
    await expect(activeDeck.getByTestId("orch-compact-team-header")).toBeVisible();
    await attachScreenshot(page, testInfo, "confirm-modal-close-cancelled");
  });

  test("ActivityView filters notes/errors, expands shared note body, jumps from task, and brief run shows banner", async ({
    page,
    daemon,
    seededMatrix,
  }, testInfo) => {
    const scheme = resolveExpectedScheme(testInfo.project.use.colorScheme);
    await openApp(page, daemon);
    await openWorkspace(page, seededMatrix.activeWorkspace);
    await openOrchestratorPanelFromLauncher(page, seededMatrix.activeWorkspace);
    const activeDeck = workspaceDeck(page, seededMatrix.activeWorkspace);

    await expect(activeDeck.getByTestId("orch-compact-team-header")).toBeVisible({
      timeout: 15_000,
    });

    // Cross-tab jump from the expanded task card detail into focused Activity timeline.
    await activeDeck.getByTestId("orch-task-expand-task-failed").click();
    await expect(
      activeDeck.getByTestId("orch-task-detail-task-failed"),
    ).toBeVisible();
    await activeDeck.getByTestId("orch-task-activity-task-failed").click();
    const activityView = activeDeck.getByTestId("orch-activity-view");
    await expect(activityView).toBeVisible();
    const clearFocus = activeDeck.getByTestId("orch-activity-clear-focus-btn");
    await expect(clearFocus).toBeVisible();
    await clearFocus.click();
    await expect(clearFocus).toHaveCount(0);

    // Filter pills have tab role and switch views cleanly.
    const filterAll = activeDeck.getByTestId("orch-activity-filter-all");
    const filterNotes = activeDeck.getByTestId("orch-activity-filter-notes");
    const filterErrors = activeDeck.getByTestId("orch-activity-filter-errors");
    for (const pill of [filterAll, filterNotes, filterErrors]) {
      await expect(pill).toHaveAttribute("role", "tab");
    }

    await filterNotes.click();
    const noteItem = activeDeck.getByTestId("orch-activity-item-note-arch-plan");
    await expect(noteItem).toBeVisible();
    await noteItem.click();
    await expect(
      activeDeck.getByTestId("orch-activity-note-body-note-arch-plan"),
    ).toContainText("Architecture Plan", { timeout: 10_000 });
    await attachScreenshot(page, testInfo, "seeded-activity-note-expanded");

    await filterErrors.click();
    // Assert specific seeded log entries from orchestrator.log.jsonl hydrated
    // into ActivityView rather than matching cold-boot recovery logs alone.
    await expect(
      activityView.getByText("verifier:verification_failed", { exact: true }),
    ).toBeVisible();
    await expect(
      activityView.getByText("pnpm test exited with code 1 on task-failed"),
    ).toBeVisible();
    await expect(
      activityView.getByText("merge:merge_conflict_detected", { exact: true }),
    ).toBeVisible();
    await expectContainerNoHorizontalOverflow(
      page,
      activityView,
      "ActivityView errors filter at 390x844",
    );
    await expectContainerNoHorizontalOverflow(
      page,
      activeDeck.getByTestId("orch-panel-root"),
      "OrchestratorPanel ActivityView at 390x844",
    );
    await expectThemeReadable(page, activityView, scheme, {
      label: "ActivityView errors filter",
    });
    await attachScreenshot(page, testInfo, "seeded-activity-errors");

    // Verify awaiting_brief run surfaces confirm_brief (not run_paused).
    await openWorkspace(page, seededMatrix.briefWorkspace);
    await openOrchestratorPanelFromLauncher(page, seededMatrix.briefWorkspace);
    const briefDeck = workspaceDeck(page, seededMatrix.briefWorkspace);
    const briefPanel = briefDeck.getByTestId("orch-panel-root");
    const briefHeader = briefDeck.getByTestId("orch-compact-team-header");
    const briefBanner = briefDeck.getByTestId("orch-next-action-banner");
    const briefCta = briefDeck.getByTestId("orch-next-action-primary-cta");
    await expect(briefHeader).toBeVisible({ timeout: 15_000 });
    await expect(briefBanner).toHaveAttribute("role", "alert");
    await expect(briefBanner).toContainText("Run brief awaiting confirmation");
    await expect(briefBanner).not.toContainText("Run is paused");
    await expectAccessibleButton(briefCta, "Brief confirmation CTA");
    await expect(briefCta).toContainText("Confirm & Kickoff");
    await expect(briefCta).not.toContainText("Resume Run");

    await expectContainerNoHorizontalOverflow(
      page,
      briefHeader,
      "Brief CompactTeamHeader",
    );
    await expectContainerNoHorizontalOverflow(
      page,
      briefBanner,
      "Brief NextActionBanner",
    );
    await expectContainerNoHorizontalOverflow(
      page,
      briefDeck.getByTestId("orch-tasks-view"),
      "Brief TasksView",
    );
    await expectContainerNoHorizontalOverflow(
      page,
      briefPanel,
      "Brief OrchestratorPanel",
    );
    await expectThemeReadable(page, briefPanel, scheme, {
      label: "Brief workspace OrchestratorPanel",
    });
    await expectThemeReadable(page, briefBanner, scheme, {
      label: "Brief workspace NextActionBanner",
    });
    await attachScreenshot(page, testInfo, "seeded-brief-banner");

    // Click the real "Confirm & Kickoff" button and assert the awaiting_brief banner
    // disappears without errors and no redundant "Run in progress" banner renders.
    await briefCta.click();
    await expect(briefDeck.getByTestId("orch-header-error-banner")).toHaveCount(0);
    await expect(briefCta).toHaveCount(0, { timeout: 15_000 });
    await expect(briefBanner).toHaveCount(0, { timeout: 15_000 });
    await expect(briefDeck.getByTestId("orch-compact-team-header")).toBeVisible();
    await attachScreenshot(page, testInfo, "seeded-brief-confirmed");

    // Runtime ReviewPolicy hot-update modal & unconditional force-close unlock
    const briefMoreBtn = briefDeck.getByTestId("orch-header-more-btn");
    await briefMoreBtn.click();
    await expect(briefDeck.getByTestId("orch-header-more-menu")).toBeVisible();
    const policyBtn = briefDeck.getByTestId("orch-header-review-policy-btn");
    await expect(policyBtn).toBeVisible();
    await policyBtn.click();
    await expect(page.getByTestId("orch-review-policy-modal")).toBeVisible({
      timeout: 10_000,
    });
    await expect(
      page.getByTestId("orch-run-review-policy-editor"),
    ).toBeVisible();
    await page.getByTestId("orch-review-policy-cancel-btn").click();
    await expect(page.getByTestId("orch-review-policy-modal")).toHaveCount(0);

    // Unconditional human close / force-close unlocks the workspace even while active without review
    await briefMoreBtn.click();
    await expect(briefDeck.getByTestId("orch-header-more-menu")).toBeVisible();
    await briefDeck.getByTestId("orch-header-close-btn").click();
    await expect(
      page.getByTestId("orch-header-close-confirm-modal"),
    ).toBeVisible({ timeout: 10_000 });
    const forceToggle = page.getByTestId("orch-header-close-force-toggle");
    await expect(forceToggle).toBeVisible();
    await page.getByTestId("orch-header-close-confirm-btn").click();
    await expect(
      page.getByTestId("orch-header-close-confirm-modal"),
    ).toHaveCount(0, { timeout: 15_000 });
    await expect(briefDeck.getByTestId("orch-wizard-card")).toBeVisible({
      timeout: 15_000,
    });
    await attachScreenshot(page, testInfo, "seeded-brief-force-closed-unlocked");
  });

  test("LaunchWizardCard expands custom ReviewPolicy override and resets to team default", async ({
    page,
    daemon,
    workspace,
  }, testInfo) => {
    const scheme = resolveExpectedScheme(testInfo.project.use.colorScheme);
    await openApp(page, daemon);
    await openWorkspace(page, workspace);
    await openOrchestratorPanelFromMobileHeader(page, workspace);
    const deck = workspaceDeck(page, workspace);
    const wizardCard = deck.getByTestId("orch-wizard-card");
    await expect(wizardCard).toBeVisible({ timeout: 15_000 });

    // Select L2 Team mode to surface ReviewPolicy summary bar
    await deck.getByTestId("orch-wizard-tier-team").click();
    const policyBar = deck.getByTestId("orch-wizard-review-policy-bar");
    await expect(policyBar).toBeVisible();

    const toggleBtn = deck.getByTestId("orch-wizard-review-policy-toggle");
    await expect(toggleBtn).toBeVisible();
    await toggleBtn.click();

    const editor = deck.getByTestId("orch-wizard-review-policy-editor");
    await expect(editor).toBeVisible();
    await expect(
      deck.getByTestId("orch-wizard-review-policy-customized"),
    ).toHaveCount(0);

    // Customize L2 finalReview quorum -> 0
    await deck
      .getByTestId("orch-wizard-review-policy-l2-final-quorum-0")
      .click();
    await expect(
      deck.getByTestId("orch-wizard-review-policy-customized"),
    ).toBeVisible();
    const resetBtn = deck.getByTestId("orch-wizard-review-policy-reset");
    await expect(resetBtn).toBeVisible();
    await expectContainerNoHorizontalOverflow(
      page,
      wizardCard,
      "LaunchWizardCard with custom ReviewPolicy expanded",
    );
    await expectThemeReadable(page, wizardCard, scheme, {
      label: "LaunchWizardCard custom ReviewPolicy",
    });
    await attachScreenshot(page, testInfo, "wizard-review-policy-custom");

    // Reset back to team default
    await resetBtn.click();
    await expect(
      deck.getByTestId("orch-wizard-review-policy-customized"),
    ).toHaveCount(0);
    await expect(resetBtn).toHaveCount(0);
  });
});
