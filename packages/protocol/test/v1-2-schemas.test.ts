import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  AssistRecipeIdSchema,
  ConfigPatchOpSchema,
  ConfigProposePatchInputSchema,
  DEFAULT_DOCS_ONLY_GLOBS,
  DEFAULT_PROTECTED_BRANCHES,
  DeliverProtectedBranchGateSchema,
  DryRunValidationSchema,
  MergeDeliveryResultSchema,
  NewTaskInputSchema,
  OrchEventSchema,
  OrchMergeInputSchema,
  OrchRunInputSchema,
  RunOverlaySchema,
  RunStateSchema,
  SemanticDiffEntrySchema,
  StallTriageConfigSchema,
  StallTriagePatchSchema,
  TaskContractSchema,
  TeamFieldPatchSchema,
  TierFieldPatchSchema,
  TierRouteOverlaySchema,
  VerificationPolicySchema,
  VerifyCommandListSchema,
  VerifyConfigSchema,
  VerifyConfigSourceSchema,
  VerifySlotCommandSchema,
  VerifySlotNameSchema,
  VerifySlotSchema,
  VerifyTimeoutMsSchema,
  VerifyUnitScopeSchema,
} from "../src/index.js";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(testDir, "../src");

const NOW = 1_735_300_000_000;
const LOCAL_AGENT = { hostId: "local", workspaceId: "ws-1", agentId: "ag-1" };

describe("v1.2.0 static hygiene", () => {
  it("contains zero z.unknown() in config-patch.ts and zero node:* imports in new files", () => {
    const configPatchSrc = readFileSync(path.join(srcDir, "config-patch.ts"), "utf8");
    const verifySrc = readFileSync(path.join(srcDir, "verify.ts"), "utf8");
    expect(configPatchSrc).not.toMatch(/\bz\.unknown\s*\(/);
    expect(configPatchSrc).not.toMatch(/from\s+["']node:/);
    expect(verifySrc).not.toMatch(/from\s+["']node:/);
  });
});

describe("verify.ts schemas", () => {
  it("freezes 4 verify slots, defaults, commands, and timeout bounds", () => {
    expect(VerifySlotNameSchema.options).toEqual([
      "typecheck",
      "lint",
      "unit",
      "e2e",
    ]);
    expect(VerifySlotSchema.options).toEqual(VerifySlotNameSchema.options);
    expect(VerifySlotCommandSchema.parse("  pnpm typecheck  ")).toBe("pnpm typecheck");
    expect(() => VerifySlotCommandSchema.parse("   ")).toThrow();

    expect(VerifyCommandListSchema.parse(["a", "b"])).toEqual(["a", "b"]);
    expect(() =>
      VerifyCommandListSchema.parse(["1", "2", "3", "4", "5", "6", "7", "8", "9"]),
    ).toThrow();

    expect(VerifyTimeoutMsSchema.parse(5_000)).toBe(5_000);
    expect(VerifyTimeoutMsSchema.parse(900_000)).toBe(900_000);
    expect(() => VerifyTimeoutMsSchema.parse(4_999)).toThrow();
    expect(() => VerifyTimeoutMsSchema.parse(900_001)).toThrow();
    expect(() => VerifyTimeoutMsSchema.parse(10_000.5)).toThrow();

    expect(DEFAULT_PROTECTED_BRANCHES).toEqual([
      "main",
      "master",
      "release/*",
      "hotfix/*",
    ]);
    expect(DEFAULT_DOCS_ONLY_GLOBS).toContain("docs/**");
    expect(DEFAULT_DOCS_ONLY_GLOBS).toContain("**/*.md");
    expect(VerifyConfigSourceSchema.options).toEqual([
      "baton-yaml",
      "orchestrator-yaml",
      "auto-probe",
      "none",
      "invalid",
    ]);
  });

  it("parses minimal and full VerifyConfigSchema with byPath and rejects invalid configs", () => {
    const minimal = VerifyConfigSchema.parse({ version: 1, slots: {} });
    expect(minimal.slots.typecheck).toEqual([]);
    expect(minimal.slots.lint).toEqual([]);
    expect(minimal.slots.unit).toEqual({ byPath: {} });
    expect(minimal.slots.e2e).toEqual({ byPath: {} });

    // Independent parse() calls must receive fresh object/array references (no shared default mutation).
    const secondMinimal = VerifyConfigSchema.parse({ version: 1, slots: {} });
    expect(secondMinimal.slots.unit.byPath).not.toBe(minimal.slots.unit.byPath);
    expect(secondMinimal.slots.e2e.byPath).not.toBe(minimal.slots.e2e.byPath);
    expect(secondMinimal.slots.typecheck).not.toBe(minimal.slots.typecheck);
    expect(secondMinimal.slots.lint).not.toBe(minimal.slots.lint);
    minimal.slots.unit.byPath["packages/a/**"] = ["pnpm test"];
    minimal.slots.e2e.byPath["packages/b/**"] = ["pnpm e2e"];
    minimal.slots.typecheck.push("pnpm typecheck");
    const freshMinimal = VerifyConfigSchema.parse({ version: 1, slots: {} });
    expect(freshMinimal.slots.unit.byPath).toEqual({});
    expect(freshMinimal.slots.e2e.byPath).toEqual({});
    expect(freshMinimal.slots.typecheck).toEqual([]);
    expect(freshMinimal.slots.lint).toEqual([]);

    const full = VerifyConfigSchema.parse({
      version: 1,
      timeoutMs: 120_000,
      slotTimeoutsMs: {
        typecheck: 60_000,
        lint: 30_000,
        unit: 180_000,
        e2e: 300_000,
      },
      protectedBranches: ["main", "release/*"],
      docsOnlyGlobs: ["adr/**"],
      enforceNonEmptyInL3: true,
      slots: {
        typecheck: ["pnpm typecheck"],
        lint: ["pnpm lint:paseo-dom", "pnpm lint:ui-i18n"],
        unit: {
          fast: ["pnpm test:quiet"],
          full: ["pnpm test:quiet"],
          byPath: {
            "packages/protocol/**": ["pnpm test:quiet packages/protocol/test/"],
          },
        },
        e2e: {
          full: ["pnpm test:e2e-mobile"],
          byPath: {
            "packages/paseo-plugin/**": ["pnpm test:e2e-mobile"],
          },
        },
      },
    });
    expect(full.slots.unit.byPath["packages/protocol/**"]).toEqual([
      "pnpm test:quiet packages/protocol/test/",
    ]);
    expect(full.slotTimeoutsMs?.e2e).toBe(300_000);
    expect(full.enforceNonEmptyInL3).toBe(true);

    expect(() => VerifyConfigSchema.parse({ version: 2, slots: {} })).toThrow();
    expect(() =>
      VerifyConfigSchema.parse({ version: 1, timeoutMs: 1_000, slots: {} }),
    ).toThrow();
    expect(() =>
      VerifyConfigSchema.parse({
        version: 1,
        slots: { unit: { byPath: { "": ["pnpm test"] } } },
      }),
    ).toThrow();

    expect(VerifyUnitScopeSchema.options).toEqual([
      "none",
      "byPath",
      "byPathOrFast",
      "full",
    ]);
    expect(DeliverProtectedBranchGateSchema.options).toEqual([
      "none",
      "warn",
      "block_or_confirm",
    ]);
    const policy = VerificationPolicySchema.parse({
      allowEmptyForCodeTasks: false,
      defaultSlots: ["typecheck", "lint", "unit"],
      unitScope: "byPathOrFast",
      requireMinimumSlots: true,
      deliverProtectedBranchGate: "block_or_confirm",
    });
    expect(policy.deliverProtectedBranchGate).toBe("block_or_confirm");
  });
});

describe("config-patch.ts schemas", () => {
  it("validates all 7 strongly typed ConfigPatchOp variants", () => {
    const ops = [
      {
        op: "set_tier_route",
        tierId: "core-builder",
        route: {
          host: "local",
          os: "linux",
          transportMode: "direct-mcp",
          primary: { provider: "openai", model: "gpt-5", reasoningEffort: "high" },
          fallback: [{ provider: "anthropic", model: "claude", on: ["RATE_LIMIT"] }],
          maxConcurrency: 2,
        },
      },
      {
        op: "update_tier_field",
        tierId: "fast-coder",
        field: "primary.reasoningEffort",
        value: "low",
      },
      {
        op: "upsert_anchor",
        teamName: "default-dev",
        anchor: {
          role: "architect",
          tier: "architect-brain",
          singleton: true,
          isolation: "read-only",
          toolPolicy: "read-only",
        },
      },
      {
        op: "upsert_dynamic_role",
        teamName: "default-dev",
        dynamicRole: {
          pattern: "engineer-*",
          tier: "fast-coder",
          isolation: "worktree",
          toolPolicy: "scoped-write",
        },
      },
      {
        op: "remove_role",
        teamName: "default-dev",
        roleKind: "dynamic",
        identifier: "engineer-*",
      },
      {
        op: "set_team_field",
        teamName: "default-dev",
        field: "defaultMode",
        value: "contract",
      },
      {
        op: "set_stall_triage",
        patch: { enabled: true, reasoningEffort: "low" },
      },
    ];

    for (const op of ops) {
      expect(ConfigPatchOpSchema.parse(op).op).toBe(op.op);
    }

    const proposal = ConfigProposePatchInputSchema.parse({
      ops,
      rationale: "Tune team for cost savings",
    });
    expect(proposal.ops).toHaveLength(7);
    expect(() => ConfigProposePatchInputSchema.parse({ ops: [] })).toThrow();
  });

  it("validates every TierFieldPatch and TeamFieldPatch branch and rejects type mismatches", () => {
    const tierPatches = [
      { field: "host", value: "local" },
      { field: "primary.provider", value: "anthropic" },
      { field: "primary.model", value: "claude-sonnet" },
      { field: "primary.reasoningEffort", value: null },
      { field: "primary.reasoningEffort", value: "xhigh" },
      {
        field: "fallback",
        value: [{ provider: "openai", model: "gpt-5", on: ["TIMEOUT"] }],
      },
      { field: "maxConcurrency", value: 4 },
      { field: "toolPolicy", value: null },
      { field: "toolPolicy", value: "read-only" },
      { field: "transportMode", value: "proxy-relay" },
    ];
    for (const p of tierPatches) {
      expect(TierFieldPatchSchema.parse(p)).toEqual(p);
    }

    const teamPatches = [
      { field: "description", value: "Fast squad" },
      { field: "defaultMode", value: "team" },
      { field: "defaultGate", value: "brief-confirm" },
      { field: "mergeStrategy", value: "merge" },
      { field: "language", value: "en" },
      { field: "orchestratorTier", value: "architect-brain" },
      { field: "maxActiveMembers", value: 8 },
    ];
    for (const p of teamPatches) {
      expect(TeamFieldPatchSchema.parse(p)).toEqual(p);
    }

    // Wrong field value types must fail strictly
    expect(() =>
      ConfigPatchOpSchema.parse({
        op: "update_tier_field",
        tierId: "fast-coder",
        field: "maxConcurrency",
        value: 0,
      }),
    ).toThrow();
    expect(() =>
      ConfigPatchOpSchema.parse({
        op: "update_tier_field",
        tierId: "fast-coder",
        field: "primary.reasoningEffort",
        value: "turbo",
      }),
    ).toThrow();
    expect(() =>
      ConfigPatchOpSchema.parse({
        op: "update_tier_field",
        tierId: "fast-coder",
        field: "unknownField",
        value: "x",
      }),
    ).toThrow();
    expect(() =>
      ConfigPatchOpSchema.parse({
        op: "set_team_field",
        teamName: "default-dev",
        field: "defaultMode",
        value: "invalid-mode",
      }),
    ).toThrow();
    expect(() =>
      ConfigPatchOpSchema.parse({
        op: "set_stall_triage",
        patch: { timeoutMs: 1_000 },
      }),
    ).toThrow();
    const stallPatchOp = ConfigPatchOpSchema.parse({
      op: "set_stall_triage",
      patch: { reasoningEffort: "low" },
    });
    expect(stallPatchOp.op).toBe("set_stall_triage");
    if (stallPatchOp.op === "set_stall_triage") {
      expect(Object.keys(stallPatchOp.patch)).toEqual(["reasoningEffort"]);
      expect(stallPatchOp.patch).toEqual({ reasoningEffort: "low" });
    }
    expect(Object.keys(StallTriagePatchSchema.parse({}))).toEqual([]);
    expect(Object.keys(StallTriageConfigSchema.parse({}))).toHaveLength(20);
    expect(() =>
      ConfigPatchOpSchema.parse({ op: "delete_team", teamName: "default-dev" }),
    ).toThrow();
  });

  it("validates AssistRecipeIdSchema, SemanticDiffEntrySchema, and DryRunValidationSchema", () => {
    expect(AssistRecipeIdSchema.options).toEqual([
      "cost_saver",
      "max_quality",
      "fast_iteration",
      "enable_hetero_review",
    ]);

    const diff = SemanticDiffEntrySchema.parse({
      scope: "tier",
      target: "fast-coder",
      field: "primary.reasoningEffort",
      kind: "updated",
      before: "high",
      after: "low",
      summary: "Lower reasoning effort for fast-coder",
    });
    expect(diff.kind).toBe("updated");
    expect(() =>
      SemanticDiffEntrySchema.parse({
        scope: "global",
        target: "x",
        kind: "added",
        summary: "invalid scope",
      }),
    ).toThrow();

    const okValidation = DryRunValidationSchema.parse({ ok: true });
    expect(okValidation.errors).toEqual([]);
    expect(okValidation.warnings).toEqual([]);
    expect(okValidation.attempts).toBe(1);

    const blockedValidation = DryRunValidationSchema.parse({
      ok: false,
      errors: ["host offline"],
      warnings: ["model catalog empty"],
      attempts: 2,
    });
    expect(blockedValidation.attempts).toBe(2);
    expect(() =>
      DryRunValidationSchema.parse({ ok: false, attempts: 3 }),
    ).toThrow();
  });
});

describe("RunOverlaySchema & tool/event extensions", () => {
  it("excludes toolPolicy from TierRouteOverlaySchema and validates RunOverlaySchema", () => {
    expect("toolPolicy" in TierRouteOverlaySchema.shape).toBe(false);

    const parsedTier = TierRouteOverlaySchema.parse({
      host: "local",
      primary: { model: "gpt-5" },
      maxConcurrency: 3,
      toolPolicy: "unrestricted",
    });
    expect("toolPolicy" in parsedTier).toBe(false);

    const overlay = RunOverlaySchema.parse({
      tiers: {
        "core-builder": {
          primary: { reasoningEffort: "high" },
          fallback: [{ provider: "openai", model: "gpt-5", on: ["QUOTA"] }],
        },
      },
      maxConcurrentWriters: 2,
      reviewQuorum: 2,
      stallTriage: { enabled: false },
    });
    expect(overlay.reviewQuorum).toBe(2);
    expect(overlay.maxConcurrentWriters).toBe(2);
    expect(Object.keys(overlay.stallTriage ?? {})).toEqual(["enabled"]);
    expect(overlay.stallTriage).toEqual({ enabled: false });

    expect(() => RunOverlaySchema.parse({ reviewQuorum: 3 })).toThrow();
    expect(() => RunOverlaySchema.parse({ maxConcurrentWriters: 0 })).toThrow();
    expect(() =>
      RunOverlaySchema.parse({ stallTriage: { timeoutMs: 1_000 } }),
    ).toThrow();
  });

  it("extends merge.delivered, MergeDeliveryResultSchema, orch_run create, and orch_merge deliver compatibly", () => {
    const legacyDelivered = OrchEventSchema.parse({
      seq: 1,
      runId: "run-1",
      at: NOW,
      type: "merge.delivered",
      targetBranch: "main",
      commit: "abc123",
    });
    expect(legacyDelivered.type).toBe("merge.delivered");

    const auditedDelivered = OrchEventSchema.parse({
      seq: 2,
      runId: "run-1",
      at: NOW,
      type: "merge.delivered",
      targetBranch: "main",
      commit: "def456",
      skippedFullVerify: true,
      skipReason: "Emergency hotfix approved by maintainer",
      verificationSummary: "skipped",
    });
    expect(auditedDelivered.type).toBe("merge.delivered");
    if (auditedDelivered.type === "merge.delivered") {
      expect(auditedDelivered.skippedFullVerify).toBe(true);
      expect(auditedDelivered.skipReason).toBe("Emergency hotfix approved by maintainer");
    }

    const legacyResult = MergeDeliveryResultSchema.parse({
      ok: true,
      targetBranch: "main",
      commit: "abc123",
    });
    expect(legacyResult.ok).toBe(true);

    const failedResult = MergeDeliveryResultSchema.parse({
      ok: false,
      targetBranch: "main",
      error: "unit suite failed",
      warnings: ["e2e skipped"],
      failedSlot: "unit",
      skippedFullVerify: false,
    });
    expect(failedResult.failedSlot).toBe("unit");
    expect(() =>
      MergeDeliveryResultSchema.parse({
        ok: false,
        targetBranch: "main",
        failedSlot: "build",
      }),
    ).toThrow();

    const createWithOverlay = OrchRunInputSchema.parse({
      action: "create",
      teamName: "default-dev",
      mode: "contract",
      runOverlay: {
        maxConcurrentWriters: 1,
        reviewQuorum: 2,
      },
    });
    expect(createWithOverlay.action).toBe("create");
    if (createWithOverlay.action === "create") {
      expect(createWithOverlay.runOverlay?.maxConcurrentWriters).toBe(1);
    }

    const deliverLegacy = OrchMergeInputSchema.parse({
      action: "deliver",
      runId: "run-1",
    });
    expect(deliverLegacy.action).toBe("deliver");

    const deliverSkip = OrchMergeInputSchema.parse({
      action: "deliver",
      runId: "run-1",
      targetBranch: "main",
      skipFullVerify: true,
      skipReason: "manual override",
    });
    expect(deliverSkip.action).toBe("deliver");
    if (deliverSkip.action === "deliver") {
      expect(deliverSkip.skipFullVerify).toBe(true);
      expect(deliverSkip.skipReason).toBe("manual override");
    }
  });
});

describe("backward-compatible JSON roundtrip for legacy RunState / TaskContract / NewTaskInput", () => {
  it("preserves legacy payloads without v1.2 fields losslessly", () => {
    const legacyTask = {
      id: "t-legacy",
      grade: "contract",
      kind: "implementation",
      title: "Legacy task",
      objective: "Ensure JSON compatibility",
      role: "lead-engineer",
      inScope: ["packages/protocol/src/verify.ts"],
      verifyCommands: ["pnpm typecheck"],
      createdAt: NOW,
      updatedAt: NOW,
    };
    const parsedTask = TaskContractSchema.parse(JSON.parse(JSON.stringify(legacyTask)));
    expect(parsedTask.id).toBe("t-legacy");
    expect(parsedTask.verifyCommands).toEqual(["pnpm typecheck"]);
    expect(parsedTask.inScope).toEqual(["packages/protocol/src/verify.ts"]);

    const legacyNewTask = {
      kind: "implementation",
      title: "Legacy new task",
      objective: "Keep default verifyCommands empty array",
      role: "fast-coder",
    };
    const parsedNewTask = NewTaskInputSchema.parse(
      JSON.parse(JSON.stringify(legacyNewTask)),
    );
    expect(parsedNewTask.verifyCommands).toEqual([]);

    const legacyRun = {
      runId: "run-legacy-v1-1",
      bootId: "boot-1",
      repoRoot: "/repo",
      baseBranch: "main",
      integrationBranch: "orch/run-legacy-v1-1/main",
      teamName: "default-dev",
      mode: "contract",
      gate: "risk-gate",
      status: "active",
      language: "zh",
      captainRef: LOCAL_AGENT,
      tasks: { "t-legacy": parsedTask },
      createdAt: NOW,
      updatedAt: NOW,
    };
    const parsedRun = RunStateSchema.parse(JSON.parse(JSON.stringify(legacyRun)));
    expect(parsedRun.runOverlay).toBeUndefined();
    expect(parsedRun.tasks["t-legacy"]?.title).toBe("Legacy task");

    const runWithOverlay = RunStateSchema.parse({
      ...legacyRun,
      runOverlay: { maxConcurrentWriters: 3, reviewQuorum: 2 },
    });
    const roundtripped = RunStateSchema.parse(JSON.parse(JSON.stringify(runWithOverlay)));
    expect(roundtripped.runOverlay).toEqual({
      maxConcurrentWriters: 3,
      reviewQuorum: 2,
    });
  });
});
