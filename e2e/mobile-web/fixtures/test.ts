import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { test as base, expect } from "@playwright/test";
import { attachScreenshot } from "./app";
import {
  startDaemon,
  type Daemon,
  type SeededMatrix,
  type Workspace,
} from "./daemon";

/**
 * `daemon` is worker-scoped: one isolated Paseo daemon with the real plugin
 * server installed is reused by all tests on this worker, while every test
 * gets a fresh browser context (fresh approval prompt and fresh local state).
 * `seededMatrix` seeds workspace `orchestrator.teamConfig` metadata, active
 * L3/brief/L1 runs, an archived closed run, and structured logs once per worker.
 * `workspace` creates a disposable unseeded git-backed workspace per test.
 */
export const test = base.extend<
  { workspace: Workspace },
  { daemon: Daemon; seededMatrix: SeededMatrix }
>({
  daemon: [
    async ({}, use) => {
      const daemon = await startDaemon();
      try {
        await use(daemon);
      } finally {
        await daemon.stop();
      }
    },
    { scope: "worker" },
  ],
  seededMatrix: [
    async ({ daemon }, use) => {
      const matrix = await daemon.seedMatrix();
      await use(matrix);
    },
    { scope: "worker" },
  ],
  workspace: async ({ daemon }, use) => {
    const workspace = await daemon.createWorkspace();
    await use(workspace);
  },
});

export { expect };

test.afterEach(async ({ page, daemon }, testInfo) => {
  if (testInfo.status === testInfo.expectedStatus) return;

  try {
    await attachScreenshot(page, testInfo, "failure");
  } catch {
    // The page may already be closed during teardown failures.
  }

  try {
    const files = await readdir(daemon.home);
    const logName = files.includes("daemon.log")
      ? "daemon.log"
      : files
          .filter((file) => file.endsWith(".log"))
          .sort()
          .at(-1);
    if (logName) {
      const log = await readFile(path.join(daemon.home, logName), "utf8");
      const tail = log.split("\n").slice(-300).join("\n");
      await testInfo.attach("daemon-log-tail", {
        body: tail,
        contentType: "text/plain",
      });
    }
  } catch {
    // Missing daemon log should not mask the original test failure.
  }
});
