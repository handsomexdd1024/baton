import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  DEFAULT_ROLE_PROMPTS,
  TeamTopologySchema,
  VerifyConfigSchema,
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
  makeRunState,
  makeTaskInput,
  makeTeamRole,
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

function makeSharedTeamsFixture(): { team: TeamTopology } {
  const team = makeTopology({
    id: "agy-team",
    name: "agy-team",
    description: "Real flat test team",
    defaultMode: "team",
    defaultGate: "brief-confirm",
    mergeStrategy: "rebase",
    language: "zh",
    maxActiveMembers: 10,
    roles: [
      makeTeamRole({
        id: "researcher",
        permissions: "read-only",
        allowBash: false,
        maxConcurrency: 1,
        provider: "openai",
        model: "gpt-5",
        thinking: "medium",
        whenToUse: "Research",
      }),
      makeTeamRole({
        id: "tech-lead",
        permissions: "write",
        allowBash: true,
        maxConcurrency: 1,
        provider: "openai",
        model: "gpt-5",
        thinking: "high",
        whenToUse: "Skeleton",
      }),
      makeTeamRole({
        id: "engineer",
        permissions: "write",
        allowBash: true,
        maxConcurrency: 4,
        provider: "openai",
        model: "gpt-5",
        thinking: "high",
        whenToUse: "Implementation",
      }),
      makeTeamRole({
        id: "debugger",
        permissions: "write",
        allowBash: true,
        maxConcurrency: 1,
        provider: "openai",
        model: "gpt-5",
        thinking: "medium",
        whenToUse: "Repair",
      }),
      makeTeamRole({
        id: "reviewer",
        permissions: "read-only",
        allowBash: false,
        maxConcurrency: 1,
        provider: "openai",
        model: "gpt-5",
        thinking: "medium",
        whenToUse: "Independent review",
      }),
      makeTeamRole({
        id: "specialist",
        permissions: "read-only",
        allowBash: false,
        maxConcurrency: 1,
        enabledInModes: [],
        provider: "openai",
        model: "gpt-5",
        thinking: "xhigh",
        whenToUse: "High-risk review",
      }),
    ],
  });
  return { team };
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
    ).toBe(1);
    expect(
      resolveEffectiveReviewQuorum(
        "contract",
        { kind: "repair", difficulty: "X" },
        { reviewQuorum: 1 },
      ),
    ).toBe(1);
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

describe("config-patch engine, semantic diff & 4 flat recipes", () => {
  it("applies all flat ConfigPatchOp types purely without mutating inputs and emits semantic diff", () => {
    const { team } = makeSharedTeamsFixture();
    const beforeTeamJson = JSON.stringify(team);

    const res = applyConfigPatchOps([team], [
      {
        op: "upsert_role",
        teamId: "agy-team",
        role: {
          id: "security-auditor",
          permissions: "read-only",
          allowBash: false,
          maxConcurrency: 1,
          enabledInModes: ["team", "contract"],
          provider: "anthropic",
          model: "claude-sonnet-4",
          thinking: "high",
          whenToUse: "Audit security.",
        },
      },
      { op: "update_role_field", teamId: "agy-team", roleId: "engineer", field: "thinking", value: "low" },
      { op: "update_role_field", teamId: "agy-team", roleId: "engineer", field: "provider", value: "anthropic" },
      { op: "update_role_field", teamId: "agy-team", roleId: "engineer", field: "model", value: "claude-sonnet-4" },
      { op: "update_role_field", teamId: "agy-team", roleId: "engineer", field: "allowBash", value: null },
      { op: "remove_role", teamId: "agy-team", roleId: "specialist" },
      { op: "set_team_field", teamId: "agy-team", field: "defaultMode", value: "contract" },
      { op: "set_team_field", teamId: "agy-team", field: "defaultGate", value: "risk-gate" },
    ]);

    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const out = res.value.teams[0]!;
    expect(out.roles.map((r) => r.id)).toContain("security-auditor");
    expect(out.roles.map((r) => r.id)).not.toContain("specialist");
    const engineer = out.roles.find((r) => r.id === "engineer")!;
    expect(engineer.provider).toBe("anthropic");
    expect(engineer.model).toBe("claude-sonnet-4");
    expect(engineer.thinking).toBe("low");
    expect(engineer.allowBash).toBeUndefined();
    expect(out.defaultMode).toBe("contract");
    expect(out.defaultGate).toBe("risk-gate");
    expect(res.value.diff.length).toBeGreaterThanOrEqual(8);

    const directDiff = generateSemanticDiff([team], res.value.teams);
    expect(directDiff.some((d) => d.target === "security-auditor" && d.kind === "added")).toBe(true);
    expect(directDiff.some((d) => d.target === "specialist" && d.kind === "removed")).toBe(true);
    expect(directDiff.some((d) => d.target === "engineer" && d.field === "provider")).toBe(true);
    expect(JSON.stringify(team)).toBe(beforeTeamJson);
  });

  it("supports rolePrompt patch updates, preserving explicit blank strings, clearing via null, and semantic diff", () => {
    const { team } = makeSharedTeamsFixture();
    const baselineRole = team.roles.find((r) => r.id === "engineer")!;
    const baselinePrompt = baselineRole.rolePrompt;
    // Built-in roles are backfilled with DEFAULT_ROLE_PROMPTS on schema parse.
    expect(baselinePrompt).toBe(DEFAULT_ROLE_PROMPTS.engineer);

    // Setting rolePrompt updates role and appears in both patch diff and generateSemanticDiff.
    const setRes = applyConfigPatchOps([team], [
      {
        op: "update_role_field",
        teamId: "agy-team",
        roleId: "engineer",
        field: "rolePrompt",
        value: "Write focused changes with unit tests.",
      },
    ]);
    expect(setRes.ok).toBe(true);
    if (!setRes.ok) return;
    expect(setRes.value.teams[0]!.roles.find((r) => r.id === "engineer")?.rolePrompt).toBe(
      "Write focused changes with unit tests.",
    );
    expect(setRes.value.diff).toEqual([
      expect.objectContaining({
        scope: "role",
        target: "engineer",
        field: "rolePrompt",
        kind: "updated",
        before: baselinePrompt,
        after: "Write focused changes with unit tests.",
      }),
    ]);
    expect(generateSemanticDiff([team], setRes.value.teams)).toEqual([
      expect.objectContaining({
        scope: "role",
        target: "engineer",
        field: "rolePrompt",
        kind: "updated",
        before: baselinePrompt,
        after: "Write focused changes with unit tests.",
      }),
    ]);

    // Clearing via explicit empty string preserves "" verbatim (never deletes and never backfills a default).
    const clearBlank = applyConfigPatchOps(setRes.value.teams, [
      { op: "update_role_field", teamId: "agy-team", roleId: "engineer", field: "rolePrompt", value: "" },
    ]);
    expect(clearBlank.ok).toBe(true);
    if (!clearBlank.ok) return;
    const blankRole = clearBlank.value.teams[0]!.roles.find((r) => r.id === "engineer")!;
    expect("rolePrompt" in blankRole).toBe(true);
    expect(blankRole.rolePrompt).toBe("");
    expect(clearBlank.value.diff).toEqual([
      expect.objectContaining({
        scope: "role",
        target: "engineer",
        field: "rolePrompt",
        before: "Write focused changes with unit tests.",
        after: "",
      }),
    ]);
    expect(
      TeamTopologySchema.parse(clearBlank.value.teams[0]!).roles.find((r) => r.id === "engineer")?.rolePrompt,
    ).toBe("");

    // Blank whitespace strings are also preserved verbatim rather than cleared/backfilled.
    const whitespace = applyConfigPatchOps(clearBlank.value.teams, [
      { op: "update_role_field", teamId: "agy-team", roleId: "engineer", field: "rolePrompt", value: "   " },
    ]);
    expect(whitespace.ok).toBe(true);
    if (!whitespace.ok) return;
    expect(whitespace.value.teams[0]!.roles.find((r) => r.id === "engineer")?.rolePrompt).toBe("   ");
    expect(whitespace.value.diff).toEqual([
      expect.objectContaining({
        scope: "role",
        target: "engineer",
        field: "rolePrompt",
        before: "",
        after: "   ",
      }),
    ]);

    // Clearing via null deletes rolePrompt from the patched role and records the transition to null;
    // schema parsing then backfills the built-in default prompt for the now-absent field.
    const clearNull = applyConfigPatchOps(setRes.value.teams, [
      { op: "update_role_field", teamId: "agy-team", roleId: "engineer", field: "rolePrompt", value: null },
    ]);
    expect(clearNull.ok).toBe(true);
    if (!clearNull.ok) return;
    const clearedRole = clearNull.value.teams[0]!.roles.find((r) => r.id === "engineer")!;
    expect("rolePrompt" in clearedRole).toBe(true);
    expect(clearedRole.rolePrompt).toBe(DEFAULT_ROLE_PROMPTS.engineer);
    expect(clearNull.value.diff).toEqual([
      expect.objectContaining({
        scope: "role",
        target: "engineer",
        field: "rolePrompt",
        before: "Write focused changes with unit tests.",
        after: null,
      }),
    ]);
    expect(
      TeamTopologySchema.parse(clearNull.value.teams[0]!).roles.find((r) => r.id === "engineer")?.rolePrompt,
    ).toBe(DEFAULT_ROLE_PROMPTS.engineer);
  });

  it("returns ERR_NOT_FOUND for missing targets in applyConfigPatchOps", () => {
    const { team } = makeSharedTeamsFixture();
    const res = applyConfigPatchOps([team], [
      { op: "remove_role", teamId: "agy-team", roleId: "missing" },
    ]);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe("ERR_NOT_FOUND");
  });

  it("builds and applies all 4 flat recipes safely", () => {
    const { team } = makeSharedTeamsFixture();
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

    const cost = buildRecipePatchOps("cost_saver", { teams: [team], providers });
    expect(cost.errors).toEqual([]);
    const costApplied = applyConfigPatchOps([team], cost.ops);
    expect(costApplied.ok).toBe(true);
    if (costApplied.ok) {
      const roles = costApplied.value.teams[0]!.roles;
      expect(roles.find((r) => r.id === "engineer")?.model).toBe("gpt-5-mini");
      expect(roles.find((r) => r.id === "engineer")?.thinking).toBe("low");
      expect(roles.find((r) => r.id === "researcher")?.thinking).toBe("low");
      expect(roles.find((r) => r.id === "debugger")?.thinking).toBe("low");
      expect(roles.find((r) => r.id === "tech-lead")?.thinking).toBe("high");
      expect(roles.find((r) => r.id === "reviewer")?.thinking).toBe("medium");
      expect(roles.find((r) => r.id === "specialist")?.thinking).toBe("xhigh");
    }

    const quality = buildRecipePatchOps("max_quality", { teams: [team], providers });
    expect(quality.errors).toEqual([]);
    const qualityApplied = applyConfigPatchOps([team], quality.ops);
    expect(qualityApplied.ok).toBe(true);
    if (qualityApplied.ok) {
      const out = qualityApplied.value.teams[0]!;
      expect(out.roles.find((r) => r.id === "debugger")?.thinking).toBe("high");
      expect(out.roles.find((r) => r.id === "reviewer")?.thinking).toBe("high");
      expect(out.defaultMode).toBe("contract");
      expect(out.defaultGate).toBe("risk-gate");
    }

    const fast = buildRecipePatchOps("fast_iteration", { teams: [team], providers });
    expect(fast.errors).toEqual([]);
    const fastApplied = applyConfigPatchOps([team], fast.ops);
    expect(fastApplied.ok).toBe(true);
    if (fastApplied.ok) {
      const out = fastApplied.value.teams[0]!;
      expect(out.defaultMode).toBe("team");
      expect(out.defaultGate).toBe("brief-confirm");
      expect(out.roles.find((r) => r.id === "engineer")?.maxConcurrency).toBe(6);
      expect(out.roles.find((r) => r.id === "debugger")?.thinking).toBe("low");
    }

    const hetero = buildRecipePatchOps("enable_hetero_review", { teams: [team], providers });
    expect(hetero.errors).toEqual([]);
    expect(hetero.warnings).toEqual([]);
    const heteroApplied = applyConfigPatchOps([team], hetero.ops);
    expect(heteroApplied.ok).toBe(true);
    if (heteroApplied.ok) {
      const out = heteroApplied.value.teams[0]!;
      expect(out.roles.find((r) => r.id === "reviewer")?.provider).toBe("anthropic");
      expect(out.roles.find((r) => r.id === "reviewer")?.provider).not.toBe(
        out.roles.find((r) => r.id === "engineer")?.provider,
      );
      expect(out.roles.find((r) => r.id === "specialist")?.provider).toBe("anthropic");
    }

    const singleProvider = buildRecipePatchOps("enable_hetero_review", {
      teams: [team],
      providers: [providers[0]!],
    });
    expect(singleProvider.errors).toEqual([]);
    expect(singleProvider.warnings.length).toBeGreaterThan(0);
    const singleApplied = applyConfigPatchOps([team], singleProvider.ops);
    expect(singleApplied.ok).toBe(true);
    if (singleApplied.ok) {
      expect(singleApplied.value.teams[0]!.roles.find((r) => r.id === "reviewer")?.model).toBe(
        "gpt-5-mini",
      );
    }

    const blockedHetero = buildRecipePatchOps("enable_hetero_review", {
      teams: [team],
      providers: [{ id: "openai", ready: true, models: [{ id: "gpt-5" }] }],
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
