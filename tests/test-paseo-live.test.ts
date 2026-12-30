import { execFile as execFileCb } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import {
  buildSubprocessEnv,
  getProdPaths,
  isDirectExecution,
  parseLiveArgs,
  realpathWithAncestor,
  resolveLiveConfig,
  resolveRunCleanupPath,
  validateLivePaths,
} from "../scripts/test-paseo-live.mjs";

const execFile = promisify(execFileCb);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = path.resolve(__dirname, "..", "scripts", "test-paseo-live.mjs");
const SCRIPT_URL = pathToFileURL(SCRIPT_PATH).href;
const FAKE_HOME = "/home/tester";
const FAKE_TMP = "/tmp/live-test-tmp";
const FIXED_TS = 1700000000;

describe("test-paseo-live sandbox isolation and safety guards", () => {
  it("derives PASEO_HOME, XDG_CONFIG_HOME, ORCH_CONFIG_DIR and ORCH_RUNS_DIR from default temp sandbox", () => {
    const config = resolveLiveConfig({
      argv: [],
      env: {},
      homeDir: FAKE_HOME,
      tmpDir: FAKE_TMP,
      ts: FIXED_TS,
    });

    const expectedRoot = path.join(FAKE_TMP, `dpo-live-sandbox-${FIXED_TS}`);
    expect(config.sandboxSource).toBe("default");
    expect(config.sandboxRoot).toBe(expectedRoot);
    expect(config.paseoHome).toBe(path.join(expectedRoot, "paseo"));
    expect(config.xdgConfigHome).toBe(path.join(expectedRoot, "config"));
    expect(config.orchConfigDir).toBe(path.join(expectedRoot, "config", "orchestrator"));
    expect(config.orchRunsDir).toBe(path.join(expectedRoot, "config", "orchestrator", "runs"));
    expect(config.orchLogDir).toBe(path.join(expectedRoot, "config", "orchestrator", "logs"));
    expect(config.e2eRepo).toBe(path.join(FAKE_TMP, `dpo-e2e-${FIXED_TS}`));
    expect(config.pluginId).toBe("baton");
    expect(config.allowProdHome).toBe(false);

    const prod = getProdPaths(FAKE_HOME);
    expect(config.paseoHome).not.toBe(prod.paseoHome);
    expect(config.xdgConfigHome).not.toBe(prod.xdgConfigHome);
    expect(config.batonConfigDir).not.toBe(prod.batonConfigDir);
    expect(config.orchRunsDir).not.toBe(prod.orchRunsDir);
    expect(config.orchRunsDir).not.toBe(prod.batonRunsDir);
  });

  it("supports explicit --sandbox-root flag, --sandbox-root= syntax, and ORCH_SANDBOX_ROOT env", () => {
    const flagConfig = resolveLiveConfig({
      argv: ["--sandbox-root", "/tmp/explicit-sb/", "--skip-reload", "--keep-on-fail"],
      env: { ORCH_SANDBOX_ROOT: "/tmp/env-sb" },
      homeDir: FAKE_HOME,
      tmpDir: FAKE_TMP,
      ts: FIXED_TS,
    });
    expect(flagConfig.sandboxSource).toBe("flag");
    expect(flagConfig.sandboxRoot).toBe("/tmp/explicit-sb");
    expect(flagConfig.paseoHome).toBe("/tmp/explicit-sb/paseo");
    expect(flagConfig.xdgConfigHome).toBe("/tmp/explicit-sb/config");
    expect(flagConfig.orchRunsDir).toBe("/tmp/explicit-sb/config/orchestrator/runs");
    expect(flagConfig.skipReload).toBe(true);
    expect(flagConfig.keepOnFail).toBe(true);

    const eqConfig = resolveLiveConfig({
      argv: ["--sandbox-root=/tmp/eq-sb"],
      env: {},
      homeDir: FAKE_HOME,
      tmpDir: FAKE_TMP,
      ts: FIXED_TS,
    });
    expect(eqConfig.sandboxSource).toBe("flag");
    expect(eqConfig.sandboxRoot).toBe("/tmp/eq-sb");

    const envConfig = resolveLiveConfig({
      argv: [],
      env: { ORCH_SANDBOX_ROOT: "/tmp/env-sb" },
      homeDir: FAKE_HOME,
      tmpDir: FAKE_TMP,
      ts: FIXED_TS,
    });
    expect(envConfig.sandboxSource).toBe("env");
    expect(envConfig.sandboxRoot).toBe("/tmp/env-sb");
    expect(envConfig.paseoHome).toBe("/tmp/env-sb/paseo");
    expect(envConfig.xdgConfigHome).toBe("/tmp/env-sb/config");
    expect(envConfig.orchRunsDir).toBe("/tmp/env-sb/config/orchestrator/runs");

    // XDG_CONFIG_HOME override cascades into ORCH_CONFIG_DIR, ORCH_RUNS_DIR and ORCH_LOG_DIR when unset
    const xdgCascade = resolveLiveConfig({
      argv: ["--sandbox-root", "/tmp/sb-cascade"],
      env: { XDG_CONFIG_HOME: "/tmp/custom-xdg" },
      homeDir: FAKE_HOME,
      tmpDir: FAKE_TMP,
      ts: FIXED_TS,
    });
    expect(xdgCascade.xdgConfigHome).toBe("/tmp/custom-xdg");
    expect(xdgCascade.orchConfigDir).toBe("/tmp/custom-xdg/orchestrator");
    expect(xdgCascade.orchRunsDir).toBe("/tmp/custom-xdg/orchestrator/runs");
    expect(xdgCascade.orchLogDir).toBe("/tmp/custom-xdg/orchestrator/logs");

    // ORCH_CONFIG_DIR override cascades into ORCH_RUNS_DIR and ORCH_LOG_DIR when unset
    const orchCfgCascade = resolveLiveConfig({
      argv: ["--sandbox-root", "/tmp/sb-cfg-cascade"],
      env: { ORCH_CONFIG_DIR: "/tmp/iso-orch-cfg" },
      homeDir: FAKE_HOME,
      tmpDir: FAKE_TMP,
      ts: FIXED_TS,
    });
    expect(orchCfgCascade.orchConfigDir).toBe("/tmp/iso-orch-cfg");
    expect(orchCfgCascade.orchRunsDir).toBe("/tmp/iso-orch-cfg/runs");
    expect(orchCfgCascade.orchLogDir).toBe("/tmp/iso-orch-cfg/logs");

    // Explicit ORCH_LOG_DIR override is preserved
    const orchLogOverride = resolveLiveConfig({
      argv: ["--sandbox-root", "/tmp/sb-log-override"],
      env: { ORCH_CONFIG_DIR: "/tmp/iso-orch-cfg", ORCH_LOG_DIR: "/tmp/iso-logs" },
      homeDir: FAKE_HOME,
      tmpDir: FAKE_TMP,
      ts: FIXED_TS,
    });
    expect(orchLogOverride.orchLogDir).toBe("/tmp/iso-logs");
  });

  it("rejects missing --sandbox-root values", () => {
    expect(() => parseLiveArgs(["--sandbox-root"])).toThrow(/--sandbox-root/);
    expect(() => parseLiveArgs(["--sandbox-root", "--skip-reload"])).toThrow(/--sandbox-root/);
    expect(() => parseLiveArgs(["--sandbox-root="])).toThrow(/--sandbox-root=/);
  });

  it("propagates isolated PASEO_HOME, XDG_CONFIG_HOME, ORCH_CONFIG_DIR, ORCH_RUNS_DIR and ORCH_LOG_DIR to subprocess env", () => {
    const config = resolveLiveConfig({
      argv: ["--sandbox-root", "/tmp/child-sb"],
      env: {},
      homeDir: FAKE_HOME,
      tmpDir: FAKE_TMP,
      ts: FIXED_TS,
    });

    const childEnv = buildSubprocessEnv(
      {
        PATH: "/usr/bin",
        PASEO_HOME: `${FAKE_HOME}/.local/share/paseo`,
        XDG_CONFIG_HOME: `${FAKE_HOME}/.config`,
        BATON_CONFIG_DIR: `${FAKE_HOME}/.config/baton`,
        ORCH_CONFIG_DIR: `${FAKE_HOME}/.config/orchestrator`,
        ORCH_RUNS_DIR: `${FAKE_HOME}/.config/orchestrator/runs`,
        ORCH_LOG_DIR: `${FAKE_HOME}/.config/orchestrator/logs`,
      },
      config,
      { CUSTOM_FLAG: "1" },
    );

    expect(childEnv.PATH).toBe("/usr/bin");
    expect(childEnv.CUSTOM_FLAG).toBe("1");
    expect(childEnv.GIT_TERMINAL_PROMPT).toBe("0");
    expect(childEnv.LC_ALL).toBe("C");
    expect(childEnv.PASEO_HOME).toBe("/tmp/child-sb/paseo");
    expect(childEnv.XDG_CONFIG_HOME).toBe("/tmp/child-sb/config");
    expect(childEnv.BATON_CONFIG_DIR).toBe("/tmp/child-sb/config/orchestrator");
    expect(childEnv.ORCH_CONFIG_DIR).toBe("/tmp/child-sb/config/orchestrator");
    expect(childEnv.ORCH_RUNS_DIR).toBe("/tmp/child-sb/config/orchestrator/runs");
    expect(childEnv.ORCH_LOG_DIR).toBe("/tmp/child-sb/config/orchestrator/logs");

    // BATON_CONFIG_DIR takes precedence over ORCH_CONFIG_DIR in resolveLiveConfig
    const batonPrecedence = resolveLiveConfig({
      argv: ["--sandbox-root", "/tmp/baton-prec-sb"],
      env: {
        BATON_CONFIG_DIR: "/tmp/iso-baton-cfg",
        ORCH_CONFIG_DIR: "/tmp/iso-orch-cfg",
      },
      homeDir: FAKE_HOME,
      tmpDir: FAKE_TMP,
      ts: FIXED_TS,
    });
    expect(batonPrecedence.batonConfigDir).toBe("/tmp/iso-baton-cfg");
    expect(batonPrecedence.orchConfigDir).toBe("/tmp/iso-baton-cfg");
    expect(batonPrecedence.orchRunsDir).toBe("/tmp/iso-baton-cfg/runs");
    expect(batonPrecedence.orchLogDir).toBe("/tmp/iso-baton-cfg/logs");

    const batonChildEnv = buildSubprocessEnv(
      { BATON_CONFIG_DIR: `${FAKE_HOME}/.config/baton` },
      batonPrecedence,
    );
    expect(batonChildEnv.BATON_CONFIG_DIR).toBe("/tmp/iso-baton-cfg");
    expect(batonChildEnv.ORCH_CONFIG_DIR).toBe("/tmp/iso-baton-cfg");
  });

  it("rejects real $HOME production paths unless --allow-prod-home is explicitly passed", () => {
    const prod = getProdPaths(FAKE_HOME);
    const blockedCases = [
      { label: "PASEO_HOME exact prod", argv: [], env: { PASEO_HOME: prod.paseoHome } },
      { label: "PASEO_HOME nested prod", argv: [], env: { PASEO_HOME: path.join(prod.paseoHome, "nested") } },
      { label: "PASEO_HOME tilde prod", argv: [], env: { PASEO_HOME: "~/.local/share/paseo" } },
      { label: "XDG_CONFIG_HOME exact prod", argv: [], env: { XDG_CONFIG_HOME: prod.xdgConfigHome } },
      { label: "XDG_CONFIG_HOME orchestrator prod", argv: [], env: { XDG_CONFIG_HOME: prod.orchConfigDir } },
      { label: "ORCH_RUNS_DIR exact prod", argv: [], env: { ORCH_RUNS_DIR: prod.orchRunsDir } },
      { label: "ORCH_RUNS_DIR tilde prod", argv: [], env: { ORCH_RUNS_DIR: "~/.config/orchestrator/runs" } },
      { label: "sandbox-root exact $HOME", argv: ["--sandbox-root", FAKE_HOME], env: {} },
      { label: "sandbox-root prod paseo", argv: ["--sandbox-root", prod.paseoHome], env: {} },
      { label: "sandbox-root prod orch config", argv: ["--sandbox-root", prod.orchConfigDir], env: {} },
      { label: "ORCH_SANDBOX_ROOT prod xdg", argv: [], env: { ORCH_SANDBOX_ROOT: prod.xdgConfigHome } },
    ];

    for (const tc of blockedCases) {
      expect(
        () =>
          resolveLiveConfig({
            argv: tc.argv,
            env: tc.env,
            homeDir: FAKE_HOME,
            tmpDir: FAKE_TMP,
            ts: FIXED_TS,
          }),
        tc.label,
      ).toThrow(/--allow-prod-home/);
    }

    // Sibling isolated test daemon home (paseo-test) must NOT be falsely rejected
    const siblingConfig = resolveLiveConfig({
      argv: [],
      env: { PASEO_HOME: path.join(FAKE_HOME, ".local", "share", "paseo-test") },
      homeDir: FAKE_HOME,
      tmpDir: FAKE_TMP,
      ts: FIXED_TS,
    });
    expect(siblingConfig.paseoHome).toBe(path.join(FAKE_HOME, ".local", "share", "paseo-test"));
    expect(siblingConfig.xdgConfigHome).toBe(path.join(FAKE_TMP, `dpo-live-sandbox-${FIXED_TS}`, "config"));
  });

  it("allows production $HOME paths when --allow-prod-home is explicitly passed", () => {
    const prod = getProdPaths(FAKE_HOME);
    const config = resolveLiveConfig({
      argv: ["--allow-prod-home"],
      env: {
        PASEO_HOME: prod.paseoHome,
        XDG_CONFIG_HOME: prod.xdgConfigHome,
        ORCH_RUNS_DIR: prod.orchRunsDir,
      },
      homeDir: FAKE_HOME,
      tmpDir: FAKE_TMP,
      ts: FIXED_TS,
    });

    expect(config.allowProdHome).toBe(true);
    expect(config.paseoHome).toBe(prod.paseoHome);
    expect(config.xdgConfigHome).toBe(prod.xdgConfigHome);
    expect(config.orchRunsDir).toBe(prod.orchRunsDir);

    expect(
      validateLivePaths(
        {
          sandboxRoot: prod.paseoHome,
          paseoHome: prod.paseoHome,
          xdgConfigHome: prod.xdgConfigHome,
          orchConfigDir: prod.orchConfigDir,
          orchRunsDir: prod.orchRunsDir,
        },
        { allowProdHome: true, homeDir: FAKE_HOME },
      ).ok,
    ).toBe(true);
  });

  it("only runs main() on direct execution and enforces guard via standalone CLI", async () => {
    expect(isDirectExecution(SCRIPT_URL, SCRIPT_PATH)).toBe(true);
    expect(isDirectExecution(SCRIPT_URL, path.join(__dirname, "other.mjs"))).toBe(false);
    expect(isDirectExecution(SCRIPT_URL, undefined)).toBe(false);

    const realHome = os.homedir();
    const realProdPaseo = path.join(realHome, ".local", "share", "paseo");

    // Importing the script under prod env must succeed without executing main()
    const importRes = await execFile(
      process.execPath,
      ["--input-type=module", "-e", `import { parseLiveArgs } from ${JSON.stringify(SCRIPT_URL)}; console.log(typeof parseLiveArgs);`],
      {
        env: { ...process.env, PASEO_HOME: realProdPaseo },
      },
    );
    expect(importRes.stdout.trim()).toBe("function");

    // Direct CLI execution with prod PASEO_HOME and no --allow-prod-home must fail immediately
    const expectCliRejected = async (label: string, extraEnv: Record<string, string>) => {
      let cliError: { code?: number; stderr?: string } | null = null;
      try {
        await execFile(process.execPath, [SCRIPT_PATH], {
          env: { ...process.env, ...extraEnv },
        });
      } catch (err) {
        cliError = err as { code?: number; stderr?: string };
      }
      expect(cliError, label).not.toBeNull();
      expect(cliError?.code, label).not.toBe(0);
      expect(cliError?.stderr, label).toContain("--allow-prod-home");
    };

    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "dpo-live-cli-probe-"));
    try {
      const fakeHome = path.join(tempDir, "fake-home");
      const linkPaseo = path.join(tempDir, "link-paseo");
      const linkOrch = path.join(tempDir, "link-orch");
      await fs.mkdir(fakeHome, { recursive: true });
      await fs.symlink(realProdPaseo, linkPaseo);
      await fs.symlink(path.join(realHome, ".config", "orchestrator"), linkOrch);

      await expectCliRejected("prod PASEO_HOME", { PASEO_HOME: realProdPaseo });
      await expectCliRejected("symlink-ancestor + nonexistent child PASEO_HOME", {
        PASEO_HOME: path.join(linkPaseo, "nonexistent-sub"),
      });
      await expectCliRejected("symlink-ancestor + nonexistent child ORCH_RUNS_DIR", {
        ORCH_RUNS_DIR: path.join(linkOrch, "nonexistent-runs"),
      });
      await expectCliRejected("cross-variable ORCH_RUNS_DIR targeting prod PASEO_HOME", {
        ORCH_RUNS_DIR: realProdPaseo,
      });
      await expectCliRejected("spoofed HOME with real OS prod PASEO_HOME", {
        HOME: fakeHome,
        PASEO_HOME: realProdPaseo,
      });
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("blocks cross-variable prod targeting, prod TMPDIR/e2eRepo, .. traversal, and direct validateLivePaths tilde inputs", () => {
    const prod = getProdPaths(FAKE_HOME);
    const relToProdPaseo = path.relative(process.cwd(), prod.paseoHome);
    const dotDotToProdOrch = `/tmp/safe/../../..${prod.orchConfigDir}`;

    const blockedCases = [
      { label: "ORCH_RUNS_DIR targeting prod paseoHome", argv: [], env: { ORCH_RUNS_DIR: prod.paseoHome } },
      { label: "ORCH_RUNS_DIR targeting prod xdgConfigHome", argv: [], env: { ORCH_RUNS_DIR: prod.xdgConfigHome } },
      { label: "XDG_CONFIG_HOME targeting prod paseoHome", argv: [], env: { XDG_CONFIG_HOME: prod.paseoHome } },
      { label: "PASEO_HOME targeting prod orchConfigDir", argv: [], env: { PASEO_HOME: prod.orchConfigDir } },
      { label: "PASEO_HOME targeting prod xdgConfigHome", argv: [], env: { PASEO_HOME: prod.xdgConfigHome } },
      { label: "ORCH_CONFIG_DIR exact prod", argv: [], env: { ORCH_CONFIG_DIR: prod.orchConfigDir } },
      { label: "ORCH_CONFIG_DIR tilde prod", argv: [], env: { ORCH_CONFIG_DIR: "~/.config/orchestrator" } },
      { label: "ORCH_CONFIG_DIR targeting prod paseoHome", argv: [], env: { ORCH_CONFIG_DIR: prod.paseoHome } },
      { label: "BATON_CONFIG_DIR exact prod", argv: [], env: { BATON_CONFIG_DIR: prod.batonConfigDir } },
      { label: "BATON_CONFIG_DIR tilde prod", argv: [], env: { BATON_CONFIG_DIR: "~/.config/baton" } },
      { label: "BATON_CONFIG_DIR nested prod runs", argv: [], env: { BATON_CONFIG_DIR: prod.batonRunsDir } },
      { label: "BATON_CONFIG_DIR prod alongside safe ORCH_CONFIG_DIR", argv: [], env: { BATON_CONFIG_DIR: prod.batonConfigDir, ORCH_CONFIG_DIR: "/tmp/safe-orch" } },
      { label: "ORCH_CONFIG_DIR prod alongside safe BATON_CONFIG_DIR", argv: [], env: { BATON_CONFIG_DIR: "/tmp/safe-baton", ORCH_CONFIG_DIR: prod.orchConfigDir } },
      { label: "ORCH_RUNS_DIR targeting prod batonRunsDir", argv: [], env: { ORCH_RUNS_DIR: prod.batonRunsDir } },
      { label: "ORCH_RUNS_DIR targeting prod batonConfigDir", argv: [], env: { ORCH_RUNS_DIR: "~/.config/baton/runs" } },
      { label: "ORCH_LOG_DIR targeting prod batonConfigDir", argv: [], env: { ORCH_LOG_DIR: path.join(prod.batonConfigDir, "logs") } },
      { label: "sandbox-root prod baton config", argv: ["--sandbox-root", prod.batonConfigDir], env: {} },
      { label: "ORCH_LOG_DIR targeting prod orchConfigDir", argv: [], env: { ORCH_LOG_DIR: path.join(prod.orchConfigDir, "logs") } },
      { label: "ORCH_LOG_DIR targeting prod paseoHome", argv: [], env: { ORCH_LOG_DIR: prod.paseoHome } },
      { label: "TMPDIR prod paseoHome with safe --sandbox-root", argv: ["--sandbox-root", "/tmp/safe-sb"], env: { TMPDIR: prod.paseoHome } },
      { label: "TMPDIR prod orchConfigDir with safe --sandbox-root", argv: ["--sandbox-root", "/tmp/safe-sb"], env: { TMPDIR: prod.orchConfigDir } },
      { label: "relative traversal to prod paseoHome", argv: [], env: { PASEO_HOME: relToProdPaseo } },
      { label: ".. traversal to prod orchConfigDir", argv: [], env: { ORCH_RUNS_DIR: dotDotToProdOrch } },
    ];

    for (const tc of blockedCases) {
      expect(
        () =>
          resolveLiveConfig({
            argv: tc.argv,
            env: tc.env,
            homeDir: FAKE_HOME,
            ts: FIXED_TS,
          }),
        tc.label,
      ).toThrow(/--allow-prod-home/);
    }

    // Direct validateLivePaths calls must expand tilde and validate e2eRepo
    expect(() =>
      validateLivePaths({ paseoHome: "~/.local/share/paseo" }, { homeDir: FAKE_HOME }),
    ).toThrow(/--allow-prod-home/);
    expect(() =>
      validateLivePaths({ orchConfigDir: "~/.config/orchestrator" }, { homeDir: FAKE_HOME }),
    ).toThrow(/--allow-prod-home/);
    expect(() =>
      validateLivePaths({ orchRunsDir: "~/.config/orchestrator/runs" }, { homeDir: FAKE_HOME }),
    ).toThrow(/--allow-prod-home/);
    expect(() =>
      validateLivePaths({ orchLogDir: "~/.config/orchestrator/logs" }, { homeDir: FAKE_HOME }),
    ).toThrow(/--allow-prod-home/);
    expect(() =>
      validateLivePaths(
        { e2eRepo: path.join(prod.paseoHome, "dpo-e2e-1") },
        { homeDir: FAKE_HOME },
      ),
    ).toThrow(/--allow-prod-home/);
  });

  it("blocks symlinks, symlink-ancestor + missing children, dangling symlinks, and symlinked homes", async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "dpo-live-symlink-test-"));
    try {
      const realHome = path.join(base, "real-home");
      const symHome = path.join(base, "sym-home");
      const prod = getProdPaths(realHome);
      const relocatedPaseo = path.join(base, "relocated-paseo");
      await fs.mkdir(relocatedPaseo, { recursive: true });
      await fs.mkdir(path.dirname(prod.paseoHome), { recursive: true });
      await fs.symlink(relocatedPaseo, prod.paseoHome);
      await fs.mkdir(prod.orchConfigDir, { recursive: true });
      await fs.mkdir(prod.xdgConfigHome, { recursive: true });
      await fs.symlink(realHome, symHome);

      const linkPaseo = path.join(base, "link-paseo");
      const linkOrch = path.join(base, "link-orch");
      const danglingPaseo = path.join(base, "dangling-paseo");
      const relDangling = path.join(base, "rel-dangling-orch");
      await fs.symlink(prod.paseoHome, linkPaseo);
      await fs.symlink(prod.orchConfigDir, linkOrch);
      await fs.symlink(path.join(prod.paseoHome, "future-sub"), danglingPaseo);
      await fs.symlink(path.join("real-home", ".config", "orchestrator", "future-runs"), relDangling);

      // realpathWithAncestor preserves trailing non-existent segments
      expect(realpathWithAncestor(path.join(linkOrch, "a", "b"))).toBe(
        path.join(await fs.realpath(prod.orchConfigDir), "a", "b"),
      );
      expect(realpathWithAncestor(danglingPaseo)).toBe(
        path.join(await fs.realpath(relocatedPaseo), "future-sub"),
      );

      const blockedPaths = [
        { label: "exact symlink to prod paseo", paths: { paseoHome: linkPaseo } },
        { label: "symlink ancestor + missing child paseo", paths: { paseoHome: path.join(linkPaseo, "missing", "child") } },
        { label: "symlink ancestor + missing child orch runs", paths: { orchRunsDir: path.join(linkOrch, "nonexistent-runs") } },
        { label: "dangling symlink into prod paseo", paths: { paseoHome: danglingPaseo } },
        { label: "dangling symlink + missing child", paths: { orchLogDir: path.join(danglingPaseo, "logs") } },
        { label: "relative dangling symlink into prod orch", paths: { orchRunsDir: relDangling } },
        { label: "direct target of symlinked prod paseo subdir", paths: { paseoHome: path.join(relocatedPaseo, "sub") } },
      ];

      for (const tc of blockedPaths) {
        expect(
          () => validateLivePaths(tc.paths, { homeDir: realHome }),
          tc.label,
        ).toThrow(/--allow-prod-home/);
      }

      // Symlinked $HOME must still protect the canonical target
      expect(() =>
        validateLivePaths(
          { paseoHome: path.join(realHome, ".local", "share", "paseo", "nested") },
          { homeDir: symHome },
        ),
      ).toThrow(/--allow-prod-home/);
    } finally {
      await fs.rm(base, { recursive: true, force: true });
    }
  });

  it("does not allow env.HOME spoofing to bypass real OS account home protection", () => {
    const osHome = os.userInfo().homedir;
    const osProd = getProdPaths(osHome);
    const fakeHome = "/tmp/spoofed-home-dir";

    expect(() =>
      resolveLiveConfig({
        argv: [],
        env: { HOME: fakeHome, PASEO_HOME: osProd.paseoHome },
        tmpDir: FAKE_TMP,
        ts: FIXED_TS,
      }),
    ).toThrow(/--allow-prod-home/);

    expect(() =>
      resolveLiveConfig({
        argv: [],
        env: { HOME: fakeHome, ORCH_RUNS_DIR: osProd.orchRunsDir },
        tmpDir: FAKE_TMP,
        ts: FIXED_TS,
      }),
    ).toThrow(/--allow-prod-home/);
  });

  it("enforces strict single-segment containment in resolveRunCleanupPath", async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "dpo-live-cleanup-test-"));
    try {
      const runsDir = path.join(base, "runs");
      const outsideDir = path.join(base, "outside");
      await fs.mkdir(runsDir, { recursive: true });
      await fs.mkdir(outsideDir, { recursive: true });
      const escapeLink = path.join(runsDir, "run-escape");
      await fs.symlink(outsideDir, escapeLink);

      expect(resolveRunCleanupPath(runsDir, "run-1700000-abc")).toBe(
        path.join(runsDir, "run-1700000-abc"),
      );

      const badIds: unknown[] = [
        "",
        "   ",
        " run-1 ",
        ".",
        "..",
        "../outside",
        "a/b",
        "a\\b",
        "/tmp/absolute",
        "run\0bad",
        null,
        undefined,
        "run-escape",
      ];
      for (const bad of badIds) {
        expect(() => resolveRunCleanupPath(runsDir, bad as string), String(bad)).toThrow(
          /Refusing cleanup/,
        );
      }
    } finally {
      await fs.rm(base, { recursive: true, force: true });
    }
  });
});
