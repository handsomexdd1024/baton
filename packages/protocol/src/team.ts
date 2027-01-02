import { z } from "zod";

export const EpochMsSchema = z.number().int().nonnegative();
export type EpochMs = z.infer<typeof EpochMsSchema>;

export const AgentRefSchema = z.object({
  hostId: z.string().min(1),
  workspaceId: z.string().min(1),
  agentId: z.string().min(1),
});
export type AgentRef = z.infer<typeof AgentRefSchema>;

export function formatAgentRef(ref: AgentRef): string {
  return `${ref.hostId}:${ref.workspaceId}:${ref.agentId}`;
}

export function agentRefEquals(a: AgentRef, b: AgentRef): boolean {
  return (
    a.hostId === b.hostId &&
    a.workspaceId === b.workspaceId &&
    a.agentId === b.agentId
  );
}

export const TaskIsolationSchema = z.enum([
  "read-only",
  "shared-soft",
  "worktree",
  "remote-env",
  "remote-git",
]);
export type TaskIsolation = z.infer<typeof TaskIsolationSchema>;

export const IsolationStrategySchema = TaskIsolationSchema;
export type IsolationStrategy = TaskIsolation;

export const RunModeSchema = z.enum(["none", "delegation", "team", "contract"]);
export type RunMode = z.infer<typeof RunModeSchema>;

export const STANDARD_TEAM_ROLES = [
  "researcher",
  "tech-lead",
  "engineer",
  "debugger",
  "reviewer",
] as const;
export type StandardTeamRole = (typeof STANDARD_TEAM_ROLES)[number];

export const HumanGateSchema = z.enum(["auto", "brief-confirm", "risk-gate"]);
export type HumanGate = z.infer<typeof HumanGateSchema>;

export const MergeStrategySchema = z.enum(["rebase", "merge"]);
export type MergeStrategy = z.infer<typeof MergeStrategySchema>;

export const PromptLanguageSchema = z.enum(["zh", "en"]);
export type PromptLanguage = z.infer<typeof PromptLanguageSchema>;

export const REASONING_EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
export const ReasoningEffortSchema = z.enum(REASONING_EFFORTS);
export type ReasoningEffort = z.infer<typeof ReasoningEffortSchema>;

export const TransportModeSchema = z.enum(["direct-mcp", "proxy-relay"]);
export type TransportMode = z.infer<typeof TransportModeSchema>;

export const TEAM_NAME_MAX_LENGTH = 64;
const TEAM_NAME_PATTERN = /^[\p{L}\p{N}\p{M}][\p{L}\p{N}\p{M} _.-]*$/u;
const RESERVED_TEAM_NAMES = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "null",
  "undefined",
]);

export type TeamNameValidationError =
  | "ERR_TEAM_NAME_EMPTY"
  | "ERR_TEAM_NAME_TOO_LONG"
  | "ERR_TEAM_NAME_INVALID_CHARS"
  | "ERR_TEAM_NAME_RESERVED";

export type TeamNameValidationResult =
  | { ok: true; name: string }
  | { ok: false; code: TeamNameValidationError; message: string };

/**
 * Validate and normalize a user-facing team template display name. The
 * returned `name` is trimmed; callers persist the trimmed value.
 */
export function validateTeamName(raw: string): TeamNameValidationResult {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return {
      ok: false,
      code: "ERR_TEAM_NAME_EMPTY",
      message: "Team template name cannot be empty.",
    };
  }
  if (Array.from(trimmed).length > TEAM_NAME_MAX_LENGTH) {
    return {
      ok: false,
      code: "ERR_TEAM_NAME_TOO_LONG",
      message: `Team template name must be at most ${TEAM_NAME_MAX_LENGTH} characters.`,
    };
  }
  if (RESERVED_TEAM_NAMES.has(trimmed.toLowerCase())) {
    return {
      ok: false,
      code: "ERR_TEAM_NAME_RESERVED",
      message: `Team template name "${trimmed}" is reserved.`,
    };
  }
  if (!TEAM_NAME_PATTERN.test(trimmed)) {
    return {
      ok: false,
      code: "ERR_TEAM_NAME_INVALID_CHARS",
      message:
        "Team template name may contain letters, numbers, spaces, hyphens, underscores and dots, and must start with a letter or number.",
    };
  }
  return { ok: true, name: trimmed };
}

export const RolePermissionsSchema = z.enum(["read-only", "write"]);
export type RolePermissions = z.infer<typeof RolePermissionsSchema>;

/**
 * Per-role skill id allowlist map keyed by role id (or role family id).
 * Values are canonical skill directory identifiers (`id`, matching `DiscoveredSkill.id`).
 * Missing role key or empty array `[]` both mean 0 skills mounted; never allow-all.
 */
export const RoleSkillMaskSchema = z.record(
  z.string(),
  z.array(z.string().min(1)),
);
export type RoleSkillMask = z.infer<typeof RoleSkillMaskSchema>;

export const ReviewQuorumPolicySchema = z.union([
  z.literal(0),
  z.literal(1),
  z.literal(2),
]);
export type ReviewQuorumPolicy = z.infer<typeof ReviewQuorumPolicySchema>;

export const SliceReviewScopeSchema = z.enum(["off", "high-risk", "all"]);
export type SliceReviewScope = z.infer<typeof SliceReviewScopeSchema>;

export const FinalReviewGatePolicySchema = z
  .object({
    quorum: ReviewQuorumPolicySchema,
    allowedRoles: z.array(z.string().min(1)),
  })
  .strict();
export type FinalReviewGatePolicy = z.infer<typeof FinalReviewGatePolicySchema>;

export const SliceReviewGatePolicySchema = z
  .object({
    scope: SliceReviewScopeSchema,
    quorum: z.union([z.literal(1), z.literal(2)]),
    allowedRoles: z.array(z.string().min(1)),
  })
  .strict();
export type SliceReviewGatePolicy = z.infer<typeof SliceReviewGatePolicySchema>;

export const ReviewPolicySchema = z
  .object({
    l2: z
      .object({
        finalReview: FinalReviewGatePolicySchema,
      })
      .strict(),
    l3: z
      .object({
        sliceReview: SliceReviewGatePolicySchema,
        finalReview: FinalReviewGatePolicySchema,
      })
      .strict(),
  })
  .strict();
export type ReviewPolicy = z.infer<typeof ReviewPolicySchema>;

export const DEFAULT_REVIEW_ALLOWED_ROLES = [
  "reviewer",
  "specialist",
  "tech-lead",
] as const;

export function buildDefaultReviewPolicy(
  roles?: readonly Pick<TeamRole, "id">[],
): ReviewPolicy {
  const defaultAllowed =
    !roles || roles.length === 0
      ? [...DEFAULT_REVIEW_ALLOWED_ROLES]
      : (() => {
          const existing = new Set(
            roles.map((role) => role.id.trim()).filter(Boolean),
          );
          const matched: string[] = DEFAULT_REVIEW_ALLOWED_ROLES.filter((id) =>
            existing.has(id),
          );
          for (const role of roles) {
            const id = role.id.trim();
            if (
              id &&
              /^reviewer[-_]/i.test(id) &&
              !matched.includes(id)
            ) {
              matched.push(id);
            }
          }
          return matched;
        })();
  const hasDefaultRoles = defaultAllowed.length > 0;
  return {
    l2: {
      finalReview: {
        quorum: hasDefaultRoles ? 1 : 0,
        allowedRoles: [...defaultAllowed],
      },
    },
    l3: {
      sliceReview: {
        scope: hasDefaultRoles ? "high-risk" : "off",
        quorum: 1,
        allowedRoles: [...defaultAllowed],
      },
      finalReview: {
        quorum: hasDefaultRoles ? 1 : 0,
        allowedRoles: [...defaultAllowed],
      },
    },
  };
}

export function resolveEffectiveReviewPolicy(
  policy: ReviewPolicy | undefined,
  roles?: readonly Pick<TeamRole, "id">[],
): ReviewPolicy {
  if (!policy) {
    return buildDefaultReviewPolicy(roles);
  }
  const dedupe = (ids: readonly string[]): string[] => [
    ...new Set(ids.map((id) => id.trim()).filter((id) => id.length > 0)),
  ];
  return {
    l2: {
      finalReview: {
        quorum: policy.l2.finalReview.quorum,
        allowedRoles: dedupe(policy.l2.finalReview.allowedRoles),
      },
    },
    l3: {
      sliceReview: {
        scope: policy.l3.sliceReview.scope,
        quorum: policy.l3.sliceReview.quorum,
        allowedRoles: dedupe(policy.l3.sliceReview.allowedRoles),
      },
      finalReview: {
        quorum: policy.l3.finalReview.quorum,
        allowedRoles: dedupe(policy.l3.finalReview.allowedRoles),
      },
    },
  };
}

export type ReviewPolicyGateKey =
  | "l2.finalReview"
  | "l3.sliceReview"
  | "l3.finalReview";

export type ReviewPolicyValidationCode =
  | "allowed_roles_empty"
  | "insufficient_capacity";

export interface ReviewPolicyValidationIssue {
  readonly gate: ReviewPolicyGateKey;
  readonly mode: "team" | "contract";
  readonly code: ReviewPolicyValidationCode;
  readonly required: number;
  readonly available: number;
}

export function computeReviewGateCapacity(
  allowedRoles: readonly string[],
  roles: readonly Pick<TeamRole, "id" | "maxConcurrency" | "enabledInModes">[],
  mode: "team" | "contract",
  enabledRolesMask?: readonly string[],
): number {
  const allowedSet = new Set(allowedRoles.map((id) => id.trim()).filter(Boolean));
  // Explicit `enabledRolesMask` (even `[]`) is authoritative and never fails open;
  // only omitted `undefined` falls back to `role.enabledInModes.includes(mode)`.
  const maskSet =
    enabledRolesMask !== undefined
      ? new Set(enabledRolesMask.map((id) => id.trim()).filter(Boolean))
      : null;
  let total = 0;
  for (const role of roles) {
    if (!allowedSet.has(role.id)) continue;
    if (maskSet !== null) {
      if (!maskSet.has(role.id)) continue;
    } else if (!role.enabledInModes.includes(mode)) {
      continue;
    }
    if (Number.isInteger(role.maxConcurrency) && role.maxConcurrency > 0) {
      total += role.maxConcurrency;
    }
  }
  return total;
}

export function validateReviewPolicyForTopology(
  policy: ReviewPolicy,
  topology: Pick<TeamTopology, "roles">,
  options?: {
    readonly modes?: readonly ("team" | "contract")[];
    readonly enabledRolesMask?: readonly string[];
  },
): ReviewPolicyValidationIssue[] {
  const issues: ReviewPolicyValidationIssue[] = [];
  const checkMode = (mode: "team" | "contract"): boolean =>
    !options?.modes || options.modes.includes(mode);

  const checkGate = (
    gate: ReviewPolicyGateKey,
    mode: "team" | "contract",
    quorum: 0 | 1 | 2,
    allowedRoles: readonly string[],
  ): void => {
    if (!checkMode(mode) || quorum === 0) return;
    const cleaned = [...new Set(allowedRoles.map((id) => id.trim()).filter(Boolean))];
    if (cleaned.length === 0) {
      issues.push({
        gate,
        mode,
        code: "allowed_roles_empty",
        required: quorum,
        available: 0,
      });
      return;
    }
    const available = computeReviewGateCapacity(
      cleaned,
      topology.roles,
      mode,
      options?.enabledRolesMask,
    );
    if (available < quorum) {
      issues.push({
        gate,
        mode,
        code: "insufficient_capacity",
        required: quorum,
        available,
      });
    }
  };

  checkGate(
    "l2.finalReview",
    "team",
    policy.l2.finalReview.quorum,
    policy.l2.finalReview.allowedRoles,
  );
  if (policy.l3.sliceReview.scope !== "off") {
    checkGate(
      "l3.sliceReview",
      "contract",
      policy.l3.sliceReview.quorum,
      policy.l3.sliceReview.allowedRoles,
    );
  }
  checkGate(
    "l3.finalReview",
    "contract",
    policy.l3.finalReview.quorum,
    policy.l3.finalReview.allowedRoles,
  );
  return issues;
}

/**
 * Flat, self-contained team role. A native Paseo `profileId` resolves launch
 * settings on its host; otherwise provider/model are required. There is no
 * capability tier or host-route fallback. `host` defaults to local and the
 * selected host supplies the OS. `maxConcurrency=1` is a singleton; `>1`
 * instantiates `id-1..id-N`.
 */
export const TeamRoleSchema = z
  .object({
    id: z.string().min(1),
    permissions: RolePermissionsSchema,
    allowBash: z.boolean().optional(),
    maxConcurrency: z.number().int().positive(),
    enabledInModes: z.array(RunModeSchema),
    profileId: z.string().min(1).optional(),
    host: z.string().min(1).optional(),
    provider: z.string().min(1).optional(),
    model: z.string().min(1).optional(),
    thinking: ReasoningEffortSchema.optional(),
    whenToUse: z.string(),
    rolePrompt: z.string().optional(),
    /**
     * Explicit skill id allowlist mounted for this role (canonical directory `id`s).
     * IMPORTANT: Both unset (`undefined`) and empty array (`[]`) mean 0 skills
     * mounted when skill masking is enabled — NEVER interpret omitted or empty
     * as allow-all.
     * 未设置或空数组 [] 在启用技能遮罩时均代表挂载 0 个 Skill，严禁解释为全部放行。
     */
    enabledSkills: z.array(z.string().min(1)).optional(),
    /**
     * Role-level skill mask enable switch. Unset (`undefined`) defaults to
     * enabled (`true`) for zero-trust backward compatibility. Team-level
     * `TeamTopology.skillMaskEnabled` always takes precedence over this value.
     */
    skillMaskEnabled: z.boolean().optional(),
  })
  .strict()
  .superRefine((role, ctx) => {
    if (role.profileId !== undefined) {
      if (role.provider !== undefined || role.model !== undefined || role.thinking !== undefined) {
        ctx.addIssue({
          code: "custom",
          message: "A native Paseo profile role cannot override provider/model/thinking",
        });
      }
      return;
    }
    for (const field of ["provider", "model"] as const) {
      if (role[field] === undefined) {
        ctx.addIssue({ code: "custom", path: [field], message: `${field} required for direct-model role` });
      }
    }
  });
export type TeamRole = z.infer<typeof TeamRoleSchema>;

export const TeamTopologySchema = z
  .object({
    /** Stable team lookup key; rename preserves the previous id. */
    id: z.string().min(1),
    name: z.string().min(1),
    description: z.string().default(""),
    defaultMode: RunModeSchema.default("contract"),
    defaultGate: HumanGateSchema.default("risk-gate"),
    mergeStrategy: MergeStrategySchema.default("rebase"),
    language: PromptLanguageSchema.default("zh"),
    maxActiveMembers: z.number().int().positive().default(10),
    defaultCaptainProfileId: z.string().min(1).optional(),
    reviewPolicy: ReviewPolicySchema.optional(),
    /**
     * Team-level stall alerts switch. Undefined means enabled in L2/L3 modes;
     * L0/L1 always resolve to false via `resolveStallAlertsEnabled`.
     */
    stallAlertsEnabled: z.boolean().optional(),
    /**
     * Team-level skill mask enable switch (precedence: team > role).
     * - `true`: force skill masking ON for all roles (overrides role `false`).
     * - `false`: force skill masking OFF for all roles (overrides role `true`).
     * - `undefined`: inherit each role's `skillMaskEnabled` (defaulting to `true`).
     */
    skillMaskEnabled: z.boolean().optional(),
    roles: z.array(TeamRoleSchema).min(1),
  })
  .strict()
  .superRefine((team, ctx) => {
    const seen = new Set<string>();
    team.roles.forEach((role, index) => {
      if (seen.has(role.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["roles", index, "id"],
          message: `Duplicate role id "${role.id}" in team "${team.name}"`,
        });
      }
      seen.add(role.id);
    });
  });
export type TeamTopology = z.infer<typeof TeamTopologySchema>;

/**
 * Runtime hard gate for stall alerts: L0 (`none`) and L1 (`delegation`) are
 * always disabled; L2 (`team`) and L3 (`contract`) default enabled unless the
 * team explicitly sets `stallAlertsEnabled: false`.
 */
export function resolveStallAlertsEnabled(
  mode: RunMode,
  stallAlertsEnabled?: boolean,
): boolean {
  if (mode !== "team" && mode !== "contract") return false;
  return stallAlertsEnabled !== false;
}

/**
 * Resolve whether skill masking is enabled for a role under a team template.
 * Precedence: team template (`teamSkillMaskEnabled`) > role template
 * (`roleSkillMaskEnabled`) > default (`true`).
 */
export function resolveSkillMaskEnabled(
  teamSkillMaskEnabled?: boolean,
  roleSkillMaskEnabled?: boolean,
): boolean {
  if (typeof teamSkillMaskEnabled === "boolean") {
    return teamSkillMaskEnabled;
  }
  return roleSkillMaskEnabled !== false;
}

/** Stable lookup key for a team template; `name` is its display name. */
export function teamKey(team: Pick<TeamTopology, "id" | "name">): string {
  const id = team.id?.trim();
  return id && id.length > 0 ? id : team.name;
}

/**
 * Frozen workspace team topology. Profile selection belongs to the native host
 * profile (Captain) or each flat role; there is no workspace profile OCC drawer.
 */
export const WorkspaceTeamConfigSchema = z.object({
  version: z.literal(1),
  id: z.string().min(1),
  baseTemplate: z.string().min(1),
  topology: TeamTopologySchema,
  createdAt: EpochMsSchema,
  updatedAt: EpochMsSchema,
});
export type WorkspaceTeamConfig = z.infer<typeof WorkspaceTeamConfigSchema>;

const STALL_TRIAGE_FIELD_SCHEMAS = {
  enabled: z.boolean(),
  phase2AutoGraceEnabled: z.boolean(),
  allowTimelineSeqFallbackWhenNoUsageDelta: z.boolean(),
  l2AttachWindowMs: z.number().int().min(0).max(6_000),
  reasoningEffort: z.enum(["low", "medium"]),
  timeoutMs: z.number().int().min(3_000).max(20_000),
  maxOutputTokens: z.number().int().min(64).max(512),
  maxActivities: z.number().int().min(5).max(25),
  maxInputChars: z.number().int().min(1_500).max(6_000),
  snapshotPrevChars: z.number().int().min(200).max(1_200),
  snapshotNowChars: z.number().int().min(400).max(1_800),
  maxInputTokens: z.number().int().min(1_024).max(6_144),
  graceWriteTtlMs: z.number().int().min(30_000).max(300_000),
  graceExploreTtlMs: z.number().int().min(30_000).max(300_000),
  hardZeroOutputWallMsSM: z.number().int().min(180_000).max(1_200_000),
  hardZeroOutputWallMsLXExplore: z.number().int().min(300_000).max(1_800_000),
  minConfidenceForGrace: z.number().min(0.5).max(1),
  maxConcurrentTriage: z.number().int().min(1).max(4),
  cooldownMsPerAttempt: z.number().int().min(0),
} as const;

export const StallTriageConfigSchema = z.object({
  enabled: STALL_TRIAGE_FIELD_SCHEMAS.enabled.default(true),
  phase2AutoGraceEnabled: STALL_TRIAGE_FIELD_SCHEMAS.phase2AutoGraceEnabled.default(false),
  allowTimelineSeqFallbackWhenNoUsageDelta:
    STALL_TRIAGE_FIELD_SCHEMAS.allowTimelineSeqFallbackWhenNoUsageDelta.default(false),
  l2AttachWindowMs: STALL_TRIAGE_FIELD_SCHEMAS.l2AttachWindowMs.default(0),
  reasoningEffort: STALL_TRIAGE_FIELD_SCHEMAS.reasoningEffort.default("medium"),
  timeoutMs: STALL_TRIAGE_FIELD_SCHEMAS.timeoutMs.default(15_000),
  maxOutputTokens: STALL_TRIAGE_FIELD_SCHEMAS.maxOutputTokens.default(256),
  maxActivities: STALL_TRIAGE_FIELD_SCHEMAS.maxActivities.default(8),
  maxInputChars: STALL_TRIAGE_FIELD_SCHEMAS.maxInputChars.default(3_000),
  snapshotPrevChars: STALL_TRIAGE_FIELD_SCHEMAS.snapshotPrevChars.default(800),
  snapshotNowChars: STALL_TRIAGE_FIELD_SCHEMAS.snapshotNowChars.default(1_200),
  maxInputTokens: STALL_TRIAGE_FIELD_SCHEMAS.maxInputTokens.default(2_000),
  graceWriteTtlMs: STALL_TRIAGE_FIELD_SCHEMAS.graceWriteTtlMs.default(180_000),
  graceExploreTtlMs: STALL_TRIAGE_FIELD_SCHEMAS.graceExploreTtlMs.default(240_000),
  hardZeroOutputWallMsSM: STALL_TRIAGE_FIELD_SCHEMAS.hardZeroOutputWallMsSM.default(480_000),
  hardZeroOutputWallMsLXExplore:
    STALL_TRIAGE_FIELD_SCHEMAS.hardZeroOutputWallMsLXExplore.default(780_000),
  minConfidenceForGrace: STALL_TRIAGE_FIELD_SCHEMAS.minConfidenceForGrace.default(0.7),
  maxConcurrentTriage: STALL_TRIAGE_FIELD_SCHEMAS.maxConcurrentTriage.default(2),
  cooldownMsPerAttempt: STALL_TRIAGE_FIELD_SCHEMAS.cooldownMsPerAttempt.default(60_000),
});
export type StallTriageConfig = z.infer<typeof StallTriageConfigSchema>;

/** Partial patch schema without inner defaults so omitted keys are never filled or overwritten. */
export const StallTriagePatchSchema = z.object(STALL_TRIAGE_FIELD_SCHEMAS).partial();
export type StallTriagePatch = z.infer<typeof StallTriagePatchSchema>;

/**
 * Ephemeral per-run overlay stored only on RunState.runOverlay. Concrete
 * provider/model bindings live on TeamRole, so this overlay intentionally has
 * no tier or route fields.
 */
export const RunOverlaySchema = z.object({
  maxConcurrentWriters: z.number().int().positive().optional(),
  reviewQuorum: z.union([z.literal(1), z.literal(2)]).optional(),
  stallTriage: StallTriagePatchSchema.optional(),
});
export type RunOverlay = z.infer<typeof RunOverlaySchema>;

/**
 * Current standard team. Each role directly owns its provider/model/thinking
 * binding (copied from the legacy default route primaries, no fallback chain).
 * `enabledInModes` controls default role visibility for L1 (`delegation`),
 * `team` and `contract`. `specialist` is optional (disabled in the default
 * modes; once enabled in a mode it can be assigned via orch_tasks reassign).
 * `host` omitted means local / selected host.
 */
export const DEFAULT_STANDARD_TEAM: TeamTopology = TeamTopologySchema.parse({
  id: "standard-team",
  name: "standard-team",
  description:
    "标准团队：researcher / tech-lead / engineer / debugger / reviewer，加可选 specialist；每个角色直绑 provider/model/thinking，无 fallback 链，按 enabledInModes 决定模式可见性",
  defaultMode: "contract",
  defaultGate: "brief-confirm",
  mergeStrategy: "rebase",
  language: "zh",
  maxActiveMembers: 8,
  roles: [
    {
      id: "researcher",
      permissions: "read-only",
      maxConcurrency: 1,
      enabledInModes: ["delegation", "team", "contract"],
      provider: "deepseek-harness-native",
      model: "byr/deepseek-v4.1-flash-fast",
      thinking: "medium",
      whenToUse:
        "只读检索代码库、核验依赖与文档并给出引用；长文证据写 SharedNotes，以 note:<key> 指针交接，不改业务文件。",
      rolePrompt:
        "你负责只读调研与事实取证。回答结论必须锚定精确的文件路径、符号与行号，区分已证实事实与待确认推断，避免凭空猜测。结构化长文调研结论写入共享笔记并以简明摘要交接，明确列出影响面、依赖关系与风险点。",
    },
    {
      id: "tech-lead",
      permissions: "write",
      allowBash: true,
      maxConcurrency: 1,
      enabledInModes: ["contract"],
      provider: "antigravity",
      model: "gemini-4-neon",
      thinking: "high",
      whenToUse:
        "跨模块设计并实际落地可编译的 Code-as-Contract skeleton 与 DAG；可写代码并运行 build/test 命令验证骨架，而不只写设计文档。",
      rolePrompt:
        "你负责跨模块架构设计与可编译的 Code-as-Contract 契约骨架落地。优先冻结共享类型、Schema、函数签名与边界不变量，确保后续并行切片文件互斥、接口无歧义且不破坏既有兼容与缓存约束。骨架完成后需验证编译与核心测试通过，并输出清晰的下游拆分与接入要点。",
    },
    {
      id: "engineer",
      permissions: "write",
      allowBash: true,
      maxConcurrency: 4,
      enabledInModes: ["delegation", "team", "contract"],
      provider: "deepseek-harness-native",
      model: "byr/deepseek-flash-lb",
      thinking: "high",
      whenToUse:
        "在互斥 inScope 内写实现或承担 testAuthor=true 的独立测试任务，可运行 typecheck/build/test；同一 engineer 不得同时担任该任务的实现作者和测试作者。",
      rolePrompt:
        "你负责在给定范围内高质量完成功能实现或独立测试编写。遵循仓库既有代码风格与分层边界，保持改动聚焦最小化，不引入无关重构或临时占位。交付前须覆盖正常路径、边界条件与回归场景，并实跑验证命令确保全部通过。",
    },
    {
      id: "debugger",
      permissions: "write",
      allowBash: true,
      maxConcurrency: 1,
      enabledInModes: ["team", "contract"],
      provider: "deepseek-harness-native",
      model: "byr/deepseek-v4.1-flash",
      thinking: "high",
      whenToUse:
        "接管 CI 红灯与 merge/rebase 冲突，保留最小复现和原始日志；可写修复文件并运行 build/test 回归，不做新功能开发。",
      rolePrompt:
        "你负责定位构建、测试失败与合并冲突的真实根因并做最小化修复。先复现问题并收集原始失败日志，定位根因后再动手修改，禁止绕过测试、放宽断言或掩盖症状。修复后须完成针对性回归验证，并清晰说明根因、改动点与预防建议。",
    },
    {
      id: "reviewer",
      permissions: "read-only",
      maxConcurrency: 1,
      enabledInModes: ["team", "contract"],
      provider: "antigravity",
      model: "claude-sonnet-5-5",
      thinking: "high",
      whenToUse:
        "只读终审漏洞、契约偏差、测试真实性与漏测；禁止用 bash 跑测试或命令验证，不改文件，只提交 findings 与 verdict。",
      rolePrompt:
        "你负责独立代码与契约审查，重点核查需求覆盖、边界条件、并发与状态机不变量、安全边界以及测试真实性与漏测点。每条发现须指向具体文件与代码逻辑，按严重程度分级并给出可执行修改建议。仅在核心验收标准与关键风险均无遗漏时给出通过结论。",
    },
    {
      id: "specialist",
      permissions: "read-only",
      maxConcurrency: 1,
      enabledInModes: [],
      provider: "antigravity",
      model: "gemini-4-carbon",
      thinking: "xhigh",
      whenToUse:
        "仅在升级仲裁或高危 final review 时介入；只读给出 findings/verdict，不改文件、不跑命令；在模式中启用后即允许 orch_tasks reassign。",
      rolePrompt:
        "你负责高危变更终审、复杂架构权衡与争议仲裁。聚焦系统性风险、跨模块一致性、向后兼容性与极端故障路径，给出结构化根因分析与明确的取舍依据。结论须客观审慎，清晰区分阻断级风险与可延后优化项。",
    },
  ],
});

/** Only one built-in logical team: the flat standard team. */
export const DEFAULT_LOGICAL_TEAMS: TeamTopology[] = [DEFAULT_STANDARD_TEAM];

/**
 * Pure helper: reset ONLY the selected team in `teams` to `DEFAULT_STANDARD_TEAM`,
 * leaving all other teams intact in their original order.
 *
 * - Numeric `targetTeamIdOrIndex` selects by 0-based index.
 * - String `targetTeamIdOrIndex` matches `teamKey(team)` first, then `team.name`.
 * - Non-`standard-team` targets preserve their original `id` and `name` while
 *   resetting all topology settings and roles to `DEFAULT_STANDARD_TEAM`.
 */
export function resetTeamInListToStandard(
  teams: readonly TeamTopology[],
  targetTeamIdOrIndex: string | number,
): TeamTopology[] {
  let targetIndex = -1;
  if (typeof targetTeamIdOrIndex === "number") {
    if (
      !Number.isInteger(targetTeamIdOrIndex) ||
      targetTeamIdOrIndex < 0 ||
      targetTeamIdOrIndex >= teams.length
    ) {
      throw new Error(
        `ERR_NOT_FOUND: Team index ${targetTeamIdOrIndex} is out of range (teams length: ${teams.length})`,
      );
    }
    targetIndex = targetTeamIdOrIndex;
  } else {
    const query = targetTeamIdOrIndex.trim();
    if (query.length === 0) {
      throw new Error("ERR_NOT_FOUND: Target team id must not be empty");
    }
    targetIndex = teams.findIndex((team) => teamKey(team) === query);
    if (targetIndex < 0) {
      targetIndex = teams.findIndex((team) => team.name === query);
    }
    if (targetIndex < 0) {
      throw new Error(`ERR_NOT_FOUND: Team "${targetTeamIdOrIndex}" not found`);
    }
  }

  const target = teams[targetIndex]!;
  const standardClone = TeamTopologySchema.parse(DEFAULT_STANDARD_TEAM);
  const isStandardTeam = teamKey(target) === teamKey(DEFAULT_STANDARD_TEAM);
  const replacement: TeamTopology = isStandardTeam
    ? standardClone
    : {
        ...standardClone,
        id: target.id,
        name: target.name,
      };

  return teams.map((team, idx) =>
    idx === targetIndex ? replacement : TeamTopologySchema.parse(team),
  );
}
