import path from "node:path";
import type { OrchestratorLogger } from "../logger.js";

/**
 * Single-file, high-cohesion, cleanly deletable legacy directory migration module.
 *
 * Consolidates legacy Orchestrator directories into canonical Baton directories:
 * - Global config: `~/.config/orchestrator` -> `~/.config/baton`
 * - Global data/IPC: `~/.local/share/orchestrator` -> `~/.local/share/baton`
 * - Repo-local: `<repoRoot>/.orchestrator/{teams,verify.yaml,verify.yml,runs,cache,skills,wt}`
 *   -> `<repoRoot>/.baton/...`
 *
 * Strictly protects active git worktrees and existing `.baton` / `~/.config/baton` /
 * `~/.local/share/baton` files. Designed so a future major release can delete this
 * single file and its startup callsite without touching core business logic.
 */

export const LEGACY_ORCHESTRATOR_DIR = ".orchestrator";
export const CANONICAL_BATON_DIR = ".baton";
export const LEGACY_CONFIG_SUBDIR = path.join(".config", "orchestrator");
export const CANONICAL_CONFIG_SUBDIR = path.join(".config", "baton");
export const LEGACY_DATA_SUBDIR = path.join(".local", "share", "orchestrator");
export const CANONICAL_DATA_SUBDIR = path.join(".local", "share", "baton");

/**
 * Repo-local entries under `<repoRoot>/.orchestrator` migrated into `<repoRoot>/.baton`.
 */
export const LEGACY_REPO_MIGRATION_ENTRIES = [
  "teams",
  "verify.yaml",
  "verify.yml",
  "runs",
  "cache",
  "skills",
  "wt",
] as const;
export type LegacyRepoMigrationEntry =
  (typeof LEGACY_REPO_MIGRATION_ENTRIES)[number];

/**
 * Minimal injectable git command runner structurally compatible with
 * `@baton/isolation`'s `GitExec`, avoiding a circular package dependency.
 */
export interface LegacyDirGitExec {
  run(
    cwd: string,
    args: readonly string[],
  ): Promise<{ exitCode: number; stdout: string; stderr: string }>;
}

export type LegacyDirMigrationScope =
  | "global_config"
  | "global_data"
  | "repo_config"
  | "repo_skills"
  | "repo_runtime";

export type LegacyDirMigrationActionKind =
  | "moved"
  | "merged"
  | "skipped_exists"
  | "skipped_active_worktree"
  | "skipped_missing"
  | "repaired_worktrees"
  | "failed";

export interface LegacyDirMigrationItem {
  readonly scope: LegacyDirMigrationScope;
  readonly sourcePath: string;
  readonly targetPath: string;
  readonly action: LegacyDirMigrationActionKind;
  readonly detail?: string;
}

export interface LegacyDirMigrationOptions {
  /** User home directory override for deterministic tests (defaults to `os.homedir()`). */
  readonly homeDir?: string;
  /** Optional explicit canonical global config target override (defaults to `<home>/.config/baton` or `BATON_CONFIG_DIR`). */
  readonly configDir?: string;
  /** Optional explicit canonical global data target override (defaults to `<home>/.local/share/baton` or `<XDG_DATA_HOME>/baton`). */
  readonly dataDir?: string;
  /** Repository root containing optional legacy `<repoRoot>/.orchestrator/`. */
  readonly repoRoot?: string;
  /**
   * Absolute paths of active git worktrees (e.g. live leases or `git worktree list`).
   * Accepts either `ReadonlySet<string>` or `readonly string[]`.
   * Any legacy worktree directory matching, enclosing, or inside an active worktree
   * MUST NOT be moved or removed.
   */
  readonly activeWorktreePaths?: ReadonlySet<string> | readonly string[];
  /**
   * Optional injectable git executor for querying `git worktree list --porcelain`
   * and repairing moved inactive worktrees (`git worktree repair`).
   */
  readonly gitExec?: LegacyDirGitExec;
  /** Optional structured logger for migration telemetry and warnings. */
  readonly logger?: Pick<OrchestratorLogger, "debug" | "info" | "warn" | "error">;
  /** Optional environment overrides (e.g. `BATON_CONFIG_DIR`, `ORCH_CONFIG_DIR`, `XDG_DATA_HOME`). */
  readonly env?: NodeJS.ProcessEnv;
  /** When true, evaluate migration actions without mutating disk. */
  readonly dryRun?: boolean;
}

export interface LegacyDirMigrationResult {
  /** True when no unrecoverable error occurred (skips and warnings still yield ok=true). */
  readonly ok: boolean;
  /** True when at least one path was moved, merged, or repaired. */
  readonly migrated: boolean;
  /** Structured per-path audit trail of all evaluated legacy entries. */
  readonly items: readonly LegacyDirMigrationItem[];
  /** Paths intentionally left untouched (e.g. active worktrees or destination conflicts). */
  readonly skippedPaths: readonly string[];
  /** Non-fatal warnings recorded during migration. */
  readonly warnings: readonly string[];
  /** Fault-isolated per-item error messages (never crashes host startup). */
  readonly errors: readonly string[];
}

/**
 * Idempotently migrate legacy `.orchestrator`, `~/.config/orchestrator`, and
 * `~/.local/share/orchestrator` directories into `.baton`, `~/.config/baton`,
 * and `~/.local/share/baton`.
 *
 * Phase 1 Code-as-Contract skeleton. Phase 2 implements:
 * 1. Global config dir migration (`<home>/.config/orchestrator` -> `<home>/.config/baton`)
 *    respecting explicit `configDir` / `BATON_CONFIG_DIR` / `ORCH_CONFIG_DIR` and never
 *    overwriting files already present under the canonical config dir (`scope: "global_config"`).
 * 2. Global data dir migration (`<home>/.local/share/orchestrator` -> `<home>/.local/share/baton`)
 *    respecting explicit `dataDir` / `XDG_DATA_HOME`, conflict-safe and skipping live sockets
 *    or existing destination entries (`scope: "global_data"`).
 * 3. Repo-level migration covering all `LEGACY_REPO_MIGRATION_ENTRIES`:
 *    `<repoRoot>/.orchestrator/{teams,verify.yaml,verify.yml,runs,cache,skills,wt}`
 *    -> `<repoRoot>/.baton/...` (`scope: "repo_config" | "repo_skills" | "repo_runtime"`)
 *    with conflict-safe merge/move.
 * 4. Active worktree protection: normalizes `activeWorktreePaths` (`ReadonlySet<string> | readonly string[]`)
 *    merged with `gitExec.run(repoRoot, ["worktree", "list", "--porcelain"])` to skip any
 *    matching/enclosing/nested active worktree untouched (action: `"skipped_active_worktree"`).
 * 5. Best-effort `git worktree repair` via `gitExec` when inactive worktrees are relocated,
 *    plus cleanup of empty legacy directories after safe transfer, honoring `dryRun`.
 */
export async function migrateLegacyOrchestratorDirs(
  _options: LegacyDirMigrationOptions = {},
): Promise<LegacyDirMigrationResult> {
  return {
    ok: true,
    migrated: false,
    items: [],
    skippedPaths: [],
    warnings: [],
    errors: [],
  };
}
