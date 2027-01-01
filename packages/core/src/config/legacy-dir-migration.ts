import { execFile } from "node:child_process";
import type { Dirent, Stats } from "node:fs";
import * as fs from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { OrchestratorLogger } from "../logger.js";
import { resolveConfigDir } from "../store/config-loader.js";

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

function removeSkipPath(ctx: MigrationContext, skippedPath: string): void {
  const index = ctx.skippedPaths.indexOf(skippedPath);
  if (index >= 0) ctx.skippedPaths.splice(index, 1);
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

interface ActiveWorktreeCollection {
  readonly paths: readonly string[];
  /** True only when `git worktree list --porcelain` succeeded and returned at least one worktree. */
  readonly gitListReliable: boolean;
}

function isSameOrAncestorPath(ancestorPath: string, descendantPath: string): boolean {
  const ancestor = path.resolve(ancestorPath);
  const descendant = path.resolve(descendantPath);
  if (ancestor === descendant) return true;
  const prefix = ancestor.endsWith(path.sep) ? ancestor : `${ancestor}${path.sep}`;
  return descendant.startsWith(prefix);
}

async function pathContainsRepoRoot(
  candidatePath: string,
  repoRoot: string,
  repoReal: string,
): Promise<boolean> {
  const resolved = path.resolve(candidatePath);
  if (
    isSameOrAncestorPath(resolved, repoRoot) ||
    isSameOrAncestorPath(resolved, repoReal)
  ) {
    return true;
  }
  const real = await realpathSafe(resolved);
  if (
    real &&
    (isSameOrAncestorPath(real, repoRoot) ||
      isSameOrAncestorPath(real, repoReal))
  ) {
    return true;
  }
  return false;
}

async function addNormalizedPathVariants(
  target: Set<string>,
  candidate: string,
  baseDir: string,
): Promise<void> {
  const resolved = path.isAbsolute(candidate)
    ? path.resolve(candidate)
    : path.resolve(baseDir, candidate);
  target.add(resolved);
  const real = await realpathSafe(resolved);
  if (real) target.add(path.resolve(real));
}

async function collectActiveWorktreePaths(
  ctx: MigrationContext,
  repoRoot: string,
  options: LegacyDirMigrationOptions,
): Promise<ActiveWorktreeCollection> {
  const normalized = new Set<string>();
  const repoResolved = path.resolve(repoRoot);
  const repoReal = (await realpathSafe(repoResolved)) ?? repoResolved;

  // Explicitly supplied active worktree paths are always honored.
  const provided = options.activeWorktreePaths;
  if (provided) {
    for (const entry of provided) {
      if (typeof entry === "string" && entry.trim().length > 0) {
        await addNormalizedPathVariants(normalized, entry.trim(), repoResolved);
      }
    }
  }

  // Protect the process cwd when it lives inside the repo (e.g. a member running
  // inside a legacy/canonical worktree), but never let the repo root or one of its
  // ancestors block migrating the repo's own `.orchestrator` entries.
  const cwd = path.resolve(process.cwd());
  if (
    !isSameOrAncestorPath(cwd, repoResolved) &&
    !isSameOrAncestorPath(cwd, repoReal)
  ) {
    await addNormalizedPathVariants(normalized, cwd, repoResolved);
  }

  let gitListReliable = false;
  try {
    const gitExec = options.gitExec ?? createDefaultGitExec();
    const listed = await gitExec.run(repoRoot, ["worktree", "list", "--porcelain"]);
    if (listed.exitCode === 0) {
      const listedPaths: string[] = [];
      for (const line of listed.stdout.split(/\r?\n/)) {
        const match = /^worktree\s+(.+)$/.exec(line.trim());
        if (match && match[1]) {
          listedPaths.push(match[1].trim());
        }
      }
      if (listedPaths.length > 0) {
        gitListReliable = true;
        for (const listedPath of listedPaths) {
          // `git worktree list` always includes the main/current worktree that
          // contains repoRoot; that ancestor must not block migrating legacy
          // entries nested inside the repo itself. Other listed worktrees are
          // real active-worktree protection candidates.
          const resolvedListed = path.isAbsolute(listedPath)
            ? path.resolve(listedPath)
            : path.resolve(repoRoot, listedPath);
          if (await pathContainsRepoRoot(resolvedListed, repoResolved, repoReal)) {
            continue;
          }
          await addNormalizedPathVariants(normalized, listedPath, repoRoot);
        }
      } else {
        recordWarning(
          ctx,
          "git worktree list returned no worktrees; legacy worktrees will be left untouched",
        );
      }
    } else {
      recordWarning(
        ctx,
        `git worktree list exited with ${listed.exitCode}; legacy worktrees will be left untouched (fail-closed)`,
      );
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    recordWarning(
      ctx,
      `git worktree list failed: ${message}; legacy worktrees will be left untouched (fail-closed)`,
    );
  }

  return {
    paths: [...normalized].sort(compareLex),
    gitListReliable,
  };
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
  gitListReliable: boolean,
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

  // Fail closed whenever active worktree state cannot be reliably confirmed:
  // never move or remove anything under legacy `wt` on an incomplete git list.
  if (!gitListReliable) {
    recordWarning(
      ctx,
      "git worktree list could not reliably confirm active worktrees; legacy wt left untouched (fail-closed)",
    );
    recordItem(
      ctx,
      scope,
      sourceWt,
      targetWt,
      "skipped_active_worktree",
      "active worktree state could not be confirmed; legacy wt left untouched",
    );
    recordSkipPath(ctx, sourceWt);
    return;
  }

  const entries = await readdirSafe(sourceWt);
  entries.sort((a, b) => compareLex(a.name, b.name));
  const movedPaths: string[] = [];
  const skippedActive: string[] = [];
  const trackedSourcePaths = new Set<string>();
  const trackedTargetPaths = new Set<string>();
  const isPathActive = async (candidatePath: string): Promise<boolean> =>
    pathRelatedToActive(candidatePath, activePaths) ||
    (await pathRelatedToActiveReal(candidatePath, activePaths));

  for (const entry of entries) {
    const sourcePath = path.resolve(path.join(sourceWt, entry.name));
    const targetPath = path.resolve(path.join(targetWt, entry.name));
    try {
      const sourceActive = await isPathActive(sourcePath);
      const targetActive = await isPathActive(targetPath);
      if (sourceActive || targetActive) {
        recordItem(
          ctx,
          scope,
          sourcePath,
          targetPath,
          "skipped_active_worktree",
          sourceActive
            ? "active worktree must not be moved or removed"
            : "destination overlaps an active worktree; left untouched",
        );
        recordSkipPath(ctx, sourcePath);
        skippedActive.push(sourcePath);
        continue;
      }
      const targetStat = await lstatSafe(targetPath);
      if (!targetStat) {
        // Track the exact source/target pair for this run before any filesystem
        // mutation; cleanup must never touch either side of a relocated worktree.
        trackedSourcePaths.add(sourcePath);
        trackedTargetPaths.add(targetPath);
        await ensureDir(targetWt, ctx);
        await relocatePath(sourcePath, targetPath, ctx);
        if (!ctx.dryRun) ctx.migrated = true;
        recordItem(ctx, scope, sourcePath, targetPath, "moved");
        movedPaths.push(targetPath);
      } else {
        recordItem(ctx, scope, sourcePath, targetPath, "skipped_exists", "destination worktree already exists");
        recordSkipPath(ctx, sourcePath);
      }
    } catch (error) {
      recordError(ctx, scope, sourcePath, targetPath, error);
    }
  }

  if (movedPaths.length > 0 && !ctx.dryRun) {
    const repairTargets: string[] = [];
    for (const targetPath of movedPaths) {
      if (await lstatSafe(targetPath)) repairTargets.push(targetPath);
    }
    if (repairTargets.length > 0) {
      try {
        const repair = await gitExec.run(repoRoot, [
          "worktree",
          "repair",
          ...repairTargets,
        ]);
        if (repair.exitCode === 0) {
          recordItem(
            ctx,
            scope,
            sourceWt,
            targetWt,
            "repaired_worktrees",
            `repaired ${repairTargets.length} relocated worktree(s)`,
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

  // Cleanup is deliberately narrow: only inactive, proven target-conflict leftovers
  // that are neither relocated this run nor related to any active worktree may be
  // removed. Never invoke `git worktree remove --force`; prune stale metadata after
  // filesystem cleanup instead.
  if (!ctx.dryRun) {
    const leftoverEntries = await readdirSafe(sourceWt);
    const removableLeftovers: Array<{ leftover: string; targetPath: string }> = [];
    for (const entry of leftoverEntries) {
      const leftover = path.resolve(path.join(sourceWt, entry.name));
      const targetPath = path.resolve(path.join(targetWt, entry.name));
      if (trackedSourcePaths.has(leftover) || trackedTargetPaths.has(targetPath)) {
        continue;
      }
      if ((await isPathActive(leftover)) || (await isPathActive(targetPath))) {
        recordSkipPath(ctx, leftover);
        continue;
      }
      const targetStat = await lstatSafe(targetPath);
      if (!targetStat) {
        recordWarning(
          ctx,
          "legacy wt leftover has no canonical target counterpart and was left untouched",
        );
        recordSkipPath(ctx, leftover);
        continue;
      }
      const leftoverStat = await lstatSafe(leftover);
      if (!leftoverStat) continue;
      if (leftoverStat.isSymbolicLink()) {
        recordWarning(ctx, "legacy wt symbolic-link leftover was left untouched");
        recordSkipPath(ctx, leftover);
        continue;
      }
      removableLeftovers.push({ leftover, targetPath });
    }

    for (const { leftover, targetPath } of removableLeftovers) {
      try {
        await removePath(leftover, ctx);
        if (!(await lstatSafe(leftover))) {
          ctx.migrated = true;
          removeSkipPath(ctx, leftover);
          recordItem(
            ctx,
            scope,
            leftover,
            targetPath,
            "moved",
            "removed inactive leftover with existing canonical target",
          );
        } else {
          recordWarning(
            ctx,
            "inactive legacy wt leftover could not be removed; left untouched",
          );
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        recordWarning(ctx, `inactive legacy wt leftover cleanup failed: ${message}`);
      }
    }

    if (removableLeftovers.length > 0) {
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
  const configDirOverride = options.configDir?.trim();
  const batonConfigOverride = env.BATON_CONFIG_DIR?.trim();
  const orchConfigOverride = env.ORCH_CONFIG_DIR?.trim();
  if (configDirOverride || batonConfigOverride || orchConfigOverride) {
    // Any explicit configuration override means the automatic default migration
    // must stop: the caller owns the target and legacy config stays untouched.
    safeLog(
      ctx,
      "info",
      "skipped_missing",
      "explicit config directory override is set; leaving legacy config untouched",
    );
    return;
  }
  const targetDir = resolveConfigDir({ env, homeDir: home });
  // Keep the legacy sibling aligned with the same resolver as the canonical target
  // (currently `<home>/.config/baton`; if the product later adopts XDG_CONFIG_HOME
  // both sides move together and migration never writes to an unread location).
  const targetBase =
    path.basename(targetDir) === "baton"
      ? path.dirname(targetDir)
      : path.resolve(path.join(home, ".config"));
  const legacyDir = path.resolve(path.join(targetBase, "orchestrator"));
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

  const activeInfo = await collectActiveWorktreePaths(ctx, repoRoot, options);
  const activePaths = activeInfo.paths;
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
      activeInfo.gitListReliable,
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
