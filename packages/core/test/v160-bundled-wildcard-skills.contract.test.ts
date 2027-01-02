import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyConfigPatchOps,
  buildMemberSystemPrompt,
  buildRunTailInjection,
  buildStaticCaptainSystemPrompt,
  discoverSkills,
  intersectTaskSkills,
  isRoleSkillMaskEnabled,
  normalizeRoleSkillMask,
  readAuthorizedSkillFile,
  resolveRoleAllowedSkills,
  resolveRolePresetPrompt,
  resolveSkillDiscoveryRoots,
  t,
} from "@baton/core";
import {
  DEFAULT_ROLE_PROMPTS,
  DEFAULT_STANDARD_TEAM,
  SKILL_WILDCARD,
  TeamRoleSchema,
  WorkspaceRoleSkillsSchema,
  backfillDefaultRolePrompt,
  getDefaultRolePrompt,
  isWildcardSkillList,
  mergeSkillLists,
  normalizeSkillIdList,
  resolveCaptainSkillsForMode,
  resolveSkillMaskEnabled,
} from "@baton/protocol";
import { makeRunState, makeTeamRole, makeTopology } from "./fixtures.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `baton-v160-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

async function writeText(filePath: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, "utf8");
}

async function writeSkill(
  rootDir: string,
  id: string,
  options: { name?: string; description?: string; body?: string } = {},
): Promise<void> {
  const name = options.name ?? id;
  const description = options.description ?? `Description for ${id}`;
  const body = options.body ?? "Follow the skill instructions.";
  await writeText(
    path.join(rootDir, id, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\n${body}\n`,
  );
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

/**
 * Local compatibility helper for the W2 DiscoverSkillsOptions extension
 * (`homeDir` already exists in the W1 bridge; bundledDir/includeBundled land in
 * W2-S02). Passing a typed variable avoids excess-property errors before the
 * implementation branch is merged while matching the extended options exactly.
 */
type CompatibleDiscoverOptions = NonNullable<
  Parameters<typeof discoverSkills>[0]
> & {
  readonly bundledDir?: string;
  readonly includeBundled?: boolean;
};

function discover(options: CompatibleDiscoverOptions) {
  return discoverSkills(options);
}

function resolveRoots(options: CompatibleDiscoverOptions) {
  return resolveSkillDiscoveryRoots(options);
}

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
);
const SOURCE_BUNDLED_DIR = path.join(REPO_ROOT, "bundled-skills");
const DIST_BUNDLED_DIR = path.join(
  REPO_ROOT,
  "packages",
  "core",
  "dist",
  "bundled-skills",
);
const BUNDLED_SKILL_IDS = [
  "wave-decomposition",
  "billion-context-compression",
  "contract-slicing",
  "code-review-verdict",
  "escalation-arbitration",
  "debugger-triage",
  "codebase-mapping",
] as const;

function countLogicalLines(content: string): number {
  const normalized = content.replace(/\r\n?/g, "\n");
  const withoutTrailingNewlines = normalized.replace(/\n+$/, "");
  return withoutTrailingNewlines.length === 0
    ? 0
    : withoutTrailingNewlines.split("\n").length;
}

function parseSkillFrontmatter(content: string): {
  values: Record<string, string>;
  closingIndex: number;
  lines: string[];
} {
  const normalized = content.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  expect(lines[0]).toBe("---");
  let closingIndex = -1;
  for (let index = 1; index < lines.length; index += 1) {
    const trimmed = (lines[index] ?? "").trim();
    if (trimmed === "---" || trimmed === "...") {
      closingIndex = index;
      break;
    }
  }
  expect(closingIndex).toBeGreaterThan(1);

  const values: Record<string, string> = {};
  let currentKey: string | null = null;
  for (let index = 1; index < closingIndex; index += 1) {
    const line = lines[index] ?? "";
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const match = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(line);
    if (match && !/^\s/.test(line)) {
      const key = match[1]!.toLowerCase();
      const raw = (match[2] ?? "").trim();
      currentKey = key;
      if (/^[>|][+-]?$/.test(raw)) {
        values[key] = "";
      } else {
        let scalar = raw;
        if (
          scalar.length >= 2 &&
          ((scalar.startsWith('"') && scalar.endsWith('"')) ||
            (scalar.startsWith("'") && scalar.endsWith("'")))
        ) {
          scalar = scalar.slice(1, -1);
        }
        values[key] = scalar.trim();
      }
      continue;
    }
    expect(/^\s/.test(line), `frontmatter line ${index + 1} must be valid YAML`).toBe(
      true,
    );
    expect(
      currentKey,
      `frontmatter continuation line ${index + 1} needs a preceding key`,
    ).not.toBeNull();
    const previous = values[currentKey!] ?? "";
    values[currentKey!] = previous.length > 0 ? `${previous} ${trimmed}` : trimmed;
  }
  return { values, closingIndex, lines };
}

async function assertBundledSkillFiles(rootDir: string): Promise<void> {
  for (const id of BUNDLED_SKILL_IDS) {
    const skillFile = path.join(rootDir, id, "SKILL.md");
    const stat = await fs.stat(skillFile);
    expect(stat.isFile()).toBe(true);
    const content = await fs.readFile(skillFile, "utf8");
    const parsed = parseSkillFrontmatter(content);
    expect(parsed.values.name?.trim().length ?? 0).toBeGreaterThan(0);
    expect(parsed.values.description?.trim().length ?? 0).toBeGreaterThan(0);
    const lineCount = countLogicalLines(content);
    expect(lineCount).toBeGreaterThanOrEqual(100);
    expect(lineCount).toBeLessThanOrEqual(250);
  }
}

function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0;
  return haystack.split(needle).length - 1;
}

function findRoleLine(tail: string, roleId: string): string {
  const marker = `- Role ${roleId}:`;
  const line = tail
    .split("\n")
    .find((candidate) => candidate.includes(marker));
  expect(line, `roster line for ${roleId} should be present`).toBeDefined();
  return line!;
}

describe("v1.6.0 3-domain 5-level skill discovery priority", () => {
  it("orders repo > global > bundled roots as .baton > .agents > extraRepo > configDir > home/.agents > extraGlobal > bundled", async () => {
    const tmp = await makeTempDir("roots");
    const repo = path.join(tmp, "repo");
    const configDir = path.join(tmp, "config");
    const homeDir = path.join(tmp, "home");
    const extraRepo = path.join(tmp, "extra-repo-skills");
    const extraGlobal = path.join(tmp, "extra-global-skills");
    const bundledDir = path.join(tmp, "bundled");

    const options: CompatibleDiscoverOptions = {
      repoRoot: repo,
      configDir,
      homeDir,
      env: {},
      extraRepoDirs: [extraRepo],
      extraGlobalDirs: [extraGlobal],
      bundledDir,
      includeBundled: true,
    };
    const roots = resolveRoots(options);
    const nonBundledRoots = roots.filter((root) => root.scope !== "bundled");
    expect(nonBundledRoots).toEqual([
      { rootPath: path.resolve(repo, ".baton", "skills"), scope: "repo" },
      { rootPath: path.resolve(repo, ".agents", "skills"), scope: "repo" },
      { rootPath: path.resolve(extraRepo), scope: "repo" },
      { rootPath: path.resolve(configDir, "skills"), scope: "global" },
      { rootPath: path.resolve(homeDir, ".agents", "skills"), scope: "global" },
      { rootPath: path.resolve(extraGlobal), scope: "global" },
    ]);

    const bundledRoots = roots.filter((root) => root.scope === "bundled");
    expect(bundledRoots.length).toBeGreaterThanOrEqual(1);
    expect(bundledRoots.map((root) => path.resolve(root.rootPath))).toContain(
      path.resolve(bundledDir),
    );
    expect(
      roots.slice(nonBundledRoots.length).every(
        (root) => root.scope === "bundled",
      ),
    ).toBe(true);

    const withoutBundled = resolveRoots({ ...options, includeBundled: false });
    expect(withoutBundled.some((root) => root.scope === "bundled")).toBe(false);
    expect(
      withoutBundled.filter((root) => root.scope !== "bundled"),
    ).toEqual(nonBundledRoots);
  });

  it("lets a same skill id be overridden across all five levels, with repo -> global -> bundled scope tagging", async () => {
    const tmp = await makeTempDir("levels");
    const repo = path.join(tmp, "repo");
    const configDir = path.join(tmp, "config");
    const homeDir = path.join(tmp, "home");
    const bundledDir = path.join(tmp, "bundled");
    const levels = [
      {
        rootDir: path.join(repo, ".baton", "skills"),
        tag: "repo-baton",
        scope: "repo",
      },
      {
        rootDir: path.join(repo, ".agents", "skills"),
        tag: "repo-agents",
        scope: "repo",
      },
      {
        rootDir: path.join(configDir, "skills"),
        tag: "global-config",
        scope: "global",
      },
      {
        rootDir: path.join(homeDir, ".agents", "skills"),
        tag: "global-home",
        scope: "global",
      },
      {
        rootDir: bundledDir,
        tag: "bundled",
        scope: "bundled",
      },
    ] as const;

    for (const level of levels) {
      await writeSkill(level.rootDir, "shared-skill", {
        name: `Shared ${level.tag}`,
        description: `From ${level.tag}`,
      });
      await writeSkill(level.rootDir, `only-${level.tag}`, {
        name: `Only ${level.tag}`,
        description: `Unique ${level.tag}`,
      });
    }

    const options: CompatibleDiscoverOptions = {
      repoRoot: repo,
      configDir,
      homeDir,
      env: {},
      bundledDir,
      includeBundled: true,
    };
    const skills = await discover(options);
    const shared = skills.find((skill) => skill.id === "shared-skill");
    expect(shared?.name).toBe("Shared repo-baton");
    expect(shared?.scope).toBe("repo");

    for (const level of levels) {
      const unique = skills.find(
        (skill) => skill.id === `only-${level.tag}`,
      );
      expect(unique, `${level.tag} root should be discovered`).toBeDefined();
      expect(unique?.scope).toBe(level.scope);
    }

    const withoutBundled = await discover({
      ...options,
      includeBundled: false,
    });
    expect(withoutBundled.some((skill) => skill.scope === "bundled")).toBe(
      false,
    );
    expect(withoutBundled.some((skill) => skill.id === "only-bundled")).toBe(
      false,
    );
    expect(
      withoutBundled.find((skill) => skill.id === "shared-skill")?.name,
    ).toBe("Shared repo-baton");
  });

  it("proves each higher level shadows every lower level for the same id", async () => {
    for (let index = 0; index < 5; index += 1) {
      const tmp = await makeTempDir(`level-shadow-${index}`);
      const repo = path.join(tmp, "repo");
      const configDir = path.join(tmp, "config");
      const homeDir = path.join(tmp, "home");
      const bundledDir = path.join(tmp, "bundled");
      const levels = [
        {
          rootDir: path.join(repo, ".baton", "skills"),
          tag: "repo-baton",
          scope: "repo",
        },
        {
          rootDir: path.join(repo, ".agents", "skills"),
          tag: "repo-agents",
          scope: "repo",
        },
        {
          rootDir: path.join(configDir, "skills"),
          tag: "global-config",
          scope: "global",
        },
        {
          rootDir: path.join(homeDir, ".agents", "skills"),
          tag: "global-home",
          scope: "global",
        },
        {
          rootDir: bundledDir,
          tag: "bundled",
          scope: "bundled",
        },
      ] as const;

      for (const level of levels.slice(index)) {
        await writeSkill(level.rootDir, "shared-skill", {
          name: `Shared ${level.tag}`,
          description: `From ${level.tag}`,
        });
      }

      const skills = await discover({
        repoRoot: repo,
        configDir,
        homeDir,
        env: {},
        bundledDir,
        includeBundled: true,
      });
      const winner = skills.find((skill) => skill.id === "shared-skill");
      expect(winner?.name).toBe(`Shared ${levels[index]!.tag}`);
      expect(winner?.scope).toBe(levels[index]!.scope);
    }
  });
});

describe("v1.6.0 bundled skills source state and build artifact state", () => {
  it("discovers all 7 built-in skills from repo-root bundled-skills with valid frontmatter and 100-250 lines", async () => {
    expect(
      await fs
        .stat(SOURCE_BUNDLED_DIR)
        .then((stat) => stat.isDirectory())
        .catch(() => false),
    ).toBe(true);

    const tmp = await makeTempDir("source-bundled");
    const skills = await discover({
      repoRoot: path.join(tmp, "repo"),
      configDir: path.join(tmp, "config"),
      homeDir: path.join(tmp, "home"),
      env: {},
      bundledDir: SOURCE_BUNDLED_DIR,
      includeBundled: true,
    });
    expect(skills.map((skill) => skill.id)).toEqual(
      [...BUNDLED_SKILL_IDS].sort(),
    );
    for (const skill of skills) {
      expect(skill.scope).toBe("bundled");
      expect(skill.name.trim().length).toBeGreaterThan(0);
      expect(skill.description.trim().length).toBeGreaterThan(0);
    }
    await assertBundledSkillFiles(SOURCE_BUNDLED_DIR);

    const autoRoots = resolveRoots({
      repoRoot: path.join(tmp, "repo"),
      configDir: path.join(tmp, "config"),
      homeDir: path.join(tmp, "home"),
      env: {},
    });
    const autoBundledRoots = autoRoots.filter(
      (root) => root.scope === "bundled",
    );
    expect(autoBundledRoots.length).toBeGreaterThanOrEqual(1);
    expect(
      autoBundledRoots.some((root) => {
        const resolved = path.resolve(root.rootPath);
        return (
          resolved === path.resolve(SOURCE_BUNDLED_DIR) ||
          resolved === path.resolve(DIST_BUNDLED_DIR)
        );
      }),
    ).toBe(true);
  });

  it("discovers all 7 built-in skills from packages/core/dist/bundled-skills build artifact state", async () => {
    expect(
      await fs
        .stat(DIST_BUNDLED_DIR)
        .then((stat) => stat.isDirectory())
        .catch(() => false),
    ).toBe(true);

    const tmp = await makeTempDir("dist-bundled");
    const skills = await discover({
      repoRoot: path.join(tmp, "repo"),
      configDir: path.join(tmp, "config"),
      homeDir: path.join(tmp, "home"),
      env: {},
      bundledDir: DIST_BUNDLED_DIR,
      includeBundled: true,
    });
    expect(skills.map((skill) => skill.id)).toEqual(
      [...BUNDLED_SKILL_IDS].sort(),
    );
    for (const skill of skills) {
      expect(skill.scope).toBe("bundled");
      expect(skill.name.trim().length).toBeGreaterThan(0);
      expect(skill.description.trim().length).toBeGreaterThan(0);
    }
    await assertBundledSkillFiles(DIST_BUNDLED_DIR);
  });
});

describe("v1.6.0 wildcard skills, team skill mask switch and read sandbox", () => {
  it("treats TeamTopology.skillMaskEnabled=false as fully unmasked and enabledSkills ['*'] as wildcard not suppressed by skillMaskEnabled=true", () => {
    const maskedTopology = makeTopology({
      id: "skill-mask-team",
      name: "skill-mask-team",
      skillMaskEnabled: true,
      roles: [
        makeTeamRole({ id: "engineer", enabledSkills: ["*"] }),
        makeTeamRole({ id: "reviewer", enabledSkills: ["alpha", "beta"] }),
        makeTeamRole({ id: "debugger", enabledSkills: [] }),
      ],
    });
    expect(resolveSkillMaskEnabled(true)).toBe(true);
    expect(resolveSkillMaskEnabled(undefined)).toBe(true);
    expect(resolveSkillMaskEnabled(false)).toBe(false);
    for (const role of ["engineer", "engineer-1", "reviewer", "debugger"]) {
      expect(
        isRoleSkillMaskEnabled({ role, topology: maskedTopology }),
        `mask should stay enabled for ${role}`,
      ).toBe(true);
    }
    expect(
      normalizeRoleSkillMask(undefined, maskedTopology),
    ).toEqual({
      captain: [],
      debugger: [],
      engineer: ["*"],
      reviewer: ["alpha", "beta"],
    });
    expect(
      resolveRoleAllowedSkills({ role: "engineer", topology: maskedTopology }),
    ).toEqual(["*"]);
    expect(
      resolveRoleAllowedSkills({
        role: "engineer-1",
        topology: maskedTopology,
        roleSpec: makeTeamRole({ id: "engineer", enabledSkills: ["*"] }),
      }),
    ).toEqual(["*"]);
    expect(
      normalizeRoleSkillMask({ reviewer: ["*"] }, maskedTopology).reviewer,
    ).toEqual(["*"]);

    const unmaskedTopology = { ...maskedTopology, skillMaskEnabled: false };
    for (const role of ["engineer", "reviewer", "debugger"]) {
      expect(
        isRoleSkillMaskEnabled({ role, topology: unmaskedTopology }),
        `team switch off should unmask ${role}`,
      ).toBe(false);
    }
    expect(normalizeRoleSkillMask(undefined, unmaskedTopology)).toEqual({});
    expect(
      normalizeRoleSkillMask({ engineer: ["*"] }, unmaskedTopology),
    ).toEqual({ engineer: ["*"] });
  });

  it("defines wildcard list helpers and wildcard-aware task intersection semantics", () => {
    expect(SKILL_WILDCARD).toBe("*");
    expect(isWildcardSkillList(["*"])).toBe(true);
    expect(isWildcardSkillList([" alpha ", "*"])).toBe(true);
    expect(isWildcardSkillList(["alpha"])).toBe(false);
    expect(isWildcardSkillList([])).toBe(false);
    expect(isWildcardSkillList(undefined)).toBe(false);
    expect(normalizeSkillIdList(["*", " alpha "])).toEqual(["*"]);
    expect(normalizeSkillIdList([" beta ", "alpha", "beta", ""])).toEqual([
      "alpha",
      "beta",
    ]);

    expect(intersectTaskSkills(["*"], undefined)).toEqual(["*"]);
    expect(intersectTaskSkills(["*"], ["a"])).toEqual(["a"]);
    expect(intersectTaskSkills(["*"], [])).toEqual([]);
    expect(intersectTaskSkills(["*"], [" b ", "a", "b"])).toEqual([
      "a",
      "b",
    ]);
    expect(intersectTaskSkills(["alpha", "beta"], undefined)).toEqual([
      "alpha",
      "beta",
    ]);
    expect(intersectTaskSkills(["alpha", "beta"], ["beta", "gamma"])).toEqual([
      "beta",
    ]);
    expect(intersectTaskSkills([], undefined)).toEqual([]);
  });

  it("allows any discovered skill under ['*'] but keeps traversal, hidden/sensitive and symlink denials intact", async () => {
    const tmp = await makeTempDir("wildcard-read");
    const repo = path.join(tmp, "repo");
    const configDir = path.join(tmp, "config");
    const homeDir = path.join(tmp, "home");
    const skillDir = path.join(repo, ".baton", "skills", "alpha");
    const outsideDir = path.join(tmp, "outside");
    const outsideFile = path.join(outsideDir, "escape.txt");

    await writeSkill(path.join(repo, ".baton", "skills"), "alpha", {
      name: "Alpha Skill",
      description: "Alpha desc",
      body: "Use alpha carefully.",
    });
    await writeText(path.join(skillDir, "guide.md"), "alpha companion guide");
    await writeText(path.join(skillDir, "nested", "info.txt"), "nested info");
    await writeSkill(path.join(repo, ".baton", "skills"), "beta", {
      name: "Beta Skill",
      description: "Beta desc",
      body: "Use beta carefully.",
    });
    await writeText(outsideFile, "outside secret payload");
    await writeText(path.join(outsideDir, "secret.txt"), "outside secret");
    await writeText(path.join(skillDir, ".env"), "SECRET=1");
    await writeText(path.join(skillDir, ".hidden", "note.md"), "hidden note");
    await writeText(path.join(skillDir, "secret.key"), "key");
    await writeText(path.join(skillDir, "certs", "server.pem"), "pem");
    await writeText(path.join(skillDir, "id_rsa"), "rsa");
    await writeText(path.join(skillDir, "credentials.json"), "{}");
    await fs.symlink(outsideFile, path.join(skillDir, "escape-link.md"));
    await fs.symlink(outsideDir, path.join(skillDir, "linked-dir"));

    const discoverOptions: CompatibleDiscoverOptions = {
      repoRoot: repo,
      configDir,
      homeDir,
      env: {},
      includeBundled: false,
    };
    const skills = await discover(discoverOptions);
    expect(skills.map((skill) => skill.id)).toEqual(["alpha", "beta"]);

    const root = await readAuthorizedSkillFile({
      id: "alpha",
      allowedSkills: ["*"],
      discoveredSkills: skills,
    });
    expect(root.ok).toBe(true);
    if (root.ok) {
      expect(root.value.id).toBe("alpha");
      expect(root.value.file).toBe("SKILL.md");
      expect(root.value.content).toContain("Use alpha carefully.");
    }

    const companion = await readAuthorizedSkillFile({
      id: "alpha",
      file: "guide.md",
      allowedSkills: ["*"],
      discoveredSkills: skills,
    });
    expect(companion.ok).toBe(true);
    if (companion.ok) {
      expect(companion.value.content).toBe("alpha companion guide");
    }

    const nested = await readAuthorizedSkillFile({
      id: "alpha",
      file: "nested/info.txt",
      allowedSkills: ["*"],
      discoveredSkills: skills,
    });
    expect(nested.ok).toBe(true);
    if (nested.ok) expect(nested.value.content).toBe("nested info");

    const beta = await readAuthorizedSkillFile({
      id: "beta",
      allowedSkills: ["*"],
      discoveredSkills: skills,
    });
    expect(beta.ok).toBe(true);
    if (beta.ok) expect(beta.value.content).toContain("Use beta carefully.");

    const viaOptions = await readAuthorizedSkillFile({
      id: "alpha",
      allowedSkills: ["*"],
      discoverOptions,
    });
    expect(viaOptions.ok).toBe(true);
    if (viaOptions.ok) {
      expect(viaOptions.value.content).toContain("Use alpha carefully.");
    }

    const undiscovered = await readAuthorizedSkillFile({
      id: "ghost",
      allowedSkills: ["*"],
      discoveredSkills: skills,
    });
    expect(undiscovered.ok).toBe(false);
    if (!undiscovered.ok) {
      expect(undiscovered.error.code).toBe("ERR_NOT_FOUND");
      expect(JSON.stringify(undiscovered.error)).not.toContain(tmp);
    }

    const masked = await readAuthorizedSkillFile({
      id: "alpha",
      allowedSkills: [],
      discoveredSkills: skills,
    });
    expect(masked.ok).toBe(false);
    if (!masked.ok) {
      expect(masked.error.code).toBe("ERR_SKILL_MASKED");
      expect(masked.error.details).toEqual({ authorizedCount: 0 });
      expect(JSON.stringify(masked.error)).not.toContain("alpha");
    }

    const sandboxCases: Array<{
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
        file: ".hidden/note.md",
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
        file: "credentials.json",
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

    for (const testCase of sandboxCases) {
      const res = await readAuthorizedSkillFile({
        id: "alpha",
        file: testCase.file,
        allowedSkills: ["*"],
        discoveredSkills: skills,
      });
      expect(
        res.ok,
        `wildcard allowlist must still deny ${JSON.stringify(testCase.file)}`,
      ).toBe(false);
      if (!res.ok) {
        expect(res.error.code).toBe(testCase.code);
        expect(res.error.message).toBe(testCase.message);
        expect(JSON.stringify(res.error)).not.toContain(tmp);
      }
    }

    const sensitive = await readAuthorizedSkillFile({
      id: "alpha",
      file: "secret.key",
      allowedSkills: ["*"],
      discoveredSkills: skills,
    });
    if (!sensitive.ok) {
      expect(JSON.stringify(sensitive.error)).not.toContain("secret.key");
    }
  });
});

describe("v1.6.0 Captain per-mode flattening and workspaceRoleSkills union", () => {
  it("resolves DEFAULT_STANDARD_TEAM captain skills per mode: delegation/team omit wave-decomposition, contract includes it", () => {
    expect(DEFAULT_STANDARD_TEAM.captainSkills).toBeDefined();
    const delegation = resolveCaptainSkillsForMode(
      DEFAULT_STANDARD_TEAM.captainSkills,
      "delegation",
    );
    expect(delegation).toEqual(["billion-context-compression"]);
    expect(delegation).not.toContain("wave-decomposition");

    const team = resolveCaptainSkillsForMode(
      DEFAULT_STANDARD_TEAM.captainSkills,
      "team",
    );
    expect(team).toEqual(["billion-context-compression"]);
    expect(team).not.toContain("wave-decomposition");

    const contract = resolveCaptainSkillsForMode(
      DEFAULT_STANDARD_TEAM.captainSkills,
      "contract",
    );
    expect(contract).toContain("wave-decomposition");
    expect(contract).toEqual([
      "billion-context-compression",
      "wave-decomposition",
    ]);

    expect(
      resolveCaptainSkillsForMode(DEFAULT_STANDARD_TEAM.captainSkills, "none"),
    ).toEqual([]);
    expect(resolveCaptainSkillsForMode(undefined, "contract")).toEqual([]);
    expect(
      resolveCaptainSkillsForMode([" gamma ", "alpha", "alpha"], "delegation"),
    ).toEqual(["alpha", "gamma"]);
    expect(resolveCaptainSkillsForMode(["*"], "team")).toEqual(["*"]);
  });

  it("merges workspaceRoleSkills with role/captain templates as deduplicated sorted union and absorbs wildcard", () => {
    const workspace = WorkspaceRoleSkillsSchema.parse({
      engineer: ["gamma", "alpha"],
      captain: ["workspace-captain"],
    });
    const baseRole = makeTeamRole({
      id: "engineer",
      enabledSkills: ["alpha", "billion-context-compression"],
    });
    const mergedRole = mergeSkillLists(
      baseRole.enabledSkills,
      workspace.engineer,
    );
    expect(mergedRole).toEqual([
      "alpha",
      "billion-context-compression",
      "gamma",
    ]);
    expect(
      mergeSkillLists(workspace.engineer, baseRole.enabledSkills),
    ).toEqual(["alpha", "billion-context-compression", "gamma"]);
    expect(mergeSkillLists(["*"], workspace.engineer)).toEqual(["*"]);
    expect(mergeSkillLists(workspace.engineer, ["*"])).toEqual(["*"]);
    expect(mergeSkillLists(["alpha", "alpha"], ["alpha"])).toEqual(["alpha"]);
    expect(mergeSkillLists(undefined, ["beta"])).toEqual(["beta"]);
    expect(mergeSkillLists(undefined, undefined)).toEqual([]);

    const delegationCaptain = resolveCaptainSkillsForMode(
      DEFAULT_STANDARD_TEAM.captainSkills,
      "delegation",
    );
    const contractCaptain = resolveCaptainSkillsForMode(
      DEFAULT_STANDARD_TEAM.captainSkills,
      "contract",
    );
    const delegationMask = normalizeRoleSkillMask(
      {
        engineer: mergedRole,
        captain: mergeSkillLists(delegationCaptain, workspace.captain),
      },
      DEFAULT_STANDARD_TEAM,
    );
    expect(delegationMask.engineer).toEqual([
      "alpha",
      "billion-context-compression",
      "gamma",
    ]);
    expect(delegationMask.captain).toEqual([
      "billion-context-compression",
      "workspace-captain",
    ]);
    expect(delegationMask.captain).not.toContain("wave-decomposition");

    const contractMask = normalizeRoleSkillMask(
      {
        captain: mergeSkillLists(contractCaptain, workspace.captain),
      },
      DEFAULT_STANDARD_TEAM,
    );
    expect(contractMask.captain).toContain("wave-decomposition");
    expect(contractMask.captain).toEqual(
      expect.arrayContaining([
        "billion-context-compression",
        "wave-decomposition",
        "workspace-captain",
      ]),
    );

    const wildcardDelegation = normalizeRoleSkillMask(
      {
        captain: mergeSkillLists(delegationCaptain, ["*"]),
      },
      DEFAULT_STANDARD_TEAM,
    );
    expect(wildcardDelegation.captain).toEqual(["*"]);
  });
});

describe("v1.6.0 Captain roster skills, static prefix and rolePrompt contract", () => {
  it("renders skills: [*], skills: [list], skills: [] in roster lines and mode-specific Captain skills without touching static prefix", () => {
    const topology = makeTopology({
      id: "roster-team",
      name: "roster-team",
      language: "en",
      captainSkills: {
        delegation: ["cap-delegation"],
        team: ["cap-team"],
        contract: ["cap-contract"],
      },
      roles: [
        makeTeamRole({
          id: "engineer",
          enabledSkills: ["*"],
          enabledInModes: ["delegation", "team", "contract"],
        }),
        makeTeamRole({
          id: "reviewer",
          enabledSkills: ["alpha", "beta"],
          enabledInModes: ["team", "contract"],
        }),
        makeTeamRole({
          id: "debugger",
          enabledSkills: [],
          enabledInModes: ["team", "contract"],
        }),
      ],
    });

    const contractState = makeRunState({
      mode: "contract",
      language: "en",
      teamName: "roster-team",
      enabledRoles: ["engineer", "reviewer", "debugger"],
      enabledRolesBounded: true,
      teamTopology: topology,
    });
    const catalog = [
      { name: "zeta-team", description: "Zeta team" },
      { name: "alpha-team", description: "Alpha team" },
    ];
    const staticBefore = buildStaticCaptainSystemPrompt(catalog, "en");
    const tailContract = buildRunTailInjection(contractState, topology);
    const staticAfter = buildStaticCaptainSystemPrompt(
      [...catalog].reverse(),
      "en",
    );
    expect(staticAfter).toBe(staticBefore);
    expect(staticAfter).not.toContain("skills: [");
    expect(staticAfter).not.toContain("alpha, beta");
    expect(staticAfter).not.toContain("cap-contract");

    expect(findRoleLine(tailContract, "engineer")).toMatch(
      /skills:\s*\[\*\]/,
    );
    expect(findRoleLine(tailContract, "reviewer")).toMatch(
      /skills:\s*\[alpha, beta\]/,
    );
    expect(findRoleLine(tailContract, "debugger")).toMatch(
      /skills:\s*\[\]/,
    );

    const delegationState = makeRunState({
      mode: "delegation",
      language: "en",
      teamName: "roster-team",
      enabledRoles: ["engineer"],
      enabledRolesBounded: true,
      teamTopology: topology,
    });
    const tailDelegation = buildRunTailInjection(delegationState, topology);
    expect(findRoleLine(tailDelegation, "engineer")).toMatch(
      /skills:\s*\[\*\]/,
    );

    const teamState = makeRunState({
      mode: "team",
      language: "en",
      teamName: "roster-team",
      enabledRoles: ["engineer", "reviewer", "debugger"],
      enabledRolesBounded: true,
      teamTopology: topology,
    });
    const tailTeam = buildRunTailInjection(teamState, topology);
    expect(findRoleLine(tailTeam, "engineer")).toMatch(/skills:\s*\[\*\]/);
    expect(findRoleLine(tailTeam, "reviewer")).toMatch(
      /skills:\s*\[alpha, beta\]/,
    );
    expect(findRoleLine(tailTeam, "debugger")).toMatch(/skills:\s*\[\]/);
  });

  it("reports unmasked roles with compact skills: [*] in the tail when TeamTopology.skillMaskEnabled=false", () => {
    const topology = makeTopology({
      id: "unmasked-team",
      name: "unmasked-team",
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
          enabledSkills: ["alpha"],
          enabledInModes: ["contract"],
        }),
      ],
    });
    const state = makeRunState({
      mode: "contract",
      language: "en",
      teamName: "unmasked-team",
      enabledRoles: ["engineer", "reviewer"],
      enabledRolesBounded: true,
      teamTopology: topology,
    });
    const tail = buildRunTailInjection(state, topology);
    const unmaskedLabel = t("en", "run.tail.skillsUnmasked");
    expect(unmaskedLabel.length).toBeGreaterThan(0);
    expect(tail).not.toContain(unmaskedLabel);
    const wildcardSummary = "skills: [*]";
    expect(countOccurrences(tail, wildcardSummary)).toBe(3);
    expect(findRoleLine(tail, "engineer")).toContain(wildcardSummary);
    expect(findRoleLine(tail, "reviewer")).toContain(wildcardSummary);
    const captainLine = tail
      .split("\n")
      .find((line) =>
        line.includes("Conductor (captain) authorized skills for this run:"),
      );
    expect(captainLine).toBeDefined();
    expect(captainLine).toContain(wildcardSummary);
  });

  it("strictly preserves rolePrompt === '' across schema, preset prompt, member prompt and config patch while null falls back to built-in default", async () => {
    const expectedRoles = [
      "researcher",
      "tech-lead",
      "engineer",
      "debugger",
      "reviewer",
      "specialist",
      "reviewer-deep",
      "cua-operator",
    ];
    expect(Object.keys(DEFAULT_ROLE_PROMPTS).sort()).toEqual(
      [...expectedRoles].sort(),
    );
    for (const roleId of expectedRoles) {
      const defaultPrompt = DEFAULT_ROLE_PROMPTS[roleId];
      expect(typeof defaultPrompt).toBe("string");
      expect(defaultPrompt!.trim().length).toBeGreaterThan(0);
      expect(getDefaultRolePrompt(roleId)).toBe(defaultPrompt);
      expect(backfillDefaultRolePrompt(roleId, undefined)).toBe(defaultPrompt);
      expect(backfillDefaultRolePrompt(roleId, "")).toBe("");
      expect(backfillDefaultRolePrompt(roleId, "Custom")).toBe("Custom");
    }
    expect(getDefaultRolePrompt("custom-role")).toBeUndefined();
    expect(backfillDefaultRolePrompt("custom-role", undefined)).toBeUndefined();
    expect(getDefaultRolePrompt("toString")).toBeUndefined();

    const rawRole = {
      id: "engineer",
      permissions: "write",
      allowBash: true,
      maxConcurrency: 4,
      enabledInModes: ["delegation", "team", "contract"],
      provider: "byr",
      model: "deepseek-flash",
      thinking: "high",
      whenToUse: "Implements task slices and flushes work incrementally.",
    };
    const backfilled = TeamRoleSchema.parse(rawRole);
    expect(backfilled.rolePrompt).toBe(DEFAULT_ROLE_PROMPTS.engineer);

    const custom = TeamRoleSchema.parse({ ...rawRole, id: "custom-role" });
    expect(custom.rolePrompt).toBeUndefined();

    const explicitEmpty = TeamRoleSchema.parse({
      ...rawRole,
      rolePrompt: "",
    });
    expect(explicitEmpty.rolePrompt).toBe("");
    expect(
      Object.prototype.hasOwnProperty.call(explicitEmpty, "rolePrompt"),
    ).toBe(true);

    const legacyOff = TeamRoleSchema.parse({
      ...rawRole,
      skillMaskEnabled: false,
    });
    expect(legacyOff.enabledSkills).toEqual(["*"]);
    expect(
      Object.prototype.hasOwnProperty.call(legacyOff, "skillMaskEnabled"),
    ).toBe(false);

    const legacyOffWithList = TeamRoleSchema.parse({
      ...rawRole,
      enabledSkills: ["alpha"],
      skillMaskEnabled: false,
    });
    expect(legacyOffWithList.enabledSkills).toEqual(["*"]);

    const legacyOn = TeamRoleSchema.parse({
      ...rawRole,
      skillMaskEnabled: true,
    });
    expect(
      Object.prototype.hasOwnProperty.call(legacyOn, "skillMaskEnabled"),
    ).toBe(false);
    expect(legacyOn.enabledSkills).toBeUndefined();

    const emptyRole = makeTeamRole({ id: "engineer", rolePrompt: "" });
    expect(emptyRole.rolePrompt).toBe("");
    expect(resolveRolePresetPrompt(emptyRole)).toBe("");
    for (const lang of ["zh", "en"] as const) {
      const memberPrompt = buildMemberSystemPrompt(
        "engineer-1",
        emptyRole,
        resolveRolePresetPrompt(emptyRole),
        lang,
        "prompt-team",
      );
      expect(memberPrompt).toContain(t(lang, "member.system.noInstructions"));
      expect(memberPrompt).not.toContain(
        DEFAULT_ROLE_PROMPTS.engineer!.trim(),
      );
    }
    const defaultRole = makeTeamRole({ id: "engineer" });
    expect(defaultRole.rolePrompt).toBe(DEFAULT_ROLE_PROMPTS.engineer);
    expect(resolveRolePresetPrompt(defaultRole)).toBe(
      DEFAULT_ROLE_PROMPTS.engineer!.trim(),
    );
    const defaultMemberPrompt = buildMemberSystemPrompt(
      "engineer-1",
      defaultRole,
      resolveRolePresetPrompt(defaultRole),
      "en",
      "prompt-team",
    );
    expect(defaultMemberPrompt).toContain(
      DEFAULT_ROLE_PROMPTS.engineer!.trim(),
    );

    const customBase = [
      makeTopology({
        id: "prompt-team",
        name: "prompt-team",
        roles: [
          makeTeamRole({
            id: "custom-role",
            rolePrompt: "Old custom prompt.",
          }),
        ],
      }),
    ];
    const customEmpty = applyConfigPatchOps(customBase, [
      {
        op: "update_role_field",
        teamId: "prompt-team",
        roleId: "custom-role",
        field: "rolePrompt",
        value: "",
      },
    ]);
    expect(customEmpty.ok).toBe(true);
    if (!customEmpty.ok) return;
    const emptyCustomRole = customEmpty.value.teams[0]?.roles[0]!;
    expect(emptyCustomRole.rolePrompt).toBe("");
    expect(
      Object.prototype.hasOwnProperty.call(emptyCustomRole, "rolePrompt"),
    ).toBe(true);
    expect(customEmpty.value.diff).toHaveLength(1);
    expect(customEmpty.value.diff[0]).toMatchObject({
      scope: "role",
      target: "custom-role",
      field: "rolePrompt",
      kind: "updated",
      before: "Old custom prompt.",
      after: "",
    });

    const customRemoved = applyConfigPatchOps(customEmpty.value.teams, [
      {
        op: "update_role_field",
        teamId: "prompt-team",
        roleId: "custom-role",
        field: "rolePrompt",
        value: null,
      },
    ]);
    expect(customRemoved.ok).toBe(true);
    if (!customRemoved.ok) return;
    const removedCustomRole = customRemoved.value.teams[0]?.roles[0]!;
    expect(removedCustomRole.rolePrompt).toBeUndefined();
    expect(
      Object.prototype.hasOwnProperty.call(removedCustomRole, "rolePrompt"),
    ).toBe(false);
    expect(customRemoved.value.diff).toHaveLength(1);
    expect(customRemoved.value.diff[0]).toMatchObject({
      scope: "role",
      target: "custom-role",
      field: "rolePrompt",
      kind: "updated",
      before: "",
      after: null,
    });

    const builtinBase = [
      makeTopology({
        id: "prompt-team",
        name: "prompt-team",
        roles: [makeTeamRole({ id: "engineer" })],
      }),
    ];
    expect(builtinBase[0]?.roles[0]?.rolePrompt).toBe(
      DEFAULT_ROLE_PROMPTS.engineer,
    );
    const builtinEmpty = applyConfigPatchOps(builtinBase, [
      {
        op: "update_role_field",
        teamId: "prompt-team",
        roleId: "engineer",
        field: "rolePrompt",
        value: "",
      },
    ]);
    expect(builtinEmpty.ok).toBe(true);
    if (!builtinEmpty.ok) return;
    const builtinEmptyRole = builtinEmpty.value.teams[0]?.roles[0]!;
    expect(builtinEmptyRole.rolePrompt).toBe("");
    expect(
      Object.prototype.hasOwnProperty.call(builtinEmptyRole, "rolePrompt"),
    ).toBe(true);
    expect(builtinEmpty.value.diff).toHaveLength(1);
    expect(builtinEmpty.value.diff[0]).toMatchObject({
      field: "rolePrompt",
      before: DEFAULT_ROLE_PROMPTS.engineer,
      after: "",
    });

    const builtinNulled = applyConfigPatchOps(builtinEmpty.value.teams, [
      {
        op: "update_role_field",
        teamId: "prompt-team",
        roleId: "engineer",
        field: "rolePrompt",
        value: null,
      },
    ]);
    expect(builtinNulled.ok).toBe(true);
    if (!builtinNulled.ok) return;
    const builtinNulledRole = builtinNulled.value.teams[0]?.roles[0]!;
    expect(builtinNulledRole.rolePrompt).toBe(DEFAULT_ROLE_PROMPTS.engineer);
    expect(builtinNulled.value.diff).toHaveLength(1);
    expect(builtinNulled.value.diff[0]).toMatchObject({
      field: "rolePrompt",
      before: "",
      after: null,
    });
  });
});
