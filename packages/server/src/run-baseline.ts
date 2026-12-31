import { appendFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { GitExec } from "@baton/isolation";
import {
  TRACKABLE_CONFIG_ALLOWLIST_GLOBS,
  captureDirtyFingerprints,
  isHardBlockedSecretPath,
  matchesGlob,
  normalizePath,
} from "@baton/isolation";

export interface RunBaseSnapshot {
  head: string | null;
  snapshotCommit: string | null;
  dirty: Record<string, string>;
}

const RUNTIME_EXCLUDE_LINES = [".orchestrator/runs/", ".baton/runs/"] as const;
const RUNTIME_EXCLUDE_MARKER = "# Baton orchestrator runtime files (not user changes)";

async function ensureRuntimeStorageIgnored(git: GitExec, repoRoot: string): Promise<void> {
  const common = await git.run(repoRoot, ["rev-parse", "--git-common-dir"]);
  if (common.exitCode !== 0) throw new Error(`Unable to locate Git common directory: ${common.stderr.trim()}`);
  const commonDir = path.resolve(repoRoot, common.stdout.trim());
  const infoDir = path.join(commonDir, "info");
  const excludePath = path.join(infoDir, "exclude");
  await mkdir(infoDir, { recursive: true });
  const existing = await readFile(excludePath, "utf8").catch(() => "");
  if (RUNTIME_EXCLUDE_LINES.every((line) => existing.split(/\r?\n/).includes(line))) return;
  const addition = [
    ...(existing.length > 0 && !existing.endsWith("\n") ? [""] : []),
    RUNTIME_EXCLUDE_MARKER,
    ...RUNTIME_EXCLUDE_LINES.filter((line) => !existing.split(/\r?\n/).includes(line)),
  ];
  await appendFile(excludePath, `${addition.join("\n")}\n`, "utf8");
}

/** Write an ephemeral full working-tree Git tree without touching HEAD/index. */
export async function captureCurrentWorkingTree(
  git: GitExec,
  repoRoot: string,
  baseRef = "HEAD",
): Promise<{ head: string; tree: string }> {
  const tempDir = await mkdtemp(path.join(tmpdir(), "baton-current-tree-"));
  const env: NodeJS.ProcessEnv = { GIT_INDEX_FILE: path.join(tempDir, "index") };
  try {
    const head = await runChecked(git, repoRoot, ["rev-parse", "--verify", `${baseRef}^{commit}`], {});
    await runChecked(git, repoRoot, ["read-tree", head], env);
    const status = await git.run(
      repoRoot,
      ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
      { env, maxOutputBytes: 32 * 1024 * 1024 },
    );
    if (status.exitCode !== 0) {
      throw new Error(`status failed while capturing current review tree: ${status.stderr.trim() || status.stdout.trim()}`);
    }
    const paths = parseStatusPaths(Buffer.from(status.stdout, "utf8"));
    for (let offset = 0; offset < paths.length; offset += 256) {
      await runChecked(git, repoRoot, ["add", "-A", "--", ...paths.slice(offset, offset + 256)], env);
    }
    const tree = await runChecked(git, repoRoot, ["write-tree"], env);
    return { head, tree };
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function assertSafeRunId(runId: string): void {
  if (!/^[A-Za-z0-9._-]+$/.test(runId)) {
    throw new Error(`Invalid runId for baseline ref: ${JSON.stringify(runId)}`);
  }
}

function parseStatusPaths(porcelain: Buffer): string[] {
  const fields = porcelain.toString("utf8").split("\0");
  const paths = new Set<string>();
  for (let index = 0; index < fields.length; index += 1) {
    const entry = fields[index] ?? "";
    if (entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const add = (raw: string): void => {
      const normalized = normalizePath(raw);
      if (!normalized) return;
      const trackableConfig = TRACKABLE_CONFIG_ALLOWLIST_GLOBS.some((glob) =>
        matchesGlob(normalized, glob),
      );
      if (/^(?:\.orchestrator|\.baton)\/runs(?:\/|$)/.test(normalized)) return;
      if (isHardBlockedSecretPath(normalized) && !trackableConfig) return;
      paths.add(normalized);
    };
    add(entry.slice(3));
    if (xy.includes("R") || xy.includes("C")) {
      const previous = fields[index + 1];
      if (previous) add(previous);
      index += 1;
    }
  }
  return [...paths].sort();
}

async function runChecked(
  git: GitExec,
  cwd: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<string> {
  const result = await git.run(cwd, args, { env, maxOutputBytes: 4 * 1024 * 1024 });
  if (result.exitCode !== 0) {
    throw new Error(
      `${args[0]} failed while capturing run baseline: ${result.stderr.trim() || result.stdout.trim()}`,
    );
  }
  return result.stdout.trim();
}

/** Persist the launch snapshot and a ref protecting it from Git GC. */
export async function captureRunBaseSnapshot(params: {
  git: GitExec;
  repoRoot: string;
  runId: string;
}): Promise<RunBaseSnapshot> {
  const { git, repoRoot, runId } = params;
  assertSafeRunId(runId);
  await ensureRuntimeStorageIgnored(git, repoRoot);
  const dirty = await captureDirtyFingerprints(git, repoRoot).catch(() => ({}));
  const head = await git.getHeadCommit(repoRoot).catch(() => null);
  if (!head) return { head: null, snapshotCommit: null, dirty };

  const { tree } = await captureCurrentWorkingTree(git, repoRoot, head);
  const commit = await runChecked(
    git,
    repoRoot,
    [
      "-c", "user.name=Baton",
      "-c", "user.email=baton@localhost",
      "-c", "commit.gpgsign=false",
      "commit-tree", tree,
      "-p", head,
      "-m", `baton(${runId}): launch working-tree baseline`,
    ],
    {},
  );
  await runChecked(
    git,
    repoRoot,
    ["update-ref", `refs/baton/${runId}/run-base`, commit],
    {},
  );
  return { head, snapshotCommit: commit, dirty };
}
