import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi, afterEach } from "vitest";
import {
  REDACTED_VALUE,
  createConsoleLogger,
  createMemoryLogger,
  createNoopLogger,
  parseLogLevel,
  redactLogString,
  sanitizeLogValue,
} from "@baton/core";
import {
  FileOrchestratorLogger,
  resolveLogDir,
} from "../server/logger.js";
import { registerOrchestratorRpcHandlers } from "../server/rpc-handlers.js";
import {
  ORCH_RPCS,
  orchLogsClearRpc,
  orchLogsListRpc,
} from "../shared/rpc.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "orch-logger-"): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("core logger helpers", () => {
  it("parses log levels with fallback to info", () => {
    expect(parseLogLevel("debug")).toBe("debug");
    expect(parseLogLevel("INFO")).toBe("info");
    expect(parseLogLevel(" warn ")).toBe("warn");
    expect(parseLogLevel("error")).toBe("error");
    expect(parseLogLevel("invalid")).toBe("info");
    expect(parseLogLevel(undefined, "warn")).toBe("warn");
  });

  it("redacts sensitive keys, Bearer headers, query params, and sk- keys", () => {
    expect(redactLogString("Authorization: Bearer abc.def.ghi")).toBe(
      `Authorization: Bearer ${REDACTED_VALUE}`,
    );
    expect(redactLogString("token=my-secret-value&ok=1")).toBe(
      `token=${REDACTED_VALUE}&ok=1`,
    );
    expect(redactLogString("key is sk-1234567890abcdef")).toBe(
      `key is ${REDACTED_VALUE}`,
    );

    // F-02: JSON-quoted keys, hyphenated keys, underscore-prefixed keys, Cookie header, idempotency, Bearer/Basic preservation
    expect(redactLogString('{"token": "my-secret"}')).toBe(
      `{"token": "${REDACTED_VALUE}"}`,
    );
    expect(redactLogString('{"access_token":"abc","api_key":"xyz"}')).toBe(
      `{"access_token":"${REDACTED_VALUE}","api_key":"${REDACTED_VALUE}"}`,
    );
    expect(redactLogString("x-api-key: secret")).toBe(
      `x-api-key: ${REDACTED_VALUE}`,
    );
    expect(redactLogString("api-key=secret")).toBe(
      `api-key=${REDACTED_VALUE}`,
    );
    expect(redactLogString("client_secret=supersecret mcp_token=jwt")).toBe(
      `client_secret=${REDACTED_VALUE} mcp_token=${REDACTED_VALUE}`,
    );
    expect(redactLogString("Cookie: session=abc123")).toBe(
      `Cookie: ${REDACTED_VALUE}`,
    );
    expect(redactLogString("Authorization: Basic dXNlcjpwYXNz")).toBe(
      `Authorization: Basic ${REDACTED_VALUE}`,
    );
    expect(redactLogString('{"authorization": "Bearer tok.123"}')).toBe(
      `{"authorization": "Bearer ${REDACTED_VALUE}"}`,
    );
    const once = redactLogString(
      '{"token": "my-secret"} x-api-key: secret Authorization: Bearer tok.123 Authorization: Basic dXNlcjpwYXNz Cookie: session=abc',
    );
    expect(redactLogString(once)).toBe(once);

    const cyclic: Record<string, unknown> = { ok: true };
    cyclic.self = cyclic;

    const cleaned = sanitizeLogValue({
      token: "tok-123",
      secret: "sec-456",
      authorization: "Bearer xyz",
      password: "pw",
      apiKey: "ak",
      nested: { bearerToken: "bt", safe: "hello" },
      err: new Error("boom token=secret123"),
      cyclic,
    }) as Record<string, unknown>;

    expect(cleaned.token).toBe(REDACTED_VALUE);
    expect(cleaned.secret).toBe(REDACTED_VALUE);
    expect(cleaned.authorization).toBe(REDACTED_VALUE);
    expect(cleaned.password).toBe(REDACTED_VALUE);
    expect(cleaned.apiKey).toBe(REDACTED_VALUE);
    expect((cleaned.nested as Record<string, unknown>).bearerToken).toBe(
      REDACTED_VALUE,
    );
    expect((cleaned.nested as Record<string, unknown>).safe).toBe("hello");
    expect((cleaned.err as Record<string, unknown>).message).toBe(
      `boom token=${REDACTED_VALUE}`,
    );
    expect((cleaned.cyclic as Record<string, unknown>).self).toBe("[Circular]");
  });

  it("truncates long strings, arrays, objects, and deep nesting", () => {
    const longStr = "x".repeat(1_500);
    const cleaned = sanitizeLogValue(
      {
        text: longStr,
        arr: Array.from({ length: 12 }, (_, i) => i),
        deep: { a: { b: { c: { d: { e: { f: "too-deep" } } } } } },
      },
      { maxStringLength: 100, maxArrayLength: 5, maxDepth: 4 },
    ) as Record<string, unknown>;

    expect(String(cleaned.text)).toContain("... [truncated 1400 chars]");
    expect((cleaned.arr as unknown[]).length).toBe(6);
    expect((cleaned.arr as unknown[])[5]).toBe("[... 7 more items]");
  });

  it("supports noop, console, and memory loggers", () => {
    const noop = createNoopLogger();
    noop.info("s", "e", "m");

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const consoleLogger = createConsoleLogger({ minLevel: "warn" });
      consoleLogger.info("s", "e", "ignored");
      consoleLogger.warn("s", "e", "hello warn");
      consoleLogger.error("s", "e", "hello err");
      expect(logSpy).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(errSpy).toHaveBeenCalledTimes(1);
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
      errSpy.mockRestore();
    }

    const mem = createMemoryLogger({ maxEntries: 3, minLevel: "info" });
    mem.debug("a", "d", "skip");
    mem.info("a", "e1", "m1", { runId: "r1" });
    mem.warn("b", "e2", "m2", { runId: "r2" });
    mem.error("b", "e3", "m3", { runId: "r1" });
    mem.info("a", "e4", "m4", { runId: "r1" });
    expect(mem.query().bufferSize).toBe(3);
    expect(mem.query({ runId: "r1" }).entries.map((e) => e.event)).toEqual([
      "e4",
      "e3",
    ]);
  });
});

describe("FileOrchestratorLogger", () => {
  it("resolves log dir from explicit logDir, ORCH_LOG_DIR, or config dir precedence (BATON_CONFIG_DIR > legacy ORCH_CONFIG_DIR > ~/.config/baton)", async () => {
    expect(resolveLogDir({ logDir: "/tmp/custom-logs", env: {} })).toBe(
      path.resolve("/tmp/custom-logs"),
    );
    expect(
      resolveLogDir({
        configDir: "/tmp/cfg",
        env: { ORCH_LOG_DIR: "/tmp/env-logs" },
      }),
    ).toBe(path.resolve("/tmp/env-logs"));
    expect(
      resolveLogDir({
        env: {
          BATON_CONFIG_DIR: "/tmp/baton-cfg",
          ORCH_CONFIG_DIR: "/tmp/env-cfg",
        },
      }),
    ).toBe(path.join(path.resolve("/tmp/baton-cfg"), "logs"));
    expect(
      resolveLogDir({
        env: { ORCH_CONFIG_DIR: "/tmp/env-cfg" },
      }),
    ).toBe(path.join(path.resolve("/tmp/env-cfg"), "logs"));

    // Filesystem fallback with isolated fake home
    const fakeHome = await makeTempDir("baton-logger-home-");
    const defaultBatonDir = path.join(fakeHome, ".config", "baton");
    const legacyOrchDir = path.join(fakeHome, ".config", "orchestrator");

    // Neither exists -> defaults to ~/.config/baton/logs
    expect(resolveLogDir({ env: {}, homeDir: fakeHome })).toBe(
      path.join(defaultBatonDir, "logs"),
    );

    // Legacy ~/.config/orchestrator alone no longer redirects the log dir.
    await mkdir(legacyOrchDir, { recursive: true });
    expect(resolveLogDir({ env: {}, homeDir: fakeHome })).toBe(
      path.join(defaultBatonDir, "logs"),
    );

    // Both exist -> ~/.config/baton takes precedence
    await mkdir(defaultBatonDir, { recursive: true });
    expect(resolveLogDir({ env: {}, homeDir: fakeHome })).toBe(
      path.join(defaultBatonDir, "logs"),
    );
  });

  it("writes JSONL entries with 0700 dir / 0600 file permissions and filters by level", async () => {
    const base = await makeTempDir();
    const logDir = path.join(base, "logs");
    const logger = new FileOrchestratorLogger({
      logDir,
      env: { ORCH_LOG_LEVEL: "info" },
    });

    logger.debug("engine", "skip", "should not be recorded");
    logger.info("engine", "run_created", "Run created", {
      runId: "run-1",
      details: { token: "super-secret", ok: true },
    });
    logger.warn("dispatch", "retry", "Retrying task", {
      runId: "run-1",
      taskId: "t1",
      role: "coder",
    });
    await logger.flush();

    const filePath = logger.getLogFilePath();
    expect(filePath).toBe(path.join(logDir, "orchestrator.log.jsonl"));

    if (process.platform !== "win32") {
      const dirMode = (await stat(logDir)).mode & 0o777;
      const fileMode = (await stat(filePath)).mode & 0o777;
      expect(dirMode).toBe(0o700);
      expect(fileMode).toBe(0o600);
    }

    const lines = (await readFile(filePath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines).toHaveLength(2);
    expect(lines[0]?.event).toBe("run_created");
    expect((lines[0]?.details as Record<string, unknown>).token).toBe(
      REDACTED_VALUE,
    );
    expect(lines[1]?.level).toBe("warn");
    expect(lines[1]?.taskId).toBe("t1");

    await logger.close();
  });

  it("rotates files when exceeding maxFileSizeBytes and retains up to 3 backups", async () => {
    const logDir = await makeTempDir();
    const logger = new FileOrchestratorLogger({
      logDir,
      level: "debug",
      maxFileSizeBytes: 240,
      maxFiles: 3,
    });

    for (let i = 0; i < 12; i += 1) {
      logger.info("rotate", `ev_${i}`, `payload-${i}-${"z".repeat(80)}`);
    }
    await logger.flush();

    const fp = logger.getLogFilePath();
    const s0 = await stat(fp);
    const s1 = await stat(`${fp}.1`);
    const s2 = await stat(`${fp}.2`);
    const s3 = await stat(`${fp}.3`);
    expect(s0.size).toBeGreaterThan(0);
    expect(s1.size).toBeGreaterThan(0);
    expect(s2.size).toBeGreaterThan(0);
    expect(s3.size).toBeGreaterThan(0);
    await expect(stat(`${fp}.4`)).rejects.toThrow();

    await logger.close();
  });

  it("supports ring buffer cap (500), query filters, clear, and hydrateFromDisk", async () => {
    const logDir = await makeTempDir();
    const logger = new FileOrchestratorLogger({
      logDir,
      level: "debug",
      maxBufferSize: 500,
    });

    for (let i = 0; i < 520; i += 1) {
      const level = i % 10 === 0 ? "error" : i % 5 === 0 ? "warn" : "info";
      logger[level]("scope-a", `ev-${i}`, `msg ${i}`, {
        runId: i % 2 === 0 ? "run-even" : "run-odd",
      });
    }
    await logger.flush();

    const all = logger.query({ limit: 500 });
    expect(all.bufferSize).toBe(500);
    expect(all.total).toBe(500);
    expect(all.entries[0]?.event).toBe("ev-519");
    expect(all.entries[499]?.event).toBe("ev-20");

    const warnUp = logger.query({ level: "warn" });
    expect(warnUp.entries.every((e) => e.level === "warn" || e.level === "error")).toBe(true);

    const searchHit = logger.query({ runId: "run-even", search: "ev-510" });
    expect(searchHit.entries.map((e) => e.event)).toEqual(["ev-510"]);

    const cleared = logger.clear();
    expect(cleared.cleared).toBe(500);
    expect(logger.query().bufferSize).toBe(0);

    // Hydrate tail back from disk (malformed line should be skipped).
    await writeFile(
      logger.getLogFilePath(),
      [
        "not-json",
        JSON.stringify({
          ts: "2026-01-01T00:00:00.000Z",
          level: "info",
          scope: "disk",
          event: "reloaded",
          message: "from disk",
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    const hydrated = await logger.hydrateFromDisk();
    expect(hydrated).toBe(1);
    expect(logger.query().entries[0]?.event).toBe("reloaded");

    await logger.close();
  });

  it("degrades gracefully without throwing when disk path is unwritable", async () => {
    const base = await makeTempDir();
    const blockingFile = path.join(base, "not-a-dir");
    await writeFile(blockingFile, "block", "utf8");
    await chmod(blockingFile, 0o400);

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const logger = new FileOrchestratorLogger({
        logDir: path.join(blockingFile, "sub"),
        level: "info",
      });
      logger.info("engine", "ok", "still in buffer");
      logger.warn("engine", "ok2", "also in buffer");
      await logger.flush();

      expect(logger.query().bufferSize).toBe(2);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      await logger.close();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("F-03: serializes hydrateFromDisk before concurrent init logs without duplicates and aborts on concurrent clear()", async () => {
    const logDir = await makeTempDir();
    const filePath = path.join(logDir, "orchestrator.log.jsonl");
    const historical = {
      ts: "2026-01-01T00:00:00.000Z",
      level: "info",
      scope: "disk",
      event: "historical",
      message: "prior entry",
    };
    await writeFile(filePath, `${JSON.stringify(historical)}\n`, "utf8");

    const logger = new FileOrchestratorLogger({
      logDir,
      level: "info",
      now: () => new Date("2026-01-01T00:00:01.000Z"),
    });

    // Trigger hydrate first, then immediately emit plugin.init
    const hydratePromise = logger.hydrateFromDisk();
    logger.info("plugin", "init", "Initializing Orchestrator plugin");
    const loaded = await hydratePromise;
    await logger.flush();

    expect(loaded).toBe(1);
    const entries = logger.query({ limit: 50 }).entries;
    expect(entries.map((e) => e.event)).toEqual(["init", "historical"]);

    // Second hydrate must not duplicate entries already present in buffer
    expect(await logger.hydrateFromDisk()).toBe(0);
    expect(logger.query().bufferSize).toBe(2);

    // Concurrent clear() during hydrate must abort merging stale disk records
    const clearRace = logger.hydrateFromDisk();
    const cleared = logger.clear();
    expect(cleared.cleared).toBe(2);
    expect(await clearRace).toBe(0);
    expect(logger.query().bufferSize).toBe(0);

    await logger.close();
  });

  it("F-04: propagates rotation failure without zeroing size, self-heals after dir recovery, and chmods pre-existing log files to 0600", async () => {
    const base = await makeTempDir();
    const logDir = path.join(base, "logs");
    await mkdir(logDir, { recursive: true, mode: 0o700 });
    const filePath = path.join(logDir, "orchestrator.log.jsonl");

    // Seed pre-existing non-empty file with loose permissions (0644)
    await writeFile(filePath, `${JSON.stringify({
      ts: "2026-01-01T00:00:00.000Z",
      level: "info",
      scope: "seed",
      event: "existing",
      message: "x".repeat(20),
    })}\n`, { encoding: "utf8", mode: 0o644 });
    if (process.platform !== "win32") {
      await chmod(filePath, 0o644);
    }

    const logger = new FileOrchestratorLogger({
      logDir,
      level: "info",
      maxFileSizeBytes: 320,
      maxFiles: 1,
    });

    // 1. First write under rotation threshold must still converge permissions to 0600
    logger.info("perm", "check", "hi");
    await logger.flush();
    if (process.platform !== "win32") {
      const modeAfter = (await stat(filePath)).mode & 0o777;
      expect(modeAfter).toBe(0o600);
    }

    // 2. Make rotation target `.1` a non-empty directory so rename() fails
    await mkdir(`${filePath}.1`, { recursive: true });
    await writeFile(path.join(`${filePath}.1`, "blocker"), "hold", "utf8");
    const sizeBefore = (await stat(filePath)).size;
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      logger.info("rotate", "should_fail", "z".repeat(260));
      await logger.flush();
      expect(warnSpy).toHaveBeenCalledTimes(1);
      // Original file must remain intact (not silently overwritten/reset)
      expect((await stat(filePath)).size).toBe(sizeBefore);

      // 3. Remove blocker directory and confirm logger self-heals on next write
      await rm(`${filePath}.1`, { recursive: true, force: true });
      logger.info("rotate", "recovered", `ok-after-fix-${"r".repeat(160)}`);
      await logger.flush();
      expect((await stat(`${filePath}.1`)).size).toBe(sizeBefore);
      expect((await stat(filePath)).size).toBeGreaterThan(0);
    } finally {
      warnSpy.mockRestore();
      await logger.close();
    }
  });
});

describe("log RPC handlers", () => {
  it("registers orch.logs.list and orch.logs.clear in ORCH_RPCS and serves queries", async () => {
    expect("orch.logs.list" in ORCH_RPCS).toBe(true);
    expect("orch.logs.clear" in ORCH_RPCS).toBe(true);

    const handlers = new Map<string, (input: unknown, ctx: unknown) => unknown>();
    const fakeServer = {
      handle: (rpc: { name: string }, handler: (input: unknown, ctx: unknown) => unknown) => {
        handlers.set(rpc.name, handler);
      },
    };
    const mem = createMemoryLogger({
      minLevel: "debug",
      logFilePath: "/tmp/mock/orchestrator.log.jsonl",
    });
    mem.info("engine", "boot", "started", { runId: "r-1" });
    mem.error("dispatch", "boom", "failed", { runId: "r-2" });

    registerOrchestratorRpcHandlers(fakeServer as never, {
      engine: { logger: mem } as never,
      logger: mem,
      logStore: mem,
    });

    const listHandler = handlers.get(orchLogsListRpc.name)!;
    const clearHandler = handlers.get(orchLogsClearRpc.name)!;

    const listed = (await listHandler(
      { level: "error", runId: "r-2" },
      {},
    )) as ReturnType<typeof mem.query>;
    expect(listed.logFilePath).toBe("/tmp/mock/orchestrator.log.jsonl");
    expect(listed.entries).toHaveLength(1);
    expect(listed.entries[0]?.event).toBe("boom");

    const cleared = (await clearHandler({}, {})) as {
      cleared: number;
      logFilePath: string;
    };
    expect(cleared.cleared).toBe(2);
    expect(cleared.logFilePath).toBe("/tmp/mock/orchestrator.log.jsonl");
  });
});
