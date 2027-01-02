import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_STANDARD_TEAM,
  loadTeamsConfig,
  migrateLegacyOrchestratorDirs,
  resetTeamInListToStandard,
  resetTeamToStandard,
  saveTeamsConfig,
} from "@baton/core";
import {
  addTasksToRun,
  amendTaskInRun,
  applyConfigPatchOps,
  applyReviewVerdict,
  buildInitialTaskPacket,
  buildMemberSystemPrompt,
  buildRunTailInjection,
  buildStaticCaptainSystemPrompt,
  discoverSkills,
  intersectTaskSkills,
  isIgnoredSkillCompanionPath,
  isLegacyUnboundedEnabledRoles,
  isRoleEnabledForRun,
  isRoleSkillMaskEnabled,
  normalizeRoleSkillMask,
  normalizeSkillIds,
  readAuthorizedSkillFile,
  resolveLaunchEnabledRoles,
  resolveModeEnabledRoles,
  resolveRoleAllowedSkills,
  resolveRunVisibleRoles,
  resolveSkillDiscoveryRoots,
  toPublicSkillSummary,
  t,
  type DiscoveredSkill,
  type LegacyDirGitExec,
} from "@baton/core";
import {
  AttemptLeaseSchema,
  NewTaskInputSchema,
  RunStateSchema,
  TaskContractSchema,
  TeamTopologySchema,
  resolveCaptainSkillsForMode,
  resolveSkillMaskEnabled,
  type PromptLanguage,
  type RunMode,
  type RunState,
  type TaskContract,
  type TeamRole,
  type TeamTopology,
} from "@baton/protocol";
import {
  DEFAULT_TEST_TEAM_ROLE,
  DEV_A_REF,
  NOW,
  REVIEWER_REF,
  makeMember,
  makeRunState,
  makeTaskInput,
  makeTeamRole,
  makeTopology,
} from "./fixtures.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function writeText(filePath: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, "utf8");
}

/**
 * Local compatibility helper for the W2 DiscoverSkillsOptions extension.
 * Passing a typed variable avoids excess-property errors on the W1 bridge while
 * matching the extended `{ homeDir, bundledDir, includeBundled }` shape.
 */
type CompatibleDiscoverOptions = NonNullable<
  Parameters<typeof discoverSkills>[0]
> & {
  readonly bundledDir?: string;
  readonly includeBundled?: boolean;
};

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.lstat(target);
    return true;
  } catch {
    return false;
  }
}

async function readText(filePath: string): Promise<string> {
  return fs.readFile(filePath, "utf8");
}

function makeContract(
  overrides: Partial<TaskContract> & Pick<TaskContract, "id" | "kind" | "role">,
): TaskContract {
  const { id, kind, role, ...rest } = overrides;
  return TaskContractSchema.parse({
    id,
    grade: "contract",
    kind,
    title: `Task ${id}`,
    objective: `Objective ${id}`,
    role,
    after: [],
    inScope: ["src/example.ts"],
    outOfScope: [],
    acceptance: ["passes"],
    verifyCommands: [],
    isolation: "worktree",
    maxRepairRounds: 2,
    repairRound: 0,
    contractRevision: 1,
    status: "doing",
    planApprovalRequired: false,
    plan: null,
    activeAttemptId: null,
    leaseEpoch: 0,
    authorAgentRef: null,
    authorRole: null,
    evidence: null,
    verdict: null,
    summary: "",
    failureStreak: 0,
    createdAt: NOW,
    updatedAt: NOW,
    ...rest,
  });
}

function fakeGitExec(
  listStdout: string,
  options: { listExitCode?: number } = {},
): LegacyDirGitExec & {
  calls: Array<{ cwd: string; args: string[] }>;
} {
  const calls: Array<{ cwd: string; args: string[] }> = [];
  return {
    calls,
    async run(cwd: string, args: string[]) {
      calls.push({ cwd, args });
      if (args[0] === "worktree" && args[1] === "list") {
        return {
          exitCode: options.listExitCode ?? 0,
          stdout: listStdout,
          stderr: options.listExitCode ? "fatal: not a git repository" : "",
        };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  };
}

function makeBoundedTopology(): TeamTopology {
  return makeTopology({
    id: "bounded-team",
    name: "bounded-team",
    language: "en",
    roles: [
      makeTeamRole({
        id: "engineer",
        permissions: "write",
        maxConcurrency: 4,
        enabledInModes: ["delegation", "team", "contract"],
      }),
      makeTeamRole({
        id: "reviewer",
        permissions: "read-only",
        allowBash: false,
        maxConcurrency: 1,
        enabledInModes: ["team", "contract"],
        provider: "google",
        model: "gemini-helium",
      }),
      makeTeamRole({
        id: "tech-lead",
        permissions: "write",
        allowBash: true,
        maxConcurrency: 1,
        enabledInModes: ["team", "contract"],
        provider: "openai",
        model: "gpt-5",
      }),
      makeTeamRole({
        id: "specialist",
        permissions: "read-only",
        allowBash: false,
        maxConcurrency: 1,
        enabledInModes: [],
        provider: "antigravity",
        model: "gemini-4-carbon",
        thinking: "xhigh",
      }),
    ],
  });
}

describe("v1.5.0 skills discovery, frontmatter, companion files & root priority", () => {
  it("orders discovery roots as repo/.baton > repo/.agents > configDir global > home/.agents global > bundled and overrides by id", async () => {
    const tmp = await makeTempDir("baton-v150-skills-root-");
    const repo = path.join(tmp, "repo");
    const configDir = path.join(tmp, "config");
    const homeDir = path.join(tmp, "home");

    await writeText(
      path.join(repo, ".baton", "skills", "alpha", "SKILL.md"),
      "---\nname: Baton Alpha\ndescription: From baton root\n---\nBody baton\n",
    );
    await writeText(
      path.join(repo, ".agents", "skills", "alpha", "SKILL.md"),
      "---\nname: Agents Alpha\ndescription: From agents root\n---\nBody agents\n",
    );
    await writeText(
      path.join(configDir, "skills", "alpha", "SKILL.md"),
      "---\nname: Global Alpha\ndescription: From global root\n---\nBody global\n",
    );
    await writeText(
      path.join(repo, ".agents", "skills", "beta", "SKILL.md"),
      "---\nname: Agents Beta\ndescription: Agents beta desc\n---\nBody beta\n",
    );
    await writeText(
      path.join(configDir, "skills", "beta", "SKILL.md"),
      "---\nname: Global Beta\ndescription: Global beta desc\n---\nBody beta\n",
    );
    await writeText(
      path.join(configDir, "skills", "gamma", "SKILL.md"),
      "# Gamma heading\n\nGamma body\n",
    );

    const rootOptions: CompatibleDiscoverOptions = {
      repoRoot: repo,
      configDir,
      homeDir,
      env: {},
    };
    const roots = resolveSkillDiscoveryRoots(rootOptions);
    const nonBundledRoots = roots.filter((root) => root.scope !== "bundled");
    expect(nonBundledRoots).toEqual([
      { rootPath: path.resolve(repo, ".baton", "skills"), scope: "repo" },
      { rootPath: path.resolve(repo, ".agents", "skills"), scope: "repo" },
      { rootPath: path.resolve(configDir, "skills"), scope: "global" },
      {
        rootPath: path.resolve(homeDir, ".agents", "skills"),
        scope: "global",
      },
    ]);
    const bundledRoots = roots.slice(nonBundledRoots.length);
    expect(bundledRoots.length).toBeGreaterThanOrEqual(1);
    expect(
      bundledRoots.every((root) => root.scope === "bundled"),
    ).toBe(true);

    const discoverOptions: CompatibleDiscoverOptions = {
      repoRoot: repo,
      configDir,
      homeDir,
      env: {},
      includeBundled: false,
    };
    const skills = await discoverSkills(discoverOptions);
    expect(skills.map((skill) => skill.id)).toEqual(["alpha", "beta", "gamma"]);

    const alpha = skills.find((skill) => skill.id === "alpha")!;
    expect(alpha.scope).toBe("repo");
    expect(alpha.name).toBe("Baton Alpha");
    expect(alpha.description).toBe("From baton root");

    const beta = skills.find((skill) => skill.id === "beta")!;
    expect(beta.scope).toBe("repo");
    expect(beta.name).toBe("Agents Beta");
    expect(beta.description).toBe("Agents beta desc");

    const gamma = skills.find((skill) => skill.id === "gamma")!;
    expect(gamma.scope).toBe("global");
    expect(gamma.name).toBe("gamma");
    expect(gamma.description).toBe("Gamma heading");
  });

  it("parses unquoted multi-line frontmatter and enumerates companion files while ignoring hidden/sensitive/symlinks", async () => {
    const tmp = await makeTempDir("baton-v150-skills-files-");
    const repo = path.join(tmp, "repo");
    const configDir = path.join(tmp, "config");
    const homeDir = path.join(tmp, "home");
    const skillDir = path.join(repo, ".baton", "skills", "enriched");
    const outsideDir = path.join(tmp, "outside");
    const outsideFile = path.join(outsideDir, "escape.txt");

    await writeText(outsideFile, "outside secret");
    await writeText(
      path.join(skillDir, "SKILL.md"),
      [
        "---",
        'name: "Enriched Skill"',
        "description: >",
        "  Multi line",
        "  description here",
        "---",
        "",
        "Body line",
      ].join("\n"),
    );
    await writeText(path.join(skillDir, "guide.md"), "guide");
    await writeText(path.join(skillDir, "scripts", "run.sh"), "echo ok");
    await writeText(path.join(skillDir, "nested", "deep", "info.txt"), "info");
    // Hidden / sensitive files must be ignored.
    await writeText(path.join(skillDir, ".env"), "SECRET=1");
    await writeText(path.join(skillDir, ".env.local"), "SECRET=2");
    await writeText(path.join(skillDir, ".hidden", "note.md"), "hidden");
    await writeText(path.join(skillDir, "secret.key"), "key");
    await writeText(path.join(skillDir, "certs", "server.pem"), "pem");
    await writeText(path.join(skillDir, "id_rsa"), "rsa");
    await writeText(path.join(skillDir, "credentials.json"), "{}");
    await writeText(path.join(skillDir, "scripts", ".env"), "SECRET=3");
    // Symlinks must be ignored.
    await fs.symlink(outsideFile, path.join(skillDir, "link.md"));
    await fs.symlink(outsideDir, path.join(skillDir, "linked-dir"));

    await writeText(
      path.join(repo, ".baton", "skills", "fallback", "SKILL.md"),
      "# Fallback Heading\n\nBody details\n",
    );
    // Ignored skill candidates: missing entry, hidden id, symlinked dir and symlinked entry file.
    await writeText(path.join(repo, ".baton", "skills", "no-entry", "README.md"), "x");
    await writeText(path.join(repo, ".baton", "skills", ".dot-skill", "SKILL.md"), "dot");
    const realSkillDir = path.join(tmp, "real-skill");
    await writeText(path.join(realSkillDir, "SKILL.md"), "---\nname: Linked\n---\n");
    await fs.symlink(realSkillDir, path.join(repo, ".baton", "skills", "linked-skill"));
    // SKILL.md itself being a symlink must be ignored.
    await fs.mkdir(path.join(repo, ".baton", "skills", "linked-entry"), { recursive: true });
    await fs.symlink(outsideFile, path.join(repo, ".baton", "skills", "linked-entry", "SKILL.md"));

    const discoverOptions: CompatibleDiscoverOptions = {
      repoRoot: repo,
      configDir,
      homeDir,
      env: {},
      includeBundled: false,
    };
    const skills = await discoverSkills(discoverOptions);
    expect(skills.map((skill) => skill.id)).toEqual(["enriched", "fallback"]);

    const enriched = skills.find((skill) => skill.id === "enriched")!;
    expect(enriched.name).toBe("Enriched Skill");
    expect(enriched.description).toBe("Multi line description here");
    expect(enriched.files).toEqual([
      "guide.md",
      "nested/deep/info.txt",
      "scripts/run.sh",
    ]);
    for (const ignored of [
      ".env",
      ".env.local",
      ".hidden/note.md",
      "secret.key",
      "certs/server.pem",
      "id_rsa",
      "credentials.json",
      "scripts/.env",
    ]) {
      expect(isIgnoredSkillCompanionPath(ignored)).toBe(true);
      expect(enriched.files).not.toContain(ignored);
    }
    // Symlinks are excluded by the enumerator even when their names are benign.
    for (const symlinkIgnored of ["link.md", "linked-dir"]) {
      expect(enriched.files).not.toContain(symlinkIgnored);
    }
    expect(isIgnoredSkillCompanionPath("SKILL.md")).toBe(true);
    expect(isIgnoredSkillCompanionPath("scripts/run.sh")).toBe(false);

    // Public summary strips host paths.
    const publicSummary = toPublicSkillSummary(enriched);
    expect(publicSummary).toEqual({
      id: "enriched",
      name: "Enriched Skill",
      description: "Multi line description here",
      scope: "repo",
      files: ["guide.md", "nested/deep/info.txt", "scripts/run.sh"],
    });
    expect(Object.keys(publicSummary)).not.toContain("dirPath");
    expect(Object.keys(publicSummary)).not.toContain("skillFilePath");
    expect(JSON.stringify(publicSummary)).not.toContain(tmp);

    const fallback = skills.find((skill) => skill.id === "fallback")!;
    expect(fallback.name).toBe("fallback");
    expect(fallback.description).toBe("Fallback Heading");
    expect(fallback.files).toEqual([]);
  });
});

describe("v1.5.0 readAuthorizedSkillFile sandbox & allowlist", () => {
  async function setupSandbox(): Promise<{
    tmp: string;
    skills: DiscoveredSkill[];
    outsideFile: string;
  }> {
    const tmp = await makeTempDir("baton-v150-skill-sandbox-");
    const repo = path.join(tmp, "repo");
    const configDir = path.join(tmp, "config");
    const homeDir = path.join(tmp, "home");
    const skillDir = path.join(repo, ".baton", "skills", "enriched");
    const outsideDir = path.join(tmp, "outside");
    const outsideFile = path.join(outsideDir, "escape.txt");
    await writeText(outsideFile, "outside secret payload");
    await writeText(path.join(outsideDir, "secret.txt"), "secret");
    await writeText(
      path.join(skillDir, "SKILL.md"),
      "---\nname: Enriched Skill\ndescription: Enriched desc\n---\n\n# Instructions\nUse carefully.\n",
    );
    await writeText(path.join(skillDir, "guide.md"), "companion guide");
    await fs.mkdir(path.join(skillDir, "nested"), { recursive: true });
    await fs.symlink(outsideFile, path.join(skillDir, "escape-link.md"));
    await fs.symlink(outsideDir, path.join(skillDir, "linked-dir"));
    const discoverOptions: CompatibleDiscoverOptions = {
      repoRoot: repo,
      configDir,
      homeDir,
      env: {},
      includeBundled: false,
    };
    const skills = await discoverSkills(discoverOptions);
    return { tmp, skills, outsideFile };
  }

  it("reads authorized SKILL.md and allowlisted companion files, honoring maxBytes truncation", async () => {
    const { skills } = await setupSandbox();
    const skill = skills.find((entry) => entry.id === "enriched")!;

    const root = await readAuthorizedSkillFile({
      id: "enriched",
      allowedSkills: ["enriched"],
      discoveredSkills: skills,
    });
    expect(root.ok).toBe(true);
    if (!root.ok) return;
    expect(root.value.id).toBe("enriched");
    expect(root.value.name).toBe("Enriched Skill");
    expect(root.value.scope).toBe("repo");
    expect(root.value.file).toBe("SKILL.md");
    expect(root.value.content).toContain("Use carefully.");
    expect(root.value.bytes).toBe(Buffer.byteLength(root.value.content, "utf8"));
    expect(root.value.truncated).toBe(false);

    const companion = await readAuthorizedSkillFile({
      id: "enriched",
      file: "guide.md",
      allowedSkills: ["enriched"],
      discoveredSkills: skills,
    });
    expect(companion.ok).toBe(true);
    if (companion.ok) {
      expect(companion.value.file).toBe("guide.md");
      expect(companion.value.content).toBe("companion guide");
      expect(companion.value.truncated).toBe(false);
    }

    const bounded = await readAuthorizedSkillFile({
      id: "enriched",
      allowedSkills: ["enriched"],
      discoveredSkills: skills,
      maxBytes: 8,
    });
    expect(bounded.ok).toBe(true);
    if (bounded.ok) {
      expect(bounded.value.truncated).toBe(true);
      expect(bounded.value.content.length).toBeLessThanOrEqual(8);
      expect(bounded.value.bytes).toBe(
        Buffer.byteLength(bounded.value.content, "utf8"),
      );
    }
    expect(skill.dirPath.length).toBeGreaterThan(0);
  });

  it("rejects unauthorized skills with ERR_SKILL_MASKED (zero mounted = deny all)", async () => {
    const { skills } = await setupSandbox();

    const empty = await readAuthorizedSkillFile({
      id: "enriched",
      allowedSkills: [],
      discoveredSkills: skills,
    });
    expect(empty.ok).toBe(false);
    if (!empty.ok) {
      expect(empty.error.code).toBe("ERR_SKILL_MASKED");
      expect(empty.error.message).toBe(
        "Requested skill is not authorized for this role/task",
      );
      expect(empty.error.details).toEqual({ authorizedCount: 0 });
    }

    const other = await readAuthorizedSkillFile({
      id: "enriched",
      allowedSkills: ["different"],
      discoveredSkills: skills,
    });
    expect(other.ok).toBe(false);
    if (!other.ok) {
      expect(other.error.code).toBe("ERR_SKILL_MASKED");
      expect(other.error.details).toEqual({ authorizedCount: 1 });
      expect(JSON.stringify(other.error)).not.toContain("different");
    }

    const blank = await readAuthorizedSkillFile({
      id: "   ",
      allowedSkills: ["enriched"],
      discoveredSkills: skills,
    });
    expect(blank.ok).toBe(false);
    if (!blank.ok) expect(blank.error.code).toBe("ERR_SKILL_MASKED");
  });

  it("blocks traversal, absolute paths, NUL bytes, hidden/sensitive files and symlink escapes", async () => {
    const { skills } = await setupSandbox();

    const cases: Array<{
      file: string;
      code: string;
      message: string;
    }> = [
      {
        file: "../outside/escape.txt",
        code: "ERR_PERMISSION_DENIED",
        message: "Skill file path must not contain traversal segments",
      },
      {
        file: "nested/../../outside/secret.txt",
        code: "ERR_PERMISSION_DENIED",
        message: "Skill file path must not contain traversal segments",
      },
      {
        file: "/etc/passwd",
        code: "ERR_PERMISSION_DENIED",
        message: "Skill file path must be relative to the skill directory",
      },
      {
        file: "C:/secret.txt",
        code: "ERR_PERMISSION_DENIED",
        message: "Skill file path must be relative to the skill directory",
      },
      {
        file: "guide.md\u0000x",
        code: "ERR_PERMISSION_DENIED",
        message: "Skill file path contains illegal NUL byte",
      },
      {
        file: ".env",
        code: "ERR_PERMISSION_DENIED",
        message: "Requested skill file is hidden or sensitive and cannot be read",
      },
      {
        file: "secret.key",
        code: "ERR_PERMISSION_DENIED",
        message: "Requested skill file is hidden or sensitive and cannot be read",
      },
      {
        file: "certs/server.pem",
        code: "ERR_PERMISSION_DENIED",
        message: "Requested skill file is hidden or sensitive and cannot be read",
      },
      {
        file: "id_rsa",
        code: "ERR_PERMISSION_DENIED",
        message: "Requested skill file is hidden or sensitive and cannot be read",
      },
      {
        file: "escape-link.md",
        code: "ERR_PERMISSION_DENIED",
        message: "Skill file target must not be a symbolic link",
      },
      {
        file: "linked-dir/escape.txt",
        code: "ERR_PERMISSION_DENIED",
        message: "Skill file path escapes the authorized skill directory",
      },
      {
        file: "nested",
        code: "ERR_PERMISSION_DENIED",
        message: "Requested skill path is not a regular file",
      },
    ];

    for (const testCase of cases) {
      const res = await readAuthorizedSkillFile({
        id: "enriched",
        file: testCase.file,
        allowedSkills: ["enriched"],
        discoveredSkills: skills,
      });
      expect(res.ok, `expected failure for ${JSON.stringify(testCase.file)}`).toBe(false);
      if (!res.ok) {
        expect(res.error.code).toBe(testCase.code);
        expect(res.error.message).toBe(testCase.message);
      }
    }

    // Hidden/sensitive errors must not echo the requested target name.
    const sensitive = await readAuthorizedSkillFile({
      id: "enriched",
      file: ".env",
      allowedSkills: ["enriched"],
      discoveredSkills: skills,
    });
    if (!sensitive.ok) {
      expect(JSON.stringify(sensitive.error)).not.toContain(".env");
      expect(sensitive.error.details).toEqual({ reason: "path_not_permitted" });
    }
  });

  it("returns redacted ERR_NOT_FOUND for missing allowed skills/files and never leaks host paths", async () => {
    const { tmp, skills } = await setupSandbox();

    const missingFile = await readAuthorizedSkillFile({
      id: "enriched",
      file: "does-not-exist.md",
      allowedSkills: ["enriched"],
      discoveredSkills: skills,
    });
    expect(missingFile.ok).toBe(false);
    if (!missingFile.ok) {
      expect(missingFile.error.code).toBe("ERR_NOT_FOUND");
      expect(missingFile.error.message).toBe(
        'Authorized skill "enriched" was not found or its requested file could not be read',
      );
      expect(missingFile.error.details).toEqual({ id: "enriched" });
      expect(JSON.stringify(missingFile.error)).not.toContain(tmp);
    }

    const missingSkill = await readAuthorizedSkillFile({
      id: "ghost",
      allowedSkills: ["ghost"],
      discoveredSkills: skills,
    });
    expect(missingSkill.ok).toBe(false);
    if (!missingSkill.ok) {
      expect(missingSkill.error.code).toBe("ERR_NOT_FOUND");
      expect(missingSkill.error.message).toBe(
        'Authorized skill "ghost" file "SKILL.md" was not found or could not be read',
      );
      expect(missingSkill.error.details).toEqual({ id: "ghost", file: "SKILL.md" });
    }
  });

  it("supports discovery through discoverOptions when pre-discovered skills are omitted", async () => {
    const tmp = await makeTempDir("baton-v150-skill-discover-options-");
    const repo = path.join(tmp, "repo");
    const configDir = path.join(tmp, "config");
    const homeDir = path.join(tmp, "home");
    await writeText(
      path.join(repo, ".baton", "skills", "only", "SKILL.md"),
      "---\nname: Only\n---\nContent\n",
    );
    const discoverOptions: CompatibleDiscoverOptions = {
      repoRoot: repo,
      configDir,
      homeDir,
      env: {},
      includeBundled: false,
    };
    const res = await readAuthorizedSkillFile({
      id: "only",
      allowedSkills: ["only"],
      discoverOptions,
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.value.content).toContain("Content");
  });
});

describe("v1.5.0 skills mask resolution helpers", () => {
  it("normalizes skill ids and treats undefined/empty as zero mounted", () => {
    expect(normalizeSkillIds(undefined)).toEqual([]);
    expect(normalizeSkillIds([])).toEqual([]);
    expect(normalizeSkillIds([" zeta ", "alpha", "zeta", " ", ""])).toEqual([
      "alpha",
      "zeta",
    ]);
  });

  it("normalizes role skill masks with topology seeding and deterministic ordering", () => {
    const topology = makeTopology({
      roles: [
        makeTeamRole({ id: "engineer", enabledSkills: [" b ", "a"] }),
        makeTeamRole({ id: "reviewer", enabledSkills: [] }),
      ],
    });
    const mask = normalizeRoleSkillMask(
      {
        "engineer-1": ["z"],
        specialist: ["s2", "s1"],
        ["__proto__"]: ["bad"],
      } as Record<string, string[]>,
      topology,
    );
    expect(Object.keys(mask)).toEqual(["captain", "engineer", "reviewer", "specialist"]);
    expect(mask.captain).toEqual([]);
    expect(mask.engineer).toEqual(["z"]);
    expect(mask.reviewer).toEqual([]);
    expect(mask.specialist).toEqual(["s1", "s2"]);
    expect(Object.prototype.hasOwnProperty.call(mask, "__proto__")).toBe(false);

    // Without topology, unset roles are absent — never implicitly allow-all.
    expect(normalizeRoleSkillMask(undefined)).toEqual({});
    expect(normalizeRoleSkillMask({ engineer: [] })).toEqual({ engineer: [] });
  });

  it("resolves precedence exact role > role family > roleSpec > topology > empty", () => {
    const topology = makeTopology({
      roles: [
        makeTeamRole({ id: "engineer", enabledSkills: ["topology-skill"] }),
        makeTeamRole({ id: "reviewer", enabledSkills: [] }),
      ],
    });
    const roleSpec = makeTeamRole({ id: "engineer", enabledSkills: ["spec-skill"] });

    expect(
      resolveRoleAllowedSkills({
        role: "engineer-1",
        roleSkillMask: { "engineer-1": ["exact"], engineer: ["family"] },
        topology,
        roleSpec,
      }),
    ).toEqual(["exact"]);
    expect(
      resolveRoleAllowedSkills({
        role: "engineer-1",
        roleSkillMask: { engineer: ["family"] },
        topology,
        roleSpec,
      }),
    ).toEqual(["family"]);
    expect(
      resolveRoleAllowedSkills({
        role: "engineer-1",
        roleSkillMask: { "engineer-1": [] },
        topology,
        roleSpec,
      }),
    ).toEqual([]);
    expect(resolveRoleAllowedSkills({ role: "engineer-1", topology, roleSpec })).toEqual([
      "spec-skill",
    ]);
    expect(resolveRoleAllowedSkills({ role: "engineer-1", topology })).toEqual([
      "topology-skill",
    ]);
    expect(resolveRoleAllowedSkills({ role: "reviewer", topology })).toEqual([]);
    expect(resolveRoleAllowedSkills({ role: "unknown", topology })).toEqual([]);
    expect(resolveRoleAllowedSkills({ role: "__proto__", topology })).toEqual([]);
  });

  it("intersectTaskSkills can only narrow and never expand", () => {
    const allowed = ["alpha", "beta", "gamma"];
    expect(intersectTaskSkills(allowed, undefined)).toEqual(allowed);
    expect(intersectTaskSkills(allowed, [])).toEqual([]);
    expect(intersectTaskSkills(allowed, ["gamma", "alpha"])).toEqual([
      "alpha",
      "gamma",
    ]);
    expect(intersectTaskSkills(allowed, ["not-allowed"])).toEqual([]);
    expect(intersectTaskSkills(allowed, ["not-allowed", "beta"])).toEqual(["beta"]);
    expect(intersectTaskSkills([], undefined)).toEqual([]);
    expect(intersectTaskSkills([], ["alpha"])).toEqual([]);
  });
});

describe("v1.5.0 member & Conductor prompts", () => {
  const roleSpec = makeTeamRole({ id: "engineer" });
  const summary = (
    id: string,
    description: string,
    files: string[] = [],
  ) => ({ id, name: id, description, scope: "repo" as const, files });

  it("freezes member Turn 0 skill index in deterministic id order and emits nothing for empty lists", () => {
    const zeta = summary("zeta", "Zeta description", ["z-guide.md"]);
    const alpha = summary("alpha", "Alpha description");

    const promptForward = buildMemberSystemPrompt(
      "engineer",
      roleSpec,
      "Implement slices.",
      "en",
      "standard-team",
      [zeta, alpha],
    );
    const promptReverse = buildMemberSystemPrompt(
      "engineer",
      roleSpec,
      "Implement slices.",
      "en",
      "standard-team",
      [alpha, zeta],
    );
    expect(promptForward).toBe(promptReverse);
    expect(promptForward).toContain("### Authorized skill index");
    const alphaIndex = promptForward.indexOf("- alpha: Alpha description");
    const zetaIndex = promptForward.indexOf("- zeta: Zeta description");
    expect(alphaIndex).toBeGreaterThan(-1);
    expect(zetaIndex).toBeGreaterThan(alphaIndex);
    expect(promptForward).toContain("- zeta: Zeta description (files: z-guide.md)");
    expect(promptForward).not.toContain("z-guide.md,");
    expect(promptForward).not.toContain("dirPath");

    const promptZh = buildMemberSystemPrompt(
      "engineer",
      roleSpec,
      "实现切片。",
      "zh" as PromptLanguage,
      "standard-team",
      [zeta, alpha],
    );
    expect(promptZh).toContain("### 已授权技能索引");
    expect(promptZh.indexOf("- alpha：Alpha description")).toBeLessThan(
      promptZh.indexOf("- zeta：Zeta description"),
    );
    expect(promptZh).toContain("（辅助文件：z-guide.md）");

    const emptyEn = buildMemberSystemPrompt(
      "engineer",
      roleSpec,
      "Implement slices.",
      "en",
      "standard-team",
      [],
    );
    const unsetEn = buildMemberSystemPrompt(
      "engineer",
      roleSpec,
      "Implement slices.",
      "en",
      "standard-team",
    );
    expect(emptyEn).toBe(unsetEn);
    expect(emptyEn).not.toContain("Authorized skill index");
    expect(emptyEn).not.toContain("### Authorized skill index");
    // Static reporting instruction exists, but no skill section/line is emitted.
    expect(emptyEn).not.toContain("（辅助文件：");

    const emptyZh = buildMemberSystemPrompt(
      "engineer",
      roleSpec,
      "实现切片。",
      "zh" as PromptLanguage,
      "standard-team",
      [],
    );
    expect(emptyZh).not.toContain("### 已授权技能索引");
    expect(emptyZh).not.toContain("- enriched：");
    expect(emptyZh).not.toContain("（辅助文件：");
  });

  it("includes sorted skillsHint in initial task packet only when task.skills is non-empty", () => {
    const lease = AttemptLeaseSchema.parse({
      attemptId: "att-1",
      taskId: "impl-1",
      role: "engineer",
      agentRef: DEV_A_REF,
      leaseEpoch: 1,
      contractRevision: 1,
      baseCommit: null,
      worktreePath: "/tmp/wt",
      branchName: null,
      status: "active",
      startedAt: NOW,
      lastActivityAt: NOW,
    });
    const taskWithSkills = makeContract({
      id: "impl-1",
      kind: "implementation",
      role: "engineer",
      skills: ["zeta", "alpha"],
    });
    const packet = buildInitialTaskPacket(taskWithSkills, lease, [], "en");
    expect(packet).toContain("This task assigns skills: alpha, zeta");

    const taskWithout = makeContract({
      id: "impl-1",
      kind: "implementation",
      role: "engineer",
    });
    const packetWithout = buildInitialTaskPacket(taskWithout, lease, [], "en");
    expect(packetWithout).not.toContain("This task assigns skills");
  });

  it("keeps the static Conductor prefix free of dynamic skill directories and run state", () => {
    const catalog = [
      { name: "standard-team", description: "Standard team" },
      { name: "hybrid-team", description: "Hybrid team" },
    ];
    const staticEn = buildStaticCaptainSystemPrompt(catalog, "en");
    const staticEnReversed = buildStaticCaptainSystemPrompt(
      [...catalog].reverse(),
      "en",
    );
    expect(staticEn).toBe(staticEnReversed);
    expect(staticEn).toContain("You are the Conductor of an Orchestrator run");
    expect(staticEn).not.toContain(".baton/skills");
    expect(staticEn).not.toContain(".agents/skills");
    expect(staticEn).not.toContain("authorized skills");
    expect(staticEn).not.toContain("alpha");

    const staticZh = buildStaticCaptainSystemPrompt(catalog, "zh" as PromptLanguage);
    expect(staticZh).toContain("指挥（Conductor）");
    expect(staticZh).not.toContain(".baton/skills");
    expect(staticZh).not.toContain("已授权技能");

    const topology = makeBoundedTopology();
    const state = makeRunState({
      mode: "team",
      language: "en",
      enabledRoles: ["engineer"],
      enabledRolesBounded: true,
      roleSkillMask: { engineer: ["beta", "alpha"] },
      teamTopology: topology,
    });
    const tail = buildRunTailInjection(state, topology);
    expect(tail).toContain("- Role engineer:");
    expect(tail).toMatch(/skills:\s*\[alpha, beta\]/);
    expect(staticEn).not.toContain("alpha, beta");

    const stateNone = makeRunState({
      mode: "team",
      language: "en",
      enabledRoles: ["engineer"],
      enabledRolesBounded: true,
      roleSkillMask: { engineer: [] },
      teamTopology: topology,
    });
    const tailNone = buildRunTailInjection(stateNone, topology);
    expect(tailNone).toMatch(/skills:\s*\[\]/);
  });
});

describe("v1.5.0 bounded enabledRoles consistency across mode.ts, dag.ts and captain.ts", () => {
  const topology = makeBoundedTopology();

  function stateFor(
    enabledRoles: string[],
    enabledRolesBounded: boolean | undefined,
  ): RunState {
    return makeRunState({
      mode: "team",
      gate: "risk-gate",
      language: "en",
      enabledRoles,
      ...(enabledRolesBounded !== undefined ? { enabledRolesBounded } : {}),
      teamTopology: topology,
      members: { reviewer: makeMember("reviewer", REVIEWER_REF) },
    });
  }

  function runRereview(
    enabledRoles: string[],
    enabledRolesBounded: boolean | undefined,
  ): { ok: boolean; roles: Array<string | undefined>; result?: ReturnType<typeof applyReviewVerdict> } {
    const reviewed = makeContract({
      id: "impl-1",
      kind: "implementation",
      role: "engineer",
      authorRole: "engineer",
      reviewQuorum: 2,
      status: "doing",
    });
    const review = makeContract({
      id: "review-1",
      kind: "review",
      role: "reviewer",
      reviewedTaskId: "impl-1",
      status: "doing",
    });
    const base = stateFor(enabledRoles, enabledRolesBounded);
    const state = RunStateSchema.parse({
      ...base,
      tasks: { "impl-1": reviewed, "review-1": review },
    });
    const verdict = {
      verdict: "needs_revision" as const,
      verdictStartTreeHash: null,
      reviewerRef: REVIEWER_REF,
      reviewerRole: "reviewer",
      findings: [],
      summary: "Needs revision",
      submittedAt: NOW,
    };
    const result = applyReviewVerdict(state, "review-1", verdict, NOW);
    if (!result.ok) return { ok: false, roles: [], result };
    const ids = result.value.spawnedRereviewIds ?? [];
    const roles = ids.map((id) => result.value.state.tasks[id]?.role);
    return { ok: true, roles, result };
  }

  it("specialist-only bounded mask: opted-in specialist is visible in mode, captain and dag", () => {
    const state = stateFor(["specialist"], true);

    expect(isLegacyUnboundedEnabledRoles(state)).toBe(false);
    expect(resolveRunVisibleRoles(state, topology).map((role) => role.id)).toEqual([
      "specialist",
    ]);
    expect(isRoleEnabledForRun(state, "specialist")).toBe(true);
    expect(isRoleEnabledForRun(state, "specialist-1")).toBe(true);
    expect(isRoleEnabledForRun(state, "reviewer")).toBe(false);
    expect(isRoleEnabledForRun(state, "engineer")).toBe(false);

    // Launch-time explicit mask preserves opted-in optional roles (not filtered by enabledInModes).
    expect(resolveModeEnabledRoles(topology, "team")).not.toContain("specialist");
    const launch = resolveLaunchEnabledRoles(topology, "team", ["specialist"]);
    expect(launch.ok).toBe(true);
    if (launch.ok) expect(launch.value).toEqual(["specialist"]);

    const tail = buildRunTailInjection(state, topology);
    expect(tail).toContain("- Role specialist:");
    expect(tail).not.toContain("- Role reviewer:");
    expect(tail).not.toContain("- Role engineer:");

    const dag = runRereview(["specialist"], true);
    expect(dag.ok).toBe(true);
    expect(dag.roles).toEqual(["reviewer", "specialist"]);
  });

  it("legacy unbounded snapshot: empty enabledRoles without enabledRolesBounded falls back to enabledInModes", () => {
    const state = stateFor([], undefined);

    expect(isLegacyUnboundedEnabledRoles(state)).toBe(true);
    const visible = resolveRunVisibleRoles(state, topology).map((role) => role.id);
    expect(visible).toEqual(["engineer", "reviewer", "tech-lead"]);
    expect(visible).not.toContain("specialist");
    expect(isRoleEnabledForRun(state, "reviewer")).toBe(true);
    // Legacy unbounded allows any non-L0 role at the predicate level; visibility still applies enabledInModes.
    expect(isRoleEnabledForRun(state, "specialist")).toBe(true);

    const tail = buildRunTailInjection(state, topology);
    expect(tail).toContain("- Role reviewer:");
    expect(tail).toContain("- Role engineer:");
    expect(tail).toContain("- Role tech-lead:");
    expect(tail).not.toContain("- Role specialist:");

    const dag = runRereview([], undefined);
    expect(dag.ok).toBe(true);
    expect(dag.roles).toEqual(["reviewer", "tech-lead"]);
  });

  it("bounded empty mask fails closed in mode, captain and dag (never reuses legacy fail-open)", () => {
    const state = stateFor([], true);

    expect(isLegacyUnboundedEnabledRoles(state)).toBe(false);
    expect(resolveRunVisibleRoles(state, topology)).toEqual([]);
    expect(isRoleEnabledForRun(state, "reviewer")).toBe(false);
    expect(isRoleEnabledForRun(state, "specialist")).toBe(false);
    expect(isRoleEnabledForRun(state, "engineer")).toBe(false);

    // Explicit empty launch list is rejected in non-L0 modes.
    const emptyLaunch = resolveLaunchEnabledRoles(topology, "team", []);
    expect(emptyLaunch.ok).toBe(false);
    if (!emptyLaunch.ok) {
      expect(emptyLaunch.error.code).toBe("ERR_CONTRACT_VIOLATION");
      expect(emptyLaunch.error.message).toBe(
        'Launch enabledRoles must contain at least one role in mode "team"',
      );
    }
    // L0 (none) rejects non-empty list and freezes [].
    const noneLaunch = resolveLaunchEnabledRoles(topology, "none", ["reviewer"]);
    expect(noneLaunch.ok).toBe(false);
    if (!noneLaunch.ok) {
      expect(noneLaunch.error.code).toBe("ERR_CONTRACT_VIOLATION");
    }
    const noneOk = resolveLaunchEnabledRoles(topology, "none", []);
    expect(noneOk.ok).toBe(true);
    if (noneOk.ok) expect(noneOk.value).toEqual([]);

    const tail = buildRunTailInjection(state, topology);
    expect(tail).toContain("(topology declares no roles enabled for the current mode)");
    expect(tail).not.toContain("- Role reviewer:");
    expect(tail).not.toContain("- Role specialist:");

    const dag = runRereview([], true);
    expect(dag.ok).toBe(true);
    // Bounded-empty must not add specialist/tech-lead via either flat or legacy fallback.
    const definedRoles = dag.roles.filter((role): role is string => Boolean(role));
    expect(definedRoles).toEqual(["reviewer"]);
    expect(definedRoles).not.toContain("specialist");
    expect(definedRoles).not.toContain("tech-lead");
  });

  it("dag.ts normalizes task.skills on add and amend without expanding from undefined/empty", () => {
    const state = makeRunState({
      mode: "contract",
      language: "en",
      enabledRoles: ["engineer"],
      enabledRolesBounded: true,
      teamTopology: topology,
      members: { "engineer-1": makeMember("engineer-1", DEV_A_REF) },
    });
    const inputWithSkills = makeTaskInput({
      title: "Skill normalized task",
      role: "engineer-1",
      skills: [" zeta ", "alpha", "zeta", " "],
    });
    const inputEmpty = makeTaskInput({
      title: "Explicit empty skills",
      role: "engineer-1",
      skills: [],
    });
    const inputUnset = makeTaskInput({
      title: "No skills field",
      role: "engineer-1",
    });

    const added = addTasksToRun(
      state,
      [
        NewTaskInputSchema.parse(inputWithSkills),
        NewTaskInputSchema.parse(inputEmpty),
        NewTaskInputSchema.parse(inputUnset),
      ],
      NOW,
    );
    expect(added.ok).toBe(true);
    if (!added.ok) return;
    const tasks = added.value.state.tasks;
    const normalized = Object.values(tasks).find(
      (task) => task.title === "Skill normalized task",
    )!;
    expect(normalized.skills).toEqual(["alpha", "zeta"]);
    const explicitEmpty = Object.values(tasks).find(
      (task) => task.title === "Explicit empty skills",
    )!;
    expect(explicitEmpty.skills).toEqual([]);
    const unset = Object.values(tasks).find(
      (task) => task.title === "No skills field",
    )!;
    expect(unset.skills).toBeUndefined();

    const amended = amendTaskInRun(
      added.value.state,
      {
        runId: added.value.state.runId,
        taskId: normalized.id,
        skills: ["beta", " alpha "],
      },
      NOW + 1,
    );
    expect(amended.ok).toBe(true);
    if (amended.ok) {
      expect(amended.value.task.skills).toEqual(["alpha", "beta"]);
    }
    const amendedClear = amendTaskInRun(
      added.value.state,
      { runId: added.value.state.runId, taskId: normalized.id, skills: [] },
      NOW + 2,
    );
    expect(amendedClear.ok).toBe(true);
    if (amendedClear.ok) {
      expect(amendedClear.value.task.skills).toEqual([]);
    }
    const amendedPreserve = amendTaskInRun(
      added.value.state,
      {
        runId: added.value.state.runId,
        taskId: normalized.id,
        objective: "Objective without skills patch",
      },
      NOW + 3,
    );
    expect(amendedPreserve.ok).toBe(true);
    if (amendedPreserve.ok) {
      expect(amendedPreserve.value.task.skills).toEqual(["alpha", "zeta"]);
    }
  });
});

describe("v1.5.0 legacy .orchestrator -> .baton migration (isolated temp dirs)", () => {
  it("scenario 1: pure legacy dirs fully migrate and old directories are removed", async () => {
    const tmp = await makeTempDir("baton-v150-migrate-pure-");
    const home = path.join(tmp, "home");
    const repo = path.join(tmp, "repo");

    await writeText(
      path.join(home, ".config", "orchestrator", "teams.json"),
      JSON.stringify({ teams: [{ id: "legacy" }] }),
    );
    await writeText(
      path.join(home, ".local", "share", "orchestrator", "cache-a", "data.txt"),
      "legacy data",
    );
    await writeText(
      path.join(repo, ".orchestrator", "teams", "dev.yaml"),
      "id: dev-team\n",
    );
    await writeText(
      path.join(repo, ".orchestrator", "verify.yaml"),
      "commands:\n  - echo legacy\n",
    );
    await writeText(
      path.join(repo, ".orchestrator", "runs", "run-1", "state.json"),
      '{"runId":"run-1"}\n',
    );
    await writeText(
      path.join(repo, ".orchestrator", "cache", "cargo-target", "out.txt"),
      "cached\n",
    );
    await writeText(
      path.join(repo, ".orchestrator", "skills", "alpha", "SKILL.md"),
      "---\nname: Alpha\n---\nAlpha body\n",
    );
    await writeText(
      path.join(repo, ".orchestrator", "wt", "run-1", "task-a", "marker.txt"),
      "worktree marker\n",
    );

    const git = fakeGitExec(`worktree ${repo}\n`);
    const result = await migrateLegacyOrchestratorDirs({
      homeDir: home,
      repoRoot: repo,
      env: {},
      gitExec: git,
    });

    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.migrated).toBe(true);
    expect(result.items.some((item) => item.scope === "global_config")).toBe(true);
    expect(result.items.some((item) => item.scope === "global_data")).toBe(true);
    expect(result.items.some((item) => item.scope === "repo_skills")).toBe(true);
    expect(
      result.items.some(
        (item) =>
          item.action === "repaired_worktrees" &&
          item.detail === "repaired 1 relocated worktree(s)",
      ),
    ).toBe(true);

    // Old directories are deleted.
    expect(await pathExists(path.join(home, ".config", "orchestrator"))).toBe(false);
    expect(await pathExists(path.join(home, ".local", "share", "orchestrator"))).toBe(false);
    expect(await pathExists(path.join(repo, ".orchestrator"))).toBe(false);

    // Targets contain migrated content.
    expect(
      await readText(path.join(home, ".config", "baton", "teams.json")),
    ).toContain("legacy");
    expect(
      await readText(path.join(home, ".local", "share", "baton", "cache-a", "data.txt")),
    ).toBe("legacy data");
    expect(await readText(path.join(repo, ".baton", "teams", "dev.yaml"))).toContain(
      "dev-team",
    );
    expect(await readText(path.join(repo, ".baton", "verify.yaml"))).toContain(
      "echo legacy",
    );
    expect(await readText(path.join(repo, ".baton", "runs", "run-1", "state.json"))).toContain(
      "run-1",
    );
    expect(await readText(path.join(repo, ".baton", "cache", "cargo-target", "out.txt"))).toBe(
      "cached\n",
    );
    expect(
      await readText(path.join(repo, ".baton", "skills", "alpha", "SKILL.md")),
    ).toContain("Alpha body");
    expect(
      await readText(path.join(repo, ".baton", "wt", "run-1", "task-a", "marker.txt")),
    ).toBe("worktree marker\n");

    const repairCall = git.calls.find(
      (call) => call.args[0] === "worktree" && call.args[1] === "repair",
    );
    expect(repairCall).toBeDefined();
    expect(repairCall?.args).toContain(
      path.join(repo, ".baton", "wt", "run-1"),
    );
  });

  it("scenario 2: coexisting .baton/.orchestrator incrementally merges without overwriting canonical files", async () => {
    const tmp = await makeTempDir("baton-v150-migrate-merge-");
    const home = path.join(tmp, "home");
    const repo = path.join(tmp, "repo");

    // Coexisting canonical files with contents that must never be overwritten.
    await writeText(path.join(repo, ".baton", "verify.yaml"), "canonical: true\n");
    await writeText(
      path.join(repo, ".baton", "teams", "standard.yaml"),
      "id: canonical-standard\n",
    );
    await writeText(
      path.join(repo, ".baton", "runs", "existing", "state.json"),
      '{"runId":"canonical"}\n',
    );
    await writeText(
      path.join(repo, ".baton", "skills", "alpha", "SKILL.md"),
      "canonical alpha skill\n",
    );

    // Legacy conflicting duplicates plus legacy-only entries to merge in.
    await writeText(path.join(repo, ".orchestrator", "verify.yaml"), "legacy: true\n");
    await writeText(
      path.join(repo, ".orchestrator", "teams", "standard.yaml"),
      "id: legacy-standard\n",
    );
    await writeText(
      path.join(repo, ".orchestrator", "teams", "custom.yaml"),
      "id: legacy-custom\n",
    );
    await writeText(
      path.join(repo, ".orchestrator", "runs", "existing", "state.json"),
      '{"runId":"legacy-conflict"}\n',
    );
    await writeText(
      path.join(repo, ".orchestrator", "runs", "new", "state.json"),
      '{"runId":"legacy-new"}\n',
    );
    await writeText(
      path.join(repo, ".orchestrator", "skills", "alpha", "SKILL.md"),
      "legacy alpha skill\n",
    );
    await writeText(
      path.join(repo, ".orchestrator", "skills", "beta", "SKILL.md"),
      "legacy beta skill\n",
    );

    const git = fakeGitExec(`worktree ${repo}\n`);
    const result = await migrateLegacyOrchestratorDirs({
      homeDir: home,
      repoRoot: repo,
      env: {},
      gitExec: git,
    });

    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);

    // Canonical files remain untouched.
    expect(await readText(path.join(repo, ".baton", "verify.yaml"))).toBe(
      "canonical: true\n",
    );
    expect(await readText(path.join(repo, ".baton", "teams", "standard.yaml"))).toBe(
      "id: canonical-standard\n",
    );
    expect(
      await readText(path.join(repo, ".baton", "runs", "existing", "state.json")),
    ).toBe('{"runId":"canonical"}\n');
    expect(
      await readText(path.join(repo, ".baton", "skills", "alpha", "SKILL.md")),
    ).toBe("canonical alpha skill\n");

    // Legacy-only entries were merged into canonical locations.
    expect(await readText(path.join(repo, ".baton", "teams", "custom.yaml"))).toBe(
      "id: legacy-custom\n",
    );
    expect(await readText(path.join(repo, ".baton", "runs", "new", "state.json"))).toBe(
      '{"runId":"legacy-new"}\n',
    );
    expect(
      await readText(path.join(repo, ".baton", "skills", "beta", "SKILL.md")),
    ).toBe("legacy beta skill\n");

    // Conflicting legacy duplicates were removed and reported as skipped_exists.
    expect(await pathExists(path.join(repo, ".orchestrator", "verify.yaml"))).toBe(false);
    expect(
      result.items.some(
        (item) =>
          item.scope === "repo_config" &&
          item.action === "skipped_exists" &&
          item.detail === "canonical destination kept; removed legacy duplicate",
      ),
    ).toBe(true);
    // Legacy root is cleaned up once all entries were resolved.
    expect(await pathExists(path.join(repo, ".orchestrator"))).toBe(false);
  });

  it("scenario 3a: active worktree supplied via ReadonlySet is skipped safely while inactive entries migrate", async () => {
    const tmp = await makeTempDir("baton-v150-migrate-active-set-");
    const home = path.join(tmp, "home");
    const repo = path.join(tmp, "repo");
    const activeWt = path.join(repo, ".orchestrator", "wt", "run-active", "task-a");
    const idleWt = path.join(repo, ".orchestrator", "wt", "run-idle", "task-b");

    await writeText(path.join(activeWt, "file.txt"), "active worktree content\n");
    await writeText(path.join(idleWt, "file.txt"), "idle worktree content\n");

    const activeSet: ReadonlySet<string> = new Set([
      path.resolve(repo, ".orchestrator", "wt", "run-active"),
    ]);
    const git = fakeGitExec(`worktree ${repo}\n`);
    const result = await migrateLegacyOrchestratorDirs({
      homeDir: home,
      repoRoot: repo,
      env: {},
      activeWorktreePaths: activeSet,
      gitExec: git,
    });

    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);

    // Active worktree path stays exactly where it was and content is intact.
    expect(await pathExists(path.join(activeWt, "file.txt"))).toBe(true);
    expect(await readText(path.join(activeWt, "file.txt"))).toBe(
      "active worktree content\n",
    );
    expect(
      await pathExists(path.join(repo, ".baton", "wt", "run-active")),
    ).toBe(false);
    expect(result.skippedPaths).toContain(
      path.resolve(repo, ".orchestrator", "wt", "run-active"),
    );
    expect(
      result.items.some(
        (item) =>
          item.action === "skipped_active_worktree" &&
          path.resolve(item.sourcePath) ===
            path.resolve(repo, ".orchestrator", "wt", "run-active"),
      ),
    ).toBe(true);

    // Inactive worktree migrated into canonical .baton/wt.
    expect(await pathExists(path.join(idleWt, "file.txt"))).toBe(false);
    expect(
      await readText(path.join(repo, ".baton", "wt", "run-idle", "task-b", "file.txt")),
    ).toBe("idle worktree content\n");

    // Legacy shell remains because the active worktree still lives inside it.
    expect(await pathExists(path.join(repo, ".orchestrator", "wt"))).toBe(true);
    const repairCall = git.calls.find(
      (call) => call.args[0] === "worktree" && call.args[1] === "repair",
    );
    expect(repairCall?.args).toContain(
      path.join(repo, ".baton", "wt", "run-idle"),
    );
  });

  it("scenario 3b: active worktree discovered from git worktree list is skipped safely", async () => {
    const tmp = await makeTempDir("baton-v150-migrate-active-git-");
    const home = path.join(tmp, "home");
    const repo = path.join(tmp, "repo");
    const activeWt = path.join(repo, ".orchestrator", "wt", "run-gitactive", "task-c");
    const idleWt = path.join(repo, ".orchestrator", "wt", "run-idle2", "task-d");

    await writeText(path.join(activeWt, "file.txt"), "git active content\n");
    await writeText(path.join(idleWt, "file.txt"), "git idle content\n");

    const git = fakeGitExec(
      [
        `worktree ${repo}`,
        `worktree ${path.resolve(activeWt)}`,
        "",
      ].join("\n"),
    );
    const result = await migrateLegacyOrchestratorDirs({
      homeDir: home,
      repoRoot: repo,
      env: {},
      gitExec: git,
    });

    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);

    expect(await readText(path.join(activeWt, "file.txt"))).toBe(
      "git active content\n",
    );
    expect(
      await pathExists(path.join(repo, ".baton", "wt", "run-gitactive")),
    ).toBe(false);
    expect(result.skippedPaths).toContain(
      path.resolve(repo, ".orchestrator", "wt", "run-gitactive"),
    );
    expect(
      result.items.some(
        (item) =>
          item.action === "skipped_active_worktree" &&
          path.resolve(item.sourcePath) ===
            path.resolve(repo, ".orchestrator", "wt", "run-gitactive"),
      ),
    ).toBe(true);

    expect(await pathExists(path.join(idleWt, "file.txt"))).toBe(false);
    expect(
      await readText(path.join(repo, ".baton", "wt", "run-idle2", "task-d", "file.txt")),
    ).toBe("git idle content\n");
    expect(await pathExists(path.join(repo, ".orchestrator", "wt"))).toBe(true);
  });

  it("scenario 3c: unreliable git worktree list fails closed and leaves legacy wt untouched", async () => {
    const tmp = await makeTempDir("baton-v150-migrate-failclosed-");
    const home = path.join(tmp, "home");
    const repo = path.join(tmp, "repo");
    const wtDir = path.join(repo, ".orchestrator", "wt", "run-x", "task-e");

    await writeText(path.join(wtDir, "file.txt"), "untouched content\n");
    const git = fakeGitExec("", { listExitCode: 128 });
    const result = await migrateLegacyOrchestratorDirs({
      homeDir: home,
      repoRoot: repo,
      env: {},
      gitExec: git,
    });

    expect(result.ok).toBe(true);
    expect(await readText(path.join(wtDir, "file.txt"))).toBe("untouched content\n");
    expect(await pathExists(path.join(repo, ".baton", "wt"))).toBe(false);
    expect(
      result.warnings.some((warning) =>
        warning.includes("legacy wt left untouched (fail-closed)"),
      ),
    ).toBe(true);
    expect(
      result.items.some(
        (item) =>
          item.scope === "repo_runtime" &&
          item.action === "skipped_active_worktree" &&
          path.resolve(item.sourcePath) ===
            path.resolve(repo, ".orchestrator", "wt"),
      ),
    ).toBe(true);
  });
});

describe("v1.5.0 single-team reset and disk persistence", () => {
  it("resets only the second of three teams and persists through resetTeamToStandard", async () => {
    const tmp = await makeTempDir("baton-v150-team-reset-");
    const configDir = path.join(tmp, "config");

    const standardTeam = makeTopology({
      id: "standard-team",
      name: "standard-team",
      description: "Customized standard team before reset",
      defaultGate: "risk-gate",
      roles: [
        makeTeamRole({ id: "engineer", model: "custom-model" }),
      ],
    });
    const hybridTeam = makeTopology({
      id: "hybrid-team",
      name: "Hybrid Team",
      description: "Hybrid custom team",
      defaultMode: "team",
      defaultGate: "risk-gate",
      mergeStrategy: "merge",
      language: "en",
      maxActiveMembers: 3,
      roles: [
        makeTeamRole({
          id: "engineer",
          permissions: "write",
          model: "hybrid-model",
        }),
        makeTeamRole({
          id: "designer",
          permissions: "read-only",
          allowBash: false,
          maxConcurrency: 1,
          provider: "byr",
          model: "designer-model",
          whenToUse: "Designs visual assets.",
        }),
      ],
    });
    const expTeam = makeTopology({
      id: "exp-team",
      name: "Exp Team",
      description: "Experimental team",
      defaultMode: "contract",
      defaultGate: "brief-confirm",
      mergeStrategy: "rebase",
      language: "zh",
      maxActiveMembers: 7,
      roles: [
        makeTeamRole({
          id: "researcher",
          permissions: "read-only",
          allowBash: false,
          maxConcurrency: 1,
          provider: "byr",
          model: "research-model",
          whenToUse: "Researches the codebase.",
        }),
      ],
    });

    const originals = [standardTeam, hybridTeam, expTeam];
    const saved = await saveTeamsConfig(originals, { configDir });
    expect(saved.teams).toHaveLength(3);

    const reset = await resetTeamToStandard(1, { configDir });

    // List length stays 3; sibling teams are untouched.
    expect(reset.teams).toHaveLength(3);
    expect(reset.teams[0]).toEqual(
      TeamTopologySchema.parse(originals[0]),
    );
    expect(reset.teams[2]).toEqual(
      TeamTopologySchema.parse(originals[2]),
    );

    // Selected team keeps original id/name but restores built-in standard roles.
    expect(reset.teams[1]?.id).toBe("hybrid-team");
    expect(reset.teams[1]?.name).toBe("Hybrid Team");
    expect(reset.teams[1]?.roles).toEqual(DEFAULT_STANDARD_TEAM.roles);
    expect(reset.teams[1]?.description).toBe(DEFAULT_STANDARD_TEAM.description);
    expect(reset.teams[1]?.defaultMode).toBe(DEFAULT_STANDARD_TEAM.defaultMode);
    expect(reset.teams[1]?.defaultGate).toBe(DEFAULT_STANDARD_TEAM.defaultGate);
    expect(reset.teams[1]?.mergeStrategy).toBe(DEFAULT_STANDARD_TEAM.mergeStrategy);
    expect(reset.teams[1]?.language).toBe(DEFAULT_STANDARD_TEAM.language);
    expect(reset.teams[1]?.maxActiveMembers).toBe(
      DEFAULT_STANDARD_TEAM.maxActiveMembers,
    );

    // Disk persistence: teams.json round-trips with the same 3-team state.
    const diskRaw = JSON.parse(
      await readText(path.join(configDir, "teams.json")),
    ) as { teams: unknown[] };
    expect(diskRaw.teams).toHaveLength(3);
    const diskTeams = diskRaw.teams.map((team) => TeamTopologySchema.parse(team));
    expect(diskTeams[0]).toEqual(TeamTopologySchema.parse(originals[0]));
    expect(diskTeams[1]?.id).toBe("hybrid-team");
    expect(diskTeams[1]?.name).toBe("Hybrid Team");
    expect(diskTeams[1]?.roles).toEqual(DEFAULT_STANDARD_TEAM.roles);
    expect(diskTeams[2]).toEqual(TeamTopologySchema.parse(originals[2]));

    const loaded = await loadTeamsConfig({ configDir, autoMigrate: false });
    expect(loaded.source).toBe("teams");
    expect(loaded.teams).toHaveLength(3);
    expect(loaded.teams[1]?.roles).toEqual(DEFAULT_STANDARD_TEAM.roles);
    expect(loaded.teams[0]).toEqual(TeamTopologySchema.parse(originals[0]));
    expect(loaded.teams[2]).toEqual(TeamTopologySchema.parse(originals[2]));
  });

  it("resets standard-team target to the built-in standard clone and other teams by id/name", async () => {
    const tmp = await makeTempDir("baton-v150-team-reset-id-");
    const configDir = path.join(tmp, "config");
    const standardMutated = makeTopology({
      id: "standard-team",
      name: "standard-team",
      description: "Mutated",
      roles: [makeTeamRole({ id: "engineer", model: "mutated" })],
    });
    const expTeam = makeTopology({
      id: "exp-team",
      name: "Exp Team",
      language: "en",
      roles: [makeTeamRole({ id: "custom-role", model: "x" })],
    });
    await saveTeamsConfig([standardMutated, expTeam], { configDir });

    // Pure helper behavior is reused: reset standard-team restores id/name + roles.
    const pure = resetTeamInListToStandard([standardMutated, expTeam], "standard-team");
    expect(pure[0]?.id).toBe("standard-team");
    expect(pure[0]?.name).toBe("standard-team");
    expect(pure[0]?.roles).toEqual(DEFAULT_STANDARD_TEAM.roles);
    expect(pure[1]).toEqual(TeamTopologySchema.parse(expTeam));

    // Disk helper matches by teamKey/id or name.
    const byName = await resetTeamToStandard("Exp Team", { configDir });
    expect(byName.teams).toHaveLength(2);
    expect(byName.teams[1]?.id).toBe("exp-team");
    expect(byName.teams[1]?.name).toBe("Exp Team");
    expect(byName.teams[1]?.roles).toEqual(DEFAULT_STANDARD_TEAM.roles);
    expect(byName.teams[0]).toEqual(TeamTopologySchema.parse(standardMutated));

    const byId = await resetTeamToStandard("standard-team", { configDir });
    expect(byId.teams[0]?.id).toBe("standard-team");
    expect(byId.teams[0]?.name).toBe("standard-team");
    expect(byId.teams[0]?.roles).toEqual(DEFAULT_STANDARD_TEAM.roles);
    expect(byId.teams[1]?.id).toBe("exp-team");
    expect(byId.teams[1]?.roles).toEqual(DEFAULT_STANDARD_TEAM.roles);
  });
});

describe("Spec v2 team skillMaskEnabled switch and per-role enabledSkills contract", () => {
  it("evaluates isRoleSkillMaskEnabled from team skillMaskEnabled only (default true; false unmasks every role)", () => {
    const enabledTopology = makeTopology({
      skillMaskEnabled: true,
      roles: [
        makeTeamRole({ id: "engineer", enabledSkills: ["*"] }),
        makeTeamRole({ id: "reviewer", enabledSkills: ["alpha"] }),
        makeTeamRole({ id: "debugger" }),
      ],
    });
    expect(resolveSkillMaskEnabled(enabledTopology.skillMaskEnabled)).toBe(true);
    expect(resolveSkillMaskEnabled(undefined)).toBe(true);
    for (const role of ["engineer", "engineer-1", "reviewer", "debugger"]) {
      expect(
        isRoleSkillMaskEnabled({ role, topology: enabledTopology }),
      ).toBe(true);
    }

    const disabledTopology = { ...enabledTopology, skillMaskEnabled: false };
    expect(resolveSkillMaskEnabled(false)).toBe(false);
    for (const role of ["engineer", "engineer-1", "reviewer", "debugger"]) {
      expect(
        isRoleSkillMaskEnabled({ role, topology: disabledTopology }),
      ).toBe(false);
    }
  });

  it("normalizeRoleSkillMask seeds topology roles when team mask is enabled and stays empty when the team switch is false", () => {
    const enabledTopology = makeTopology({
      roles: [
        makeTeamRole({ id: "engineer", enabledSkills: ["*"] }),
        makeTeamRole({ id: "reviewer", enabledSkills: [] }),
      ],
    });
    expect(normalizeRoleSkillMask(undefined, enabledTopology)).toEqual({
      captain: [],
      engineer: ["*"],
      reviewer: [],
    });
    expect(
      normalizeRoleSkillMask(undefined, {
        ...enabledTopology,
        skillMaskEnabled: true,
      }),
    ).toEqual({
      captain: [],
      engineer: ["*"],
      reviewer: [],
    });
    expect(
      normalizeRoleSkillMask(undefined, {
        ...enabledTopology,
        skillMaskEnabled: false,
      }),
    ).toEqual({});
  });

  it("buildRunTailInjection reports unmasked roles with compact skills: [*] in the tail when team skillMaskEnabled is false", () => {
    const topology = makeTopology({
      language: "en",
      skillMaskEnabled: false,
      roles: [
        makeTeamRole({
          id: "engineer",
          enabledSkills: ["*"],
          enabledInModes: ["contract"],
        }),
        makeTeamRole({
          id: "reviewer",
          enabledSkills: [],
          enabledInModes: ["contract"],
        }),
      ],
    });
    const state = makeRunState({
      mode: "contract",
      language: "en",
      enabledRoles: ["engineer", "reviewer"],
      enabledRolesBounded: true,
      roleSkillMask: { engineer: ["*"], reviewer: [] },
      teamTopology: topology,
    });
    const wildcardSummary = "skills: [*]";
    const tailEn = buildRunTailInjection(state, topology);
    const unmaskedEn = t("en", "run.tail.skillsUnmasked");
    expect(unmaskedEn.length).toBeGreaterThan(0);
    expect(tailEn).not.toContain(unmaskedEn);
    expect(tailEn).not.toContain("authorized skills: none");
    expect(tailEn.split(wildcardSummary).length - 1).toBe(3);
    const enLines = tailEn.split("\n");
    const engineerEnLine = enLines.find((line) => line.includes("Role engineer:"));
    const reviewerEnLine = enLines.find((line) => line.includes("Role reviewer:"));
    expect(engineerEnLine).toBeDefined();
    expect(reviewerEnLine).toBeDefined();
    expect(engineerEnLine).toContain(wildcardSummary);
    expect(reviewerEnLine).toContain(wildcardSummary);
    const captainEnLine = enLines.find((line) =>
      line.includes("Conductor (captain) authorized skills for this run:"),
    );
    expect(captainEnLine).toBeDefined();
    expect(captainEnLine).toContain(wildcardSummary);

    const tailZh = buildRunTailInjection(
      { ...state, language: "zh" },
      topology,
    );
    const unmaskedZh = t("zh", "run.tail.skillsUnmasked");
    expect(unmaskedZh.length).toBeGreaterThan(0);
    expect(tailZh).not.toContain(unmaskedZh);
    expect(tailZh.split(wildcardSummary).length - 1).toBe(3);
    const zhLines = tailZh.split("\n");
    const engineerZhLine = zhLines.find((line) => line.includes("角色 engineer："));
    const reviewerZhLine = zhLines.find((line) => line.includes("角色 reviewer："));
    expect(engineerZhLine).toBeDefined();
    expect(reviewerZhLine).toBeDefined();
    expect(engineerZhLine).toContain(wildcardSummary);
    expect(reviewerZhLine).toContain(wildcardSummary);
    const captainZhLine = zhLines.find((line) =>
      line.includes("指挥（captain）本次 Run 授权技能："),
    );
    expect(captainZhLine).toBeDefined();
    expect(captainZhLine).toContain(wildcardSummary);
  });

  it("applyConfigPatchOps sets and clears team skillMaskEnabled/captainSkills and role enabledSkills", () => {
    const base = [
      makeTopology({
        id: "t1",
        name: "t1",
        roles: [makeTeamRole({ id: "engineer" })],
      }),
    ];
    const patched = applyConfigPatchOps(base, [
      {
        op: "set_team_field",
        teamId: "t1",
        field: "skillMaskEnabled",
        value: false,
      },
      {
        op: "set_team_field",
        teamId: "t1",
        field: "captainSkills",
        value: {
          delegation: ["billion-context-compression"],
          contract: ["wave-decomposition", "billion-context-compression"],
        },
      },
      {
        op: "update_role_field",
        teamId: "t1",
        roleId: "engineer",
        field: "enabledSkills",
        value: ["*"],
      },
    ]);
    expect(patched.ok).toBe(true);
    if (!patched.ok) return;
    const patchedTeam = patched.value.teams[0]!;
    expect(patchedTeam.skillMaskEnabled).toBe(false);
    expect(patchedTeam.captainSkills).toEqual({
      delegation: ["billion-context-compression"],
      contract: ["wave-decomposition", "billion-context-compression"],
    });
    expect(patchedTeam.roles[0]?.enabledSkills).toEqual(["*"]);
    expect(
      resolveCaptainSkillsForMode(patchedTeam.captainSkills, "contract"),
    ).toEqual([
      "billion-context-compression",
      "wave-decomposition",
    ]);

    const cleared = applyConfigPatchOps(patched.value.teams, [
      {
        op: "set_team_field",
        teamId: "t1",
        field: "skillMaskEnabled",
        value: null,
      },
      {
        op: "set_team_field",
        teamId: "t1",
        field: "captainSkills",
        value: null,
      },
      {
        op: "update_role_field",
        teamId: "t1",
        roleId: "engineer",
        field: "enabledSkills",
        value: null,
      },
    ]);
    expect(cleared.ok).toBe(true);
    if (!cleared.ok) return;
    const clearedTeam = cleared.value.teams[0]!;
    expect(clearedTeam.skillMaskEnabled).toBeUndefined();
    expect(clearedTeam.captainSkills).toBeUndefined();
    expect(clearedTeam.roles[0]?.enabledSkills).toBeUndefined();
  });
});
