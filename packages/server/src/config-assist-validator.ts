import { applyConfigPatchOps } from "@baton/core";
import {
  ConfigPatchOpSchema,
  type ConfigPatchOp,
  type DryRunValidation,
  type SemanticDiffEntry,
  type TeamRole,
  type TeamTopology,
} from "@baton/protocol";
import type { HostInfo, ProviderCatalogEntry } from "./driver.js";

/**
 * Non-retryable abort error thrown by `generatePatchOps` when an LLM turn ends
 * with a terminal abort status (`timeout` / `failed` / `canceled`).
 * `runConfigAssistDryRun` immediately stops without retrying, preserving the
 * original error message and accurate attempt count.
 */
export class ConfigAssistAbortError extends Error {
  readonly retryable = false;
  readonly turnStatus?: string;

  constructor(message: string, turnStatus?: string) {
    super(message);
    this.name = "ConfigAssistAbortError";
    if (turnStatus !== undefined) {
      this.turnStatus = turnStatus;
    }
  }
}

function isNonRetryableAbortError(error: unknown): boolean {
  if (error instanceof ConfigAssistAbortError) return true;
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { retryable?: unknown }).retryable === false
  );
}

/**
 * Pure dependency-injected dry-run validator for `orch.teams.assist` patch mode.
 * Flat teams/roles only: no tier routing, host-route profile, fallback chain or
 * stall-triage tier. Intentionally imports only protocol/core/driver types and
 * never touches disk or `@baton/paseo-plugin`.
 */
export interface RunConfigAssistDryRunDeps {
  baseTeams: readonly TeamTopology[];
  /** Must preserve authoritative provider catalog capability/readiness data. */
  providers: readonly ProviderCatalogEntry[];
  hosts: readonly HostInfo[];
  /** LLM mode supplies retryable generation; recipe mode passes deterministic ops with `allowRetry: false`. */
  generatePatchOps: (ctx: {
    attempt: 0 | 1;
    previousErrors?: readonly string[];
  }) => Promise<ConfigPatchOp[]>;
  allowRetry: boolean;
}

export interface RunConfigAssistDryRunResult {
  validation: DryRunValidation;
  patchOps: ConfigPatchOp[];
  diffSummary: SemanticDiffEntry[];
  candidateTeams?: TeamTopology[];
}

const MAX_RETRY_ERRORS = 12;

function formatZodIssues(
  issues: readonly { path: readonly PropertyKey[]; message: string }[],
): string {
  return issues
    .map((issue) => {
      const p = issue.path.map((part) => String(part)).join(".");
      return p.length > 0 ? `${p}: ${issue.message}` : issue.message;
    })
    .join("; ");
}

interface TouchedRoleRef {
  teamId: string;
  teamName: string;
  roleId: string;
  action: "upsert" | "update";
}

function collectTouchedRoles(ops: readonly ConfigPatchOp[]): TouchedRoleRef[] {
  const refs: TouchedRoleRef[] = [];
  for (const op of ops) {
    if (op.op === "upsert_role") {
      refs.push({
        teamId: op.teamId,
        teamName: op.teamId,
        roleId: op.role.id,
        action: "upsert",
      });
    } else if (op.op === "update_role_field") {
      refs.push({
        teamId: op.teamId,
        teamName: op.teamId,
        roleId: op.roleId,
        action: "update",
      });
    }
  }
  return refs;
}

function validateOnlineRoleBinding(
  teamName: string,
  role: TeamRole,
  hosts: readonly HostInfo[],
  providers: readonly ProviderCatalogEntry[],
  errors: string[],
  warnings: string[],
): void {
  const label = `Team "${teamName}" role "${role.id}"`;
  const roleHost = role.host ?? "local";

  if (hosts.length === 0) {
    warnings.push(
      `Host list is empty; skipped online host check for ${label} (host="${roleHost}")`,
    );
  } else {
    const hostInfo = hosts.find((h) => h.hostId === roleHost);
    if (!hostInfo) {
      errors.push(
        `Host "${roleHost}" for ${label} is not available in online hosts`,
      );
    } else if (!hostInfo.online) {
      errors.push(`Host "${roleHost}" for ${label} is currently offline`);
    }
  }

  if (role.profileId !== undefined) {
    warnings.push(
      `${label} uses host native Profile "${role.profileId}" on host "${roleHost}"; host native Profile is resolved at dispatch, no provider/model catalog or fallback model check is performed, and Profile existence itself is not verified here`,
    );
    return;
  }

  if (providers.length === 0) {
    warnings.push(
      `Provider catalog is empty; skipped provider/model check for ${label} (${role.provider}/${role.model})`,
    );
    return;
  }

  const hostProviders = providers.filter((p) => p.hostId === roleHost);
  if (hostProviders.length === 0) {
    warnings.push(
      `No provider catalog entries reported for host "${roleHost}"; skipped provider/model check for ${label}`,
    );
    return;
  }

  const entry = hostProviders.find((p) => p.provider === role.provider);
  if (!entry) {
    errors.push(
      `Provider "${role.provider}" for ${label} is not available on host "${roleHost}"`,
    );
    return;
  }
  if (!entry.ready) {
    errors.push(
      `Provider "${role.provider}" for ${label} is not ready on host "${roleHost}"`,
    );
    return;
  }
  if (entry.models.length === 0) {
    warnings.push(
      `Provider "${role.provider}" on host "${roleHost}" returned an empty model list; skipped model existence check for "${role.model}"`,
    );
    return;
  }
  if (!entry.models.some((m) => m.id === role.model)) {
    errors.push(
      `Model "${role.model}" for ${label} was not found in provider "${role.provider}" catalog on host "${roleHost}"; no fallback model is substituted`,
    );
  }
  if (
    role.thinking !== undefined &&
    !entry.capabilities.supportsReasoningEffort
  ) {
    errors.push(
      `Role ${label} binds thinking="${role.thinking}" but provider "${role.provider}" on host "${roleHost}" does not support reasoning effort`,
    );
  }
}

/**
 * Execute an in-memory dry-run validation pipeline against a structuredClone
 * copy of `baseTeams`, never touching disk.
 * When `allowRetry` is true and attempt 0 fails validation, calls
 * `generatePatchOps` once more with concise structured `previousErrors`.
 */
export async function runConfigAssistDryRun(
  deps: RunConfigAssistDryRunDeps,
): Promise<RunConfigAssistDryRunResult> {
  const maxAttempts: (0 | 1)[] = deps.allowRetry ? [0, 1] : [0];
  let previousErrors: string[] | undefined;
  let lastResult: RunConfigAssistDryRunResult = {
    validation: {
      ok: false,
      errors: ["No validation attempt executed"],
      warnings: [],
      attempts: 1,
    },
    patchOps: [],
    diffSummary: [],
  };

  for (const attempt of maxAttempts) {
    const baseTeamsCopy = structuredClone(deps.baseTeams) as TeamTopology[];

    let rawOps: ConfigPatchOp[];
    try {
      rawOps = await deps.generatePatchOps({
        attempt,
        ...(previousErrors !== undefined ? { previousErrors } : {}),
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const errors = [`Failed to generate patch ops: ${msg}`];
      lastResult = {
        validation: {
          ok: false,
          errors,
          warnings: [],
          attempts: (attempt + 1) as 1 | 2,
        },
        patchOps: [],
        diffSummary: [],
      };
      if (isNonRetryableAbortError(error)) {
        return lastResult;
      }
      previousErrors = errors.slice(0, MAX_RETRY_ERRORS);
      continue;
    }

    const errors: string[] = [];
    const warnings: string[] = [];
    const validOps: ConfigPatchOp[] = [];

    if (!Array.isArray(rawOps) || rawOps.length === 0) {
      errors.push("Patch ops list must be a non-empty array");
    } else {
      for (let i = 0; i < rawOps.length; i += 1) {
        const parsed = ConfigPatchOpSchema.safeParse(rawOps[i]);
        if (!parsed.success) {
          errors.push(
            `Invalid patch op at index ${i}: ${formatZodIssues(parsed.error.issues)}`,
          );
        } else {
          validOps.push(parsed.data);
        }
      }
    }

    if (errors.length > 0) {
      lastResult = {
        validation: {
          ok: false,
          errors,
          warnings,
          attempts: (attempt + 1) as 1 | 2,
        },
        patchOps: validOps,
        diffSummary: [],
      };
      previousErrors = errors.slice(0, MAX_RETRY_ERRORS);
      continue;
    }

    const applied = applyConfigPatchOps(baseTeamsCopy, validOps);
    if (!applied.ok) {
      const detailIssues = Array.isArray(applied.error.details?.issues)
        ? ` (${applied.error.details.issues.map(String).join("; ")})`
        : "";
      errors.push(`${applied.error.message}${detailIssues}`);
      lastResult = {
        validation: {
          ok: false,
          errors,
          warnings,
          attempts: (attempt + 1) as 1 | 2,
        },
        patchOps: validOps,
        diffSummary: [],
      };
      previousErrors = errors.slice(0, MAX_RETRY_ERRORS);
      continue;
    }

    const { teams: candidateTeams, diff: diffSummary, warnings: patchWarnings } =
      applied.value;
    warnings.push(...patchWarnings);

    // Real dry-run: validate every touched role binding against online hosts and
    // provider/model catalogs; never substitute a fallback model or mock readiness.
    for (const ref of collectTouchedRoles(validOps)) {
      const team = candidateTeams.find(
        (candidate) => candidate.id === ref.teamId || candidate.name === ref.teamId,
      );
      const role = team?.roles.find((candidate) => candidate.id === ref.roleId);
      if (!team || !role) {
        errors.push(
          `Touched role "${ref.roleId}" in team "${ref.teamId}" is missing after applying patch ops`,
        );
        continue;
      }
      validateOnlineRoleBinding(team.name, role, deps.hosts, deps.providers, errors, warnings);
    }

    const ok = errors.length === 0;
    lastResult = {
      validation: {
        ok,
        errors,
        warnings,
        attempts: (attempt + 1) as 1 | 2,
      },
      patchOps: validOps,
      diffSummary,
      candidateTeams,
    };

    if (ok) {
      return lastResult;
    }
    previousErrors = errors.slice(0, MAX_RETRY_ERRORS);
  }

  return lastResult;
}
