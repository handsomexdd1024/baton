import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  VerifyConfigSchema,
  type VerifyConfig,
  type VerifyConfigSource,
  type VerifySlotName,
} from "@baton/protocol";
import { parse as parseYaml } from "yaml";
import { BATON_DIR, LEGACY_DIR } from "./config-loader.js";

const VERIFY_CONFIG_CANDIDATES: ReadonlyArray<{
  relPath: string;
  source: Exclude<VerifyConfigSource, "auto-probe" | "none" | "invalid">;
}> = [
  { relPath: path.join(BATON_DIR, "verify.yaml"), source: "baton-yaml" },
  { relPath: path.join(BATON_DIR, "verify.yml"), source: "baton-yaml" },
  {
    relPath: path.join(LEGACY_DIR, "verify.yaml"),
    source: "orchestrator-yaml",
  },
  {
    relPath: path.join(LEGACY_DIR, "verify.yml"),
    source: "orchestrator-yaml",
  },
];

const MAX_COMMANDS_PER_SLOT = 8;

const FORBIDDEN_SHELL_META_RE = /`|(\$\()|;|&&|\|\||\||>|<|\n|\r|\0/;
const PATH_TRAVERSAL_RE = /(?:^|[\s/\\])\.\.(?:$|[\s/\\])/;
const INLINE_EXEC_FLAG_RE = /(?:^|\s)(?:-e|--eval|-c)(?:=|\s|$)/;

const ALLOWED_PROBED_COMMAND_PATTERNS: readonly RegExp[] = [
  // Node static templates
  /^(?:pnpm|yarn|npm) run (?:typecheck|lint|test:quiet|test:e2e|test:e2e-mobile)$/,
  /^(?:pnpm|yarn|npm) test$/,
  /^NO_COLOR=1 CI=true (?:pnpm exec|yarn|npx --no-install) vitest run --reporter=dot --silent=true$/,
  /^NO_COLOR=1 CI=true (?:pnpm exec|yarn|npx --no-install) jest --silent$/,
  // Python static templates
  /^mypy \.$/,
  /^ruff check \.$/,
  /^pytest -q$/,
  // Rust static templates
  /^cargo check --workspace$/,
  /^cargo clippy --all-targets -- -D warnings$/,
  /^cargo test --quiet$/,
  // Go static templates
  /^go vet \.\/\.\.\.$/,
  /^golangci-lint run$/,
  /^go test \.\/\.\.\.$/,
];

export interface LoadVerifyConfigOptions {
  /** Whether to run zero-subprocess static auto-probe when no verify.yaml exists. Default: true. */
  autoProbe?: boolean;
}

export interface LoadVerifyConfigResult {
  source: VerifyConfigSource;
  path: string | null;
  config: VerifyConfig | null;
  errors: string[];
  warnings: string[];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatIssues(
  issues: readonly { path: PropertyKey[]; message: string }[],
): string {
  return issues
    .map(
      (issue) =>
        `${issue.path.map(String).join(".") || "(root)"}: ${issue.message}`,
    )
    .join("; ");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function dedupeCap(commands: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of commands) {
    if (!validateProbedCommand(raw)) continue;
    if (seen.has(raw)) continue;
    seen.add(raw);
    out.push(raw);
    if (out.length >= MAX_COMMANDS_PER_SLOT) break;
  }
  return out;
}

/**
 * Validates that an auto-probed command matches the safe static template
 * whitelist and contains no shell metacharacters, path traversal, or inline
 * code execution flags (`-e`, `--eval`, `-c`).
 */
export function validateProbedCommand(cmd: string): boolean {
  if (typeof cmd !== "string") return false;
  if (cmd.length === 0 || cmd !== cmd.trim()) return false;
  if (FORBIDDEN_SHELL_META_RE.test(cmd)) return false;
  if (PATH_TRAVERSAL_RE.test(cmd)) return false;
  if (INLINE_EXEC_FLAG_RE.test(cmd)) return false;
  return ALLOWED_PROBED_COMMAND_PATTERNS.some((pattern) => pattern.test(cmd));
}

/**
 * Locate the first existing verify config file following fallback order:
 * `.baton/verify.yaml` -> `.baton/verify.yml` ->
 * `.orchestrator/verify.yaml` -> `.orchestrator/verify.yml`.
 */
export function resolveVerifyConfigPath(repoRoot: string): {
  path: string;
  relPath: string;
  source: Exclude<VerifyConfigSource, "auto-probe" | "none" | "invalid">;
} | null {
  for (const candidate of VERIFY_CONFIG_CANDIDATES) {
    const fullPath = path.join(repoRoot, candidate.relPath);
    if (existsSync(fullPath)) {
      return {
        path: fullPath,
        relPath: candidate.relPath.replaceAll("\\", "/"),
        source: candidate.source,
      };
    }
  }
  return null;
}

/**
 * Returns true if the given VerifyConfig declares at least one command in any
 * slot (`typecheck`, `lint`, `unit.fast`, `unit.full`, `unit.byPath`,
 * `e2e.full`, `e2e.byPath`).
 */
export function hasAnyVerifyCommands(
  config: VerifyConfig | null | undefined,
): boolean {
  if (!config) return false;
  const { slots } = config;
  if (slots.typecheck.length > 0 || slots.lint.length > 0) return true;
  if ((slots.unit.fast?.length ?? 0) > 0) return true;
  if ((slots.unit.full?.length ?? 0) > 0) return true;
  if (Object.values(slots.unit.byPath).some((list) => list.length > 0)) {
    return true;
  }
  if ((slots.e2e.full?.length ?? 0) > 0) return true;
  if (Object.values(slots.e2e.byPath).some((list) => list.length > 0)) {
    return true;
  }
  return false;
}

/**
 * Collect the deduplicated full-verification command set across all 4 slots
 * in deterministic slot order (`typecheck`, `lint`, `unit.full ?? unit.fast`,
 * `e2e.full`).
 */
export function collectRequiredVerifyCommands(
  config: VerifyConfig | null | undefined,
): string[] {
  if (!config) return [];
  const raw: string[] = [
    ...config.slots.typecheck,
    ...config.slots.lint,
    ...(config.slots.unit.full ?? config.slots.unit.fast ?? []),
    ...(config.slots.e2e.full ?? []),
  ];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const trimmed = item.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

async function readTextIfExists(filePath: string): Promise<string | null> {
  if (!existsSync(filePath)) return null;
  try {
    return await readFile(filePath, "utf8");
  } catch {
    return null;
  }
}

function hasOwnScriptKey(
  scripts: Record<string, unknown> | null,
  key: string,
): boolean {
  if (!scripts) return false;
  if (!Object.prototype.hasOwnProperty.call(scripts, key)) return false;
  const val = scripts[key];
  return typeof val === "string" && val.trim().length > 0;
}

function hasPackageDependency(
  pkg: Record<string, unknown>,
  depName: string,
): boolean {
  const sections = [
    "dependencies",
    "devDependencies",
    "peerDependencies",
    "optionalDependencies",
  ];
  for (const section of sections) {
    const deps = pkg[section];
    if (
      isPlainObject(deps) &&
      Object.prototype.hasOwnProperty.call(deps, depName)
    ) {
      return true;
    }
  }
  return false;
}

function detectNodePackageManager(repoRoot: string): {
  pm: "pnpm" | "yarn" | "npm";
  pmExec: "pnpm exec" | "yarn" | "npx --no-install";
} {
  if (existsSync(path.join(repoRoot, "pnpm-lock.yaml"))) {
    return { pm: "pnpm", pmExec: "pnpm exec" };
  }
  if (existsSync(path.join(repoRoot, "yarn.lock"))) {
    return { pm: "yarn", pmExec: "yarn" };
  }
  return { pm: "npm", pmExec: "npx --no-install" };
}

/**
 * Zero-subprocess static auto-probe for Node, Python, Rust, and Go repositories.
 * Reads only marker files and `package.json` key/dependency names; never spawns
 * commands and never copies or concatenates `package.json` `scripts.*` values.
 */
export async function probeRepoVerifyConfig(
  repoRoot: string,
): Promise<VerifyConfig | null> {
  const typecheck: string[] = [];
  const lint: string[] = [];
  const unit: string[] = [];
  const e2e: string[] = [];

  // 1. Node
  const packageJsonText = await readTextIfExists(
    path.join(repoRoot, "package.json"),
  );
  if (packageJsonText !== null) {
    try {
      const parsed: unknown = JSON.parse(packageJsonText);
      if (isPlainObject(parsed)) {
        const scripts = isPlainObject(parsed.scripts) ? parsed.scripts : null;
        const { pm, pmExec } = detectNodePackageManager(repoRoot);

        if (hasOwnScriptKey(scripts, "typecheck")) {
          typecheck.push(`${pm} run typecheck`);
        }
        if (hasOwnScriptKey(scripts, "lint")) {
          lint.push(`${pm} run lint`);
        }

        if (hasOwnScriptKey(scripts, "test:quiet")) {
          unit.push(`${pm} run test:quiet`);
        } else if (hasPackageDependency(parsed, "vitest")) {
          unit.push(
            `NO_COLOR=1 CI=true ${pmExec} vitest run --reporter=dot --silent=true`,
          );
        } else if (hasPackageDependency(parsed, "jest")) {
          unit.push(`NO_COLOR=1 CI=true ${pmExec} jest --silent`);
        } else if (hasOwnScriptKey(scripts, "test")) {
          unit.push(`${pm} test`);
        }

        if (hasOwnScriptKey(scripts, "test:e2e")) {
          e2e.push(`${pm} run test:e2e`);
        }
        if (hasOwnScriptKey(scripts, "test:e2e-mobile")) {
          e2e.push(`${pm} run test:e2e-mobile`);
        }
      }
    } catch {
      // Ignore malformed package.json during static auto-probe.
    }
  }

  // 2. Python
  const pythonFiles = await Promise.all([
    readTextIfExists(path.join(repoRoot, "pyproject.toml")),
    readTextIfExists(path.join(repoRoot, "setup.cfg")),
    readTextIfExists(path.join(repoRoot, "requirements.txt")),
  ]);
  const hasPython = pythonFiles.some((content) => content !== null);
  if (hasPython) {
    const combinedPython = pythonFiles
      .filter((content): content is string => content !== null)
      .join("\n");
    if (/\[tool\.mypy\]|\[mypy\]|\bmypy\b/i.test(combinedPython)) {
      typecheck.push("mypy .");
    }
    if (/\[tool\.ruff\]|\[ruff\]|\bruff\b/i.test(combinedPython)) {
      lint.push("ruff check .");
    }
    if (
      /\[tool\.pytest|\bpytest\b/i.test(combinedPython) ||
      existsSync(path.join(repoRoot, "tests"))
    ) {
      unit.push("pytest -q");
    }
  }

  // 3. Rust
  const cargoTomlText = await readTextIfExists(
    path.join(repoRoot, "Cargo.toml"),
  );
  if (cargoTomlText !== null) {
    typecheck.push("cargo check --workspace");
    const hasRustLintConfig =
      /\bclippy\b|\brustfmt\b/i.test(cargoTomlText) ||
      existsSync(path.join(repoRoot, "clippy.toml")) ||
      existsSync(path.join(repoRoot, ".clippy.toml")) ||
      existsSync(path.join(repoRoot, "rustfmt.toml")) ||
      existsSync(path.join(repoRoot, ".rustfmt.toml"));
    if (hasRustLintConfig) {
      lint.push("cargo clippy --all-targets -- -D warnings");
    }
    unit.push("cargo test --quiet");
  }

  // 4. Go
  if (existsSync(path.join(repoRoot, "go.mod"))) {
    typecheck.push("go vet ./...");
    if (
      existsSync(path.join(repoRoot, ".golangci.yml")) ||
      existsSync(path.join(repoRoot, ".golangci.yaml"))
    ) {
      lint.push("golangci-lint run");
    }
    unit.push("go test ./...");
  }

  const safeTypecheck = dedupeCap(typecheck);
  const safeLint = dedupeCap(lint);
  const safeUnit = dedupeCap(unit);
  const safeE2e = dedupeCap(e2e);

  if (
    safeTypecheck.length === 0 &&
    safeLint.length === 0 &&
    safeUnit.length === 0 &&
    safeE2e.length === 0
  ) {
    return null;
  }

  const candidate = {
    version: 1 as const,
    slots: {
      typecheck: safeTypecheck,
      lint: safeLint,
      unit: {
        ...(safeUnit.length > 0 ? { fast: safeUnit, full: [...safeUnit] } : {}),
        byPath: {},
      },
      e2e: {
        ...(safeE2e.length > 0 ? { full: safeE2e } : {}),
        byPath: {},
      },
    },
  };

  const parsed = VerifyConfigSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

/**
 * Load `.baton/verify.{yaml,yml}` (falling back to `.orchestrator/verify.{yaml,yml}`),
 * or run zero-subprocess static auto-probe when absent. Invalid YAML/Schema
 * degrades safely to `{ source: "invalid", config: null, errors }`.
 */
export async function loadVerifyConfig(
  repoRoot: string,
  options: LoadVerifyConfigOptions = {},
): Promise<LoadVerifyConfigResult> {
  const located = resolveVerifyConfigPath(repoRoot);
  if (located !== null) {
    try {
      const text = await readFile(located.path, "utf8");
      const raw: unknown = parseYaml(text);
      const parsed = VerifyConfigSchema.safeParse(raw);
      if (!parsed.success) {
        return {
          source: "invalid",
          path: located.path,
          config: null,
          errors: [`${located.relPath}: ${formatIssues(parsed.error.issues)}`],
          warnings: [],
        };
      }
      return {
        source: located.source,
        path: located.path,
        config: parsed.data,
        errors: [],
        warnings: [],
      };
    } catch (error) {
      return {
        source: "invalid",
        path: located.path,
        config: null,
        errors: [`${located.relPath}: ${errorMessage(error)}`],
        warnings: [],
      };
    }
  }

  if (options.autoProbe !== false) {
    const probed = await probeRepoVerifyConfig(repoRoot);
    if (probed !== null) {
      return {
        source: "auto-probe",
        path: null,
        config: probed,
        errors: [],
        warnings: [],
      };
    }
  }

  return {
    source: "none",
    path: null,
    config: null,
    errors: [],
    warnings: [],
  };
}

/** Extract configured slot names that contain at least one command. */
export function listPopulatedVerifySlots(
  config: VerifyConfig | null | undefined,
): VerifySlotName[] {
  if (!config) return [];
  const populated: VerifySlotName[] = [];
  if (config.slots.typecheck.length > 0) populated.push("typecheck");
  if (config.slots.lint.length > 0) populated.push("lint");
  if (
    (config.slots.unit.fast?.length ?? 0) > 0 ||
    (config.slots.unit.full?.length ?? 0) > 0 ||
    Object.values(config.slots.unit.byPath).some((list) => list.length > 0)
  ) {
    populated.push("unit");
  }
  if (
    (config.slots.e2e.full?.length ?? 0) > 0 ||
    Object.values(config.slots.e2e.byPath).some((list) => list.length > 0)
  ) {
    populated.push("e2e");
  }
  return populated;
}
