import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GitExec } from "@baton/isolation";
import { cleanupTempDirs, commitFile, createTempGitRepo } from "./helpers.js";

describe("isolation/GitExec", () => {
  const git = new GitExec();
  const tempDirs: string[] = [];

  async function makeRepo(): Promise<string> {
    const dir = await createTempGitRepo(git, "orch-git-test-");
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    await cleanupTempDirs(tempDirs);
  });

  it("reads HEAD commit, tree hash, porcelain status (unquoted UTF-8), and diff names", async () => {
    const repo = await makeRepo();
    const base = await git.getHeadCommit(repo);
    expect(base).toMatch(/^[a-f0-9]{40}$/);

    const tree = await git.writeTree(repo);
    expect(tree).toMatch(/^[a-f0-9]{40}$/);

    const next = await commitFile(git, repo, "src/app.ts", "export const v = 2;\n", "bump v");
    const changed = await git.getDiffNameOnly(repo, base);
    expect(changed).toEqual(["src/app.ts"]);
    expect(next).not.toBe(base);

    const unicodeFile = "src/文档.txt";
    await fs.writeFile(path.join(repo, unicodeFile), "你好\n", "utf8");
    const status = await git.getStatusPorcelain(repo);
    expect(status).toContain(`?? ${unicodeFile}`);
  });

  it("allows paths inside root and rejects traversal, sibling prefix, absolute escapes, and null bytes", () => {
    const root = path.join(os.tmpdir(), "orch-root-check");
    expect(git.assertPathInsideRoot(root, root)).toBe(path.resolve(root));
    expect(git.assertPathInsideRoot(root, "src/a.ts")).toBe(
      path.resolve(root, "src", "a.ts"),
    );
    expect(git.assertPathInsideRoot(root, path.join(root, "src", "b.ts"))).toBe(
      path.resolve(root, "src", "b.ts"),
    );

    expect(() => git.assertPathInsideRoot(root, "../escape")).toThrow(/Path escapes root/);
    expect(() => git.assertPathInsideRoot(root, `${root}-sibling/file.ts`)).toThrow(
      /Path escapes root/,
    );
    expect(() => git.assertPathInsideRoot(root, path.join(os.tmpdir(), "outside.ts"))).toThrow(
      /Path escapes root/,
    );
    expect(() => git.assertPathInsideRoot(root, "src/bad\0file.ts")).toThrow(
      /Invalid target path/,
    );
  });

  it("injects default non-interactive git env and forwards explicit env overrides", async () => {
    const repo = await makeRepo();
    const res = await git.run(
      repo,
      ["var", "GIT_AUTHOR_IDENT"],
      {
        env: {
          GIT_AUTHOR_NAME: "Env Override",
          GIT_AUTHOR_EMAIL: "env@orchestrator.local",
        },
      },
    );
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("Env Override <env@orchestrator.local>");
    expect(res.timedOut).toBe(false);
  });

  it("honors pre-aborted AbortSignal and returns exitCode 130 without spawning", async () => {
    const repo = await makeRepo();
    const controller = new AbortController();
    controller.abort();
    const res = await git.run(repo, ["status"], { signal: controller.signal });
    expect(res.exitCode).toBe(130);
    expect(res.timedOut).toBe(false);
  });

  it("terminates slow git commands when timeoutMs expires", async () => {
    const repo = await makeRepo();
    const res = await git.run(
      repo,
      ["-c", "alias.hang=!sleep 5", "hang"],
      { timeoutMs: 120 },
    );
    expect(res.timedOut).toBe(true);
    expect(res.exitCode).toBe(124);
  });

  it("terminates in-flight git command when AbortSignal fires", async () => {
    const repo = await makeRepo();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 120);
    try {
      const res = await git.run(
        repo,
        ["-c", "alias.hang=!sleep 5", "hang"],
        { signal: controller.signal, timeoutMs: 5_000 },
      );
      expect(res.exitCode).toBe(130);
      expect(res.timedOut).toBe(false);
    } finally {
      clearTimeout(timer);
    }
  });

  it("truncates oversized command output cleanly while preserving UTF-8 boundaries", async () => {
    const repo = await makeRepo();
    const payload = "甲乙丙丁".repeat(120);
    const res = await git.run(
      repo,
      ["-c", `alias.chatty=!printf '%s' '${payload}'`, "chatty"],
      { maxOutputBytes: 180 },
    );
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("...[truncated ");
    expect(Buffer.byteLength(res.stdout, "utf8")).toBeLessThanOrEqual(180);
    expect(res.stdout).not.toContain("\uFFFD");
  });

  it("throws contextual errors when helper git commands fail outside a repository", async () => {
    const plainDir = await fs.mkdtemp(path.join(os.tmpdir(), "orch-non-git-"));
    tempDirs.push(plainDir);
    await expect(git.getHeadCommit(plainDir)).rejects.toThrow(/git rev-parse HEAD failed/);
    await expect(git.getStatusPorcelain(plainDir)).rejects.toThrow(/git status --porcelain failed/);
    await expect(git.writeTree(plainDir)).rejects.toThrow(/git write-tree failed/);
  });
});
