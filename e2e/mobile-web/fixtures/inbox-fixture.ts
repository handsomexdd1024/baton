import { build } from "esbuild";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "@playwright/test";

const FIXTURES_DIR = path.dirname(fileURLToPath(import.meta.url));
const MOBILE_WEB_DIR = path.resolve(FIXTURES_DIR, "..");
const MOBILE_NODE_MODULES = path.join(MOBILE_WEB_DIR, "node_modules");

export const INBOX_FIXTURE_ORIGIN = "http://inbox-fixture.local";
export const INBOX_FIXTURE_URL = `${INBOX_FIXTURE_ORIGIN}/inbox-fixture.html`;

let cachedHtml: string | null = null;

async function buildInboxFixtureHtml(): Promise<string> {
  if (cachedHtml !== null) return cachedHtml;
  const result = await build({
    absWorkingDir: MOBILE_WEB_DIR,
    entryPoints: [path.join(FIXTURES_DIR, "inbox-fixture-entry.ts")],
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    target: "es2022",
    jsx: "automatic",
    jsxImportSource: "react",
    define: {
      "process.env.NODE_ENV": '"development"',
    },
    alias: {
      react: path.join(MOBILE_NODE_MODULES, "react", "index.js"),
      "react/jsx-runtime": path.join(MOBILE_NODE_MODULES, "react", "jsx-runtime.js"),
      "react/jsx-dev-runtime": path.join(MOBILE_NODE_MODULES, "react", "jsx-dev-runtime.js"),
      "react-dom": path.join(MOBILE_NODE_MODULES, "react-dom", "index.js"),
      "react-dom/client": path.join(MOBILE_NODE_MODULES, "react-dom", "client.js"),
      "react-native": path.join(MOBILE_NODE_MODULES, "react-native-web", "dist", "index.js"),
      "@getpaseo/plugin/client": path.join(
        FIXTURES_DIR,
        "inbox-fixture-plugin-shim.ts",
      ),
      "@getpaseo/plugin/client/ui": path.join(
        FIXTURES_DIR,
        "inbox-fixture-plugin-ui-shim.ts",
      ),
    },
    logLevel: "silent",
  });
  const js = result.outputFiles[0]?.text;
  if (!js) throw new Error("inbox-fixture esbuild produced no JS output");
  const inlineScript = js.replace(/<\/script/gi, "<\\/script");
  cachedHtml = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>inbox-fixture — real InboxCard offline</title>
<style>
  *, *::before, *::after { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; background: #0b0d10; color: #f0f4f8; font-family: system-ui, -apple-system, sans-serif; }
  #root { width: 100%; max-width: 390px; margin: 0 auto; padding: 16px; }
</style>
</head>
<body>
<div id="root"></div>
<script>${inlineScript}</script>
</body>
</html>`;
  return cachedHtml;
}

/**
 * Serves the offline `inbox-fixture` page through a Playwright route (no HTTP
 * server, no Paseo server) and navigates to it. The page bundles the real
 * `InboxCard` / `InlineSharedNote` React components and mocks only
 * `useRpc(orch.note.read)`.
 */
export async function openInboxFixture(page: Page): Promise<void> {
  const html = await buildInboxFixtureHtml();
  await page.route(`${INBOX_FIXTURE_ORIGIN}/**`, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: html,
    });
  });
  await page.goto(INBOX_FIXTURE_URL, { waitUntil: "domcontentloaded" });
  await page.getByTestId("inbox-card").waitFor({ state: "visible", timeout: 15_000 });
}
