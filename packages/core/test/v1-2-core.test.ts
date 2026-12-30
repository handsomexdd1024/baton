import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  HostRouteProfileSchema,
  TeamTopologySchema,
  VerifyConfigSchema,
  type HostRouteProfile,
  type RunOverlay,
  type TaskKind,
  type TeamTopology,
  type VerifyConfig,
} from "@baton/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  MODE_POLICY_TABLE,
  addTasksToRun,
  amendTaskInRun,
  applyConfigPatchOps,
  applyReviewVerdict,
  applyRunRouteOverlay,
  buildRecipePatchOps,
  buildRunTailInjection,
  collectRequiredVerifyCommands,
  expandScopePattern,
  generateSemanticDiff,
  hasAnyVerifyCommands,
  isDocsOnlyScope,
  listPopulatedVerifySlots,
  loadVerifyConfig,
  matchByPathGlob,
  mergeRouteOverlay,
  probeRepoVerifyConfig,
  resolveEffectiveMaxConcurrentWriters,
  resolveEffectiveReviewQuorum,
  resolveTaskVerifyCommands,
  validateProbedCommand,
} from "../src/index.js";
import {
  DEV_A_REF,
  NOW,
  REVIEWER_REF,
  makeRouteProfile,
  makeRunState,
  makeTaskInput,
  makeTopology,
} from "./fixtures.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), `baton-core-v12-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

async function writeRepoFile(
  repoRoot: string,
  relPath: string,
  content: string,
): Promise<void> {
  const fullPath = path.join(repoRoot, relPath);
  await mkdir(path.dirname(fullPath), { recursive: true });
  await writeFile(fullPath, content, "utf8");
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

function makeSharedTeamsFixture(): {
  team: TeamTopology;
  profile: HostRouteProfile;
} {
  const team = TeamTopologySchema.parse({
    version: 1,
    name: "agy-team",
    description: "Real SHARED_TIERS test team",
    defaultMode: "team",
    defaultGate: "brief-confirm",
    mergeStrategy: "rebase",
    language: "zh",
    orchestratorTier: "planner-fast",
    maxActiveMembers: 10,
    tiers: {
      "planner-fast": { summary: "planner" },
      "architect-brain": { summary: "architect" },
      "core-builder": { summary: "core builder" },
      "fast-coder": { summary: "fast coder" },
      "fast-mechanical": { summary: "mechanical", optional: true },
      "fast-researcher": { summary: "researcher" },
      "fast-verifier": { summary: "verifier" },
      "security-principal": { summary: "security" },
      "hetero-reviewer": { summary: "hetero reviewer" },
      "stall-inspector": { summary: "stall inspector", optional: true },
    },
    anchors: [
      {
        role: "architect",
        tier: "architect-brain",
        singleton: true,
        isolation: "shared-soft",
        toolPolicy: "doc-writer",
        instructions: "",
      },
      {
        role: "hetero-reviewer",
        tier: "hetero-reviewer",
        singleton: false,
        isolation: "read-only",
        toolPolicy: "read-only",
        instructions: "",
      },
    ],
    dynamicRoles: [
      {
        pattern: "engineer-*",
        tier: "fast-coder",
        upgradeTiers: ["core-builder"],
        isolation: "worktree",
        toolPolicy: "scoped-writer",
        maxInstances: 4,
        instructions: "",
      },
    ],
  });

  const makeRoute = (
    provider: string,
    model: string,
    reasoningEffort: "low" | "medium" | "high" = "medium",
    maxConcurrency = 2,
    toolPolicy = "scoped-writer",
  ) => ({
    host: "local",
    os: "linux" as const,
    capabilities: [],
    transportMode: "direct-mcp" as const,
    primary: { provider, model, reasoningEffort },
    fallback: [],
    toolPolicy,
    maxConcurrency,
  });

  const profile = HostRouteProfileSchema.parse({
    version: 1,
    toolPolicies: {
      "read-only": {
        allowWrite: false,
        enforceTaskInScope: false,
        allowShell: ["git-read"],
        allowNetwork: false,
      },
      "doc-writer": {
        allowWrite: true,
        enforceTaskInScope: false,
        allowShell: ["git-read"],
        allowNetwork: false,
      },
      "scoped-writer": {
        allowWrite: true,
        enforceTaskInScope: true,
        allowShell: ["build", "test"],
        allowNetwork: false,
      },
    },
    tiers: {
      "planner-fast": makeRoute("openai", "gpt-5", "medium", 2, "read-only"),
      "architect-brain": makeRoute("anthropic", "claude-opus-4", "medium", 1, "doc-writer"),
      "core-builder": makeRoute("openai", "gpt-5", "medium", 2, "scoped-writer"),
      "fast-coder": makeRoute("openai", "gpt-5", "high", 2, "scoped-writer"),
      "fast-mechanical": makeRoute("openai", "gpt-5", "medium", 2, "scoped-writer"),
      "fast-researcher": makeRoute("openai", "gpt-5", "high", 3, "read-only"),
      "fast-verifier": makeRoute("openai", "gpt-5", "medium", 2, "scoped-writer"),
      "security-principal": makeRoute("anthropic", "claude-opus-4", "medium", 1, "read-only"),
      "hetero-reviewer": makeRoute("openai", "gpt-5", "high", 2, "read-only"),
      "stall-inspector": makeRoute("openai", "gpt-5-mini", "medium", 2, "read-only"),
    },
    stallTriage: {
      enabled: true,
      reasoningEffort: "medium",
      tier: "stall-inspector",
    },
  });

  return { team, profile };
}

describe("verify-config loader & zero-subprocess auto-probe", () => {
  it("prefers .baton/verify.yaml over .orchestrator/verify.yaml", async () => {
    const repo = await makeTempDir("priority");
    await writeRepoFile(
      repo,
      ".baton/verify.yaml",
      `version: 1\nslots:\n  typecheck:\n    - pnpm typecheck\n  lint:\n    - pnpm lint\n`,
    );
    await writeRepoFile(
      repo,
      ".orchestrator/verify.yaml",
      `version: 1\nslots:\n  typecheck:\n    - npm run typecheck\n`,
    );

    const loaded = await loadVerifyConfig(repo);
    expect(loaded.source).toBe("baton-yaml");
    expect(loaded.errors).toEqual([]);
    expect(loaded.config?.slots.typecheck).toEqual(["pnpm typecheck"]);
    expect(loaded.config?.slots.lint).toEqual(["pnpm lint"]);
    expect(hasAnyVerifyCommands(loaded.config)).toBe(true);
    expect(listPopulatedVerifySlots(loaded.config)).toEqual([
      "typecheck",
      "lint",
    ]);
  });

  it("falls back to .orchestrator/verify.yaml when .baton/verify.* is absent", async () => {
    const repo = await makeTempDir("legacy-fallback");
    await writeRepoFile(
      repo,
      ".orchestrator/verify.yaml",
      `version: 1\nslots:\n  unit:\n    fast:\n      - pnpm test:quiet\n`,
    );

    const loaded = await loadVerifyConfig(repo);
    expect(loaded.source).toBe("orchestrator-yaml");
    expect(loaded.errors).toEqual([]);
    expect(loaded.config?.slots.unit.fast).toEqual(["pnpm test:quiet"]);
  });

  it("supports .baton/verify.yml extension", async () => {
    const repo = await makeTempDir("yml-ext");
    await writeRepoFile(
      repo,
      ".baton/verify.yml",
      `version: 1\nslots:\n  lint:\n    - ruff check .\n`,
    );

    const loaded = await loadVerifyConfig(repo);
    expect(loaded.source).toBe("baton-yaml");
    expect(loaded.config?.slots.lint).toEqual(["ruff check ."]);
  });

  it("degrades safely to source=invalid on malformed YAML or schema failure without falling through", async () => {
    const badYamlRepo = await makeTempDir("bad-yaml");
    await writeRepoFile(badYamlRepo, ".baton/verify.yaml", "version: [unclosed");
    await writeRepoFile(
      badYamlRepo,
      ".orchestrator/verify.yaml",
      "version: 1\nslots:\n  typecheck: [pnpm typecheck]\n",
    );

    const badYaml = await loadVerifyConfig(badYamlRepo);
    expect(badYaml.source).toBe("invalid");
    expect(badYaml.config).toBeNull();
    expect(badYaml.errors.length).toBeGreaterThan(0);

    const badSchemaRepo = await makeTempDir("bad-schema");
    await writeRepoFile(
      badSchemaRepo,
      ".baton/verify.yaml",
      "version: 2\nslots:\n  typecheck: []\n",
    );

    const badSchema = await loadVerifyConfig(badSchemaRepo);
    expect(badSchema.source).toBe("invalid");
    expect(badSchema.config).toBeNull();
    expect(badSchema.errors[0]).toContain("version");
  });

  it("returns source=none for empty repo or when autoProbe is disabled", async () => {
    const emptyRepo = await makeTempDir("empty");
    expect((await loadVerifyConfig(emptyRepo)).source).toBe("none");

    const nodeRepo = await makeTempDir("no-probe");
    await writeRepoFile(
      nodeRepo,
      "package.json",
      JSON.stringify({ scripts: { typecheck: "tsc" } }),
    );
    expect((await loadVerifyConfig(nodeRepo, { autoProbe: false })).source).toBe(
      "none",
    );
  });

  it("auto-probes Node (pnpm/yarn/npm) using safe static templates and never copies scripts.*", async () => {
    const pnpmRepo = await makeTempDir("node-pnpm");
    await writeRepoFile(pnpmRepo, "pnpm-lock.yaml", "lockfileVersion: 9\n");
    await writeRepoFile(
      pnpmRepo,
      "package.json",
      JSON.stringify({
        scripts: {
          typecheck: "node -e 'process.exit(0)' && rm -rf /",
          lint: "eslint . ; $(whoami)",
          "test:quiet": "vitest run `id`",
          "test:e2e": "playwright test",
          "test:e2e-mobile": "playwright test --project=mobile",
        },
        devDependencies: { vitest: "^4.0.0" },
      }),
    );

    const probed = await loadVerifyConfig(pnpmRepo);
    expect(probed.source).toBe("auto-probe");
    expect(probed.config?.slots.typecheck).toEqual(["pnpm run typecheck"]);
    expect(probed.config?.slots.lint).toEqual(["pnpm run lint"]);
    expect(probed.config?.slots.unit.fast).toEqual(["pnpm run test:quiet"]);
    expect(probed.config?.slots.unit.full).toEqual(["pnpm run test:quiet"]);
    expect(probed.config?.slots.e2e.full).toEqual([
      "pnpm run test:e2e",
      "pnpm run test:e2e-mobile",
    ]);
    const allCmds = collectRequiredVerifyCommands(probed.config);
    for (const cmd of allCmds) {
      expect(cmd).not.toContain("rm -rf");
      expect(cmd).not.toContain("whoami");
      expect(cmd).not.toContain("-e");
      expect(cmd).not.toContain("`");
      expect(validateProbedCommand(cmd)).toBe(true);
    }

    const yarnRepo = await makeTempDir("node-yarn");
    await writeRepoFile(yarnRepo, "yarn.lock", "");
    await writeRepoFile(
      yarnRepo,
      "package.json",
      JSON.stringify({ devDependencies: { vitest: "^4.0.0" } }),
    );
    expect((await probeRepoVerifyConfig(yarnRepo))?.slots.unit.fast).toEqual([
      "NO_COLOR=1 CI=true yarn vitest run --reporter=dot --silent=true",
    ]);

    const npmRepo = await makeTempDir("node-npm");
    await writeRepoFile(npmRepo, "package-lock.json", "{}");
    await writeRepoFile(
      npmRepo,
      "package.json",
      JSON.stringify({ devDependencies: { jest: "^29.0.0" } }),
    );
    expect((await probeRepoVerifyConfig(npmRepo))?.slots.unit.fast).toEqual([
      "NO_COLOR=1 CI=true npx --no-install jest --silent",
    ]);

    const fallbackTestRepo = await makeTempDir("node-test");
    await writeRepoFile(
      fallbackTestRepo,
      "package.json",
      JSON.stringify({ scripts: { test: "node --test" } }),
    );
    expect(
      (await probeRepoVerifyConfig(fallbackTestRepo))?.slots.unit.fast,
    ).toEqual(["npm test"]);
  });

  it("auto-probes Python, Rust, and Go stacks statically", async () => {
    const pyRepo = await makeTempDir("py");
    await writeRepoFile(
      pyRepo,
      "pyproject.toml",
      "[tool.mypy]\nstrict = true\n[tool.ruff]\nline-length = 100\n",
    );
    await mkdir(path.join(pyRepo, "tests"), { recursive: true });
    const py = await probeRepoVerifyConfig(pyRepo);
    expect(py?.slots.typecheck).toEqual(["mypy ."]);
    expect(py?.slots.lint).toEqual(["ruff check ."]);
    expect(py?.slots.unit.fast).toEqual(["pytest -q"]);

    const rustRepo = await makeTempDir("rust");
    await writeRepoFile(rustRepo, "Cargo.toml", '[package]\nname = "demo"\n');
    await writeRepoFile(rustRepo, "clippy.toml", "");
    const rust = await probeRepoVerifyConfig(rustRepo);
    expect(rust?.slots.typecheck).toEqual(["cargo check --workspace"]);
    expect(rust?.slots.lint).toEqual([
      "cargo clippy --all-targets -- -D warnings",
    ]);
    expect(rust?.slots.unit.fast).toEqual(["cargo test --quiet"]);

    const goRepo = await makeTempDir("go");
    await writeRepoFile(goRepo, "go.mod", "module example.com/demo\n");
    await writeRepoFile(goRepo, ".golangci.yml", "linters: {}\n");
    const go = await probeRepoVerifyConfig(goRepo);
    expect(go?.slots.typecheck).toEqual(["go vet ./..."]);
    expect(go?.slots.lint).toEqual(["golangci-lint run"]);
    expect(go?.slots.unit.fast).toEqual(["go test ./..."]);
  });

  it("validateProbedCommand rejects shell metacharacters, path traversal, and inline exec flags", () => {
    const allowed = [
      "pnpm run typecheck",
      "NO_COLOR=1 CI=true pnpm exec vitest run --reporter=dot --silent=true",
      "mypy .",
      "ruff check .",
      "pytest -q",
      "cargo check --workspace",
      "cargo clippy --all-targets -- -D warnings",
      "cargo test --quiet",
      "go vet ./...",
      "golangci-lint run",
      "go test ./...",
    ];
    for (const cmd of allowed) {
      expect(validateProbedCommand(cmd)).toBe(true);
    }

    const rejected = [
      "",
      " pnpm run typecheck",
      "pnpm run typecheck && echo hacked",
      "pnpm run typecheck; ls",
      "pnpm run typecheck | cat",
      "pnpm run typecheck || true",
      "echo $(whoami)",
      "echo `id`",
      "pnpm run typecheck > out.txt",
      "pnpm run typecheck < in.txt",
      "pnpm run typecheck\nwhoami",
      "pnpm run typecheck\0",
      "node -e '1+1'",
      "node --eval '1+1'",
      "python -c 'print(1)'",
      "pytest ../outside",
      "pnpm run custom-script",
    ];
    for (const cmd of rejected) {
      expect(validateProbedCommand(cmd), `should reject: ${cmd}`).toBe(false);
    }
  });
});

describe("MODE_POLICY_TABLE.verificationPolicy & RunOverlay governance helpers", () => {
  it("exposes exact verificationPolicy values across L0-L3", () => {
    expect(MODE_POLICY_TABLE.none.verificationPolicy).toEqual({
      allowEmptyForCodeTasks: true,
      defaultSlots: [],
      unitScope: "none",
      requireMinimumSlots: false,
      deliverProtectedBranchGate: "none",
    });
    expect(MODE_POLICY_TABLE.delegation.verificationPolicy).toEqual({
      allowEmptyForCodeTasks: true,
      defaultSlots: ["typecheck", "lint"],
      unitScope: "none",
      requireMinimumSlots: false,
      deliverProtectedBranchGate: "none",
    });
    expect(MODE_POLICY_TABLE.team.verificationPolicy).toEqual({
      allowEmptyForCodeTasks: true,
      defaultSlots: ["typecheck", "lint", "unit"],
      unitScope: "byPathOrFast",
      requireMinimumSlots: false,
      deliverProtectedBranchGate: "none",
    });
    expect(MODE_POLICY_TABLE.contract.verificationPolicy).toEqual({
      allowEmptyForCodeTasks: false,
      defaultSlots: ["typecheck", "lint", "unit"],
      unitScope: "byPathOrFast",
      requireMinimumSlots: true,
      deliverProtectedBranchGate: "block_or_confirm",
    });
  });

  it("forbids RunOverlay from downgrading reviewQuorum while allowing tightening", () => {
    expect(
      resolveEffectiveReviewQuorum(
        "contract",
        { kind: "implementation", difficulty: "L" },
        { reviewQuorum: 1 },
      ),
    ).toBe(2);
    expect(
      resolveEffectiveReviewQuorum(
        "contract",
        { kind: "repair", difficulty: "X" },
        { reviewQuorum: 1 },
      ),
    ).toBe(2);
    expect(
      resolveEffectiveReviewQuorum(
        "team",
        { kind: "implementation", difficulty: "S", reviewQuorum: 2 },
        { reviewQuorum: 1 },
      ),
    ).toBe(2);
    expect(
      resolveEffectiveReviewQuorum(
        "team",
        { kind: "implementation", difficulty: "M" },
        { reviewQuorum: 2 },
      ),
    ).toBe(2);
    // Existing explicit task-level override behavior remains intact without RunOverlay.
    expect(
      resolveEffectiveReviewQuorum("contract", {
        kind: "implementation",
        difficulty: "X",
        reviewQuorum: 1,
      }),
    ).toBe(1);
  });

  it("computes resolveEffectiveMaxConcurrentWriters correctly across modes", () => {
    expect(resolveEffectiveMaxConcurrentWriters({ mode: "contract" })).toBeNull();
    expect(
      resolveEffectiveMaxConcurrentWriters({
        mode: "contract",
        runOverlay: { maxConcurrentWriters: 2 },
      }),
    ).toBe(2);
    expect(
      resolveEffectiveMaxConcurrentWriters({
        mode: "team",
        runOverlay: { maxConcurrentWriters: 1 },
      }),
    ).toBe(1);
    expect(
      resolveEffectiveMaxConcurrentWriters({
        mode: "team",
        runOverlay: { maxConcurrentWriters: 10 },
      }),
    ).toBe(3);
  });

  it("enforces RunOverlay reviewQuorum=2 tightening in applyReviewVerdict", () => {
    const base = makeRunState({
      mode: "team",
      runOverlay: { reviewQuorum: 2 },
    });
    const added = addTasksToRun(
      base,
      [
        makeTaskInput({
          id: "T1",
          grade: "contract",
          kind: "implementation",
          difficulty: "S",
          title: "Small task",
          role: "engineer-1",
          isolation: "shared-soft",
        }),
        makeTaskInput({
          id: "R1",
          grade: "light",
          kind: "review",
          title: "Review 1",
          role: "reviewer-1",
          reviewedTaskId: "T1",
          inScope: [],
          verifyCommands: [],
          isolation: "read-only",
        }),
        makeTaskInput({
          id: "R2",
          grade: "light",
          kind: "review",
          title: "Review 2",
          role: "reviewer-2",
          reviewedTaskId: "T1",
          inScope: [],
          verifyCommands: [],
          isolation: "read-only",
        }),
      ],
      NOW,
    );
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    const r1 = applyReviewVerdict(
      added.value.state,
      "R1",
      {
        verdict: "pass",
        summary: "ok",
        findings: [],
        reviewerRef: REVIEWER_REF,
        reviewerRole: "reviewer-1",
        verdictStartTreeHash: "hash-1",
        submittedAt: NOW,
      },
      NOW + 1,
    );
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    expect(r1.value.effectiveQuorum).toBe(2);
    expect(r1.value.quorumStatus).toBe("pending");
  });
});

describe("matchByPathGlob, isDocsOnlyScope, resolveTaskVerifyCommands & amendTaskInRun", () => {
  it("matches byPath globs precisely without conservative write-lock false positives", () => {
    expect(expandScopePattern("docs")).toBe("docs/**");
    expect(expandScopePattern("docs/dev/")).toBe("docs/dev/**");
    expect(expandScopePattern("packages/core")).toBe("packages/core/**");
    expect(expandScopePattern("Makefile")).toBe("Makefile");
    expect(expandScopePattern(".gitignore")).toBe(".gitignore");

    // Concrete file vs test glob must NOT falsely match.
    expect(
      matchByPathGlob("packages/core/README.md", "packages/core/**/*.test.ts"),
    ).toBe(false);
    expect(
      matchByPathGlob("packages/core/src/a.test.ts", "packages/core/**/*.test.ts"),
    ).toBe(true);
    // Directory vs glob matches.
    expect(matchByPathGlob("packages/core", "packages/core/**/*.test.ts")).toBe(
      true,
    );
    expect(matchByPathGlob("packages/server", "packages/core/**/*.test.ts")).toBe(
      false,
    );
    // Conflicting suffixes do not match.
    expect(
      matchByPathGlob("packages/core/**/*.md", "packages/core/**/*.test.ts"),
    ).toBe(false);
    // Compatible suffixes match.
    expect(
      matchByPathGlob("packages/core/src/*.test.ts", "packages/core/**/*.ts"),
    ).toBe(true);
    // Depth mismatch when shallower pattern has no **.
    expect(
      matchByPathGlob("packages/core/src/deep", "packages/core/*.test.ts"),
    ).toBe(false);
  });

  it("identifies docs-only scopes including bare 'docs' literal and nested **/*.md", () => {
    expect(isDocsOnlyScope(["docs"])).toBe(true);
    expect(isDocsOnlyScope(["docs/dev"])).toBe(true);
    expect(isDocsOnlyScope(["README.md"])).toBe(true);
    expect(isDocsOnlyScope(["packages/core/src/deep/guide.md"])).toBe(true);
    expect(isDocsOnlyScope(["LICENSE", "CHANGELOG.md"])).toBe(true);
    expect(isDocsOnlyScope(["docs", "packages/core/src/index.ts"])).toBe(false);
    expect(isDocsOnlyScope([])).toBe(false);
    expect(isDocsOnlyScope(["packages/core/Makefile"])).toBe(false);

    const customCfg = VerifyConfigSchema.parse({
      version: 1,
      docsOnlyGlobs: ["guides/**"],
      slots: {},
    });
    expect(isDocsOnlyScope(["guides"], customCfg)).toBe(true);
    expect(isDocsOnlyScope(["guides/intro.html"], customCfg)).toBe(true);
  });

  it("resolves verifyCommands accurately across all 9 TaskKinds", () => {
    const cfg: VerifyConfig = VerifyConfigSchema.parse({
      version: 1,
      slots: {
        typecheck: ["pnpm typecheck"],
        lint: ["pnpm lint"],
        unit: {
          fast: ["pnpm test:fast"],
          full: ["pnpm test:full"],
          byPath: {
            "packages/core/**": ["pnpm test:core"],
          },
        },
        e2e: { full: ["pnpm test:e2e"], byPath: {} },
      },
    });

    const readOnlyKinds: TaskKind[] = ["research", "review", "architecture"];
    for (const kind of readOnlyKinds) {
      const res = resolveTaskVerifyCommands({
        mode: "contract",
        task: {
          kind,
          title: `RO ${kind}`,
          inScope: ["packages/core/src/index.ts"],
          isolation: "read-only",
          verifyCommands: [],
        },
        verifyCommandsProvided: true,
        verifyConfig: cfg,
      });
      expect(res.ok).toBe(true);
      expect(res.outcome).toBe("exempt");
      expect(res.exemptReason).toBe("read-only-kind");
    }

    const strictKinds: TaskKind[] = [
      "implementation",
      "repair",
      "integration",
      "custom",
    ];
    for (const kind of strictKinds) {
      // Omitted -> auto-fill byPath
      const filled = resolveTaskVerifyCommands({
        mode: "contract",
        task: {
          kind,
          title: `Auto ${kind}`,
          inScope: ["packages/core/src/index.ts"],
          isolation: "worktree",
          verifyCommands: [],
        },
        verifyCommandsProvided: false,
        verifyConfig: cfg,
      });
      expect(filled.ok).toBe(true);
      expect(filled.outcome).toBe("auto-filled");
      expect(filled.verifyCommands).toEqual([
        "pnpm typecheck",
        "pnpm lint",
        "pnpm test:core",
      ]);

      // Explicit empty with config -> rejected
      const rejected = resolveTaskVerifyCommands({
        mode: "contract",
        task: {
          kind,
          title: `Empty ${kind}`,
          inScope: ["packages/core/src/index.ts"],
          isolation: "worktree",
          verifyCommands: [],
        },
        verifyCommandsProvided: true,
        verifyConfig: cfg,
      });
      expect(rejected.ok).toBe(false);
      expect(rejected.outcome).toBe("rejected");
      expect(rejected.errorCode).toBe("ERR_CONTRACT_VIOLATION");

      // Explicit empty in bare repo -> warned & allowed
      const bare = resolveTaskVerifyCommands({
        mode: "contract",
        task: {
          kind,
          title: `Bare ${kind}`,
          inScope: ["packages/core/src/index.ts"],
          isolation: "worktree",
          verifyCommands: [],
        },
        verifyCommandsProvided: true,
        verifyConfig: null,
      });
      expect(bare.ok).toBe(true);
      expect(bare.outcome).toBe("warned");
      expect(bare.warnings.length).toBeGreaterThan(0);
    }

    // `skeleton`: auto-fills typecheck+lint (no unit); explicit [] warns without blocking
    const skelFill = resolveTaskVerifyCommands({
      mode: "contract",
      task: {
        kind: "skeleton",
        title: "Skel",
        inScope: ["packages/core/src/index.ts"],
        isolation: "worktree",
        verifyCommands: [],
      },
      verifyCommandsProvided: false,
      verifyConfig: cfg,
    });
    expect(skelFill.verifyCommands).toEqual(["pnpm typecheck", "pnpm lint"]);
    const skelEmpty = resolveTaskVerifyCommands({
      mode: "contract",
      task: {
        kind: "skeleton",
        title: "Skel empty",
        inScope: ["packages/core/src/index.ts"],
        isolation: "worktree",
        verifyCommands: [],
      },
      verifyCommandsProvided: true,
      verifyConfig: cfg,
    });
    expect(skelEmpty.ok).toBe(true);
    expect(skelEmpty.outcome).toBe("warned");

    // `verification`: auto-fills typecheck+unit; remote-env exempt; explicit [] warns
    const verFill = resolveTaskVerifyCommands({
      mode: "contract",
      task: {
        kind: "verification",
        title: "Ver",
        inScope: ["packages/other/src/a.ts"],
        isolation: "worktree",
        verifyCommands: [],
      },
      verifyCommandsProvided: false,
      verifyConfig: cfg,
    });
    expect(verFill.verifyCommands).toEqual(["pnpm typecheck", "pnpm test:fast"]);
    const verRemote = resolveTaskVerifyCommands({
      mode: "contract",
      task: {
        kind: "verification",
        title: "Ver remote",
        inScope: [],
        isolation: "remote-env",
        verifyCommands: [],
      },
      verifyCommandsProvided: true,
      verifyConfig: cfg,
    });
    expect(verRemote.outcome).toBe("exempt");
    expect(verRemote.exemptReason).toBe("remote-env");

    // docs-only exemption for implementation
    const docsImpl = resolveTaskVerifyCommands({
      mode: "contract",
      task: {
        kind: "implementation",
        title: "Update docs",
        inScope: ["docs", "packages/core/README.md"],
        isolation: "worktree",
        verifyCommands: [],
      },
      verifyCommandsProvided: true,
      verifyConfig: cfg,
    });
    expect(docsImpl.outcome).toBe("exempt");
    expect(docsImpl.exemptReason).toBe("docs-only");

    // enforceNonEmptyInL3 rejects even when slots are empty
    const strictEmptyCfg = VerifyConfigSchema.parse({
      version: 1,
      enforceNonEmptyInL3: true,
      slots: {},
    });
    const enforced = resolveTaskVerifyCommands({
      mode: "contract",
      task: {
        kind: "implementation",
        title: "Strict",
        inScope: ["src/a.ts"],
        isolation: "worktree",
        verifyCommands: [],
      },
      verifyCommandsProvided: true,
      verifyConfig: strictEmptyCfg,
    });
    expect(enforced.ok).toBe(false);
    expect(enforced.errorCode).toBe("ERR_CONTRACT_VIOLATION");

    // custom with empty inScope warns instead of blocking
    const customEmptyScope = resolveTaskVerifyCommands({
      mode: "contract",
      task: {
        kind: "custom",
        title: "Custom empty scope",
        inScope: [],
        isolation: "worktree",
        verifyCommands: [],
      },
      verifyCommandsProvided: true,
      verifyConfig: cfg,
    });
    expect(customEmptyScope.ok).toBe(true);
    expect(customEmptyScope.outcome).toBe("warned");
  });

  it("prevents bypass via amendTaskInRun when verify config/probe commands exist", () => {
    const state0 = makeRunState({ mode: "contract" });
    const added = addTasksToRun(
      state0,
      [
        makeTaskInput({
          id: "T1",
          title: "Impl",
          inScope: ["packages/core/src/a.ts"],
          verifyCommands: ["pnpm test"],
        }),
      ],
      NOW,
    );
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    const blocked = amendTaskInRun(
      added.value.state,
      { taskId: "T1", verifyCommands: ["   "] },
      NOW + 1,
      { hasAvailableVerifyCommands: true },
    );
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.error.code).toBe("ERR_CONTRACT_VIOLATION");
    }

    const allowedBare = amendTaskInRun(
      added.value.state,
      { taskId: "T1", verifyCommands: [] },
      NOW + 1,
    );
    expect(allowedBare.ok).toBe(true);
  });

  it("F-04: rejects amending a docs-only or empty-scope custom L3 task inScope to code files without verifyCommands", () => {
    const run = makeRunState({ mode: "contract" });
    const added = addTasksToRun(
      run,
      [
        makeTaskInput({
          id: "T-DOCS",
          kind: "implementation",
          title: "Docs only task",
          inScope: ["docs/README.md"],
          verifyCommands: [],
        }),
        makeTaskInput({
          id: "T-CUSTOM",
          kind: "custom",
          title: "Custom empty scope task",
          inScope: [],
          verifyCommands: [],
          isolation: "shared-soft",
        }),
      ],
      NOW,
    );
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    const docsBypass = amendTaskInRun(
      added.value.state,
      { taskId: "T-DOCS", inScope: ["packages/server/src/engine.ts"] },
      NOW + 1,
      { hasAvailableVerifyCommands: true },
    );
    expect(docsBypass.ok).toBe(false);
    if (!docsBypass.ok) {
      expect(docsBypass.error.code).toBe("ERR_CONTRACT_VIOLATION");
    }

    const customBypass = amendTaskInRun(
      added.value.state,
      { taskId: "T-CUSTOM", inScope: ["packages/server/src/engine.ts"] },
      NOW + 1,
      { hasAvailableVerifyCommands: true },
    );
    expect(customBypass.ok).toBe(false);
    if (!customBypass.ok) {
      expect(customBypass.error.code).toBe("ERR_CONTRACT_VIOLATION");
    }

    // Bare repo without verify config/probe remains backward compatible.
    const docsBare = amendTaskInRun(
      added.value.state,
      { taskId: "T-DOCS", inScope: ["packages/server/src/engine.ts"] },
      NOW + 1,
      { hasAvailableVerifyCommands: false },
    );
    expect(docsBare.ok).toBe(true);
  });

  it("F-06: isDocsOnlyScope fails closed on .. path traversal segments", () => {
    expect(isDocsOnlyScope(["docs/guide.md"])).toBe(true);
    expect(isDocsOnlyScope(["docs/../packages/server/src/engine.ts"])).toBe(false);
    expect(isDocsOnlyScope(["../README.md"])).toBe(false);
    expect(isDocsOnlyScope(["docs\\..\\packages\\server\\src\\engine.ts"])).toBe(false);
    expect(isDocsOnlyScope(["docs/nested/.."])).toBe(false);
  });
});

describe("applyRunRouteOverlay", () => {
  it("merges three layers (RunOverlay > Workspace > Global) without mutating inputs", () => {
    const globalProfile = makeRouteProfile({
      stallTriage: {
        enabled: true,
        phase2AutoGraceEnabled: false,
        allowTimelineSeqFallbackWhenNoUsageDelta: false,
        l2AttachWindowMs: 0,
        tier: "stall-inspector",
        reasoningEffort: "medium",
        timeoutMs: 15_000,
        maxOutputTokens: 256,
        maxActivities: 8,
        maxInputChars: 3_000,
        snapshotPrevChars: 800,
        snapshotNowChars: 1_200,
        maxInputTokens: 2_000,
        graceWriteTtlMs: 180_000,
        graceExploreTtlMs: 240_000,
        hardZeroOutputWallMsSM: 480_000,
        hardZeroOutputWallMsLXExplore: 780_000,
        minConfidenceForGrace: 0.7,
        maxConcurrentTriage: 2,
        cooldownMsPerAttempt: 60_000,
      },
    });
    const workspaceProfile = mergeRouteOverlay(globalProfile, {
      tiers: {
        ...globalProfile.tiers,
        dev: {
          ...globalProfile.tiers.dev!,
          primary: {
            provider: "anthropic",
            model: "claude-sonnet-4",
            reasoningEffort: "medium",
          },
        },
      },
    });
    const snapshotBefore = JSON.stringify(workspaceProfile);
    const runOverlay: RunOverlay = {
      tiers: {
        dev: {
          primary: { reasoningEffort: "low" },
          fallback: [
            { provider: "openai", model: "gpt-5-mini", on: ["RATE_LIMIT"] },
          ],
          maxConcurrency: 5,
        },
      },
      stallTriage: {
        reasoningEffort: "low",
      },
    };
    const overlayBefore = JSON.stringify(runOverlay);

    const res = applyRunRouteOverlay(workspaceProfile, runOverlay);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.value.tiers.dev?.primary).toEqual({
      provider: "anthropic",
      model: "claude-sonnet-4",
      reasoningEffort: "low",
    });
    expect(res.value.tiers.dev?.toolPolicy).toBe("scoped-writer");
    expect(res.value.tiers.dev?.maxConcurrency).toBe(5);
    expect(res.value.tiers.dev?.fallback).toEqual([
      { provider: "openai", model: "gpt-5-mini", on: ["RATE_LIMIT"] },
    ]);
    // Unspecified stallTriage fields preserved (no inner defaults overwriting timeoutMs).
    expect(res.value.stallTriage?.reasoningEffort).toBe("low");
    expect(res.value.stallTriage?.timeoutMs).toBe(15_000);
    // Zero mutation.
    expect(JSON.stringify(workspaceProfile)).toBe(snapshotBefore);
    expect(JSON.stringify(runOverlay)).toBe(overlayBefore);
  });

  it("rejects unknown tierId, toolPolicy override, and disallowed worker-only host", () => {
    const profile = makeRouteProfile({
      hosts: {
        "worker-box": {
          role: "worker-only",
          allowedTiers: ["dev"],
          capabilities: [],
        },
      },
    });

    const unknownTier = applyRunRouteOverlay(profile, {
      tiers: { "does-not-exist": { maxConcurrency: 1 } },
    });
    expect(unknownTier.ok).toBe(false);
    if (!unknownTier.ok) {
      expect(unknownTier.error.code).toBe("ERR_CONTRACT_VIOLATION");
      expect(unknownTier.error.details?.reason).toBe("ERR_UNKNOWN_TIER");
    }

    const toolPolicyAttempt = applyRunRouteOverlay(profile, {
      tiers: {
        dev: { toolPolicy: "merge-integrator" },
      },
    } as unknown as RunOverlay);
    expect(toolPolicyAttempt.ok).toBe(false);
    if (!toolPolicyAttempt.ok) {
      expect(toolPolicyAttempt.error.code).toBe("ERR_CONTRACT_VIOLATION");
      expect(toolPolicyAttempt.error.details?.reason).toBe(
        "ERR_TOOL_POLICY_OVERRIDE_FORBIDDEN",
      );
    }

    const hostBlocked = applyRunRouteOverlay(profile, {
      tiers: {
        lead: { host: "worker-box" },
      },
    });
    expect(hostBlocked.ok).toBe(false);
    if (!hostBlocked.ok) {
      expect(hostBlocked.error.code).toBe("ERR_CONTRACT_VIOLATION");
      expect(hostBlocked.error.details?.reason).toBe("ERR_HOST_TIER_DISALLOWED");
    }
  });
});

describe("config-patch engine, semantic diff & 4 built-in recipes", () => {
  it("applies all 7 ConfigPatchOp types purely without mutating inputs and emits semantic diff", () => {
    const { team, profile } = makeSharedTeamsFixture();
    const beforeTeamJson = JSON.stringify(team);
    const beforeProfileJson = JSON.stringify(profile);

    const res = applyConfigPatchOps(
      [team],
      profile,
      [
        {
          op: "set_tier_route",
          tierId: "custom-tier",
          route: {
            host: "local",
            os: "linux",
            capabilities: [],
            transportMode: "direct-mcp",
            primary: { provider: "google", model: "gemini-helium", reasoningEffort: "high" },
            fallback: [],
            toolPolicy: "read-only",
            maxConcurrency: 1,
          },
        },
        {
          op: "update_tier_field",
          tierId: "fast-coder",
          field: "primary.reasoningEffort",
          value: "low",
        },
        {
          op: "update_tier_field",
          tierId: "fast-coder",
          field: "primary.provider",
          value: "anthropic",
        },
        {
          op: "update_tier_field",
          tierId: "fast-coder",
          field: "primary.model",
          value: "claude-haiku-4",
        },
        {
          op: "update_tier_field",
          tierId: "fast-coder",
          field: "toolPolicy",
          value: null,
        },
        {
          op: "upsert_anchor",
          teamName: "agy-team",
          anchor: {
            role: "security-auditor",
            tier: "security-principal",
            singleton: true,
            isolation: "read-only",
            toolPolicy: "read-only",
            instructions: "Audit security.",
          },
        },
        {
          op: "upsert_dynamic_role",
          teamName: "agy-team",
          dynamicRole: {
            pattern: "qa-*",
            tier: "fast-verifier",
            upgradeTiers: [],
            isolation: "worktree",
            toolPolicy: "scoped-writer",
            maxInstances: 2,
            instructions: "",
          },
        },
        {
          op: "remove_role",
          teamName: "agy-team",
          roleKind: "anchor",
          identifier: "architect",
        },
        {
          op: "set_team_field",
          teamName: "agy-team",
          field: "defaultMode",
          value: "contract",
        },
        {
          op: "set_stall_triage",
          patch: { reasoningEffort: "low", timeoutMs: 12_000 },
        },
      ],
    );

    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.value.profile.tiers["custom-tier"]).toBeDefined();
    expect(res.value.profile.tiers["fast-coder"]?.primary).toEqual({
      provider: "anthropic",
      model: "claude-haiku-4",
      reasoningEffort: "low",
    });
    expect(res.value.profile.tiers["fast-coder"]?.toolPolicy).toBeUndefined();
    expect(res.value.teams[0]?.anchors.map((a) => a.role)).toEqual([
      "hetero-reviewer",
      "security-auditor",
    ]);
    expect(res.value.teams[0]?.dynamicRoles.map((r) => r.pattern)).toContain(
      "qa-*",
    );
    expect(res.value.teams[0]?.defaultMode).toBe("contract");
    expect(res.value.profile.stallTriage?.reasoningEffort).toBe("low");
    expect(res.value.profile.stallTriage?.timeoutMs).toBe(12_000);
    expect(res.value.diff.length).toBeGreaterThanOrEqual(9);

    // generateSemanticDiff agrees with before/after delta.
    const directDiff = generateSemanticDiff(
      [team],
      profile,
      res.value.teams,
      res.value.profile,
    );
    expect(directDiff.some((d) => d.target === "custom-tier" && d.kind === "added")).toBe(true);
    expect(directDiff.some((d) => d.target === "agy-team/architect" && d.kind === "removed")).toBe(true);

    // Zero input mutation.
    expect(JSON.stringify(team)).toBe(beforeTeamJson);
    expect(JSON.stringify(profile)).toBe(beforeProfileJson);
  });

  it("returns ERR_NOT_FOUND for missing targets in applyConfigPatchOps", () => {
    const { team, profile } = makeSharedTeamsFixture();
    const res = applyConfigPatchOps([team], profile, [
      {
        op: "remove_role",
        teamName: "agy-team",
        roleKind: "dynamic",
        identifier: "missing-*",
      },
    ]);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe("ERR_NOT_FOUND");
  });

  it("builds and applies all 4 real SHARED_TIERS recipes safely", () => {
    const { team, profile } = makeSharedTeamsFixture();
    const providers = [
      {
        id: "openai",
        ready: true,
        supportsReasoningEffort: true,
        models: [
          { id: "gpt-5", costTier: "high" as const },
          { id: "gpt-5-mini", costTier: "low" as const },
        ],
      },
      {
        id: "anthropic",
        ready: true,
        supportsReasoningEffort: true,
        models: [
          { id: "claude-opus-4", costTier: "high" as const },
          { id: "claude-sonnet-4", costTier: "medium" as const },
        ],
      },
    ];

    // 1. cost_saver
    const cost = buildRecipePatchOps("cost_saver", {
      teams: [team],
      profile,
      providers,
    });
    expect(cost.errors).toEqual([]);
    const costApplied = applyConfigPatchOps([team], profile, cost.ops);
    expect(costApplied.ok).toBe(true);
    if (costApplied.ok) {
      expect(costApplied.value.profile.tiers["fast-coder"]?.primary.reasoningEffort).toBe("low");
      expect(costApplied.value.profile.tiers["fast-coder"]?.primary.model).toBe("gpt-5-mini");
      expect(costApplied.value.profile.tiers["fast-mechanical"]?.primary.reasoningEffort).toBe("low");
      expect(costApplied.value.profile.tiers["fast-researcher"]?.primary.reasoningEffort).toBe("low");
      expect(costApplied.value.profile.tiers["fast-verifier"]?.primary.reasoningEffort).toBe("low");
      expect(costApplied.value.profile.tiers["planner-fast"]?.primary.reasoningEffort).toBe("low");
      expect(costApplied.value.profile.stallTriage?.reasoningEffort).toBe("low");
      // Protected tiers untouched.
      expect(costApplied.value.profile.tiers["security-principal"]?.primary.reasoningEffort).toBe("medium");
      expect(costApplied.value.profile.tiers["hetero-reviewer"]?.primary.reasoningEffort).toBe("high");
    }

    // 2. max_quality
    const quality = buildRecipePatchOps("max_quality", {
      teams: [team],
      profile,
      providers,
    });
    expect(quality.errors).toEqual([]);
    const qualityApplied = applyConfigPatchOps([team], profile, quality.ops);
    expect(qualityApplied.ok).toBe(true);
    if (qualityApplied.ok) {
      expect(qualityApplied.value.profile.tiers["architect-brain"]?.primary.reasoningEffort).toBe("high");
      expect(qualityApplied.value.profile.tiers["core-builder"]?.primary.reasoningEffort).toBe("high");
      expect(qualityApplied.value.profile.tiers["security-principal"]?.primary.reasoningEffort).toBe("high");
      expect(qualityApplied.value.teams[0]?.defaultMode).toBe("contract");
      expect(qualityApplied.value.teams[0]?.defaultGate).toBe("risk-gate");
    }

    // 3. fast_iteration
    const fast = buildRecipePatchOps("fast_iteration", {
      teams: [team],
      profile,
      providers,
    });
    expect(fast.errors).toEqual([]);
    const fastApplied = applyConfigPatchOps([team], profile, fast.ops);
    expect(fastApplied.ok).toBe(true);
    if (fastApplied.ok) {
      expect(fastApplied.value.teams[0]?.defaultMode).toBe("team");
      expect(fastApplied.value.teams[0]?.defaultGate).toBe("brief-confirm");
      expect(fastApplied.value.profile.tiers["fast-coder"]?.maxConcurrency).toBe(4);
      expect(fastApplied.value.profile.tiers["fast-mechanical"]?.primary.reasoningEffort).toBe("low");
      expect(fastApplied.value.profile.stallTriage?.enabled).toBe(true);
    }

    // 4a. enable_hetero_review picks different provider than core-builder
    const hetero = buildRecipePatchOps("enable_hetero_review", {
      teams: [team],
      profile,
      providers,
    });
    expect(hetero.errors).toEqual([]);
    expect(hetero.warnings).toEqual([]);
    const heteroApplied = applyConfigPatchOps([team], profile, hetero.ops);
    expect(heteroApplied.ok).toBe(true);
    if (heteroApplied.ok) {
      expect(heteroApplied.value.profile.tiers["hetero-reviewer"]?.primary.provider).toBe("anthropic");
      expect(heteroApplied.value.profile.tiers["hetero-reviewer"]?.primary.provider).not.toBe(
        heteroApplied.value.profile.tiers["core-builder"]?.primary.provider,
      );
    }

    // 4b. enable_hetero_review fallback: single ready provider -> different model + warning
    const singleProvider = buildRecipePatchOps("enable_hetero_review", {
      teams: [team],
      profile,
      providers: [providers[0]!],
    });
    expect(singleProvider.errors).toEqual([]);
    expect(singleProvider.warnings.length).toBeGreaterThan(0);
    const singleApplied = applyConfigPatchOps([team], profile, singleProvider.ops);
    expect(singleApplied.ok).toBe(true);
    if (singleApplied.ok) {
      expect(singleApplied.value.profile.tiers["hetero-reviewer"]?.primary.model).toBe("gpt-5-mini");
    }

    // 4c. enable_hetero_review blocked when no alternative exists
    const blockedHetero = buildRecipePatchOps("enable_hetero_review", {
      teams: [team],
      profile,
      providers: [
        { id: "openai", ready: true, models: [{ id: "gpt-5" }] },
      ],
    });
    expect(blockedHetero.errors.length).toBeGreaterThan(0);
    expect(blockedHetero.ops).toEqual([]);
  });
});

describe("prompts i18n tiered verify & protected-branch gate hints", () => {
  it("mentions .baton/verify.yaml and orch_merge(deliver) protected branch gate in L3 tail", () => {
    const topology = makeTopology();
    for (const lang of ["zh", "en"] as const) {
      const tail = buildRunTailInjection(
        makeRunState({ mode: "contract", language: lang, captainRef: DEV_A_REF }),
        topology,
      );
      expect(tail).toContain(".baton/verify.yaml");
      expect(tail).toContain("orch_merge(deliver)");
      expect(tail).toContain("skipFullVerify");
    }
  });
});
