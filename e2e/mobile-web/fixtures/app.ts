import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Locator, type Page, type TestInfo } from "@playwright/test";
import type { Daemon, Workspace } from "./daemon";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const MOBILE_WEB_DIR = path.resolve(HERE, "..");
const SCREENSHOT_DIR = path.join(MOBILE_WEB_DIR, ".artifacts", "screenshots");

export const MOBILE_VIEWPORT = { width: 390, height: 844 } as const;
export const DESKTOP_VIEWPORT = { width: 1280, height: 800 } as const;

export type ApprovalDecision = "allow" | "decline";

async function dismissOnboardingIfPresent(
  page: Page,
  timeoutMs = 5_000,
): Promise<void> {
  const onboarding = page.getByTestId("onboarding-modal");
  const skipSetup = page.getByRole("button", { name: /skip setup/i });
  const approval = page.getByTestId("plugin-execution-approval");
  await onboarding
    .waitFor({ state: "visible", timeout: timeoutMs })
    .catch(() => undefined);
  // In compact sheets the onboarding testID sits on the sheet header, while the
  // footer action lives in a sibling subtree; target the button globally.
  // If plugin-execution-approval mounted on top of onboarding, yield to the caller
  // so it answers the higher z-order approval dialog first.
  if (await onboarding.isVisible()) {
    if (await approval.isVisible()) return;
    await expect(skipSetup).toBeVisible({ timeout: 10_000 });
    try {
      await skipSetup.click({ timeout: 5_000 });
    } catch (error) {
      if (await approval.isVisible()) return;
      throw error;
    }
    await expect(onboarding).toBeHidden({ timeout: 10_000 });
  }
}

/**
 * Opens the Paseo web app at phone width, skips first-run onboarding, and answers
 * the plugin execution approval prompt. The approval prompt is part of the real
 * host flow; tests should not bypass it with storage tricks.
 */
export async function openApp(
  page: Page,
  daemon: Daemon,
  options: { decision?: ApprovalDecision } = {},
): Promise<void> {
  const decision = options.decision ?? "allow";
  const onboarding = page.getByTestId("onboarding-modal");
  const skipSetup = page.getByRole("button", { name: /skip setup/i });
  const approval = page.getByTestId("plugin-execution-approval");
  const approvalBtn = page.getByTestId(
    decision === "allow"
      ? "plugin-execution-approval-allow"
      : "plugin-execution-approval-decline",
  );

  await page.goto(daemon.origin, { waitUntil: "domcontentloaded" });

  // Handle bidirectional z-order race between onboarding-modal and plugin-execution-approval:
  // whichever modal currently accepts pointer events is dismissed/answered first.
  const deadline = Date.now() + 30_000;
  let approvalAnswered = false;
  while (!approvalAnswered && Date.now() < deadline) {
    const onboardingVisible = await onboarding.isVisible().catch(() => false);
    const approvalVisible = await approval.isVisible().catch(() => false);

    if (onboardingVisible) {
      const skipVisible = await skipSetup.isVisible().catch(() => false);
      if (skipVisible) {
        const clicked = await skipSetup
          .click({ timeout: 500 })
          .then(() => true)
          .catch(() => false);
        if (clicked) {
          await onboarding.waitFor({ state: "hidden", timeout: 5_000 }).catch(() => undefined);
          continue;
        }
      }
    }

    if (approvalVisible) {
      await expect(page.getByTestId("plugin-execution-approval-plugin")).toContainText(
        /baton/i,
      );
      await expect(page.getByTestId("plugin-execution-approval-host")).toContainText(
        daemon.serverId,
      );
      const clicked = await approvalBtn
        .click({ timeout: 500 })
        .then(() => true)
        .catch(() => false);
      if (clicked) {
        await expect(approval).toBeHidden({ timeout: 10_000 });
        approvalAnswered = true;
        break;
      }
    }

    await page.waitForTimeout(150);
  }

  expect(approvalAnswered, "plugin-execution-approval should be visible and clickable").toBe(
    true,
  );
  await dismissOnboardingIfPresent(page, 2_000);

  if (decision === "allow") {
    await expect(
      page.getByTestId("plugin-sidebar-baton-sidebar-orchestrator"),
    ).toHaveCount(1, { timeout: 10_000 });
  }
}

type SidebarState = "open" | "closed" | "moving";

async function sidebarState(page: Page): Promise<SidebarState> {
  const panel = page.getByTestId("agent-list-panel");
  if ((await panel.count()) === 0) return "closed";
  const box = await panel.boundingBox();
  if (!box || box.width === 0 || box.height === 0) return "closed";
  // On web, the phone drawer is translated horizontally while open/closed.
  if (box.x >= -0.5 && box.x <= 0.5) return "open";
  if (box.x + box.width <= 0.5) return "closed";
  return "moving";
}

async function waitForSidebarSettled(page: Page): Promise<SidebarState> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const state = await sidebarState(page);
    if (state !== "moving") return state;
    await page.waitForTimeout(50);
  }
  throw new Error("Phone sidebar animation did not settle within 5s");
}

export async function waitForSidebarClosed(page: Page): Promise<void> {
  await expect
    .poll(() => sidebarState(page), { timeout: 5_000 })
    .toBe("closed");
}

export async function openSidebar(page: Page): Promise<void> {
  const search = page.getByTestId("sidebar-search");
  const state = await waitForSidebarSettled(page);
  if (state === "closed") {
    const menuButton = page.getByTestId("menu-button");
    await expect(menuButton).toBeVisible({ timeout: 10_000 });
    await menuButton.click();
    await expect
      .poll(() => sidebarState(page), { timeout: 5_000 })
      .toBe("open");
  }
  await expect(search).toBeInViewport({ timeout: 10_000 });
  await expect(search).toBeVisible({ timeout: 10_000 });
}

export function workspaceDeck(page: Page, workspace: Workspace) {
  return page.getByTestId(
    `workspace-deck-entry-${workspace.serverId}:${workspace.workspaceId}`,
  );
}

export async function openWorkspace(
  page: Page,
  workspace: Workspace,
): Promise<void> {
  await openSidebar(page);
  const row = page.getByTestId(
    `sidebar-workspace-row-${workspace.serverId}:${workspace.workspaceId}`,
  );
  await expect(row).toBeVisible({ timeout: 10_000 });
  await row.click();
  await expect(page).toHaveURL(
    new RegExp(
      `/h/${workspace.serverId}/workspace/${workspace.workspaceId}`,
    ),
  );
  const deck = workspaceDeck(page, workspace);
  await expect(deck.getByTestId("workspace-header-title")).toBeVisible({
    timeout: 10_000,
  });
  await expect(deck.getByTestId("workspace-new-tab-panel")).toBeVisible({
    timeout: 10_000,
  });
  // The compact sidebar closes with an animation after the workspace route
  // mounts. Let it finish before a caller reopens it for Command Center.
  await waitForSidebarClosed(page);
}

/** Waits until a locator's bounding box stays settled across consecutive samples. */
export async function waitForLocatorBoxStable(
  page: Page,
  locator: ReturnType<Page["getByTestId"]>,
  timeout = 5_000,
): Promise<{ x: number; y: number; width: number; height: number }> {
  await locator.waitFor({ state: "attached", timeout });
  const deadline = Date.now() + timeout;
  let previous: Awaited<ReturnType<typeof locator.boundingBox>> = null;
  let stableSamples = 0;
  while (Date.now() < deadline) {
    const box = await locator.boundingBox();
    if (
      box &&
      box.width > 0 &&
      box.height > 0 &&
      previous &&
      Math.abs(box.x - previous.x) <= 0.5 &&
      Math.abs(box.y - previous.y) <= 0.5 &&
      Math.abs(box.width - previous.width) <= 0.5 &&
      Math.abs(box.height - previous.height) <= 0.5
    ) {
      stableSamples += 1;
      if (stableSamples >= 2) return box;
    } else {
      stableSamples = 0;
    }
    previous = box;
    await page.waitForTimeout(80);
  }
  throw new Error(`Bounding box did not stabilize within ${timeout}ms`);
}

/** Opens the unified M2 `OrchestratorPanel` from the workspace tab launcher. */
export async function openOrchestratorPanelFromLauncher(
  page: Page,
  workspace?: Workspace,
): Promise<void> {
  const scope = workspace ? workspaceDeck(page, workspace) : page;
  const entry = scope.getByTestId(
    "workspace-new-tab-plugin:baton:orchestrator",
  );
  await expect(entry).toBeVisible({ timeout: 10_000 });
  await entry.click();
  const root = scope.getByTestId("orch-panel-root");
  await expect(root).toBeVisible({ timeout: 15_000 });
  await waitForLocatorBoxStable(page, root);
}

/**
 * Opens the unified M2 `OrchestratorPanel` via the mobile workspace actions menu.
 * Paseo 0.22.4 collapses `client.addHeaderButton` contributions into the
 * overflow menu at 390px width without exposing a plugin-defined `data-testid`.
 */
export async function openOrchestratorPanelFromMobileHeader(
  page: Page,
  workspace?: Workspace,
): Promise<void> {
  const scope = workspace ? workspaceDeck(page, workspace) : page;
  const menuTrigger = scope.getByTestId("workspace-header-menu-trigger");
  await expect(menuTrigger).toBeVisible({ timeout: 10_000 });
  await menuTrigger.click();
  const menuContent = page.getByTestId("workspace-header-menu-content");
  await expect(menuContent).toBeVisible({ timeout: 10_000 });
  const item = menuContent.getByRole("menuitem", { name: /^Baton$/i });
  await expect(item).toBeVisible({ timeout: 10_000 });
  await item.click();
  await expect(menuContent).toBeHidden({ timeout: 10_000 });
  const root = scope.getByTestId("orch-panel-root");
  await expect(root).toBeVisible({ timeout: 15_000 });
  await waitForLocatorBoxStable(page, root);
}

/**
 * Opens the unified M2 `OrchestratorPanel` via the inline desktop header toggle
 * button (`client.addHeaderButton` id `"toggle-orchestrator"`).
 */
export async function openOrchestratorPanelFromDesktopHeader(
  page: Page,
  workspace?: Workspace,
): Promise<void> {
  const scope = workspace ? workspaceDeck(page, workspace) : page;
  const toggleBtn = scope.getByRole("button", { name: /^Baton$/i }).last();
  await expect(toggleBtn).toBeVisible({ timeout: 10_000 });
  await toggleBtn.click();
  const root = scope.getByTestId("orch-panel-root").first();
  await expect(root).toBeVisible({ timeout: 15_000 });
  await waitForLocatorBoxStable(page, root);
}

export async function openCommandCenter(page: Page): Promise<void> {
  await openSidebar(page);
  await page.getByTestId("sidebar-search").click();
  await expect(page.getByTestId("command-center-panel")).toBeVisible({
    timeout: 10_000,
  });
  await expect(page.getByTestId("command-center-results")).toBeVisible({
    timeout: 10_000,
  });
}

export async function clickCommandCenterAction(
  page: Page,
  title: string,
): Promise<void> {
  const results = page.getByTestId("command-center-results");
  const row = results.getByText(title, { exact: true });
  await expect(row).toBeVisible({ timeout: 10_000 });
  await row.click();
}

function resolveTarget(page: Page, target: Locator | string): Locator {
  return typeof target === "string" ? page.getByTestId(target) : target;
}

function describeTarget(target: Locator | string): string {
  return typeof target === "string" ? target : "scoped locator";
}

export async function waitForElementBoxStable(
  page: Page,
  testId: string,
  timeout = 5_000,
): Promise<{ x: number; y: number; width: number; height: number }> {
  return waitForLocatorBoxStable(page, page.getByTestId(testId), timeout);
}

export async function expectNoHorizontalOverflow(
  page: Page,
  label: string,
): Promise<void> {
  const metrics = await page.evaluate(() => ({
    innerWidth: window.innerWidth,
    documentScrollWidth: document.documentElement.scrollWidth,
    bodyScrollWidth: document.body.scrollWidth,
  }));
  expect(
    metrics.documentScrollWidth,
    `${label}: document horizontal overflow`,
  ).toBeLessThanOrEqual(metrics.innerWidth + 1);
  expect(
    metrics.bodyScrollWidth,
    `${label}: body horizontal overflow`,
  ).toBeLessThanOrEqual(metrics.innerWidth + 1);
}

/**
 * Verifies document-level, container-level, and non-horizontally-scrollable
 * descendant overflow so RNW vertical `<ScrollView>` wrappers cannot silently
 * clip inner horizontal overflow and produce a false pass.
 */
export async function expectContainerNoHorizontalOverflow(
  page: Page,
  target: Locator | string,
  label: string,
): Promise<void> {
  await expectNoHorizontalOverflow(page, label);
  const locator = resolveTarget(page, target);
  const targetDesc = describeTarget(target);
  await expect(locator, `${label} (${targetDesc}) should be visible`).toBeVisible();

  const report = await locator.evaluate((root) => {
    function isIntentionalHorizontalScroller(
      el: Element,
      cs: CSSStyleDeclaration,
    ): boolean {
      const ox = cs.overflowX;
      const oy = cs.overflowY;
      const xScrolls = ox === "auto" || ox === "scroll";
      if (!xScrolls) return false;
      // Intentional horizontal tab bars/carousels scroll on X only, whereas
      // RNW vertical ScrollViews set overflow-y: auto|scroll.
      if (oy !== "auto" && oy !== "scroll") return true;
      return el.getAttribute("role") === "tablist";
    }

    function isTruncatedSingleLineText(
      el: Element,
      cs: CSSStyleDeclaration,
    ): boolean {
      return (
        el.children.length === 0 &&
        (cs.textOverflow === "ellipsis" || cs.whiteSpace === "nowrap") &&
        (cs.overflowX === "hidden" || cs.overflow === "hidden")
      );
    }

    function formatNode(el: Element): string {
      const testId = el.getAttribute("data-testid");
      const role = el.getAttribute("role");
      const snippet = (el.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 40);
      return [
        el.tagName.toLowerCase(),
        testId ? `[data-testid="${testId}"]` : "",
        role ? `[role="${role}"]` : "",
        snippet ? `"${snippet}"` : "",
      ]
        .filter(Boolean)
        .join("");
    }

    const rootStyle = getComputedStyle(root);
    const rootRect = root.getBoundingClientRect();
    const violations: string[] = [];

    if (
      !isIntentionalHorizontalScroller(root, rootStyle) &&
      root.scrollWidth > root.clientWidth + 1
    ) {
      violations.push(
        `root ${formatNode(root)}: scrollWidth ${root.scrollWidth} > clientWidth ${root.clientWidth}`,
      );
    }

    const skipSet = new Set<Element>();
    const clipRightMap = new WeakMap<Element, number>();
    clipRightMap.set(root, rootRect.right);

    for (const el of Array.from(root.querySelectorAll("*"))) {
      const parent = el.parentElement;
      if (parent && skipSet.has(parent)) {
        skipSet.add(el);
        continue;
      }

      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden") {
        skipSet.add(el);
        continue;
      }

      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) {
        continue;
      }

      if (isIntentionalHorizontalScroller(el, cs)) {
        skipSet.add(el);
        continue;
      }

      let parentClipRight = rootRect.right;
      let cursor: Element | null = parent;
      while (cursor && cursor !== root) {
        const mapped = clipRightMap.get(cursor);
        if (mapped !== undefined) {
          parentClipRight = Math.min(parentClipRight, mapped);
          break;
        }
        cursor = cursor.parentElement;
      }

      if (rect.right > parentClipRight + 1) {
        violations.push(
          `clipped ${formatNode(el)}: rect.right ${rect.right.toFixed(1)} > container.right ${parentClipRight.toFixed(1)}`,
        );
      }

      if (
        el.clientWidth > 0 &&
        el.tagName !== "INPUT" &&
        el.tagName !== "TEXTAREA" &&
        el.tagName !== "SELECT" &&
        !isTruncatedSingleLineText(el, cs) &&
        el.scrollWidth > el.clientWidth + 1
      ) {
        violations.push(
          `overflow ${formatNode(el)}: scrollWidth ${el.scrollWidth} > clientWidth ${el.clientWidth}`,
        );
      }

      if (
        cs.overflowX === "hidden" ||
        cs.overflowX === "clip" ||
        cs.overflowX === "auto" ||
        cs.overflowX === "scroll"
      ) {
        clipRightMap.set(el, Math.min(parentClipRight, rect.right));
      }

      if (violations.length >= 10) break;
    }

    return {
      rootScrollWidth: root.scrollWidth,
      rootClientWidth: root.clientWidth,
      violations,
    };
  });

  expect(
    report.violations,
    `${label} (${targetDesc}): horizontal overflow detected:\n  - ${report.violations.join("\n  - ")}`,
  ).toEqual([]);
}

export async function expectElementFitsViewport(
  page: Page,
  target: Locator | string,
): Promise<void> {
  const locator = resolveTarget(page, target);
  const label = describeTarget(target);
  await expect(locator).toBeVisible();
  const box = await locator.boundingBox();
  expect(box, `${label} bounding box`).not.toBeNull();
  if (!box) return;
  expect(box.x, `${label} left edge`).toBeGreaterThanOrEqual(-1);
  expect(box.y, `${label} top edge`).toBeGreaterThanOrEqual(-1);
  expect(box.width, `${label} width`).toBeGreaterThan(0);
  expect(box.height, `${label} height`).toBeGreaterThan(0);
  expect(
    box.x + box.width,
    `${label} right edge within mobile viewport`,
  ).toBeLessThanOrEqual(MOBILE_VIEWPORT.width + 1);
  expect(
    box.y + box.height,
    `${label} bottom edge within mobile viewport`,
  ).toBeLessThanOrEqual(MOBILE_VIEWPORT.height + 1);
}

/**
 * Checks that `target` renders with the expected light/dark theme polarity and
 * samples ALL visible enabled text nodes (primary, muted, badges, buttons,
 * banners) for foreground/background WCAG contrast with alpha compositing.
 */
export async function expectThemeReadable(
  page: Page,
  target: Locator | string,
  expectedScheme: "light" | "dark",
  options: {
    minContrast?: number;
    minLargeContrast?: number;
    label?: string;
  } = {},
): Promise<{
  bgLuminance: number;
  fgLuminance: number;
  contrastRatio: number;
  sampledCount: number;
}> {
  const minNormalContrast = options.minContrast ?? 4.5;
  const minLargeContrast = options.minLargeContrast ?? 3.0;
  const locator = resolveTarget(page, target);
  const desc = options.label ?? describeTarget(target);
  await expect(locator, `${desc} should be visible for theme check`).toBeVisible();

  const result = await locator.evaluate(
    (root, thresholds) => {
      type RGBA = [number, number, number, number];
      type RGB = [number, number, number];

      function parseColor(raw: string): RGBA | null {
        const comma = raw.match(
          /rgba?\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)(?:\s*,\s*([0-9.]+))?\s*\)/i,
        );
        if (comma) {
          return [
            Number(comma[1]),
            Number(comma[2]),
            Number(comma[3]),
            comma[4] === undefined ? 1 : Number(comma[4]),
          ];
        }
        const space = raw.match(
          /rgba?\(\s*([0-9.]+)\s+([0-9.]+)\s+([0-9.]+)(?:\s*\/\s*([0-9.]+))?\s*\)/i,
        );
        if (space) {
          return [
            Number(space[1]),
            Number(space[2]),
            Number(space[3]),
            space[4] === undefined ? 1 : Number(space[4]),
          ];
        }
        return null;
      }

      function composite(top: RGBA, bottom: RGB): RGB {
        const a = Math.max(0, Math.min(1, top[3]));
        return [
          top[0] * a + bottom[0] * (1 - a),
          top[1] * a + bottom[1] * (1 - a),
          top[2] * a + bottom[2] * (1 - a),
        ];
      }

      function luminance([r, g, b]: RGB): number {
        const norm = [r, g, b].map((c) => {
          const v = c / 255;
          return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
        });
        return 0.2126 * norm[0]! + 0.7152 * norm[1]! + 0.0722 * norm[2]!;
      }

      function ratio(a: RGB, b: RGB): number {
        const l1 = luminance(a);
        const l2 = luminance(b);
        return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      }

      function formatRgb([r, g, b]: RGB): string {
        return `rgb(${Math.round(r)}, ${Math.round(g)}, ${Math.round(b)})`;
      }

      function resolveEffectiveBg(el: Element): RGB {
        const chain: Element[] = [];
        let cursor: Element | null = el;
        while (cursor) {
          chain.push(cursor);
          cursor = cursor.parentElement;
        }
        chain.reverse();
        let acc: RGB = window.matchMedia("(prefers-color-scheme: dark)").matches
          ? [18, 18, 18]
          : [255, 255, 255];
        for (const node of chain) {
          const parsed = parseColor(getComputedStyle(node).backgroundColor);
          if (parsed && parsed[3] > 0.01) {
            acc = composite(parsed, acc);
          }
        }
        return acc;
      }

      function effectiveOpacity(el: Element): number {
        let opacity = 1;
        let cursor: Element | null = el;
        while (cursor) {
          const val = Number.parseFloat(getComputedStyle(cursor).opacity);
          if (Number.isFinite(val)) opacity *= val;
          cursor = cursor.parentElement;
        }
        return opacity;
      }

      function isDisabledSubtree(el: Element): boolean {
        let cursor: Element | null = el;
        while (cursor) {
          if (cursor.getAttribute("aria-disabled") === "true") return true;
          if (
            (cursor instanceof HTMLButtonElement ||
              cursor instanceof HTMLInputElement ||
              cursor instanceof HTMLSelectElement ||
              cursor instanceof HTMLTextAreaElement) &&
            cursor.disabled
          ) {
            return true;
          }
          cursor = cursor.parentElement;
        }
        return false;
      }

      function nearestTestId(el: Element): string {
        let cursor: Element | null = el;
        while (cursor) {
          const id = cursor.getAttribute("data-testid");
          if (id) return id;
          cursor = cursor.parentElement;
        }
        return el.tagName.toLowerCase();
      }

      const rootBg = resolveEffectiveBg(root);
      const candidates = [root, ...Array.from(root.querySelectorAll("*"))];
      const failures: string[] = [];
      const seenFailureKeys = new Set<string>();
      let sampledCount = 0;
      let worstContrastRatio = Number.POSITIVE_INFINITY;
      let worstFgLuminance = 0;

      for (const el of candidates) {
        if (isDisabledSubtree(el)) continue;

        let directText = "";
        for (const child of Array.from(el.childNodes)) {
          if (child.nodeType === Node.TEXT_NODE) {
            directText += child.nodeValue ?? "";
          }
        }
        const trimmed = directText.trim().replace(/\s+/g, " ");
        if (!trimmed) continue;

        const cs = getComputedStyle(el);
        if (cs.display === "none" || cs.visibility === "hidden") continue;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;

        const opacity = effectiveOpacity(el);
        if (opacity < 0.2) continue;

        const parsedFg = parseColor(cs.color);
        if (!parsedFg) continue;
        const bg = resolveEffectiveBg(el);
        const fg = composite([parsedFg[0], parsedFg[1], parsedFg[2], parsedFg[3] * opacity], bg);
        const cr = ratio(fg, bg);
        sampledCount += 1;

        if (cr < worstContrastRatio) {
          worstContrastRatio = cr;
          worstFgLuminance = luminance(fg);
        }

        const fontSizePx = Number.parseFloat(cs.fontSize) || 14;
        const fontWeightNum =
          cs.fontWeight === "bold"
            ? 700
            : cs.fontWeight === "normal"
              ? 400
              : Number.parseInt(cs.fontWeight, 10) || 400;
        const isLargeText =
          fontSizePx >= 24 || (fontWeightNum >= 700 && fontSizePx >= 18.66);
        const threshold = isLargeText
          ? thresholds.minLargeContrast
          : thresholds.minNormalContrast;

        if (cr < threshold) {
          const snippet = trimmed.slice(0, 48);
          const testId = nearestTestId(el);
          const fgStr = formatRgb(fg);
          const bgStr = formatRgb(bg);
          const key = `${testId}|${fgStr}|${bgStr}|${snippet}`;
          if (!seenFailureKeys.has(key) && failures.length < 15) {
            seenFailureKeys.add(key);
            failures.push(
              `[${testId}] "${snippet}" contrast ${cr.toFixed(2)} < ${threshold.toFixed(1)} (fg ${fgStr} on bg ${bgStr}, font ${cs.fontSize}/${cs.fontWeight})`,
            );
          }
        }
      }

      return {
        prefersDark: window.matchMedia("(prefers-color-scheme: dark)").matches,
        bgLuminance: luminance(rootBg),
        rootBgColor: formatRgb(rootBg),
        sampledCount,
        worstContrastRatio: Number.isFinite(worstContrastRatio) ? worstContrastRatio : 0,
        worstFgLuminance,
        failures,
      };
    },
    { minNormalContrast, minLargeContrast },
  );

  if (expectedScheme === "dark") {
    expect(result.prefersDark, `${desc}: prefers-color-scheme should be dark`).toBe(true);
    expect(
      result.bgLuminance,
      `${desc}: dark theme background too bright (${result.rootBgColor}, L=${result.bgLuminance.toFixed(3)})`,
    ).toBeLessThan(0.2);
  } else {
    expect(result.prefersDark, `${desc}: prefers-color-scheme should be light`).toBe(false);
    expect(
      result.bgLuminance,
      `${desc}: light theme background too dark (${result.rootBgColor}, L=${result.bgLuminance.toFixed(3)})`,
    ).toBeGreaterThan(0.6);
  }
  expect(
    result.sampledCount,
    `${desc}: expected at least one visible text node to evaluate theme contrast`,
  ).toBeGreaterThan(0);
  // Use expect.soft so every dark/light contrast violation AND subsequent
  // layout/overflow/a11y assertions in the same test are reported in one run
  // while still failing the test with a non-zero exit code.
  expect
    .soft(
      result.failures,
      `${desc} (${expectedScheme} theme): low-contrast text node(s) detected:\n  - ${result.failures.join("\n  - ")}`,
    )
    .toEqual([]);

  return {
    bgLuminance: result.bgLuminance,
    fgLuminance: result.worstFgLuminance,
    contrastRatio: result.worstContrastRatio,
    sampledCount: result.sampledCount,
  };
}

export async function expectAccessibleButton(
  locator: Locator,
  label: string,
  minHeight = 44,
): Promise<void> {
  await expect(locator, `${label} should be visible`).toBeVisible();
  await expect(locator, `${label} role`).toHaveAttribute("role", "button");
  await expect(locator, `${label} aria-label`).toHaveAttribute("aria-label", /.+/);
  await expect
    .poll(
      async () => (await locator.boundingBox())?.height ?? 0,
      {
        message: `${label} touch target height >= ${minHeight}px`,
        timeout: 5_000,
      },
    )
    .toBeGreaterThanOrEqual(minHeight);
}

/**
 * Checks visible text nodes inside `target` for leaked raw English enums
 * when rendered under `zh-CN` locale.
 */
export async function expectNoEnglishEnumLeaks(
  page: Page,
  target: Locator | string,
  label: string,
  forbiddenPatterns: ReadonlyArray<{ name: string; source: string; flags?: string }> = [
    { name: "raw enum 'doing'", source: "(?<![a-zA-Z0-9_-])doing(?![a-zA-Z0-9_-])", flags: "i" },
    { name: "raw enum 'todo'", source: "(?<![a-zA-Z0-9_-])todo(?![a-zA-Z0-9_-])", flags: "i" },
    { name: "raw enum 'merged'", source: "(?<![a-zA-Z0-9_-])merged(?![a-zA-Z0-9_-])", flags: "i" },
    { name: "raw enum 'singleton'", source: "(?<![a-zA-Z0-9_-])singleton(?![a-zA-Z0-9_-])", flags: "i" },
    { name: "unlocalized 'Fallback Provider'", source: "Fallback Provider", flags: "i" },
  ],
): Promise<void> {
  const locator = resolveTarget(page, target);
  await expect(locator, `${label} should be visible for zh-CN leak check`).toBeVisible();
  const leaks = await locator.evaluate((root, patterns) => {
    const regexes = patterns.map((p) => ({
      name: p.name,
      re: new RegExp(p.source, p.flags ?? "i"),
    }));
    function nearestTestId(el: Element): string {
      let cursor: Element | null = el;
      while (cursor) {
        const id = cursor.getAttribute("data-testid");
        if (id) return id;
        cursor = cursor.parentElement;
      }
      return el.tagName.toLowerCase();
    }
    const found: string[] = [];
    const seen = new Set<string>();
    const all = [root, ...Array.from(root.querySelectorAll("*"))];
    for (const el of all) {
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) continue;
      let directText = "";
      for (const child of Array.from(el.childNodes)) {
        if (child.nodeType === Node.TEXT_NODE) {
          directText += child.nodeValue ?? "";
        }
      }
      const text = directText.trim().replace(/\s+/g, " ");
      if (!text) continue;
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden") continue;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      for (const { name, re } of regexes) {
        if (re.test(text)) {
          const hit = `[${nearestTestId(el)}] ${name}: "${text.slice(0, 64)}"`;
          if (!seen.has(hit)) {
            seen.add(hit);
            found.push(hit);
          }
        }
      }
    }
    return found;
  }, forbiddenPatterns);

  expect.soft(leaks, `${label}: zh-CN raw English enum leak(s):\n  - ${leaks.join("\n  - ")}`).toEqual([]);
}

function slugify(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 140) || "screenshot"
  );
}

/** Saves a stable evidence PNG and attaches it to the Playwright report. */
export async function attachScreenshot(
  page: Page,
  testInfo: TestInfo,
  name: string,
): Promise<void> {
  const file = path.join(
    SCREENSHOT_DIR,
    `${slugify(testInfo.project.name)}-${slugify(testInfo.titlePath.join("-"))}-${slugify(name)}.png`,
  );
  await mkdir(SCREENSHOT_DIR, { recursive: true });
  const body = await page.screenshot({ fullPage: false });
  await writeFile(file, body);
  await testInfo.attach(name, { body, contentType: "image/png" });
}
