import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const LOCAL_BROWSERS = path.join(ROOT, ".browsers");
const ARTIFACTS = path.join(ROOT, ".artifacts");

// Direct `playwright test` runs also pick up the repo-local browser cache when present.
if (!process.env.PLAYWRIGHT_BROWSERS_PATH && existsSync(LOCAL_BROWSERS)) {
  process.env.PLAYWRIGHT_BROWSERS_PATH = LOCAL_BROWSERS;
}

export default defineConfig({
  testDir: "./tests",
  testMatch: "**/*.spec.ts",
  outputDir: path.join(ARTIFACTS, "test-results"),
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [
    ["list"],
    [
      "html",
      {
        outputFolder: path.join(ARTIFACTS, "html-report"),
        open: "never",
      },
    ],
  ],
  use: {
    browserName: "chromium",
    viewport: { width: 390, height: 844 },
    locale: "en-US",
    timezoneId: "UTC",
    actionTimeout: 10_000,
    navigationTimeout: 30_000,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "retain-on-failure",
    launchOptions: {
      args: ["--no-sandbox"],
    },
  },
  projects: [
    {
      name: "mobile-web-chromium-light",
      testIgnore: /(desktop-wave3|mobile-zh-wave3)\.spec\.ts/,
      use: { browserName: "chromium", colorScheme: "light" },
    },
    {
      name: "mobile-web-chromium-dark",
      testIgnore: /(desktop-wave3|mobile-zh-wave3)\.spec\.ts/,
      use: { browserName: "chromium", colorScheme: "dark" },
    },
    {
      name: "desktop-chromium-light",
      testMatch: /desktop-wave3\.spec\.ts/,
      use: {
        browserName: "chromium",
        viewport: { width: 1280, height: 800 },
        colorScheme: "light",
      },
    },
    {
      name: "mobile-web-chromium-zh",
      testMatch: /mobile-zh-wave3\.spec\.ts/,
      use: {
        browserName: "chromium",
        viewport: { width: 390, height: 844 },
        locale: "zh-CN",
        colorScheme: "light",
      },
    },
  ],
});
