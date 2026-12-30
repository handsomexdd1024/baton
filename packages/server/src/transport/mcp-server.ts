import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { FsStore } from "@baton/core";
import {
  CAPTAIN_TOOL_METADATA,
  CAPTAIN_TOOL_NAMES,
  CAPTAIN_TOOL_SCHEMAS,
  MEMBER_TOOL_METADATA,
  MEMBER_TOOL_NAMES,
  MEMBER_TOOL_SCHEMAS,
  agentRefEquals,
  buildErrorPayload,
  type AgentRef,
  type ToolCallResult,
} from "@baton/protocol";
import type { ActiveLeaseRegistry } from "../lease-registry.js";
import type { ToolRouter } from "../tool-router.js";
import {
  assertSafeBindHost,
  handleArtifactUpload,
  type ActiveLeaseValidator,
  type McpAuthAuthority,
  type McpTokenClaims,
} from "./mcp-auth.js";

export type McpIdentity =
  | {
      kind: "captain";
      callerRef: AgentRef;
      runId?: string;
    }
  | {
      kind: "member";
      callerRef: AgentRef;
      runId: string;
      taskId?: string;
      attemptId?: string;
      leaseEpoch?: number;
      role: string;
      sessionId?: string;
      leaseStatus?: "active" | "waiting_dependency";
    };

export interface McpHttpOptions {
  host: string;
  port: number;
  allowPublicBind?: boolean;
  auth?: McpAuthAuthority;
  store?: FsStore;
  maxArtifactBytes?: number;
  validateActiveLease?: ActiveLeaseValidator;
  leaseRegistry?: ActiveLeaseRegistry;
}

const ROLE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const DEFAULT_STDIO_IDENTITY: McpIdentity = {
  kind: "captain",
  callerRef: {
    hostId: "local",
    workspaceId: "stdio",
    agentId: "captain",
  },
};

const STDIO_FALLBACK_WARNING =
  "[baton] WARNING: MCP stdio transport has no token authentication; " +
  "falling back to the implicit default captain identity " +
  "(hostId=local, workspaceId=stdio, agentId=captain). " +
  "Pass an explicit identity (or use HTTP MCP with per-attempt Bearer tokens) to avoid this fallback.\n";

function toMcpInputSchema(schema: z.ZodType): Tool["inputSchema"] {
  const raw = z.toJSONSchema(schema) as Record<string, unknown>;
  const { $schema: _ignored, ...rest } = raw;
  if (rest.type === "object") {
    return rest as Tool["inputSchema"];
  }
  return {
    type: "object",
    ...rest,
  } as Tool["inputSchema"];
}

function formatErrorResult(
  code: string,
  message: string,
  details?: Record<string, unknown>,
  remediation?: { hint?: unknown; nextSteps?: unknown },
): CallToolResult {
  const payload = buildErrorPayload({
    code,
    message,
    details,
    hint: remediation?.hint,
    nextSteps: remediation?.nextSteps,
  });
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: JSON.stringify(payload),
      },
    ],
    structuredContent: payload as unknown as Record<string, unknown>,
  };
}

function formatToolResult(result: ToolCallResult): CallToolResult {
  const response: CallToolResult = {
    isError: Boolean(result.isError),
    content: [{ type: "text", text: result.text }],
  };
  if (
    result.data !== undefined &&
    typeof result.data === "object" &&
    result.data !== null &&
    !Array.isArray(result.data)
  ) {
    response.structuredContent = result.data as Record<string, unknown>;
  }
  return response;
}

function buildRoleToolList(identity: McpIdentity): Tool[] {
  if (identity.kind === "captain") {
    return CAPTAIN_TOOL_NAMES.map((name) => ({
      name,
      title: CAPTAIN_TOOL_METADATA[name].title,
      description: CAPTAIN_TOOL_METADATA[name].description,
      inputSchema: toMcpInputSchema(CAPTAIN_TOOL_SCHEMAS[name]),
    }));
  }
  return MEMBER_TOOL_NAMES.map((name) => ({
    name,
    title: MEMBER_TOOL_METADATA[name].title,
    description: MEMBER_TOOL_METADATA[name].description,
    inputSchema: toMcpInputSchema(MEMBER_TOOL_SCHEMAS[name]),
  }));
}

type MemberScopeCheckResult =
  | { code: "ERR_PERMISSION_DENIED"; message: string }
  | { code: "ERR_LEASE_REVOKED"; message: string }
  | null;

function enforceMemberScope(
  identity: Extract<McpIdentity, { kind: "member" }>,
  args: unknown,
  toolName?: string,
): MemberScopeCheckResult {
  if (typeof args !== "object" || args === null) return null;
  const record = args as Record<string, unknown>;
  // 1. Always enforce runId isolation first (even while parked).
  if (typeof record.runId === "string" && record.runId !== identity.runId) {
    return {
      code: "ERR_PERMISSION_DENIED",
      message: `runId mismatch: token bound to "${identity.runId}"`,
    };
  }
  // 2. Same-run attemptId mismatch: dynamic session tokens return
  //    ERR_LEASE_REVOKED (aligned with /artifacts); legacy HMAC tokens keep
  //    ERR_PERMISSION_DENIED.
  if (
    identity.attemptId !== undefined &&
    typeof record.attemptId === "string" &&
    record.attemptId !== identity.attemptId
  ) {
    if (identity.sessionId !== undefined) {
      return {
        code: "ERR_LEASE_REVOKED",
        message: `Attempt "${record.attemptId}" is not the active lease bound to this session`,
      };
    }
    return {
      code: "ERR_PERMISSION_DENIED",
      message: `attemptId mismatch: token bound to "${identity.attemptId}"`,
    };
  }
  // 3. Enforce taskId / parentTaskId scope. Allow same-run
  //    member_task(action="claim") while parked to fall through to the
  //    waiting_dependency guard so it returns ERR_INVALID_STATE.
  const isParkedClaimOnSameRun =
    identity.leaseStatus === "waiting_dependency" &&
    toolName === "member_task" &&
    record.action === "claim";
  if (!isParkedClaimOnSameRun) {
    if (
      identity.taskId !== undefined &&
      typeof record.taskId === "string" &&
      record.taskId !== identity.taskId
    ) {
      return {
        code: "ERR_PERMISSION_DENIED",
        message: `taskId mismatch: token bound to "${identity.taskId}"`,
      };
    }
    if (
      identity.taskId !== undefined &&
      toolName === "member_task" &&
      record.action === "propose_subtask" &&
      typeof record.parentTaskId === "string" &&
      record.parentTaskId !== identity.taskId
    ) {
      return {
        code: "ERR_PERMISSION_DENIED",
        message: `parentTaskId mismatch: token bound to "${identity.taskId}"`,
      };
    }
  }
  return null;
}

const PARKED_BLOCKED_MEMBER_TASK_ACTIONS = new Set([
  "claim",
  "done",
  "release",
  "propose_subtask",
]);

function isParkedBlockedToolCall(toolName: string, args: unknown): boolean {
  if (toolName === "member_verdict") return true;
  if (typeof args !== "object" || args === null) return false;
  const action = (args as Record<string, unknown>).action;
  if (toolName === "member_task") {
    return (
      typeof action === "string" &&
      PARKED_BLOCKED_MEMBER_TASK_ACTIONS.has(action)
    );
  }
  if (toolName === "member_plan") {
    return action === "submit";
  }
  return false;
}

function identityFromClaims(
  claims: McpTokenClaims,
  resolvedCallerRef?: AgentRef,
  leaseStatus?: "active" | "waiting_dependency",
): McpIdentity {
  const callerRef: AgentRef = resolvedCallerRef ?? {
    hostId: "remote",
    workspaceId: claims.runId,
    agentId: `${claims.role}:${claims.attemptId}`,
  };
  if (claims.role === "captain") {
    return {
      kind: "captain",
      callerRef,
      runId: claims.runId,
    };
  }
  return {
    kind: "member",
    callerRef,
    runId: claims.runId,
    taskId: claims.taskId,
    attemptId: claims.attemptId,
    leaseEpoch: claims.leaseEpoch,
    role: claims.role,
    ...(claims.sessionId !== undefined ? { sessionId: claims.sessionId } : {}),
    ...(leaseStatus !== undefined ? { leaseStatus } : {}),
  };
}

/**
 * Transport-level identity consistency check for token claims.
 * Rejects roles that cannot be represented unambiguously in the derived
 * `agentRef.agentId` (`<role>:<attemptId>`), and verifies the member identity
 * derived from claims round-trips against the claims themselves.
 */
function claimsIdentityProblem(claims: McpTokenClaims): string | null {
  if (!ROLE_ID_PATTERN.test(claims.role)) {
    return `Token role "${claims.role}" is not a valid role identifier`;
  }
  if (claims.role === "captain") return null;
  const identity = identityFromClaims(claims);
  if (identity.kind !== "member") {
    return `Token claims for role "${claims.role}" derived a non-member identity`;
  }
  const expectedAgentId = `${claims.role}:${claims.attemptId}`;
  if (
    identity.role !== claims.role ||
    identity.attemptId !== claims.attemptId ||
    identity.callerRef.agentId !== expectedAgentId
  ) {
    return "Token claims are inconsistent with the derived member agentRef";
  }
  return null;
}

/**
 * AUD-40 defense in depth: when the run snapshot is available, require token
 * claims to agree with the lease and member records (role, task, epoch,
 * agentRef and active attempt). Missing runs/leases are left to the caller's
 * `validateActiveLease` validator; this check only rejects positive conflicts.
 */
async function claimsStateProblem(
  store: FsStore,
  claims: McpTokenClaims,
  requireRun: boolean,
  options?: { allowParked?: boolean },
): Promise<{
  problem: string | null;
  callerRef?: AgentRef;
  leaseStatus?: "active" | "waiting_dependency";
}> {
  let state;
  try {
    state = await store.loadSnapshot(claims.runId);
  } catch {
    return { problem: `Unable to load run "${claims.runId}" for lease verification` };
  }
  if (!state) {
    return { problem: requireRun ? `Run "${claims.runId}" not found` : null };
  }
  if (claims.role === "captain") {
    // Captain tokens are unleased; bind identity to the run's real captainRef
    // (REV-01) so HTTP /mcp captain calls match tool-router-captain auth.
    return { problem: null, callerRef: state.captainRef };
  }
  const lease = state.leases[claims.attemptId];
  const member = state.members[claims.role];
  if (member?.state === "retired") {
    return { problem: `Member role "${claims.role}" is retired` };
  }
  if (lease) {
    const allowParked = options?.allowParked === true;
    if (
      lease.status !== "active" &&
      (!allowParked || lease.status !== "waiting_dependency")
    ) {
      return { problem: `Attempt lease "${claims.attemptId}" is not active` };
    }
    if (lease.role !== claims.role) {
      return { problem: `Lease "${claims.attemptId}" belongs to role "${lease.role}", not "${claims.role}"` };
    }
    if (lease.taskId !== claims.taskId) {
      return { problem: `Attempt lease "${claims.attemptId}" does not match task "${claims.taskId}"` };
    }
    if (lease.leaseEpoch !== claims.leaseEpoch) {
      return { problem: `Attempt lease "${claims.attemptId}" epoch mismatch` };
    }
    if (member) {
      if (!agentRefEquals(member.agentRef, lease.agentRef)) {
        return { problem: `Member "${claims.role}" agentRef does not match lease "${claims.attemptId}" agentRef` };
      }
      if (member.activeAttemptId !== claims.attemptId) {
        return { problem: `Token attempt "${claims.attemptId}" is not member "${claims.role}" active attempt` };
      }
    }
    // REV-01: resolve authenticated active lease's real host AgentRef so
    // direct-mcp HTTP /mcp tool calls pass strict router identity checks.
    return {
      problem: null,
      callerRef: lease.agentRef,
      leaseStatus:
        lease.status === "waiting_dependency" ? "waiting_dependency" : "active",
    };
  }
  return { problem: null };
}

function createRoleScopedServer(router: ToolRouter, identity: McpIdentity): Server {
  const server = new Server(
    { name: "baton", version: "1.1.0" },
    { capabilities: { tools: {} } },
  );

  const tools = buildRoleToolList(identity);
  const captainSchemas = CAPTAIN_TOOL_SCHEMAS as Record<string, z.ZodType>;
  const memberSchemas = MEMBER_TOOL_SCHEMAS as Record<string, z.ZodType>;

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const toolName = request.params.name;
    const rawArgs = request.params.arguments ?? {};

    if (identity.kind === "captain") {
      const schema = Object.prototype.hasOwnProperty.call(captainSchemas, toolName)
        ? captainSchemas[toolName]
        : undefined;
      if (!schema) {
        const roleTools = CAPTAIN_TOOL_NAMES.join(", ");
        return formatErrorResult(
          "ERR_PERMISSION_DENIED",
          `Tool "${toolName}" is not available to captain role`,
          { tool: toolName, role: "captain" },
          {
            hint: `Tool "${toolName}" belongs to other role; yours: ${roleTools}.`,
            nextSteps: [
              `Use only captain tools: ${roleTools}.`,
              "Map the intent to an allowed tool/action instead of retrying this one.",
              "Report a blocker if your role binding looks wrong.",
            ],
          },
        );
      }
      const parsed = schema.safeParse(rawArgs);
      if (!parsed.success) {
        return formatErrorResult(
          "ERR_CONTRACT_VIOLATION",
          `Invalid input for "${toolName}": ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
          {
            tool: toolName,
            issues: parsed.error.issues.map((issue) => ({
              path: issue.path.map(String).join("."),
              message: issue.message,
            })),
          },
          {
            hint: `Invalid input for "${toolName}"; fix every listed issue and retry once without resending the same payload.`,
            nextSteps: [
              "Read details.issues and correct each failing field, type, or limit.",
              "Check the tool's supported actions/fields and retry once with corrected input.",
              "Report a blocker if the schema contract is unclear.",
            ],
          },
        );
      }
      const res = await router.callCaptainTool(
        toolName,
        parsed.data,
        identity.callerRef,
      );
      return formatToolResult(res);
    }

    const schema = Object.prototype.hasOwnProperty.call(memberSchemas, toolName)
      ? memberSchemas[toolName]
      : undefined;
    if (!schema) {
      const roleTools = MEMBER_TOOL_NAMES.join(", ");
      return formatErrorResult(
        "ERR_PERMISSION_DENIED",
        `Tool "${toolName}" is not available to member role "${identity.role}"`,
        { tool: toolName, role: identity.role },
        {
          hint: `Tool "${toolName}" belongs to other role; yours: ${roleTools}.`,
          nextSteps: [
            `Use only member tools: ${roleTools}.`,
            "Map the intent to an allowed tool/action instead of retrying this one.",
            "Report a blocker if your role binding looks wrong.",
          ],
        },
      );
    }
    const parsed = schema.safeParse(rawArgs);
    if (!parsed.success) {
      return formatErrorResult(
        "ERR_CONTRACT_VIOLATION",
        `Invalid input for "${toolName}": ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
        {
          tool: toolName,
          issues: parsed.error.issues.map((issue) => ({
            path: issue.path.map(String).join("."),
            message: issue.message,
          })),
        },
        {
          hint: `Invalid input for "${toolName}"; fix every listed issue and retry once without resending the same payload.`,
          nextSteps: [
            "Read details.issues and correct each failing field, type, or limit.",
            "Check the tool's supported actions/fields and retry once with corrected input.",
            "Report a blocker if the schema contract is unclear.",
          ],
        },
      );
    }
    const scopeError = enforceMemberScope(identity, parsed.data, toolName);
    if (scopeError !== null) {
      if (scopeError.code === "ERR_LEASE_REVOKED") {
        return formatErrorResult(
          "ERR_LEASE_REVOKED",
          scopeError.message,
          {
            runId: identity.runId,
            taskId: identity.taskId,
            attemptId: identity.attemptId,
          },
          {
            hint: "Session activeLease has moved or ended; stop writing with the stale attemptId.",
            nextSteps: [
              "Stop writing and do not retry with the stale attemptId.",
              "Inspect current status/attemptId via member_task(action=\"show\").",
              "Wait for a fresh lease or report a blocker to the Captain.",
            ],
          },
        );
      }
      const binding = [
        `runId=${identity.runId}`,
        identity.taskId ? `taskId=${identity.taskId}` : null,
        identity.attemptId ? `attemptId=${identity.attemptId}` : null,
      ]
        .filter(Boolean)
        .join(", ");
      return formatErrorResult(
        "ERR_PERMISSION_DENIED",
        `Call outside token binding (${binding}). ${scopeError.message}`,
        { runId: identity.runId, taskId: identity.taskId, attemptId: identity.attemptId },
        {
          hint: `This call is outside your token binding (${binding}); use the bound run/task/attempt values.`,
          nextSteps: [
            `Retry with the exact bound ids (${binding}).`,
            "Inspect the binding with member_task(action=\"show\") or your member prompt.",
            "Report a blocker to the Captain if the token binding is wrong.",
          ],
        },
      );
    }
    if (
      identity.leaseStatus === "waiting_dependency" &&
      isParkedBlockedToolCall(toolName, parsed.data)
    ) {
      return formatErrorResult(
        "ERR_INVALID_STATE",
        `Task "${identity.taskId ?? "unknown"}" (attempt "${identity.attemptId ?? "unknown"}") is parked in "waiting_dependency"; cannot execute "${toolName}" until the captain calls orch_tasks(unpark). Your lease is NOT revoked—keep your work and wait to be resumed, or call member_report.`,
        {
          runId: identity.runId,
          taskId: identity.taskId,
          attemptId: identity.attemptId,
          leaseStatus: "waiting_dependency",
        },
        {
          hint: `Lease "${identity.attemptId ?? "unknown"}" is parked in waiting_dependency (not revoked). Do not discard work or re-claim; wait for orch_tasks(action="unpark") and use member_report for status updates.`,
          nextSteps: [
            `Wait for the captain to call orch_tasks(action="unpark", taskId="${identity.taskId ?? "<taskId>"}") to resume your lease in-place`,
            `Use member_report(kind="progress"|"question"|"blocker") or member_task(action="show") while parked`,
          ],
        },
      );
    }
    const res = await router.callMemberTool(
      toolName,
      parsed.data,
      identity.callerRef,
    );
    return formatToolResult(res);
  });

  return server;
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

function formatHostForUrl(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

export class McpServerTransport {
  constructor(
    public readonly router: ToolRouter,
    public readonly auth: McpAuthAuthority,
    public readonly store: FsStore,
    private readonly defaultValidateActiveLease: ActiveLeaseValidator,
    private readonly defaultLeaseRegistry?: ActiveLeaseRegistry,
  ) {
    if (typeof defaultValidateActiveLease !== "function") {
      throw new TypeError(
        "McpServerTransport requires a validateActiveLease function",
      );
    }
  }

  async startStdio(
    identity?: McpIdentity,
  ): Promise<void> {
    const usingDefaultIdentity = identity === undefined;
    const effectiveIdentity = identity ?? DEFAULT_STDIO_IDENTITY;
    if (usingDefaultIdentity) {
      // AUD-40: never silently grant captain tools over stdio. Keep stdout
      // clean for JSON-RPC and emit the degradation warning on stderr.
      process.stderr.write(STDIO_FALLBACK_WARNING);
    }
    const server = createRoleScopedServer(this.router, effectiveIdentity);
    const transport = new StdioServerTransport();
    await server.connect(transport);
  }

  async startHttp(
    opts: McpHttpOptions,
  ): Promise<{ url: string; close: () => Promise<void> }> {
    const auth = opts.auth ?? this.auth;
    const store = opts.store ?? this.store;
    const validateActiveLease =
      opts.validateActiveLease === undefined
        ? this.defaultValidateActiveLease
        : opts.validateActiveLease;
    if (typeof validateActiveLease !== "function") {
      throw new TypeError(
        "McpServerTransport.startHttp requires validateActiveLease to be a function",
      );
    }

    const bindCheck = assertSafeBindHost(opts.host, opts.allowPublicBind);
    if (!bindCheck.ok) {
      throw new Error(`[${bindCheck.error.code}] ${bindCheck.error.message}`);
    }

    const leaseRegistry =
      opts.leaseRegistry ??
      this.defaultLeaseRegistry ??
      (typeof auth.getLeaseRegistry === "function"
        ? auth.getLeaseRegistry()
        : undefined);

    const httpServer = createServer((req: IncomingMessage, res: ServerResponse) => {
      void this.handleHttpRequest(
        req,
        res,
        auth,
        store,
        opts.maxArtifactBytes,
        validateActiveLease,
        leaseRegistry,
      );
    });

    await new Promise<void>((resolve, reject) => {
      httpServer.once("error", reject);
      httpServer.listen(opts.port, opts.host, () => {
        httpServer.removeListener("error", reject);
        resolve();
      });
    });

    const addr = httpServer.address() as AddressInfo | string | null;
    const port = typeof addr === "object" && addr !== null ? addr.port : opts.port;
    const url = `http://${formatHostForUrl(opts.host)}:${port}`;

    return {
      url,
      close: async () => {
        await new Promise<void>((resolve, reject) => {
          httpServer.close((err) => {
            if (err) reject(err);
            else resolve();
          });
        });
      },
    };
  }

  private async handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    auth: McpAuthAuthority,
    store: FsStore,
    maxArtifactBytes: number | undefined,
    validateActiveLease: ActiveLeaseValidator,
    leaseRegistry: ActiveLeaseRegistry | undefined,
  ): Promise<void> {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");

      if (url.pathname === "/health" && req.method === "GET") {
        sendJson(res, 200, { ok: true, service: "baton" });
        return;
      }

      const handledArtifact = await handleArtifactUpload(req, res, {
        auth,
        store,
        maxBytes: maxArtifactBytes,
        leaseRegistry,
        validateActiveLease: async (claims) => {
          const identityProblem = claimsIdentityProblem(claims);
          if (identityProblem !== null) return { ok: false, reason: identityProblem };
          const stateCheck = await claimsStateProblem(store, claims, false, {
            allowParked: false,
          });
          if (stateCheck.problem !== null) return { ok: false, reason: stateCheck.problem };
          return await validateActiveLease(claims);
        },
      });
      if (handledArtifact) {
        return;
      }

      if (url.pathname === "/mcp") {
        const authResult = auth.verifyToken(req.headers.authorization, {
          leaseRegistry,
        });
        if (!authResult.ok) {
          const isRevoked = authResult.error.code === "ERR_LEASE_REVOKED";
          sendJson(
            res,
            isRevoked ? 403 : 401,
            buildErrorPayload({
              code: authResult.error.code,
              message: authResult.error.message,
              details: authResult.error.details,
              hint: isRevoked
                ? "Attempt lease or session is no longer active; stop writing and never reuse the stale attemptId."
                : "Authentication failed; supply a valid unexpired Bearer token bound to this run/attempt.",
              nextSteps: isRevoked
                ? [
                    "Stop writing and do not retry with this token/attemptId.",
                    "Wait for a fresh lease or report a blocker to the Captain.",
                  ]
                : [
                    "Check the Authorization header uses `Bearer <token>` with no malformed prefix.",
                    "Use the token issued for this run/attempt and renew it if expired.",
                    "Report a blocker if valid credentials are rejected.",
                  ],
            }),
          );
          return;
        }

        const claims = authResult.value;
        const identityProblem = claimsIdentityProblem(claims);
        if (identityProblem !== null) {
          sendJson(
            res,
            403,
            buildErrorPayload({
              code: "ERR_PERMISSION_DENIED",
              message: identityProblem,
              hint: "Token claims are incomplete or invalid; fix the token identity binding.",
              nextSteps: [
                "Inspect the token claims (hostId, workspaceId, agentId, role, runId).",
                "Request a freshly issued token bound to the correct identity.",
                "Report a blocker if claims are missing from token issuance.",
              ],
            }),
          );
          return;
        }
        const stateCheck = await claimsStateProblem(store, claims, true, {
          allowParked: true,
        });
        if (stateCheck.problem !== null) {
          sendJson(
            res,
            403,
            buildErrorPayload({
              code: "ERR_LEASE_REVOKED",
              message: stateCheck.problem,
              hint: "The token's run/lease state is no longer active; stop writing and do not reuse it.",
              nextSteps: [
                "Stop writing and do not retry with this token/attemptId.",
                "Inspect current attemptId/status via member_task(action=\"show\") or orchestrator status.",
                "Wait for a fresh lease/token or report a blocker to the Captain.",
              ],
            }),
          );
          return;
        }

        if (claims.role !== "captain") {
          const leaseCheck = await validateActiveLease(claims);
          if (!leaseCheck.ok) {
            sendJson(
              res,
              403,
              buildErrorPayload({
                code: "ERR_LEASE_REVOKED",
                message: leaseCheck.reason ?? "Attempt lease is no longer active",
                hint: "Attempt lease is no longer active; stop writing and never reuse the stale attemptId.",
                nextSteps: [
                  "Stop writing and do not retry with the stale attemptId.",
                  "Call member_task(action=\"show\") to inspect current status/attemptId.",
                  "Wait for a fresh lease or report a blocker to the Captain.",
                ],
              }),
            );
            return;
          }
        }

        const sessionLeaseStatus =
          claims.sessionId !== undefined && leaseRegistry
            ? leaseRegistry.resolveSession(claims.sessionId)?.activeLease?.status
            : undefined;
        const effectiveLeaseStatus =
          stateCheck.leaseStatus === "waiting_dependency" ||
          sessionLeaseStatus === "waiting_dependency"
            ? "waiting_dependency"
            : stateCheck.leaseStatus ?? sessionLeaseStatus;
        const identity = identityFromClaims(
          claims,
          stateCheck.callerRef,
          effectiveLeaseStatus,
        );
        const server = createRoleScopedServer(this.router, identity);
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
        });

        res.once("close", () => {
          void transport.close().catch(() => undefined);
          void server.close().catch(() => undefined);
        });

        await server.connect(transport);
        await transport.handleRequest(req, res);
        return;
      }

      sendJson(
        res,
        404,
        buildErrorPayload({
          code: "ERR_NOT_FOUND",
          message: `Route "${url.pathname}" not found`,
          details: { path: url.pathname },
        }),
      );
    } catch (error) {
      if (!res.headersSent) {
        sendJson(
          res,
          500,
          buildErrorPayload({
            code: "ERR_INTERNAL",
            message:
              error instanceof Error ? error.message : "Internal server error",
            hint: "Unexpected server failure; identical retry is unlikely to help.",
            nextSteps: [
              "Report a blocker with the request path and runId.",
              "Inspect server logs for the stack trace (stacks are kept out of payloads).",
              "Retry only after state or input changes.",
            ],
          }),
        );
      }
    }
  }
}
