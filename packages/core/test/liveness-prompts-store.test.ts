import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  addTasksToRun,
  buildInitialTaskPacket,
  buildMemberPendingDeliveriesPacket,
  buildMemberSystemPrompt,
  buildRunTailInjection,
  buildStaticCaptainSystemPrompt,
  buildTierPolicyBrief,
  computePromptFingerprint,
  evaluateSweepTick,
  evaluateTurnFinished,
  FsStore,
  issueLease,
  loadHostRouteProfile,
  loadTeamTopologies,
  markLeaseHostOffline,
  MAX_DEP_SUMMARY_CHARS,
  MAX_TOTAL_DEP_SUMMARY_CHARS,
  mergeRouteOverlay,
  reconcileColdBoot,
  resolveConfigDir,
  resolveTeamsDir,
  resumePausedRun,
  t,
  validateTopologyAgainstRoutes,
} from "@baton/core";
import type {
  CommLogEntry,
  MemberPendingDelivery,
  OrchEvent,
  TaskContract,
} from "@baton/protocol";
import { SHARED_NOTE_MAX_BYTES } from "@baton/protocol";
import {
  DEV_A_REF,
  makeMember,
  makeRouteProfile,
  makeRunState,
  makeTaskInput,
  makeTopology,
  NOW,
  REMOTE_WIN_REF,
} from "./fixtures.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("core/machine/liveness", () => {
  const policy = { maxL1Reminders: 2, zeroByteStallMs: 60_000, idleGraceMs: 10_000 };

  it("escalates L1 reminders (<=2) to L2 stalled with actionable suggestions", () => {
    const base = makeRunState({
      members: { "engineer-1": makeMember("engineer-1", DEV_A_REF) },
    });
    const added = addTasksToRun(base, [makeTaskInput({ id: "T1", title: "Write core" })], NOW);
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    const leased = issueLease(
      added.value.state,
      { taskId: "T1", role: "engineer-1", agentRef: DEV_A_REF, baseCommit: null, worktreePath: "/wt/T1", branchName: "orch/T1" },
      NOW + 1,
    );
    expect(leased.ok).toBe(true);
    if (!leased.ok) return;

    const r1 = evaluateTurnFinished(leased.value.state, "engineer-1", policy, NOW + 10);
    expect(r1.decisions[0]?.action).toBe("send_l1_reminder");
    expect(r1.events).toHaveLength(0);
    expect(r1.state.leases[leased.value.lease.attemptId]?.remindersSent).toBe(1);

    const r2 = evaluateTurnFinished(r1.state, "engineer-1", policy, NOW + 20);
    expect(r2.decisions[0]?.action).toBe("send_l1_reminder");
    expect(r2.events).toHaveLength(0);
    expect(r2.state.leases[leased.value.lease.attemptId]?.remindersSent).toBe(2);

    const r3 = evaluateTurnFinished(r2.state, "engineer-1", policy, NOW + 30);
    expect(r3.decisions[0]?.action).toBe("escalate_l2_stalled");
    expect(r3.decisions[0]?.suggestions).toEqual(["amend/split", "upgrade", "reassign"]);
    expect(r3.state.leases[leased.value.lease.attemptId]?.status).toBe("stalled");
    expect(r3.state.members["engineer-1"]?.state).toBe("stalled");
    expect(r3.events[0]?.type).toBe("lease.stalled");
  });

  it("evaluateSweepTick flags silent zero-byte worktree writes and skips host_offline leases", () => {
    const base = makeRunState({
      members: {
        "engineer-1": makeMember("engineer-1", DEV_A_REF),
        "cua-1": makeMember("cua-1", REMOTE_WIN_REF, { tier: "cua" }),
      },
    });
    const added = addTasksToRun(
      base,
      [
        makeTaskInput({ id: "LOCAL-1", title: "Local worktree", isolation: "worktree", inScope: ["a.ts"] }),
        makeTaskInput({ id: "WIN-1", title: "Remote host work", role: "cua-1", isolation: "worktree", inScope: ["b.ts"] }),
        makeTaskInput({ id: "READ-1", title: "Research", kind: "research", isolation: "read-only", inScope: ["c.ts"] }),
      ],
      NOW,
    );
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    const l1 = issueLease(added.value.state, { taskId: "LOCAL-1", role: "engineer-1", agentRef: DEV_A_REF, baseCommit: null, worktreePath: "/wt/1", branchName: "orch/1" }, NOW);
    expect(l1.ok).toBe(true);
    if (!l1.ok) return;
    const l2 = issueLease(l1.value.state, { taskId: "WIN-1", role: "cua-1", agentRef: REMOTE_WIN_REF, baseCommit: null, worktreePath: "/wt/2", branchName: "orch/2" }, NOW);
    expect(l2.ok).toBe(true);
    if (!l2.ok) return;
    const l3 = issueLease(l2.value.state, { taskId: "READ-1", role: "engineer-1", agentRef: DEV_A_REF, baseCommit: null, worktreePath: null, branchName: null }, NOW);
    expect(l3.ok).toBe(true);
    if (!l3.ok) return;

    // Mark remote host offline
    const off = markLeaseHostOffline(l3.value.state, "exusiai", NOW + 1_000);

    // Within grace period -> no decisions
    const early = evaluateSweepTick(off.state, { "LOCAL-1": 0, "WIN-1": 0, "READ-1": 0 }, policy, NOW + 30_000);
    expect(early.decisions).toHaveLength(0);

    // Past threshold -> flags ONLY LOCAL-1 (skips host_offline WIN-1 and read-only READ-1)
    const sweep = evaluateSweepTick(off.state, { "LOCAL-1": 0, "WIN-1": 0, "READ-1": 0 }, policy, NOW + 61_000);
    expect(sweep.decisions.map((d) => d.taskId)).toEqual(["LOCAL-1"]);
    expect(sweep.decisions[0]?.action).toBe("send_l1_reminder");

    // Non-zero dirty bytes -> skipped
    const active = evaluateSweepTick(off.state, { "LOCAL-1": 128, "WIN-1": 0 }, policy, NOW + 61_000);
    expect(active.decisions).toHaveLength(0);
  });

  it("handles L3 cold boot pause on ownerBootId mismatch and explicit resumePausedRun", () => {
    const base = makeRunState({
      bootId: "boot-old",
      members: { "engineer-1": makeMember("engineer-1", DEV_A_REF) },
    });
    const added = addTasksToRun(base, [makeTaskInput({ id: "T1", title: "Active task" })], NOW);
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    const leased = issueLease(
      added.value.state,
      { taskId: "T1", role: "engineer-1", agentRef: DEV_A_REF, baseCommit: null, worktreePath: "/wt/T1", branchName: "orch/T1" },
      NOW + 1,
    );
    expect(leased.ok).toBe(true);
    if (!leased.ok) return;

    // Matching bootId -> no-op
    const sameBoot = reconcileColdBoot(leased.value.state, "boot-old", NOW + 2);
    expect(sameBoot.paused).toBe(false);
    expect(sameBoot.interruptedLeaseIds).toEqual([]);

    // Mismatched bootId -> pauses run & interrupts active lease
    const cold = reconcileColdBoot(leased.value.state, "boot-new", NOW + 3);
    expect(cold.paused).toBe(true);
    expect(cold.state.status).toBe("paused");
    expect(cold.interruptedLeaseIds).toEqual([leased.value.lease.attemptId]);
    expect(cold.state.leases[leased.value.lease.attemptId]?.status).toBe("interrupted");

    // Resuming a non-paused run fails
    const badResume = resumePausedRun(leased.value.state, "boot-new", NOW + 4);
    expect(badResume.ok).toBe(false);
    if (!badResume.ok) expect(badResume.error.code).toBe("ERR_INVALID_STATE");

    // Explicit resume adopts boot-new, re-activates run, resets interrupted task to todo
    const resumed = resumePausedRun(cold.state, "boot-new", NOW + 5);
    expect(resumed.ok).toBe(true);
    if (!resumed.ok) return;
    expect(resumed.value.state.status).toBe("active");
    expect(resumed.value.state.bootId).toBe("boot-new");
    expect(resumed.value.state.tasks["T1"]?.status).toBe("todo");
    expect(resumed.value.state.tasks["T1"]?.activeAttemptId).toBeNull();
    expect(resumed.value.state.members["engineer-1"]?.state).toBe("idle");
  });
});

describe("core/prompts prefix cache & truncation", () => {
  it("produces 100% byte-identical static prefix and FNV-1a fingerprint across catalog orderings", () => {
    const catA = [
      { name: "zeta", description: "Z team" },
      { name: "alpha", description: "A team" },
    ];
    const catB = [...catA].reverse();

    const pZhA = buildStaticCaptainSystemPrompt(catA, "zh");
    const pZhB = buildStaticCaptainSystemPrompt(catB, "zh");
    const pEn = buildStaticCaptainSystemPrompt(catA, "en");

    expect(pZhA).toBe(pZhB);
    expect(computePromptFingerprint(pZhA)).toMatch(/^[0-9a-f]{16}$/);
    expect(computePromptFingerprint(pZhA)).toBe(computePromptFingerprint(pZhB));
    expect(computePromptFingerprint(pZhA)).not.toBe(computePromptFingerprint(pEn));

    // Dynamic state goes ONLY into run tail injection
    const topology = makeTopology();
    const tail1 = buildRunTailInjection(makeRunState({ runId: "run-1", mode: "team", commSeq: 7, updatedAt: NOW }), topology);
    const tail2 = buildRunTailInjection(makeRunState({ runId: "run-2", mode: "contract", commSeq: 12, updatedAt: NOW + 999_999 }), topology);
    expect(tail1).toContain("run-1");
    expect(tail1).toContain("7");
    expect(tail2).toContain("run-2");
    expect(tail2).toContain("12");
    expect(tail1).not.toBe(tail2);
    expect(pZhA).not.toContain("run-1");
    expect(pZhA).not.toContain("run-2");
    // Captain must end its turn and go idle instead of blocking with wait_agent.
    expect(pZhA).toContain("wait_agent");
    expect(pEn).toContain("wait_agent");
    expect(tail1).toContain("wait_agent");
    expect(tail1).toContain("idle");
    // Static prefix & member prompts must not reference legacy board channels
    for (const prompt of [pZhA, pEn, tail1, tail2]) {
      expect(prompt).not.toContain("#announcements");
      expect(prompt).not.toContain("#channel/");
      expect(prompt).not.toContain("#task/");
      expect(prompt).not.toContain("member_board");
      expect(prompt).not.toContain("orch_board");
    }
    // Captain static prefix instructs silent ACK on keepalive heartbeats in both zh and en.
    for (const prompt of [pZhA, pEn]) {
      expect(prompt).toContain('<orchestrator_inbox kind="keepalive" action_required="false">');
      expect(prompt).toContain("orch_status/orch_note");
      expect(prompt).toContain("ACK");
    }
    expect(pZhA).toContain("严禁调用 orch_status/orch_note 等工具，仅回复 ACK 立即结束回合");
    expect(pEn).toContain("never call orch_status/orch_note or any other tool; reply only ACK and immediately end the turn");

    // Captain static prefix instructs reading hint + nextSteps on ok:false/isError in both zh and en.
    for (const prompt of [pZhA, pEn]) {
      expect(prompt).toContain("ok:false");
      expect(prompt).toContain("isError");
      expect(prompt).toContain("hint");
      expect(prompt).toContain("nextSteps");
      expect(prompt).toContain("orch_run(close)");
      expect(prompt).toContain("orch_role(retire)");
      expect(prompt).toContain("confirmDisband");
    }
    expect(pZhA).toContain("禁止原样重复同一失败调用");
    expect(pEn).toContain("never repeat the identical failing call");
    expect(pZhA).toContain("默认保持 Run 活跃并保留/复用当前团队成员");
    expect(pEn).toContain("Keep the Run active and retain/reuse current team members by default");

    // Bilingual reviewer rejection summary brief requirement in member.system.reviewRule.
    const reviewRuleZh = t("zh", "member.system.reviewRule");
    const reviewRuleEn = t("en", "member.system.reviewRule");
    expect(reviewRuleZh).toContain("needs_revision / reject");
    expect(reviewRuleZh).toContain("简明情况简报");
    expect(reviewRuleZh).toContain("核心根因");
    expect(reviewRuleZh).toContain("严重级别分布");
    expect(reviewRuleEn).toContain("needs_revision / reject");
    expect(reviewRuleEn).toContain("concise situation brief for the captain");
    expect(reviewRuleEn).toContain("core root cause");
    expect(reviewRuleEn).toContain("severity distribution");

    // i18n fallback and interpolation
    expect(t("en", "missing.key")).toBe("missing.key");
    expect(t("en", "captain.static.teamLine", { name: "x", description: "y" })).toBe("- x: y");
  });

  it("keeps static prefix fingerprint constant across all modes and injects bilingual L0-L3 tier rules", () => {
    const catalog = [
      { name: "alpha", description: "A team" },
      { name: "beta", description: "B team" },
    ];
    const topology = makeTopology();
    const modes = ["none", "delegation", "team", "contract"] as const;
    // Pinned v1.2.1 golden FNV-1a 64-bit fingerprints (includes static tool quick reference with id?)
    // to prevent accidental prefix cache drift.
    const goldenZhFp = "a4392f0fb087f443";
    const goldenEnFp = "a87bf5bd89eef481";
    expect(computePromptFingerprint(buildStaticCaptainSystemPrompt([], "zh"))).toBe("ae9def1e6ec9c38c");
    expect(computePromptFingerprint(buildStaticCaptainSystemPrompt([], "en"))).toBe("db46a76a394ce2a2");

    for (const mode of modes) {
      // Static prefix never varies with mode or run state
      expect(computePromptFingerprint(buildStaticCaptainSystemPrompt(catalog, "zh"))).toBe(goldenZhFp);
      expect(computePromptFingerprint(buildStaticCaptainSystemPrompt(catalog, "en"))).toBe(goldenEnFp);

      for (const lang of ["zh", "en"] as const) {
        const brief = buildTierPolicyBrief(mode, lang);
        const tail = buildRunTailInjection(
          makeRunState({
            runId: `run-${mode}-${lang}`,
            language: lang,
            mode,
            gate: mode === "team" || mode === "contract" ? "brief-confirm" : "auto",
            integrationBranch: `orch/run-${mode}/main`,
            integrationSmokeCommands: ["pnpm smoke"],
          }),
          topology,
        );
        expect(tail).toContain(brief);
        expect(tail).toContain("wait_agent");
        expect(tail).toContain("idle");
      }
    }

    // L0 (none) direct mode — zh & en, including default gate: "brief-confirm" never leaking into L0 output
    for (const lang of ["zh", "en"] as const) {
      const tailL0 = buildRunTailInjection(
        makeRunState({
          runId: "run-l0",
          language: lang,
          mode: "none",
          gate: "brief-confirm",
          integrationBranch: "orch/run-l0/main",
          integrationSmokeCommands: ["pnpm smoke"],
        }),
        topology,
      );
      expect(tailL0).toContain("L0 (none)");
      expect(tailL0).toContain("RunBrief");
      expect(tailL0).toContain("kickoff");
      expect(tailL0).toContain("MergeQueue");
      expect(tailL0).toContain(lang === "zh" ? "门控：none" : "gate: none");
      expect(tailL0).not.toContain("门控：brief-confirm");
      expect(tailL0).not.toContain("gate: brief-confirm");
      expect(tailL0).not.toContain("等待用户真实回复确认 brief");
      expect(tailL0).not.toContain("requires a real user reply after the brief");
      expect(tailL0).not.toContain("member_note");
      expect(tailL0).not.toContain("note:<key>");
      expect(tailL0).not.toContain("member_verdict");
      expect(tailL0).not.toContain("orch/run-l0/main");
      expect(tailL0).not.toContain("pnpm smoke");
      expect(tailL0).toContain("orch_run(close)");
      expect(tailL0).toContain("orch_role(retire)");
      expect(tailL0).toContain("confirmDisband");
      expect(tailL0).toContain(lang === "zh" ? "默认保持 Run 活跃" : "keep the Run active");
      expect(tailL0).toContain(lang === "zh" ? "用户明确要求解散或重建" : "explicitly requests disbanding or rebuilding");
    }

    // L1 (delegation) — zh & en, including locked auto gate even if state.gate is brief-confirm
    for (const lang of ["zh", "en"] as const) {
      const tailL1 = buildRunTailInjection(
        makeRunState({
          runId: "run-l1",
          language: lang,
          mode: "delegation",
          gate: "brief-confirm",
          integrationBranch: "orch/run-l1/main",
          integrationSmokeCommands: ["pnpm smoke"],
        }),
        topology,
      );
      expect(tailL1).toContain("L1 (delegation)");
      expect(tailL1).toContain("RunBrief");
      expect(tailL1).toContain("kickoff");
      expect(tailL1).toContain("<=4");
      expect(tailL1).toContain("<=1");
      expect(tailL1).toContain("shared-soft");
      expect(tailL1).toContain("read-only");
      expect(tailL1).toContain("worktree");
      expect(tailL1).toContain("review");
      expect(tailL1).toContain("MergeQueue");
      expect(tailL1).toContain("SharedNotes");
      expect(tailL1).toContain("CaptainOutbox");
      expect(tailL1).toContain("ERR_TIER_LIMIT");
      expect(tailL1).toContain('orch_run(action="set_mode", runId, mode="team")');
      expect(tailL1).not.toContain('orch_run(mode="team")');
      expect(tailL1).toContain(lang === "zh" ? "门控：auto" : "gate: auto");
      expect(tailL1).not.toContain("门控：brief-confirm");
      expect(tailL1).not.toContain("gate: brief-confirm");
      // Role boundary, expansion, gate and wrapup must NOT nudge L1 into brief/review/MergeQueue
      expect(tailL1).not.toContain("member_verdict");
      expect(tailL1).not.toContain("orch/run-l1/main");
      expect(tailL1).not.toContain("pnpm smoke");
      expect(tailL1).not.toContain("2-3 parallel");
      expect(tailL1).not.toContain("2–3 路");
      expect(tailL1).not.toContain("等待用户真实回复确认 brief");
      expect(tailL1).not.toContain("requires a real user reply after the brief");
      expect(tailL1).toContain("orch_run(close)");
      expect(tailL1).toContain("orch_role(retire)");
      expect(tailL1).toContain("confirmDisband");
      expect(tailL1).toContain(lang === "zh" ? "默认保持 Run 活跃" : "keep the Run active");
      expect(tailL1).toContain(lang === "zh" ? "用户明确要求解散或重建" : "explicitly requests disbanding or rebuilding");
    }
    expect(buildTierPolicyBrief("delegation", "zh")).toContain("禁止写 RunBrief");
    expect(buildTierPolicyBrief("delegation", "en")).toContain("never write a RunBrief");

    // W1-H4 core & W1-L1: L1 enables SharedNotes (member_note) while omitting review,
    // and L1/L2 template isolation displays effective "shared-soft" instead of "worktree".
    for (const lang of ["zh", "en"] as const) {
      const wtTopology = {
        ...topology,
        anchors: topology.anchors.map((a) => ({ ...a, isolation: "worktree" as const })),
        dynamicRoles: topology.dynamicRoles.map((d) => ({ ...d, isolation: "worktree" as const })),
      };
      const l1Tail = buildRunTailInjection(makeRunState({ runId: "run-l1-notes", language: lang, mode: "delegation" }), wtTopology);
      expect(l1Tail).toContain("member_note");
      expect(l1Tail).toContain("note:<key>");
      expect(l1Tail).not.toContain("member_verdict");
      expect(l1Tail).not.toContain(lang === "zh" ? "隔离=worktree" : "isolation=worktree");
      expect(l1Tail).toContain(lang === "zh" ? "隔离=shared-soft" : "isolation=shared-soft");

      const l2Tail = buildRunTailInjection(makeRunState({ runId: "run-l2-clamp", language: lang, mode: "team" }), wtTopology);
      expect(l2Tail).not.toContain(lang === "zh" ? "隔离=worktree" : "isolation=worktree");
      expect(l2Tail).toContain(lang === "zh" ? "隔离=shared-soft" : "isolation=shared-soft");
    }

    // L2 (team) — zh & en
    for (const lang of ["zh", "en"] as const) {
      const tailL2 = buildRunTailInjection(
        makeRunState({
          runId: "run-l2",
          language: lang,
          mode: "team",
          gate: "brief-confirm",
          integrationBranch: "orch/run-l2/main",
          integrationSmokeCommands: ["pnpm smoke"],
        }),
        topology,
      );
      expect(tailL2).toContain("L2 (team)");
      expect(tailL2).toContain("brief-confirm");
      expect(tailL2).toContain("shared-soft");
      expect(tailL2).toContain("inScope");
      expect(tailL2).toContain("worktree");
      expect(tailL2).toContain("SharedNotes");
      expect(tailL2).toContain("KernelVerifier");
      expect(tailL2).toContain("MergeQueue");
      expect(tailL2).toContain("member_note");
      expect(tailL2).not.toContain("orch/run-l2/main");
      expect(tailL2).not.toContain("pnpm smoke");
      expect(tailL2).toContain("orch_run(close)");
      expect(tailL2).toContain("orch_role(retire)");
      expect(tailL2).toContain("confirmDisband");
      expect(tailL2).toContain(lang === "zh" ? "默认保持 Run 活跃" : "keep the Run active");
      expect(tailL2).toContain(lang === "zh" ? "用户明确要求解散或重建" : "explicitly requests disbanding or rebuilding");
    }
    expect(buildTierPolicyBrief("team", "zh")).toContain("并发写<=3");
    expect(buildTierPolicyBrief("team", "en")).toContain("up to 3 concurrent writers");

    // L3 (contract) — zh & en
    for (const lang of ["zh", "en"] as const) {
      const tailL3 = buildRunTailInjection(
        makeRunState({
          runId: "run-l3",
          language: lang,
          mode: "contract",
          gate: "brief-confirm",
          integrationBranch: "orch/run-l3/main",
          integrationSmokeCommands: ["pnpm smoke"],
        }),
        topology,
      );
      expect(tailL3).toContain("L3 (contract)");
      expect(tailL3).toContain("research/architecture/skeleton");
      expect(tailL3).toContain("contract");
      expect(tailL3).toContain("inScope");
      expect(tailL3).toContain("verifyCommands");
      expect(tailL3).toContain("S|M|L|X");
      expect(tailL3).toContain("whyNotSplittable");
      expect(tailL3).toContain("brief-confirm");
      expect(tailL3).toContain("shared-soft");
      expect(tailL3).toContain("worktree");
      expect(tailL3).toContain("remote-env");
      expect(tailL3).toContain("remote-git");
      expect(tailL3).toContain("member_verdict");
      expect(tailL3).toContain("resultTreeHash");
      expect(tailL3).toContain("repair→re-review");
      expect(tailL3).toContain("MergeQueue");
      expect(tailL3).toContain("orch/run-l3/main");
      expect(tailL3).toContain("pnpm smoke");
      expect(tailL3).toContain("orch_run(close)");
      expect(tailL3).toContain("orch_role(retire)");
      expect(tailL3).toContain("confirmDisband");
      expect(tailL3).toContain(lang === "zh" ? "默认保持 Run 活跃" : "keep the Run active");
      expect(tailL3).toContain(lang === "zh" ? "用户明确要求解散或重建" : "explicitly requests disbanding or rebuilding");
    }
    expect(buildTierPolicyBrief("contract", "zh")).toContain("两阶段建图");
    expect(buildTierPolicyBrief("contract", "en")).toContain("two-phase graph building");
  });

  it("truncates dependency summaries at 2,000 chars per dep and 12,000 chars total", () => {
    const topology = makeTopology();
    const sysPrompt = buildMemberSystemPrompt("engineer-1", { id: "dev", ...topology.tiers["dev"]! }, "Keep edits small", "en");
    expect(sysPrompt).toContain("engineer-1");
    expect(sysPrompt).toContain("Keep edits small");
    expect(sysPrompt).toContain("member_report");
    expect(sysPrompt).toContain("member_note");
    expect(sysPrompt).toContain("note:<key>");
    expect(sysPrompt).toContain("AttemptLease");
    expect(sysPrompt).not.toContain("member_board");
    expect(sysPrompt).not.toContain("#announcements");
    expect(sysPrompt).toContain("ok:false");
    expect(sysPrompt).toContain("isError");
    expect(sysPrompt).toContain("hint");
    expect(sysPrompt).toContain("nextSteps");
    expect(sysPrompt).toContain("never repeat the identical failing call");
    const sysPromptZh = buildMemberSystemPrompt("engineer-1", { id: "dev", ...topology.tiers["dev"]! }, "保持小步修改", "zh");
    expect(sysPromptZh).toContain("ok:false");
    expect(sysPromptZh).toContain("isError");
    expect(sysPromptZh).toContain("hint");
    expect(sysPromptZh).toContain("nextSteps");
    expect(sysPromptZh).toContain("禁止原样重复同一失败调用");
    expect(t("zh", "member.system.reporting").length).toBeLessThan(800);
    for (const lang of ["zh", "en"] as const) {
      const reporting = t(lang, "member.system.reporting");
      for (const token of [
        "member_task",
        "member_report",
        "member_note",
        "member_plan",
        "member_verdict",
        "attemptId",
        "planText",
        "rationale",
        "verdict",
      ]) {
        expect(reporting).toContain(token);
      }
      const prefix = buildStaticCaptainSystemPrompt([], lang);
      for (const token of [
        "orch_run",
        "orch_tasks",
        "orch_note",
        "orch_message",
        "orch_merge",
        "orch_approve",
        "orch_role",
        "orch_status",
        "teamName",
        "id?,kind,title",
        "task.kind",
        "isolation",
        "difficulty",
        "whyNotSplittable",
        "busyBehavior",
      ]) {
        expect(prefix).toContain(token);
      }
    }

    const baseTask: TaskContract = {
      id: "T-MAIN",
      grade: "contract",
      kind: "integration",
      title: "Integrate",
      objective: "Join deps",
      role: "engineer-1",
      after: [],
      difficulty: "M",
      inScope: ["src/index.ts"],
      outOfScope: [],
      acceptance: ["all green"],
      verifyCommands: ["pnpm test"],
      isolation: "worktree",
      maxRepairRounds: 2,
      repairRound: 0,
      contractRevision: 1,
      status: "doing",
      planApprovalRequired: false,
      plan: null,
      activeAttemptId: "att-main",
      leaseEpoch: 1,
      authorAgentRef: DEV_A_REF,
      authorRole: "engineer-1",
      evidence: null,
      verdict: null,
      summary: "",
      failureStreak: 0,
      createdAt: NOW,
      updatedAt: NOW,
    };

    const makeDep = (idx: number, len: number): TaskContract => ({
      ...baseTask,
      id: `DEP-${idx}`,
      title: `Dep ${idx}`,
      status: "done",
      summary: String(idx).repeat(len).slice(0, len),
      evidence: {
        kind: "artifact-bundle",
        attemptId: `att-dep-${idx}`,
        artifacts: [
          {
            path: `artifacts/att-dep-${idx}/report.md`,
            mimeType: "text/markdown",
            bytes: len,
            sha256: "a".repeat(64),
            uploadedAt: NOW,
          },
        ],
        assertions: [],
        allPassed: true,
        verifiedAt: NOW,
      },
    });

    // 8 deps × 2,500 chars each = 20,000 raw; per-dep cap = 2,000 -> first 6 get 2,000 (12,000 total), deps 7 & 8 get 0 chars
    const deps = Array.from({ length: 8 }, (_, i) => makeDep(i + 1, 2_500));
    const lease = {
      attemptId: "att-main",
      taskId: "T-MAIN",
      role: "engineer-1",
      agentRef: DEV_A_REF,
      leaseEpoch: 1,
      contractRevision: 1,
      baseCommit: null,
      worktreePath: "/wt/main",
      branchName: "orch/main",
      status: "active" as const,
      startedAt: NOW,
      lastActivityAt: NOW,
      remindersSent: 0,
      degradedCapabilities: [],
    };

    const packet = buildInitialTaskPacket(baseTask, lease, deps, "en", undefined, { runId: "run-dogfood-1" });
    // W1-DOGFOOD-01: member.initial.lease must expose runId for shared-soft/read-only members.
    expect(packet).toContain("runId=run-dogfood-1");
    expect(buildInitialTaskPacket(baseTask, lease, deps, "zh", undefined, { runId: "run-dogfood-1" })).toContain("runId=run-dogfood-1");
    expect(packet).toContain(`kept ${MAX_DEP_SUMMARY_CHARS}`);
    expect(packet).toContain("kept 0");
    expect(packet).toContain("task_show: DEP-1");
    expect(packet).toContain("task_show: DEP-8");
    expect(packet).toContain("artifacts/att-dep-1/report.md");
    // Ensure total kept characters equals MAX_TOTAL_DEP_SUMMARY_CHARS
    const keptMatches = [...packet.matchAll(/kept (\d+)/g)].map((m) => Number(m[1]));
    const totalKept = keptMatches.reduce((a, b) => a + b, 0);
    expect(totalKept).toBe(MAX_TOTAL_DEP_SUMMARY_CHARS);

    // Initial task packet also renders matching pendingDeliveries when provided
    const deliveries: MemberPendingDelivery[] = [
      { id: "d0", commSeq: 1, from: "captain", text: "idle-ok", refs: ["note:spec"], taskId: null, attemptId: null, leaseEpoch: 0, createdAt: NOW, expiresAt: NOW + 60_000, retryCount: 0 },
      { id: "d1", commSeq: 2, from: "captain", text: "stale-epoch-1", refs: [], taskId: "T-MAIN", attemptId: "att-old", leaseEpoch: 1, createdAt: NOW, expiresAt: NOW + 60_000, retryCount: 0 },
      { id: "d2", commSeq: 3, from: "captain", text: "fresh-epoch-2", refs: [], taskId: "T-MAIN", attemptId: "att-main", leaseEpoch: 2, createdAt: NOW, expiresAt: NOW + 60_000, retryCount: 0 },
      { id: "d3", commSeq: 4, from: "captain", text: "expired-ok", refs: [], taskId: null, attemptId: null, leaseEpoch: 0, createdAt: NOW, expiresAt: NOW + 10, retryCount: 0 },
    ];
    const packetWithMail = buildInitialTaskPacket(baseTask, { ...lease, leaseEpoch: 2 }, deps, "en", deliveries);
    expect(packetWithMail).toContain("idle-ok");
    expect(packetWithMail).toContain("note:spec");
    expect(packetWithMail).toContain("fresh-epoch-2");
    expect(packetWithMail).not.toContain("stale-epoch-1");

    const standalone = buildMemberPendingDeliveriesPacket(deliveries, "en", {
      lease: { ...lease, leaseEpoch: 2 },
      now: NOW + 20,
    });
    expect(standalone).toContain("idle-ok");
    expect(standalone).toContain("fresh-epoch-2");
    expect(standalone).not.toContain("stale-epoch-1");
    expect(standalone).not.toContain("expired-ok");

    // shared-soft write task injects destructive-git prohibitions and optional hotDirtyFiles (capped at 10)
    const softWriteTask: TaskContract = {
      ...baseTask,
      kind: "implementation",
      isolation: "shared-soft",
    };
    const hotFiles = Array.from({ length: 12 }, (_, i) => `src/hot-${i + 1}.ts`);
    for (const lang of ["zh", "en"] as const) {
      const softPacket = buildInitialTaskPacket(
        softWriteTask,
        lease,
        [],
        lang,
        undefined,
        { hotDirtyFiles: [...hotFiles, "src/hot-1.ts", "   "] },
      );
      expect(softPacket).toContain("git checkout --");
      expect(softPacket).toContain("git restore");
      expect(softPacket).toContain("git reset --hard");
      expect(softPacket).toContain("git clean");
      expect(softPacket).toContain("src/hot-1.ts");
      expect(softPacket).toContain("src/hot-10.ts");
      expect(softPacket).not.toContain("src/hot-11.ts");
      expect(softPacket.indexOf("src/hot-1.ts")).toBeLessThan(softPacket.indexOf("src/index.ts"));
    }

    // worktree & read-only tasks do not receive shared-soft safety prohibition
    const wtPacket = buildInitialTaskPacket(baseTask, lease, [], "en");
    expect(wtPacket).not.toContain("git reset --hard");
    const roPacket = buildInitialTaskPacket(
      { ...softWriteTask, kind: "research", isolation: "read-only" },
      lease,
      [],
      "en",
    );
    expect(roPacket).not.toContain("git reset --hard");
  });
});

describe("core/store/fs-store", () => {
  it("serializes concurrent withRunLock calls per runId while parallelizing across runIds", async () => {
    const dir = await makeTempDir("dp-store-lock-");
    const store = new FsStore(dir);

    const trace: string[] = [];
    await Promise.all([
      store.withRunLock("run-a", async () => {
        trace.push("a1-start");
        await new Promise((r) => setTimeout(r, 30));
        trace.push("a1-end");
      }),
      store.withRunLock("run-a", async () => {
        trace.push("a2-start");
        trace.push("a2-end");
      }),
    ]);
    expect(trace).toEqual(["a1-start", "a1-end", "a2-start", "a2-end"]);

    // Different runIds overlap concurrently
    let overlap = false;
    let inB = false;
    await Promise.all([
      store.withRunLock("run-x", async () => {
        await new Promise((r) => setTimeout(r, 30));
        if (inB) overlap = true;
      }),
      store.withRunLock("run-y", async () => {
        inB = true;
        await new Promise((r) => setTimeout(r, 50));
        inB = false;
      }),
    ]);
    expect(overlap).toBe(true);
  });

  it("saves/loads atomic snapshots, rotates WAL >5 MiB, replays in order, and stores board posts", async () => {
    const dir = await makeTempDir("dp-store-wal-");
    const store = new FsStore(dir);
    expect(await store.loadSnapshot("missing")).toBeNull();
    expect(await store.listRunIds()).toEqual([]);

    const state = makeRunState({ runId: "run-1" });
    await store.saveSnapshotAtomic(state);
    expect(await store.loadSnapshot("run-1")).toEqual(state);
    expect(await store.listRunIds()).toEqual(["run-1"]);

    // Rotate WAL by writing events totaling > 5 MiB
    const bigReason = "r".repeat(128 * 1024);
    const batch1: OrchEvent[] = Array.from({ length: 41 }, (_, i) => ({
      seq: i + 1,
      runId: "run-1",
      at: NOW + i,
      type: "run.state_changed",
      from: "active",
      to: "active",
      reason: bigReason,
    }));
    await store.appendWalEvents("run-1", batch1);
    const batch2: OrchEvent[] = [
      { seq: 42, runId: "run-1", at: NOW + 42, type: "run.state_changed", from: "active", to: "closed", reason: "done" },
    ];
    await store.appendWalEvents("run-1", batch2);

    const files = await readdir(path.join(dir, "run-1"));
    expect(files).toContain("events.1.jsonl");
    expect(files).toContain("events.jsonl");

    const allEvents = await store.readWalEvents("run-1");
    expect(allEvents.map((e) => e.seq)).toEqual(Array.from({ length: 42 }, (_, i) => i + 1));

    const tailEvents = await store.readWalEvents("run-1", 40);
    expect(tailEvents.map((e) => e.seq)).toEqual([41, 42]);

    // Comm log (comm-log.jsonl) and shared notes (notes/*.md)
    const c1: CommLogEntry = {
      seq: 1,
      runId: "run-1",
      at: NOW,
      direction: "member_to_captain",
      fromRole: "engineer-1",
      toRole: "captain",
      kind: "progress",
      text: "halfway done",
      taskId: "T1",
      attemptId: "att-1",
      leaseEpoch: 1,
      refs: ["note:arch"],
      outboxId: null,
      deliveryStatus: "logged",
      deliveredAt: null,
    };
    const c2: CommLogEntry = {
      seq: 2,
      runId: "run-1",
      at: NOW + 1,
      direction: "captain_to_member",
      fromRole: "captain",
      toRole: "engineer-1",
      kind: "direct",
      text: "proceed",
      taskId: "T1",
      attemptId: "att-1",
      leaseEpoch: 1,
      refs: [],
      outboxId: null,
      deliveryStatus: "delivered",
      deliveredAt: NOW + 2,
    };
    await store.appendCommLog("run-1", c2);
    await store.appendCommLog("run-1", c1);
    expect((await store.readCommLog("run-1")).map((e) => e.seq)).toEqual([1, 2]);
    expect((await store.readCommLog("run-1", { afterSeq: 1 })).map((e) => e.seq)).toEqual([2]);
    expect((await store.readCommLog("run-1", { limit: 1 })).map((e) => e.seq)).toEqual([2]);
    expect(await store.readCommLog("missing-run")).toEqual([]);

    // Shared notes
    expect(await store.readSharedNote("run-1", "arch")).toBeNull();
    const written = await store.writeSharedNote("run-1", "arch", "# Design\nHello");
    expect(written.bytes).toBe(Buffer.byteLength("# Design\nHello", "utf8"));
    expect(await store.readSharedNote("run-1", "arch")).toBe("# Design\nHello");
    await expect(
      store.writeSharedNote("run-1", "../escape", "bad"),
    ).rejects.toThrow();
    await expect(
      store.writeSharedNote("run-1", "too-big", "x".repeat(SHARED_NOTE_MAX_BYTES + 1)),
    ).rejects.toThrow();
  });

  it("saves SHA-256 artifacts atomically and defends against path traversal", async () => {
    const dir = await makeTempDir("dp-store-art-");
    const store = new FsStore(dir);
    const data = new Uint8Array(Buffer.from("png-binary-payload"));
    const expectedSha = createHash("sha256").update(data).digest("hex");

    const entry = await store.saveArtifact("run-1", "att-1", "screen.png", data);
    expect(entry.sha256).toBe(expectedSha);
    expect(entry.bytes).toBe(data.byteLength);
    expect(entry.mimeType).toBe("image/png");
    expect(entry.path).toBe("artifacts/att-1/screen.png");

    const saved = await readFile(path.join(dir, "run-1", entry.path));
    expect(saved.equals(data)).toBe(true);

    // Traversal in runId / attemptId / dot filename throws
    await expect(store.saveArtifact("../escape", "att-1", "a.txt", data)).rejects.toThrow();
    await expect(store.saveArtifact("run-1", "../escape", "a.txt", data)).rejects.toThrow();
    await expect(store.saveArtifact("run-1", "att-1", "..", data)).rejects.toThrow();

    // Traversal prefix in filename is contained inside artifacts/att-1/
    const contained = await store.saveArtifact("run-1", "att-1", "../../etc/passwd", data);
    expect(contained.path).toBe("artifacts/att-1/passwd");
    const outsideExists = await readFile(path.join(dir, "run-1", "etc", "passwd")).catch(() => null);
    expect(outsideExists).toBeNull();
  });
});

describe("core/store/config-loader", () => {
  it("resolves configDir with BATON_CONFIG_DIR > ORCH_CONFIG_DIR > ~/.config/baton > ~/.config/orchestrator fallback", async () => {
    const fakeHome = await makeTempDir("baton-home-");
    const batonCfg = path.join(fakeHome, ".config", "baton");
    const legacyCfg = path.join(fakeHome, ".config", "orchestrator");

    // Neither exists -> defaults to ~/.config/baton
    expect(resolveConfigDir({ env: {}, homeDir: fakeHome })).toBe(path.resolve(batonCfg));

    // Only legacy ~/.config/orchestrator exists -> falls back to it
    await mkdir(legacyCfg, { recursive: true });
    expect(resolveConfigDir({ env: {}, homeDir: fakeHome })).toBe(path.resolve(legacyCfg));

    // Both exist -> prefers ~/.config/baton
    await mkdir(batonCfg, { recursive: true });
    expect(resolveConfigDir({ env: {}, homeDir: fakeHome })).toBe(path.resolve(batonCfg));

    // ORCH_CONFIG_DIR overrides filesystem fallback (supports ~)
    expect(resolveConfigDir({ env: { ORCH_CONFIG_DIR: "~/custom-orch" }, homeDir: fakeHome })).toBe(
      path.resolve(path.join(fakeHome, "custom-orch")),
    );

    // BATON_CONFIG_DIR has highest precedence
    expect(
      resolveConfigDir({
        env: { BATON_CONFIG_DIR: "~/custom-baton", ORCH_CONFIG_DIR: "~/custom-orch" },
        homeDir: fakeHome,
      }),
    ).toBe(path.resolve(path.join(fakeHome, "custom-baton")));
  });

  it("resolves workspace teams dir with .baton/teams > .orchestrator/teams fallback", async () => {
    const repo = await makeTempDir("baton-teams-fallback-");
    const batonTeams = path.join(repo, ".baton", "teams");
    const legacyTeams = path.join(repo, ".orchestrator", "teams");

    // Neither exists -> defaults to .baton/teams
    expect(resolveTeamsDir(repo)).toBe(batonTeams);

    // Only legacy exists -> falls back to .orchestrator/teams
    await mkdir(legacyTeams, { recursive: true });
    await writeFile(
      path.join(legacyTeams, "legacy.yaml"),
      `
version: 1
name: legacy-team
description: Legacy team
orchestratorTier: lead
tiers:
  lead:
    summary: Lead
`,
    );
    expect(resolveTeamsDir(repo)).toBe(legacyTeams);
    const fromLegacy = await loadTeamTopologies(repo);
    expect(Object.keys(fromLegacy.teams)).toEqual(["legacy-team"]);
    expect(fromLegacy.errors).toEqual([]);

    // Both exist -> prefers .baton/teams
    await mkdir(batonTeams, { recursive: true });
    await writeFile(
      path.join(batonTeams, "new.yaml"),
      `
version: 1
name: baton-team
description: Baton team
orchestratorTier: lead
tiers:
  lead:
    summary: Lead
`,
    );
    expect(resolveTeamsDir(repo)).toBe(batonTeams);
    const fromBaton = await loadTeamTopologies(repo);
    expect(Object.keys(fromBaton.teams)).toEqual(["baton-team"]);
    expect(fromBaton.errors).toEqual([]);
  });

  it("loads YAML/YML/JSON team topologies, isolates invalid files, and handles missing dirs", async () => {
    const repo = await makeTempDir("dp-cfg-teams-");
    expect(await loadTeamTopologies(repo)).toEqual({ teams: {}, errors: [] });

    const teamsDir = path.join(repo, ".orchestrator", "teams");
    await mkdir(teamsDir, { recursive: true });
    await writeFile(
      path.join(teamsDir, "good.yaml"),
      `
version: 1
name: alpha
description: Alpha team
orchestratorTier: lead
tiers:
  lead:
    summary: Lead
`,
    );
    await writeFile(
      path.join(teamsDir, "broken.yml"),
      `
version: 99
name: broken
`,
    );

    const loaded = await loadTeamTopologies(repo);
    expect(Object.keys(loaded.teams)).toEqual(["alpha"]);
    expect(loaded.errors).toHaveLength(1);
    expect(loaded.errors[0]).toContain("broken.yml");
  });

  it("loads HostRouteProfile defaults, merges overlays safely, and validates missing topology tiers", async () => {
    const dir = await makeTempDir("dp-cfg-routes-");

    // Missing file -> valid default with 5 toolPolicies
    const missing = await loadHostRouteProfile(path.join(dir, "missing.yaml"));
    expect(missing.errors).toEqual([]);
    expect(Object.keys(missing.profile.toolPolicies).sort()).toEqual([
      "doc-writer",
      "merge-integrator",
      "read-only",
      "scoped-writer",
      "test-runner",
    ]);

    // Invalid file -> error reported + safe default returned
    const badPath = path.join(dir, "bad.yaml");
    await writeFile(badPath, "version: 1\nmcpPort: 99999\n");
    const bad = await loadHostRouteProfile(badPath);
    expect(bad.errors).toHaveLength(1);
    expect(bad.profile.version).toBe(1);

    // Valid YAML file
    const goodPath = path.join(dir, "routes.yaml");
    await writeFile(
      goodPath,
      `
version: 1
mcpPort: 4321
tiers:
  lead:
    host: local
    os: linux
    capabilities: [code]
    transportMode: direct-mcp
    primary:
      provider: openai
      model: gpt-5
`,
    );
    const good = await loadHostRouteProfile(goodPath);
    expect(good.errors).toEqual([]);
    expect(good.profile.mcpPort).toBe(4321);

    // Deep merge overlay: arrays replace, undefined ignored, prototype pollution blocked
    const base = makeRouteProfile();
    const merged = mergeRouteOverlay(base, {
      mcpPort: 5000,
      tiers: {
        lead: {
          ...base.tiers["lead"]!,
          capabilities: ["replaced"],
        },
      },
      ...JSON.parse('{"__proto__":{"polluted":true}}'),
    });
    expect(merged.mcpPort).toBe(5000);
    expect(merged.tiers["lead"]?.capabilities).toEqual(["replaced"]);
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
    expect(base.mcpPort).toBe(4310);

    // validateTopologyAgainstRoutes reports every missing binding
    const warnings = validateTopologyAgainstRoutes(makeTopology(), good.profile);
    expect(warnings.some((w) => w.includes('anchor "architect"'))).toBe(false); // lead is bound
    expect(warnings.some((w) => w.includes('dynamic role "engineer-*"') && w.includes('tier "dev"'))).toBe(true);
  });
});
