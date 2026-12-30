import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  GitExec,
  KernelVerifier,
  WorktreeManager,
  computeArtifactBundleDigest,
  runShellCommand,
} from "@baton/isolation";
import type { ArtifactEntry, AgentRef } from "@baton/protocol";
import { cleanupTempDirs, createTempGitRepo, makeLease, makeTask } from "./helpers.js";

function sha256Hex(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

describe("isolation/KernelVerifier", () => {
  const git = new GitExec();
  const verifier = new KernelVerifier(git);
  const tempDirs: string[] = [];

  async function setupRepo(): Promise<{ repo: string; manager: WorktreeManager }> {
    const repo = await createTempGitRepo(git, "orch-ver-test-");
    tempDirs.push(repo);
    return { repo, manager: new WorktreeManager(git, repo) };
  }

  afterEach(async () => {
    await cleanupTempDirs(tempDirs);
  });

  it("enforces inScope, outOfScope override, and hard-blocked secret globs unless literally pinned", () => {
    expect(
      verifier.checkScopeCompliance(
        ["packages/isolation/test/a.test.ts"],
        ["packages/isolation/test/**"],
        ["packages/isolation/src/**"],
      ),
    ).toEqual({ ok: true, violations: [] });

    // outOfScope overrides inScope.
    expect(
      verifier.checkScopeCompliance(
        ["packages/isolation/src/worktree.ts"],
        ["packages/isolation/**"],
        ["packages/isolation/src/**"],
      ),
    ).toEqual({ ok: false, violations: ["packages/isolation/src/worktree.ts"] });

    // Secret globs block wildcard matches, including nested .env.
    expect(
      verifier.checkScopeCompliance(
        ["apps/web/.env", "certs/server.key", ".orchestrator/runs/a.json"],
        ["**"],
        [],
      ),
    ).toEqual({
      ok: false,
      violations: [".orchestrator/runs/a.json", "apps/web/.env", "certs/server.key"],
    });

    // Exact literal pin in inScope permits a blocked secret path.
    expect(
      verifier.checkScopeCompliance([".env.example"], [".env.example"], []),
    ).toEqual({ ok: true, violations: [] });
  });

  it("verifyGitDiffTask matches committed treeHash in worktree mode and flags scope or command failures", async () => {
    const { manager } = await setupRepo();
    const { baseCommit } = await manager.ensureIntegrationBranch("run-1", "main");
    const ws = await manager.provisionWorkspace(
      "run-1",
      makeTask({ id: "t-ver", isolation: "worktree" }),
    );
    const wt = ws.worktreePath!;

    await fs.writeFile(path.join(wt, "src", "app.ts"), "export const v = 2;\n", "utf8");
    const passRes = await verifier.verifyGitDiffTask({
      task: makeTask({
        id: "t-ver",
        inScope: ["src/**"],
        verifyCommands: ["node -e \"process.exit(0)\""],
      }),
      lease: makeLease({ baseCommit, worktreePath: wt, branchName: ws.branchName }),
      worktreePath: wt,
    });
    expect(passRes.allPassed).toBe(true);
    expect(passRes.actualChangedPaths).toEqual(["src/app.ts"]);
    expect(passRes.outOfScopeViolations).toEqual([]);

    const committed = await manager.commitTaskChanges(wt, "apply change");
    expect(passRes.resultTreeHash).toBe(committed.treeHash);

    const failRes = await verifier.verifyGitDiffTask({
      task: makeTask({
        id: "t-ver",
        inScope: ["src/other.ts"],
        verifyCommands: ["node -e \"process.exit(2)\""],
      }),
      lease: makeLease({ baseCommit, worktreePath: wt, branchName: ws.branchName }),
      worktreePath: wt,
    });
    expect(failRes.allPassed).toBe(false);
    expect(failRes.outOfScopeViolations).toEqual(["src/app.ts"]);
    expect(failRes.commandsRun[0]?.exitCode).toBe(2);
    expect(failRes.commandsRun[0]?.passed).toBe(false);
  });

  it("filters untouched baseline dirt in shared-soft mode and catches edits to pre-existing dirty files", async () => {
    const { repo, manager } = await setupRepo();

    // Seed pre-existing dirt before provisioning shared-soft workspace.
    await fs.writeFile(path.join(repo, "README.md"), "# Pre-existing dirt\n", "utf8");
    await fs.writeFile(path.join(repo, "src", "other.ts"), "export const o = 99;\n", "utf8");

    const ws = await manager.provisionWorkspace(
      "run-soft",
      makeTask({ isolation: "shared-soft", inScope: ["src/**"] }),
    );

    // Task modifies only src/app.ts and leaves README.md + src/other.ts untouched.
    await fs.writeFile(path.join(repo, "src", "app.ts"), "export const v = 42;\n", "utf8");
    const res = await verifier.verifyGitDiffTask({
      task: makeTask({ isolation: "shared-soft", inScope: ["src/**"] }),
      lease: makeLease({ baseCommit: ws.baseCommit, worktreePath: repo }),
      worktreePath: repo,
      baselineDirty: ws.baselineDirty,
    });
    expect(res.allPassed).toBe(true);
    expect(res.actualChangedPaths).toEqual(["src/app.ts"]);
    expect(res.baselineFilteredPaths).toEqual(["README.md", "src/other.ts"]);

    // Touching the pre-existing dirty out-of-scope file turns it into a net violation.
    await fs.writeFile(path.join(repo, "README.md"), "# Mutated by task\n", "utf8");
    const drift = await verifier.verifyGitDiffTask({
      task: makeTask({ isolation: "shared-soft", inScope: ["src/**"] }),
      lease: makeLease({ baseCommit: ws.baseCommit, worktreePath: repo }),
      worktreePath: repo,
      baselineDirty: ws.baselineDirty,
    });
    expect(drift.allPassed).toBe(false);
    expect(drift.actualChangedPaths).toEqual(["README.md", "src/app.ts"]);
    expect(drift.outOfScopeViolations).toEqual(["README.md"]);
    expect(drift.resultTreeHash).not.toBe(res.resultTreeHash);
  });

  it("filters otherActiveScopes into otherLeaseFilteredPaths with strict priority over secrets, baselineDirty, and outOfScope", async () => {
    const { repo, manager } = await setupRepo();

    // Pre-existing dirty files before lease issuance:
    // - README.md (unchanged baseline -> baselineFilteredPaths even if in otherActiveScopes)
    // - .env (secret -> NEVER exempted by baselineDirty or otherActiveScopes)
    await fs.writeFile(path.join(repo, "README.md"), "# Unchanged baseline\n", "utf8");
    await fs.writeFile(path.join(repo, ".env"), "SECRET=1\n", "utf8");
    const ws = await manager.provisionWorkspace(
      "run-other",
      makeTask({ isolation: "shared-soft", inScope: ["src/a/**"] }),
    );

    // Peer writes inside otherActiveScopes ("src/b/**"), task writes inside "src/a/**".
    await fs.mkdir(path.join(repo, "src", "a"), { recursive: true });
    await fs.mkdir(path.join(repo, "src", "b"), { recursive: true });
    await fs.writeFile(path.join(repo, "src", "a", "mine.ts"), "export const a = 1;\n", "utf8");
    await fs.writeFile(path.join(repo, "src", "b", "peer.ts"), "export const b = 2;\n", "utf8");
    await fs.mkdir(path.join(repo, "certs"), { recursive: true });
    await fs.writeFile(path.join(repo, "certs", "server.key"), "KEYDATA\n", "utf8");

    // 1) Secret files (.env untouched in baselineDirty AND certs/server.key listed in otherActiveScopes)
    //    must ALWAYS fail verification and never be exempted.
    const withSecrets = await verifier.verifyGitDiffTask({
      task: makeTask({ isolation: "shared-soft", inScope: ["src/a/**"] }),
      lease: makeLease({ baseCommit: ws.baseCommit, worktreePath: repo }),
      worktreePath: repo,
      baselineDirty: ws.baselineDirty,
      otherActiveScopes: ["README.md", "src/b/**", "certs/server.key", ".env"],
    });
    expect(withSecrets.allPassed).toBe(false);
    expect(withSecrets.baselineFilteredPaths).toEqual(["README.md"]);
    expect(withSecrets.otherLeaseFilteredPaths).toEqual(["src/b/peer.ts"]);
    expect(withSecrets.actualChangedPaths).toEqual([".env", "certs/server.key", "src/a/mine.ts"]);
    expect(withSecrets.outOfScopeViolations).toEqual([".env", "certs/server.key"]);

    // 2) After removing secrets, peer file is cleanly filtered into otherLeaseFilteredPaths and passes.
    await fs.rm(path.join(repo, ".env"));
    await fs.rm(path.join(repo, "certs", "server.key"));
    const clean = await verifier.verifyGitDiffTask({
      task: makeTask({ isolation: "shared-soft", inScope: ["src/a/**"] }),
      lease: makeLease({ baseCommit: ws.baseCommit, worktreePath: repo }),
      worktreePath: repo,
      baselineDirty: ws.baselineDirty,
      otherActiveScopes: ["README.md", "src/b/**"],
    });
    expect(clean.allPassed).toBe(true);
    expect(clean.baselineFilteredPaths).toEqual(["README.md"]);
    expect(clean.otherLeaseFilteredPaths).toEqual(["src/b/peer.ts"]);
    expect(clean.actualChangedPaths).toEqual(["src/a/mine.ts"]);
    expect(clean.outOfScopeViolations).toEqual([]);

    // 3a) W1-H1: Disjoint sibling outOfScope coexistence — Task A puts sibling's
    //     module (src/b/**) in outOfScope; peer writes inside otherActiveScopes
    //     must still be cleanly attributed to otherLeaseFilteredPaths.
    const siblingOutCoexist = await verifier.verifyGitDiffTask({
      task: makeTask({
        isolation: "shared-soft",
        inScope: ["src/a/**"],
        outOfScope: ["src/b/peer.ts"],
      }),
      lease: makeLease({ baseCommit: ws.baseCommit, worktreePath: repo }),
      worktreePath: repo,
      baselineDirty: ws.baselineDirty,
      otherActiveScopes: ["src/b/**"],
    });
    expect(siblingOutCoexist.allPassed).toBe(true);
    expect(siblingOutCoexist.otherLeaseFilteredPaths).toEqual(["src/b/peer.ts"]);
    expect(siblingOutCoexist.outOfScopeViolations).toEqual([]);

    // 3b) W1-H1: Own inScope ∩ outOfScope is NEVER exempted by otherActiveScopes.
    const ownOverlapOut = await verifier.verifyGitDiffTask({
      task: makeTask({
        isolation: "shared-soft",
        inScope: ["src/a/**", "src/b/peer.ts"],
        outOfScope: ["src/b/peer.ts"],
      }),
      lease: makeLease({ baseCommit: ws.baseCommit, worktreePath: repo }),
      worktreePath: repo,
      baselineDirty: ws.baselineDirty,
      otherActiveScopes: ["src/b/**"],
    });
    expect(ownOverlapOut.allPassed).toBe(false);
    expect(ownOverlapOut.otherLeaseFilteredPaths).toEqual([]);
    expect(ownOverlapOut.outOfScopeViolations).toEqual(["src/b/peer.ts"]);

    // 3c) W1-H1: Defense-in-depth ignores broad / empty-prefix exclusion globs.
    const broadFiltered = await verifier.verifyGitDiffTask({
      task: makeTask({
        isolation: "shared-soft",
        inScope: ["src/a/**"],
      }),
      lease: makeLease({ baseCommit: ws.baseCommit, worktreePath: repo }),
      worktreePath: repo,
      baselineDirty: ws.baselineDirty,
      otherActiveScopes: ["**", "**/*", "/**", "**/*.ts", "*.ts", ".", "*"],
    });
    expect(broadFiltered.allPassed).toBe(false);
    expect(broadFiltered.otherLeaseFilteredPaths).toEqual([]);
    expect(broadFiltered.outOfScopeViolations).toEqual(["src/b/peer.ts"]);

    // 4) Unattributed out-of-scope file still fails strictly.
    await fs.writeFile(path.join(repo, "stray.ts"), "export const s = 0;\n", "utf8");
    const stray = await verifier.verifyGitDiffTask({
      task: makeTask({ isolation: "shared-soft", inScope: ["src/a/**"] }),
      lease: makeLease({ baseCommit: ws.baseCommit, worktreePath: repo }),
      worktreePath: repo,
      baselineDirty: ws.baselineDirty,
      otherActiveScopes: ["src/b/**"],
    });
    expect(stray.allPassed).toBe(false);
    expect(stray.otherLeaseFilteredPaths).toEqual(["src/b/peer.ts"]);
    expect(stray.outOfScopeViolations).toEqual(["stray.ts"]);
  });

  it("verifyArtifactBundleTask checks existence, containment, byte size, sha256, assertions, and emptiness", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "orch-art-test-"));
    tempDirs.push(dir);
    const body = Buffer.from("artifact payload\n", "utf8");
    await fs.writeFile(path.join(dir, "report.txt"), body);

    const validEntry: ArtifactEntry = {
      path: "report.txt",
      mimeType: "text/plain",
      bytes: body.byteLength,
      sha256: sha256Hex(body),
      uploadedAt: 1_700_000_000_000,
    };

    const pass = await verifier.verifyArtifactBundleTask({
      attemptId: "att-1",
      expectedArtifacts: [validEntry],
      artifactRootDir: dir,
      assertions: [{ name: "smoke", passed: true }],
    });
    expect(pass.allPassed).toBe(true);
    expect(pass.violations).toEqual([]);

    const bad = await verifier.verifyArtifactBundleTask({
      attemptId: "att-1",
      expectedArtifacts: [
        { ...validEntry, path: "../escape.txt" },
        { ...validEntry, path: "missing.txt" },
        { ...validEntry, bytes: validEntry.bytes + 1 },
        { ...validEntry, sha256: "0".repeat(64) },
      ],
      artifactRootDir: dir,
      assertions: [{ name: "ui-ready", passed: false, detail: "button hidden" }],
    });
    expect(bad.allPassed).toBe(false);
    expect(bad.missingArtifacts).toEqual(["../escape.txt", "missing.txt"]);
    expect(bad.failedAssertions).toEqual(["ui-ready"]);
    expect(bad.violations.some((v) => v.includes("byte size mismatch"))).toBe(true);
    expect(bad.violations.some((v) => v.includes("sha256 mismatch"))).toBe(true);

    const empty = await verifier.verifyArtifactBundleTask({
      attemptId: "att-1",
      expectedArtifacts: [],
      artifactRootDir: dir,
      assertions: [],
    });
    expect(empty.allPassed).toBe(false);
    expect(empty.violations[0]).toContain("non-empty");
  });

  it("assertReviewPreconditions blocks self-review, missing/failing evidence, and digest drift", () => {
    const author: AgentRef = { hostId: "local", workspaceId: "wks-1", agentId: "author-1" };
    const reviewer: AgentRef = { hostId: "local", workspaceId: "wks-1", agentId: "reviewer-1" };

    const gitEvidence = {
      kind: "git-diff" as const,
      attemptId: "att-1",
      baseCommit: "a".repeat(40),
      resultTreeHash: "b".repeat(40),
      actualChangedPaths: ["src/app.ts"],
      outOfScopeViolations: [],
      commandsRun: [],
      allPassed: true,
      verifiedAt: 1_700_000_000_000,
    };

    const selfAgent = verifier.assertReviewPreconditions({
      reviewerRef: author,
      reviewerRole: "reviewer-1",
      reviewedTask: makeTask({ authorAgentRef: author, authorRole: "engineer-1", evidence: gitEvidence }),
      expectedTreeHash: gitEvidence.resultTreeHash,
    });
    expect(selfAgent.ok).toBe(false);
    if (!selfAgent.ok) expect(selfAgent.error.code).toBe("ERR_SELF_REVIEW_FORBIDDEN");

    const selfRole = verifier.assertReviewPreconditions({
      reviewerRef: reviewer,
      reviewerRole: "engineer-1",
      reviewedTask: makeTask({ authorAgentRef: author, authorRole: "engineer-1", evidence: gitEvidence }),
      expectedTreeHash: gitEvidence.resultTreeHash,
    });
    expect(selfRole.ok).toBe(false);
    if (!selfRole.ok) expect(selfRole.error.code).toBe("ERR_SELF_REVIEW_FORBIDDEN");

    const drift = verifier.assertReviewPreconditions({
      reviewerRef: reviewer,
      reviewerRole: "reviewer-1",
      reviewedTask: makeTask({ authorAgentRef: author, authorRole: "engineer-1", evidence: gitEvidence }),
      expectedTreeHash: "c".repeat(40),
    });
    expect(drift.ok).toBe(false);
    if (!drift.ok) expect(drift.error.code).toBe("ERR_TREE_HASH_DRIFT");

    const missingLiveHash = verifier.assertReviewPreconditions({
      reviewerRef: reviewer,
      reviewerRole: "reviewer-1",
      reviewedTask: makeTask({ isolation: "worktree", evidence: gitEvidence }),
    });
    expect(missingLiveHash.ok).toBe(false);
    if (!missingLiveHash.ok) expect(missingLiveHash.error.code).toBe("ERR_TREE_HASH_DRIFT");

    // Branchless shared-soft allows omitted live hash.
    const softOk = verifier.assertReviewPreconditions({
      reviewerRef: reviewer,
      reviewerRole: "reviewer-1",
      reviewedTask: makeTask({ isolation: "shared-soft", evidence: gitEvidence }),
    });
    expect(softOk.ok).toBe(true);

    // Artifact-bundle accepts canonical digest and individual artifact sha256, rejects drift.
    const artSha = sha256Hex("data");
    const artEvidence = {
      kind: "artifact-bundle" as const,
      attemptId: "att-1",
      artifacts: [
        { path: "a.txt", mimeType: "text/plain", bytes: 4, sha256: artSha, uploadedAt: 1 },
      ],
      assertions: [{ name: "ok", passed: true }],
      allPassed: true,
      verifiedAt: 1,
    };
    const canonical = computeArtifactBundleDigest(artEvidence);
    expect(
      verifier.assertReviewPreconditions({
        reviewerRef: reviewer,
        reviewerRole: "reviewer-1",
        reviewedTask: makeTask({ isolation: "remote-env", evidence: artEvidence }),
        expectedTreeHash: canonical,
      }).ok,
    ).toBe(true);
    expect(
      verifier.assertReviewPreconditions({
        reviewerRef: reviewer,
        reviewerRole: "reviewer-1",
        reviewedTask: makeTask({ isolation: "remote-env", evidence: artEvidence }),
        expectedTreeHash: `artifact:${artSha}`,
      }).ok,
    ).toBe(true);

    const artDrift = verifier.assertReviewPreconditions({
      reviewerRef: reviewer,
      reviewerRole: "reviewer-1",
      reviewedTask: makeTask({ isolation: "remote-env", evidence: artEvidence }),
      expectedTreeHash: `artifact:${"d".repeat(64)}`,
    });
    expect(artDrift.ok).toBe(false);
    if (!artDrift.ok) expect(artDrift.error.code).toBe("ERR_TREE_HASH_DRIFT");
  });

  it("runShellCommand forwards env, bounds stdout tail, and handles timeouts cleanly", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "orch-sh-test-"));
    tempDirs.push(dir);

    const envRes = await runShellCommand(dir, 'printf "%s" "$ISO_FLAG"', {
      env: { ISO_FLAG: "ok-env" },
    });
    expect(envRes.passed).toBe(true);
    expect(envRes.stdoutTail).toBe("ok-env");

    const longRes = await runShellCommand(
      dir,
      "node -e \"process.stdout.write('x'.repeat(6000) + 'TAIL')\"",
    );
    expect(longRes.passed).toBe(true);
    expect(longRes.stdoutTail.length).toBe(4_096);
    expect(longRes.stdoutTail.endsWith("TAIL")).toBe(true);

    const timedOut = await runShellCommand(dir, "sleep 5", { timeoutMs: 120 });
    expect(timedOut.passed).toBe(false);
    expect(timedOut.timedOut).toBe(true);
    expect(timedOut.exitCode).toBe(124);
  });
});
