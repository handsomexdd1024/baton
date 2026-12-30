import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_VERIFIER_OUTPUT_BUDGET,
  GitExec,
  KernelVerifier,
  MergeQueue,
  WorktreeManager,
  computeArtifactBundleDigest,
  isHardBlockedSecretPath,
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
    expect(envRes.stdoutBytes).toBe(6);
    expect(envRes.stderrBytes).toBe(0);
    expect(envRes.truncated).toBe(false);

    const longRes = await runShellCommand(
      dir,
      "node -e \"process.stdout.write('x'.repeat(6000) + 'TAIL')\"",
    );
    expect(longRes.passed).toBe(true);
    expect(longRes.stdoutTail.length).toBe(4_096);
    expect(longRes.stdoutTail.endsWith("TAIL")).toBe(true);
    expect(longRes.stdoutBytes).toBe(6_004);
    expect(longRes.truncated).toBe(true);

    const timedOut = await runShellCommand(dir, "sleep 5", { timeoutMs: 120 });
    expect(timedOut.passed).toBe(false);
    expect(timedOut.timedOut).toBe(true);
    expect(timedOut.exitCode).toBe(124);
  });

  it("runShellCommand enforces CommandOutputBudget for pass, fail, timeout, blank lines, prefix overflow, and UTF-8 bytes", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "orch-budget-test-"));
    tempDirs.push(dir);

    // Pass under passMaxChars returns verbatim output.
    const shortPass = await runShellCommand(
      dir,
      "node -e \"process.stdout.write('hello\\nworld')\"",
      { outputBudget: { passMaxChars: 40 } },
    );
    expect(shortPass.passed).toBe(true);
    expect(shortPass.stdoutTail).toBe("hello\nworld");
    expect(shortPass.stdoutBytes).toBe(11);
    expect(shortPass.truncated).toBe(false);

    // Pass over passMaxChars emits summary prefix + last non-empty line within budget.
    const longPass = await runShellCommand(
      dir,
      "node -e \"process.stdout.write('line1\\n' + 'a'.repeat(300) + '\\n  FINAL_SUMMARY  \\n\\n')\"",
      { outputBudget: { passMaxChars: 80 } },
    );
    expect(longPass.passed).toBe(true);
    expect(longPass.truncated).toBe(true);
    expect(longPass.stdoutTail.length).toBeLessThanOrEqual(80);
    expect(longPass.stdoutTail).toMatch(/^\[ok: 4 lines, \d+B\] FINAL_SUMMARY$/);
    expect(longPass.stdoutBytes).toBe(
      Buffer.byteLength("line1\n" + "a".repeat(300) + "\n  FINAL_SUMMARY  \n\n", "utf8"),
    );

    // Pass over passMaxChars with only whitespace/blank lines omits trailing snippet cleanly.
    const blankPass = await runShellCommand(
      dir,
      "node -e \"process.stdout.write(('   \\n').repeat(100))\"",
      { outputBudget: { passMaxChars: 60 } },
    );
    expect(blankPass.passed).toBe(true);
    expect(blankPass.truncated).toBe(true);
    expect(blankPass.stdoutTail).toBe("[ok: 100 lines, 400B]");

    // Prefix overflow: passMaxChars smaller than or equal to prefix + 1.
    const tinyBudget = await runShellCommand(
      dir,
      "node -e \"process.stdout.write('z'.repeat(300) + '\\nLAST')\"",
      { outputBudget: { passMaxChars: 12 } },
    );
    expect(tinyBudget.passed).toBe(true);
    expect(tinyBudget.truncated).toBe(true);
    expect(tinyBudget.stdoutTail.length).toBe(12);
    expect(tinyBudget.stdoutTail).toBe("[ok: 2 lines");

    const exactPrefixPlusOne = "[ok: 2 lines, 305B]";
    const exactBoundary = await runShellCommand(
      dir,
      "node -e \"process.stdout.write('z'.repeat(300) + '\\nLAST')\"",
      { outputBudget: { passMaxChars: exactPrefixPlusOne.length + 1 } },
    );
    expect(exactBoundary.stdoutTail).toBe(exactPrefixPlusOne);
    expect(exactBoundary.truncated).toBe(true);

    const oneCharSnippet = await runShellCommand(
      dir,
      "node -e \"process.stdout.write('z'.repeat(300) + '\\nLAST')\"",
      { outputBudget: { passMaxChars: exactPrefixPlusOne.length + 2 } },
    );
    expect(oneCharSnippet.stdoutTail).toBe(`${exactPrefixPlusOne} L`);
    expect(oneCharSnippet.stdoutTail.length).toBe(exactPrefixPlusOne.length + 2);

    // Fail under head+tail returns verbatim output (even when passMaxChars > failHeadChars).
    const shortFail = await runShellCommand(
      dir,
      "node -e \"process.stderr.write('ERR_SHORT'); process.exit(1)\"",
      { outputBudget: { passMaxChars: 120, failHeadChars: 20, failTailChars: 20 } },
    );
    expect(shortFail.passed).toBe(false);
    expect(shortFail.stderrTail).toBe("ERR_SHORT");
    expect(shortFail.truncated).toBe(false);

    // Fail over head+tail preserves head, marker with omittedChars/totalBytes, and tail.
    const headMarker = "HEAD_START_";
    const tailMarker = "_TAIL_END";
    const failPayload = `${headMarker}${"m".repeat(500)}${tailMarker}`;
    const longFail = await runShellCommand(
      dir,
      `node -e "process.stderr.write('${failPayload}'); process.exit(3)"`,
      { outputBudget: { passMaxChars: 120, failHeadChars: 24, failTailChars: 30 } },
    );
    expect(longFail.passed).toBe(false);
    expect(longFail.exitCode).toBe(3);
    expect(longFail.truncated).toBe(true);
    expect(longFail.stderrBytes).toBe(Buffer.byteLength(failPayload, "utf8"));
    const omitted = failPayload.length - 24 - 30;
    expect(longFail.stderrTail).toBe(
      `${failPayload.slice(0, 24)}\n...[truncated ${omitted} chars / ${longFail.stderrBytes}B total]...\n${failPayload.slice(-30)}`,
    );

    // Timeout with verbose stdout applies fail head/tail budget.
    const timeoutVerbose = await runShellCommand(
      dir,
      "node -e \"process.stdout.write('START_' + 't'.repeat(400) + '_END'); setTimeout(() => {}, 5000)\"",
      {
        timeoutMs: 250,
        outputBudget: { passMaxChars: 20, failHeadChars: 16, failTailChars: 16 },
      },
    );
    expect(timeoutVerbose.passed).toBe(false);
    expect(timeoutVerbose.timedOut).toBe(true);
    expect(timeoutVerbose.exitCode).toBe(124);
    expect(timeoutVerbose.truncated).toBe(true);
    expect(timeoutVerbose.stdoutTail).toContain("START_");
    expect(timeoutVerbose.stdoutTail).toContain("...[truncated ");
    expect(timeoutVerbose.stdoutTail).toContain("_END");

    // Multi-byte UTF-8 split across chunks: stdoutBytes reflects UTF-8 bytes without U+FFFD.
    const utf8Pass = await runShellCommand(
      dir,
      `node -e "const b = Buffer.from('你好世界'); process.stdout.write(b.subarray(0, 2)); setTimeout(() => process.stdout.write(b.subarray(2)), 10)"`,
      { outputBudget: { passMaxChars: 20 } },
    );
    expect(utf8Pass.passed).toBe(true);
    expect(utf8Pass.stdoutTail).toBe("你好世界");
    expect(utf8Pass.stdoutTail.length).toBe(4);
    expect(utf8Pass.stdoutBytes).toBe(12);
    expect(utf8Pass.stdoutTail).not.toContain("\uFFFD");

    // Trailing Unicode whitespace line (U+00A0 / U+3000) does not overwrite lastNonEmptyLine.
    const unicodeWsPass = await runShellCommand(
      dir,
      `node -e "process.stdout.write('a'.repeat(300) + '\\nKEEP_ME\\n\\u00A0\\u3000\\n')"`,
      { outputBudget: { passMaxChars: 80 } },
    );
    expect(unicodeWsPass.passed).toBe(true);
    expect(unicodeWsPass.truncated).toBe(true);
    expect(unicodeWsPass.stdoutTail).toMatch(/^\[ok: 3 lines, \d+B\] KEEP_ME$/);

    // Non-finite budget values (NaN / Infinity / -Infinity) fall back to defaults instead of retaining unbounded output.
    const nanFail = await runShellCommand(
      dir,
      "node -e \"process.stdout.write('NF_HEAD_' + 'q'.repeat(4000) + '_NF_TAIL'); process.exit(1)\"",
      {
        outputBudget: {
          passMaxChars: Number.NaN,
          failHeadChars: Number.NaN,
          failTailChars: Number.POSITIVE_INFINITY,
        },
      },
    );
    expect(nanFail.passed).toBe(false);
    expect(nanFail.truncated).toBe(true);
    const expectedNanOmitted =
      4_016 -
      DEFAULT_VERIFIER_OUTPUT_BUDGET.failHeadChars -
      DEFAULT_VERIFIER_OUTPUT_BUDGET.failTailChars;
    expect(nanFail.stdoutTail.startsWith("NF_HEAD_")).toBe(true);
    expect(nanFail.stdoutTail.endsWith("_NF_TAIL")).toBe(true);
    expect(nanFail.stdoutTail).toContain(
      `...[truncated ${expectedNanOmitted} chars / 4016B total]...`,
    );

    const negInfPass = await runShellCommand(
      dir,
      "node -e \"process.stdout.write('b'.repeat(500) + '\\nSAFE')\"",
      { outputBudget: { passMaxChars: Number.NEGATIVE_INFINITY } },
    );
    expect(negInfPass.passed).toBe(true);
    expect(negInfPass.truncated).toBe(true);
    expect(negInfPass.stdoutTail.length).toBeLessThanOrEqual(
      DEFAULT_VERIFIER_OUTPUT_BUDGET.passMaxChars,
    );
    expect(negInfPass.stdoutTail).toMatch(/^\[ok: 2 lines, 505B\] SAFE$/);
  });

  it("verifyGitDiffTask and MergeQueue smokeCommands enable DEFAULT_VERIFIER_OUTPUT_BUDGET by default", async () => {
    const { repo, manager } = await setupRepo();
    const { baseCommit, branchName: integrationBranch } =
      await manager.ensureIntegrationBranch("run-budget", "main");
    const ws = await manager.provisionWorkspace(
      "run-budget",
      makeTask({ id: "t-budget", isolation: "worktree" }),
    );
    const wt = ws.worktreePath!;
    await fs.writeFile(path.join(wt, "src", "app.ts"), "export const v = 9;\n", "utf8");

    const passVer = await verifier.verifyGitDiffTask({
      task: makeTask({
        id: "t-budget",
        inScope: ["src/**"],
        verifyCommands: [
          "node -e \"process.stdout.write('ok\\n'.repeat(200) + 'ALL_GREEN')\"",
          "node -e \"process.stderr.write('H' + 'e'.repeat(3000) + 'T'); process.exit(0)\"",
        ],
      }),
      lease: makeLease({ baseCommit, worktreePath: wt, branchName: ws.branchName }),
      worktreePath: wt,
    });
    expect(passVer.allPassed).toBe(true);
    expect(passVer.commandsRun[0]?.truncated).toBe(true);
    expect(passVer.commandsRun[0]?.stdoutTail.length).toBeLessThanOrEqual(
      DEFAULT_VERIFIER_OUTPUT_BUDGET.passMaxChars,
    );
    expect(passVer.commandsRun[0]?.stdoutTail).toMatch(/^\[ok: 201 lines, \d+B\] ALL_GREEN$/);
    expect(passVer.commandsRun[1]?.stderrTail.length).toBeLessThanOrEqual(
      DEFAULT_VERIFIER_OUTPUT_BUDGET.passMaxChars,
    );

    const failVer = await verifier.verifyGitDiffTask({
      task: makeTask({
        id: "t-budget",
        inScope: ["src/**"],
        verifyCommands: [
          "node -e \"process.stderr.write('HEAD_' + 'f'.repeat(3000) + '_TAIL'); process.exit(1)\"",
        ],
      }),
      lease: makeLease({ baseCommit, worktreePath: wt, branchName: ws.branchName }),
      worktreePath: wt,
    });
    expect(failVer.allPassed).toBe(false);
    expect(failVer.commandsRun[0]?.truncated).toBe(true);
    expect(failVer.commandsRun[0]?.stderrTail.startsWith("HEAD_")).toBe(true);
    expect(failVer.commandsRun[0]?.stderrTail.endsWith("_TAIL")).toBe(true);
    expect(failVer.commandsRun[0]?.stderrTail).toContain("...[truncated ");

    // MergeQueue smokeCommands also default to DEFAULT_VERIFIER_OUTPUT_BUDGET.
    const committed = await manager.commitTaskChanges(wt, "budget change");
    const mq = new MergeQueue(git, manager, repo);
    const mqRes = await mq.processEntry({
      runId: "run-budget",
      integrationBranch,
      entry: {
        id: "mq-1",
        taskId: "t-budget",
        attemptId: "att-1",
        branchName: ws.branchName!,
        resultTreeHash: committed.treeHash,
        strategy: "rebase",
        status: "queued",
        queuedAt: Date.now(),
        conflictFiles: [],
      },
      smokeCommands: [
        "node -e \"process.stdout.write('MQ_HEAD_' + 's'.repeat(3000) + '_MQ_TAIL'); process.exit(2)\"",
      ],
    });
    expect(mqRes.outcome).toBe("smoke_failed");
    if (mqRes.outcome === "smoke_failed") {
      expect(mqRes.results[0]?.truncated).toBe(true);
      expect(mqRes.results[0]?.stdoutTail.startsWith("MQ_HEAD_")).toBe(true);
      expect(mqRes.results[0]?.stdoutTail.endsWith("_MQ_TAIL")).toBe(true);
      expect(mqRes.results[0]?.stdoutBytes).toBe(3_016);
      const expectedOmitted =
        3_016 -
        DEFAULT_VERIFIER_OUTPUT_BUDGET.failHeadChars -
        DEFAULT_VERIFIER_OUTPUT_BUDGET.failTailChars;
      expect(mqRes.results[0]?.stdoutTail).toContain(
        `...[truncated ${expectedOmitted} chars / 3016B total]...`,
      );
    }

    // Explicit outputBudget override on MergeQueue is respected.
    const mqOverride = await mq.processEntry({
      runId: "run-budget",
      integrationBranch,
      entry: {
        id: "mq-2",
        taskId: "t-budget",
        attemptId: "att-1",
        branchName: ws.branchName!,
        resultTreeHash: committed.treeHash,
        strategy: "rebase",
        status: "queued",
        queuedAt: Date.now(),
        conflictFiles: [],
      },
      smokeCommands: [
        "node -e \"process.stdout.write('OV_HEAD_' + 's'.repeat(200) + '_OV_TAIL'); process.exit(2)\"",
      ],
      outputBudget: { failHeadChars: 10, failTailChars: 10 },
    });
    expect(mqOverride.outcome).toBe("smoke_failed");
    if (mqOverride.outcome === "smoke_failed") {
      expect(mqOverride.results[0]?.truncated).toBe(true);
      expect(mqOverride.results[0]?.stdoutTail).toContain("...[truncated ");
      expect(mqOverride.results[0]?.stdoutTail.startsWith("OV_HEAD_")).toBe(true);
      expect(mqOverride.results[0]?.stdoutTail.endsWith("_OV_TAIL")).toBe(true);
    }
  });

  it("F-07 allowlists trackable .baton/.orchestrator config paths while still blocking secrets and runtime state", async () => {
    // Allowlisted config paths pass wildcard scope checks without exact literal pinning.
    for (const p of [
      ".baton/verify.yaml",
      ".baton/verify.yml",
      ".baton/teams/default.json",
      ".orchestrator/verify.yaml",
      ".orchestrator/verify.yml",
      ".orchestrator/teams/custom.json",
    ]) {
      expect(isHardBlockedSecretPath(p), `should allow ${p}`).toBe(false);
    }
    expect(
      verifier.checkScopeCompliance(
        [
          ".baton/verify.yaml",
          ".baton/verify.yml",
          ".baton/teams/default.json",
          ".orchestrator/verify.yaml",
          ".orchestrator/teams/custom.json",
        ],
        ["**"],
        [],
      ),
    ).toEqual({ ok: true, violations: [] });

    // Runtime state and actual secrets inside .baton/.orchestrator remain hard-blocked.
    for (const p of [
      ".baton/wt/task-1/file.ts",
      ".baton/runs/run-1/state.json",
      ".orchestrator/wt/task-1/file.ts",
      ".orchestrator/runs/run-1/state.json",
      ".baton/teams/.env",
      ".baton/teams/secret.key",
      ".orchestrator/teams/id_rsa",
      ".env",
      "apps/web/.env.local",
      "certs/server.pem",
    ]) {
      expect(isHardBlockedSecretPath(p), `should block ${p}`).toBe(true);
    }

    // Untouched baseline-dirty .baton/verify.yaml in shared-soft mode is captured
    // automatically into ws.baselineDirty (no manual injection), filtered cleanly,
    // and editing it is caught as an out-of-scope violation.
    const { repo, manager } = await setupRepo();
    const verifyYamlContent = "version: 1\nslots:\n  build: pnpm build\n";
    await fs.mkdir(path.join(repo, ".baton", "teams"), { recursive: true });
    await fs.mkdir(path.join(repo, ".baton", "runs", "r1"), { recursive: true });
    await fs.writeFile(
      path.join(repo, ".baton", "verify.yaml"),
      verifyYamlContent,
      "utf8",
    );
    await fs.writeFile(path.join(repo, ".baton", "teams", "secret.key"), "KEY\n", "utf8");
    await fs.writeFile(path.join(repo, ".baton", "runs", "r1", "state.json"), "{}\n", "utf8");
    const { baseCommit } = await manager.ensureIntegrationBranch("run-f07", "main");
    const ws = await manager.provisionWorkspace(
      "run-f07",
      makeTask({ id: "t-f07", isolation: "shared-soft", inScope: ["src/**"] }),
    );
    expect(ws.baselineDirty?.[".baton/verify.yaml"]).toBe(sha256Hex(verifyYamlContent));
    expect(ws.baselineDirty?.[".baton/teams/secret.key"]).toBeUndefined();
    expect(ws.baselineDirty?.[".baton/runs/r1/state.json"]).toBeUndefined();
    // Remove secret/runtime fixtures so we isolate .baton/verify.yaml verification outcome.
    await fs.rm(path.join(repo, ".baton", "teams", "secret.key"));
    await fs.rm(path.join(repo, ".baton", "runs", "r1", "state.json"));
    await fs.writeFile(path.join(repo, "src", "app.ts"), "export const ok = true;\n", "utf8");
    const res = await verifier.verifyGitDiffTask({
      task: makeTask({
        id: "t-f07",
        isolation: "shared-soft",
        inScope: ["src/**"],
        verifyCommands: ['node -e "process.exit(0)"'],
      }),
      lease: makeLease({
        baseCommit,
        worktreePath: repo,
      }),
      worktreePath: repo,
      baselineDirty: ws.baselineDirty,
    });
    expect(res.allPassed).toBe(true);
    expect(res.actualChangedPaths).toEqual(["src/app.ts"]);
    expect(res.baselineFilteredPaths).toContain(".baton/verify.yaml");
    expect(res.outOfScopeViolations).toEqual([]);

    await fs.writeFile(
      path.join(repo, ".baton", "verify.yaml"),
      "version: 1\nslots:\n  build: echo mutated\n",
      "utf8",
    );
    const mutated = await verifier.verifyGitDiffTask({
      task: makeTask({
        id: "t-f07",
        isolation: "shared-soft",
        inScope: ["src/**"],
        verifyCommands: ['node -e "process.exit(0)"'],
      }),
      lease: makeLease({
        baseCommit,
        worktreePath: repo,
      }),
      worktreePath: repo,
      baselineDirty: ws.baselineDirty,
    });
    expect(mutated.allPassed).toBe(false);
    expect(mutated.outOfScopeViolations).toEqual([".baton/verify.yaml"]);
  });
});
