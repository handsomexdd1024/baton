import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isIPv4, isIPv6 } from "node:net";
import { z } from "zod";
import type { FsStore } from "@baton/core";
import {
  buildErrorPayload,
  err,
  ok,
  type KernelResult,
} from "@baton/protocol";

import {
  SESSION_TOKEN_PREFIX,
  isSessionToken,
  redactSessionId,
  type ActiveLeaseRegistry,
} from "../lease-registry.js";

const DEFAULT_MAX_ARTIFACT_BYTES = 20 * 1024 * 1024;
const ARTIFACT_ROUTE_PATTERN = /^\/artifacts\/([^/]+)\/([^/]+)$/;

export const McpTokenClaimsSchema = z.object({
  runId: z.string().min(1),
  taskId: z.string().min(1),
  attemptId: z.string().min(1),
  leaseEpoch: z.number().int().nonnegative(),
  role: z.string().min(1),
  exp: z.number().int().positive(),
  sessionId: z.string().min(1).optional(),
});

export interface McpTokenClaims {
  runId: string;
  taskId: string;
  attemptId: string;
  leaseEpoch: number;
  role: string;
  exp: number;
  sessionId?: string;
}

export type ActiveLeaseValidator = (
  claims: McpTokenClaims,
) => Promise<{ ok: boolean; reason?: string }>;

export interface ArtifactUploadOptions {
  auth: McpAuthAuthority;
  store: FsStore;
  maxBytes?: number;
  validateActiveLease?: ActiveLeaseValidator;
  leaseRegistry?: ActiveLeaseRegistry;
}

function isPrivateOrLoopbackIPv4(ip: string): boolean {
  const parts = ip.split(".").map((segment) => Number.parseInt(segment, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts as [number, number, number, number];
  // Unspecified wildcard 0.0.0.0/8 is explicitly rejected.
  if (a === 0) return false;
  // Loopback: 127.0.0.0/8
  if (a === 127) return true;
  // RFC1918: 10.0.0.0/8
  if (a === 10) return true;
  // RFC1918: 172.16.0.0/12
  if (a === 172 && b >= 16 && b <= 31) return true;
  // RFC1918: 192.168.0.0/16
  if (a === 192 && b === 168) return true;
  // CGNAT / Tailscale: 100.64.0.0/10
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function isZeroIPv6(ip: string): boolean {
  return ip === "::" || /^0+(:0+){7}$/.test(ip);
}

function normalizeHost(raw: string): string {
  let host = raw.trim().toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) {
    host = host.slice(1, -1);
  }
  if (host.startsWith("::ffff:")) {
    const mapped = host.slice("::ffff:".length);
    if (isIPv4(mapped)) return mapped;
  }
  return host;
}

/**
 * Guards server bind addresses against accidental public or wildcard exposure.
 * Allows loopback (localhost, 127/8, ::1), RFC1918 (10/8, 172.16/12, 192.168/16),
 * and CGNAT/Tailscale (100.64/10). Rejects 0.0.0.0, ::, and public hosts unless
 * `allowPublicBind` is explicitly `true`.
 */
export function assertSafeBindHost(
  host: string,
  allowPublicBind = false,
): KernelResult<void> {
  const normalized = normalizeHost(host);
  if (normalized.length === 0) {
    return err("ERR_PERMISSION_DENIED", "Bind host must be non-empty");
  }
  if (allowPublicBind) {
    return ok(undefined);
  }
  if (normalized === "localhost" || normalized.endsWith(".localhost")) {
    return ok(undefined);
  }
  if (normalized === "0.0.0.0" || isZeroIPv6(normalized)) {
    return err(
      "ERR_PERMISSION_DENIED",
      `Refusing wildcard bind host "${host}" without allowPublicBind=true`,
      { host },
    );
  }
  if (isIPv4(normalized)) {
    if (isPrivateOrLoopbackIPv4(normalized)) {
      return ok(undefined);
    }
    return err(
      "ERR_PERMISSION_DENIED",
      `Refusing public IPv4 bind host "${host}" without allowPublicBind=true`,
      { host },
    );
  }
  if (isIPv6(normalized)) {
    if (normalized === "::1" || normalized === "0:0:0:0:0:0:0:1") {
      return ok(undefined);
    }
    const firstHextet = normalized.split(":")[0] ?? "";
    const firstVal = Number.parseInt(firstHextet || "0", 16);
    // ULA fc00::/7 (includes Tailscale IPv6 fd7a::)
    if (Number.isInteger(firstVal) && firstVal >= 0xfc00 && firstVal <= 0xfdff) {
      return ok(undefined);
    }
    return err(
      "ERR_PERMISSION_DENIED",
      `Refusing public IPv6 bind host "${host}" without allowPublicBind=true`,
      { host },
    );
  }
  return err(
    "ERR_PERMISSION_DENIED",
    `Refusing non-loopback/non-private bind host "${host}" without allowPublicBind=true`,
    { host },
  );
}

export class McpAuthAuthority {
  private readonly secret: Buffer;
  private leaseRegistry: ActiveLeaseRegistry | undefined;

  constructor(
    secret?: string,
    options?: { leaseRegistry?: ActiveLeaseRegistry },
  ) {
    if (secret !== undefined && secret.length > 0) {
      this.secret = Buffer.from(secret, "utf8");
    } else {
      this.secret = randomBytes(32);
    }
    this.leaseRegistry = options?.leaseRegistry;
  }

  setLeaseRegistry(registry: ActiveLeaseRegistry | undefined): void {
    this.leaseRegistry = registry;
  }

  getLeaseRegistry(): ActiveLeaseRegistry | undefined {
    return this.leaseRegistry;
  }

  signSessionToken(sessionId: string): string {
    if (
      !isSessionToken(sessionId) ||
      sessionId.includes(".") ||
      sessionId.length <= SESSION_TOKEN_PREFIX.length
    ) {
      throw new Error("Invalid public sessionId for signing");
    }
    const sigB64 = createHmac("sha256", this.secret)
      .update(sessionId)
      .digest("base64url");
    return `${sessionId}.${sigB64}`;
  }

  mintToken(claims: Omit<McpTokenClaims, "exp"> & { ttlMs: number }): string {
    if (!Number.isFinite(claims.ttlMs) || claims.ttlMs <= 0) {
      throw new Error("ttlMs must be a positive finite number");
    }
    const payload: McpTokenClaims = McpTokenClaimsSchema.parse({
      runId: claims.runId,
      taskId: claims.taskId,
      attemptId: claims.attemptId,
      leaseEpoch: claims.leaseEpoch,
      role: claims.role,
      exp: Date.now() + Math.floor(claims.ttlMs),
    });
    const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString(
      "base64url",
    );
    const sigB64 = createHmac("sha256", this.secret)
      .update(payloadB64)
      .digest("base64url");
    return `${payloadB64}.${sigB64}`;
  }

  verifyToken(
    authHeader: string | undefined,
    options?: { leaseRegistry?: ActiveLeaseRegistry },
  ): KernelResult<McpTokenClaims> {
    if (typeof authHeader !== "string" || authHeader.length === 0) {
      return err("ERR_PERMISSION_DENIED", "Missing Authorization header");
    }
    const match = /^Bearer\s+([^\s]+)$/i.exec(authHeader.trim());
    if (!match || !match[1]) {
      return err(
        "ERR_PERMISSION_DENIED",
        "Authorization header must use Bearer scheme",
      );
    }
    const token = match[1];
    if (isSessionToken(token)) {
      const registry = options?.leaseRegistry ?? this.leaseRegistry;
      if (!registry) {
        return err(
          "ERR_PERMISSION_DENIED",
          "Session token authentication is not configured",
        );
      }
      const parts = token.split(".");
      if (
        parts.length !== 2 ||
        !parts[0] ||
        !parts[1] ||
        parts[0].length <= SESSION_TOKEN_PREFIX.length
      ) {
        return err(
          "ERR_PERMISSION_DENIED",
          "Invalid or unsigned session token",
        );
      }
      const [publicSessionId, sigB64] = parts;
      const expectedSig = createHmac("sha256", this.secret)
        .update(publicSessionId)
        .digest();
      const providedSig = Buffer.from(sigB64, "base64url");
      if (
        providedSig.length !== expectedSig.length ||
        !timingSafeEqual(expectedSig, providedSig)
      ) {
        return err("ERR_PERMISSION_DENIED", "Invalid session token signature");
      }
      const session = registry.resolveSession(publicSessionId);
      if (!session) {
        return err("ERR_PERMISSION_DENIED", "Unknown or invalid session token");
      }
      const sessionRef = redactSessionId(publicSessionId);
      if (session.revoked) {
        return err(
          "ERR_LEASE_REVOKED",
          session.revokedReason
            ? `Session "${sessionRef}" is revoked: ${session.revokedReason}`
            : `Session "${sessionRef}" is revoked`,
          {
            sessionRef,
            runId: session.runId,
            role: session.role,
          },
        );
      }
      if (session.activeLease === null) {
        return err(
          "ERR_LEASE_REVOKED",
          `Session "${sessionRef}" has no active lease (unbound)`,
          {
            sessionRef,
            runId: session.runId,
            role: session.role,
          },
        );
      }
      return ok({
        runId: session.runId,
        taskId: session.activeLease.taskId,
        attemptId: session.activeLease.attemptId,
        leaseEpoch: session.activeLease.leaseEpoch,
        role: session.role,
        exp: Date.now() + 86_400_000,
        sessionId: publicSessionId,
      });
    }

    const parts = token.split(".");
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      return err("ERR_PERMISSION_DENIED", "Malformed Bearer token");
    }
    const [payloadB64, sigB64] = parts;

    const expectedSig = createHmac("sha256", this.secret)
      .update(payloadB64)
      .digest();
    const providedSig = Buffer.from(sigB64, "base64url");
    if (
      providedSig.length !== expectedSig.length ||
      !timingSafeEqual(expectedSig, providedSig)
    ) {
      return err("ERR_PERMISSION_DENIED", "Invalid token signature");
    }

    let decodedJson: unknown;
    try {
      const raw = Buffer.from(payloadB64, "base64url").toString("utf8");
      decodedJson = JSON.parse(raw);
    } catch {
      return err("ERR_PERMISSION_DENIED", "Invalid token payload encoding");
    }

    const parsed = McpTokenClaimsSchema.safeParse(decodedJson);
    if (!parsed.success) {
      return err("ERR_PERMISSION_DENIED", "Invalid token claims", {
        issues: parsed.error.issues.map((i) => i.message),
      });
    }

    if (Date.now() > parsed.data.exp) {
      return err("ERR_PERMISSION_DENIED", "Token expired", {
        exp: parsed.data.exp,
      });
    }

    return ok(parsed.data);
  }

  assertSafeBindAddress(
    host: string,
    allowPublicBind?: boolean,
  ): KernelResult<void> {
    return assertSafeBindHost(host, allowPublicBind);
  }
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload, "utf8"),
  });
  res.end(payload);
}

function sendError(
  res: ServerResponse,
  statusCode: number,
  code: string,
  message: string,
  details?: Record<string, unknown>,
  remediation?: { hint?: unknown; nextSteps?: unknown },
): void {
  sendJson(
    res,
    statusCode,
    buildErrorPayload({
      code,
      message,
      details,
      hint: remediation?.hint,
      nextSteps: remediation?.nextSteps,
    }),
  );
}

async function readBodyWithLimit(
  req: IncomingMessage,
  maxBytes: number,
): Promise<{ ok: true; data: Uint8Array } | { ok: false; tooLarge: true }> {
  const declaredRaw = req.headers["content-length"];
  if (typeof declaredRaw === "string") {
    const declared = Number.parseInt(declaredRaw, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      req.resume();
      return { ok: false, tooLarge: true };
    }
  }

  const chunks: Buffer[] = [];
  let total = 0;

  return await new Promise((resolve, reject) => {
    let settled = false;
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        req.resume();
        resolve({ ok: false, tooLarge: true });
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve({ ok: true, data: Buffer.concat(chunks, total) });
    });
    req.on("error", (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
  });
}

/**
 * Handles authenticated `PUT`/`POST /artifacts/:runId/:attemptId` uploads.
 * Returns `true` if the request path matched the artifact route and a response
 * was written; returns `false` otherwise so the caller can dispatch other routes.
 */
export async function handleArtifactUpload(
  req: IncomingMessage,
  res: ServerResponse,
  options: ArtifactUploadOptions,
): Promise<boolean> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const match = ARTIFACT_ROUTE_PATTERN.exec(url.pathname);
  if (!match || !match[1] || !match[2]) {
    return false;
  }

  if (req.method !== "PUT" && req.method !== "POST") {
    sendError(
      res,
      405,
      "ERR_INVALID_STATE",
      `Method ${req.method ?? "UNKNOWN"} not allowed`,
      { method: req.method ?? "UNKNOWN" },
      {
        hint: "Artifact upload accepts only PUT or POST; retrying the same method fails again.",
        nextSteps: [
          "Retry the artifact upload with PUT or POST.",
          "Include a valid Bearer token for the matching runId/attemptId.",
          "Do not repeat the unsupported method unchanged.",
        ],
      },
    );
    return true;
  }

  const effectiveLeaseRegistry =
    options.leaseRegistry ??
    (typeof options.auth.getLeaseRegistry === "function"
      ? options.auth.getLeaseRegistry()
      : undefined);
  const authResult = options.auth.verifyToken(req.headers.authorization, {
    leaseRegistry: effectiveLeaseRegistry,
  });
  if (!authResult.ok) {
    const isRevoked = authResult.error.code === "ERR_LEASE_REVOKED";
    sendError(
      res,
      isRevoked ? 403 : 401,
      authResult.error.code,
      authResult.error.message,
      authResult.error.details,
      isRevoked
        ? {
            hint: "Attempt lease or session is no longer active; stop writing and never reuse the stale attemptId.",
            nextSteps: [
              "Stop writing and do not retry with the stale attemptId or revoked session.",
              "Inspect current status/attemptId via member_task(action=\"show\") if still permitted.",
              "Wait for a fresh lease or report a blocker to the Captain.",
            ],
          }
        : {
            hint: "Artifact authentication failed; provide a valid unexpired Bearer token for this run/attempt.",
            nextSteps: [
              "Send `Authorization: Bearer <token>` with an unexpired token.",
              "Use a token bound to this runId/attemptId.",
              "Report a blocker if valid credentials are rejected.",
            ],
          },
    );
    return true;
  }

  let runId: string;
  let attemptId: string;
  try {
    runId = decodeURIComponent(match[1]);
    attemptId = decodeURIComponent(match[2]);
  } catch {
    sendError(
      res,
      400,
      "ERR_CONTRACT_VIOLATION",
      "Malformed URL encoding in artifact path",
      { path: url.pathname },
      {
        hint: "Artifact path contains malformed URL encoding; fix the path encoding before retrying.",
        nextSteps: [
          "Use valid percent-encoding for runId/attemptId in the path.",
          "Retry the upload with the corrected URL.",
          "Do not resend the same malformed path.",
        ],
      },
    );
    return true;
  }

  if (
    authResult.value.runId !== runId ||
    authResult.value.attemptId !== attemptId
  ) {
    const isStaleSessionAttempt =
      authResult.value.sessionId !== undefined &&
      authResult.value.runId === runId &&
      authResult.value.attemptId !== attemptId;
    sendError(
      res,
      403,
      isStaleSessionAttempt ? "ERR_LEASE_REVOKED" : "ERR_PERMISSION_DENIED",
      isStaleSessionAttempt
        ? `Attempt "${attemptId}" is not the active lease bound to this session`
        : "Token claims do not match requested runId/attemptId",
      {
        runId,
        attemptId,
        tokenRunId: authResult.value.runId,
        tokenAttemptId: authResult.value.attemptId,
      },
      isStaleSessionAttempt
        ? {
            hint: "Session activeLease has moved or ended; stop writing to the stale attemptId.",
            nextSteps: [
              "Stop writing and do not retry with the stale attemptId.",
              "Use the attemptId from your current task packet.",
              "Report a blocker if your lease binding looks inconsistent.",
            ],
          }
        : {
            hint: "The token is bound to a different runId/attemptId; use the exact bound values.",
            nextSteps: [
              "Upload to the runId/attemptId embedded in the token claims.",
              "Request a token bound to this runId/attemptId if you must upload here.",
              "Report a blocker if token bindings are incorrect.",
            ],
          },
    );
    return true;
  }

  if (authResult.value.sessionId !== undefined && effectiveLeaseRegistry) {
    const session = effectiveLeaseRegistry.resolveSession(
      authResult.value.sessionId,
    );
    if (
      !session ||
      session.revoked ||
      !session.activeLease ||
      session.activeLease.status !== "active" ||
      session.activeLease.attemptId !== attemptId ||
      session.activeLease.leaseEpoch !== authResult.value.leaseEpoch
    ) {
      sendError(
        res,
        403,
        "ERR_LEASE_REVOKED",
        session?.activeLease?.status === "waiting_dependency"
          ? `Attempt lease "${attemptId}" is parked in waiting_dependency; artifact upload denied`
          : "Attempt lease or session is no longer active",
        {
          runId,
          attemptId,
          ...(session?.activeLease?.status
            ? { leaseStatus: session.activeLease.status }
            : {}),
        },
        {
          hint: "Attempt lease is parked, unbound, or revoked; stop writing and never reuse the stale attemptId.",
          nextSteps: [
            "Stop writing and do not retry artifact upload until lease is active.",
            "Wait for orch_tasks(action=\"unpark\") or a fresh lease.",
            "Report a blocker to the Captain if needed.",
          ],
        },
      );
      return true;
    }
  }

  if (options.validateActiveLease) {
    const leaseCheck = await options.validateActiveLease(authResult.value);
    if (!leaseCheck.ok) {
      sendError(
        res,
        403,
        "ERR_LEASE_REVOKED",
        leaseCheck.reason ?? "Attempt lease is no longer active",
        { runId, attemptId },
        {
          hint: "Attempt lease is no longer active; stop writing and never reuse the stale attemptId.",
          nextSteps: [
            "Stop writing and do not retry with the stale attemptId.",
            "Inspect current status/attemptId via member_task(action=\"show\").",
            "Wait for a fresh lease or report a blocker to the Captain.",
          ],
        },
      );
      return true;
    }
  }

  const maxBytes = options.maxBytes ?? DEFAULT_MAX_ARTIFACT_BYTES;
  const body = await readBodyWithLimit(req, maxBytes);
  if (!body.ok) {
    sendError(
      res,
      413,
      "ERR_CONTRACT_VIOLATION",
      `Artifact exceeds maximum allowed size (${maxBytes} bytes)`,
      { maxBytes, runId, attemptId },
      {
        hint: `Artifact exceeds the ${maxBytes}-byte upload limit; reduce its size or split it.`,
        nextSteps: [
          "Reduce or split the artifact so each upload is within the byte limit.",
          "Retry with the smaller payload under artifacts/<attemptId>/.",
          "Do not resend the oversized body unchanged.",
        ],
      },
    );
    return true;
  }

  const rawHeaderName = req.headers["x-artifact-filename"];
  const headerName = Array.isArray(rawHeaderName)
    ? rawHeaderName[0]
    : rawHeaderName;
  const filename =
    url.searchParams.get("filename") ?? headerName ?? "artifact.bin";

  try {
    const entry = await options.store.saveArtifact(
      runId,
      attemptId,
      filename,
      body.data,
    );
    sendJson(res, 201, { ok: true, artifact: entry });
  } catch (error) {
    sendError(
      res,
      400,
      "ERR_CONTRACT_VIOLATION",
      error instanceof Error ? error.message : "Failed to save artifact",
      { runId, attemptId, filename },
      {
        hint: "Artifact save failed; fix the filename/path or size issue before retrying.",
        nextSteps: [
          "Use a safe relative filename under artifacts/<attemptId>/.",
          "Confirm the store is writable and retry with corrected input.",
          "Do not resend the identical failed upload.",
        ],
      },
    );
  }

  return true;
}
