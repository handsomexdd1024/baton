#!/usr/bin/env node
/**
 * Reproducible L3 End-to-End Verification Script against a live Paseo 0.22.1 daemon.
 *
 * Implements Stages 0-6 of docs/AUDIT_REMEDIATION_PLAN.md Section 4:
 *   Stage 0: Reload plugin, assert running / enabled / empty error / clean logs
 *   Stage 1: Create isolated /tmp/dpo-e2e-<ts> git repo with baseline dirty file
 *   Stage 2: Verify orch.wake, orch.catalog(refresh:true), orch.teams.read + stale OCC ERR_CONFLICT,
 *            orch.teams.assist(orch_config_read), and orch.run.events empty-runId rejection
 *   Stage 3: Create real Captain via orch.captain.create(mode=contract, gate=auto) and verify metadata
 *   Stage 4: Drive real dual-task run (t-impl worktree + t-rev independent review), verify:
 *            - memberImpl cwd STRICTLY equals <e2eRepo>/.baton/wt/<runId>/t-impl (legacy .orchestrator/wt tolerated)
 *            - memberImpl metadata.hostId === "local" and labels["orchestrator.parent"] === captainId
 *            - baseline dirty file untracked-baseline.txt does not break scoped verification
 *            - t-rev runs on independent role and closes via member_verdict
 *            - Captain is woken automatically by kernel events (without second human send)
 *            - orch.merge.action(deliver, requireClean:true) fails on dirty repo and succeeds on clean repo
 *   Stage 5: Verify orch.runs.list(includeClosed) isolation & orch.run.detail truncation metadata
 *   Stage 6: Guaranteed cleanup in finally (close run, gc worktrees, delete/archive all test agents,
 *            archive temp workspace, remove /tmp repo & run state, assert clean paseo ls)
 */

import { execFile as execFileCb } from "node:child_process";
import { existsSync, lstatSync, promises as fs, readlinkSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";

const execFile = promisify(execFileCb);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function normalizePath(p) {
  const resolved = path.resolve(String(p || ""));
  return resolved === path.sep ? resolved : resolved.replace(/\/+$/, "");
}

function expandHome(rawPath, homeDir) {
  const trimmed = String(rawPath || "").trim();
  if (trimmed === "~") return homeDir;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(homeDir, trimmed.slice(2));
  }
  return trimmed;
}

function resolveInputPath(rawPath, homeDir) {
  return normalizePath(expandHome(rawPath, homeDir));
}

function isSameOrInside(candidate, base) {
  const normCandidate = normalizePath(candidate);
  const normBase = normalizePath(base);
  if (normBase === path.sep) return normCandidate.startsWith(path.sep);
  return normCandidate === normBase || normCandidate.startsWith(`${normBase}${path.sep}`);
}

function getOsHomeDir() {
  try {
    const info = os.userInfo();
    if (info?.homedir && info.homedir.trim()) {
      return normalizePath(info.homedir.trim());
    }
  } catch {
    // Fallback when OS passwd entry is unavailable (e.g. minimal containers).
  }
  return normalizePath(os.homedir());
}

function getProtectedHomeDirs({ homeDir, env = process.env } = {}) {
  if (homeDir !== undefined && homeDir !== null && String(homeDir).trim() !== "") {
    return [normalizePath(homeDir)];
  }
  const homes = [];
  const pushUnique = (dir) => {
    if (!dir) return;
    const norm = normalizePath(dir);
    if (!homes.includes(norm)) homes.push(norm);
  };
  if (env?.HOME && String(env.HOME).trim()) {
    pushUnique(env.HOME.trim());
  }
  pushUnique(getOsHomeDir());
  return homes;
}

/**
 * Resolve a path to its canonical realpath even when trailing segments do not
 * exist yet (or when an intermediate/leaf entry is a dangling symlink).
 */
export function realpathWithAncestor(targetPath) {
  let current = normalizePath(targetPath);
  const seen = new Set([current]);

  for (let depth = 0; depth < 40; depth += 1) {
    const missingSegments = [];
    let probe = current;
    let resolved = null;
    let symlinkTarget = null;

    while (true) {
      try {
        resolved = normalizePath(realpathSync(probe));
        break;
      } catch (err) {
        const code = err?.code;
        if (code !== "ENOENT" && code !== "ENOTDIR") {
          return normalizePath(targetPath);
        }
        try {
          const stat = lstatSync(probe);
          if (stat.isSymbolicLink()) {
            const link = readlinkSync(probe);
            let linkBase = path.dirname(probe);
            if (!path.isAbsolute(link)) {
              try {
                linkBase = realpathSync(linkBase);
              } catch {
                // Keep lexical linkBase if parent cannot be resolved.
              }
            }
            const nextBase = path.isAbsolute(link) ? link : path.resolve(linkBase, link);
            symlinkTarget = normalizePath(
              missingSegments.length > 0
                ? path.join(nextBase, ...missingSegments.reverse())
                : nextBase,
            );
            break;
          }
        } catch {
          // Entry truly does not exist or is unreadable; walk up to parent.
        }
        const parent = path.dirname(probe);
        if (parent === probe) {
          return normalizePath(
            missingSegments.length > 0
              ? path.join(probe, ...missingSegments.reverse())
              : probe,
          );
        }
        missingSegments.push(path.basename(probe));
        probe = parent;
      }
    }

    if (resolved !== null) {
      return missingSegments.length > 0
        ? normalizePath(path.join(resolved, ...missingSegments.reverse()))
        : resolved;
    }

    if (symlinkTarget !== null) {
      if (seen.has(symlinkTarget)) {
        return normalizePath(targetPath);
      }
      seen.add(symlinkTarget);
      current = symlinkTarget;
      continue;
    }
  }

  return normalizePath(targetPath);
}

export function resolveRunCleanupPath(orchRunsDir, runId) {
  if (typeof orchRunsDir !== "string" || !orchRunsDir.trim()) {
    throw new Error("Refusing cleanup: invalid ORCH_RUNS_DIR");
  }
  if (typeof runId !== "string") {
    throw new Error(`Refusing cleanup: runId must be a string, got ${typeof runId}`);
  }
  const trimmed = runId.trim();
  if (
    !trimmed ||
    trimmed !== runId ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("\0") ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    path.isAbsolute(trimmed)
  ) {
    throw new Error(`Refusing cleanup: unsafe runId ${JSON.stringify(runId)}`);
  }

  const baseLex = normalizePath(orchRunsDir);
  const candidateLex = normalizePath(path.join(baseLex, trimmed));
  if (
    candidateLex === baseLex ||
    path.dirname(candidateLex) !== baseLex ||
    !candidateLex.startsWith(`${baseLex}${path.sep}`)
  ) {
    throw new Error(`Refusing cleanup: path ${candidateLex} escapes ORCH_RUNS_DIR ${baseLex}`);
  }

  const baseReal = realpathWithAncestor(baseLex);
  const candidateReal = realpathWithAncestor(candidateLex);
  if (
    candidateReal === baseReal ||
    path.dirname(candidateReal) !== baseReal ||
    !candidateReal.startsWith(`${baseReal}${path.sep}`)
  ) {
    throw new Error(
      `Refusing cleanup: resolved path ${candidateReal} escapes resolved ORCH_RUNS_DIR ${baseReal}`,
    );
  }

  return candidateLex;
}

export function parseLiveArgs(argv = []) {
  let sandboxRoot = null;
  let allowProdHome = false;
  let skipReload = false;
  let keepOnFail = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--allow-prod-home") {
      allowProdHome = true;
    } else if (arg === "--skip-reload") {
      skipReload = true;
    } else if (arg === "--keep-on-fail") {
      keepOnFail = true;
    } else if (arg === "--sandbox-root") {
      const next = argv[i + 1];
      if (!next || !next.trim() || next.startsWith("--")) {
        throw new Error("Missing directory value for --sandbox-root");
      }
      sandboxRoot = next.trim();
      i += 1;
    } else if (arg.startsWith("--sandbox-root=")) {
      const value = arg.slice("--sandbox-root=".length).trim();
      if (!value) {
        throw new Error("Missing directory value for --sandbox-root=");
      }
      sandboxRoot = value;
    }
  }

  return { sandboxRoot, allowProdHome, skipReload, keepOnFail };
}

export function getProdPaths(homeDir = os.homedir()) {
  const realHome = normalizePath(homeDir);
  const xdgConfigHome = path.join(realHome, ".config");
  const batonConfigDir = path.join(xdgConfigHome, "baton");
  const orchConfigDir = path.join(xdgConfigHome, "orchestrator");
  return {
    realHome,
    paseoHome: path.join(realHome, ".local", "share", "paseo"),
    xdgConfigHome,
    batonConfigDir,
    batonRunsDir: path.join(batonConfigDir, "runs"),
    orchConfigDir,
    orchRunsDir: path.join(orchConfigDir, "runs"),
  };
}

export function validateLivePaths(
  paths,
  { allowProdHome = false, homeDir, protectedHomes } = {},
) {
  const homes =
    Array.isArray(protectedHomes) && protectedHomes.length > 0
      ? [...new Set(protectedHomes.map((h) => normalizePath(h)))]
      : getProtectedHomeDirs({ homeDir });
  const prodPaths = getProdPaths(homes[0]);
  if (allowProdHome) {
    return { ok: true, prodPaths, violations: [] };
  }

  const protectedSets = homes.map((h) => {
    const lexical = getProdPaths(h);
    const canonicalHome = realpathWithAncestor(h);
    const canonical = getProdPaths(canonicalHome);
    const exactRealHomes = [...new Set([lexical.realHome, canonical.realHome])];
    const exactXdgHomes = [
      ...new Set([
        lexical.xdgConfigHome,
        canonical.xdgConfigHome,
        realpathWithAncestor(lexical.xdgConfigHome),
      ]),
    ];
    const paseoHomes = [
      ...new Set([
        lexical.paseoHome,
        canonical.paseoHome,
        realpathWithAncestor(lexical.paseoHome),
      ]),
    ];
    const batonConfigDirs = [
      ...new Set([
        lexical.batonConfigDir,
        canonical.batonConfigDir,
        realpathWithAncestor(lexical.batonConfigDir),
      ]),
    ];
    const batonRunsDirs = [
      ...new Set([
        lexical.batonRunsDir,
        canonical.batonRunsDir,
        realpathWithAncestor(lexical.batonRunsDir),
      ]),
    ];
    const orchConfigDirs = [
      ...new Set([
        lexical.orchConfigDir,
        canonical.orchConfigDir,
        realpathWithAncestor(lexical.orchConfigDir),
      ]),
    ];
    const orchRunsDirs = [
      ...new Set([
        lexical.orchRunsDir,
        canonical.orchRunsDir,
        realpathWithAncestor(lexical.orchRunsDir),
      ]),
    ];
    return {
      exactRealHomes,
      exactXdgHomes,
      paseoHomes,
      batonConfigDirs,
      batonRunsDirs,
      orchConfigDirs,
      orchRunsDirs,
    };
  });

  const violations = [];
  const checkAgainstProtected = (name, rawValue) => {
    if (rawValue === undefined || rawValue === null || String(rawValue).trim() === "") {
      return;
    }
    const candidateVariants = new Set();
    const expandedHomes = homes;
    for (const h of expandedHomes) {
      const lex = resolveInputPath(rawValue, h);
      candidateVariants.add(lex);
      candidateVariants.add(realpathWithAncestor(lex));
    }

    for (const candidate of candidateVariants) {
      let matchedReason = null;
      for (const set of protectedSets) {
        if (set.exactRealHomes.includes(candidate)) {
          matchedReason = `matches real $HOME ${candidate}`;
          break;
        }
        if (set.exactXdgHomes.includes(candidate)) {
          matchedReason = `matches production XDG_CONFIG_HOME ${candidate}`;
          break;
        }
        const paseoMatch = set.paseoHomes.find((p) => isSameOrInside(candidate, p));
        if (paseoMatch) {
          matchedReason = `targets production Paseo home ${paseoMatch}`;
          break;
        }
        const batonCfgMatch = set.batonConfigDirs.find((p) => isSameOrInside(candidate, p));
        if (batonCfgMatch) {
          matchedReason = `targets production Baton config ${batonCfgMatch}`;
          break;
        }
        const batonRunsMatch = set.batonRunsDirs.find((p) => isSameOrInside(candidate, p));
        if (batonRunsMatch) {
          matchedReason = `targets production Baton runs ${batonRunsMatch}`;
          break;
        }
        const orchCfgMatch = set.orchConfigDirs.find((p) => isSameOrInside(candidate, p));
        if (orchCfgMatch) {
          matchedReason = `targets production Orchestrator config ${orchCfgMatch}`;
          break;
        }
        const orchRunsMatch = set.orchRunsDirs.find((p) => isSameOrInside(candidate, p));
        if (orchRunsMatch) {
          matchedReason = `targets production Orchestrator runs ${orchRunsMatch}`;
          break;
        }
      }
      if (matchedReason) {
        violations.push(`${name}=${candidate} (${matchedReason})`);
        break;
      }
    }
  };

  checkAgainstProtected("sandboxRoot", paths.sandboxRoot);
  checkAgainstProtected("PASEO_HOME", paths.paseoHome);
  checkAgainstProtected("XDG_CONFIG_HOME", paths.xdgConfigHome);
  checkAgainstProtected("BATON_CONFIG_DIR", paths.batonConfigDir);
  checkAgainstProtected("ORCH_CONFIG_DIR", paths.orchConfigDir);
  checkAgainstProtected("ORCH_RUNS_DIR", paths.orchRunsDir);
  checkAgainstProtected("ORCH_LOG_DIR", paths.orchLogDir);
  checkAgainstProtected("E2E_REPO", paths.e2eRepo);

  if (violations.length > 0) {
    throw new Error(
      [
        "Refusing to run test-paseo-live.mjs against production $HOME path(s) without --allow-prod-home:",
        ...violations.map((v) => `  - ${v}`),
        "Use --sandbox-root <tmpDir> (or ORCH_SANDBOX_ROOT) to isolate state, or pass --allow-prod-home explicitly.",
      ].join("\n"),
    );
  }

  return { ok: true, prodPaths, violations: [] };
}

export function resolveLiveConfig({
  argv = [],
  env = {},
  homeDir,
  tmpDir,
  ts = Math.floor(Date.now() / 1000),
  defaultSandboxRoot,
} = {}) {
  const parsed = parseLiveArgs(argv);
  const protectedHomes = getProtectedHomeDirs({ homeDir, env });
  const expandHomeBase =
    homeDir !== undefined && homeDir !== null && String(homeDir).trim() !== ""
      ? normalizePath(homeDir)
      : env.HOME?.trim()
        ? normalizePath(env.HOME.trim())
        : getOsHomeDir();
  const realHome =
    homeDir !== undefined && homeDir !== null && String(homeDir).trim() !== ""
      ? normalizePath(homeDir)
      : getOsHomeDir();
  const effectiveTmpDir = tmpDir ?? (env.TMPDIR?.trim() || os.tmpdir());
  const normTmp = resolveInputPath(effectiveTmpDir, expandHomeBase);

  const envSandboxRoot = env.ORCH_SANDBOX_ROOT?.trim() || "";
  let sandboxSource = "default";
  let sandboxRoot;
  if (parsed.sandboxRoot) {
    sandboxSource = "flag";
    sandboxRoot = resolveInputPath(parsed.sandboxRoot, expandHomeBase);
  } else if (envSandboxRoot) {
    sandboxSource = "env";
    sandboxRoot = resolveInputPath(envSandboxRoot, expandHomeBase);
  } else {
    sandboxRoot = resolveInputPath(
      defaultSandboxRoot || path.join(normTmp, `dpo-live-sandbox-${ts}`),
      expandHomeBase,
    );
  }

  const paseoHome = env.PASEO_HOME?.trim()
    ? resolveInputPath(env.PASEO_HOME.trim(), expandHomeBase)
    : path.join(sandboxRoot, "paseo");
  const xdgConfigHome = env.XDG_CONFIG_HOME?.trim()
    ? resolveInputPath(env.XDG_CONFIG_HOME.trim(), expandHomeBase)
    : path.join(sandboxRoot, "config");
  const batonConfigDirEnv = env.BATON_CONFIG_DIR?.trim()
    ? resolveInputPath(env.BATON_CONFIG_DIR.trim(), expandHomeBase)
    : "";
  const orchConfigDirEnv = env.ORCH_CONFIG_DIR?.trim()
    ? resolveInputPath(env.ORCH_CONFIG_DIR.trim(), expandHomeBase)
    : "";
  const orchConfigDir =
    batonConfigDirEnv ||
    orchConfigDirEnv ||
    path.join(xdgConfigHome, "orchestrator");
  const batonConfigDir = batonConfigDirEnv || orchConfigDir;
  const orchRunsDir = env.ORCH_RUNS_DIR?.trim()
    ? resolveInputPath(env.ORCH_RUNS_DIR.trim(), expandHomeBase)
    : path.join(orchConfigDir, "runs");
  const orchLogDir = env.ORCH_LOG_DIR?.trim()
    ? resolveInputPath(env.ORCH_LOG_DIR.trim(), expandHomeBase)
    : path.join(orchConfigDir, "logs");
  const e2eRepo = path.join(normTmp, `dpo-e2e-${ts}`);

  validateLivePaths(
    {
      sandboxRoot,
      paseoHome,
      xdgConfigHome,
      batonConfigDir,
      orchConfigDir: orchConfigDirEnv || orchConfigDir,
      orchRunsDir,
      orchLogDir,
      e2eRepo,
    },
    { allowProdHome: parsed.allowProdHome, protectedHomes },
  );

  return {
    sandboxRoot,
    sandboxSource,
    paseoHome,
    xdgConfigHome,
    batonConfigDir,
    orchConfigDir,
    orchRunsDir,
    orchLogDir,
    pluginId: env.PLUGIN_ID?.trim() || "baton",
    skipReload: parsed.skipReload,
    keepOnFail: parsed.keepOnFail,
    allowProdHome: parsed.allowProdHome,
    e2eTimeoutMs: Number(env.DPO_E2E_TIMEOUT_MS || 300_000),
    e2eTeam: env.E2E_TEAM?.trim() || "",
    e2eRepo,
    tmpDir: normTmp,
    realHome,
    protectedHomes,
    ts,
  };
}

export function buildSubprocessEnv(baseEnv = {}, config, extraEnv = {}) {
  const orchLogDir = config.orchLogDir ?? path.join(config.orchConfigDir, "logs");
  const batonConfigDir = config.batonConfigDir ?? config.orchConfigDir;
  return {
    ...baseEnv,
    GIT_TERMINAL_PROMPT: "0",
    LC_ALL: "C",
    PASEO_HOME: config.paseoHome,
    XDG_CONFIG_HOME: config.xdgConfigHome,
    BATON_CONFIG_DIR: batonConfigDir,
    ORCH_CONFIG_DIR: config.orchConfigDir,
    ORCH_RUNS_DIR: config.orchRunsDir,
    ORCH_LOG_DIR: orchLogDir,
    ...extraEnv,
  };
}

export function isDirectExecution(metaUrl, argvEntry = process.argv[1]) {
  if (!argvEntry) return false;
  const metaPath = path.resolve(fileURLToPath(metaUrl));
  const entryPath = path.resolve(argvEntry);
  if (metaPath === entryPath) return true;
  try {
    return realpathSync(metaPath) === realpathSync(entryPath);
  } catch {
    return false;
  }
}

function assert(cond, message) {
  if (!cond) {
    throw new Error(`ASSERTION FAILED: ${message}`);
  }
}

function log(stage, message, data) {
  const prefix = `[dpo-live][${stage}]`;
  if (data !== undefined) {
    console.log(prefix, message, typeof data === "string" ? data : JSON.stringify(data));
  } else {
    console.log(prefix, message);
  }
}

async function runCmd(cmd, args, opts = {}, config = null) {
  const env = config
    ? buildSubprocessEnv(process.env, config, opts.env ?? {})
    : { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C", ...(opts.env ?? {}) };
  const { stdout, stderr } = await execFile(cmd, args, {
    maxBuffer: 16 * 1024 * 1024,
    timeout: opts.timeout ?? 60_000,
    cwd: opts.cwd,
    env,
  });
  return { stdout: stdout ?? "", stderr: stderr ?? "" };
}

async function paseoCmd(args, opts = {}, config) {
  return await runCmd("paseo", [...args, "--home", config.paseoHome], opts, config);
}

async function paseoJson(args, opts = {}, config) {
  const { stdout } = await paseoCmd([...args, "--json"], opts, config);
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  return JSON.parse(trimmed);
}

async function loadPaseoClient() {
  const pnpmDir = path.join(REPO_ROOT, "node_modules", ".pnpm");
  const entries = await fs.readdir(pnpmDir);
  const clientPkg = entries.find((name) => name.startsWith("@getpaseo+client@"));
  if (!clientPkg) {
    throw new Error("Could not locate @getpaseo/client in node_modules/.pnpm");
  }
  const baseDir = path.join(pnpmDir, clientPkg, "node_modules", "@getpaseo", "client", "dist");
  const nodeMod = await import(pathToFileURL(path.join(baseDir, "node", "index.js")).href);
  const apiMod = await import(pathToFileURL(path.join(baseDir, "index.js")).href);
  return {
    createHostClient: nodeMod.createHostClient,
    createPaseoApi: apiMod.createPaseoApi,
  };
}

async function sleep(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function pollUntil(label, fn, { timeoutMs = 180_000, intervalMs = 2_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value !== null && value !== undefined && value !== false) {
        return value;
      }
    } catch (err) {
      lastErr = err;
    }
    await sleep(intervalMs);
  }
  throw new Error(
    `Timed out waiting for ${label} after ${timeoutMs}ms${lastErr ? ` (last error: ${lastErr.message})` : ""}`,
  );
}

function extractEntries(payload) {
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload?.entries)) return payload.entries;
  if (Array.isArray(payload?.timeline)) return payload.timeline;
  if (Array.isArray(payload?.items)) return payload.items;
  return [];
}

function extractAgents(payload) {
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload?.agents)) return payload.agents;
  if (Array.isArray(payload?.entries)) return payload.entries;
  return [];
}

async function main(argv = process.argv.slice(2), env = process.env) {
  const RUN_START_MS = Date.now();
  const TS = Math.floor(RUN_START_MS / 1000);
  // Pre-validate before creating any temporary sandbox directory on disk.
  const initialConfig = resolveLiveConfig({ argv, env, ts: TS });
  let createdDefaultSandbox = null;
  let config = initialConfig;

  if (initialConfig.sandboxSource === "default") {
    createdDefaultSandbox = await fs.mkdtemp(path.join(initialConfig.tmpDir, "dpo-live-sandbox-"));
    config = resolveLiveConfig({
      argv,
      env,
      ts: TS,
      tmpDir: initialConfig.tmpDir,
      defaultSandboxRoot: createdDefaultSandbox,
    });
  }

  try {
    validateLivePaths(
      {
        sandboxRoot: config.sandboxRoot,
        paseoHome: config.paseoHome,
        xdgConfigHome: config.xdgConfigHome,
        orchConfigDir: config.orchConfigDir,
        orchRunsDir: config.orchRunsDir,
        orchLogDir: config.orchLogDir,
        e2eRepo: config.e2eRepo,
      },
      { allowProdHome: config.allowProdHome, protectedHomes: config.protectedHomes },
    );
  } catch (err) {
    if (createdDefaultSandbox) {
      await fs.rm(createdDefaultSandbox, { recursive: true, force: true, maxRetries: 3 });
    }
    throw err;
  }

  const {
    paseoHome: PASEO_HOME,
    pluginId: PLUGIN_ID,
    skipReload: SKIP_RELOAD,
    keepOnFail: KEEP_ON_FAIL,
    e2eTimeoutMs: E2E_TIMEOUT_MS,
    e2eRepo: E2E_REPO,
    orchRunsDir: ORCH_RUNS_DIR,
  } = config;
  const runScopedCmd = (cmd, args, opts = {}) => runCmd(cmd, args, opts, config);
  const paseoScopedCmd = (args, opts = {}) => paseoCmd(args, opts, config);
  const paseoScopedJson = (args, opts = {}) => paseoJson(args, opts, config);

  let client = null;
  let e2eWorkspaceId = null;
  let e2eRunId = null;
  let captainId = null;
  let designerAgentId = null;
  let memberImplId = null;
  let memberRevId = null;
  let subCleanup = null;
  let failed = false;
  const createdAgentIds = new Set();
  const observedEvents = [];

  try {
    // ------------------------------------------------------------------
    // Stage 0 — Reload plugin and assert clean health
    // ------------------------------------------------------------------
    log("Stage 0", `Verifying plugin "${PLUGIN_ID}" on ${PASEO_HOME}`, {
      sandboxRoot: config.sandboxRoot,
      sandboxSource: config.sandboxSource,
      paseoHome: config.paseoHome,
      xdgConfigHome: config.xdgConfigHome,
      orchConfigDir: config.orchConfigDir,
      orchRunsDir: config.orchRunsDir,
      orchLogDir: config.orchLogDir,
      allowProdHome: config.allowProdHome,
    });
    if (!SKIP_RELOAD) {
      await paseoScopedCmd(["plugin", "reload", PLUGIN_ID]);
      await sleep(1_500);
    }

    const pluginLs = await paseoScopedJson(["plugin", "ls", PLUGIN_ID]);
    const pluginList = Array.isArray(pluginLs) ? pluginLs : pluginLs ? [pluginLs] : [];
    const pluginEntry = pluginList.find((p) => (p.id ?? p.plugin ?? p.name) === PLUGIN_ID) ?? pluginList[0];
    assert(pluginEntry, `Plugin "${PLUGIN_ID}" not found in paseo plugin ls`);
    const pStatus = pluginEntry.status ?? pluginEntry.STATE;
    const pEnabled = pluginEntry.enabled ?? true;
    const pError = pluginEntry.error ?? "";
    assert(pStatus === "running", `Expected plugin status=running, got "${pStatus}"`);
    assert(pEnabled === true || pEnabled === "yes", `Expected plugin enabled, got "${pEnabled}"`);
    assert(!pError || String(pError).trim() === "", `Expected empty plugin error, got "${pError}"`);

    const logsRes = await paseoScopedCmd(["plugin", "logs", PLUGIN_ID]);
    const logLines = logsRes.stdout.split("\n");
    const lastReadyIdx = logLines.findLastIndex((l) => l.includes("Plugin ready"));
    const recentLogs = lastReadyIdx >= 0 ? logLines.slice(lastReadyIdx).join("\n") : logsRes.stdout;
    assert(!/ERR_INTERNAL|assertSafeBindHost|Uncaught Exception|UnhandledRejection/i.test(recentLogs), `Plugin logs after reload contain fatal error:\n${recentLogs}`);
    log("Stage 0", "PASS — plugin running, enabled, zero errors after reload", { status: pStatus });

    // Connect @getpaseo/client over daemon owner unix socket (fallback to listen endpoint)
    const pidInfo = JSON.parse(await fs.readFile(path.join(PASEO_HOME, "paseo.pid"), "utf8"));
    const clientId = (await fs.readFile(path.join(PASEO_HOME, "cli-client-id"), "utf8")).trim();
    const { createHostClient, createPaseoApi } = await loadPaseoClient();
    const endpoint = pidInfo.ownerEndpoint ? `unix://${pidInfo.ownerEndpoint}` : pidInfo.listen;
    client = createHostClient(endpoint, {
      clientId,
      clientType: "cli",
      connectTimeoutMs: 10_000,
      reconnect: { enabled: false },
    });
    await client.connect();
    const api = createPaseoApi(client);
    log("Stage 0", `Connected @getpaseo/client via ${endpoint}`);

    const invoke = (method, input = {}) => client.invokePluginRpc(PLUGIN_ID, method, input);
    const inspectAgent = async (agentId) => {
      const res = await api.agents.ref(agentId).refresh();
      return res?.agent ?? null;
    };

    // ------------------------------------------------------------------
    // Stage 1 — Prepare isolated E2E Git workspace with baseline dirty file
    // ------------------------------------------------------------------
    await fs.mkdir(E2E_REPO, { recursive: true });
    await runScopedCmd("git", ["init", "-b", "main"], { cwd: E2E_REPO });
    await runScopedCmd("git", ["config", "user.name", "dpo-e2e"], { cwd: E2E_REPO });
    await runScopedCmd("git", ["config", "user.email", "dpo-e2e@local"], { cwd: E2E_REPO });
    await runScopedCmd("git", ["config", "commit.gpgsign", "false"], { cwd: E2E_REPO });
    await fs.writeFile(path.join(E2E_REPO, "README.md"), "# E2E Fixture\n", "utf8");
    await runScopedCmd("git", ["add", "README.md"], { cwd: E2E_REPO });
    await runScopedCmd("git", ["commit", "-m", "chore: initial commit"], { cwd: E2E_REPO });
    await fs.writeFile(path.join(E2E_REPO, "untracked-baseline.txt"), "pre-existing dirty file\n", "utf8");
    const headSha = (await runScopedCmd("git", ["rev-parse", "HEAD"], { cwd: E2E_REPO })).stdout.trim();
    assert(/^[0-9a-f]{40}$/.test(headSha), `Invalid initial HEAD SHA: ${headSha}`);

    const wsCreated = await paseoScopedJson([
      "workspace",
      "create",
      "--isolation",
      "local",
      "--path",
      E2E_REPO,
      "--title",
      `dpo-e2e-${TS}`,
      "--no-background",
    ]);
    e2eWorkspaceId = wsCreated?.id ?? wsCreated?.workspaceId ?? wsCreated?.workspace?.id;
    assert(typeof e2eWorkspaceId === "string" && e2eWorkspaceId.length > 0, `Failed to get workspaceId from: ${JSON.stringify(wsCreated)}`);
    // Wait briefly until daemon/plugin workspace listing observes the new workspace
    await pollUntil(
      `workspace ${e2eWorkspaceId} visible in orch.catalog`,
      async () => {
        const cat = await invoke("orch.catalog", {});
        return (cat?.workspaces ?? []).some((ws) => ws.id === e2eWorkspaceId) || null;
      },
      { timeoutMs: 15_000, intervalMs: 500 },
    );
    log("Stage 1", "PASS — created isolated E2E repo + baseline dirty file", {
      e2eRepo: E2E_REPO,
      headSha: headSha.slice(0, 12),
      e2eWorkspaceId,
    });

    // ------------------------------------------------------------------
    // Stage 2 — Plugin RPC, OCC, Team Designer & Subscription invariants
    // ------------------------------------------------------------------
    const wake = await invoke("orch.wake", {});
    assert(wake?.ok === true && typeof wake.bootId === "string" && wake.bootId.length > 0, `orch.wake failed: ${JSON.stringify(wake)}`);
    log("Stage 2.1a", "orch.wake PASS", { bootId: wake.bootId });

    const catalog = await invoke("orch.catalog", { refresh: true });
    const readyProviders = (catalog?.providers ?? []).filter((p) => p.ready === true);
    assert(readyProviders.length > 0, `Expected at least one ready provider in orch.catalog, got ${JSON.stringify(catalog?.providers)}`);
    const hosts = catalog?.hosts ?? [];
    assert(hosts.some((h) => h.hostId === "local"), `Expected local host in orch.catalog`);
    const onlineRemoteHosts = hosts.filter((h) => h.hostId !== "local" && h.online);
    for (const rh of onlineRemoteHosts) {
      assert(typeof rh.serverId === "string" && rh.serverId.length > 0, `Online remote host "${rh.hostId}" missing real serverId`);
    }
    log("Stage 2.1b", "orch.catalog(refresh:true) PASS", {
      readyProviders: readyProviders.map((p) => p.provider),
      hosts: hosts.map((h) => ({ hostId: h.hostId, online: h.online, serverId: h.serverId ?? null })),
      mcpStatus: catalog?.mcpStatus,
    });

    const teamsRead = await invoke("orch.teams.read", {});
    assert(typeof teamsRead?.revision === "string" && teamsRead.revision.length > 0, `Expected non-empty revision in orch.teams.read, got ${JSON.stringify(teamsRead?.revision)}`);
    const teamNames = (teamsRead.teams ?? []).map((t) => t.name);
    assert(teamNames.length > 0, "Expected at least one team in orch.teams.read");

    let occRejected = false;
    try {
      await invoke("orch.teams.save", { teams: teamsRead.teams, revision: "stale-rev" });
    } catch (err) {
      const msg = err?.message ?? String(err);
      if (/ERR_CONFLICT/i.test(msg)) occRejected = true;
      else throw new Error(`Expected ERR_CONFLICT on stale revision, got: ${msg}`);
    }
    assert(occRejected, "orch.teams.save with stale revision did NOT throw ERR_CONFLICT");
    log("Stage 2.2", "orch.teams.read + stale revision ERR_CONFLICT PASS", {
      revision: teamsRead.revision,
      teams: teamNames,
    });

    // Stage 2.3: Team Designer async job + status polling (M1-4, AUD-01 + AUD-17)
    let assist = await invoke("orch.teams.assist", {
      workspaceId: e2eWorkspaceId,
      async: true,
      ...(designerAgentId ? { agentId: designerAgentId } : {}),
      message: "请调用 orch_config_read 列出当前所有团队名称，不要修改配置。",
    });
    if (assist?.agentId) {
      designerAgentId = assist.agentId;
      createdAgentIds.add(designerAgentId);
    }
    if (assist?.status === "running") {
      assert(typeof assist.jobId === "string" && assist.jobId.length > 0, `Expected non-empty jobId while running, got ${JSON.stringify(assist)}`);
      assist = await pollUntil(
        `orch.teams.assist.status(${assist.jobId})`,
        async () => {
          const st = await invoke("orch.teams.assist.status", { jobId: assist.jobId });
          if (st?.agentId) {
            designerAgentId = st.agentId;
            createdAgentIds.add(designerAgentId);
          }
          return st && st.status !== "running" ? st : null;
        },
        { timeoutMs: 120_000, intervalMs: 1_000 },
      );
    }
    assert(assist?.turnStatus === "completed", `Expected Designer turnStatus=completed, got ${JSON.stringify(assist)}`);
    assert(assist?.updated === false, `Expected Designer updated=false, got ${assist?.updated}`);
    const matchedTeamInReply = teamNames.some((name) => String(assist.reply || "").includes(name));
    assert(matchedTeamInReply, `Designer reply did not list real team names (${teamNames.join(", ")}). Got: ${assist?.reply}`);
    log("Stage 2.3", "orch.teams.assist(orch_config_read) PASS", {
      jobId: assist.jobId,
      status: assist.status,
      designerAgentId,
      turnStatus: assist.turnStatus,
      replySnippet: String(assist.reply).slice(0, 140),
    });

    // Stage 2.4: Subscription rejects empty runId
    const emptySubAc = new AbortController();
    const emptySubRejected = await new Promise((resolve) => {
      let settled = false;
      const finish = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        emptySubAc.abort();
        resolve(val);
      };
      const timer = setTimeout(() => finish(false), 4_000);
      try {
        const sub = client.observePluginRpc(
          PLUGIN_ID,
          "orch.run.events",
          { runId: "" },
          { signal: emptySubAc.signal },
        );
        if (typeof sub.subscribe === "function") {
          sub.subscribe({
            snapshot: () => finish(false),
            update: () => finish(false),
            error: () => finish(true),
          });
        } else {
          finish(false);
        }
        if (typeof sub.onError === "function") {
          sub.onError(() => finish(true));
        }
        if (sub.ready && typeof sub.ready.then === "function") {
          void sub.ready.then(
            () => undefined,
            () => finish(true),
          );
        } else if (typeof sub.waitUntilReady === "function") {
          void sub.waitUntilReady(3_500).then(
            () => undefined,
            () => finish(true),
          );
        }
      } catch {
        finish(true);
      }
    });
    assert(emptySubRejected, "Expected orch.run.events({ runId: '' }) to be rejected");
    log("Stage 2.4a", "orch.run.events empty runId rejected PASS");

    // ------------------------------------------------------------------
    // Stage 3 — Real Captain creation & metadata binding
    // ------------------------------------------------------------------
    const chosenTeam =
      config.e2eTeam ||
      teamNames.find((n) => n === "mixed-team") ||
      teamNames[0];
    const captainCreated = await invoke("orch.captain.create", {
      workspaceId: e2eWorkspaceId,
      teamName: chosenTeam,
      mode: "contract",
      gate: "auto",
    });
    assert(captainCreated?.ok === true && captainCreated.agentId, `orch.captain.create failed: ${JSON.stringify(captainCreated)}`);
    captainId = captainCreated.agentId;
    createdAgentIds.add(captainId);

    const captainInspect = await inspectAgent(captainId);
    const capMeta = captainInspect?.metadata ?? {};
    assert(capMeta["orchestrator.captain"] === true, `Expected metadata['orchestrator.captain']=true, got ${JSON.stringify(capMeta)}`);
    assert(capMeta["orchestrator.team"] === chosenTeam, `Expected metadata['orchestrator.team']='${chosenTeam}', got ${JSON.stringify(capMeta)}`);
    assert(capMeta["orchestrator.mode"] === "contract", `Expected metadata['orchestrator.mode']='contract', got ${JSON.stringify(capMeta)}`);
    assert(capMeta["orchestrator.gate"] === "auto", `Expected metadata['orchestrator.gate']='auto', got ${JSON.stringify(capMeta)}`);
    assert(capMeta["hostId"] === "local", `Expected metadata.hostId='local', got ${JSON.stringify(capMeta)}`);
    log("Stage 3", "PASS — Captain created with full metadata binding", {
      captainId,
      team: chosenTeam,
      provider: `${captainCreated.provider}/${captainCreated.model}`,
      metadata: capMeta,
      labels: captainInspect?.labels ?? {},
    });

    // ------------------------------------------------------------------
    // Stage 4 — Dual-task run, worktree isolation, member_verdict & auto-wakeup
    // ------------------------------------------------------------------
    const prompt = [
      "请为当前仓库创建 orchestrator run（mode=contract, gate=auto），添加 2 个任务：",
      "1) t-impl（kind=implementation, isolation=worktree, inScope=['hello.txt'], verifyCommands=['grep -q ok hello.txt']）：在工作树写入 hello.txt 内容为 ok；",
      "2) t-rev（kind=review, after=['t-impl'], reviewedTaskId='t-impl', 使用与 t-impl 不同的独立角色）：审查 t-impl 并通过 member_verdict 提交结论。",
      "创建并添加任务后立即结束本回合，等待系统事件唤醒。",
    ].join("\n");
    await paseoScopedCmd(["send", "--no-wait", captainId, prompt]);
    log("Stage 4.1", "Sent orchestration instruction to Captain (--no-wait); waiting for run creation...");

    const runSummary = await pollUntil(
      "Captain to create E2E run for " + E2E_REPO,
      async () => {
        const res = await invoke("orch.runs.list", { includeClosed: false });
        const match = (res?.runs ?? []).find(
          (r) => normalizePath(r.repoRoot) === normalizePath(E2E_REPO),
        );
        return match ?? null;
      },
      { timeoutMs: 120_000, intervalMs: 2_000 },
    );
    e2eRunId = runSummary.runId;
    log("Stage 4.1", "PASS — Run created by Captain", { e2eRunId, mode: runSummary.mode, gate: runSummary.gate });

    // Attach live event subscription for Stage 2.4b
    const subAc = new AbortController();
    const liveSub = client.observePluginRpc(
      PLUGIN_ID,
      "orch.run.events",
      { runId: e2eRunId },
      { signal: subAc.signal },
    );
    const seenSeqs = new Set();
    let monotonicOk = true;
    let lastSeq = -1;
    const handleSubEvent = (ev) => {
      const payload = ev?.event ?? ev?.data ?? ev;
      if (payload && typeof payload.seq === "number") {
        if (seenSeqs.has(payload.seq) || payload.seq <= lastSeq) monotonicOk = false;
        seenSeqs.add(payload.seq);
        lastSeq = Math.max(lastSeq, payload.seq);
        observedEvents.push(payload);
      }
    };
    if (typeof liveSub.subscribe === "function") {
      liveSub.subscribe({
        snapshot: () => undefined,
        update: (msg) => handleSubEvent(msg?.payload ?? msg),
        error: () => undefined,
      });
    } else if (typeof liveSub.onEvent === "function") {
      liveSub.onEvent(handleSubEvent);
    }
    subCleanup = () => {
      subAc.abort();
      liveSub.dispose?.();
    };

    // Wait for t-impl member to spawn & verify strict worktree cwd isolation (AUD-02 + AUD-14)
    const implCheck = await pollUntil(
      "t-impl member agent spawn and cwd inspection",
      async () => {
        const detail = await invoke("orch.run.detail", { runId: e2eRunId });
        const task = detail?.run?.tasks?.["t-impl"];
        if (!task) return null;
        const leases = Object.values(detail?.run?.leases ?? {});
        const implLease = leases.find((l) => l.taskId === "t-impl" && l.agentRef?.agentId);
        const agentId = implLease?.agentRef?.agentId ?? task.authorAgentRef?.agentId;
        if (!agentId) return null;
        createdAgentIds.add(agentId);
        const inspect = await inspectAgent(agentId);
        if (!inspect) return null;
        return { detail, task, implLease, agentId, inspect };
      },
      { timeoutMs: 120_000, intervalMs: 2_000 },
    );

    memberImplId = implCheck.agentId;
    const expectedWt = normalizePath(path.join(E2E_REPO, ".baton", "wt", e2eRunId, "t-impl"));
    const legacyExpectedWt = normalizePath(path.join(E2E_REPO, ".orchestrator", "wt", e2eRunId, "t-impl"));
    const actualCwd = normalizePath(implCheck.inspect.cwd);
    assert(
      actualCwd === expectedWt || actualCwd === legacyExpectedWt,
      `AUD-02 VIOLATION: memberImpl "${memberImplId}" cwd "${actualCwd}" !== expected worktree "${expectedWt}" (legacy "${legacyExpectedWt}", main repo: "${normalizePath(E2E_REPO)}")`,
    );
    assert(
      actualCwd !== normalizePath(E2E_REPO),
      `AUD-02 VIOLATION: memberImpl cwd fell back to main repo root "${actualCwd}"`,
    );
    assert(
      implCheck.inspect.metadata?.hostId === "local",
      `Expected memberImpl metadata.hostId='local', got ${JSON.stringify(implCheck.inspect.metadata)}`,
    );
    assert(
      implCheck.inspect.labels?.["orchestrator.parent"] === captainId,
      `Expected memberImpl labels['orchestrator.parent']='${captainId}', got ${JSON.stringify(implCheck.inspect.labels)}`,
    );
    // Main repo must still not contain hello.txt yet (unless already merged before our poll)
    const implStatus = implCheck.task.status;
    if (implStatus !== "done") {
      assert(!existsSync(path.join(E2E_REPO, "hello.txt")), "hello.txt leaked into main repo before merge!");
    }
    assert(existsSync(path.join(E2E_REPO, "untracked-baseline.txt")), "baseline dirty file untracked-baseline.txt disappeared!");
    log("Stage 4.2", "PASS — memberImpl strict worktree isolation verified", {
      memberImplId,
      actualCwd,
      expectedWt,
      hostId: implCheck.inspect.metadata?.hostId,
      parentLabel: implCheck.inspect.labels?.["orchestrator.parent"],
    });

    // Wait for t-impl done, t-rev done (independent role), and mergeQueue merged
    const finalDetail = await pollUntil(
      "t-impl done, t-rev done, and mergeQueue merged",
      async () => {
        const detail = await invoke("orch.run.detail", { runId: e2eRunId });
        const run = detail?.run;
        if (!run) return null;
        for (const m of Object.values(run.members ?? {})) {
          if (m?.agentRef?.agentId) createdAgentIds.add(m.agentRef.agentId);
        }
        const tImpl = run.tasks?.["t-impl"];
        const tRev = run.tasks?.["t-rev"];
        const revLease = Object.values(run.leases ?? {}).find((l) => l.taskId === "t-rev" && l.agentRef?.agentId);
        if (revLease?.agentRef?.agentId) {
          memberRevId = revLease.agentRef.agentId;
          createdAgentIds.add(memberRevId);
        }
        const mq = (run.mergeQueue ?? []).find((e) => e.taskId === "t-impl");
        if (tImpl?.status === "failed" || tImpl?.status === "escalated") {
          throw new Error(`t-impl entered terminal failure state "${tImpl.status}"`);
        }
        if (tRev?.status === "failed" || tRev?.status === "escalated") {
          throw new Error(`t-rev entered terminal failure state "${tRev.status}"`);
        }
        if (mq?.status === "conflict" || mq?.status === "smoke_failed" || mq?.status === "failed") {
          throw new Error(`mergeQueue entry for t-impl failed with status "${mq.status}"`);
        }
        if (tImpl?.status === "done" && tRev?.status === "done" && mq?.status === "merged") {
          return detail;
        }
        return null;
      },
      { timeoutMs: E2E_TIMEOUT_MS, intervalMs: 3_000 },
    );

    const tImpl = finalDetail.run.tasks["t-impl"];
    const tRev = finalDetail.run.tasks["t-rev"];
    const implAuthorRole = tImpl.authorRole;
    const revRole = tRev.verdict?.reviewerRole ?? tRev.authorRole ?? null;
    assert(
      implAuthorRole && revRole && implAuthorRole !== revRole,
      `Expected independent reviewer role; got impl=${implAuthorRole}, rev=${revRole}`,
    );
    assert(
      tRev.verdict?.verdict === "pass",
      `Expected t-rev verdict="pass", got ${JSON.stringify(tRev.verdict)}`,
    );
    log("Stage 4.3-4.4", "PASS — t-impl done, independent t-rev verdict pass, mergeQueue merged", {
      implAuthorRole,
      revRole,
      memberRevId,
      verdict: tRev.verdict,
      mergeQueue: finalDetail.run.mergeQueue,
    });

    // Wait briefly for Captain automatic event wake-up (AUD-03)
    const wakeEvidence = await pollUntil(
      "Captain automatic event wake-up log entry",
      async () => {
        const timeline = await api.agents.ref(captainId).timeline.refetch({
          direction: "tail",
          limit: 50,
          projection: "projected",
        });
        const entries = extractEntries(timeline);
        const texts = entries
          .map((e) => {
            const item = e?.item ?? e;
            const role = item?.type ?? "entry";
            const text = typeof item?.text === "string" ? item.text : JSON.stringify(item);
            return `[${role}] ${text}`;
          });
        const userLike = entries.filter((e) => (e?.item?.type ?? e?.type) === "user_message");
        const matched = texts.filter((s) =>
          /t-impl|t-rev|merge\.succeeded|review\.verdict|task\.completed|自动唤醒|已合并|全部任务|Orchestrator|Orchestrator/i.test(s),
        );
        // Require at least 2 user_message entries (initial human prompt + kernel wake-up notice)
        if (userLike.length >= 2 && matched.length >= 2) {
          return {
            userMessageCount: userLike.length,
            excerpts: matched.slice(-4).map((s) => s.slice(0, 260)),
          };
        }
        return null;
      },
      { timeoutMs: 45_000, intervalMs: 2_000 },
    );
    log("Stage 4.5", "PASS — Captain auto-wakeup confirmed in timeline without human follow-up", wakeEvidence);

    // Stage 4.6: deliver fails on dirty repo, succeeds on clean repo (AUD-08 + AUD-24)
    const dirtyDeliver = await invoke("orch.merge.action", {
      runId: e2eRunId,
      action: "deliver",
      requireClean: true,
    });
    assert(
      dirtyDeliver?.action === "deliver" &&
        dirtyDeliver?.delivery?.ok === false &&
        /dirty|changed entries/i.test(String(dirtyDeliver?.delivery?.error ?? "")),
      `Expected dirty deliver to reject with dirty-tree error, got ${JSON.stringify(dirtyDeliver)}`,
    );
    await fs.rm(path.join(E2E_REPO, "untracked-baseline.txt"), { force: true });
    const cleanDeliver = await invoke("orch.merge.action", {
      runId: e2eRunId,
      action: "deliver",
      requireClean: true,
    });
    assert(
      cleanDeliver?.action === "deliver" && cleanDeliver?.delivery?.ok === true,
      `Expected clean deliver to return ok=true, got ${JSON.stringify(cleanDeliver)}`,
    );
    const deliveredContent = (await runScopedCmd("git", ["show", "main:hello.txt"], { cwd: E2E_REPO })).stdout.trim();
    assert(deliveredContent === "ok", `Expected main:hello.txt === "ok", got "${deliveredContent}"`);
    log("Stage 4.6", "PASS — dirty deliver rejected, clean deliver merged to main", {
      dirtyError: dirtyDeliver.delivery.error,
      cleanCommit: cleanDeliver.delivery.commit,
      helloTxt: deliveredContent,
    });

    // ------------------------------------------------------------------
    // Stage 5 — RPC list isolation & detail truncation metadata
    // ------------------------------------------------------------------
    const openList = await invoke("orch.runs.list", { includeClosed: false });
    const allList = await invoke("orch.runs.list", { includeClosed: true });
    assert((openList?.runs ?? []).some((r) => r.runId === e2eRunId), "Expected e2eRunId in open runs list");
    assert((allList?.runs ?? []).some((r) => r.runId === e2eRunId), "Expected e2eRunId in all runs list");
    assert(typeof finalDetail.eventsTruncated === "boolean", `Expected boolean eventsTruncated, got ${typeof finalDetail.eventsTruncated}`);
    assert(typeof finalDetail.totalEvents === "number" && finalDetail.totalEvents >= (finalDetail.events?.length ?? 0), `Invalid totalEvents=${finalDetail.totalEvents}`);
    assert(monotonicOk, "Observed live subscription events had duplicate or non-monotonic seq");
    log("Stage 5", "PASS — runs list, detail truncation metadata & live subscription verified", {
      eventsTruncated: finalDetail.eventsTruncated,
      totalEvents: finalDetail.totalEvents,
      observedLiveCount: observedEvents.length,
    });
  } catch (err) {
    failed = true;
    console.error("[dpo-live][FAIL]", err);
    throw err;
  } finally {
    if (subCleanup) {
      try {
        subCleanup();
      } catch {
        // ignore
      }
    }
    if (failed && KEEP_ON_FAIL) {
      log("Stage 6", "Skipping cleanup because --keep-on-fail was set", { e2eRepo: E2E_REPO, e2eRunId, createdAgentIds: [...createdAgentIds] });
    } else {
      log("Stage 6", "Cleaning up E2E run, worktrees, agents, workspace and temp files...");
      // 6.1 Close run(s) matching E2E_REPO + GC worktrees
      if (client) {
        try {
          const runsToClose = new Set();
          if (e2eRunId) runsToClose.add(e2eRunId);
          const openRes = await client.invokePluginRpc(PLUGIN_ID, "orch.runs.list", { includeClosed: false });
          for (const r of openRes?.runs ?? []) {
            if (normalizePath(r.repoRoot) === normalizePath(E2E_REPO)) {
              runsToClose.add(r.runId);
              if (!e2eRunId) e2eRunId = r.runId;
            }
          }
          for (const rid of runsToClose) {
            try {
              const det = await client.invokePluginRpc(PLUGIN_ID, "orch.run.detail", { runId: rid });
              for (const m of Object.values(det?.run?.members ?? {})) {
                if (m?.agentRef?.agentId) createdAgentIds.add(m.agentRef.agentId);
              }
              for (const l of Object.values(det?.run?.leases ?? {})) {
                if (l?.agentRef?.agentId) createdAgentIds.add(l.agentRef.agentId);
              }
            } catch {
              // ignore detail errors during cleanup
            }
            await client.invokePluginRpc(PLUGIN_ID, "orch.run.control", {
              runId: rid,
              action: "close",
              reason: "e2e cleanup",
            });
            const closedList = await client.invokePluginRpc(PLUGIN_ID, "orch.runs.list", { includeClosed: false });
            assert(!(closedList?.runs ?? []).some((r) => r.runId === rid), `Closed run ${rid} still present in includeClosed:false list`);
            const gcRes = await client.invokePluginRpc(PLUGIN_ID, "orch.run.control", {
              runId: rid,
              action: "gc",
            });
            log("Stage 6.1", `Closed run ${rid} and ran GC`, gcRes);
            const runCleanupPath = resolveRunCleanupPath(ORCH_RUNS_DIR, rid);
            await fs.rm(runCleanupPath, { recursive: true, force: true, maxRetries: 3 });
          }
        } catch (err) {
          console.warn("[dpo-live][Stage 6.1] warn:", err?.message ?? err);
        }
      }

      // 6.2 Discover any stray agents created for this E2E repo/run
      try {
        const ls = await paseoScopedJson(["ls"]);
        for (const ag of extractAgents(ls)) {
          const id = ag.id ?? ag.agentId;
          if (!id) continue;
          const cwd = ag.cwd ? normalizePath(ag.cwd) : "";
          const name = String(ag.name ?? ag.title ?? "");
          const createdMatch =
            (cwd && cwd.startsWith(normalizePath(E2E_REPO))) ||
            (e2eRunId && JSON.stringify(ag).includes(e2eRunId)) ||
            (name.includes("Orchestrator Team Designer") && ag.createdAt && Date.parse(ag.createdAt) >= RUN_START_MS - 5_000);
          if (createdMatch) createdAgentIds.add(id);
        }
      } catch (err) {
        console.warn("[dpo-live][Stage 6.2] ls scan warn:", err?.message ?? err);
      }

      for (const id of createdAgentIds) {
        try {
          await paseoScopedCmd(["delete", id]);
        } catch {
          try {
            await paseoScopedCmd(["archive", id]);
          } catch (err2) {
            console.warn(`[dpo-live][Stage 6.2] failed to delete/archive ${id}:`, err2?.message ?? err2);
          }
        }
      }

      if (e2eWorkspaceId) {
        try {
          await paseoScopedCmd(["workspace", "archive", e2eWorkspaceId]);
        } catch (err) {
          console.warn("[dpo-live][Stage 6.2] workspace archive warn:", err?.message ?? err);
        }
      }

      await fs.rm(E2E_REPO, { recursive: true, force: true, maxRetries: 3 });
      if (e2eRunId) {
        try {
          const runCleanupPath = resolveRunCleanupPath(ORCH_RUNS_DIR, e2eRunId);
          await fs.rm(runCleanupPath, { recursive: true, force: true, maxRetries: 3 });
        } catch (err) {
          console.warn("[dpo-live][Stage 6.2] run cleanup warn:", err?.message ?? err);
        }
      }

      // 6.3 Final cleanliness check
      try {
        const afterLs = await paseoScopedJson(["ls"]);
        const remaining = extractAgents(afterLs).filter((ag) => {
          const id = ag.id ?? ag.agentId;
          const blob = JSON.stringify(ag);
          return (
            (id && createdAgentIds.has(id)) ||
            blob.includes(`dpo-e2e-${TS}`) ||
            (e2eRunId && blob.includes(e2eRunId))
          );
        });
        log("Stage 6.3", "Final paseo ls check", { remainingCount: remaining.length });
        if (remaining.length > 0 && !failed) {
          throw new Error(`Test agents remained in paseo ls: ${JSON.stringify(remaining)}`);
        }
      } catch (err) {
        console.warn("[dpo-live][Stage 6.3] warn:", err?.message ?? err);
      }

      if (createdDefaultSandbox) {
        await fs.rm(createdDefaultSandbox, { recursive: true, force: true, maxRetries: 3 });
      }
    }

    if (client) {
      try {
        await client.close?.();
      } catch {
        // ignore
      }
    }
  }
}

if (isDirectExecution(import.meta.url)) {
  main().catch((err) => {
    console.error("[dpo-live][FAIL]", err?.message ?? err);
    process.exit(1);
  });
}
