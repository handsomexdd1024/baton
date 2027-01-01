import { promises as fs } from "node:fs";
import type { Dirent } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import type { MergeStrategy, TaskContract, TaskIsolation } from "@baton/protocol";
import type { ExecResult, GitExec } from "./git.js";

export interface ProvisionedWorkspace {
  isolation: TaskIsolation;
  worktreePath: string | null;
  branchName: string | null;
  baseCommit: string | null;
  env: Record<string, string>;
  /**
   * Dirty-file fingerprint snapshot captured when the workspace shares the
   * main repo root (`read-only` / `shared-soft`). Keys are repo-relative POSIX
   * paths; values are lowercase content sha256 hex digests, or
   * `BASELINE_DELETED_MARKER` when the path is deleted in the working tree.
   * Used by KernelVerifier to filter out pre-existing dirt and only judge net
   * changes made after provisioning.
   */
  baselineDirty?: Record<string, string>;
  /** Lightweight rollback anchor ref written before taking over an existing worktree. */
  rollbackRef?: string;
  /** Stale `.lock` files removed from the worktree gitdir during takeover. */
  cleanedLocks?: string[];
}

export interface ProvisionWorkspaceOptions {
  /**
   * Task-family lineage root key used to index the physical worktree directory
   * (`.baton/wt/<runId>/<lineageKey>`) and working branch
   * (`orch/<runId>/<lineageKey>`). Defaults to `task.rootTaskId ?? task.id`.
   */
  lineageKey?: string;
  /**
   * Lease epoch of the new attempt taking over an existing worktree. When set,
   * writes `refs/orch/<runId>/<lineageKey>/attempt-<leaseEpoch>` pointing to
   * the pre-takeover commit before handing the worktree to the new attempt.
   */
  leaseEpoch?: number;
  /**
   * Minimum age (in milliseconds) a `*.lock` file inside the verified worktree
   * gitdir must reach before takeover cleanup removes it. Prevents deleting
   * active locks held by in-flight git processes. Defaults to 10,000ms.
   */
  staleLockAgeMs?: number;
  /** Preserve a rebase paused for this exact branch/task; never trust arbitrary dirty detaches. */
  preserveInProgressIntegration?: boolean;
}

const ORCH_DIR = ".orchestrator";
const BATON_DIR = ".baton";

export const HARD_BLOCKED_SECRET_GLOBS: readonly string[] = [
  ".env",
  ".env.*",
  "**/*.pem",
  "**/*.key",
  "**/*.p12",
  "**/*id_rsa*",
  ".orchestrator/**",
  ".baton/**",
  ".git/**",
];

/**
 * Non-secret, trackable repository config paths inside `.baton/` and
 * `.orchestrator/` that are exempted from the blanket directory block so
 * pre-existing dirt or explicit config edits are not misclassified as secrets.
 * Actual secrets (`.env`, `*.key`, `*.pem`, `*.p12`, `*id_rsa*`) and runtime
 * state (`.baton/wt/**`, `.baton/runs/**`, `.orchestrator/wt/**`, etc.) remain
 * hard-blocked.
 */
export const TRACKABLE_CONFIG_ALLOWLIST_GLOBS: readonly string[] = [
  ".baton/verify.yaml",
  ".baton/verify.yml",
  ".baton/teams/**",
  ".baton/skills/**",
  ".orchestrator/verify.yaml",
  ".orchestrator/verify.yml",
  ".orchestrator/teams/**",
];

export function normalizePath(raw: string): string {
  return raw
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\.\//, "")
    .replace(/\/+$/, "");
}

export function hasWildcard(pattern: string): boolean {
  return /[*?[\]]/.test(pattern);
}

function escapeRegExpChar(ch: string): string {
  return /[.+^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
}

function globToRegExp(rawPattern: string): RegExp {
  const pattern = normalizePath(rawPattern);
  if (!hasWildcard(pattern)) {
    const escaped = pattern.split("").map(escapeRegExpChar).join("");
    return new RegExp(`^${escaped}(?:/.*)?$`);
  }

  let regex = "^";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          regex += "(?:.*/)?";
          i += 2;
        } else {
          regex += ".*";
          i += 1;
        }
      } else {
        regex += "[^/]*";
      }
    } else if (ch === "?") {
      regex += "[^/]";
    } else {
      regex += escapeRegExpChar(ch);
    }
  }
  regex += "$";
  return new RegExp(regex);
}

export function matchesGlob(filePath: string, rawPattern: string): boolean {
  const p = normalizePath(filePath);
  const pat = normalizePath(rawPattern);
  if (p.length === 0 || pat.length === 0) return false;
  return globToRegExp(pat).test(p);
}

export function matchesSecretGlob(filePath: string, rawPattern: string): boolean {
  if (matchesGlob(filePath, rawPattern)) return true;
  const pat = normalizePath(rawPattern);
  // Bare secret patterns like ".env" or ".env.*" also block nested occurrences.
  if (!pat.includes("/")) {
    const base = path.posix.basename(normalizePath(filePath));
    if (matchesGlob(base, pat)) return true;
  }
  return false;
}

export function isTrackableConfigAllowlistPath(rawPath: string): boolean {
  const p = normalizePath(rawPath);
  if (p.length === 0) return false;
  return TRACKABLE_CONFIG_ALLOWLIST_GLOBS.some((glob) =>
    matchesSecretGlob(p, glob),
  );
}

export function isHardBlockedSecretPath(rawPath: string): boolean {
  const p = normalizePath(rawPath);
  if (p.length === 0) return false;
  const isAllowlistedConfig = isTrackableConfigAllowlistPath(p);
  return HARD_BLOCKED_SECRET_GLOBS.some((glob) => {
    if (isAllowlistedConfig && (glob === ".baton/**" || glob === ".orchestrator/**")) {
      return false;
    }
    return matchesSecretGlob(p, glob);
  });
}

/** Default minimum age (ms) for removing residual `*.lock` files during takeover. */
export const DEFAULT_STALE_LOCK_AGE_MS = 10_000;

/** Marker stored in `baselineDirty` for dirty paths deleted at baseline. */
export const BASELINE_DELETED_MARKER = "deleted";

function isMissing(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function assertSafeSegment(value: string, label: string): void {
  if (
    !value ||
    value.trim().length === 0 ||
    value === "@" ||
    value.startsWith(".") ||
    value.endsWith(".") ||
    value.endsWith(".lock") ||
    value.includes("..") ||
    value.includes("@{") ||
    // eslint-disable-next-line no-control-regex
    /[\x00-\x1f\x7f /\\~^:?*[]/.test(value)
  ) {
    throw new Error(`Invalid ${label}: ${JSON.stringify(value)}`);
  }
}

function assertSafeTaskKey(value: string, label: string): void {
  assertSafeSegment(value, label);
  if (value === "main") {
    throw new Error(`Invalid ${label}: reserved name "main"`);
  }
}

function assertSafeStaleLockAgeMs(staleLockAgeMs: number): void {
  if (!Number.isFinite(staleLockAgeMs) || staleLockAgeMs < 0) {
    throw new Error(`Invalid staleLockAgeMs: ${JSON.stringify(staleLockAgeMs)}`);
  }
}

function assertSafeLeaseEpoch(leaseEpoch: number): void {
  if (!Number.isInteger(leaseEpoch) || leaseEpoch < 0) {
    throw new Error(`Invalid leaseEpoch: ${JSON.stringify(leaseEpoch)}`);
  }
}

function readOptionalRootTaskId(task: TaskContract): string | undefined {
  const raw = (task as TaskContract & { rootTaskId?: unknown }).rootTaskId;
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

async function entriesOf(target: string): Promise<Dirent[]> {
  return await fs.readdir(target, { withFileTypes: true }).catch((err) => {
    if (isMissing(err)) return [] as Dirent[];
    throw err;
  });
}

function normalizeRepoRelative(raw: string): string {
  return raw.replaceAll("\\", "/").replace(/^\.\//, "");
}

function isOrchestratorInternal(rel: string): boolean {
  const norm = normalizePath(rel);
  if (
    norm === ORCH_DIR ||
    norm.startsWith(`${ORCH_DIR}/`) ||
    norm === BATON_DIR ||
    norm.startsWith(`${BATON_DIR}/`)
  ) {
    // Allowlisted non-secret trackable configs (e.g. .baton/verify.yaml, .baton/teams/**)
    // must be fingerprinted into baselineDirty so shared-soft verification ignores untouched
    // pre-existing dirt and detects unintended edits.
    if (isTrackableConfigAllowlistPath(norm) && !isHardBlockedSecretPath(norm)) {
      return false;
    }
    return true;
  }
  return false;
}

function emptyRepositoryError(context: string): Error {
  return new Error(
    `${context}: repository has no commits; create at least one commit ` +
      "(for example, an initial commit) before creating a worktree",
  );
}

async function fingerprintWorkingPath(
  git: GitExec,
  root: string,
  rel: string,
): Promise<string> {
  const abs = git.assertPathInsideRoot(root, path.join(root, rel));
  let stat;
  try {
    stat = await fs.lstat(abs);
  } catch (err) {
    if (isMissing(err)) return BASELINE_DELETED_MARKER;
    throw err;
  }
  if (stat.isDirectory()) {
    const hash = createHash("sha256");
    const visit = async (current: string, prefix: string): Promise<void> => {
      const entries = await fs.readdir(current, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (entry.name === ".git") continue;
        const childRel = prefix ? `${prefix}/${entry.name}` : entry.name;
        const childAbs = path.join(current, entry.name);
        if (entry.isDirectory()) {
          await visit(childAbs, childRel);
        } else if (entry.isFile()) {
          const data = await fs.readFile(childAbs);
          hash.update(childRel, "utf8");
          hash.update("\0", "utf8");
          hash.update(createHash("sha256").update(data).digest("hex"), "utf8");
          hash.update("\0", "utf8");
        }
      }
    };
    await visit(abs, "");
    return hash.digest("hex");
  }
  try {
    const data = await fs.readFile(abs);
    return createHash("sha256").update(data).digest("hex");
  } catch (err) {
    if (isMissing(err)) return BASELINE_DELETED_MARKER;
    throw err;
  }
}

/**
 * Captures dirty-file fingerprints (untracked, modified, deleted, renamed) in
 * a working tree. `.orchestrator/` and `.baton/` internals are excluded. Exported so
 * KernelVerifier can recompute current fingerprints with the same rules when
 * filtering net changes against a baseline snapshot.
 */
export async function captureDirtyFingerprints(
  git: GitExec,
  root: string,
): Promise<Record<string, string>> {
  const entries = await git.getStatusPorcelain(root);
  const fingerprints: Record<string, string> = {};
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    if (entry.length < 4 || entry[2] !== " ") continue;
    const status = entry.slice(0, 2);
    const rel = normalizeRepoRelative(entry.slice(3));
    const isRenameOrCopy = status.includes("R") || status.includes("C");
    const oldEntry = isRenameOrCopy ? entries[i + 1] : undefined;
    if (isRenameOrCopy) i += 1;
    if (rel.length > 0 && !isOrchestratorInternal(rel)) {
      fingerprints[rel] = await fingerprintWorkingPath(git, root, rel);
    }
    if (status.includes("R") && oldEntry) {
      const oldRel = normalizeRepoRelative(oldEntry);
      if (oldRel.length > 0 && !isOrchestratorInternal(oldRel)) {
        fingerprints[oldRel] = BASELINE_DELETED_MARKER;
      }
    }
  }
  return fingerprints;
}

export class WorktreeManager {
  constructor(
    public readonly git: GitExec,
    public readonly repoRoot: string,
  ) {}

  private get root(): string {
    return path.resolve(this.repoRoot);
  }

  private get wtRoot(): string {
    return path.join(this.root, BATON_DIR, "wt");
  }

  /** Legacy runtime worktree root retained so GC can sweep orphaned `.orchestrator/wt` dirs. */
  private get legacyWtRoot(): string {
    return path.join(this.root, ORCH_DIR, "wt");
  }

  private branch(runId: string, taskId?: string): string {
    return taskId === undefined ? `orch/${runId}/main` : `orch/${runId}/${taskId}`;
  }

  private rollbackRefName(runId: string, lineageKey: string, leaseEpoch: number): string {
    assertSafeSegment(runId, "runId");
    assertSafeTaskKey(lineageKey, "lineageKey");
    assertSafeLeaseEpoch(leaseEpoch);
    return `refs/orch/${runId}/${lineageKey}/attempt-${leaseEpoch}`;
  }

  private taskPath(runId: string, lineageKey: string): string {
    assertSafeSegment(runId, "runId");
    assertSafeTaskKey(lineageKey, "lineageKey");
    return this.git.assertPathInsideRoot(this.root, path.join(this.wtRoot, runId, lineageKey));
  }

  private cacheEnv(): Record<string, string> {
    const base = path.join(this.root, BATON_DIR, "cache");
    return {
      CARGO_TARGET_DIR: path.join(base, "cargo-target"),
      GOCACHE: path.join(base, "go-build"),
      PNPM_STORE_DIR: path.join(base, "pnpm-store"),
    };
  }

  private fail(label: string, res: ExecResult): never {
    const detail = res.stderr.trim() || res.stdout.trim() || `exit code ${res.exitCode}`;
    throw new Error(
      `${label} failed (exit ${res.exitCode}${res.timedOut ? ", timed out" : ""}): ${detail}`,
    );
  }

  private async revParse(cwd: string, spec: string): Promise<string | null> {
    const res = await this.git.run(cwd, ["rev-parse", "--verify", "--quiet", `${spec}^{commit}`]);
    if (res.exitCode !== 0) return null;
    return res.stdout.trim() || null;
  }

  private async headOrNull(cwd: string): Promise<string | null> {
    return await this.git.getHeadCommit(cwd).catch(() => null);
  }

  private async mergeBase(a: string, b: string): Promise<string | null> {
    const res = await this.git.run(this.root, ["merge-base", a, b]);
    if (res.exitCode !== 0) return null;
    return res.stdout.trim() || null;
  }

  private async integrationCommit(runId: string): Promise<string | null> {
    const branchRef = `refs/heads/${this.branch(runId)}`;
    return (await this.revParse(this.root, branchRef)) ?? (await this.headOrNull(this.root));
  }

  private async removeWorktreeDir(wtPath: string): Promise<void> {
    this.git.assertPathInsideRoot(this.root, wtPath);
    const res = await this.git.run(this.root, ["worktree", "remove", "--force", wtPath]);
    if (res.exitCode !== 0) {
      // Orphaned directory or stale registration: clean both sides.
      await fs.rm(wtPath, { recursive: true, force: true });
      await this.git.run(this.root, ["worktree", "prune"]);
    }
  }

  private async deleteBranch(name: string): Promise<boolean> {
    if (!(await this.revParse(this.root, `refs/heads/${name}`))) return false;
    const res = await this.git.run(this.root, ["branch", "-D", name]);
    if (res.exitCode !== 0) this.fail(`git branch -D ${name}`, res);
    return true;
  }

  private async branchAt(wtPath: string): Promise<string | null> {
    const res = await this.git.run(wtPath, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
    if (res.exitCode !== 0) return null;
    return res.stdout.trim() || null;
  }

  /** Keeps .orchestrator/ and .baton/ runtime internals out of working tree status. */
  private async ensureOrchestratorIgnored(): Promise<void> {
    try {
      const res = await this.git.run(this.root, ["rev-parse", "--git-common-dir"]);
      const raw = res.stdout.trim();
      if (res.exitCode !== 0 || !raw) return;
      const common = path.isAbsolute(raw) ? raw : path.resolve(this.root, raw);
      const exclude = path.join(common, "info", "exclude");
      await fs.mkdir(path.dirname(exclude), { recursive: true });
      const current = await fs.readFile(exclude, "utf8").catch(() => "");
      const lines = current.split(/\r?\n/).map((line) => line.trim());
      const additions: string[] = [];
      const hasFullOrchDirIgnore =
        lines.includes(ORCH_DIR) || lines.includes(`${ORCH_DIR}/`);
      const hasOrchWildcardIgnore =
        hasFullOrchDirIgnore || lines.includes(`${ORCH_DIR}/*`);
      if (!hasOrchWildcardIgnore) {
        additions.push(`${ORCH_DIR}/*`);
      }
      if (
        !hasFullOrchDirIgnore &&
        !lines.includes(`!${ORCH_DIR}/teams/`) &&
        !lines.includes(`!${ORCH_DIR}/teams`)
      ) {
        additions.push(`!${ORCH_DIR}/teams/`);
      }
      if (!hasFullOrchDirIgnore) {
        for (const verifyFile of ["verify.yaml", "verify.yml"]) {
          const rule = `!${ORCH_DIR}/${verifyFile}`;
          if (!lines.includes(rule)) {
            additions.push(rule);
          }
        }
      }
      const hasFullBatonDirIgnore =
        lines.includes(BATON_DIR) || lines.includes(`${BATON_DIR}/`);
      const hasBatonWildcardIgnore =
        hasFullBatonDirIgnore || lines.includes(`${BATON_DIR}/*`);
      if (!hasBatonWildcardIgnore) {
        additions.push(`${BATON_DIR}/*`);
      }
      if (
        !hasFullBatonDirIgnore &&
        !lines.includes(`!${BATON_DIR}/teams/`) &&
        !lines.includes(`!${BATON_DIR}/teams`)
      ) {
        additions.push(`!${BATON_DIR}/teams/`);
      }
      if (
        !hasFullBatonDirIgnore &&
        !lines.includes(`!${BATON_DIR}/skills/`) &&
        !lines.includes(`!${BATON_DIR}/skills`)
      ) {
        additions.push(`!${BATON_DIR}/skills/`);
      }
      if (
        !hasFullBatonDirIgnore &&
        !lines.includes(`!${BATON_DIR}/skills/**`)
      ) {
        additions.push(`!${BATON_DIR}/skills/**`);
      }
      if (!hasFullBatonDirIgnore) {
        for (const verifyFile of ["verify.yaml", "verify.yml"]) {
          const rule = `!${BATON_DIR}/${verifyFile}`;
          if (!lines.includes(rule)) {
            additions.push(rule);
          }
        }
      }
      if (additions.length === 0) return;
      const prefix = current.length > 0 && !current.endsWith("\n") ? "\n" : "";
      await fs.appendFile(exclude, `${prefix}${additions.join("\n")}\n`, "utf8");
    } catch {
      // Best-effort only; provisioning can proceed if this metadata write fails.
    }
  }

  private async resolveLinkedWorktreeGitDir(wtPath: string): Promise<string | null> {
    let wtStat;
    try {
      wtStat = await fs.lstat(wtPath);
    } catch (err) {
      if (isMissing(err)) return null;
      throw err;
    }
    if (wtStat.isSymbolicLink()) {
      throw new Error(`Refusing to reuse symlinked worktree path: ${wtPath}`);
    }
    if (!wtStat.isDirectory()) {
      throw new Error(`Refusing to reuse non-directory worktree path: ${wtPath}`);
    }

    const dotGit = path.join(wtPath, ".git");
    let dotGitStat;
    try {
      dotGitStat = await fs.lstat(dotGit);
    } catch (err) {
      if (isMissing(err)) return null;
      throw err;
    }
    if (dotGitStat.isSymbolicLink()) {
      throw new Error(`Refusing to reuse worktree with symlinked .git pointer: ${wtPath}`);
    }
    if (!dotGitStat.isFile()) {
      throw new Error(`Refusing to reuse worktree with non-file .git entry: ${wtPath}`);
    }

    const content = await fs.readFile(dotGit, "utf8");
    const match = /^gitdir:\s*(.+?)\s*$/m.exec(content);
    if (!match || !match[1]) {
      throw new Error(`Tampered worktree .git pointer missing gitdir directive: ${dotGit}`);
    }
    const rawGitDir = match[1];
    const candidateGitDir = path.isAbsolute(rawGitDir)
      ? path.resolve(rawGitDir)
      : path.resolve(wtPath, rawGitDir);

    const commonRes = await this.git.run(this.root, ["rev-parse", "--git-common-dir"]);
    const rawCommon = commonRes.stdout.trim();
    if (commonRes.exitCode !== 0 || !rawCommon) {
      throw new Error(`Failed to resolve repository --git-common-dir for ${wtPath}`);
    }
    const commonDir = path.isAbsolute(rawCommon)
      ? path.resolve(rawCommon)
      : path.resolve(this.root, rawCommon);
    const worktreesAdminDir = path.join(commonDir, "worktrees");

    let realAdminDir: string;
    let realCandidate: string;
    try {
      realAdminDir = await fs.realpath(worktreesAdminDir);
    } catch (err) {
      throw new Error(
        `Tampered worktree .git pointer: cannot resolve admin directory ${worktreesAdminDir}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    try {
      realCandidate = await fs.realpath(candidateGitDir);
    } catch (err) {
      throw new Error(
        `Tampered worktree .git pointer: cannot resolve gitdir ${candidateGitDir}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    this.git.assertPathInsideRoot(realAdminDir, realCandidate);
    if (realCandidate === realAdminDir || path.dirname(realCandidate) !== realAdminDir) {
      throw new Error(
        `Tampered worktree .git pointer: ${realCandidate} is not a direct child of ${realAdminDir}`,
      );
    }

    const backLinkFile = path.join(realCandidate, "gitdir");
    let backLinkStat;
    try {
      backLinkStat = await fs.lstat(backLinkFile);
    } catch (err) {
      throw new Error(
        `Tampered worktree gitdir missing back-link file ${backLinkFile}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (backLinkStat.isSymbolicLink() || !backLinkStat.isFile()) {
      throw new Error(`Tampered worktree gitdir back-link is not a regular file: ${backLinkFile}`);
    }
    const rawBackLink = (await fs.readFile(backLinkFile, "utf8")).trim();
    if (!rawBackLink) {
      throw new Error(`Tampered worktree gitdir back-link is empty: ${backLinkFile}`);
    }
    const resolvedBackLink = path.isAbsolute(rawBackLink)
      ? path.resolve(rawBackLink)
      : path.resolve(realCandidate, rawBackLink);
    const realDotGit = await fs.realpath(dotGit);
    const expectedDotGit = path.join(
      await fs.realpath(path.dirname(wtPath)),
      path.basename(wtPath),
      ".git",
    );
    if (realDotGit !== expectedDotGit) {
      throw new Error(
        `Tampered worktree .git pointer: ${dotGit} resolves to ${realDotGit}, expected ${expectedDotGit}`,
      );
    }
    let realBackLink: string;
    try {
      realBackLink = await fs.realpath(resolvedBackLink);
    } catch (err) {
      throw new Error(
        `Tampered worktree gitdir back-link cannot be resolved (${resolvedBackLink}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (realBackLink !== realDotGit) {
      throw new Error(
        `Tampered worktree .git pointer: ${backLinkFile} resolves to ${realBackLink}, expected ${realDotGit}`,
      );
    }

    return realCandidate;
  }

  /**
   * Safely removes residual `*.lock` regular files inside a linked worktree's
   * verified gitdir (under `<commonDir>/worktrees/`) whose age meets or exceeds
   * `staleLockAgeMs`. Skips symlinks, fresh locks, and git's administrative
   * `locked` marker file.
   */
  private async cleanWorktreeLocks(
    wtPath: string,
    staleLockAgeMs: number = DEFAULT_STALE_LOCK_AGE_MS,
    verifiedGitDir?: string,
  ): Promise<string[]> {
    const gitDir = verifiedGitDir ?? (await this.resolveLinkedWorktreeGitDir(wtPath));
    if (!gitDir) return [];
    const now = Date.now();
    const removed: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      for (const entry of await entriesOf(dir)) {
        if (entry.isSymbolicLink()) continue;
        const full = path.join(dir, entry.name);
        this.git.assertPathInsideRoot(gitDir, full);
        if (entry.isDirectory()) {
          await walk(full);
        } else if (entry.isFile() && entry.name.endsWith(".lock")) {
          let stat;
          try {
            stat = await fs.lstat(full);
          } catch (err) {
            if (isMissing(err)) continue;
            throw err;
          }
          if (stat.isSymbolicLink() || !stat.isFile()) continue;
          if (now - stat.mtimeMs < staleLockAgeMs) continue;
          await fs.rm(full, { force: true });
          removed.push(full);
        }
      }
    };
    await walk(gitDir);
    return removed.sort();
  }

  private async isPausedIntegrationForBranch(
    gitDir: string,
    branchName: string,
  ): Promise<boolean> {
    for (const directory of ["rebase-merge", "rebase-apply"]) {
      const headName = path.resolve(gitDir, directory, "head-name");
      this.git.assertPathInsideRoot(gitDir, headName);
      try {
        const stat = await fs.lstat(headName);
        if (!stat.isFile() || stat.isSymbolicLink()) continue;
        const name = (await fs.readFile(headName, "utf8")).trim();
        if (name === `refs/heads/${branchName}`) return true;
      } catch (error) {
        if (isMissing(error)) continue;
        throw error;
      }
    }
    return false;
  }

  private async writeRollbackRef(
    runId: string,
    lineageKey: string,
    leaseEpoch: number,
    targetCommit: string,
  ): Promise<string> {
    const ref = this.rollbackRefName(runId, lineageKey, leaseEpoch);
    const res = await this.git.run(this.root, ["update-ref", ref, targetCommit]);
    if (res.exitCode !== 0) this.fail(`git update-ref ${ref}`, res);
    return ref;
  }

  private async addTaskWorktree(
    runId: string,
    lineageKey: string,
    wtPath: string,
    branchName: string,
    integrationCommit: string,
    leaseEpoch?: number,
    staleLockAgeMs: number = DEFAULT_STALE_LOCK_AGE_MS,
    preserveInProgressIntegration = false,
  ): Promise<{ effectiveBaseCommit: string; rollbackRef?: string; cleanedLocks: string[] }> {
    await fs.mkdir(path.dirname(wtPath), { recursive: true });
    let wtStat = null;
    try {
      wtStat = await fs.lstat(wtPath);
    } catch (err) {
      if (!isMissing(err)) throw err;
    }
    if (wtStat) {
      if (wtStat.isSymbolicLink()) {
        throw new Error(`Refusing to reuse symlinked worktree path: ${wtPath}`);
      }
      if (wtStat.isDirectory()) {
        const dotGit = path.join(wtPath, ".git");
        let dotGitStat = null;
        try {
          dotGitStat = await fs.lstat(dotGit);
        } catch (err) {
          if (!isMissing(err)) throw err;
        }
        if (dotGitStat) {
          // Validate .git pointer integrity before inspecting branch or removing the dir.
          const gitDir = await this.resolveLinkedWorktreeGitDir(wtPath);
          const attachedToLineage = gitDir
            ? (await this.branchAt(wtPath)) === branchName
            : false;
          const pausedLineage = gitDir && preserveInProgressIntegration
            ? await this.isPausedIntegrationForBranch(gitDir, branchName)
            : false;
          if (gitDir && (attachedToLineage || pausedLineage)) {
            const cleanedLocks = await this.cleanWorktreeLocks(wtPath, staleLockAgeMs, gitDir);
            const currentHead = await this.headOrNull(wtPath);
            let rollbackRef: string | undefined;
            if (leaseEpoch !== undefined) {
              const rollbackTarget = currentHead ?? integrationCommit;
              rollbackRef = await this.writeRollbackRef(
                runId,
                lineageKey,
                leaseEpoch,
                rollbackTarget,
              );
            }
            const effectiveBaseCommit =
              currentHead !== null
                ? ((await this.mergeBase(currentHead, integrationCommit)) ?? integrationCommit)
                : integrationCommit;
            return {
              effectiveBaseCommit,
              ...(rollbackRef !== undefined ? { rollbackRef } : {}),
              cleanedLocks,
            };
          }
        }
      }
      await this.removeWorktreeDir(wtPath);
    }
    const existingBranchCommit = await this.revParse(this.root, `refs/heads/${branchName}`);
    const hasBranch = existingBranchCommit !== null;
    let rollbackRef: string | undefined;
    if (hasBranch && leaseEpoch !== undefined) {
      rollbackRef = await this.writeRollbackRef(
        runId,
        lineageKey,
        leaseEpoch,
        existingBranchCommit,
      );
    }
    await this.git.run(this.root, ["worktree", "prune"]);
    const args = hasBranch
      ? ["worktree", "add", wtPath, branchName]
      : ["worktree", "add", "-b", branchName, wtPath, integrationCommit];
    const res = await this.git.run(this.root, args);
    if (res.exitCode !== 0) {
      await fs.rm(wtPath, { recursive: true, force: true }).catch(() => {});
      this.fail(`git worktree add ${branchName}`, res);
    }
    const effectiveBaseCommit = hasBranch
      ? ((await this.mergeBase(existingBranchCommit, integrationCommit)) ?? integrationCommit)
      : integrationCommit;
    return {
      effectiveBaseCommit,
      ...(rollbackRef !== undefined ? { rollbackRef } : {}),
      cleanedLocks: [],
    };
  }

  async ensureIntegrationBranch(
    runId: string,
    baseBranch: string,
  ): Promise<{ branchName: string; baseCommit: string }> {
    assertSafeSegment(runId, "runId");
    await this.ensureOrchestratorIgnored();
    const branchName = this.branch(runId);
    const baseCommit = await this.revParse(this.root, baseBranch.trim() || "HEAD");
    if (!baseCommit) {
      if ((await this.headOrNull(this.root)) === null) {
        throw emptyRepositoryError(`Cannot create integration branch for ${runId}`);
      }
      throw new Error(`Base branch/ref not found: ${JSON.stringify(baseBranch)}`);
    }
    const existing = await this.revParse(this.root, `refs/heads/${branchName}`);
    if (existing) return { branchName, baseCommit: existing };
    const res = await this.git.run(this.root, ["branch", branchName, baseCommit]);
    if (res.exitCode !== 0) {
      const raced = await this.revParse(this.root, `refs/heads/${branchName}`);
      if (raced) return { branchName, baseCommit: raced };
      this.fail(`git branch ${branchName}`, res);
    }
    return { branchName, baseCommit };
  }

  async provisionWorkspace(
    runId: string,
    task: TaskContract,
    opts?: ProvisionWorkspaceOptions,
  ): Promise<ProvisionedWorkspace> {
    const isolation = task.isolation;
    const result = (
      worktreePath: string | null,
      branchName: string | null,
      baseCommit: string | null,
      env: Record<string, string>,
    ): ProvisionedWorkspace => ({ isolation, worktreePath, branchName, baseCommit, env });
    if (isolation === "read-only" || isolation === "shared-soft") {
      const baseCommit = await this.headOrNull(this.root);
      if (baseCommit === null) {
        throw emptyRepositoryError(
          `Cannot provision ${isolation} workspace for ${runId}`,
        );
      }
      await this.ensureOrchestratorIgnored();
      return {
        ...result(this.root, null, baseCommit, this.cacheEnv()),
        baselineDirty: await captureDirtyFingerprints(this.git, this.root),
      };
    }
    if (isolation === "remote-env") return result(null, null, null, {});
    assertSafeSegment(runId, "runId");
    assertSafeTaskKey(task.id, "taskId");
    const lineageKey = opts?.lineageKey ?? readOptionalRootTaskId(task) ?? task.id;
    assertSafeTaskKey(lineageKey, "lineageKey");
    if (opts?.leaseEpoch !== undefined) {
      assertSafeLeaseEpoch(opts.leaseEpoch);
    }
    const staleLockAgeMs = opts?.staleLockAgeMs ?? DEFAULT_STALE_LOCK_AGE_MS;
    assertSafeStaleLockAgeMs(staleLockAgeMs);
    const branchName = this.branch(runId, lineageKey);
    if (isolation === "remote-git") {
      const integrationCommit = await this.integrationCommit(runId);
      const existingBranchCommit = await this.revParse(this.root, `refs/heads/${branchName}`);
      const baseCommit =
        integrationCommit && existingBranchCommit
          ? ((await this.mergeBase(existingBranchCommit, integrationCommit)) ?? integrationCommit)
          : integrationCommit;
      return result(null, branchName, baseCommit, {});
    }
    if (isolation === "worktree") {
      const worktreePath = this.taskPath(runId, lineageKey);
      const integrationCommit = await this.integrationCommit(runId);
      if (!integrationCommit) {
        if ((await this.headOrNull(this.root)) === null) {
          throw emptyRepositoryError(`Cannot provision worktree for ${runId}`);
        }
        throw new Error(`Integration branch not found for ${runId}: ${this.branch(runId)}`);
      }
      await this.ensureOrchestratorIgnored();
      const { effectiveBaseCommit, rollbackRef, cleanedLocks } = await this.addTaskWorktree(
        runId,
        lineageKey,
        worktreePath,
        branchName,
        integrationCommit,
        opts?.leaseEpoch,
        staleLockAgeMs,
        opts?.preserveInProgressIntegration,
      );
      const provisioned = result(worktreePath, branchName, effectiveBaseCommit, this.cacheEnv());
      if (rollbackRef !== undefined) provisioned.rollbackRef = rollbackRef;
      if (cleanedLocks.length > 0) provisioned.cleanedLocks = cleanedLocks;
      return provisioned;
    }
    throw new Error(`Unsupported isolation strategy: ${String(isolation as unknown)}`);
  }

  private reviewWorktreePath(runId: string, reviewTaskId: string): string {
    assertSafeSegment(runId, "runId");
    assertSafeTaskKey(reviewTaskId, "reviewTaskId");
    return this.git.assertPathInsideRoot(
      this.root,
      path.join(this.wtRoot, runId, `_review-${reviewTaskId}`),
    );
  }

  /**
   * Provision a read-only detached worktree snapshot at `targetRef` for a
   * review task whose original task worktree has already been removed after
   * integration. The detached checkout never touches any working branch.
   */
  async provisionDetachedReviewWorktree(
    runId: string,
    reviewTaskId: string,
    targetRef: string,
  ): Promise<{ worktreePath: string; commit: string }> {
    const wtPath = this.reviewWorktreePath(runId, reviewTaskId);
    const commit = await this.revParse(this.root, targetRef);
    if (!commit) {
      throw new Error(`Cannot resolve review target ref: ${JSON.stringify(targetRef)}`);
    }
    await this.ensureOrchestratorIgnored();
    let existing = null;
    try {
      existing = await fs.lstat(wtPath);
    } catch (err) {
      if (!isMissing(err)) throw err;
    }
    if (existing) await this.removeWorktreeDir(wtPath);
    await fs.mkdir(path.dirname(wtPath), { recursive: true });
    await this.git.run(this.root, ["worktree", "prune"]);
    const res = await this.git.run(this.root, [
      "worktree", "add", "--detach", wtPath, commit,
    ]);
    if (res.exitCode !== 0) {
      await fs.rm(wtPath, { recursive: true, force: true }).catch(() => {});
      this.fail(`git worktree add --detach ${wtPath}`, res);
    }
    return { worktreePath: wtPath, commit };
  }

  /**
   * Best-effort cleanup of a detached review worktree created by
   * `provisionDetachedReviewWorktree`. Silent when nothing exists.
   */
  async removeDetachedReviewWorktree(
    runId: string,
    reviewTaskId: string,
  ): Promise<void> {
    const wtPath = this.reviewWorktreePath(runId, reviewTaskId);
    let existing = null;
    try {
      existing = await fs.lstat(wtPath);
    } catch (err) {
      if (!isMissing(err)) throw err;
    }
    if (existing) await this.removeWorktreeDir(wtPath);
    await fs.rmdir(path.dirname(wtPath)).catch(() => {});
  }

  /**
   * Freeze the complete pre-debugger tree without moving the task branch or
   * touching the engineer's real index/worktree. The detached checkpoint
   * commit is retained under refs/baton so failing (and even uncommitted)
   * edits remain inspectable after the original lease is revoked.
   *
   * The ref is create-once: a retry after a crash between ref creation and
   * RunState persistence reuses the original failure snapshot.
   */
  async capturePreDebuggerCheckpoint(params: {
    runId: string;
    taskId: string;
    worktreePath: string;
  }): Promise<{ ref: string; commit: string; treeHash: string }> {
    assertSafeSegment(params.runId, "runId");
    assertSafeTaskKey(params.taskId, "taskId");
    const worktreePath = this.git.assertPathInsideRoot(
      this.root,
      path.resolve(params.worktreePath),
    );
    const ref = `refs/baton/${params.runId}/${params.taskId}/pre-debugger`;
    const existing = await this.revParse(this.root, ref);
    if (existing) {
      const tree = await this.git.run(this.root, ["rev-parse", `${ref}^{tree}`]);
      if (tree.exitCode !== 0) this.fail(`git rev-parse ${ref}^{tree}`, tree);
      return {
        ref,
        commit: existing,
        treeHash: tree.stdout.trim(),
      };
    }

    const parent = await this.headOrNull(worktreePath);
    if (!parent) {
      throw new Error(`Cannot capture pre-debugger checkpoint without HEAD: ${worktreePath}`);
    }

    const indexRoot = await fs.mkdtemp(
      path.join(tmpdir(), "baton-pre-debugger-index-"),
    );
    const indexFile = path.join(indexRoot, "index");
    const env = { GIT_INDEX_FILE: indexFile };
    let treeHash: string;
    let checkpointCommit: string;
    try {
      const readTree = await this.git.run(worktreePath, ["read-tree", parent], { env });
      if (readTree.exitCode !== 0) this.fail("git read-tree for pre-debugger checkpoint", readTree);
      const add = await this.git.run(worktreePath, ["add", "-A"], { env });
      if (add.exitCode !== 0) this.fail("git add -A for pre-debugger checkpoint", add);
      const writeTree = await this.git.run(worktreePath, ["write-tree"], { env });
      if (writeTree.exitCode !== 0) this.fail("git write-tree for pre-debugger checkpoint", writeTree);
      treeHash = writeTree.stdout.trim();
      if (treeHash.length === 0) throw new Error("git write-tree returned an empty pre-debugger tree hash");

      const commit = await this.git.run(worktreePath, [
        "-c", "user.name=Orchestrator",
        "-c", "user.email=orchestrator@orchestrator.local",
        "-c", "commit.gpgsign=false",
        "commit-tree",
        treeHash,
        "-p",
        parent,
        "-m",
        `baton(${params.runId}): pre-debugger ${params.taskId}`,
      ]);
      if (commit.exitCode !== 0) this.fail("git commit-tree for pre-debugger checkpoint", commit);
      checkpointCommit = commit.stdout.trim();
      if (checkpointCommit.length === 0) throw new Error("git commit-tree returned an empty pre-debugger commit");

      const update = await this.git.run(this.root, ["update-ref", ref, checkpointCommit, ""]);
      if (update.exitCode !== 0) {
        const raced = await this.revParse(this.root, ref);
        if (!raced) this.fail(`git update-ref ${ref}`, update);
        checkpointCommit = raced;
      }
    } finally {
      await fs.rm(indexRoot, { recursive: true, force: true }).catch(() => undefined);
    }

    return { ref, commit: checkpointCommit, treeHash };
  }

  /**
   * Recreate a failed integration attempt in the original task worktree so a
   * debugger repairs the real conflict/integration result instead of an empty
   * sibling branch. Expected merge conflicts are returned, never discarded.
   */
  async prepareLineageForMergeRecovery(params: {
    runId: string;
    branchName: string;
    worktreePath: string;
    integrationBranch: string;
    strategy: MergeStrategy;
  }): Promise<{ integrated: boolean; conflictFiles: string[] }> {
    assertSafeSegment(params.runId, "runId");
    for (const segment of params.integrationBranch.split("/")) {
      assertSafeSegment(segment, "integrationBranch");
    }
    const worktreePath = this.git.assertPathInsideRoot(
      this.root,
      path.resolve(params.worktreePath),
    );
    const integrationRef = `refs/heads/${params.integrationBranch}`;
    if ((await this.revParse(this.root, integrationRef)) === null) {
      throw new Error(`Recovery integration branch not found: ${params.integrationBranch}`);
    }
    const branch = await this.branchAt(worktreePath);
    if (branch !== params.branchName) {
      throw new Error(
        `Recovery worktree branch mismatch: expected ${params.branchName}, got ${branch ?? "(detached)"}`,
      );
    }
    const result = params.strategy === "merge"
      ? await this.git.run(worktreePath, [
          "-c", "user.name=Orchestrator",
          "-c", "user.email=orchestrator@orchestrator.local",
          "-c", "commit.gpgsign=false",
          "merge",
          "--no-ff",
          "--no-edit",
          integrationRef,
        ])
      : await this.git.run(worktreePath, ["rebase", integrationRef]);
    const conflicts = await this.git.run(worktreePath, [
      "diff",
      "--name-only",
      "--diff-filter=U",
    ]);
    if (conflicts.exitCode !== 0) this.fail("git diff --diff-filter=U for merge recovery", conflicts);
    const conflictFiles = conflicts.stdout
      .split(/\r?\n/)
      .map((file) => file.trim())
      .filter((file) => file.length > 0);
    if (result.exitCode !== 0 && conflictFiles.length === 0) {
      this.fail(`git ${params.strategy} for merge recovery`, result);
    }
    return { integrated: result.exitCode === 0, conflictFiles };
  }

  async measureDirtyBytes(worktreePath: string): Promise<number> {
    const root = path.resolve(worktreePath);
    const res = await this.git.run(root, ["status", "--porcelain=v1", "-uall", "-z"]);
    if (res.exitCode !== 0) this.fail(`git status in ${root}`, res);
    const records = res.stdout.split("\0");
    let total = 0;
    for (let i = 0; i < records.length; i++) {
      const rec = records[i]!;
      if (rec.length < 4) continue;
      const status = rec.slice(0, 2);
      const rel = rec.slice(3);
      // With -z, rename/copy puts new path first and original path next.
      if (status.includes("R") || status.includes("C")) i++;
      if (!rel) continue;
      const abs = this.git.assertPathInsideRoot(root, path.join(root, rel));
      total += await this.bytesAt(abs);
    }
    return total;
  }

  private async bytesAt(target: string): Promise<number> {
    let stat;
    try {
      stat = await fs.lstat(target);
    } catch (err) {
      if (isMissing(err)) return 0;
      throw err;
    }
    if (!stat.isDirectory()) return stat.size;
    let total = 0;
    for (const entry of await entriesOf(target)) {
      if (entry.name !== ".git") total += await this.bytesAt(path.join(target, entry.name));
    }
    return total;
  }

  async commitTaskChanges(
    worktreePath: string,
    message: string,
  ): Promise<{ commit: string; treeHash: string }> {
    const root = path.resolve(worktreePath);
    const add = await this.git.run(root, ["add", "-A"]);
    if (add.exitCode !== 0) this.fail("git add -A", add);
    const diff = await this.git.run(root, ["diff", "--cached", "--quiet"]);
    if (diff.exitCode !== 0 && diff.exitCode !== 1) {
      this.fail("git diff --cached --quiet", diff);
    }
    if (diff.exitCode === 1) {
      const commit = await this.git.run(root, [
        "-c", "user.name=Orchestrator",
        "-c", "user.email=orchestrator@orchestrator.local",
        "-c", "commit.gpgsign=false",
        "commit", "--no-verify", "-m", message,
      ]);
      if (commit.exitCode !== 0) this.fail("git commit", commit);
    }
    const commit = await this.git.getHeadCommit(root);
    const treeHash = await this.git.writeTree(root);
    return { commit, treeHash };
  }

  async removeTaskWorktree(runId: string, taskId: string): Promise<void> {
    const wtPath = this.taskPath(runId, taskId);
    await this.removeWorktreeDir(wtPath);
    await this.deleteBranch(this.branch(runId, taskId));
    await fs.rmdir(path.dirname(wtPath)).catch(() => {});
  }

  async gcStaleWorktrees(
    activeRunIds: ReadonlySet<string>,
  ): Promise<{ removedPaths: string[]; removedBranches: string[]; removedRefs: string[] }> {
    const root = this.root;
    const wtRoot = this.wtRoot;
    const runtimeRoots = [wtRoot, this.legacyWtRoot];
    const stale = new Set<string>();

    for (const candidateRoot of runtimeRoots) {
      for (const dir of await entriesOf(candidateRoot)) {
        if (dir.isDirectory() && !activeRunIds.has(dir.name)) stale.add(dir.name);
      }
    }

    const refs = await this.git.run(root, [
      "for-each-ref", "--format=%(refname:short)", "refs/heads/orch/",
    ]);
    if (refs.exitCode !== 0) this.fail("git for-each-ref refs/heads/orch/", refs);
    const branches = refs.stdout.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
    const runOfBranch = (branch: string): string | null => /^orch\/([^/]+)\//.exec(branch)?.[1] ?? null;
    for (const branch of branches) {
      const runId = runOfBranch(branch);
      if (runId && !activeRunIds.has(runId)) stale.add(runId);
    }

    const orchRefsRes = await this.git.run(root, [
      "for-each-ref", "--format=%(refname)", "refs/orch/",
    ]);
    if (orchRefsRes.exitCode !== 0) this.fail("git for-each-ref refs/orch/", orchRefsRes);
    const orchRefs = orchRefsRes.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    const runOfOrchRef = (ref: string): string | null => /^refs\/orch\/([^/]+)\//.exec(ref)?.[1] ?? null;
    for (const ref of orchRefs) {
      const runId = runOfOrchRef(ref);
      if (runId && !activeRunIds.has(runId)) stale.add(runId);
    }

    const listed = await this.git.run(root, ["worktree", "list", "--porcelain"]);
    if (listed.exitCode !== 0) this.fail("git worktree list", listed);
    const registered = listed.stdout
      .split(/\r?\n/)
      .filter((line) => line.startsWith("worktree "))
      .map((line) => line.slice("worktree ".length).trim())
      .filter((line) => line.length > 0);
    const runOfPath = (target: string): string | null => {
      const resolved = path.resolve(target);
      for (const candidateRoot of runtimeRoots) {
        const rel = path.relative(candidateRoot, resolved);
        if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) continue;
        return rel.split(path.sep)[0] ?? null;
      }
      return null;
    };
    for (const target of registered) {
      const runId = runOfPath(target);
      if (runId && !activeRunIds.has(runId)) stale.add(runId);
    }

    const removedPaths: string[] = [];
    const removedBranches: string[] = [];
    const removedRefs: string[] = [];
    for (const runId of [...stale].sort()) {
      const runDirs = runtimeRoots.map((candidateRoot) => path.join(candidateRoot, runId));
      const paths = new Set<string>();
      for (const target of registered) {
        if (runOfPath(target) === runId) paths.add(path.resolve(target));
      }
      for (const runDir of runDirs) {
        for (const dir of await entriesOf(runDir)) {
          if (dir.isDirectory()) paths.add(path.join(runDir, dir.name));
        }
      }
      for (const wtPath of [...paths].sort()) {
        this.git.assertPathInsideRoot(root, wtPath);
        await this.removeWorktreeDir(wtPath);
        removedPaths.push(wtPath);
      }
      for (const runDir of runDirs) {
        await fs.rm(runDir, { recursive: true, force: true });
      }
      for (const branch of branches) {
        if (runOfBranch(branch) !== runId) continue;
        if (await this.deleteBranch(branch).catch(() => false)) removedBranches.push(branch);
      }
      for (const ref of orchRefs) {
        if (runOfOrchRef(ref) !== runId) continue;
        const del = await this.git.run(root, ["update-ref", "-d", ref]);
        if (del.exitCode === 0) removedRefs.push(ref);
      }
    }
    await this.git.run(root, ["worktree", "prune"]);
    return {
      removedPaths: removedPaths.sort(),
      removedBranches: removedBranches.sort(),
      removedRefs: removedRefs.sort(),
    };
  }
}
