export type OrchestratorLogLevel = "debug" | "info" | "warn" | "error";

export const LOG_LEVEL_ORDER: Record<OrchestratorLogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export interface OrchestratorLogEntry {
  ts: string;
  level: OrchestratorLogLevel;
  scope: string;
  event: string;
  message: string;
  runId?: string;
  taskId?: string;
  role?: string;
  agentId?: string;
  details?: Record<string, unknown>;
}

export interface OrchestratorLogFields {
  runId?: string;
  taskId?: string;
  role?: string;
  agentId?: string;
  details?: Record<string, unknown>;
}

export interface OrchestratorLogInput extends OrchestratorLogFields {
  level?: OrchestratorLogLevel;
  scope: string;
  event: string;
  message: string;
  ts?: string;
}

export interface OrchestratorLogQuery {
  level?: OrchestratorLogLevel | "all";
  scope?: string;
  runId?: string;
  search?: string;
  limit?: number;
}

export interface OrchestratorLogQueryResult {
  entries: OrchestratorLogEntry[];
  total: number;
  bufferSize: number;
  logFilePath: string;
  minLevel: OrchestratorLogLevel;
}

export interface OrchestratorLogger {
  debug(
    scope: string,
    event: string,
    message: string,
    fields?: OrchestratorLogFields,
  ): void;
  info(
    scope: string,
    event: string,
    message: string,
    fields?: OrchestratorLogFields,
  ): void;
  warn(
    scope: string,
    event: string,
    message: string,
    fields?: OrchestratorLogFields,
  ): void;
  error(
    scope: string,
    event: string,
    message: string,
    fields?: OrchestratorLogFields,
  ): void;
  log?(entry: OrchestratorLogInput): void;
}

export interface OrchestratorLogStore {
  getLogFilePath(): string;
  getLevel(): OrchestratorLogLevel;
  query(filter?: OrchestratorLogQuery): OrchestratorLogQueryResult;
  clear(): { cleared: number; logFilePath: string };
}

export function parseLogLevel(
  raw: string | undefined | null,
  fallback: OrchestratorLogLevel = "info",
): OrchestratorLogLevel {
  if (!raw) return fallback;
  const normalized = raw.trim().toLowerCase();
  if (
    normalized === "debug" ||
    normalized === "info" ||
    normalized === "warn" ||
    normalized === "error"
  ) {
    return normalized;
  }
  return fallback;
}

export function shouldLogLevel(
  entryLevel: OrchestratorLogLevel,
  minLevel: OrchestratorLogLevel,
): boolean {
  return LOG_LEVEL_ORDER[entryLevel] >= LOG_LEVEL_ORDER[minLevel];
}

export const REDACTED_VALUE = "[REDACTED]";
export const DEFAULT_MAX_LOG_STRING_LENGTH = 1_000;
const DEFAULT_MAX_ARRAY_LENGTH = 50;
const DEFAULT_MAX_OBJECT_KEYS = 50;
const DEFAULT_MAX_DEPTH = 6;

const SENSITIVE_KEY_PATTERN =
  /(?:token|secret|authorization|password|passwd|apikey|api_key|api-key|bearer|cookie|credential|privatekey|private_key|private-key)/i;

const BEARER_VALUE_PATTERN = /(\bBearer\s+)(?!\[REDACTED\])[^\s"',;}\]]+/gi;
const BASIC_AUTH_VALUE_PATTERN = /(\bBasic\s+)(?!\[REDACTED\])[^\s"',;}\]]+/gi;
const KV_SECRET_PATTERN =
  /(\b(?:[A-Za-z0-9]+[-_])*(?:token|secret|password|passwd|api[-_]?key|private[-_]?key|authorization|bearer|credential|set[-_]?cookie|cookie|access[-_]?token|refresh[-_]?token|session[-_]?id)["']?\s*[:=]\s*["']?)(?!(?:Bearer|Basic)\s|\[REDACTED\])[^\s"',;&}\]]+/gi;
const SK_TOKEN_PATTERN = /\bsk-[A-Za-z0-9_-]{12,}\b/g;

export interface SanitizeLogOptions {
  maxStringLength?: number;
  maxArrayLength?: number;
  maxObjectKeys?: number;
  maxDepth?: number;
}

export function isSensitiveLogKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERN.test(key);
}

export function redactLogString(raw: string): string {
  return raw
    .replace(BEARER_VALUE_PATTERN, `$1${REDACTED_VALUE}`)
    .replace(BASIC_AUTH_VALUE_PATTERN, `$1${REDACTED_VALUE}`)
    .replace(KV_SECRET_PATTERN, `$1${REDACTED_VALUE}`)
    .replace(SK_TOKEN_PATTERN, REDACTED_VALUE);
}

export function truncateLogString(
  raw: string,
  maxLength = DEFAULT_MAX_LOG_STRING_LENGTH,
): string {
  const redacted = redactLogString(raw);
  if (redacted.length <= maxLength) return redacted;
  const omitted = redacted.length - maxLength;
  return `${redacted.slice(0, maxLength)}... [truncated ${omitted} chars]`;
}

function sanitizeInternal(
  value: unknown,
  opts: Required<SanitizeLogOptions>,
  depth: number,
  seen: WeakSet<object>,
): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    return truncateLogString(value, opts.maxStringLength);
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : String(value);
  }
  if (typeof value === "boolean") return value;
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "symbol") return String(value);
  if (typeof value === "function") return `[Function ${value.name || "anonymous"}]`;

  if (value instanceof Error) {
    return {
      name: value.name,
      message: truncateLogString(value.message, opts.maxStringLength),
      ...(value.stack
        ? { stack: truncateLogString(value.stack, opts.maxStringLength) }
        : {}),
    };
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value !== "object") {
    return String(value);
  }

  if (seen.has(value)) return "[Circular]";
  if (depth >= opts.maxDepth) {
    return Array.isArray(value) ? "[Array truncated]" : "[Object truncated]";
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const limit = Math.min(value.length, opts.maxArrayLength);
      const out: unknown[] = [];
      for (let i = 0; i < limit; i += 1) {
        out.push(sanitizeInternal(value[i], opts, depth + 1, seen));
      }
      if (value.length > limit) {
        out.push(`[... ${value.length - limit} more items]`);
      }
      return out;
    }

    const src = value as Record<string, unknown>;
    const keys = Object.keys(src);
    const limit = Math.min(keys.length, opts.maxObjectKeys);
    const out: Record<string, unknown> = {};
    for (let i = 0; i < limit; i += 1) {
      const key = keys[i]!;
      if (isSensitiveLogKey(key)) {
        out[key] = REDACTED_VALUE;
      } else {
        out[key] = sanitizeInternal(src[key], opts, depth + 1, seen);
      }
    }
    if (keys.length > limit) {
      out.__truncatedKeys = keys.length - limit;
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

export function sanitizeLogValue(
  value: unknown,
  options: SanitizeLogOptions = {},
): unknown {
  const opts: Required<SanitizeLogOptions> = {
    maxStringLength: options.maxStringLength ?? DEFAULT_MAX_LOG_STRING_LENGTH,
    maxArrayLength: options.maxArrayLength ?? DEFAULT_MAX_ARRAY_LENGTH,
    maxObjectKeys: options.maxObjectKeys ?? DEFAULT_MAX_OBJECT_KEYS,
    maxDepth: options.maxDepth ?? DEFAULT_MAX_DEPTH,
  };
  return sanitizeInternal(value, opts, 0, new WeakSet());
}

export function sanitizeLogDetails(
  details: Record<string, unknown> | undefined,
  options: SanitizeLogOptions = {},
): Record<string, unknown> | undefined {
  if (!details) return undefined;
  const sanitized = sanitizeLogValue(details, options);
  if (sanitized && typeof sanitized === "object" && !Array.isArray(sanitized)) {
    return sanitized as Record<string, unknown>;
  }
  return { value: sanitized };
}

export function buildLogEntry(
  input: OrchestratorLogInput,
  options: SanitizeLogOptions = {},
): OrchestratorLogEntry {
  const maxStringLength =
    options.maxStringLength ?? DEFAULT_MAX_LOG_STRING_LENGTH;
  const entry: OrchestratorLogEntry = {
    ts: input.ts ?? new Date().toISOString(),
    level: input.level ?? "info",
    scope: input.scope,
    event: input.event,
    message: truncateLogString(input.message, maxStringLength),
  };
  if (input.runId) entry.runId = input.runId;
  if (input.taskId) entry.taskId = input.taskId;
  if (input.role) entry.role = input.role;
  if (input.agentId) entry.agentId = input.agentId;
  if (input.details !== undefined) {
    const cleaned = sanitizeLogDetails(input.details, options);
    if (cleaned !== undefined && Object.keys(cleaned).length > 0) {
      entry.details = cleaned;
    }
  }
  return entry;
}

export function filterLogEntries(
  entries: readonly OrchestratorLogEntry[],
  filter: OrchestratorLogQuery = {},
): { entries: OrchestratorLogEntry[]; total: number } {
  const levelFilter = filter.level && filter.level !== "all" ? filter.level : undefined;
  const scopeFilter = filter.scope?.trim().toLowerCase() || undefined;
  const runIdFilter = filter.runId?.trim() || undefined;
  const searchFilter = filter.search?.trim().toLowerCase() || undefined;
  const limit =
    filter.limit !== undefined && Number.isFinite(filter.limit)
      ? Math.max(1, Math.min(500, Math.floor(filter.limit)))
      : 200;

  const matched: OrchestratorLogEntry[] = [];
  // Iterate newest-first (ring buffer stores oldest -> newest)
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]!;
    if (levelFilter && !shouldLogLevel(entry.level, levelFilter)) continue;
    if (scopeFilter && !entry.scope.toLowerCase().includes(scopeFilter)) continue;
    if (runIdFilter && entry.runId !== runIdFilter) continue;
    if (searchFilter) {
      const hay = [
        entry.message,
        entry.event,
        entry.scope,
        entry.runId ?? "",
        entry.taskId ?? "",
        entry.role ?? "",
        entry.agentId ?? "",
        entry.details ? safeJsonStringify(entry.details) : "",
      ]
        .join(" ")
        .toLowerCase();
      if (!hay.includes(searchFilter)) continue;
    }
    matched.push(entry);
  }
  return {
    entries: matched.slice(0, limit),
    total: matched.length,
  };
}

function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return "";
  }
}

function emitWith(
  write: (entry: OrchestratorLogEntry) => void,
  minLevel: OrchestratorLogLevel,
  level: OrchestratorLogLevel,
  scope: string,
  event: string,
  message: string,
  fields?: OrchestratorLogFields,
): void {
  if (!shouldLogLevel(level, minLevel)) return;
  write(
    buildLogEntry({
      level,
      scope,
      event,
      message,
      ...(fields ?? {}),
    }),
  );
}

export function createNoopLogger(): OrchestratorLogger {
  const noop = (): void => undefined;
  return {
    debug: noop,
    info: noop,
    warn: noop,
    error: noop,
    log: noop,
  };
}

export const noopLogger: OrchestratorLogger = createNoopLogger();

export function createConsoleLogger(options: {
  minLevel?: OrchestratorLogLevel;
  prefix?: string;
} = {}): OrchestratorLogger {
  const minLevel = options.minLevel ?? "info";
  const prefix = options.prefix ?? "[orchestrator]";
  const write = (entry: OrchestratorLogEntry): void => {
    const line = `${prefix} [${entry.level}] ${entry.scope}.${entry.event}: ${entry.message}`;
    const meta = {
      ...(entry.runId ? { runId: entry.runId } : {}),
      ...(entry.taskId ? { taskId: entry.taskId } : {}),
      ...(entry.role ? { role: entry.role } : {}),
      ...(entry.agentId ? { agentId: entry.agentId } : {}),
      ...(entry.details ? { details: entry.details } : {}),
    };
    const hasMeta = Object.keys(meta).length > 0;
    if (entry.level === "error") {
      if (hasMeta) console.error(line, meta);
      else console.error(line);
    } else if (entry.level === "warn") {
      if (hasMeta) console.warn(line, meta);
      else console.warn(line);
    } else {
      if (hasMeta) console.log(line, meta);
      else console.log(line);
    }
  };
  return {
    debug: (s, e, m, f) => emitWith(write, minLevel, "debug", s, e, m, f),
    info: (s, e, m, f) => emitWith(write, minLevel, "info", s, e, m, f),
    warn: (s, e, m, f) => emitWith(write, minLevel, "warn", s, e, m, f),
    error: (s, e, m, f) => emitWith(write, minLevel, "error", s, e, m, f),
    log: (input) => {
      const level = input.level ?? "info";
      if (!shouldLogLevel(level, minLevel)) return;
      write(buildLogEntry({ ...input, level }));
    },
  };
}

export class MemoryOrchestratorLogger
  implements OrchestratorLogger, OrchestratorLogStore
{
  private readonly buffer: OrchestratorLogEntry[] = [];
  private readonly maxEntries: number;
  private minLevel: OrchestratorLogLevel;
  private readonly logFilePath: string;

  constructor(
    options: {
      maxEntries?: number;
      minLevel?: OrchestratorLogLevel;
      logFilePath?: string;
    } = {},
  ) {
    this.maxEntries = Math.max(1, options.maxEntries ?? 500);
    this.minLevel = options.minLevel ?? "debug";
    this.logFilePath = options.logFilePath ?? "(memory)";
  }

  get entries(): readonly OrchestratorLogEntry[] {
    return this.buffer;
  }

  getLogFilePath(): string {
    return this.logFilePath;
  }

  getLevel(): OrchestratorLogLevel {
    return this.minLevel;
  }

  setLevel(level: OrchestratorLogLevel): void {
    this.minLevel = level;
  }

  debug(scope: string, event: string, message: string, fields?: OrchestratorLogFields): void {
    this.writeEntry("debug", scope, event, message, fields);
  }

  info(scope: string, event: string, message: string, fields?: OrchestratorLogFields): void {
    this.writeEntry("info", scope, event, message, fields);
  }

  warn(scope: string, event: string, message: string, fields?: OrchestratorLogFields): void {
    this.writeEntry("warn", scope, event, message, fields);
  }

  error(scope: string, event: string, message: string, fields?: OrchestratorLogFields): void {
    this.writeEntry("error", scope, event, message, fields);
  }

  log(input: OrchestratorLogInput): void {
    const level = input.level ?? "info";
    if (!shouldLogLevel(level, this.minLevel)) return;
    this.push(buildLogEntry({ ...input, level }));
  }

  query(filter: OrchestratorLogQuery = {}): OrchestratorLogQueryResult {
    const filtered = filterLogEntries(this.buffer, filter);
    return {
      entries: filtered.entries,
      total: filtered.total,
      bufferSize: this.buffer.length,
      logFilePath: this.logFilePath,
      minLevel: this.minLevel,
    };
  }

  clear(): { cleared: number; logFilePath: string } {
    const cleared = this.buffer.length;
    this.buffer.length = 0;
    return { cleared, logFilePath: this.logFilePath };
  }

  private writeEntry(
    level: OrchestratorLogLevel,
    scope: string,
    event: string,
    message: string,
    fields?: OrchestratorLogFields,
  ): void {
    if (!shouldLogLevel(level, this.minLevel)) return;
    this.push(buildLogEntry({ level, scope, event, message, ...(fields ?? {}) }));
  }

  private push(entry: OrchestratorLogEntry): void {
    this.buffer.push(entry);
    if (this.buffer.length > this.maxEntries) {
      this.buffer.splice(0, this.buffer.length - this.maxEntries);
    }
  }
}

export function createMemoryLogger(options?: {
  maxEntries?: number;
  minLevel?: OrchestratorLogLevel;
  logFilePath?: string;
}): MemoryOrchestratorLogger {
  return new MemoryOrchestratorLogger(options);
}
