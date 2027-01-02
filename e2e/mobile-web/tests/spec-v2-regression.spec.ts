import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Page, TestInfo } from "@playwright/test";
import {
  attachScreenshot,
  DESKTOP_VIEWPORT,
  expectContainerNoHorizontalOverflow,
  expectThemeReadable,
  MOBILE_VIEWPORT,
  openApp,
  openOrchestratorPanelFromDesktopHeader,
  openOrchestratorPanelFromLauncher,
  openSidebar,
  workspaceDeck,
} from "../fixtures/app";
import { expect, test } from "../fixtures/test";
import type { Daemon, SeededMatrix, Workspace } from "../fixtures/daemon";
import { removeScratchTeam } from "../fixtures/workbench-helpers";

function resolveExpectedScheme(
  colorScheme: "light" | "dark" | "no-preference" | null | undefined,
): "light" | "dark" {
  return colorScheme === "dark" ? "dark" : "light";
}

async function openTeamsSurface(page: Page, daemon: Daemon) {
  await openApp(page, daemon);
  await openSidebar(page);
  await page.getByTestId("plugin-sidebar-baton-sidebar-teams").click();
  await expect(page).toHaveURL(
    new RegExp(`/h/${daemon.serverId}/plugin/baton/surface/teams`),
  );
  await expect(page.getByTestId("teams-screen")).toBeVisible({ timeout: 15_000 });
}

async function gotoWorkspace(page: Page, daemon: Daemon, workspace: Workspace) {
  await page.goto(
    `${daemon.origin}/h/${workspace.serverId}/workspace/${workspace.workspaceId}`,
    { waitUntil: "domcontentloaded" },
  );
  await expect(page).toHaveURL(
    new RegExp(`/h/${workspace.serverId}/workspace/${workspace.workspaceId}`),
  );
  const deck = workspaceDeck(page, workspace);
  await expect(deck.getByTestId("workspace-header-title")).toBeVisible({
    timeout: 10_000,
  });
  await expect(deck.getByTestId("workspace-new-tab-panel")).toBeVisible({
    timeout: 10_000,
  });
}

async function openWizardPanel(
  page: Page,
  workspace: Workspace,
  mobile: boolean,
): Promise<void> {
  if (mobile) {
    await openOrchestratorPanelFromLauncher(page, workspace);
  } else {
    await openOrchestratorPanelFromDesktopHeader(page, workspace);
  }
}

async function writeRepoSkill(
  repoPath: string,
  id: string,
  name: string,
  description: string,
): Promise<void> {
  const dir = path.join(repoPath, ".baton", "skills", id);
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, "SKILL.md"),
    [
      "---",
      `name: ${name}`,
      `description: ${description}`,
      "---",
      "",
      `# ${id}`,
      "",
      `Body for ${id}.`,
      "",
    ].join("\n"),
    "utf8",
  );
}

async function runTeamsSpecV2Assertions(
  page: Page,
  daemon: Daemon,
  seededMatrix: SeededMatrix,
  scheme: "light" | "dark",
  label: string,
  testInfo: TestInfo,
): Promise<void> {
  expect(seededMatrix.activeWorkspace.workspaceId).toBeTruthy();
  await openTeamsSurface(page, daemon);
  const screen = page.getByTestId("teams-screen");
  const options = page.locator('[data-testid^="teams-team-option-"]');
  const before = await options.count();

  // Clone the seeded team: UI sends id:"" and surfaces the server-generated opaque team-<8hex> id only in data-testid.
  await page.getByTestId("teams-clone-team-btn").click();
  await expect(options).toHaveCount(before + 1);
  const scratchOption = options.last();
  await expect(scratchOption).toContainText("standard-team copy");
  await expect(scratchOption).toHaveAttribute(
    "data-testid",
    /^teams-team-option-team-[0-9a-f]{8}$/,
    { timeout: 15_000 },
  );
  const scratchId = (await scratchOption.getAttribute("data-testid"))!.replace(
    "teams-team-option-",
    "",
  );
  expect(scratchId).toMatch(/^team-[0-9a-f]{8}$/);
  await expect(page.getByTestId("teams-team-id-input")).toHaveCount(0);
  await expect(page.getByTestId("teams-team-id-display")).toHaveCount(0);
  await expect(screen).not.toContainText(scratchId);

  // Team defaults page: name-only editing preserves the opaque id.
  await page.getByTestId("teams-team-defaults-entry").click();
  await expect(page.getByTestId("teams-team-config-page")).toBeVisible();
  await expect(page.getByTestId("teams-team-name-input")).toHaveValue(
    "standard-team copy",
  );
  await expect(page.getByTestId("teams-team-id-input")).toHaveCount(0);
  await expect(page.getByTestId("teams-team-id-display")).toHaveCount(0);
  await page.getByTestId("teams-team-name-input").fill("Spec V2 Team");
  await expect(scratchOption).toContainText("Spec V2 Team");
  await expect(scratchOption).toHaveAttribute(
    "data-testid",
    `teams-team-option-${scratchId}`,
  );
  await expect(screen).not.toContainText(scratchId);

  // Single team-level skill mask switch; retired 3-state and role-level switches are gone.
  await expect(page.getByTestId("teams-skill-mask-toggle")).toHaveCount(1);
  for (const retiredId of [
    "teams-role-skill-mask-toggle",
    "teams-role-mask-toggle",
    "teams-skill-mask-toggle-inherit",
    "teams-skill-mask-toggle-on",
    "teams-skill-mask-toggle-off",
  ]) {
    await expect(page.getByTestId(retiredId), `retired ${retiredId}`).toHaveCount(0);
  }
  const maskToggle = page.getByTestId("teams-skill-mask-toggle");
  const maskState = page.getByTestId("teams-skill-mask-toggle-state");
  await expect(maskState).toHaveText("Enabled");
  await maskToggle.click();
  await expect(maskState).toHaveText("Disabled");
  await maskToggle.click();
  await expect(maskState).toHaveText("Enabled");

  // Captain L1/L2/L3 rows expose [All (*)] wildcard plus per-skill source markers.
  await expect(page.getByTestId("teams-captain-skills-section")).toBeVisible();
  for (const mode of ["delegation", "team", "contract"] as const) {
    await expect(
      page.getByTestId(`teams-captain-skills-row-${mode}`),
      `captain row ${mode}`,
    ).toBeVisible();
    await expect(
      page.getByTestId(`teams-captain-skill-wildcard-${mode}`),
      `captain wildcard ${mode}`,
    ).toBeVisible();
  }
  const captainWildcard = page.getByTestId("teams-captain-skill-wildcard-team");
  await expect(captainWildcard).toContainText("All (*)");
  await expect(captainWildcard).not.toContainText("✓");
  await captainWildcard.click();
  await expect(captainWildcard).toContainText("✓");
  await captainWildcard.click();
  await expect(captainWildcard).not.toContainText("✓");

  const captainScopes = page.locator('[data-testid^="teams-captain-skill-scope-"]');
  await expect(captainScopes.first()).toBeVisible();
  const captainScopeTexts = await captainScopes.allInnerTexts();
  expect(captainScopeTexts.length).toBeGreaterThan(0);
  for (const scopeText of captainScopeTexts) {
    expect(scopeText.trim()).toMatch(/^(repo|global|bundled)$/);
  }

  await expectContainerNoHorizontalOverflow(
    page,
    screen,
    `${label} Teams team defaults`,
  );
  await expectThemeReadable(page, screen, scheme, {
    label: `${label} Teams team defaults`,
  });
  await attachScreenshot(page, testInfo, "spec-v2-teams-defaults");

  // Role view: [*] wildcard toggle plus per-skill scope markers.
  await page.getByTestId("teams-role-option-researcher").click();
  await expect(page.getByTestId("teams-role-skills-section")).toBeVisible();
  const roleWildcard = page.getByTestId("teams-role-skill-wildcard");
  await expect(roleWildcard).toContainText("All (*)");
  await expect(roleWildcard).not.toContainText("✓");
  await roleWildcard.click();
  await expect(roleWildcard).toContainText("✓");
  const roleSkillLocator = page.locator(
    '[data-testid^="teams-role-skill-"]:not([data-testid="teams-role-skill-wildcard"]):not([data-testid^="teams-role-skill-scope-"]):not([data-testid^="teams-role-skill-files-"]):not([data-testid^="teams-role-skill-missing-"])',
  );
  const roleSkillCount = await roleSkillLocator.count();
  for (let i = 0; i < roleSkillCount; i += 1) {
    await expect(roleSkillLocator.nth(i)).toContainText("✓");
  }
  await roleWildcard.click();
  await expect(roleWildcard).not.toContainText("✓");

  const roleScopes = page.locator('[data-testid^="teams-role-skill-scope-"]');
  await expect(roleScopes.first()).toBeVisible();
  const roleScopeTexts = await roleScopes.allInnerTexts();
  expect(roleScopeTexts.length).toBeGreaterThan(0);
  for (const scopeText of roleScopeTexts) {
    expect(scopeText.trim()).toMatch(/^(repo|global|bundled)$/);
  }

  // rolePrompt: Restore default appears only while content differs; explicit "" is preserved and persisted.
  const rolePrompt = page.getByTestId("teams-role-prompt");
  const resetBtn = page.getByTestId("teams-role-prompt-reset-btn");
  const defaultPrompt = await rolePrompt.inputValue();
  expect(defaultPrompt.length).toBeGreaterThan(0);
  await expect(resetBtn).toHaveCount(0);
  await rolePrompt.fill("Custom Spec v2 prompt");
  await expect(resetBtn).toBeVisible();
  await expect(resetBtn).toContainText("Restore default");
  await resetBtn.click();
  await expect(rolePrompt).toHaveValue(defaultPrompt);
  await expect(resetBtn).toHaveCount(0);
  await rolePrompt.fill("");
  await expect(rolePrompt).toHaveValue("");
  await expect(resetBtn).toBeVisible();
  await expect(page.getByTestId("teams-autosave-status")).toContainText("Saved", {
    timeout: 10_000,
  });

  // Reload proves opaque id, renamed display name, and explicit "" rolePrompt persisted.
  await page.reload();
  await expect(page.getByTestId("teams-screen")).toBeVisible({ timeout: 15_000 });
  const reloadedScratch = page.getByTestId(`teams-team-option-${scratchId}`);
  await expect(reloadedScratch).toBeVisible({ timeout: 10_000 });
  await expect(reloadedScratch).toContainText("Spec V2 Team");
  await reloadedScratch.click();
  await page.getByTestId("teams-role-option-researcher").click();
  await expect(page.getByTestId("teams-role-prompt")).toHaveValue("");
  await expect(page.getByTestId("teams-role-prompt-reset-btn")).toBeVisible();
  await expect(page.getByTestId("teams-team-id-input")).toHaveCount(0);
  await expect(page.getByTestId("teams-team-id-display")).toHaveCount(0);
  await expect(page.getByTestId("teams-screen")).not.toContainText(scratchId);

  // Remove scratch team and restore seeded global teams as a safety net.
  await removeScratchTeam(page);
  await daemon.restoreSeededTeams(seededMatrix);
}

async function runWizardSpecV2Assertions(
  page: Page,
  daemon: Daemon,
  seededMatrix: SeededMatrix,
  workspace: Workspace,
  scheme: "light" | "dark",
  label: string,
  testInfo: TestInfo,
  mobile: boolean,
): Promise<void> {
  // 1) Workspace without repo-scoped skills => zero repo-skill UI noise.
  await openApp(page, daemon);
  await gotoWorkspace(page, daemon, seededMatrix.wizardWorkspace);
  await openWizardPanel(page, seededMatrix.wizardWorkspace, mobile);
  const seededDeck = workspaceDeck(page, seededMatrix.wizardWorkspace);
  await expect(seededDeck.getByTestId("orch-wizard-card")).toBeVisible({
    timeout: 15_000,
  });
  for (const testID of [
    "orch-wizard-repo-skills",
    "orch-wizard-repo-skills-toggle",
    "orch-wizard-repo-skills-panel",
    "orch-wizard-repo-skills-reset",
  ]) {
    await expect(seededDeck.getByTestId(testID), `zero-noise ${testID}`).toHaveCount(0);
  }

  // 2) Workspace with repo skills => folded [Repo skills +N] row, per-role checks incl. captain, persistence, reset.
  await writeRepoSkill(
    workspace.repoPath,
    "repo-e2e-skill",
    "Repo E2E Skill",
    "Repository scoped E2E skill",
  );
  await writeRepoSkill(
    workspace.repoPath,
    "repo-e2e-extra",
    "Repo E2E Extra",
    "Second repository scoped E2E skill",
  );
  await gotoWorkspace(page, daemon, workspace);
  await openWizardPanel(page, workspace, mobile);
  const deck = workspaceDeck(page, workspace);
  const wizardCard = deck.getByTestId("orch-wizard-card");
  await expect(wizardCard).toBeVisible({ timeout: 15_000 });
  const repoSection = deck.getByTestId("orch-wizard-repo-skills");
  await expect(repoSection).toBeVisible({ timeout: 10_000 });
  const repoToggle = deck.getByTestId("orch-wizard-repo-skills-toggle");
  await expect(repoToggle).toContainText("Repo skills +2");
  await expect(deck.getByTestId("orch-wizard-repo-skills-panel")).toHaveCount(0);
  await expect(deck.getByTestId("orch-wizard-repo-skills-reset")).toHaveCount(0);

  await repoToggle.click();
  await expect(deck.getByTestId("orch-wizard-repo-skills-panel")).toBeVisible();
  for (const key of ["captain", "researcher", "engineer"] as const) {
    await expect(
      deck.getByTestId(`orch-wizard-repo-skills-role-${key}`),
      `repo skill role row ${key}`,
    ).toBeVisible();
  }
  const captainCheck = deck.getByTestId(
    "orch-wizard-repo-skill-captain-repo-e2e-skill",
  );
  await expect(captainCheck).toBeVisible();
  await expect(captainCheck).toContainText("repo");
  await expect(captainCheck).not.toContainText("✓");
  await captainCheck.click();
  await expect(captainCheck).toContainText("✓");
  const resetBtn = deck.getByTestId("orch-wizard-repo-skills-reset");
  await expect(resetBtn).toBeVisible();
  await expect(resetBtn).toContainText("Reset to team default");

  await expectContainerNoHorizontalOverflow(
    page,
    wizardCard,
    `${label} LaunchWizardCard repo skills`,
  );
  await expectThemeReadable(page, wizardCard, scheme, {
    label: `${label} LaunchWizardCard repo skills`,
  });
  await attachScreenshot(page, testInfo, "spec-v2-repo-skills");
  await page.waitForTimeout(700);

  // Reload proves workspaceRoleSkillOverrides persisted through orch.workspace-team.save/read.
  await page.reload();
  const reloadedDeck = workspaceDeck(page, workspace);
  await expect(reloadedDeck.getByTestId("workspace-header-title")).toBeVisible({
    timeout: 15_000,
  });
  const reloadedWizard = reloadedDeck.getByTestId("orch-wizard-card");
  const reloadedNewTabPanel = reloadedDeck.getByTestId("workspace-new-tab-panel");
  // Paseo may restore the open Baton tab across reload; wait for either state.
  await expect
    .poll(
      async () =>
        (await reloadedWizard.isVisible().catch(() => false)) ||
        (await reloadedNewTabPanel.isVisible().catch(() => false)),
      { timeout: 15_000 },
    )
    .toBe(true);
  if (!(await reloadedWizard.isVisible().catch(() => false))) {
    await openWizardPanel(page, workspace, mobile);
  }
  await expect(reloadedWizard).toBeVisible({ timeout: 15_000 });
  await expect(
    reloadedDeck.getByTestId("orch-wizard-repo-skills-toggle"),
  ).toContainText("Repo skills +2", { timeout: 10_000 });
  await reloadedDeck.getByTestId("orch-wizard-repo-skills-toggle").click();
  const persistedCheck = workspaceDeck(page, workspace).getByTestId(
    "orch-wizard-repo-skill-captain-repo-e2e-skill",
  );
  await expect(persistedCheck).toBeVisible();
  await expect(persistedCheck).toContainText("✓");
  const persistedReset = workspaceDeck(page, workspace).getByTestId(
    "orch-wizard-repo-skills-reset",
  );
  await expect(persistedReset).toBeVisible();

  // Reset to team default clears checks and hides reset.
  await persistedReset.click();
  await expect(persistedCheck).not.toContainText("✓");
  await expect(
    workspaceDeck(page, workspace).getByTestId("orch-wizard-repo-skills-reset"),
  ).toHaveCount(0);
}

for (const viewportCase of [
  {
    name: "desktop 1280x800",
    viewport: DESKTOP_VIEWPORT,
    mobile: false,
  },
  {
    name: "mobile 390x844",
    viewport: MOBILE_VIEWPORT,
    mobile: true,
  },
] as const) {
  test.describe(`Spec v2 regression at ${viewportCase.name}`, () => {
    test.use({ viewport: viewportCase.viewport });

    test("TeamsScreen hides team.id, enforces single master mask, supports [*]/scopes/Captain rows, and persists rolePrompt '' plus Restore default", async ({
      page,
      daemon,
      seededMatrix,
    }, testInfo) => {
      const scheme = resolveExpectedScheme(testInfo.project.use.colorScheme);
      await runTeamsSpecV2Assertions(
        page,
        daemon,
        seededMatrix,
        scheme,
        `Spec v2 ${viewportCase.name}`,
        testInfo,
      );
    });

    test("LaunchWizardCard omits repo-skill UI when no repo skills exist, folds [Repo skills +N] by role incl. captain, persists, and resets to team default", async ({
      page,
      daemon,
      seededMatrix,
      workspace,
    }, testInfo) => {
      const scheme = resolveExpectedScheme(testInfo.project.use.colorScheme);
      await runWizardSpecV2Assertions(
        page,
        daemon,
        seededMatrix,
        workspace,
        scheme,
        `Spec v2 ${viewportCase.name}`,
        testInfo,
        viewportCase.mobile,
      );
    });
  });
}
