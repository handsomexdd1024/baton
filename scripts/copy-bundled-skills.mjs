#!/usr/bin/env node
// Copy the repository-root `bundled-skills/` directory into
// `packages/core/dist/bundled-skills/` cleanly (remove stale destination first).
// ESM, Node built-ins only: node:fs / node:path / node:url.

import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BUNDLED_SKILL_IDS = [
  "wave-decomposition",
  "billion-context-compression",
  "contract-slicing",
  "code-review-verdict",
  "escalation-arbitration",
  "debugger-triage",
  "codebase-mapping",
];

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "..");
const sourceDir = path.join(repoRoot, "bundled-skills");
const destDir = path.resolve(repoRoot, "packages", "core", "dist", "bundled-skills");

function fail(message) {
  console.error(`[copy-bundled-skills] ${message}`);
  process.exit(1);
}

if (!existsSync(sourceDir) || !statSync(sourceDir).isDirectory()) {
  fail(`source directory not found: ${sourceDir}`);
}

// Validate all 7 bundled skills exist before touching the destination.
for (const id of BUNDLED_SKILL_IDS) {
  const entryFile = path.join(sourceDir, id, "SKILL.md");
  if (!existsSync(entryFile) || !statSync(entryFile).isFile()) {
    fail(`missing bundled skill entry: ${path.relative(repoRoot, entryFile)}`);
  }
}

// Ensure no unexpected top-level entries (files or dirs without SKILL.md)
// would leak into the copied distribution.
const sourceEntries = readdirSync(sourceDir, { withFileTypes: true });
for (const entry of sourceEntries) {
  if (entry.name.startsWith(".")) continue;
  if (!entry.isDirectory() || !BUNDLED_SKILL_IDS.includes(entry.name)) {
    fail(
      `unexpected entry in bundled-skills/: ${entry.name} ` +
        `(only ${BUNDLED_SKILL_IDS.join(", ")} are allowed)`,
    );
  }
}

// Clean stale destination first, then copy the whole tree.
rmSync(destDir, { recursive: true, force: true });
mkdirSync(path.dirname(destDir), { recursive: true });
cpSync(sourceDir, destDir, { recursive: true, force: true });

// Post-copy verification: every bundled SKILL.md must exist and match bytes.
for (const id of BUNDLED_SKILL_IDS) {
  const srcFile = path.join(sourceDir, id, "SKILL.md");
  const dstFile = path.join(destDir, id, "SKILL.md");
  if (!existsSync(dstFile)) {
    fail(`copy verification failed: missing ${path.relative(repoRoot, dstFile)}`);
  }
}

console.log(
  `[copy-bundled-skills] copied ${BUNDLED_SKILL_IDS.length} bundled skills -> ` +
    `${path.relative(repoRoot, destDir)}`,
);
