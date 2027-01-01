import { execFile } from "node:child_process";
import type { Dirent, Stats } from "node:fs";
import * as fs from "node:fs/promises";
import { homedir } from "node:os";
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

interface MigrationContext {
  readonly dryRun: boolean;
  readonly logger?: Pick<OrchestratorLogger, "debug" | "info" | "warn" | "error">;
  readonly items: LegacyDirMigrationItem[];
  readonly skippedPaths: string[];
  readonly warnings: string[];
  readonly errors: string[];
  migrated: boolean;
}

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function expandHome(input: string, home: string): string {
  const trimmed = input.trim();
  if (trimmed === "~") return home;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(home, trimmed.slice(2));
  }
  return trimmed;
}

function createDefaultGitExec(): LegacyDirGitExec {
  return {
    run(cwd, args) {
      return new Promise((resolve) => {
        execFile(
          "git",
          [...args],
          { cwd, windowsHide: true, timeout: 30_000 },
          (error, stdout, stderr) => {
            if (!error) {
              resolve({
                exitCode: 0,
                stdout: String(stdout ?? ""),
                stderr: String(stderr ?? ""),
              });
              return;
            }
            const code = (error as { code?: unknown }).code;
            resolve({
              exitCode: typeof code === "number" ? code : 1,
              stdout: String(stdout ?? ""),
              stderr: String(stderr ?? error.message ?? ""),
            });
          },
        );
      });
    },
  };
}

function safeLog(
  ctx: MigrationContext,
  level: "debug" | "info" | "warn" | "error",
  event: string,
  message: string,
): void {
  try {
    const fields = { details: { event } };
    if (level === "debug") ctx.logger?.debug("legacy-dir-migration", event, message, fields);
    else if (level === "info") ctx.logger?.info("legacy-dir-migration", event, message, fields);
    else if (level === "warn") ctx.logger?.warn("legacy-dir-migration", event, message, fields);
    else ctx.logger?.error("legacy-dir-migration", event, message, fields);
  } catch {
    // Logging must never break migration.
  }
}

function recordItem(
  ctx: MigrationContext,
  scope: LegacyDirMigrationScope,
  sourcePath: string,
  targetPath: string,
  action: LegacyDirMigrationActionKind,
  detail?: string,
): void {
  const item: LegacyDirMigrationItem = detail
    ? { scope, sourcePath, targetPath, action, detail }
    : { scope, sourcePath, targetPath, action };
  ctx.items.push(item);
  if (action === "failed") {
    safeLog(ctx, "error", action, `${sourcePath} -> ${targetPath}${detail ? `: ${detail}` : ""}`);
  } else if (
    action === "skipped_exists" ||
    action === "skipped_active_worktree" ||
    action === "skipped_missing"
  ) {
    safeLog(ctx, "warn", action, `${sourcePath} -> ${targetPath}${detail ? `: ${detail}` : ""}`);
  } else {
    safeLog(ctx, "info", action, `${sourcePath} -> ${targetPath}${detail ? `: ${detail}` : ""}`);
  }
}

function recordSkipPath(ctx: MigrationContext, skippedPath: string): void {
  if (!ctx.skippedPaths.includes(skippedPath)) {
    ctx.skippedPaths.push(skippedPath);
  }
}

function recordWarning(ctx: MigrationContext, message: string): void {
  ctx.warnings.push(message);
  safeLog(ctx, "warn", "warning", message);
}

function recordError(
  ctx: MigrationContext,
  scope: LegacyDirMigrationScope,
  sourcePath: string,
  targetPath: string,
  error: unknown,
): void {
  const message = error instanceof Error ? error.message : String(error);
  ctx.errors.push(message);
  recordItem(ctx, scope, sourcePath, targetPath, "failed", message);
}

async function lstatSafe(targetPath: string): Promise<Stats | null> {
  try {
    return await fs.lstat(targetPath);
  } catch {
    return null;
  }
}

async function realpathSafe(targetPath: string): Promise<string | null> {
  try {
    return await fs.realpath(targetPath);
  } catch {
    return null;
  }
}

async function readdirSafe(dirPath: string): Promise<Dirent[]> {
  try {
    return await fs.readdir(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
}

async function isDirectoryNoLink(targetPath: string): Promise<boolean> {
  const stat = await lstatSafe(targetPath);
  return stat !== null && !stat.isSymbolicLink() && stat.isDirectory();
}

async function ensureDir(dirPath: string, ctx: MigrationContext): Promise<void> {
  if (ctx.dryRun) return;
  await fs.mkdir(dirPath, { recursive: true });
}

async function removePath(targetPath: string, ctx: MigrationContext): Promise<void> {
  if (ctx.dryRun) return;
  await fs.rm(targetPath, { recursive: true, force: true });
}

async function removeDirIfEmpty(
  dirPath: string,
  ctx: MigrationContext,
): Promise<boolean> {
  const entries = await readdirSafe(dirPath);
  if (entries.length > 0) return false;
  if (!ctx.dryRun) {
    try {
      await fs.rmdir(dirPath);
    } catch {
      return false;
    }
  }
  return true;
}

async function relocatePath(
  sourcePath: string,
  targetPath: string,
  ctx: MigrationContext,
): Promise<void> {
  if (ctx.dryRun) return;
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  try {
    await fs.rename(sourcePath, targetPath);
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code !== "EXDEV") throw error;
    await fs.cp(sourcePath, targetPath, {
      recursive: true,
      force: false,
      errorOnExist: true,
      dereference: false,
    });
    await fs.rm(sourcePath, { recursive: true, force: true });
  }
}

async function directoryContainsSocket(dirPath: string): Promise<boolean> {
  const entries = await readdirSafe(dirPath);
  for (const entry of entries) {
    const abs = path.join(dirPath, entry.name);
    const stat = await lstatSafe(abs);
    if (!stat) continue;
    if (stat.isSocket()) return true;
    if (!stat.isSymbolicLink() && stat.isDirectory()) {
      if (await directoryContainsSocket(abs)) return true;
    }
  }
  return false;
}

interface MergeChildrenOptions {
  /** Skip live sockets rather than moving them (global data dir). */
  readonly skipSockets: boolean;
  /**
   * When a destination entry already exists:
   * - false: keep canonical destination and leave the legacy duplicate untouched (`skipped_exists`).
   * - true: keep canonical destination and remove the legacy duplicate so legacy drains.
   */
  readonly removeConflictingLegacy: boolean;
}

async function mergeChildren(
  ctx: MigrationContext,
  scope: LegacyDirMigrationScope,
  sourceDir: string,
  targetDir: string,
  options: MergeChildrenOptions,
): Promise<void> {
  const entries = await readdirSafe(sourceDir);
  entries.sort((a, b) => compareLex(a.name, b.name));
  for (const entry of entries) {
    const sourcePath = path.join(sourceDir, entry.name);
    const targetPath = path.join(targetDir, entry.name);
    const sourceStat = await lstatSafe(sourcePath);
    if (!sourceStat) continue;
    if (sourceStat.isSymbolicLink()) {
      recordItem(ctx, scope, sourcePath, targetPath, "skipped_exists", "symbolic link left untouched");
      recordSkipPath(ctx, sourcePath);
      continue;
    }
    if (options.skipSockets && sourceStat.isSocket()) {
      recordItem(ctx, scope, sourcePath, targetPath, "skipped_exists", "active socket left untouched");
      recordSkipPath(ctx, sourcePath);
      continue;
    }
    const targetStat = await lstatSafe(targetPath);
    if (!targetStat) {
      await ensureDir(targetDir, ctx);
      await relocatePath(sourcePath, targetPath, ctx);
      if (!ctx.dryRun) ctx.migrated = true;
      recordItem(ctx, scope, sourcePath, targetPath, "moved");
      continue;
    }
    if (
      sourceStat.isDirectory() &&
      targetStat.isDirectory() &&
      !targetStat.isSymbolicLink()
    ) {
      await mergeChildren(ctx, scope, sourcePath, targetPath, options);
      const drained = await removeDirIfEmpty(sourcePath, ctx);
      if (drained) {
        recordItem(ctx, scope, sourcePath, targetPath, "merged", "merged non-conflicting children");
      }
      continue;
    }
    if (options.removeConflictingLegacy && !targetStat.isSymbolicLink()) {
      await removePath(sourcePath, ctx);
      if (!ctx.dryRun) ctx.migrated = true;
      recordItem(
        ctx,
        scope,
        sourcePath,
        targetPath,
        "skipped_exists",
        "canonical destination kept; removed legacy duplicate",
      );
    } else {
      recordItem(ctx, scope, sourcePath, targetPath, "skipped_exists", "canonical destination kept");
      recordSkipPath(ctx, sourcePath);
    }
  }
}

interface MigrateDirectoryOptions extends MergeChildrenOptions {
  readonly scope: LegacyDirMigrationScope;
  readonly legacyDir: string;
  readonly targetDir: string;
}

async function migrateDirectoryIntoTarget(
  ctx: MigrationContext,
  options: MigrateDirectoryOptions,
): Promise<void> {
  const { scope, legacyDir, targetDir } = options;
  const legacyStat = await lstatSafe(legacyDir);
  if (!legacyStat) {
    recordItem(ctx, scope, legacyDir, targetDir, "skipped_missing", "legacy directory not present");
    return;
  }
  if (legacyStat.isSymbolicLink() || !legacyStat.isDirectory()) {
    recordItem(ctx, scope, legacyDir, targetDir, "skipped_exists", "legacy path is not a regular directory");
    recordSkipPath(ctx, legacyDir);
    return;
  }
  if (path.resolve(legacyDir) === path.resolve(targetDir)) return;

  const targetStat = await lstatSafe(targetDir);
  if (!targetStat) {
    const hasSocket =
      options.skipSockets && (await directoryContainsSocket(legacyDir));
    if (!hasSocket) {
      await relocatePath(legacyDir, targetDir, ctx);
      if (!ctx.dryRun) ctx.migrated = true;
      recordItem(ctx, scope, legacyDir, targetDir, "moved");
      return;
    }
    await ensureDir(targetDir, ctx);
    await mergeChildren(ctx, scope, legacyDir, targetDir, options);
    await removeDirIfEmpty(legacyDir, ctx);
    recordItem(ctx, scope, legacyDir, targetDir, "merged", "sockets skipped during merge");
    return;
  }

  if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) {
    recordItem(ctx, scope, legacyDir, targetDir, "skipped_exists", "destination path exists and is not a directory");
    recordSkipPath(ctx, legacyDir);
    return;
  }

  await mergeChildren(ctx, scope, legacyDir, targetDir, options);
  await removeDirIfEmpty(legacyDir, ctx);
  recordItem(ctx, scope, legacyDir, targetDir, "merged");
}

async function collectActiveWorktreePaths(
  ctx: MigrationContext,
  repoRoot: string,
  options: LegacyDirMigrationOptions,
): Promise<string[]> {
  const raw: string[] = [];
  const provided = options.activeWorktreePaths;
  if (provided) {
    for (const entry of provided) {
      if (typeof entry === "string" && entry.trim().length > 0) {
        raw.push(entry.trim());
      }
    }
  }

  try {
    const gitExec = options.gitExec ?? createDefaultGitExec();
    const listed = await gitExec.run(repoRoot, ["worktree", "list", "--porcelain"]);
    if (listed.exitCode === 0) {
      for (const line of listed.stdout.split(/\r?\n/)) {
        const match = /^worktree\s+(.+)$/.exec(line.trim());
        if (match && match[1]) {
          raw.push(match[1].trim());
        }
      }
    } else {
      recordWarning(
        ctx,
        `git worktree list exited with ${listed.exitCode}; relying on supplied activeWorktreePaths only`,
      );
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    recordWarning(ctx, `git worktree list failed: ${message}`);
  }

  const normalized = new Set<string>();
  for (const candidate of raw) {
    const resolved = path.isAbsolute(candidate)
      ? path.resolve(candidate)
      : path.resolve(repoRoot, candidate);
    normalized.add(resolved);
    const real = await realpathSafe(resolved);
    if (real) normalized.add(path.resolve(real));
  }
  return [...normalized].sort(compareLex);
}

function pathRelatedToActive(
  candidatePath: string,
  activePaths: readonly string[],
): boolean {
  const normalizedCandidate = path.resolve(candidatePath);
  for (const active of activePaths) {
    if (normalizedCandidate === active) return true;
    const candidatePrefix = normalizedCandidate.endsWith(path.sep)
      ? normalizedCandidate
      : `${normalizedCandidate}${path.sep}`;
    const activePrefix = active.endsWith(path.sep) ? active : `${active}${path.sep}`;
    if (active.startsWith(candidatePrefix)) return true;
    if (normalizedCandidate.startsWith(activePrefix)) return true;
  }
  return false;
}

function repoEntryScope(entry: LegacyRepoMigrationEntry): LegacyDirMigrationScope {
  if (entry === "teams" || entry === "verify.yaml" || entry === "verify.yml") {
    return "repo_config";
  }
  if (entry === "skills") return "repo_skills";
  return "repo_runtime";
}

async function migrateRepoEntry(
  ctx: MigrationContext,
  scope: LegacyDirMigrationScope,
  sourcePath: string,
  targetPath: string,
): Promise<void> {
  const sourceStat = await lstatSafe(sourcePath);
  if (!sourceStat) return;
  if (sourceStat.isSymbolicLink()) {
    recordItem(ctx, scope, sourcePath, targetPath, "skipped_exists", "symbolic link left untouched");
    recordSkipPath(ctx, sourcePath);
    return;
  }
  const targetStat = await lstatSafe(targetPath);
  if (!targetStat) {
    await relocatePath(sourcePath, targetPath, ctx);
    if (!ctx.dryRun) ctx.migrated = true;
    recordItem(ctx, scope, sourcePath, targetPath, "moved");
    return;
  }
  if (
    sourceStat.isDirectory() &&
    targetStat.isDirectory() &&
    !targetStat.isSymbolicLink()
  ) {
    await mergeChildren(ctx, scope, sourcePath, targetPath, {
      skipSockets: false,
      removeConflictingLegacy: true,
    });
    await removeDirIfEmpty(sourcePath, ctx);
    recordItem(ctx, scope, sourcePath, targetPath, "merged");
    return;
  }
  if (!targetStat.isSymbolicLink()) {
    await removePath(sourcePath, ctx);
    if (!ctx.dryRun) ctx.migrated = true;
    recordItem(
      ctx,
      scope,
      sourcePath,
      targetPath,
      "skipped_exists",
      "canonical destination kept; removed legacy duplicate",
    );
  } else {
    recordItem(ctx, scope, sourcePath, targetPath, "skipped_exists", "canonical destination kept");
    recordSkipPath(ctx, sourcePath);
  }
}

async function migrateLegacyWorktrees(
  ctx: MigrationContext,
  repoRoot: string,
  legacyRoot: string,
  canonicalRoot: string,
  activePaths: readonly string[],
  gitExec: LegacyDirGitExec,
): Promise<void> {
  const scope: LegacyDirMigrationScope = "repo_runtime";
  const sourceWt = path.join(legacyRoot, "wt");
  const targetWt = path.join(canonicalRoot, "wt");
  const sourceStat = await lstatSafe(sourceWt);
  if (!sourceStat) return;
  if (sourceStat.isSymbolicLink() || !sourceStat.isDirectory()) {
    recordItem(ctx, scope, sourceWt, targetWt, "skipped_exists", "legacy wt is not a regular directory");
    recordSkipPath(ctx, sourceWt);
    return;
  }

  const entries = await readdirSafe(sourceWt);
  entries.sort((a, b) => compareLex(a.name, b.name));
  const movedPaths: string[] = [];
  const skippedActive: string[] = [];

  for (const entry of entries) {
    const sourcePath = path.join(sourceWt, entry.name);
    const targetPath = path.join(targetWt, entry.name);
    if (
      pathRelatedToActive(sourcePath, activePaths) ||
      (await pathRelatedToActiveReal(sourcePath, activePaths))
    ) {
      recordItem(
        ctx,
        scope,
        sourcePath,
        targetPath,
        "skipped_active_worktree",
        "active worktree must not be moved or removed",
      );
      recordSkipPath(ctx, sourcePath);
      skippedActive.push(sourcePath);
      continue;
    }
    const targetStat = await lstatSafe(targetPath);
    if (!targetStat) {
      await ensureDir(targetWt, ctx);
      await relocatePath(sourcePath, targetPath, ctx);
      if (!ctx.dryRun) ctx.migrated = true;
      recordItem(ctx, scope, sourcePath, targetPath, "moved");
      movedPaths.push(targetPath);
    } else {
      recordItem(ctx, scope, sourcePath, targetPath, "skipped_exists", "destination worktree already exists");
      recordSkipPath(ctx, sourcePath);
    }
  }

  if (movedPaths.length > 0) {
    if (!ctx.dryRun) {
      try {
        const repair = await gitExec.run(repoRoot, [
          "worktree",
          "repair",
          ...movedPaths,
        ]);
        if (repair.exitCode === 0) {
          recordItem(
            ctx,
            scope,
            sourceWt,
            targetWt,
            "repaired_worktrees",
            `repaired ${movedPaths.length} relocated worktree(s)`,
          );
        } else {
          recordWarning(
            ctx,
            `git worktree repair exited with ${repair.exitCode}: ${repair.stderr.trim()}`,
          );
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        recordWarning(ctx, `git worktree repair failed: ${message}`);
      }
    }
  }

  // Handle any inactive leftovers still sitting under the legacy wt directory:
  // try best-effort `git worktree remove --force`, then `git worktree prune`.
  const leftoverEntries = await readdirSafe(sourceWt);
  const inactiveLeftovers: string[] = [];
  for (const entry of leftoverEntries) {
    const abs = path.join(sourceWt, entry.name);
    if (
      pathRelatedToActive(abs, activePaths) ||
      (await pathRelatedToActiveReal(abs, activePaths))
    ) {
      continue;
    }
    inactiveLeftovers.push(abs);
  }
  if (inactiveLeftovers.length > 0 && !ctx.dryRun) {
    for (const leftover of inactiveLeftovers) {
      try {
        const removed = await gitExec.run(repoRoot, [
          "worktree",
          "remove",
          "--force",
          leftover,
        ]);
        if (removed.exitCode === 0) {
          if (!(await lstatSafe(leftover))) {
            ctx.migrated = true;
            recordItem(
              ctx,
              scope,
              leftover,
              path.join(targetWt, path.basename(leftover)),
              "moved",
              "removed inactive leftover worktree",
            );
          }
        } else {
          recordWarning(
            ctx,
            `git worktree remove --force skipped (${removed.exitCode}) for inactive leftover`,
          );
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        recordWarning(ctx, `git worktree remove failed: ${message}`);
      }
    }
    try {
      const pruned = await gitExec.run(repoRoot, ["worktree", "prune"]);
      if (pruned.exitCode !== 0) {
        recordWarning(ctx, `git worktree prune exited with ${pruned.exitCode}`);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      recordWarning(ctx, `git worktree prune failed: ${message}`);
    }
  }

  if (skippedActive.length > 0) {
    // Retain the legacy wt shell while an active worktree still lives inside it.
    return;
  }
  const drained = await removeDirIfEmpty(sourceWt, ctx);
  if (drained && movedPaths.length > 0) {
    recordItem(ctx, scope, sourceWt, targetWt, "merged", "legacy wt drained into canonical wt");
  }
}

async function pathRelatedToActiveReal(
  candidatePath: string,
  activePaths: readonly string[],
): Promise<boolean> {
  const realCandidate = await realpathSafe(candidatePath);
  if (!realCandidate) return false;
  return pathRelatedToActive(realCandidate, activePaths);
}

async function migrateGlobalConfig(
  ctx: MigrationContext,
  home: string,
  env: NodeJS.ProcessEnv,
  options: LegacyDirMigrationOptions,
): Promise<void> {
  const explicitOverride =
    options.configDir?.trim() || env.BATON_CONFIG_DIR?.trim() || "";
  const legacyInUse = Boolean(env.ORCH_CONFIG_DIR?.trim()) && !explicitOverride;
  if (legacyInUse) {
    safeLog(ctx, "info", "skipped_missing", "ORCH_CONFIG_DIR is still explicitly set; leaving legacy config untouched");
    return;
  }
  const targetDir = explicitOverride
    ? path.resolve(expandHome(explicitOverride, home))
    : path.resolve(path.join(home, CANONICAL_CONFIG_SUBDIR));
  const legacyDir = path.resolve(path.join(home, LEGACY_CONFIG_SUBDIR));
  await migrateDirectoryIntoTarget(ctx, {
    scope: "global_config",
    legacyDir,
    targetDir,
    skipSockets: false,
    removeConflictingLegacy: false,
  });
}

async function migrateGlobalData(
  ctx: MigrationContext,
  home: string,
  env: NodeJS.ProcessEnv,
  options: LegacyDirMigrationOptions,
): Promise<void> {
  const explicitOverride = options.dataDir?.trim() || "";
  const xdgDataHome = env.XDG_DATA_HOME?.trim();
  const targetDir = explicitOverride
    ? path.resolve(expandHome(explicitOverride, home))
    : xdgDataHome
      ? path.resolve(expandHome(xdgDataHome, home), "baton")
      : path.resolve(path.join(home, CANONICAL_DATA_SUBDIR));
  const legacyDir = path.resolve(path.join(home, LEGACY_DATA_SUBDIR));
  await migrateDirectoryIntoTarget(ctx, {
    scope: "global_data",
    legacyDir,
    targetDir,
    skipSockets: true,
    removeConflictingLegacy: false,
  });
}

async function migrateRepoDirectory(
  ctx: MigrationContext,
  repoRoot: string,
  options: LegacyDirMigrationOptions,
): Promise<void> {
  const legacyRoot = path.resolve(path.join(repoRoot, LEGACY_ORCHESTRATOR_DIR));
  const canonicalRoot = path.resolve(path.join(repoRoot, CANONICAL_BATON_DIR));
  const legacyStat = await lstatSafe(legacyRoot);
  if (!legacyStat) return;
  if (legacyStat.isSymbolicLink() || !legacyStat.isDirectory()) {
    recordItem(
      ctx,
      "repo_config",
      legacyRoot,
      canonicalRoot,
      "skipped_exists",
      "legacy workspace path is not a regular directory",
    );
    recordSkipPath(ctx, legacyRoot);
    return;
  }

  const activePaths = await collectActiveWorktreePaths(ctx, repoRoot, options);
  const gitExec = options.gitExec ?? createDefaultGitExec();

  for (const entry of LEGACY_REPO_MIGRATION_ENTRIES) {
    if (entry === "wt") continue;
    const scope = repoEntryScope(entry);
    const sourcePath = path.join(legacyRoot, entry);
    const targetPath = path.join(canonicalRoot, entry);
    try {
      const sourceStat = await lstatSafe(sourcePath);
      if (!sourceStat) continue;
      if (
        pathRelatedToActive(sourcePath, activePaths) ||
        (await pathRelatedToActiveReal(sourcePath, activePaths))
      ) {
        recordItem(
          ctx,
          scope,
          sourcePath,
          targetPath,
          "skipped_active_worktree",
          "path overlaps an active worktree",
        );
        recordSkipPath(ctx, sourcePath);
        continue;
      }
      await migrateRepoEntry(ctx, scope, sourcePath, targetPath);
    } catch (error) {
      recordError(ctx, scope, sourcePath, targetPath, error);
    }
  }

  try {
    await migrateLegacyWorktrees(
      ctx,
      repoRoot,
      legacyRoot,
      canonicalRoot,
      activePaths,
      gitExec,
    );
  } catch (error) {
    recordError(
      ctx,
      "repo_runtime",
      path.join(legacyRoot, "wt"),
      path.join(canonicalRoot, "wt"),
      error,
    );
  }

  try {
    if (!pathRelatedToActive(legacyRoot, activePaths)) {
      const entries = await readdirSafe(legacyRoot);
      if (
        entries.length === 0 ||
        entries.every((entry) => entry.name === "wt")
      ) {
        // Only remove when the directory is genuinely empty; nested active wt keeps it alive.
        await removeDirIfEmpty(legacyRoot, ctx);
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    recordWarning(ctx, `legacy workspace shell cleanup failed: ${message}`);
  }
}

/**
 * Idempotently migrate legacy `.orchestrator`, `~/.config/orchestrator`, and
 * `~/.local/share/orchestrator` directories into `.baton`, `~/.config/baton`,
 * and `~/.local/share/baton`.
 *
 * Fault-isolated: every filesystem/git error is captured, logged and reported
 * in `result.errors`; this function never throws or blocks host startup.
 */
export async function migrateLegacyOrchestratorDirs(
  options: LegacyDirMigrationOptions = {},
): Promise<LegacyDirMigrationResult> {
  const ctx: MigrationContext = {
    dryRun: options.dryRun === true,
    logger: options.logger,
    items: [],
    skippedPaths: [],
    warnings: [],
    errors: [],
    migrated: false,
  };
  const env = options.env ?? process.env;
  const home = options.homeDir?.trim()
    ? path.resolve(expandHome(options.homeDir.trim(), homedir()))
    : homedir();

  try {
    await migrateGlobalConfig(ctx, home, env, options);
  } catch (error) {
    recordError(
      ctx,
      "global_config",
      path.join(home, LEGACY_CONFIG_SUBDIR),
      path.join(home, CANONICAL_CONFIG_SUBDIR),
      error,
    );
  }

  try {
    await migrateGlobalData(ctx, home, env, options);
  } catch (error) {
    recordError(
      ctx,
      "global_data",
      path.join(home, LEGACY_DATA_SUBDIR),
      path.join(home, CANONICAL_DATA_SUBDIR),
      error,
    );
  }

  const repoRoot = options.repoRoot?.trim()
    ? path.resolve(expandHome(options.repoRoot.trim(), home))
    : "";
  if (repoRoot.length > 0) {
    try {
      await migrateRepoDirectory(ctx, repoRoot, options);
    } catch (error) {
      recordError(
        ctx,
        "repo_config",
        path.join(repoRoot, LEGACY_ORCHESTRATOR_DIR),
        path.join(repoRoot, CANONICAL_BATON_DIR),
        error,
      );
    }
  }

  return {
    ok: ctx.errors.length === 0,
    migrated: ctx.migrated,
    items: ctx.items,
    skippedPaths: ctx.skippedPaths,
    warnings: ctx.warnings,
    errors: ctx.errors,
  };
}
