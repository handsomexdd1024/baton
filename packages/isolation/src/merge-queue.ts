import { promises as fs } from "node:fs";
import path from "node:path";
import type { CommandRunResult, MergeQueueEntry, MergeStrategy } from "@baton/protocol";
import type { GitExec } from "./git.js";
import {
  DEFAULT_VERIFIER_OUTPUT_BUDGET,
  runShellCommand,
  type CommandOutputBudget,
} from "./verifier.js";
import type { WorktreeManager } from "./worktree.js";

export type MergeEntryOutcome =
  | { outcome: "merged"; integrationCommit: string; smokeCommandsRun: CommandRunResult[] }
  | { outcome: "conflict"; conflictFiles: string[]; summary: string }
  | { outcome: "smoke_failed"; results: CommandRunResult[] }
  | { outcome: "failed"; summary: string; error: string };

function assertSafeSegment(value: string, label: string): void {
  if (!value || value === "." || value === ".." || /[/\\\0\r\n]/.test(value)) {
    throw new Error(`Invalid ${label}: ${JSON.stringify(value)}`);
  }
}

export class MergeQueue {
  constructor(
    public readonly git: GitExec,
    public readonly worktreeManager: WorktreeManager,
    public readonly repoRoot: string,
  ) {}

  private get root(): string {
    return path.resolve(this.repoRoot);
  }

  private async revParse(spec: string): Promise<string | null> {
    const res = await this.git.run(this.root, [
      "rev-parse",
      "--verify",
      "--quiet",
      `${spec}^{commit}`,
    ]);
    if (res.exitCode !== 0) return null;
    const sha = res.stdout.trim();
    return sha.length > 0 ? sha : null;
  }

  private async revParseTree(spec: string): Promise<string | null> {
    const res = await this.git.run(this.root, [
      "rev-parse",
      "--verify",
      "--quiet",
      `${spec}^{tree}`,
    ]);
    if (res.exitCode !== 0) return null;
    const sha = res.stdout.trim();
    return sha.length > 0 ? sha : null;
  }

  async processEntry(params: {
    runId: string;
    integrationBranch: string;
    entry: MergeQueueEntry;
    smokeCommands: readonly string[];
    strategy?: MergeStrategy;
    cacheEnv?: Record<string, string>;
    outputBudget?: CommandOutputBudget;
  }): Promise<MergeEntryOutcome> {
    const {
      runId,
      integrationBranch,
      entry,
      smokeCommands,
      strategy = entry.strategy ?? "rebase",
      cacheEnv,
      outputBudget,
    } = params;
    try {
      assertSafeSegment(runId, "runId");
      assertSafeSegment(entry.id, "entry.id");

      const integrationRef = `refs/heads/${integrationBranch}`;
      const prevIntegrationCommit = await this.revParse(integrationRef);
      if (!prevIntegrationCommit) {
        const summary = `Integration branch "${integrationBranch}" does not exist`;
        return { outcome: "failed", summary, error: summary };
      }

      const branchCommit = await this.revParse(`refs/heads/${entry.branchName}`);
      if (!branchCommit) {
        const summary = `Entry branch "${entry.branchName}" does not exist`;
        return { outcome: "failed", summary, error: summary };
      }

      // AUD-06: never merge a branch whose committed tree differs from the
      // verification evidence recorded for this entry.
      const branchTree = await this.revParseTree(branchCommit);
      if (!branchTree) {
        const summary = `Cannot resolve tree hash for entry branch "${entry.branchName}"`;
        return { outcome: "failed", summary, error: summary };
      }
      if (branchTree !== entry.resultTreeHash) {
        const summary =
          `Tree hash mismatch for merge entry "${entry.id}": branch "${entry.branchName}" tree is ` +
          `${branchTree}, recorded resultTreeHash is ${entry.resultTreeHash}`;
        return { outcome: "failed", summary, error: summary };
      }

      const tmpWt = this.git.assertPathInsideRoot(
        this.root,
        path.join(this.root, ".orchestrator", "wt", runId, `_merge-${entry.id}`),
      );
      await fs.mkdir(path.dirname(tmpWt), { recursive: true });

      // Remove any leftover temp merge worktree from a prior crashed attempt.
      await this.git
        .run(this.root, ["worktree", "remove", "--force", tmpWt])
        .catch(() => undefined);
      await fs.rm(tmpWt, { recursive: true, force: true }).catch(() => undefined);

      try {
        let integratedCommit: string;

        if (strategy === "merge") {
          // 3-way merge strategy: detach at the integration tip and merge the task branch.
          const addRes = await this.git.run(this.root, [
            "worktree",
            "add",
            "--detach",
            tmpWt,
            prevIntegrationCommit,
          ]);
          if (addRes.exitCode !== 0) {
            throw new Error(
              `git worktree add failed for merge entry "${entry.id}": ${addRes.stderr.trim() || addRes.stdout.trim()}`,
            );
          }

          const mergeRes = await this.git.run(tmpWt, [
            "-c", "user.name=Orchestrator",
            "-c", "user.email=orchestrator@orchestrator.local",
            "-c", "commit.gpgsign=false",
            "merge",
            "--no-ff",
            "--no-edit",
            "-m",
            `Merge task ${entry.taskId} (${entry.branchName}) into ${integrationBranch}`,
            branchCommit,
          ]);
          if (mergeRes.exitCode !== 0) {
            const conflictRes = await this.git.run(tmpWt, [
              "diff",
              "--name-only",
              "--diff-filter=U",
            ]);
            const conflictFiles = conflictRes.stdout
              .split(/\r?\n/)
              .map((line) => line.trim())
              .filter((line) => line.length > 0);
            await this.git.run(tmpWt, ["merge", "--abort"]).catch(() => undefined);

            const detail =
              mergeRes.stderr.trim() || mergeRes.stdout.trim() || "merge failed";
            if (conflictFiles.length === 0) {
              const summary =
                `Merge failed without conflict markers integrating "${entry.branchName}" ` +
                `into "${integrationBranch}": ${detail}`;
              return { outcome: "failed", summary, error: summary };
            }
            return {
              outcome: "conflict",
              conflictFiles,
              summary: `Merge conflict integrating "${entry.branchName}" into "${integrationBranch}": ${detail}`,
            };
          }

          integratedCommit = await this.git.getHeadCommit(tmpWt);

          const [intAnc, branchAnc] = await Promise.all([
            this.git.run(this.root, [
              "merge-base",
              "--is-ancestor",
              prevIntegrationCommit,
              integratedCommit,
            ]),
            this.git.run(this.root, [
              "merge-base",
              "--is-ancestor",
              branchCommit,
              integratedCommit,
            ]),
          ]);
          if (intAnc.exitCode !== 0 || branchAnc.exitCode !== 0) {
            return {
              outcome: "conflict",
              conflictFiles: [],
              summary: `Merged commit ${integratedCommit} does not preserve both ${prevIntegrationCommit} and ${branchCommit} as ancestors`,
            };
          }
        } else {
          // Strict rebase strategy: detach at the entry branch commit so rebasing never
          // collides with an active task worktree checkout.
          const addRes = await this.git.run(this.root, [
            "worktree",
            "add",
            "--detach",
            tmpWt,
            branchCommit,
          ]);
          if (addRes.exitCode !== 0) {
            throw new Error(
              `git worktree add failed for merge entry "${entry.id}": ${addRes.stderr.trim() || addRes.stdout.trim()}`,
            );
          }

          const rebaseRes = await this.git.run(tmpWt, ["rebase", integrationRef]);
          if (rebaseRes.exitCode !== 0) {
            const conflictRes = await this.git.run(tmpWt, [
              "diff",
              "--name-only",
              "--diff-filter=U",
            ]);
            const conflictFiles = conflictRes.stdout
              .split(/\r?\n/)
              .map((line) => line.trim())
              .filter((line) => line.length > 0);
            await this.git.run(tmpWt, ["rebase", "--abort"]).catch(() => undefined);

            const detail =
              rebaseRes.stderr.trim() || rebaseRes.stdout.trim() || "rebase failed";
            if (conflictFiles.length === 0) {
              const summary =
                `Rebase failed without conflict markers integrating "${entry.branchName}" ` +
                `onto "${integrationBranch}": ${detail}`;
              return { outcome: "failed", summary, error: summary };
            }
            return {
              outcome: "conflict",
              conflictFiles,
              summary: `Rebase conflict integrating "${entry.branchName}" onto "${integrationBranch}": ${detail}`,
            };
          }

          integratedCommit = await this.git.getHeadCommit(tmpWt);

          // Verify fast-forward ancestry before running smoke checks or updating the integration ref.
          const ffCheck = await this.git.run(this.root, [
            "merge-base",
            "--is-ancestor",
            prevIntegrationCommit,
            integratedCommit,
          ]);
          if (ffCheck.exitCode !== 0) {
            return {
              outcome: "conflict",
              conflictFiles: [],
              summary: `Rebased commit ${integratedCommit} is not a fast-forward descendant of ${prevIntegrationCommit}`,
            };
          }
        }

        const results: CommandRunResult[] = [];
        if (smokeCommands.length > 0) {
          const effectiveOutputBudget =
            outputBudget ?? DEFAULT_VERIFIER_OUTPUT_BUDGET;
          for (const command of smokeCommands) {
            const result = await runShellCommand(tmpWt, command, {
              env: cacheEnv,
              outputBudget: effectiveOutputBudget,
            });
            results.push(result);
          }
          const allPassed = results.every(
            (res) => res.exitCode === 0 && !res.timedOut,
          );
          if (!allPassed) {
            return {
              outcome: "smoke_failed",
              results,
            };
          }
        }

        // Compare-and-swap update so concurrent advances are never silently overwritten.
        const updateRes = await this.git.run(this.root, [
          "update-ref",
          integrationRef,
          integratedCommit,
          prevIntegrationCommit,
        ]);
        if (updateRes.exitCode !== 0) {
          const detail =
            updateRes.stderr.trim() || updateRes.stdout.trim() || "update-ref failed";
          return {
            outcome: "conflict",
            conflictFiles: [],
            summary: `Failed to advance "${integrationBranch}": ${detail}`,
          };
        }

        // Best-effort cleanup of the merged task worktree & branch.
        await this.worktreeManager
          .removeTaskWorktree(runId, entry.taskId)
          .catch(() => undefined);

        return {
          outcome: "merged",
          integrationCommit: integratedCommit,
          smokeCommandsRun: results,
        };
      } finally {
        await this.git
          .run(this.root, ["worktree", "remove", "--force", tmpWt])
          .catch(() => undefined);
        await fs.rm(tmpWt, { recursive: true, force: true }).catch(() => undefined);
        await this.git.run(this.root, ["worktree", "prune"]).catch(() => undefined);
      }
    } catch (error) {
      const summary = `Merge entry "${entry.id}" failed: ${
        error instanceof Error ? error.message : String(error)
      }`;
      return { outcome: "failed", summary, error: summary };
    }
  }

  async deliverToBranch(params: {
    integrationBranch: string;
    targetBranch: string;
    requireClean?: boolean;
    strategy?: MergeStrategy;
  }): Promise<{ ok: boolean; commit?: string; error?: string }> {
    const {
      integrationBranch,
      targetBranch,
      requireClean = true,
      strategy = "rebase",
    } = params;

    const integrationCommit = await this.revParse(
      `refs/heads/${integrationBranch}`,
    );
    if (!integrationCommit) {
      return {
        ok: false,
        error: `Integration branch "${integrationBranch}" does not exist`,
      };
    }

    if (requireClean) {
      const status = await this.git.getStatusPorcelain(this.root);
      if (status.length > 0) {
        return {
          ok: false,
          error: `Working tree is dirty (${status.length} changed entries); refusing delivery`,
        };
      }
    }

    const headBranchRes = await this.git.run(this.root, [
      "symbolic-ref",
      "--quiet",
      "--short",
      "HEAD",
    ]);
    const currentBranch =
      headBranchRes.exitCode === 0 ? headBranchRes.stdout.trim() : null;

    if (currentBranch === targetBranch) {
      const mergeRes = await this.git.run(this.root, [
        "merge",
        "--ff-only",
        integrationCommit,
      ]);
      if (mergeRes.exitCode === 0) {
        const commit = await this.git.getHeadCommit(this.root);
        return { ok: true, commit };
      }
      if (strategy !== "merge") {
        return {
          ok: false,
          error: `Fast-forward merge into "${targetBranch}" failed: ${mergeRes.stderr.trim() || mergeRes.stdout.trim()}`,
        };
      }
      const threeWay = await this.git.run(this.root, [
        "-c", "user.name=Orchestrator",
        "-c", "user.email=orchestrator@orchestrator.local",
        "-c", "commit.gpgsign=false",
        "merge",
        "--no-ff",
        "--no-edit",
        "-m",
        `Merge ${integrationBranch} into ${targetBranch}`,
        integrationCommit,
      ]);
      if (threeWay.exitCode !== 0) {
        const conflictRes = await this.git.run(this.root, [
          "diff",
          "--name-only",
          "--diff-filter=U",
        ]);
        const conflictFiles = conflictRes.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line.length > 0);
        await this.git.run(this.root, ["merge", "--abort"]).catch(() => undefined);
        const detail =
          threeWay.stderr.trim() || threeWay.stdout.trim() || "merge failed";
        return {
          ok: false,
          error:
            conflictFiles.length > 0
              ? `Merge conflict delivering "${integrationBranch}" into "${targetBranch}" on [${conflictFiles.join(", ")}]: ${detail}`
              : `Merge into "${targetBranch}" failed: ${detail}`,
        };
      }
      const commit = await this.git.getHeadCommit(this.root);
      return { ok: true, commit };
    }

    const targetRef = `refs/heads/${targetBranch}`;
    const existingTarget = await this.revParse(targetRef);
    if (!existingTarget) {
      const branchRes = await this.git.run(this.root, [
        "branch",
        targetBranch,
        integrationCommit,
      ]);
      if (branchRes.exitCode !== 0) {
        return {
          ok: false,
          error: `Failed to create branch "${targetBranch}": ${branchRes.stderr.trim() || branchRes.stdout.trim()}`,
        };
      }
      return { ok: true, commit: integrationCommit };
    }

    const ffCheck = await this.git.run(this.root, [
      "merge-base",
      "--is-ancestor",
      existingTarget,
      integrationCommit,
    ]);
    if (ffCheck.exitCode !== 0 && strategy === "merge") {
      const tmpWt = this.git.assertPathInsideRoot(
        this.root,
        path.join(this.root, ".orchestrator", "wt", `_deliver-${Date.now()}`),
      );
      await fs.mkdir(path.dirname(tmpWt), { recursive: true });
      await this.git
        .run(this.root, ["worktree", "remove", "--force", tmpWt])
        .catch(() => undefined);
      await fs.rm(tmpWt, { recursive: true, force: true }).catch(() => undefined);
      try {
        const addRes = await this.git.run(this.root, [
          "worktree",
          "add",
          "--detach",
          tmpWt,
          existingTarget,
        ]);
        if (addRes.exitCode !== 0) {
          return {
            ok: false,
            error: `Failed to create temp delivery worktree: ${addRes.stderr.trim() || addRes.stdout.trim()}`,
          };
        }
        const threeWay = await this.git.run(tmpWt, [
          "-c", "user.name=Orchestrator",
          "-c", "user.email=orchestrator@orchestrator.local",
          "-c", "commit.gpgsign=false",
          "merge",
          "--no-ff",
          "--no-edit",
          "-m",
          `Merge ${integrationBranch} into ${targetBranch}`,
          integrationCommit,
        ]);
        if (threeWay.exitCode !== 0) {
          const conflictRes = await this.git.run(tmpWt, [
            "diff",
            "--name-only",
            "--diff-filter=U",
          ]);
          const conflictFiles = conflictRes.stdout
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter((line) => line.length > 0);
          await this.git.run(tmpWt, ["merge", "--abort"]).catch(() => undefined);
          const detail =
            threeWay.stderr.trim() || threeWay.stdout.trim() || "merge failed";
          return {
            ok: false,
            error:
              conflictFiles.length > 0
                ? `Merge conflict delivering "${integrationBranch}" into "${targetBranch}" on [${conflictFiles.join(", ")}]: ${detail}`
                : `Merge into "${targetBranch}" failed: ${detail}`,
          };
        }
        const mergedCommit = await this.git.getHeadCommit(tmpWt);
        const updateRes = await this.git.run(this.root, [
          "update-ref",
          targetRef,
          mergedCommit,
          existingTarget,
        ]);
        if (updateRes.exitCode !== 0) {
          return {
            ok: false,
            error: `Failed to advance "${targetBranch}": ${updateRes.stderr.trim() || updateRes.stdout.trim()}`,
          };
        }
        return { ok: true, commit: mergedCommit };
      } finally {
        await this.git
          .run(this.root, ["worktree", "remove", "--force", tmpWt])
          .catch(() => undefined);
        await fs.rm(tmpWt, { recursive: true, force: true }).catch(() => undefined);
        await this.git.run(this.root, ["worktree", "prune"]).catch(() => undefined);
      }
    }
    if (ffCheck.exitCode !== 0) {
      return {
        ok: false,
        error: `Target branch "${targetBranch}" (${existingTarget}) cannot be fast-forwarded to "${integrationBranch}" (${integrationCommit})`,
      };
    }

    const updateRes = await this.git.run(this.root, [
      "update-ref",
      targetRef,
      integrationCommit,
      existingTarget,
    ]);
    if (updateRes.exitCode !== 0) {
      return {
        ok: false,
        error: `Failed to advance "${targetBranch}": ${updateRes.stderr.trim() || updateRes.stdout.trim()}`,
      };
    }

    return { ok: true, commit: integrationCommit };
  }
}
