import path from "node:path";
import type { OrchestratorLogger } from "../logger.js";

/**
 * Single-file, high-cohesion, cleanly deletable legacy directory migration module.
 *
 * Consolidates legacy `.orchestrator` / `~/.config/orchestrator` directories into
 * `.baton` / `~/.config/baton` while strictly protecting active git worktrees and
 * existing `.baton` files. Designed so a future major release can delete this single
 * file and its startup callsite without touching core business logic.
 */

export const LEGACY_ORCHESTRATOR_DIR = ".orchestrator";
export const CANONICAL_BATON_DIR = ".baton";
export const LEGACY_CONFIG_SUBDIR = path.join(".config", "orchestrator");
export const CANONICAL_CONFIG_SUBDIR = path.join(".config", "baton");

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
  | "repo_runtime"
  | "repo_config";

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
  /** Repository root containing optional legacy `<repoRoot>/.orchestrator/`. */
  readonly repoRoot?: string;
  /**
   * Absolute paths of active git worktrees (e.g. live leases or `git worktree list`).
   * Any legacy worktree directory matching or enclosing an active worktree MUST NOT
   * be moved or removed.
   */
  readonly activeWorktreePaths?: readonly string[];
  /**
   * Optional injectable git executor for querying `git worktree list --porcelain`
   * and repairing moved inactive worktrees (`git worktree repair`).
   */
  readonly gitExec?: LegacyDirGitExec;
  /** Optional structured logger for migration telemetry and warnings. */
  readonly logger?: Pick<OrchestratorLogger, "debug" | "info" | "warn" | "error">;
  /** Optional environment overrides (e.g. `BATON_CONFIG_DIR`, `ORCH_CONFIG_DIR`). */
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
 * Idempotently migrate legacy `.orchestrator` / `~/.config/orchestrator` directories
 * into `.baton` / `~/.config/baton`.
 *
 * Phase 1 Code-as-Contract skeleton. Phase 2 implements:
 * 1. Global config dir migration (`<home>/.config/orchestrator` -> `<home>/.config/baton`)
 *    respecting explicit `BATON_CONFIG_DIR` / `ORCH_CONFIG_DIR` and never overwriting
 *    newer files already present under `.config/baton`.
 * 2. Repo-level migration (`<repoRoot>/.orchestrator/{runs,teams,verify.yaml,verify.yml,cache,wt}`
 *    -> `<repoRoot>/.baton/...`) with conflict-safe merge/move.
 * 3. Active worktree protection: consults `activeWorktreePaths` and `gitExec.run(repoRoot, ["worktree", "list", "--porcelain"])`
 *    to skip any active worktree path untouched (action: `"skipped_active_worktree"`).
 * 4. Best-effort `git worktree repair` via `gitExec` when inactive worktrees are relocated,
 *    plus cleanup of empty legacy directories after safe transfer.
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
