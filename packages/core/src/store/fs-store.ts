import { createHash, randomBytes } from "node:crypto";
import {
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  stat,
  unlink,
} from "node:fs/promises";
import { basename, extname, join, resolve, sep } from "node:path";
import {
  ArtifactEntrySchema,
  CommLogEntrySchema,
  OrchEventSchema,
  RunStateSchema,
  SHARED_NOTE_MAX_BYTES,
  SharedNoteKeySchema,
  type ArtifactEntry,
  type CommLogEntry,
  type OrchEvent,
  type RunState,
} from "@baton/protocol";

const WAL_MAX_BYTES = 5 * 1024 * 1024;
const SNAPSHOT_FILE = "snapshot.json";
const WAL_FILE = "events.jsonl";
const COMM_LOG_FILE = "comm-log.jsonl";
const NOTES_DIR = "notes";
const ARTIFACT_MANIFEST_FILE = ".manifest.json";
const ROTATED_WAL_PATTERN = /^events\.(\d+)\.jsonl$/;
const ArtifactManifestSchema = ArtifactEntrySchema.array();

function isEnoent(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

function assertSafeSegment(raw: string, label: string): string {
  const value = raw.trim();
  if (
    value.length === 0 ||
    value === "." ||
    value === ".." ||
    value.includes("/") ||
    value.includes("\\") ||
    value.includes("\0")
  ) {
    throw new Error(`Invalid ${label}: contains unsafe path segment`);
  }
  return value;
}

function sanitizeArtifactFilename(raw: string): string {
  const normalized = raw.replaceAll("\\", "/").replaceAll("\0", "");
  const base = basename(normalized).trim();
  const cleaned = base
    .replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/^\.+$/, "");
  if (
    cleaned.length === 0 ||
    cleaned === "." ||
    cleaned === ".." ||
    cleaned.includes("/") ||
    cleaned.includes("\\")
  ) {
    throw new Error(`Invalid artifact filename: "${raw}"`);
  }
  return cleaned;
}

function assertContainedPath(parentDir: string, targetPath: string): void {
  const absParent = resolve(parentDir);
  const absTarget = resolve(targetPath);
  if (!absTarget.startsWith(`${absParent}${sep}`)) {
    throw new Error(`Path escapes allowed directory: "${targetPath}"`);
  }
}

function inferMimeType(filename: string): string {
  switch (extname(filename).toLowerCase()) {
    case ".json":
      return "application/json";
    case ".jsonl":
      return "application/x-ndjson";
    case ".txt":
    case ".log":
      return "text/plain";
    case ".md":
      return "text/markdown";
    case ".html":
    case ".htm":
      return "text/html";
    case ".xml":
      return "application/xml";
    case ".csv":
      return "text/csv";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".svg":
      return "image/svg+xml";
    case ".pdf":
      return "application/pdf";
    case ".zip":
      return "application/zip";
    case ".wasm":
      return "application/wasm";
    default:
      return "application/octet-stream";
  }
}

async function writeSyncedFile(
  filePath: string,
  content: string | Uint8Array,
): Promise<void> {
  const fh = await open(filePath, "w");
  try {
    await fh.writeFile(content);
    await fh.sync();
  } finally {
    await fh.close();
  }
}

async function appendSyncedFile(
  filePath: string,
  content: string,
): Promise<void> {
  const fh = await open(filePath, "a");
  try {
    await fh.writeFile(content, "utf8");
    await fh.sync();
  } finally {
    await fh.close();
  }
}

async function writeAtomicFile(
  finalPath: string,
  content: string | Uint8Array,
): Promise<void> {
  const tmpPath = `${finalPath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeSyncedFile(tmpPath, content);
    await rename(tmpPath, finalPath);
  } catch (error) {
    await unlink(tmpPath).catch(() => undefined);
    throw error;
  }
}

export class FsStore {
  private readonly locks = new Map<string, Promise<void>>();
  private readonly artifactLocks = new Map<string, Promise<void>>();

  private async withArtifactLock<T>(
    runId: string,
    attemptId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const key = `${runId}\0${attemptId}`;
    const prev = this.artifactLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolveLock) => {
      release = resolveLock;
    });
    const tail = prev.then(
      () => current,
      () => current,
    );
    this.artifactLocks.set(key, tail);

    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.artifactLocks.get(key) === tail) {
        this.artifactLocks.delete(key);
      }
    }
  }

  constructor(public readonly baseDir: string) {}

  private runDir(runId: string): string {
    const safeRunId = assertSafeSegment(runId, "runId");
    const dir = join(this.baseDir, safeRunId);
    assertContainedPath(this.baseDir, dir);
    return dir;
  }

  /**
   * Serializes async operations per `runId` using an in-memory FIFO queue.
   * Operations targeting different `runId` values run concurrently.
   */
  async withRunLock<T>(runId: string, fn: () => Promise<T>): Promise<T> {
    const key = assertSafeSegment(runId, "runId");
    const prev = this.locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolveLock) => {
      release = resolveLock;
    });
    const tail = prev.then(
      () => current,
      () => current,
    );
    this.locks.set(key, tail);

    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(key) === tail) {
        this.locks.delete(key);
      }
    }
  }

  async saveSnapshotAtomic(state: RunState): Promise<void> {
    const validated = RunStateSchema.parse(state);
    const dir = this.runDir(validated.runId);
    await mkdir(dir, { recursive: true });
    const snapshotPath = join(dir, SNAPSHOT_FILE);
    await writeAtomicFile(snapshotPath, `${JSON.stringify(validated, null, 2)}\n`);
  }

  async loadSnapshot(runId: string): Promise<RunState | null> {
    const snapshotPath = join(this.runDir(runId), SNAPSHOT_FILE);
    try {
      const raw = await readFile(snapshotPath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      return RunStateSchema.parse(parsed);
    } catch (error) {
      if (isEnoent(error)) return null;
      throw error;
    }
  }

  async appendWalEvents(
    runId: string,
    events: readonly OrchEvent[],
  ): Promise<void> {
    if (events.length === 0) return;
    const dir = this.runDir(runId);
    await mkdir(dir, { recursive: true });

    const lines = events.map((event) => JSON.stringify(OrchEventSchema.parse(event)));
    const payload = `${lines.join("\n")}\n`;
    const payloadBytes = Buffer.byteLength(payload, "utf8");
    const walPath = join(dir, WAL_FILE);

    let currentSize = 0;
    try {
      const info = await stat(walPath);
      currentSize = info.size;
    } catch (error) {
      if (!isEnoent(error)) throw error;
    }

    if (currentSize > 0 && currentSize + payloadBytes > WAL_MAX_BYTES) {
      const entries = await readdir(dir);
      let maxIndex = 0;
      for (const name of entries) {
        const match = ROTATED_WAL_PATTERN.exec(name);
        if (match && match[1]) {
          const idx = Number.parseInt(match[1], 10);
          if (idx > maxIndex) maxIndex = idx;
        }
      }
      const rotatedPath = join(dir, `events.${maxIndex + 1}.jsonl`);
      await rename(walPath, rotatedPath);
    }

    await appendSyncedFile(walPath, payload);
  }

  async readWalEvents(runId: string, afterSeq?: number): Promise<OrchEvent[]> {
    const dir = this.runDir(runId);
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch (error) {
      if (isEnoent(error)) return [];
      throw error;
    }

    const rotated: Array<{ index: number; name: string }> = [];
    let hasActiveWal = false;
    for (const name of entries) {
      if (name === WAL_FILE) {
        hasActiveWal = true;
        continue;
      }
      const match = ROTATED_WAL_PATTERN.exec(name);
      if (match && match[1]) {
        rotated.push({ index: Number.parseInt(match[1], 10), name });
      }
    }

    rotated.sort((a, b) => a.index - b.index);
    const orderedFiles = rotated.map((r) => r.name);
    if (hasActiveWal) {
      orderedFiles.push(WAL_FILE);
    }

    const events: OrchEvent[] = [];
    for (const filename of orderedFiles) {
      const raw = await readFile(join(dir, filename), "utf8");
      const lines = raw.split(/\r?\n/);
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed.length === 0) continue;
        const event = OrchEventSchema.parse(JSON.parse(trimmed));
        if (afterSeq === undefined || event.seq > afterSeq) {
          events.push(event);
        }
      }
    }

    events.sort((a, b) => a.seq - b.seq);
    return events;
  }

  async appendCommLog(runId: string, entry: CommLogEntry): Promise<void> {
    const validated = CommLogEntrySchema.parse(entry);
    const dir = this.runDir(runId);
    await mkdir(dir, { recursive: true });
    await appendSyncedFile(
      join(dir, COMM_LOG_FILE),
      `${JSON.stringify(validated)}\n`,
    );
  }

  async readCommLog(
    runId: string,
    opts?: { afterSeq?: number; limit?: number },
  ): Promise<CommLogEntry[]> {
    const logPath = join(this.runDir(runId), COMM_LOG_FILE);
    let raw: string;
    try {
      raw = await readFile(logPath, "utf8");
    } catch (error) {
      if (isEnoent(error)) return [];
      throw error;
    }

    const afterSeq = opts?.afterSeq ?? 0;
    const entries: CommLogEntry[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      const entry = CommLogEntrySchema.parse(JSON.parse(trimmed));
      if (entry.seq > afterSeq) {
        entries.push(entry);
      }
    }
    entries.sort((a, b) => a.seq - b.seq);
    if (opts?.limit !== undefined) {
      const limit = Math.max(0, Math.floor(opts.limit));
      return entries.slice(-limit);
    }
    return entries;
  }

  async writeSharedNote(
    runId: string,
    key: string,
    body: string,
    maxBytes: number = SHARED_NOTE_MAX_BYTES,
  ): Promise<{ bytes: number }> {
    const safeKey = SharedNoteKeySchema.parse(key);
    if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
      throw new Error(
        `Shared note maxBytes must be a positive integer (got ${String(maxBytes)})`,
      );
    }
    const bytes = Buffer.byteLength(body, "utf8");
    if (bytes > maxBytes) {
      throw new Error(
        `Shared note "${safeKey}" exceeds maximum size (${bytes} > ${maxBytes} bytes)`,
      );
    }
    const dir = this.runDir(runId);
    const notesDir = join(dir, NOTES_DIR);
    assertContainedPath(dir, notesDir);
    await mkdir(notesDir, { recursive: true });
    const notePath = join(notesDir, `${safeKey}.md`);
    assertContainedPath(notesDir, notePath);
    await writeAtomicFile(notePath, body);
    return { bytes };
  }

  async readSharedNote(runId: string, key: string): Promise<string | null> {
    const safeKey = SharedNoteKeySchema.parse(key);
    const dir = this.runDir(runId);
    const notesDir = join(dir, NOTES_DIR);
    const notePath = join(notesDir, `${safeKey}.md`);
    assertContainedPath(notesDir, notePath);
    try {
      return await readFile(notePath, "utf8");
    } catch (error) {
      if (isEnoent(error)) return null;
      throw error;
    }
  }

  async listRunIds(): Promise<string[]> {
    let entries;
    try {
      entries = await readdir(this.baseDir, { withFileTypes: true });
    } catch (error) {
      if (isEnoent(error)) return [];
      throw error;
    }

    const runIds: string[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const snapshotPath = join(this.baseDir, entry.name, SNAPSHOT_FILE);
      try {
        const info = await stat(snapshotPath);
        if (info.isFile()) {
          runIds.push(entry.name);
        }
      } catch (error) {
        if (!isEnoent(error)) throw error;
      }
    }
    runIds.sort();
    return runIds;
  }

  async readArtifactManifest(
    runId: string,
    attemptId: string,
  ): Promise<ArtifactEntry[]> {
    const dir = this.runDir(runId);
    const safeAttemptId = assertSafeSegment(attemptId, "attemptId");
    const artifactDir = join(dir, "artifacts", safeAttemptId);
    assertContainedPath(dir, artifactDir);
    const manifestPath = join(artifactDir, ARTIFACT_MANIFEST_FILE);
    assertContainedPath(artifactDir, manifestPath);

    let raw: string;
    try {
      raw = await readFile(manifestPath, "utf8");
    } catch (error) {
      if (isEnoent(error)) return [];
      throw error;
    }

    const parsed = ArtifactManifestSchema.parse(JSON.parse(raw));
    const expectedPrefix = `artifacts/${safeAttemptId}/`;
    for (const entry of parsed) {
      if (!entry.path.startsWith(expectedPrefix)) {
        throw new Error(
          `Artifact manifest entry "${entry.path}" escapes attempt "${safeAttemptId}"`,
        );
      }
    }
    return parsed;
  }

  async saveArtifact(
    runId: string,
    attemptId: string,
    filename: string,
    content: Uint8Array,
  ): Promise<ArtifactEntry> {
    const dir = this.runDir(runId);
    const safeAttemptId = assertSafeSegment(attemptId, "attemptId");
    const safeName = sanitizeArtifactFilename(filename);
    if (safeName === ARTIFACT_MANIFEST_FILE) {
      throw new Error(`Reserved artifact filename: "${ARTIFACT_MANIFEST_FILE}"`);
    }

    const artifactDir = join(dir, "artifacts", safeAttemptId);
    assertContainedPath(dir, artifactDir);
    await mkdir(artifactDir, { recursive: true });

    const finalPath = join(artifactDir, safeName);
    assertContainedPath(artifactDir, finalPath);

    const sha256 = createHash("sha256").update(content).digest("hex");
    const entry: ArtifactEntry = {
      path: `artifacts/${safeAttemptId}/${safeName}`,
      mimeType: inferMimeType(safeName),
      bytes: content.byteLength,
      sha256,
      uploadedAt: Date.now(),
    };

    return await this.withArtifactLock(runId, safeAttemptId, async () => {
      await writeAtomicFile(finalPath, content);
      const existing = await this.readArtifactManifest(runId, safeAttemptId);
      const next = existing.filter((item) => item.path !== entry.path);
      next.push(entry);
      const manifestPath = join(artifactDir, ARTIFACT_MANIFEST_FILE);
      assertContainedPath(artifactDir, manifestPath);
      await writeAtomicFile(
        manifestPath,
        Buffer.from(`${JSON.stringify(next, null, 2)}\n`, "utf8"),
      );
      return entry;
    });
  }
}
