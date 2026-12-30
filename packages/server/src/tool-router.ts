import {
  CAPTAIN_TOOL_NAMES,
  MEMBER_TOOL_NAMES,
  buildErrorPayload,
  type AgentRef,
  type ToolCallResult,
} from "@baton/protocol";
import type { OrchestratorEngine } from "./engine.js";

type Role = "captain" | "member";

function failure(
  code: string,
  message: string,
  details?: Record<string, unknown>,
  remediation?: { hint?: unknown; nextSteps?: unknown },
): ToolCallResult {
  const payload = buildErrorPayload({
    code,
    message,
    details,
    hint: remediation?.hint,
    nextSteps: remediation?.nextSteps,
  });
  return { isError: true, text: JSON.stringify(payload), data: payload };
}

function thrownFailure(
  role: Role,
  name: string,
  error: unknown,
  callerRef: AgentRef,
  engine?: OrchestratorEngine,
): ToolCallResult {
  const message = error instanceof Error ? error.message : String(error);
  const stack = error instanceof Error && error.stack ? error.stack : message;
  if (engine?.deps.logger) {
    engine.logger.error("tool-router", "tool_thrown", `${role} tool "${name}" threw unexpectedly: ${message}`, {
      role,
      agentId: callerRef.agentId,
      details: { tool: name, errorName: error instanceof Error ? error.name : typeof error, stack },
    });
  } else {
    console.error(
      `[orchestrator] ${role} tool "${name}" threw unexpectedly: ${stack}`,
    );
  }
  return failure(
    "ERR_INTERNAL",
    `${role} tool "${name}" failed unexpectedly: ${message}`,
    {
      errorName: error instanceof Error ? error.name : typeof error,
      tool: name,
    },
  );
}

function hasValidIdentity(callerRef: AgentRef | null | undefined): boolean {
  if (!callerRef || typeof callerRef !== "object") return false;
  return [callerRef.hostId, callerRef.workspaceId, callerRef.agentId].every(
    (part) => typeof part === "string" && part.trim().length > 0,
  );
}

/**
 * Unified tool surface for captain (8 tools) and member (5 tools) callers.
 * Name allow-listing, caller identity shape checks, and structured error
 * formatting happen here; per-tool Zod parsing and authorization happen in
 * the role routers.
 */
export class ToolRouter {
  constructor(public readonly engine: OrchestratorEngine) {}

  private async invoke(
    role: Role,
    name: string,
    input: unknown,
    callerRef: AgentRef,
  ): Promise<ToolCallResult> {
    const allowed: readonly string[] =
      role === "captain" ? CAPTAIN_TOOL_NAMES : MEMBER_TOOL_NAMES;
    if (!allowed.includes(name)) {
      const roleTools = allowed.join(", ");
      return failure(
        "ERR_PERMISSION_DENIED",
        `Tool "${name}" is not available to ${role} role`,
        { tool: name, role },
        {
          hint: `Tool "${name}" belongs to other role; yours: ${roleTools}.`,
          nextSteps: [
            `Use tools available to ${role}: ${roleTools}.`,
            "Map the intent to an allowed tool/action instead of retrying this one.",
            "Report a blocker if your role binding looks wrong.",
          ],
        },
      );
    }
    if (!hasValidIdentity(callerRef)) {
      return failure(
        "ERR_PERMISSION_DENIED",
        "Invalid caller identity: hostId, workspaceId and agentId must be non-empty",
        { tool: name, role },
        {
          hint: "Caller identity is incomplete; fix hostId, workspaceId and agentId before retrying.",
          nextSteps: [
            "Invoke through a bound agent caller with non-empty hostId, workspaceId and agentId.",
            "Check Paseo agent metadata for those values.",
            "Report a blocker if the runtime cannot supply a valid identity.",
          ],
        },
      );
    }

    try {
      const result =
        role === "captain"
          ? await this.engine.handleCaptainTool(name, input, callerRef, {
              allowPiggyback: true,
            })
          : await this.engine.handleMemberTool(name, input, callerRef);
      if (!result || typeof result !== "object" || typeof result.text !== "string") {
        return failure(
          "ERR_INTERNAL",
          `${role} tool "${name}" returned a malformed ToolCallResult`,
          { tool: name, role },
        );
      }
      return result;
    } catch (error) {
      return thrownFailure(role, name, error, callerRef, this.engine);
    }
  }

  async callCaptainTool(
    name: string,
    input: unknown,
    callerRef: AgentRef,
  ): Promise<ToolCallResult> {
    return await this.invoke("captain", name, input, callerRef);
  }

  async callMemberTool(
    name: string,
    input: unknown,
    callerRef: AgentRef,
  ): Promise<ToolCallResult> {
    return await this.invoke("member", name, input, callerRef);
  }

  async handleCaptainTool(
    name: string,
    input: unknown,
    callerRef: AgentRef,
  ): Promise<ToolCallResult> {
    return await this.callCaptainTool(name, input, callerRef);
  }

  async handleMemberTool(
    name: string,
    input: unknown,
    callerRef: AgentRef,
  ): Promise<ToolCallResult> {
    return await this.callMemberTool(name, input, callerRef);
  }
}
