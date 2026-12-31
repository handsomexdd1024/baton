import { promises as fs } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GitExec, KernelVerifier } from "@baton/isolation";
import { makeRunState } from "../../core/test/fixtures.js";
import { cleanupTempDirs, createTempGitRepo } from "../../isolation/test/helpers.js";
import {
  captureCurrentWorkingTree,
  captureRunBaseSnapshot,
  type RunBaseSnapshot,
} from "../src/run-baseline.js";
import { computeFinalReviewTarget } from "../src/run-review.js";

async function gitText(git: GitExec, repoRoot: string, args: string[]): Promise<string> {
  const result = await git.run(repoRoot, args);
  expect(result.exitCode, result.stderr).toBe(0);
  return result.stdout.trim();
}

describe("run launch working-tree baseline", () => {
  const git = new GitExec();
  const verifier = new KernelVerifier(git);
  const tempDirs: string[] = [];

  afterEach(async () => {
    await cleanupTempDirs(tempDirs);
  });

  async function setup(): Promise<{ repoRoot: string; initialHead: string }> {
    const repoRoot = await createTempGitRepo(git, "baton-run-baseline-");
    tempDirs.push(repoRoot);
    return { repoRoot, initialHead: (await git.getHeadCommit(repoRoot))! };
  }

  function stateFor(repoRoot: string, snapshot: RunBaseSnapshot) {
    return makeRunState({
      mode: "team",
      repoRoot,
      runBaseHead: snapshot.head,
      runBaseSnapshotCommit: snapshot.snapshotCommit,
      runBaseDirty: snapshot.dirty,
    });
  }

  it("keeps unchanged launch-time tracked dirt and untracked files out of the run diff", async () => {
    const { repoRoot, initialHead } = await setup();
    const trackedDraft = "# This user draft predates the run\n";
    await fs.writeFile(path.join(repoRoot, "README.md"), trackedDraft, "utf8");
    await fs.mkdir(path.join(repoRoot, "drafts"), { recursive: true });
    await fs.writeFile(path.join(repoRoot, "drafts", "notes.txt"), "Untracked launch notes\n", "utf8");
    const snapshot = await captureRunBaseSnapshot({
      git,
      repoRoot,
      runId: "run-base-unchanged",
    });

    expect(snapshot.dirty).toHaveProperty("README.md");
    expect(snapshot.dirty).toHaveProperty("drafts/notes.txt");
    const target = await computeFinalReviewTarget(verifier, stateFor(repoRoot, snapshot), "run");
    expect(target.changedPaths).toEqual([]);
    expect(target.head).toBe(initialHead);
    expect(target.treeHash).toBeNull();
    const current = await captureCurrentWorkingTree(git, repoRoot);
    expect(await gitText(git, repoRoot, [
      "diff",
      "--name-only",
      snapshot.snapshotCommit!,
      current.tree,
    ])).toBe("");
    await expect(fs.readFile(path.join(repoRoot, "README.md"), "utf8")).resolves.toBe(trackedDraft);
    await expect(fs.readFile(path.join(repoRoot, "drafts", "notes.txt"), "utf8")).resolves.toBe(
      "Untracked launch notes\n",
    );
  });

  it("reports a launch-time dirty file that is subsequently restored to HEAD", async () => {
    const { repoRoot, initialHead } = await setup();
    const readmePath = path.join(repoRoot, "README.md");
    const committedReadme = await fs.readFile(readmePath, "utf8");
    await fs.writeFile(readmePath, "Launch-time draft that the run removes\n", "utf8");
    const snapshot = await captureRunBaseSnapshot({
      git,
      repoRoot,
      runId: "run-base-restored",
    });

    await fs.writeFile(readmePath, committedReadme, "utf8");
    const target = await computeFinalReviewTarget(verifier, stateFor(repoRoot, snapshot), "run");
    const headTree = await gitText(git, repoRoot, ["rev-parse", `${initialHead}^{tree}`]);

    expect(target.changedPaths).toEqual(["README.md"]);
    expect(target.treeHash).toBe(headTree);
    expect(await gitText(git, repoRoot, [
      "diff",
      "--name-only",
      snapshot.snapshotCommit!,
      target.treeHash,
    ])).toBe("README.md");
  });

  it("keeps the user's HEAD and real staged index unchanged while snapshotting untracked files", async () => {
    const { repoRoot } = await setup();
    const stagedReadme = "README already staged by the user\n";
    await fs.writeFile(path.join(repoRoot, "README.md"), stagedReadme, "utf8");
    expect((await git.run(repoRoot, ["add", "README.md"])).exitCode).toBe(0);
    await fs.mkdir(path.join(repoRoot, "drafts"), { recursive: true });
    await fs.writeFile(path.join(repoRoot, "drafts", "scratch.txt"), "Untracked scratch\n", "utf8");

    const headBefore = await git.getHeadCommit(repoRoot);
    const indexTreeBefore = await gitText(git, repoRoot, ["write-tree"]);
    const snapshot = await captureRunBaseSnapshot({
      git,
      repoRoot,
      runId: "run-base-index-isolation",
    });

    expect(await git.getHeadCommit(repoRoot)).toBe(headBefore);
    expect(await gitText(git, repoRoot, ["write-tree"])).toBe(indexTreeBefore);
    const snapshotFiles = await gitText(git, repoRoot, [
      "ls-tree",
      "-r",
      "--name-only",
      snapshot.snapshotCommit!,
    ]);
    expect(snapshotFiles.split("\n")).toContain("drafts/scratch.txt");
    expect(await gitText(git, repoRoot, [
      "show",
      `${snapshot.snapshotCommit}:README.md`,
    ])).toBe(stagedReadme.trim());
    expect(await gitText(git, repoRoot, [
      "rev-parse",
      "refs/baton/run-base-index-isolation/run-base",
    ])).toBe(snapshot.snapshotCommit);
  });
});
