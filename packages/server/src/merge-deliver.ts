import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  MODE_POLICY_TABLE,
  collectRequiredVerifyCommands,
  loadVerifyConfig,
  type LoadVerifyConfigResult,
} from "@baton/core";
import {
  DEFAULT_VERIFIER_OUTPUT_BUDGET,
  runShellCommand,
  type CommandOutputBudget,
} from "@baton/isolation";
import {
  DEFAULT_PROTECTED_BRANCHES,
  type CommandRunResult,
  type MergeQueueEntry,
  type OrchErrorCode,
  type OrchEvent,
  type RunState,
  type VerifyConfig,
  type VerifySlotName,
} from "@baton/protocol";
import type { OrchestratorEngine } from "./engine.js";
import {
  computeFinalReviewTarget,
  inspectFinalReviewGate,
} from "./run-review.js";

const BLOCKING_MERGE_STATUSES: ReadonlySet<MergeQueueEntry["status"]> = new Set([
  "queued",
  "merging",
  "conflict",
  "smoke_failed",
  "failed",
]);

const VERIFY_SLOT_ORDER: readonly VerifySlotName[] = [
  "typecheck",
  "lint",
  "unit",
  "e2e",
];

export type DeliverCommandRunner = (
  cwd: string,
  command: string,
  opts?: {
    timeoutMs?: number;
    env?: Record<string, string>;
    outputBudget?: CommandOutputBudget;
  },
) => Promise<CommandRunResult>;

export interface DeliverWithGateInput {
  engine: OrchestratorEngine;
  runId: string;
  targetBranch?: string;
  requireClean?: boolean;
  skipFullVerify?: boolean;
  skipReason?: string;
  /** Optional authorization hook evaluated before verification and inside the final CAS lock. */
  authorize?: (
    state: RunState,
  ) =>
    | { ok: true }
    | {
        ok: false;
        code: OrchErrorCode;
        message: string;
        details?: Record<string, unknown>;
      };
  /** Suppress `merge.delivered` event notices back to the Captain when invoked directly by Captain. */
  suppressSelfEcho?: boolean;
  /** Optional override for shell command execution (used by unit tests). */
  runCommand?: DeliverCommandRunner;
  /** Optional override for verify config loader (used by unit tests). */
  loadVerifyConfigFn?: (repoRoot: string) => Promise<LoadVerifyConfigResult>;
  /** Optional verifier output budget override; defaults to DEFAULT_VERIFIER_OUTPUT_BUDGET. */
  outputBudget?: CommandOutputBudget;
}

export interface DeliverWithGateSuccess {
  ok: true;
  runId: string;
  targetBranch: string;
  commit: string;
  warnings: string[];
  skippedFullVerify: boolean;
  skipReason?: string;
  verificationSummary?: string;
  state: RunState;
}

export interface DeliverWithGateFailure {
  ok: false;
  code: OrchErrorCode;
  message: string;
  details?: Record<string, unknown>;
  failedSlot?: VerifySlotName;
  summary?: string;
  warnings?: string[];
}

export type DeliverWithGateResult =
  | DeliverWithGateSuccess
  | DeliverWithGateFailure;

function normalizeCommand(cmd: string): string {
  return cmd.trim().replace(/\s+/g, " ");
}

function escapeRegExpChar(ch: string): string {
  return /[.+^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
}

function matchesBranchGlob(branch: string, rawPattern: string): boolean {
  const b = branch.trim();
  const pat = rawPattern.trim();
  if (b.length === 0 || pat.length === 0) return false;
  if (b === pat) return true;
  if (!/[*?[\]]/.test(pat)) return false;

  let regex = "^";
  for (let i = 0; i < pat.length; i += 1) {
    const ch = pat[i]!;
    if (ch === "*") {
      if (pat[i + 1] === "*") {
        if (pat[i + 2] === "/") {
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
  return new RegExp(regex).test(b);
}

export function isProtectedBranch(
  branch: string,
  patterns?: readonly string[],
): boolean {
  const effectivePatterns =
    patterns && patterns.length > 0 ? patterns : DEFAULT_PROTECTED_BRANCHES;
  return effectivePatterns.some((pattern) => matchesBranchGlob(branch, pattern));
}

function getSlotFullCommands(
  config: VerifyConfig,
  slot: VerifySlotName,
): string[] {
  switch (slot) {
    case "typecheck":
      return [...config.slots.typecheck];
    case "lint":
      return [...config.slots.lint];
    case "unit":
      return [...(config.slots.unit.full ?? config.slots.unit.fast ?? [])];
    case "e2e":
      return [...(config.slots.e2e.full ?? [])];
  }
}

function findLatestMergedEntry(
  queue: readonly MergeQueueEntry[],
): MergeQueueEntry | null {
  let latest: MergeQueueEntry | null = null;
  for (const entry of queue) {
    if (entry.status !== "merged") continue;
    if (
      !latest ||
      entry.updatedAt > latest.updatedAt ||
      (entry.updatedAt === latest.updatedAt && entry.enqueuedAt >= latest.enqueuedAt)
    ) {
      latest = entry;
    }
  }
  return latest;
}

function findLatestMergeSucceededEvent(
  events: readonly OrchEvent[],
): Extract<OrchEvent, { type: "merge.succeeded" }> | null {
  let latest: Extract<OrchEvent, { type: "merge.succeeded" }> | null = null;
  for (const event of events) {
    if (event.type !== "merge.succeeded") continue;
    if (!latest || event.seq >= latest.seq) {
      latest = event;
    }
  }
  return latest;
}

/**
 * Exact coverage check per RFC §2.5 (F-09):
 * skip re-running full verification only when the latest `merge.succeeded` event
 * matches the latest `merged` queue entry, records the exact
 * `expectedIntegrationCommit`, AND `integrationSmokeCommands` contains every
 * normalized command in `requiredCommands`.
 */
export function isIntegrationCommitCoveredBySmoke(
  state: Pick<RunState, "mergeQueue" | "integrationSmokeCommands">,
  events: readonly OrchEvent[],
  expectedIntegrationCommit: string,
  requiredCommands: readonly string[],
): boolean {
  if (requiredCommands.length === 0) return false;
  const latestMerged = findLatestMergedEntry(state.mergeQueue);
  const latestSucceeded = findLatestMergeSucceededEvent(events);
  if (
    !latestMerged ||
    !latestSucceeded ||
    latestSucceeded.entryId !== latestMerged.id ||
    latestSucceeded.integrationCommit !== expectedIntegrationCommit
  ) {
    return false;
  }
  const coveredSet = new Set(
    state.integrationSmokeCommands
      .map(normalizeCommand)
      .filter((cmd) => cmd.length > 0),
  );
  return requiredCommands.every((cmd) => coveredSet.has(normalizeCommand(cmd)));
}

function checkDeliverPreconditions(
  state: RunState,
  authorize?: DeliverWithGateInput["authorize"],
): DeliverWithGateFailure | null {
  if (authorize) {
    const auth = authorize(state);
    if (!auth.ok) {
      return {
        ok: false,
        code: auth.code,
        message: auth.message,
        ...(auth.details ? { details: auth.details } : {}),
      };
    }
  }

  const policy = MODE_POLICY_TABLE[state.mode];
  if (!policy.allowMergeQueue) {
    return {
      ok: false,
      code: "ERR_TIER_LIMIT",
      message: `${policy.tier} (${state.mode}) does not enable MergeQueue; choose a smaller in-scope action or start a new Run with the required workflow`,
      details: {
        mode: state.mode,
        tier: policy.tier,
        feature: "mergeQueue",
      },
    };
  }

  if (state.status !== "active") {
    return {
      ok: false,
      code: "ERR_INVALID_STATE",
      message: `Cannot deliver merge while run "${state.runId}" is "${state.status}" (expected "active")`,
      details: { runId: state.runId, status: state.status },
    };
  }

  const pendingEntries = state.mergeQueue
    .filter((entry) => BLOCKING_MERGE_STATUSES.has(entry.status))
    .map((entry) => ({ id: entry.id, taskId: entry.taskId, status: entry.status }));
  if (pendingEntries.length > 0) {
    return {
      ok: false,
      code: "ERR_INVALID_STATE",
      message: `Cannot deliver while ${pendingEntries.length} merge queue entr${pendingEntries.length === 1 ? "y is" : "ies are"} unresolved`,
      details: { runId: state.runId, pendingEntries },
    };
  }

  return null;
}

async function revParseCommit(
  mq: ReturnType<OrchestratorEngine["mergeQueueFor"]>,
  repoRoot: string,
  ref: string,
): Promise<string | null> {
  const res = await mq.git.run(repoRoot, [
    "rev-parse",
    "--verify",
    "--quiet",
    `${ref}^{commit}`,
  ]);
  if (res.exitCode !== 0) return null;
  const sha = res.stdout.trim();
  return sha.length > 0 ? sha : null;
}

async function isAncestorCommit(
  mq: ReturnType<OrchestratorEngine["mergeQueueFor"]>,
  repoRoot: string,
  ancestorCommit: string,
  descendantCommit: string,
): Promise<boolean> {
  const res = await mq.git.run(repoRoot, [
    "merge-base",
    "--is-ancestor",
    ancestorCommit,
    descendantCommit,
  ]);
  return res.exitCode === 0;
}

/**
 * Shared protected-branch delivery gate (RFC §2.5).
 *
 * Execution sequence:
 * 1. Short read (no long lock): mode/status/queue guard + snapshot integration/target commits.
 * 2. Protected-branch判定 + skipFullVerify / missing-config handling.
 * 3. Out-of-lock temporary detached worktree full verification (with trial merge
 *    when `strategy === "merge"` and exact smoke-coverage skip rule). Always
 *    cleans up the temp worktree in `finally`.
 * 4. In-lock CAS check (`currentIntegrationCommit === expectedIntegrationCommit`),
 *    `deliverToBranch`, and `merge.delivered` audit event emission.
 */
export async function executeDeliverWithGate(
  input: DeliverWithGateInput,
): Promise<DeliverWithGateResult> {
  const { engine, runId } = input;
  const runCommand = input.runCommand ?? runShellCommand;
  const loadCfg = input.loadVerifyConfigFn ?? loadVerifyConfig;
  const outputBudget = input.outputBudget ?? DEFAULT_VERIFIER_OUTPUT_BUDGET;
  const warnings: string[] = [];

  // 1. Preconditions (short read, no long lock).
  const initialRun = await engine.deps.store.loadSnapshot(runId);
  if (!initialRun) {
    return {
      ok: false,
      code: "ERR_NOT_FOUND",
      message: `Run "${runId}" not found`,
      details: { runId },
    };
  }

  const preErr = checkDeliverPreconditions(initialRun, input.authorize);
  if (preErr) return preErr;

  const targetBranch = input.targetBranch?.trim() || initialRun.baseBranch;
  const mq = engine.mergeQueueFor(initialRun.repoRoot);
  const expectedIntegrationCommit = await revParseCommit(
    mq,
    initialRun.repoRoot,
    `refs/heads/${initialRun.integrationBranch}`,
  );
  if (!expectedIntegrationCommit) {
    return {
      ok: false,
      code: "ERR_INVALID_STATE",
      message: `Integration branch "${initialRun.integrationBranch}" does not exist`,
      details: {
        runId,
        integrationBranch: initialRun.integrationBranch,
      },
    };
  }
  const initialReviewTarget = await computeFinalReviewTarget(
    engine.deps.verifier,
    initialRun,
    "delivery",
  );
  const initialReviewGate = inspectFinalReviewGate({
    state: initialRun,
    scope: "delivery",
    targetHead: initialReviewTarget.head,
    targetTreeHash: initialReviewTarget.treeHash,
  });
  if (initialReviewGate) return { ok: false, ...initialReviewGate, warnings };

  const targetCommit = await revParseCommit(
    mq,
    initialRun.repoRoot,
    `refs/heads/${targetBranch}`,
  );

  // 2. Protected branch check & verify config loading.
  const verifyLoaded = await loadCfg(initialRun.repoRoot);
  if (verifyLoaded.source === "invalid") {
    warnings.push(
      `Verify config is invalid and was ignored for delivery gate: ${verifyLoaded.errors.join("; ")}`,
    );
  }
  const verifyConfig = verifyLoaded.config;
  const protectedBranch = isProtectedBranch(
    targetBranch,
    verifyConfig?.protectedBranches,
  );
  const requiredCommands = collectRequiredVerifyCommands(verifyConfig);

  let skippedFullVerify = false;
  let skipReason: string | undefined;
  let verificationSummary: string | undefined;
  const trimmedSkipReason = input.skipReason?.trim();

  const walEvents =
    protectedBranch && requiredCommands.length > 0 && input.skipFullVerify !== true
      ? await engine.deps.store.readWalEvents(runId).catch(() => [])
      : [];

  if (!protectedBranch) {
    skippedFullVerify = true;
    skipReason = trimmedSkipReason || "unprotected_branch";
  } else if (input.skipFullVerify === true) {
    if (!trimmedSkipReason) {
      return {
        ok: false,
        code: "ERR_CONTRACT_VIOLATION",
        message: `skipReason must be non-empty when skipFullVerify=true on protected branch "${targetBranch}"`,
        details: { runId, targetBranch },
      };
    }
    skippedFullVerify = true;
    skipReason = trimmedSkipReason;
    warnings.push(
      `Skipped full verification on protected branch "${targetBranch}": ${skipReason}`,
    );
  } else if (requiredCommands.length === 0) {
    skippedFullVerify = true;
    skipReason = "no_verify_commands";
    warnings.push(
      `No verify config or auto-probed commands found for protected branch "${targetBranch}"; skipping full verification`,
    );
  } else if (
    (!targetCommit ||
      (await isAncestorCommit(
        mq,
        initialRun.repoRoot,
        targetCommit,
        expectedIntegrationCommit,
      ))) &&
    isIntegrationCommitCoveredBySmoke(
      initialRun,
      walEvents,
      expectedIntegrationCommit,
      requiredCommands,
    )
  ) {
    skippedFullVerify = false;
    verificationSummary = `Covered by integration smoke checks at ${expectedIntegrationCommit.slice(0, 12)}`;
  } else if (verifyConfig) {
    // 3. Out-of-lock temporary detached worktree full verification.
    const tmpWt = await mkdtemp(path.join(tmpdir(), "baton-deliver-verify-"));
    try {
      const addRes = await mq.git.run(initialRun.repoRoot, [
        "worktree",
        "add",
        "--detach",
        tmpWt,
        expectedIntegrationCommit,
      ]);
      if (addRes.exitCode !== 0) {
        const detail =
          addRes.stderr.trim() || addRes.stdout.trim() || "git worktree add failed";
        return {
          ok: false,
          code: "ERR_INVALID_STATE",
          message: `Failed to create temporary detached worktree for delivery verification: ${detail}`,
          details: {
            runId,
            targetBranch,
            expectedIntegrationCommit,
          },
          warnings,
        };
      }

      if (initialRun.mergeStrategy === "merge" && targetCommit) {
        const trialMerge = await mq.git.run(tmpWt, [
          "merge",
          "--no-commit",
          "--no-ff",
          targetCommit,
        ]);
        if (trialMerge.exitCode !== 0) {
          const conflictRes = await mq.git.run(tmpWt, [
            "diff",
            "--name-only",
            "--diff-filter=U",
          ]);
          const conflictFiles = conflictRes.stdout
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter((line) => line.length > 0);
          await mq.git.run(tmpWt, ["merge", "--abort"]).catch(() => undefined);
          const detail =
            trialMerge.stderr.trim() ||
            trialMerge.stdout.trim() ||
            "trial merge failed";
          return {
            ok: false,
            code: "ERR_INVALID_STATE",
            message: `Trial merge with "${targetBranch}" failed before delivery verification: ${detail}`,
            details: {
              runId,
              targetBranch,
              integrationBranch: initialRun.integrationBranch,
              conflictFiles,
            },
            warnings,
          };
        }
      }

      const executed = new Set<string>();
      const passedSlots: VerifySlotName[] = [];
      let totalRun = 0;

      for (const slot of VERIFY_SLOT_ORDER) {
        const slotCommands = getSlotFullCommands(verifyConfig, slot);
        if (slotCommands.length === 0) continue;

        const timeoutMs =
          verifyConfig.slotTimeoutsMs?.[slot] ?? verifyConfig.timeoutMs;
        let ranInSlot = false;

        for (const rawCmd of slotCommands) {
          const cmd = rawCmd.trim();
          if (cmd.length === 0) continue;
          const norm = normalizeCommand(cmd);
          if (executed.has(norm)) continue;
          executed.add(norm);
          ranInSlot = true;
          totalRun += 1;

          const cmdRes = await runCommand(tmpWt, cmd, {
            ...(timeoutMs !== undefined ? { timeoutMs } : {}),
            outputBudget,
          });
          if (cmdRes.exitCode !== 0 || cmdRes.timedOut) {
            const outputTail =
              cmdRes.stderrTail.trim() || cmdRes.stdoutTail.trim();
            const summary = cmdRes.timedOut
              ? `Delivery verification timed out in slot "${slot}" running "${cmd}"${outputTail ? `: ${outputTail}` : ""}`
              : `Delivery verification failed in slot "${slot}" (exit=${cmdRes.exitCode}) running "${cmd}"${outputTail ? `: ${outputTail}` : ""}`;
            return {
              ok: false,
              code: "ERR_VERIFY_FAILED",
              message: summary,
              failedSlot: slot,
              summary,
              details: {
                runId,
                targetBranch,
                expectedIntegrationCommit,
                failedSlot: slot,
                command: cmd,
                exitCode: cmdRes.exitCode,
                timedOut: cmdRes.timedOut,
                stdoutTail: cmdRes.stdoutTail,
                stderrTail: cmdRes.stderrTail,
                ...(cmdRes.stdoutBytes !== undefined
                  ? { stdoutBytes: cmdRes.stdoutBytes }
                  : {}),
                ...(cmdRes.stderrBytes !== undefined
                  ? { stderrBytes: cmdRes.stderrBytes }
                  : {}),
                ...(cmdRes.truncated !== undefined
                  ? { truncated: cmdRes.truncated }
                  : {}),
              },
              warnings,
            };
          }
        }

        if (ranInSlot) passedSlots.push(slot);
      }

      verificationSummary = `Passed ${totalRun} command(s) across [${passedSlots.join(", ")}] in detached worktree at ${expectedIntegrationCommit.slice(0, 12)}`;
    } finally {
      await mq.git
        .run(initialRun.repoRoot, ["worktree", "remove", "--force", tmpWt])
        .catch(() => undefined);
      await rm(tmpWt, { recursive: true, force: true }).catch(() => undefined);
      await mq.git
        .run(initialRun.repoRoot, ["worktree", "prune"])
        .catch(() => undefined);
    }
  }

  // 4. In-lock CAS integrationCommit check & deliver.
  let finalResult: DeliverWithGateResult = {
    ok: false,
    code: "ERR_NOT_FOUND",
    message: `Run "${runId}" not found`,
    details: { runId },
  };

  await engine.deps.store.withRunLock(runId, async () => {
    const state = await engine.deps.store.loadSnapshot(runId);
    if (!state) {
      finalResult = {
        ok: false,
        code: "ERR_NOT_FOUND",
        message: `Run "${runId}" not found`,
        details: { runId },
      };
      return;
    }

    const lockedPreErr = checkDeliverPreconditions(state, input.authorize);
    if (lockedPreErr) {
      finalResult = lockedPreErr;
      return;
    }

    const currentIntegrationCommit = await revParseCommit(
      mq,
      state.repoRoot,
      `refs/heads/${state.integrationBranch}`,
    );
    if (currentIntegrationCommit !== expectedIntegrationCommit) {
      finalResult = {
        ok: false,
        code: "ERR_INVALID_STATE",
        message: `Integration branch "${state.integrationBranch}" advanced concurrently (expected ${expectedIntegrationCommit.slice(0, 12)}, got ${currentIntegrationCommit ? currentIntegrationCommit.slice(0, 12) : "missing"}); retry deliver`,
        details: {
          reason: "ERR_INTEGRATION_COMMIT_DRIFT",
          runId,
          targetBranch,
          expectedIntegrationCommit,
          currentIntegrationCommit,
        },
        warnings,
      };
      return;
    }
    const lockedReviewTarget = await computeFinalReviewTarget(
      engine.deps.verifier,
      state,
      "delivery",
    );
    const lockedReviewGate = inspectFinalReviewGate({
      state,
      scope: "delivery",
      targetHead: lockedReviewTarget.head,
      targetTreeHash: lockedReviewTarget.treeHash,
    });
    if (lockedReviewGate) {
      finalResult = { ok: false, ...lockedReviewGate, warnings };
      return;
    }

    const currentTargetCommit = await revParseCommit(
      mq,
      state.repoRoot,
      `refs/heads/${targetBranch}`,
    );
    if (
      protectedBranch &&
      !skippedFullVerify &&
      currentTargetCommit !== targetCommit
    ) {
      finalResult = {
        ok: false,
        code: "ERR_INVALID_STATE",
        message: `Target branch "${targetBranch}" moved concurrently during delivery verification (expected ${targetCommit ? targetCommit.slice(0, 12) : "missing"}, got ${currentTargetCommit ? currentTargetCommit.slice(0, 12) : "missing"}); retry deliver`,
        details: {
          reason: "ERR_TARGET_BRANCH_DRIFT",
          runId,
          targetBranch,
          expectedTargetCommit: targetCommit,
          currentTargetCommit,
          expectedIntegrationCommit,
        },
        warnings,
      };
      return;
    }

    const delivered = await mq.deliverToBranch({
      integrationBranch: state.integrationBranch,
      targetBranch,
      requireClean: input.requireClean,
      strategy: state.mergeStrategy,
    });
    if (!delivered.ok) {
      finalResult = {
        ok: false,
        code: "ERR_INVALID_STATE",
        message: delivered.error ?? `Failed to deliver to "${targetBranch}"`,
        details: { runId, targetBranch },
        warnings,
      };
      return;
    }

    const now = engine.now();
    const commit = delivered.commit ?? "";
    const event: OrchEvent = {
      seq: state.eventSeq + 1,
      runId,
      at: now,
      type: "merge.delivered",
      targetBranch,
      commit,
      skippedFullVerify,
      ...(skipReason !== undefined ? { skipReason } : {}),
      ...(verificationSummary !== undefined ? { verificationSummary } : {}),
    };
    const nextState: RunState = {
      ...state,
      eventSeq: event.seq,
      updatedAt: now,
    };
    await engine.persistAndEmit(
      nextState,
      [event],
      input.suppressSelfEcho
        ? {
            suppressEventNoticeTypes: new Set<OrchEvent["type"]>([
              "merge.delivered",
            ]),
          }
        : undefined,
    );

    finalResult = {
      ok: true,
      runId,
      targetBranch,
      commit,
      warnings,
      skippedFullVerify,
      ...(skipReason !== undefined ? { skipReason } : {}),
      ...(verificationSummary !== undefined ? { verificationSummary } : {}),
      state: nextState,
    };
  });

  return finalResult;
}
