import { describe, expect, it } from "vitest";
import {
  buildRunTailInjection,
  buildStaticCaptainSystemPrompt,
  buildTierPolicyBrief,
  PROMPT_MESSAGES,
} from "@baton/core";
import type { RunMode, TeamTopology } from "@baton/protocol";
import { makeRunState, makeTeamRole, makeTopology } from "./fixtures.js";

function makeFlatStandardTopology(): TeamTopology {
  return makeTopology({
    name: "standard-team",
    description: "",
    roles: [
      makeTeamRole({
        id: "researcher",
        permissions: "read-only",
        allowBash: false,
        maxConcurrency: 1,
        enabledInModes: ["delegation", "team", "contract"],
        provider: "provider-research",
        model: "model-research",
        thinking: "medium",
        whenToUse: "WHEN_RESEARCHER",
      }),
      makeTeamRole({
        id: "tech-lead",
        permissions: "write",
        allowBash: true,
        maxConcurrency: 1,
        enabledInModes: ["contract"],
        provider: "provider-techlead",
        model: "model-techlead",
        thinking: "high",
        whenToUse: "WHEN_TECH_LEAD",
      }),
      makeTeamRole({
        id: "engineer",
        permissions: "write",
        allowBash: true,
        maxConcurrency: 4,
        enabledInModes: ["delegation", "team", "contract"],
        provider: "provider-engineer",
        model: "model-engineer",
        thinking: "high",
        whenToUse: "WHEN_ENGINEER",
      }),
      makeTeamRole({
        id: "debugger",
        permissions: "write",
        allowBash: true,
        maxConcurrency: 1,
        enabledInModes: ["team", "contract"],
        provider: "provider-debugger",
        model: "model-debugger",
        thinking: "high",
        whenToUse: "WHEN_DEBUGGER",
      }),
      makeTeamRole({
        id: "reviewer",
        permissions: "read-only",
        allowBash: false,
        maxConcurrency: 1,
        enabledInModes: ["team", "contract"],
        provider: "provider-reviewer",
        model: "model-reviewer",
        thinking: "high",
        whenToUse: "WHEN_REVIEWER",
      }),
      makeTeamRole({
        id: "specialist",
        permissions: "read-only",
        allowBash: false,
        maxConcurrency: 1,
        enabledInModes: [],
        provider: "provider-specialist",
        model: "model-specialist",
        thinking: "xhigh",
        whenToUse: "WHEN_SPECIALIST",
      }),
    ],
  });
}

function tailFor(
  mode: Exclude<RunMode, "none">,
  enabledRoles: string[],
  lang: "zh" | "en" = "en",
) {
  return buildRunTailInjection(
    makeRunState({ mode, language: lang, enabledRoles }),
    makeFlatStandardTopology(),
  );
}

describe("flat-team Captain prompts", () => {
  it("injects only mode-enabled roles inside the frozen enabledRoles mask with direct model config", () => {
    const l1 = tailFor("delegation", ["researcher", "engineer"]);
    for (const marker of [
      "- Role researcher:",
      "- Role engineer:",
      "provider-research/model-research",
      "provider-engineer/model-engineer",
      "WHEN_RESEARCHER",
      "WHEN_ENGINEER",
    ]) {
      expect(l1).toContain(marker);
    }
    for (const marker of [
      "- Role tech-lead:",
      "- Role debugger:",
      "- Role reviewer:",
      "- Role specialist:",
      "WHEN_TECH_LEAD",
      "WHEN_SPECIALIST",
    ]) {
      expect(l1).not.toContain(marker);
    }

    const l2 = tailFor("team", ["researcher", "engineer", "debugger", "reviewer"]);
    expect(l2).not.toContain("- Role tech-lead:");
    expect(l2).not.toContain("- Role specialist:");
    for (const marker of [
      "- Role researcher:",
      "- Role engineer:",
      "- Role debugger:",
      "- Role reviewer:",
    ]) {
      expect(l2).toContain(marker);
    }

    const l3 = tailFor("contract", [
      "researcher",
      "tech-lead",
      "engineer",
      "debugger",
      "reviewer",
    ]);
    expect(l3).not.toContain("- Role specialist:");
    for (const marker of [
      "- Role researcher:",
      "- Role tech-lead:",
      "- Role engineer:",
      "- Role debugger:",
      "- Role reviewer:",
      "WHEN_TECH_LEAD",
      "WHEN_REVIEWER",
    ]) {
      expect(l3).toContain(marker);
    }
  });

  it("shows no legacy tier/anchor/dynamic templates and emits the neutral flat-role directive", () => {
    for (const mode of ["delegation", "team", "contract"] as const) {
      const tail = tailFor(mode, ["engineer"]);
      expect(tail).not.toMatch(/capability tier|tier:|anchor|dynamicRole|upgrade tiers=|TIER_RESEARCHER/i);
      expect(tail).toContain("no tier switching");
      expect(tail).toContain("orch_tasks");
      expect(tail).toContain("reassign");
      expect(tail).toContain("worktree");
    }
  });

  it("states the L1 direct-execution lock and forbids pipelines in both languages", () => {
    expect(buildTierPolicyBrief("delegation", "zh")).toContain(
      "Conductor 亲自调研、修改代码并实跑命令验证",
    );
    expect(buildTierPolicyBrief("delegation", "zh")).toContain("噪音检索");
    expect(buildTierPolicyBrief("delegation", "zh")).toContain("严禁多阶段流水线");
    expect(buildTierPolicyBrief("delegation", "en")).toContain(
      "Conductor personally researches, edits code and runs verification commands",
    );
    expect(buildTierPolicyBrief("delegation", "en")).toContain("noisy lookup");
    expect(buildTierPolicyBrief("delegation", "en")).toContain(
      "never a multi-stage pipeline",
    );
  });

  it("documents reviewScope and reviewTargetHead in static conductor prompts and L3 tail", () => {
    const topology = makeFlatStandardTopology();
    for (const lang of ["zh", "en"] as const) {
      const prefix = buildStaticCaptainSystemPrompt([topology], lang);
      expect(prefix).toContain("reviewScope?");
      expect(prefix).toContain("reviewTargetHead?");
      expect(prefix).toContain("reviewScope=task|run|delivery");

      const tail = tailFor("contract", ["tech-lead", "engineer", "reviewer"], lang);
      expect(tail).toContain('reviewScope="delivery"');
      expect(tail).toContain('reviewScope="task"');
    }
  });

  it("states L2 shared-soft notes and one full review, and the L3 contract role flow", () => {
    for (const lang of ["zh", "en"] as const) {
      const l2 = tailFor(
        "team",
        ["researcher", "engineer", "debugger", "reviewer"],
        lang,
      );
      expect(l2).toContain("shared-soft");
      expect(l2).toContain("SharedNotes");
      expect(l2).toContain("note:<key>");
      expect(l2).toContain(lang === "zh" ? "只进行一次全量" : "exactly one full");

      const l3 = tailFor(
        "contract",
        ["researcher", "tech-lead", "engineer", "debugger", "reviewer"],
        lang,
      );
      for (const token of [
        "tech-lead",
        "Code-as-Contract",
        "skeleton",
        "DAG",
        "engineer-*",
        "testAuthor=true",
        "CI",
        "debugger",
        "Deliver",
        "reviewer",
      ]) {
        expect(l3).toContain(token);
      }
      expect(l3).toContain(
        lang === "zh"
          ? "Conductor 严禁直接修改业务文件"
          : "Conductor must never edit business files directly",
      );
    }
  });

  it("removes mode-switch, tier-upgrade and fallback inducements from prompt templates", () => {
    for (const lang of ["zh", "en"] as const) {
      for (const value of Object.values(PROMPT_MESSAGES[lang])) {
        expect(value).not.toMatch(
          /set_mode|orch_role|upgrade tiers=|升档|fallback model substituted/i,
        );
        expect(value).not.toMatch(/Round 2|Round 3/);
      }
      for (const mode of ["none", "delegation", "team", "contract"] as const) {
        const tail = buildRunTailInjection(
          makeRunState({
            mode,
            language: lang,
            enabledRoles: mode === "none" ? [] : ["engineer"],
          }),
          makeFlatStandardTopology(),
        );
        expect(tail).toContain("enabledRoles");
        expect(tail).toContain(lang === "zh" ? "新建 Run" : "new Run");
      }
      const staticPrompt = buildStaticCaptainSystemPrompt([], lang);
      expect(staticPrompt).not.toContain("set_mode");
      expect(staticPrompt).not.toContain("orch_role");
      expect(staticPrompt).toContain(lang === "zh" ? "新建 Run" : "new Run");
    }
  });
});
