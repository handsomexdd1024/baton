import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  agentRefEquals,
  err,
  ok,
  type AgentRef,
  type ArtifactEntry,
  type AssertionResult,
  type AttemptLease,
  type CommandRunResult,
  type KernelResult,
  type TaskContract,
  type VerificationEvidence,
} from "@baton/protocol";
import type { GitExec } from "./git.js";
import { captureDirtyFingerprints } from "./worktree.js";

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

const DEFAULT_COMMAND_TIMEOUT_MS = 120_000;
const TAIL_CHAR_LIMIT = 4_096;
const KILL_GRACE_MS = 1_500;

/** Structured diff snapshot shared by verification and live review hashing. */
export interface GitDiffSnapshot {
  actualChangedPaths: string[];
  baselineFilteredPaths: string[];
  otherLeaseFilteredPaths: string[];
  resultTreeHash: string;
}

/** Per-item violation detail for artifact-bundle verification (AUD-30). */
export interface ArtifactBundleViolationDetail {
  kind: "artifact" | "assertion" | "bundle";
  path?: string;
  name?: string;
  reason: string;
}

export type ArtifactBundleVerificationResult = VerificationEvidence & {
  kind: "artifact-bundle";
  violations: string[];
  missingArtifacts: string[];
  failedAssertions: string[];
  details: ArtifactBundleViolationDetail[];
};

function normalizePath(raw: string): string {
  return raw
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\.\//, "")
    .replace(/\/+$/, "");
}

const BROAD_EXCLUSION_PATTERNS: ReadonlySet<string> = new Set([
  ".",
  "*",
  "**",
  "**/*",
  "**/**",
  "/*",
  "/**",
  "/",
]);

function isBroadExclusionGlob(rawPattern: string): boolean {
  const norm = normalizePath(rawPattern).replace(/^\/+/, "");
  if (norm.length === 0) return true;
  if (BROAD_EXCLUSION_PATTERNS.has(norm) || BROAD_EXCLUSION_PATTERNS.has(normalizePath(rawPattern))) {
    return true;
  }
  if (hasWildcard(norm)) {
    const firstWild = norm.search(/[*?[\]]/);
    const beforeWild = firstWild >= 0 ? norm.slice(0, firstWild) : norm;
    const slashIdx = beforeWild.lastIndexOf("/");
    const fixedPrefix = slashIdx >= 0 ? beforeWild.slice(0, slashIdx) : "";
    if (fixedPrefix.length === 0) return true;
  }
  return false;
}

function normalizeOtherScopes(scopes: readonly string[] | undefined): string[] {
  if (!scopes) return [];
  const out: string[] = [];
  for (const raw of scopes) {
    const norm = normalizePath(raw);
    if (norm.length === 0 || isBroadExclusionGlob(raw)) continue;
    out.push(norm);
  }
  return out;
}

function hasWildcard(pattern: string): boolean {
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

function matchesGlob(filePath: string, rawPattern: string): boolean {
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

function appendTail(current: string, chunk: string, limit: number): string {
  const combined = current + chunk;
  return combined.length <= limit ? combined : combined.slice(-limit);
}

export async function runShellCommand(
  cwd: string,
  command: string,
  opts: {
    timeoutMs?: number;
    env?: Record<string, string>;
  } = {},
): Promise<CommandRunResult> {
  const startedAt = Date.now();
  const timeoutMs = opts.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  const isWindows = process.platform === "win32";
  const shell = isWindows ? "cmd.exe" : "sh";
  const args = isWindows ? ["/d", "/s", "/c", command] : ["-c", command];

  const mergedEnv: NodeJS.ProcessEnv = { ...process.env };
  if (opts.env) {
    for (const [k, v] of Object.entries(opts.env)) {
      if (v !== undefined) mergedEnv[k] = v;
    }
  }

  return await new Promise<CommandRunResult>((resolve) => {
    let stdoutTail = "";
    let stderrTail = "";
    let timedOut = false;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let killFallback: NodeJS.Timeout | undefined;
    let hardStop: NodeJS.Timeout | undefined;

    let child;
    try {
      child = spawn(shell, args, {
        cwd,
        env: mergedEnv,
        stdio: ["ignore", "pipe", "pipe"],
        detached: !isWindows,
      });
    } catch (error) {
      resolve({
        command,
        exitCode: 127,
        passed: false,
        durationMs: Date.now() - startedAt,
        stdoutTail: "",
        stderrTail: error instanceof Error ? error.message : String(error),
        timedOut: false,
      });
      return;
    }

    const finalize = (exitCode: number): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killFallback) clearTimeout(killFallback);
      if (hardStop) clearTimeout(hardStop);
      resolve({
        command,
        exitCode,
        passed: exitCode === 0 && !timedOut,
        durationMs: Date.now() - startedAt,
        stdoutTail,
        stderrTail,
        timedOut,
      });
    };

    const killTree = (): void => {
      if (!child.pid) return;
      if (!isWindows) {
        try {
          process.kill(-child.pid, "SIGTERM");
        } catch {
          child.kill("SIGTERM");
        }
      } else {
        child.kill("SIGTERM");
      }
      killFallback = setTimeout(() => {
        if (settled || !child.pid) return;
        if (!isWindows) {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            child.kill("SIGKILL");
          }
        } else {
          // Windows has no process-group signal; kill the whole tree explicitly.
          child.kill("SIGKILL");
          try {
            const killer = spawn(
              "taskkill",
              ["/pid", String(child.pid), "/T", "/F"],
              { stdio: "ignore", windowsHide: true },
            );
            killer.on("error", () => undefined);
            killer.unref();
          } catch {
            // Best-effort tree cleanup; the hard stop timer still finalizes.
          }
        }
      }, KILL_GRACE_MS);
      // Hard stop: a detached/grandchild process holding stdio pipes must not
      // keep the verification promise pending forever.
      hardStop = setTimeout(() => {
        if (!settled) finalize(124);
      }, KILL_GRACE_MS * 2);
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutTail = appendTail(stdoutTail, chunk.toString("utf8"), TAIL_CHAR_LIMIT);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrTail = appendTail(stderrTail, chunk.toString("utf8"), TAIL_CHAR_LIMIT);
    });
    child.on("error", (error) => {
      stderrTail = appendTail(
        stderrTail,
        error instanceof Error ? error.message : String(error),
        TAIL_CHAR_LIMIT,
      );
      finalize(127);
    });
    child.on("close", (code) => {
      finalize(timedOut ? 124 : (code ?? 1));
    });

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        killTree();
      }, timeoutMs);
    }
  });
}

function parsePorcelainPaths(entries: readonly string[]): string[] {
  const paths: string[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry || entry.length < 4 || entry[2] !== " ") continue;
    const x = entry[0];
    const y = entry[1];
    const isRenameOrCopy = x === "R" || x === "C" || y === "R" || y === "C";
    paths.push(entry.slice(3));
    if (isRenameOrCopy && i + 1 < entries.length) {
      i += 1;
      const oldPath = entries[i];
      if (oldPath && oldPath.length > 0) {
        paths.push(oldPath);
      }
    }
  }
  return paths;
}

async function computeTempIndexTreeHash(
  git: GitExec,
  worktreePath: string,
  baseRef: string | null,
  explicitPaths?: readonly string[],
): Promise<string> {
  const tmpDir = await fs.mkdtemp(path.join(tmpdir(), "dpo-verify-idx-"));
  const tempIndex = path.join(tmpDir, "index");
  const env: NodeJS.ProcessEnv = { GIT_INDEX_FILE: tempIndex };
  try {
    let readBase: string | null = baseRef;
    if (readBase !== null) {
      const check = await git.run(
        worktreePath,
        ["rev-parse", "--verify", "--quiet", `${readBase}^{commit}`],
        { env },
      );
      if (check.exitCode !== 0) readBase = null;
    }
    if (readBase === null) {
      const head = await git.run(
        worktreePath,
        ["rev-parse", "--verify", "--quiet", "HEAD"],
        { env },
      );
      if (head.exitCode === 0) readBase = "HEAD";
    }
    if (readBase !== null) {
      const readRes = await git.run(worktreePath, ["read-tree", readBase], { env });
      if (readRes.exitCode !== 0) {
        throw new Error(
          `git read-tree ${readBase} (temp index) failed: ${readRes.stderr.trim() || readRes.stdout.trim()}`,
        );
      }
    }
    if (explicitPaths === undefined) {
      const addRes = await git.run(worktreePath, ["add", "-A"], { env });
      if (addRes.exitCode !== 0) {
        throw new Error(
          `git add -A (temp index) failed: ${addRes.stderr.trim() || addRes.stdout.trim()}`,
        );
      }
    } else {
      const CHUNK_SIZE = 400;
      for (let i = 0; i < explicitPaths.length; i += CHUNK_SIZE) {
        const chunk = explicitPaths.slice(i, i + CHUNK_SIZE);
        const addRes = await git.run(
          worktreePath,
          ["--literal-pathspecs", "add", "-A", "--", ...chunk],
          { env },
        );
        if (addRes.exitCode !== 0) {
          throw new Error(
            `git add -A (temp index) failed: ${addRes.stderr.trim() || addRes.stdout.trim()}`,
          );
        }
      }
    }
    const treeRes = await git.run(worktreePath, ["write-tree"], { env });
    if (treeRes.exitCode !== 0) {
      throw new Error(
        `git write-tree (temp index) failed: ${treeRes.stderr.trim() || treeRes.stdout.trim()}`,
      );
    }
    return treeRes.stdout.trim();
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Computes the working-tree tree hash anchored at `baseCommit`, staging only
 * the net-changed paths provided. For shared-soft/read-only workspaces this
 * excludes untouched baseline dirt so the frozen evidence hash is stable and
 * comparable during review.
 */
export async function computeBaselineFilteredTreeHash(
  git: GitExec,
  worktreePath: string,
  baseCommit: string,
  netChangedPaths: readonly string[],
): Promise<string> {
  return await computeTempIndexTreeHash(git, worktreePath, baseCommit, netChangedPaths);
}

/**
 * Collects the net-changed paths for a git-diff verification and computes the
 * matching result tree hash. Shared by KernelVerifier and live review hashing.
 */
export async function collectGitDiffSnapshot(params: {
  git: GitExec;
  worktreePath: string;
  baseCommit: string;
  baselineDirty?: Readonly<Record<string, string>>;
  otherActiveScopes?: readonly string[];
  ownInScope?: readonly string[];
  ownOutOfScope?: readonly string[];
}): Promise<GitDiffSnapshot> {
  const {
    git,
    worktreePath,
    baseCommit,
    baselineDirty,
    otherActiveScopes,
    ownInScope,
    ownOutOfScope,
  } = params;
  const diffPaths = await git.getDiffNameOnly(worktreePath, baseCommit);
  const statusPaths = parsePorcelainPaths(await git.getStatusPorcelain(worktreePath));

  const candidateSet = new Set<string>();
  for (const raw of [...diffPaths, ...statusPaths]) {
    const norm = normalizePath(raw);
    if (norm.length > 0) candidateSet.add(norm);
  }
  const candidates = [...candidateSet].sort();

  const normalizedOtherScopes = normalizeOtherScopes(otherActiveScopes);

  if (!baselineDirty && normalizedOtherScopes.length === 0) {
    // Worktree/remote-git: resultTreeHash must equal the future commit tree.
    const resultTreeHash = await computeTempIndexTreeHash(git, worktreePath, null);
    return {
      actualChangedPaths: candidates,
      baselineFilteredPaths: [],
      otherLeaseFilteredPaths: [],
      resultTreeHash,
    };
  }

  const normalizedOwnIn = (ownInScope ?? [])
    .map(normalizePath)
    .filter((p) => p.length > 0);

  const currentDirty = baselineDirty
    ? await captureDirtyFingerprints(git, worktreePath)
    : null;
  const actualChangedPaths: string[] = [];
  const baselineFilteredPaths: string[] = [];
  const otherLeaseFilteredPaths: string[] = [];
  for (const p of candidates) {
    // 1) Hard-blocked secret paths are never exempted by baselineDirty or otherActiveScopes.
    const hitsSecret = HARD_BLOCKED_SECRET_GLOBS.some((glob) =>
      matchesSecretGlob(p, glob),
    );
    if (hitsSecret) {
      actualChangedPaths.push(p);
      continue;
    }

    // 2) Pre-existing dirt untouched since lease issue (identical sha256 fingerprint).
    if (currentDirty !== null && baselineDirty !== undefined) {
      const baseFingerprint = baselineDirty[p];
      if (
        baseFingerprint !== undefined &&
        currentDirty[p] !== undefined &&
        currentDirty[p] === baseFingerprint
      ) {
        baselineFilteredPaths.push(p);
        continue;
      }
    }

    // 3) Paths belonging to another active write lease's inScope (only when not
    //    inside this task's own inScope). Own inScope∩outOfScope and unattributed
    //    outOfScope paths fall through to step 4 and are rejected by checkScopeCompliance.
    if (normalizedOtherScopes.length > 0) {
      const hitsOwnIn =
        normalizedOwnIn.length > 0 &&
        normalizedOwnIn.some((glob) => matchesGlob(p, glob));
      if (
        !hitsOwnIn &&
        normalizedOtherScopes.some((glob) => matchesGlob(p, glob))
      ) {
        otherLeaseFilteredPaths.push(p);
        continue;
      }
    }

    // 4) Remaining net diff path (validated strictly against inScope/outOfScope/secrets).
    actualChangedPaths.push(p);
  }

  const resultTreeHash = await computeBaselineFilteredTreeHash(
    git,
    worktreePath,
    baseCommit,
    actualChangedPaths,
  );
  return {
    actualChangedPaths,
    baselineFilteredPaths,
    otherLeaseFilteredPaths,
    resultTreeHash,
  };
}

/**
 * Canonical digest used for `verdictStartTreeHash` on artifact-bundle
 * evidence (AUD-04): `artifact:<sha256(canonical artifacts+assertions)>`.
 */
export function computeArtifactBundleDigest(params: {
  artifacts: readonly Pick<ArtifactEntry, "path" | "bytes" | "sha256">[];
  assertions: readonly Pick<AssertionResult, "name" | "passed" | "detail">[];
}): string {
  const canonical = {
    artifacts: [...params.artifacts]
      .map((a) => ({ bytes: a.bytes, path: a.path, sha256: a.sha256 }))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
    assertions: [...params.assertions]
      .map((a) => ({ detail: a.detail ?? "", name: a.name, passed: a.passed }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
  };
  const digest = createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
  return `artifact:${digest}`;
}

export class KernelVerifier {
  constructor(public readonly git: GitExec) {}

  /** Public helper for live review hashing (AUD-04 / P2-07). */
  async computeGitDiffSnapshot(params: {
    worktreePath: string;
    baseCommit: string;
    baselineDirty?: Readonly<Record<string, string>>;
    otherActiveScopes?: readonly string[];
    ownInScope?: readonly string[];
    ownOutOfScope?: readonly string[];
  }): Promise<GitDiffSnapshot> {
    return await collectGitDiffSnapshot({
      git: this.git,
      worktreePath: params.worktreePath,
      baseCommit: params.baseCommit,
      baselineDirty: params.baselineDirty,
      otherActiveScopes: params.otherActiveScopes,
      ownInScope: params.ownInScope,
      ownOutOfScope: params.ownOutOfScope,
    });
  }

  private async computeWorkingTreeHash(worktreePath: string): Promise<string> {
    return await computeTempIndexTreeHash(this.git, worktreePath, null);
  }

  async verifyGitDiffTask(params: {
    task: TaskContract;
    lease: AttemptLease;
    worktreePath: string;
    cacheEnv?: Record<string, string>;
    commandTimeoutMs?: number;
    /** Baseline fingerprints from worktree provisioning (AUD-19). */
    baselineDirty?: Readonly<Record<string, string>>;
    /** In-scope globs belonging to other active write leases in the same repo. */
    otherActiveScopes?: readonly string[];
  }): Promise<
    VerificationEvidence & {
      kind: "git-diff";
      baselineFilteredPaths: string[];
      otherLeaseFilteredPaths: string[];
    }
  > {
    const {
      task,
      lease,
      worktreePath,
      cacheEnv,
      commandTimeoutMs,
      otherActiveScopes,
    } = params;
    const baseCommit = lease.baseCommit ?? (await this.git.getHeadCommit(worktreePath));
    const leaseBaseline = (
      lease as AttemptLease & { baselineDirty?: Record<string, string> }
    ).baselineDirty;
    const baselineDirty = params.baselineDirty ?? leaseBaseline;
    const snapshot = await collectGitDiffSnapshot({
      git: this.git,
      worktreePath,
      baseCommit,
      baselineDirty,
      otherActiveScopes,
      ownInScope: task.inScope,
      ownOutOfScope: task.outOfScope,
    });
    const actualChangedPaths = snapshot.actualChangedPaths;
    const resultTreeHash = snapshot.resultTreeHash;
    const scope = this.checkScopeCompliance(
      actualChangedPaths,
      task.inScope,
      task.outOfScope,
    );

    const commandsRun: CommandRunResult[] = [];
    for (const command of task.verifyCommands) {
      const result = await runShellCommand(worktreePath, command, {
        timeoutMs: commandTimeoutMs,
        env: cacheEnv,
      });
      commandsRun.push(result);
    }

    const allCommandsPassed = commandsRun.every(
      (res) => res.exitCode === 0 && !res.timedOut,
    );

    return {
      kind: "git-diff",
      attemptId: lease.attemptId,
      baseCommit,
      resultTreeHash,
      actualChangedPaths,
      baselineFilteredPaths: snapshot.baselineFilteredPaths,
      otherLeaseFilteredPaths: snapshot.otherLeaseFilteredPaths,
      outOfScopeViolations: scope.violations,
      commandsRun,
      allPassed: scope.ok && allCommandsPassed,
      verifiedAt: Date.now(),
    };
  }

  async verifyArtifactBundleTask(params: {
    attemptId: string;
    expectedArtifacts: readonly ArtifactEntry[];
    artifactRootDir: string;
    assertions: readonly AssertionResult[];
  }): Promise<ArtifactBundleVerificationResult> {
    const { attemptId, expectedArtifacts, artifactRootDir, assertions } = params;
    const details: ArtifactBundleViolationDetail[] = [];
    const missingArtifacts: string[] = [];
    const failedAssertions: string[] = [];

    for (const expected of expectedArtifacts) {
      let absPath: string;
      try {
        absPath = this.git.assertPathInsideRoot(artifactRootDir, expected.path);
      } catch {
        missingArtifacts.push(expected.path);
        details.push({
          kind: "artifact",
          path: expected.path,
          reason: "path escapes the artifact root",
        });
        continue;
      }

      try {
        const info = await fs.stat(absPath);
        if (!info.isFile()) {
          details.push({
            kind: "artifact",
            path: expected.path,
            reason: "not a regular file",
          });
          continue;
        }
        if (info.size !== expected.bytes) {
          details.push({
            kind: "artifact",
            path: expected.path,
            reason: `byte size mismatch (expected ${expected.bytes}, got ${info.size})`,
          });
          continue;
        }
        const data = await fs.readFile(absPath);
        const actualSha = createHash("sha256").update(data).digest("hex");
        if (actualSha !== expected.sha256) {
          details.push({
            kind: "artifact",
            path: expected.path,
            reason: `sha256 mismatch (expected ${expected.sha256}, got ${actualSha})`,
          });
        }
      } catch {
        missingArtifacts.push(expected.path);
        details.push({
          kind: "artifact",
          path: expected.path,
          reason: "file is missing or unreadable",
        });
      }
    }

    for (const assertion of assertions) {
      if (!assertion.passed) {
        failedAssertions.push(assertion.name);
        details.push({
          kind: "assertion",
          name: assertion.name,
          reason:
            assertion.detail && assertion.detail.trim().length > 0
              ? `failed (${assertion.detail})`
              : "failed",
        });
      }
    }

    if (expectedArtifacts.length === 0 && assertions.length === 0) {
      details.push({
        kind: "bundle",
        reason: "at least one of artifacts or assertions must be non-empty",
      });
    }

    const violations = details.map((detail) => {
      if (detail.kind === "artifact") {
        return `artifact ${detail.path ?? "<unknown>"}: ${detail.reason}`;
      }
      if (detail.kind === "assertion") {
        return `assertion ${detail.name ?? "<unknown>"}: ${detail.reason}`;
      }
      return `bundle: ${detail.reason}`;
    });
    const allPassed = violations.length === 0;

    return {
      kind: "artifact-bundle",
      attemptId,
      artifacts: [...expectedArtifacts],
      assertions: [...assertions],
      allPassed,
      verifiedAt: Date.now(),
      violations,
      missingArtifacts,
      failedAssertions,
      details,
    };
  }

  checkScopeCompliance(
    changedPaths: readonly string[],
    inScope: readonly string[],
    outOfScope: readonly string[],
  ): { ok: boolean; violations: string[] } {
    const normalizedIn = inScope.map(normalizePath).filter((p) => p.length > 0);
    const normalizedOut = outOfScope.map(normalizePath).filter((p) => p.length > 0);
    const violations = new Set<string>();

    for (const raw of changedPaths) {
      const p = normalizePath(raw);
      if (p.length === 0) continue;

      const explicitlyPinned = normalizedIn.some(
        (pat) => !hasWildcard(pat) && pat === p,
      );

      // Secret globs strictly override wildcard inScope unless exact literal file is pinned.
      const hitsSecret = HARD_BLOCKED_SECRET_GLOBS.some((glob) =>
        matchesSecretGlob(p, glob),
      );
      if (hitsSecret && !explicitlyPinned) {
        violations.add(p);
        continue;
      }

      // outOfScope strictly overrides inScope (inScope \ outOfScope).
      const hitsOutOfScope = normalizedOut.some((glob) => matchesGlob(p, glob));
      if (hitsOutOfScope) {
        violations.add(p);
        continue;
      }

      if (normalizedIn.length > 0) {
        const hitsInScope = normalizedIn.some((glob) => matchesGlob(p, glob));
        if (!hitsInScope) {
          violations.add(p);
        }
      }
    }

    const sortedViolations = [...violations].sort();
    return {
      ok: sortedViolations.length === 0,
      violations: sortedViolations,
    };
  }

  assertReviewPreconditions(params: {
    reviewerRef: AgentRef;
    reviewerRole: string;
    reviewedTask: TaskContract;
    /**
     * Live expected digest:
     * - git-diff: baseline-filtered result tree hash (nullable/omitted for
     *   branchless read-only/shared-soft legacy evidence);
     * - artifact-bundle: `artifact:<digest>` (or nullable/omitted).
     */
    expectedTreeHash?: string | null;
  }): KernelResult<void> {
    const { reviewerRef, reviewerRole, reviewedTask } = params;
    const expected = params.expectedTreeHash?.trim() ?? "";

    if (
      reviewedTask.authorAgentRef !== null &&
      agentRefEquals(reviewedTask.authorAgentRef, reviewerRef)
    ) {
      return err(
        "ERR_SELF_REVIEW_FORBIDDEN",
        `Reviewer agent cannot review its own task "${reviewedTask.id}"`,
        { taskId: reviewedTask.id },
      );
    }

    if (
      reviewedTask.authorRole !== null &&
      reviewedTask.authorRole === reviewerRole
    ) {
      return err(
        "ERR_SELF_REVIEW_FORBIDDEN",
        `Reviewer role "${reviewerRole}" cannot review its own task "${reviewedTask.id}"`,
        { taskId: reviewedTask.id, reviewerRole },
      );
    }

    const evidence = reviewedTask.evidence;
    if (!evidence) {
      return err(
        "ERR_TREE_HASH_DRIFT",
        `Reviewed task "${reviewedTask.id}" lacks verification evidence`,
        { taskId: reviewedTask.id },
      );
    }

    if (evidence.kind === "git-diff") {
      if (evidence.resultTreeHash.trim().length === 0) {
        return err(
          "ERR_TREE_HASH_DRIFT",
          `Reviewed task "${reviewedTask.id}" has git-diff evidence without resultTreeHash`,
          { taskId: reviewedTask.id },
        );
      }
      if (!evidence.allPassed) {
        return err(
          "ERR_VERIFY_FAILED",
          `Reviewed task "${reviewedTask.id}" has failing git-diff verification evidence`,
          { taskId: reviewedTask.id },
        );
      }
      if (expected.startsWith("artifact:")) {
        return err(
          "ERR_TREE_HASH_DRIFT",
          `Git-diff evidence for "${reviewedTask.id}" cannot be verified against artifact digest ${expected}`,
          { taskId: reviewedTask.id, expectedTreeHash: expected },
        );
      }
      if (expected.length > 0) {
        if (evidence.resultTreeHash !== expected) {
          return err(
            "ERR_TREE_HASH_DRIFT",
            `Tree hash drift on "${reviewedTask.id}": expected ${expected}, evidence has ${evidence.resultTreeHash}`,
            {
              taskId: reviewedTask.id,
              expectedTreeHash: expected,
              actualTreeHash: evidence.resultTreeHash,
            },
          );
        }
        return ok(undefined);
      }
      // Branchless read-only/shared-soft reviews have no branch lease. Their
      // evidence carries the baseline-filtered result tree hash; live comparison
      // is supplied by computeLiveTreeHash with the same baselineDirty map.
      if (
        reviewedTask.isolation === "read-only" ||
        reviewedTask.isolation === "shared-soft" ||
        reviewedTask.isolation === "remote-env"
      ) {
        return ok(undefined);
      }
      return err(
        "ERR_TREE_HASH_DRIFT",
        `Reviewed task "${reviewedTask.id}" requires a live baseline-filtered result tree hash for review`,
        { taskId: reviewedTask.id, isolation: reviewedTask.isolation },
      );
    }

    if (evidence.kind === "artifact-bundle") {
      const bundleDetails: ArtifactBundleViolationDetail[] = [];
      if (evidence.artifacts.length === 0 && evidence.assertions.length === 0) {
        bundleDetails.push({
          kind: "bundle",
          reason: "artifact-bundle evidence must include artifacts or assertions",
        });
      }
      for (const artifact of evidence.artifacts) {
        if (artifact.path.trim().length === 0) {
          bundleDetails.push({
            kind: "artifact",
            path: artifact.path,
            reason: "artifact path is empty",
          });
        }
        if (!/^[a-f0-9]{64}$/.test(artifact.sha256)) {
          bundleDetails.push({
            kind: "artifact",
            path: artifact.path,
            reason: "artifact sha256 is not a lowercase 64-hex digest",
          });
        }
        if (!Number.isInteger(artifact.bytes) || artifact.bytes < 0) {
          bundleDetails.push({
            kind: "artifact",
            path: artifact.path,
            reason: "artifact byte size must be a non-negative integer",
          });
        }
      }
      for (const assertion of evidence.assertions) {
        if (assertion.name.trim().length === 0) {
          bundleDetails.push({
            kind: "assertion",
            name: assertion.name,
            reason: "assertion name is empty",
          });
        }
        if (!assertion.passed) {
          bundleDetails.push({
            kind: "assertion",
            name: assertion.name,
            reason:
              assertion.detail && assertion.detail.trim().length > 0
                ? `failed (${assertion.detail})`
                : "failed",
          });
        }
      }
      if (!evidence.allPassed && bundleDetails.length === 0) {
        bundleDetails.push({
          kind: "bundle",
          reason: "verification evidence is not allPassed",
        });
      }
      if (bundleDetails.length > 0) {
        const violations = bundleDetails.map((detail) =>
          detail.kind === "artifact"
            ? `artifact ${detail.path ?? "<unknown>"}: ${detail.reason}`
            : detail.kind === "assertion"
              ? `assertion ${detail.name ?? "<unknown>"}: ${detail.reason}`
              : `bundle: ${detail.reason}`,
        );
        return err(
          "ERR_VERIFY_FAILED",
          `Artifact-bundle evidence for "${reviewedTask.id}" is invalid: ${violations.join("; ")}`,
          { taskId: reviewedTask.id, violations },
        );
      }

      if (expected.length === 0) return ok(undefined);
      if (!expected.startsWith("artifact:")) {
        return err(
          "ERR_TREE_HASH_DRIFT",
          `Artifact-bundle evidence for "${reviewedTask.id}" cannot be verified against git tree hash ${expected}`,
          { taskId: reviewedTask.id, expectedTreeHash: expected },
        );
      }
      const digest = expected.slice("artifact:".length);
      const bundleDigest = computeArtifactBundleDigest(evidence);
      const acceptedDigests = new Set<string>([bundleDigest.slice("artifact:".length)]);
      for (const artifact of evidence.artifacts) acceptedDigests.add(artifact.sha256);
      if (!/^[A-Za-z0-9._:@+/-]+$/.test(digest) || !acceptedDigests.has(digest)) {
        return err(
          "ERR_TREE_HASH_DRIFT",
          `Artifact digest drift on "${reviewedTask.id}": expected ${expected}, evidence bundle is ${bundleDigest}`,
          {
            taskId: reviewedTask.id,
            expectedTreeHash: expected,
            actualTreeHash: bundleDigest,
            artifactSha256s: evidence.artifacts.map((artifact) => artifact.sha256),
          },
        );
      }
      return ok(undefined);
    }

    return err(
      "ERR_TREE_HASH_DRIFT",
      `Unsupported verification evidence kind on "${reviewedTask.id}"`,
      { taskId: reviewedTask.id },
    );
  }
}
