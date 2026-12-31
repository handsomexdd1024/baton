import { expect, type Page } from "@playwright/test";
import {
  expectAccessibleButton,
  expectContainerNoHorizontalOverflow,
  expectThemeReadable,
} from "./app";

export const THINKING_CHOICES = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export type ScrollHostMetrics = {
  clientHeight: number;
  scrollHeight: number;
  scrollTop: number;
  overflowY: string;
  tag: string;
};

function findScrollHost(root: HTMLElement): HTMLElement {
  const candidates = [root, ...Array.from(root.querySelectorAll("*"))] as HTMLElement[];
  let best: HTMLElement | null = null;
  let bestScore = Number.NEGATIVE_INFINITY;
  for (const candidate of candidates) {
    const style = getComputedStyle(candidate);
    const overflowY = style.overflowY;
    const delta = candidate.scrollHeight - candidate.clientHeight;
    const scrollableStyle =
      overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay";
    const score = (scrollableStyle ? 100_000 : 0) + Math.max(0, delta);
    if (delta > 0 || scrollableStyle) {
      if (score > bestScore) {
        best = candidate;
        bestScore = score;
      }
    }
  }
  return best ?? root;
}

export async function measureScrollHost(
  page: Page,
  testID: string,
): Promise<ScrollHostMetrics> {
  return page.getByTestId(testID).evaluate((root) => {
    const candidates = [root, ...Array.from(root.querySelectorAll("*"))] as HTMLElement[];
    let best: HTMLElement | null = null;
    let bestScore = Number.NEGATIVE_INFINITY;
    for (const candidate of candidates) {
      const style = getComputedStyle(candidate);
      const overflowY = style.overflowY;
      const delta = candidate.scrollHeight - candidate.clientHeight;
      const scrollableStyle =
        overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay";
      const score = (scrollableStyle ? 100_000 : 0) + Math.max(0, delta);
      if (delta > 0 || scrollableStyle) {
        if (score > bestScore) {
          best = candidate;
          bestScore = score;
        }
      }
    }
    const host = best ?? (root as HTMLElement);
    return {
      clientHeight: host.clientHeight,
      scrollHeight: host.scrollHeight,
      scrollTop: host.scrollTop,
      overflowY: getComputedStyle(host).overflowY,
      tag: host.tagName,
    };
  });
}

export async function scrollHostTo(
  page: Page,
  testID: string,
  target: number,
): Promise<ScrollHostMetrics> {
  await page.getByTestId(testID).evaluate((root, targetTop) => {
    const candidates = [root, ...Array.from(root.querySelectorAll("*"))] as HTMLElement[];
    let best: HTMLElement | null = null;
    let bestScore = Number.NEGATIVE_INFINITY;
    for (const candidate of candidates) {
      const style = getComputedStyle(candidate);
      const overflowY = style.overflowY;
      const delta = candidate.scrollHeight - candidate.clientHeight;
      const scrollableStyle =
        overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay";
      const score = (scrollableStyle ? 100_000 : 0) + Math.max(0, delta);
      if (delta > 0 || scrollableStyle) {
        if (score > bestScore) {
          best = candidate;
          bestScore = score;
        }
      }
    }
    const host = best ?? (root as HTMLElement);
    host.scrollTop = targetTop;
    host.dispatchEvent(new Event("scroll", { bubbles: true }));
  }, target);
  await page.waitForTimeout(50);
  return measureScrollHost(page, testID);
}

export type WorkbenchGeometry = Awaited<
  ReturnType<typeof readWorkbenchGeometry>
>;

export async function readWorkbenchGeometry(page: Page) {
  return page.evaluate(() => {
    const byTestId = (id: string): HTMLElement | null =>
      document.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
    const measure = (id: string) => {
      const el = byTestId(id);
      if (!el) return null;
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return {
        x: rect.x,
        y: rect.y,
        top: rect.top,
        left: rect.left,
        right: rect.right,
        bottom: rect.bottom,
        width: rect.width,
        height: rect.height,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        scrollTop: el.scrollTop,
        overflow: style.overflow,
        overflowY: style.overflowY,
        maxWidth: style.maxWidth,
      };
    };
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      screen: measure("teams-screen"),
      topbar: measure("teams-topbar"),
      workbench: measure("teams-workbench"),
      rolesColumn: measure("teams-roles-column"),
      rolesScroll: measure("teams-roles-scroll"),
      editorColumn: measure("teams-role-editor-column"),
      editorScroll: measure("teams-role-editor-scroll"),
    };
  });
}

/**
 * Creates a disposable scratch team via the real "Add Team" button and adds
 * real role clones through "Add Role" until the left role list genuinely
 * overflows, without synthetic padding or duplicated filler text.
 */
export async function createScratchTeamWithLongRoleList(
  page: Page,
  options: {
    maxAddedRoles?: number;
    minAddedRoles?: number;
    minOverflowPx?: number;
  } = {},
): Promise<{
  addedRoles: number;
  roles: ScrollHostMetrics;
  teamOptionsBefore: number;
  teamOptionsAfter: number;
}> {
  const maxAddedRoles = options.maxAddedRoles ?? 14;
  const minAddedRoles = Math.min(
    options.minAddedRoles ?? 4,
    maxAddedRoles,
  );
  const minOverflowPx = options.minOverflowPx ?? 40;
  const moreBtn = page.getByTestId("teams-more-btn");
  await expect(moreBtn).toBeVisible();
  const initialOptionCount = await page
    .locator('[data-testid^="teams-team-option-"]')
    .count();
  await page.getByTestId("teams-add-team-btn").click();
  await expect
    .poll(() => page.locator('[data-testid^="teams-team-option-"]').count())
    .toBe(initialOptionCount + 1);

  let addedRoles = 0;
  let roles = await measureScrollHost(page, "teams-roles-scroll");
  while (
    (addedRoles < minAddedRoles ||
      roles.scrollHeight - roles.clientHeight < minOverflowPx) &&
    addedRoles < maxAddedRoles
  ) {
    await page.getByTestId("teams-add-role-btn").click();
    addedRoles += 1;
    await page.waitForTimeout(40);
    roles = await measureScrollHost(page, "teams-roles-scroll");
  }
  expect(
    roles.scrollHeight,
    `roles list must genuinely overflow after adding real role clones (${JSON.stringify(roles)})`,
  ).toBeGreaterThan(roles.clientHeight);
  return {
    addedRoles,
    roles,
    teamOptionsBefore: initialOptionCount,
    teamOptionsAfter: initialOptionCount + 1,
  };
}

export async function removeScratchTeam(page: Page): Promise<void> {
  const moreBtn = page.getByTestId("teams-more-btn");
  await expect(moreBtn).toBeVisible();
  await moreBtn.click();
  await expect(page.getByTestId("teams-more-menu")).toBeVisible();
  await page.getByTestId("teams-remove-team-btn").click();
  const modal = page.getByTestId("orch-confirm-modal");
  await expect(modal).toBeVisible();
  await expectAccessibleButton(
    page.getByTestId("orch-confirm-modal-cancel"),
    "Remove team cancel",
  );
  await expectAccessibleButton(
    page.getByTestId("orch-confirm-modal-confirm"),
    "Remove team confirm",
  );
  await page.getByTestId("orch-confirm-modal-confirm").click();
  await expect(modal).toHaveCount(0);
  // Let the debounced auto-save settle so scratch data does not persist for later specs.
  await page.waitForTimeout(700);
}

/**
 * Asserts the two-column flat workbench geometry, independent scrolling of
 * the left role list and right editor, and that topbar/right column stay put
 * while the left list scrolls.
 */
export async function assertWorkbenchGeometryAndIndependentScroll(
  page: Page,
  label: string,
): Promise<WorkbenchGeometry> {
  const partial = await readWorkbenchGeometry(page);
  expect(partial.viewport.width, "viewport width").toBeGreaterThan(0);
  expect(partial.viewport.height, "viewport height").toBeGreaterThan(0);
  for (const [name, box] of [
    ["screen", partial.screen],
    ["topbar", partial.topbar],
    ["workbench", partial.workbench],
    ["rolesColumn", partial.rolesColumn],
    ["rolesScroll", partial.rolesScroll],
    ["editorColumn", partial.editorColumn],
    ["editorScroll", partial.editorScroll],
  ] as const) {
    expect(box, `${label}: ${name} must exist`).toBeTruthy();
    expect(box!.height, `${label}: ${name} effective height > 0`).toBeGreaterThan(0);
    expect(box!.width, `${label}: ${name} effective width > 0`).toBeGreaterThan(0);
  }

  // Parent height/overflow contract: workbench sits in a clipped, fixed-height screen.
  expect(partial.screen!.overflowY, `${label}: teams-screen overflowY`).toBe("hidden");
  expect(partial.workbench!.overflowY, `${label}: teams-workbench overflowY`).toBe("hidden");
  // Both columns are side by side and contained by the screen.
  expect(
    partial.editorColumn!.left,
    `${label}: editor column right of roles column`,
  ).toBeGreaterThanOrEqual(partial.rolesColumn!.left + partial.rolesColumn!.width - 1);
  expect(
    partial.editorColumn!.right,
    `${label}: editor column inside screen`,
  ).toBeLessThanOrEqual(partial.screen!.right + 1);
  expect(
    partial.rolesColumn!.left,
    `${label}: roles column inside screen`,
  ).toBeGreaterThanOrEqual(partial.screen!.left - 1);

  // Right editor column is capped at maxWidth 680.
  expect(
    partial.editorColumn!.width,
    `${label}: editor column width <= 680`,
  ).toBeLessThanOrEqual(680.5);
  const editorMaxWidth = parseFloat(partial.editorColumn!.maxWidth);
  expect(
    Number.isFinite(editorMaxWidth) && editorMaxWidth <= 680.5,
    `${label}: editor maxWidth ${partial.editorColumn!.maxWidth} <= 680`,
  ).toBe(true);
  const editorScrollMaxWidth = parseFloat(partial.editorScroll!.maxWidth);
  expect(
    Number.isFinite(editorScrollMaxWidth) && editorScrollMaxWidth <= 680.5,
    `${label}: editor scroll maxWidth ${partial.editorScroll!.maxWidth} <= 680`,
  ).toBe(true);

  const rolesMetrics = await measureScrollHost(page, "teams-roles-scroll");
  const editorMetrics = await measureScrollHost(page, "teams-role-editor-scroll");
  expect(rolesMetrics.overflowY, `${label}: roles scroll host overflow`).toMatch(
    /auto|scroll|overlay/,
  );
  expect(editorMetrics.overflowY, `${label}: editor scroll host overflow`).toMatch(
    /auto|scroll|overlay/,
  );
  expect(
    rolesMetrics.scrollHeight,
    `${label}: roles content taller than viewport`,
  ).toBeGreaterThan(rolesMetrics.clientHeight);
  expect(
    editorMetrics.scrollHeight,
    `${label}: editor content taller than viewport`,
  ).toBeGreaterThan(editorMetrics.clientHeight);

  // Reset both hosts to top explicitly so the independent-scroll check starts
  // from a known baseline (scroll anchoring/focus may otherwise pre-scroll one).
  await scrollHostTo(page, "teams-roles-scroll", 0);
  await scrollHostTo(page, "teams-role-editor-scroll", 0);

  const topbarTopBefore = partial.topbar!.top;
  const editorBoxBefore = partial.editorColumn!;
  const leftScrollTop = await scrollHostTo(
    page,
    "teams-roles-scroll",
    Math.min(180, rolesMetrics.scrollHeight - rolesMetrics.clientHeight),
  );
  expect(leftScrollTop.scrollTop, `${label}: roles scrollTop after scrolling`).toBeGreaterThan(0);
  const afterLeftScroll = await readWorkbenchGeometry(page);
  const editorAfterLeft = await measureScrollHost(page, "teams-role-editor-scroll");
  expect(editorAfterLeft.scrollTop, `${label}: editor scrollTop unaffected by left scroll`).toBe(0);
  expect(afterLeftScroll.topbar!.top, `${label}: topbar top unaffected by left scroll`).toBeCloseTo(
    topbarTopBefore,
    1,
  );
  expect(afterLeftScroll.editorColumn!.top, `${label}: editor top unaffected by left scroll`).toBeCloseTo(
    editorBoxBefore.top,
    1,
  );
  expect(afterLeftScroll.editorColumn!.left, `${label}: editor left unaffected by left scroll`).toBeCloseTo(
    editorBoxBefore.left,
    1,
  );

  const rightScrollTop = await scrollHostTo(
    page,
    "teams-role-editor-scroll",
    Math.min(180, editorMetrics.scrollHeight - editorMetrics.clientHeight),
  );
  expect(rightScrollTop.scrollTop, `${label}: editor scrollTop after scrolling`).toBeGreaterThan(0);
  const rolesAfterRight = await measureScrollHost(page, "teams-roles-scroll");
  const afterRightScroll = await readWorkbenchGeometry(page);
  expect(rolesAfterRight.scrollTop, `${label}: roles scrollTop unaffected by editor scroll`).toBe(
    leftScrollTop.scrollTop,
  );
  expect(afterRightScroll.topbar!.top, `${label}: topbar top unaffected by editor scroll`).toBeCloseTo(
    topbarTopBefore,
    1,
  );

  return afterRightScroll;
}

/**
 * Asserts direct binding controls and flat thinking selector on a role:
 * custom model input appears only after toggling the switch, and all six
 * thinking levels are explicit controls.
 */
export async function assertRoleEditorFlatControls(page: Page, roleId = "researcher") {
  const roleRow = page.getByTestId(`teams-role-option-${roleId}`);
  await expectAccessibleButton(roleRow, `Role row ${roleId}`);
  await roleRow.click();
  await expect(page.getByTestId("teams-role-id-input")).toHaveValue(roleId);
  await expect(page.getByTestId("teams-role-binding-direct")).toBeVisible();
  await expect(page.getByTestId("teams-host-choice-local")).toBeVisible();
  await expect(page.getByTestId("teams-provider-choice-cost-saver-e2e")).toBeVisible();
  await expect(page.getByTestId("teams-model-choice-e2e-quality")).toBeVisible();

  await expect(page.getByTestId("teams-custom-model-input")).toHaveCount(0);
  const customModelToggle = page.getByTestId("teams-custom-model-toggle");
  await expect(customModelToggle).toBeVisible();
  await expect(customModelToggle).toHaveAttribute("role", "switch");
  await expect(customModelToggle).not.toContainText(/Off|关闭/);
  await customModelToggle.click();
  const customInput = page.getByTestId("teams-custom-model-input");
  await expect(customInput).toBeVisible();
  await expect(customInput).toHaveValue("e2e-quality");
  await customModelToggle.click();
  await expect(customInput).toHaveCount(0);

  // Compact role attribute row: inline allowBash pill without redundant "Off"/"关闭" and <=96px stepper.
  const allowBashToggle = page.getByTestId("teams-role-allow-bash");
  await expect(allowBashToggle).toBeVisible();
  await expect(allowBashToggle).not.toContainText(/Off|关闭/);
  const concurrencyStepper = page.getByTestId("teams-max-concurrency-stepper");
  await expect(concurrencyStepper).toBeVisible();
  const stepperBox = await concurrencyStepper.boundingBox();
  expect(stepperBox?.width ?? 999).toBeLessThanOrEqual(96.5);

  for (const choice of THINKING_CHOICES) {
    const chip = page.getByTestId(`teams-thinking-choice-${choice}`);
    await expect(chip, `thinking choice ${choice}`).toBeVisible();
    await expect(chip).toHaveAttribute("role", "button");
    await expect(chip).toHaveAttribute("aria-label", /.+/);
    const pressed = await chip.getAttribute("aria-pressed");
    expect(
      pressed,
      `thinking choice ${choice} must be an explicit toggle control`,
    ).toMatch(/^(true|false)$/);
  }
  const medium = page.getByTestId("teams-thinking-choice-medium");
  await expect(medium).toHaveAttribute("aria-pressed", "true");
  const xhigh = page.getByTestId("teams-thinking-choice-xhigh");
  await xhigh.click();
  await expect(xhigh).toHaveAttribute("aria-pressed", "true");
  await expect(medium).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByTestId("teams-thinking-xhigh-hint")).toBeVisible();
  await medium.click();
  await expect(medium).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("teams-thinking-xhigh-hint")).toHaveCount(0);
}

export async function assertWorkbenchSurfaceQuality(
  page: Page,
  teamsScreen: ReturnType<Page["getByTestId"]>,
  label: string,
  scheme: "light" | "dark",
): Promise<void> {
  await expectContainerNoHorizontalOverflow(page, teamsScreen, label);
  await expectThemeReadable(page, teamsScreen, scheme, { label });
}
