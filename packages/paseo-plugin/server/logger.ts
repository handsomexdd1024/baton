import {
  appendFile,
  chmod,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import path from "node:path";
import {
  buildLogEntry,
  filterLogEntries,
  parseLogLevel,
  resolveConfigDir,
  shouldLogLevel,
  type OrchestratorLogEntry,
  type OrchestratorLogFields,
  type OrchestratorLogInput,
  type OrchestratorLogLevel,
  type OrchestratorLogQuery,
  type OrchestratorLogQueryResult,
  type OrchestratorLogStore,
  type OrchestratorLogger,
  type SanitizeLogOptions,
} from "@baton/core";

export const DEFAULT_LOG_FILE_NAME = "orchestrator.log.jsonl";
export const DEFAULT_MAX_FILE_SIZE_BYTES = 5 * 1024 * 1024; // 5 MB
export const DEFAULT_MAX_ROTATED_FILES = 3;
export const DEFAULT_RING_BUFFER_SIZE = 500;

export interface FileOrchestratorLoggerOptions {
  /** Override the resolved log directory (otherwise ORCH_LOG_DIR or `${configDir}/logs`). */
  logDir?: string;
  /** Config directory used when logDir and ORCH_LOG_DIR are unset. */
  configDir?: string;
  /** Override log filename (defaults to `orchestrator.log.jsonl`). */
  fileName?: string;
  /** Minimum log level (`debug|info|warn|error`). Defaults to ORCH_LOG_LEVEL or `info`. */
  level?: OrchestratorLogLevel;
  /** Maximum size in bytes before rotating (defaults to 5 MB). */
  maxFileSizeBytes?: number;
  /** Number of rotated backups to keep (defaults to 3: `.1`, `.2`, `.3`). */
  maxFiles?: number;
  /** In-memory ring buffer capacity (defaults to 500 entries). */
  maxBufferSize?: number;
  /** Sanitization/truncation tuning. */
  sanitize?: SanitizeLogOptions;
  /** Mirror warn/error entries to console.warn/console.error (default false). */
  mirrorErrorsToConsole?: boolean;
  /** Optional clock override for deterministic tests. */
  now?: () => Date;
  /** Environment override (defaults to process.env). */
  env?: NodeJS.ProcessEnv;
}

export function resolveLogDir(options: {
  logDir?: string;
  configDir?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
} = {}): string {
  const env = options.env ?? process.env;
  const explicitLogDir = options.logDir?.trim();
  if (explicitLogDir) return path.resolve(explicitLogDir);

  const envLogDir = env.ORCH_LOG_DIR?.trim();
  if (envLogDir) return path.resolve(envLogDir);

  const configDir =
    options.configDir?.trim() ||
    resolveConfigDir({ env, homeDir: options.homeDir });
  return path.join(path.resolve(configDir), "logs");
}

/**
 * Structured JSONL file logger with:
 * - serial async append queue
 * - size-based rotation (`.1` .. `.N`, default 5 MB x 3)
 * - `0o700` directory and `0o600` file permissions
 * - sensitive field redaction and large field truncation (via @baton/core)
 * - in-memory ring buffer (default 500 entries) with fast filtering
 * - graceful degradation on disk I/O failure
 */
export class FileOrchestratorLogger
  implements OrchestratorLogger, OrchestratorLogStore
{
  private readonly logDir: string;
  private readonly filePath: string;
  private readonly maxFileSizeBytes: number;
  private readonly maxFiles: number;
  private readonly maxBufferSize: number;
  private readonly sanitizeOptions: SanitizeLogOptions;
  private readonly mirrorErrorsToConsole: boolean;
  private readonly now: () => Date;

  private minLevel: OrchestratorLogLevel;
  private readonly buffer: OrchestratorLogEntry[] = [];
  private writeQueue: Promise<void> = Promise.resolve();
  private dirReady = false;
  private currentSizeBytes: number | null = null;
  private fileModeEnforced = false;
  private clearGeneration = 0;
  private diskErrorReported = false;
  private closed = false;

  constructor(options: FileOrchestratorLoggerOptions = {}) {
    const env = options.env ?? process.env;
    this.logDir = resolveLogDir({
      logDir: options.logDir,
      configDir: options.configDir,
      env,
    });
    this.filePath = path.join(
      this.logDir,
      options.fileName?.trim() || DEFAULT_LOG_FILE_NAME,
    );
    this.minLevel =
      options.level ?? parseLogLevel(env.ORCH_LOG_LEVEL, "info");
    this.maxFileSizeBytes = Math.max(
      128,
      options.maxFileSizeBytes ?? DEFAULT_MAX_FILE_SIZE_BYTES,
    );
    this.maxFiles = Math.max(0, Math.floor(options.maxFiles ?? DEFAULT_MAX_ROTATED_FILES));
    this.maxBufferSize = Math.max(
      1,
      Math.floor(options.maxBufferSize ?? DEFAULT_RING_BUFFER_SIZE),
    );
    this.sanitizeOptions = options.sanitize ?? {};
    this.mirrorErrorsToConsole = options.mirrorErrorsToConsole ?? false;
    this.now = options.now ?? (() => new Date());
  }

  getLogDir(): string {
    return this.logDir;
  }

  getLogFilePath(): string {
    return this.filePath;
  }

  getLevel(): OrchestratorLogLevel {
    return this.minLevel;
  }

  setLevel(level: OrchestratorLogLevel): void {
    this.minLevel = level;
  }

  debug(
    scope: string,
    event: string,
    message: string,
    fields?: OrchestratorLogFields,
  ): void {
    this.emit("debug", scope, event, message, fields);
  }

  info(
    scope: string,
    event: string,
    message: string,
    fields?: OrchestratorLogFields,
  ): void {
    this.emit("info", scope, event, message, fields);
  }

  warn(
    scope: string,
    event: string,
    message: string,
    fields?: OrchestratorLogFields,
  ): void {
    this.emit("warn", scope, event, message, fields);
  }

  error(
    scope: string,
    event: string,
    message: string,
    fields?: OrchestratorLogFields,
  ): void {
    this.emit("error", scope, event, message, fields);
  }

  log(input: OrchestratorLogInput): void {
    const level = input.level ?? "info";
    if (!shouldLogLevel(level, this.minLevel)) return;
    const entry = buildLogEntry(
      {
        ...input,
        level,
        ts: input.ts ?? this.now().toISOString(),
      },
      this.sanitizeOptions,
    );
    this.record(entry);
  }

  query(filter: OrchestratorLogQuery = {}): OrchestratorLogQueryResult {
    const filtered = filterLogEntries(this.buffer, filter);
    return {
      entries: filtered.entries,
      total: filtered.total,
      bufferSize: this.buffer.length,
      logFilePath: this.filePath,
      minLevel: this.minLevel,
    };
  }

  clear(): { cleared: number; logFilePath: string } {
    this.clearGeneration += 1;
    const cleared = this.buffer.length;
    this.buffer.length = 0;
    return { cleared, logFilePath: this.filePath };
  }

  /**
   * Loads the tail entries from the existing JSONL log file into the in-memory
   * ring buffer so UI viewers can show recent history right after startup.
   * Serialized onto `writeQueue` and guarded by `clearGeneration` to avoid
   * racing with initial writes or concurrent `clear()`.
   */
  async hydrateFromDisk(maxLines = this.maxBufferSize): Promise<number> {
    const generation = this.clearGeneration;
    let loaded = 0;
    const task = this.writeQueue.then(async () => {
      if (this.clearGeneration !== generation) return;
      try {
        const content = await readFile(this.filePath, "utf8");
        if (this.clearGeneration !== generation) return;
        const rawLines = content.split(/\r?\n/);
        const tail = rawLines
          .filter((line) => line.trim().length > 0)
          .slice(-Math.max(1, maxLines));
        const parsed: OrchestratorLogEntry[] = [];
        for (const line of tail) {
          try {
            const item = JSON.parse(line) as Partial<OrchestratorLogEntry>;
            if (
              item &&
              typeof item === "object" &&
              typeof item.ts === "string" &&
              (item.level === "debug" ||
                item.level === "info" ||
                item.level === "warn" ||
                item.level === "error") &&
              typeof item.scope === "string" &&
              typeof item.event === "string" &&
              typeof item.message === "string"
            ) {
              parsed.push(item as OrchestratorLogEntry);
            }
          } catch {
            // Skip malformed lines.
          }
        }
        if (parsed.length === 0) return;
        if (this.clearGeneration !== generation) return;
        const existingKeys = new Set(this.buffer.map(logEntryKey));
        const uniqueParsed: OrchestratorLogEntry[] = [];
        for (const entry of parsed) {
          const key = logEntryKey(entry);
          if (existingKeys.has(key)) continue;
          existingKeys.add(key);
          uniqueParsed.push(entry);
        }
        if (uniqueParsed.length === 0) return;
        const merged = [...uniqueParsed, ...this.buffer];
        merged.sort((a, b) => a.ts.localeCompare(b.ts));
        this.buffer.length = 0;
        const trimmed = merged.slice(-this.maxBufferSize);
        this.buffer.push(...trimmed);
        loaded = uniqueParsed.length;
      } catch {
        // Missing or unreadable log file on startup is expected.
      }
    });
    this.writeQueue = task.catch(() => undefined);
    await task;
    return loaded;
  }

  async flush(): Promise<void> {
    await this.writeQueue;
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.flush();
  }

  private emit(
    level: OrchestratorLogLevel,
    scope: string,
    event: string,
    message: string,
    fields?: OrchestratorLogFields,
  ): void {
    if (!shouldLogLevel(level, this.minLevel)) return;
    const entry = buildLogEntry(
      {
        level,
        scope,
        event,
        message,
        ts: this.now().toISOString(),
        ...(fields ?? {}),
      },
      this.sanitizeOptions,
    );
    this.record(entry);
  }

  private record(entry: OrchestratorLogEntry): void {
    this.buffer.push(entry);
    if (this.buffer.length > this.maxBufferSize) {
      this.buffer.splice(0, this.buffer.length - this.maxBufferSize);
    }

    if (this.mirrorErrorsToConsole) {
      if (entry.level === "error") {
        console.error(
          `[orchestrator] ${entry.scope}.${entry.event}: ${entry.message}`,
          ...(entry.details ? [entry.details] : []),
        );
      } else if (entry.level === "warn") {
        console.warn(
          `[orchestrator] ${entry.scope}.${entry.event}: ${entry.message}`,
          ...(entry.details ? [entry.details] : []),
        );
      }
    }

    if (this.closed) return;
    const line = `${JSON.stringify(entry)}\n`;
    this.writeQueue = this.writeQueue
      .then(() => this.appendLine(line))
      .catch((error: unknown) => {
        this.reportDiskErrorOnce(error);
      });
  }

  private async ensureDir(): Promise<void> {
    if (this.dirReady) return;
    await mkdir(this.logDir, { recursive: true, mode: 0o700 });
    await chmod(this.logDir, 0o700).catch(() => undefined);
    this.dirReady = true;
  }

  private async getCurrentSize(): Promise<number> {
    if (this.currentSizeBytes !== null) return this.currentSizeBytes;
    try {
      const info = await stat(this.filePath);
      this.currentSizeBytes = info.size;
    } catch {
      this.currentSizeBytes = 0;
    }
    return this.currentSizeBytes;
  }

  private async rotateIfNeeded(incomingBytes: number): Promise<void> {
    const currentSize = await this.getCurrentSize();
    if (currentSize === 0 || currentSize + incomingBytes <= this.maxFileSizeBytes) {
      return;
    }
    if (this.maxFiles === 0) {
      try {
        await rm(this.filePath, { force: true });
      } catch (error) {
        if (!isEnoentError(error)) {
          this.currentSizeBytes = null;
          this.fileModeEnforced = false;
          throw error;
        }
      }
      this.currentSizeBytes = 0;
      this.fileModeEnforced = false;
      return;
    }

    // Remove oldest backup if present.
    try {
      await rm(`${this.filePath}.${this.maxFiles}`, { force: true });
    } catch (error) {
      if (!isEnoentError(error)) throw error;
    }
    // Shift `.i-1` -> `.i`.
    for (let i = this.maxFiles; i >= 2; i -= 1) {
      const src = `${this.filePath}.${i - 1}`;
      const dst = `${this.filePath}.${i}`;
      try {
        await rename(src, dst);
      } catch (error) {
        if (!isEnoentError(error)) throw error;
      }
    }
    try {
      await rename(this.filePath, `${this.filePath}.1`);
    } catch (error) {
      if (!isEnoentError(error)) {
        this.currentSizeBytes = null;
        this.fileModeEnforced = false;
        throw error;
      }
    }
    this.currentSizeBytes = 0;
    this.fileModeEnforced = false;
  }

  private async appendLine(line: string): Promise<void> {
    try {
      await this.ensureDir();
      const bytes = Buffer.byteLength(line, "utf8");
      await this.rotateIfNeeded(bytes);
      const isNewFile = this.currentSizeBytes === 0;
      await appendFile(this.filePath, line, { encoding: "utf8", mode: 0o600 });
      if (isNewFile || !this.fileModeEnforced) {
        await chmod(this.filePath, 0o600).catch(() => undefined);
        this.fileModeEnforced = true;
      }
      this.currentSizeBytes = (this.currentSizeBytes ?? 0) + bytes;
      this.diskErrorReported = false;
    } catch (error) {
      this.dirReady = false;
      this.currentSizeBytes = null;
      this.fileModeEnforced = false;
      throw error;
    }
  }

  private reportDiskErrorOnce(error: unknown): void {
    if (this.diskErrorReported) return;
    this.diskErrorReported = true;
    const message = error instanceof Error ? error.message : String(error);
    console.warn(
      `[orchestrator] file logger degraded (continuing with in-memory ring buffer): ${message}`,
    );
  }
}

function isEnoentError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as NodeJS.ErrnoException).code === "ENOENT"
  );
}

function logEntryKey(entry: OrchestratorLogEntry): string {
  return JSON.stringify([
    entry.ts,
    entry.level,
    entry.scope,
    entry.event,
    entry.message,
    entry.runId ?? null,
    entry.taskId ?? null,
    entry.role ?? null,
    entry.agentId ?? null,
    entry.details ?? null,
  ]);
}
