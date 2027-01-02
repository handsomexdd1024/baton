import {
  isHardBlockedSecretPath,
} from "@baton/isolation";
import type {
  CommandRunResult,
  OrchErrorCode,
  RunState,
  TaskContract,
} from "@baton/protocol";
import type { OrchestratorEngine } from "./engine.js";
import { computeFinalReviewTarget, type FinalReviewScope } from "./run-review.js";

const MAX_SCOPED_DIFF_CHARS = 48_000;
const MAX_SCOPED_STAT_CHARS = 16_000;
const MAX_PASSED_SLICE_REVIEWS = 40;
const MAX_SLICE_SUMMARY_CHARS = 240;
const MAX_PASSED_SLICE_REVIEWS_CHARS = 8_000;

function extractNoteRefs(text: string): string[] {
  const matches = text.match(/\bnote:[A-Za-z0-9._:/-]+/g);
  return matches ? [...new Set(matches)] : [];
}

function buildPassedSliceReviewsXml(state: RunState): { xml: string; count: number } {
  const passed = Object.values(state.tasks)
    .filter(
      (task) =>
        task.kind === "review" &&
        task.status === "done" &&
        task.verdict?.verdict === "pass" &&
        (task.reviewScope === "task" ||
          (task.reviewScope === undefined && task.reviewedTaskId !== undefined)),
    )
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  if (passed.length === 0) {
    return { xml: "", count: 0 };
  }
  const lines: string[] = [];
  let charBudget = MAX_PASSED_SLICE_REVIEWS_CHARS;
  const shown = passed.slice(0, MAX_PASSED_SLICE_REVIEWS);
  let included = 0;
  for (const rev of shown) {
    const verdict = rev.verdict!;
    const rawSummary = verdict.summary.replace(/\s+/g, " ").trim();
    const summary =
      rawSummary.length > MAX_SLICE_SUMMARY_CHARS
        ? `${rawSummary.slice(0, MAX_SLICE_SUMMARY_CHARS)}...`
        : rawSummary;
    const noteRefs = [
      ...new Set([
        ...extractNoteRefs(verdict.summary),
        ...extractNoteRefs(rev.objective),
      ]),
    ].slice(0, 6);
    const attrs = [
      `reviewTaskId="${escapeXml(rev.id)}"`,
      rev.reviewedTaskId ? `reviewedTaskId="${escapeXml(rev.reviewedTaskId)}"` : null,
      `role="${escapeXml(verdict.reviewerRole)}"`,
      verdict.verdictStartTreeHash
        ? `treeHash="${escapeXml(verdict.verdictStartTreeHash)}"`
        : null,
      noteRefs.length > 0 ? `refs="${escapeXml(noteRefs.join(","))}"` : null,
    ]
      .filter((item): item is string => item !== null)
      .join(" ");
    const line = `    <slice_review ${attrs}>${escapeXml(summary)}</slice_review>`;
    if (included > 0 && line.length > charBudget) break;
    lines.push(line);
    charBudget -= line.length + 1;
    included += 1;
  }
  const omitted = passed.length - included;
  const xml = [
    `  <passed_slice_reviews total="${passed.length}" shown="${included}"${omitted > 0 ? ` omitted="${omitted}"` : ""}>`,
    ...lines,
    "  </passed_slice_reviews>",
  ].join("\n");
  return { xml, count: passed.length };
}

function escapeXml(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function commandXml(source: string, taskId: string | null, record: CommandRunResult): string {
  const passed = record.passed;
  return `  <command source="${escapeXml(source)}"${taskId ? ` taskId="${escapeXml(taskId)}"` : ""} name="${escapeXml(record.command)}" exitCode="${record.exitCode}" durationMs="${record.durationMs}" timedOut="${record.timedOut}" passed="${passed}"/>`;
}

async function collectScopedDiff(
  engine: OrchestratorEngine,
  state: RunState,
  scope: FinalReviewScope,
  target: { head: string | null; treeHash: string | null; changedPaths: string[] },
): Promise<{ stat: string; patch: string; truncated: boolean; changedPaths: string[] }> {
  const base = scope === "run"
    ? state.runBaseSnapshotCommit ?? state.runBaseHead
    : state.runBaseHead ?? state.baseBranch;
  const end = scope === "run" ? target.treeHash : target.head;
  let changedPaths = target.changedPaths;
  if (scope === "delivery") {
    const names = await engine.deps.verifier.git.run(
      state.repoRoot,
      ["diff", "--name-only", "-z", `${base}`, `${end}`],
      { maxOutputBytes: 4 * 1024 * 1024 },
    );
    if (names.exitCode !== 0) {
      throw new Error(`Unable to enumerate final-review paths: ${names.stderr.trim()}`);
    }
    changedPaths = names.stdout.split("\0").filter(Boolean);
  }
  changedPaths = [...new Set(changedPaths)].filter((p) => !isHardBlockedSecretPath(p));
  if (!base || !end || changedPaths.length === 0) {
    return { stat: "No reviewable non-secret changed paths.", patch: "", truncated: false, changedPaths };
  }
  const args = ["-c", "core.quotepath=false", "diff", "--no-color", "--no-ext-diff"];
  const [stat, patch] = await Promise.all([
    engine.deps.verifier.git.run(
      state.repoRoot,
      [...args, "--stat", base, end, "--", ...changedPaths],
      { maxOutputBytes: MAX_SCOPED_STAT_CHARS },
    ),
    engine.deps.verifier.git.run(
      state.repoRoot,
      [...args, "--unified=3", base, end, "--", ...changedPaths],
      { maxOutputBytes: MAX_SCOPED_DIFF_CHARS * 4 },
    ),
  ]);
  if (stat.exitCode !== 0 || patch.exitCode !== 0) {
    throw new Error(`Unable to collect ${scope} review diff: ${(patch.stderr || stat.stderr).trim()}`);
  }
  const truncated = patch.stdout.length > MAX_SCOPED_DIFF_CHARS;
  return {
    stat: stat.stdout,
    patch: truncated
      ? `${patch.stdout.slice(0, MAX_SCOPED_DIFF_CHARS)}\n...[diff truncated to ${MAX_SCOPED_DIFF_CHARS} chars]`
      : patch.stdout,
    truncated,
    changedPaths,
  };
}

/** Server-side aggregate CI proof and full diff for run/delivery scoped reviews. */
export async function buildScopedReviewExecutionPacket(
  engine: OrchestratorEngine,
  state: RunState,
  task: TaskContract,
): Promise<string> {
  const scope = task.reviewScope;
  if ((scope !== "run" && scope !== "delivery") || !task.reviewTargetHead) return "";
  const target = await computeFinalReviewTarget(engine.deps.verifier, state, scope);
  if (scope === "run" && target.head !== state.runBaseHead && target.changedPaths.length === 0) {
    target.head = state.runBaseHead ?? null;
  }
  if (target.head !== task.reviewTargetHead) {
    const failure = new Error(`Scoped review "${task.id}" target drifted before dispatch`);
    throw Object.assign(failure, {
      code: "ERR_TREE_HASH_DRIFT" satisfies OrchErrorCode,
      details: { reviewTargetHead: task.reviewTargetHead, actualTargetHead: target.head },
    });
  }
  const diff = await collectScopedDiff(engine, state, scope, target);
  const commands: string[] = [];
  for (const covered of Object.values(state.tasks)) {
    if (covered.kind === "review" || covered.evidence?.kind !== "git-diff" || !covered.evidence.allPassed) continue;
    for (const record of covered.evidence.commandsRun) {
      commands.push(commandXml("KernelVerifier", covered.id, record));
    }
  }
  for (const entry of state.mergeQueue) {
    if (entry.status !== "merged") continue;
    for (const record of entry.smokeCommandsRun ?? []) {
      commands.push(commandXml("MergeQueue", entry.taskId, record));
    }
  }
  const escapedPatch = escapeXml(diff.patch);
  const patchTruncated = diff.truncated || escapedPatch.length > MAX_SCOPED_DIFF_CHARS;
  const boundedPatch = patchTruncated
    ? `${escapedPatch.slice(0, MAX_SCOPED_DIFF_CHARS)}\n...[escaped diff truncated to ${MAX_SCOPED_DIFF_CHARS} chars]`
    : escapedPatch;
  const passedSlices =
    scope === "delivery" ? buildPassedSliceReviewsXml(state) : { xml: "", count: 0 };
  const policyText =
    scope === "delivery" && passedSlices.count > 0
      ? "Passed per-slice reviews are summarized in <passed_slice_reviews>. Prioritize cross-slice seams, contract consistency, integration smoke attestations, security boundaries, test authenticity, and unreviewed changes rather than mechanically re-reading every already-passed slice file. DO NOT run builds, tests or verifyCommands; local CI and integration smoke have already been executed by the server."
      : "Review the complete attested change set, security boundaries and test authenticity. DO NOT run builds, tests or verifyCommands; local CI and integration smoke have already been executed by the server.";
  return [
    "<ci_attestation>",
    `  <source>KernelVerifier + MergeQueue; reviewTaskId=${escapeXml(task.id)}; scope=${scope}; resultTreeHash=${escapeXml(target.head ?? "no-net-change")}; targetTreeHash=${escapeXml(target.treeHash ?? "unchanged")}</source>`,
    `  <changeCount>${diff.changedPaths.length}</changeCount>`,
    `  <policy>${policyText}</policy>`,
    ...(passedSlices.xml ? [passedSlices.xml] : []),
    ...commands,
    `  <diffRange base="${escapeXml(scope === "run" ? state.runBaseSnapshotCommit ?? "" : state.runBaseHead ?? state.baseBranch)}" target="${escapeXml(target.head ?? "no-net-change")}" targetTree="${escapeXml(target.treeHash ?? "unchanged")}">`,
    "  <stat>",
    escapeXml(diff.stat),
    "  </stat>",
    `  <patch truncated="${patchTruncated}">`,
    boundedPatch,
    "  </patch>",
    "  </diffRange>",
    "</ci_attestation>",
  ].join("\n");
}
