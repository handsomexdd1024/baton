#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LOCAL_BROWSERS = path.join(ROOT, ".browsers");
const CLI = path.join(ROOT, "node_modules", "@playwright", "test", "cli.js");

const env = { ...process.env };
if (!env.PLAYWRIGHT_BROWSERS_PATH && existsSync(LOCAL_BROWSERS)) {
  env.PLAYWRIGHT_BROWSERS_PATH = LOCAL_BROWSERS;
}

const rawArgs = process.argv.slice(2);
// pnpm forwards a literal `--` separator in `pnpm test:e2e-mobile -- --project=...`.
const args =
  rawArgs[0] === "test" && rawArgs[1] === "--"
    ? [rawArgs[0], ...rawArgs.slice(2)]
    : rawArgs;

const result = spawnSync(process.execPath, [CLI, ...args], {
  cwd: ROOT,
  env,
  stdio: "inherit",
});
process.exit(result.status ?? 1);
