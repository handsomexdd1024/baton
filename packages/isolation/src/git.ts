import { spawn } from "node:child_process";
import { constants as osConstants } from "node:os";
import path from "node:path";

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
}

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;
const KILL_FALLBACK_GRACE_MS = 1_500;

function trimUtf8HeadEnd(buf: Buffer, len: number): number {
  if (len <= 0) return 0;
  let i = len - 1;
  let continuation = 0;
  while (i >= 0 && (buf[i]! & 0xc0) === 0x80 && continuation < 3) {
    i--;
    continuation++;
  }
  if (i < 0) return 0;
  const first = buf[i]!;
  let need: number;
  if ((first & 0x80) === 0) need = 1;
  else if ((first & 0xe0) === 0xc0) need = 2;
  else if ((first & 0xf0) === 0xe0) need = 3;
  else if ((first & 0xf8) === 0xf0) need = 4;
  else return i;
  return len - i >= need ? len : i;
}

function trimUtf8TailStart(buf: Buffer, start: number): number {
  let s = Math.max(0, Math.min(start, buf.length));
  while (s < buf.length && (buf[s]! & 0xc0) === 0x80) s++;
  return s;
}

/**
 * Byte-bounded stream accumulator. Keeps a bounded head and tail while
 * discarding middle bytes, so a chatty command cannot exhaust memory.
 */
class BoundedOutput {
  private head: Buffer = Buffer.alloc(0);
  private tail: Buffer = Buffer.alloc(0);
  private totalBytes = 0;
  private readonly headCap: number;
  private readonly tailCap: number;

  constructor(private readonly maxBytes: number) {
    this.headCap = Math.floor(maxBytes / 2);
    this.tailCap = maxBytes - this.headCap;
  }

  append(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.totalBytes += chunk.length;
    if (this.maxBytes <= 0) return;
    let rest = chunk;
    if (this.head.length < this.headCap) {
      const take = Math.min(this.headCap - this.head.length, rest.length);
      this.head = Buffer.concat([this.head, rest.subarray(0, take)]);
      rest = rest.subarray(take);
    }
    if (rest.length === 0) return;
    if (this.tail.length + rest.length <= this.tailCap) {
      this.tail = Buffer.concat([this.tail, rest]);
    } else {
      const combined = Buffer.concat([this.tail, rest]);
      this.tail = combined.subarray(combined.length - this.tailCap);
    }
  }

  toString(): string {
    if (this.totalBytes === 0) return "";
    if (this.totalBytes <= this.maxBytes) {
      return Buffer.concat([this.head, this.tail]).toString("utf8");
    }
    if (this.maxBytes <= 0) return "";

    let marker = "";
    let markerBytes = 0;
    let headEnd = 0;
    let tailStart = this.tail.length;
    for (let i = 0; i < 4; i++) {
      const available = Math.max(0, this.maxBytes - markerBytes);
      const headBudget = Math.min(this.head.length, Math.floor(available / 2));
      const tailBudget = Math.min(this.tail.length, available - headBudget);
      headEnd = trimUtf8HeadEnd(this.head, headBudget);
      tailStart = trimUtf8TailStart(this.tail, this.tail.length - tailBudget);
      const dropped = Math.max(
        0,
        this.totalBytes - headEnd - (this.tail.length - tailStart),
      );
      const nextMarker = `\n...[truncated ${dropped} bytes]...\n`;
      const nextBytes = Buffer.byteLength(nextMarker, "utf8");
      const stable = nextBytes === markerBytes;
      marker = nextMarker;
      markerBytes = nextBytes;
      if (stable) break;
    }

    if (Buffer.byteLength(marker, "utf8") > this.maxBytes) {
      const end = trimUtf8HeadEnd(
        this.head,
        Math.min(this.head.length, this.maxBytes),
      );
      return this.head.subarray(0, end).toString("utf8");
    }
    return (
      this.head.subarray(0, headEnd).toString("utf8") +
      marker +
      this.tail.subarray(tailStart).toString("utf8")
    );
  }
}

function buildEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    LC_ALL: "C",
  };
  if (extra) {
    for (const [key, value] of Object.entries(extra)) {
      if (value !== undefined) env[key] = value;
    }
  }
  return env;
}

export class GitExec {
  async run(
    cwd: string,
    args: readonly string[],
    opts: {
      timeoutMs?: number;
      maxOutputBytes?: number;
      env?: NodeJS.ProcessEnv;
      signal?: AbortSignal;
    } = {},
  ): Promise<ExecResult> {
    const startedAt = Date.now();
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxOutputBytes = Math.max(
      0,
      opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
    );
    const signal = opts.signal;

    if (signal?.aborted) {
      return {
        exitCode: 130,
        stdout: "",
        stderr: "",
        durationMs: 0,
        timedOut: false,
      };
    }

    const env = buildEnv(opts.env);
    const stdout = new BoundedOutput(maxOutputBytes);
    const stderr = new BoundedOutput(maxOutputBytes);

    return await new Promise<ExecResult>((resolve) => {
      let settled = false;
      let timedOut = false;
      let aborted = false;
      let spawnError: Error | null = null;
      let timer: NodeJS.Timeout | undefined;
      let killFallbackTimer: NodeJS.Timeout | undefined;
      let removeAbortListener: (() => void) | undefined;
      let latestClose: { code: number | null; signal: NodeJS.Signals | null } | null =
        null;

      const makeSpawnFailure = (message: string): ExecResult => ({
        exitCode: 127,
        stdout: "",
        stderr: message,
        durationMs: Math.max(0, Date.now() - startedAt),
        timedOut: false,
      });

      let child: ReturnType<typeof spawn>;
      try {
        child = spawn("git", [...args], {
          cwd,
          env,
          detached: true,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });
      } catch (err) {
        resolve(
          makeSpawnFailure(
            `spawn error: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
        return;
      }

      const killTree = (): void => {
        const pid = child.pid;
        if (pid !== undefined && process.platform !== "win32") {
          try {
            process.kill(-pid, "SIGKILL");
            return;
          } catch {
            // Fall through to direct child kill.
          }
        }
        try {
          if (pid !== undefined) child.kill("SIGKILL");
        } catch {
          // Process already exited.
        }
      };

      const finish = (info?: {
        code: number | null;
        signal: NodeJS.Signals | null;
      }): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (killFallbackTimer) clearTimeout(killFallbackTimer);
        removeAbortListener?.();

        let exitCode: number;
        if (timedOut) {
          exitCode = 124;
        } else if (aborted) {
          exitCode = 130;
        } else if (spawnError) {
          exitCode = 127;
        } else {
          const code = info?.code ?? latestClose?.code ?? null;
          const sig = info?.signal ?? latestClose?.signal ?? null;
          if (typeof code === "number") {
            exitCode = code;
          } else if (sig) {
            const num = osConstants.signals[sig];
            exitCode =
              typeof num === "number" && num > 0 ? 128 + num : 1;
          } else {
            exitCode = 1;
          }
        }

        let errText = stderr.toString();
        if (spawnError) {
          const msg = `spawn error: ${spawnError.message}`;
          errText = errText.length > 0 ? `${errText}\n${msg}` : msg;
        }

        resolve({
          exitCode,
          stdout: stdout.toString(),
          stderr: errText,
          durationMs: Math.max(0, Date.now() - startedAt),
          timedOut,
        });
      };

      const forceKill = (): void => {
        killTree();
        if (!killFallbackTimer) {
          killFallbackTimer = setTimeout(() => {
            try {
              child.stdout?.destroy();
              child.stderr?.destroy();
            } catch {
              // Streams may already be closed.
            }
            finish();
          }, KILL_FALLBACK_GRACE_MS);
        }
      };

      child.stdout?.on("data", (chunk: Buffer) => {
        stdout.append(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr.append(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      child.on("error", (err) => {
        spawnError = err;
        finish();
      });
      child.on("close", (code, closeSignal) => {
        latestClose = { code, signal: closeSignal };
        finish({ code, signal: closeSignal });
      });

      if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
        timer = setTimeout(() => {
          if (settled) return;
          timedOut = true;
          forceKill();
        }, timeoutMs);
      }

      if (signal) {
        const onAbort = (): void => {
          if (settled) return;
          aborted = true;
          forceKill();
        };
        signal.addEventListener("abort", onAbort, { once: true });
        removeAbortListener = () => signal.removeEventListener("abort", onAbort);
      }
    });
  }

  private throwFailure(label: string, result: ExecResult): never {
    const detail =
      result.stderr.trim() ||
      result.stdout.trim() ||
      `exit code ${result.exitCode}`;
    throw new Error(
      `git ${label} failed (exit ${result.exitCode}${result.timedOut ? ", timed out" : ""}): ${detail}`,
    );
  }

  async getHeadCommit(cwd: string): Promise<string> {
    const res = await this.run(cwd, ["rev-parse", "HEAD"]);
    if (res.exitCode !== 0) this.throwFailure("rev-parse HEAD", res);
    const sha = res.stdout.trim();
    if (sha.length === 0) {
      throw new Error("git rev-parse HEAD returned empty output");
    }
    return sha;
  }

  async getStatusPorcelain(cwd: string): Promise<string[]> {
    const res = await this.run(cwd, [
      "-c",
      "core.quotepath=false",
      "status",
      "--porcelain=v1",
      "-uall",
      "-z",
    ]);
    if (res.exitCode !== 0) this.throwFailure("status --porcelain", res);
    return res.stdout.split("\0").filter((entry) => entry.length > 0);
  }

  async getDiffNameOnly(cwd: string, baseCommit: string): Promise<string[]> {
    const res = await this.run(cwd, [
      "-c",
      "core.quotepath=false",
      "diff",
      "--name-only",
      "-z",
      baseCommit,
    ]);
    if (res.exitCode !== 0) this.throwFailure("diff --name-only", res);
    return res.stdout.split("\0").filter((entry) => entry.length > 0);
  }

  async writeTree(cwd: string): Promise<string> {
    const res = await this.run(cwd, ["write-tree"]);
    if (res.exitCode !== 0) this.throwFailure("write-tree", res);
    const hash = res.stdout.trim();
    if (hash.length === 0) {
      throw new Error("git write-tree returned empty output");
    }
    return hash;
  }

  assertPathInsideRoot(root: string, targetPath: string): string {
    if (typeof targetPath !== "string" || targetPath.includes("\0")) {
      throw new Error("Invalid target path");
    }
    const resolvedRoot = path.resolve(root);
    const resolvedTarget = path.isAbsolute(targetPath)
      ? path.resolve(targetPath)
      : path.resolve(resolvedRoot, targetPath);
    const relative = path.relative(resolvedRoot, resolvedTarget);
    if (relative === "") return resolvedTarget;
    if (
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    ) {
      throw new Error(
        `Path escapes root "${resolvedRoot}": ${JSON.stringify(targetPath)}`,
      );
    }
    return resolvedTarget;
  }
}
