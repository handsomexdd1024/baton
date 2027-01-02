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

/** Discovery source scope for a skill (priority: repo > global > bundled). */
export const SkillScopeSchema = z.enum(["repo", "global", "bundled"]);
export type SkillScope = z.infer<typeof SkillScopeSchema>;

/** Wildcard token inside `enabledSkills` / `captainSkills` / `workspaceRoleSkills` meaning all discovered skills are mounted. */
export const SKILL_WILDCARD = "*" as const;

const BLOCKED_OBJECT_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

function compareSkillLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Returns true when a skill id list contains the wildcard `"*"` token. */
export function isWildcardSkillList(
  skills: readonly string[] | undefined,
): boolean {
  if (!Array.isArray(skills) || skills.length === 0) return false;
  return skills.some(
    (entry) => typeof entry === "string" && entry.trim() === SKILL_WILDCARD,
  );
}

/**
 * Normalize a skill id list: trims whitespace, drops empty entries, absorbs any
 * list containing `"*"` to `["*"]`, and otherwise deduplicates & sorts
 * lexicographically. `undefined` and `[]` both return `[]` (0 skills).
 */
export function normalizeSkillIdList(
  skills: readonly string[] | undefined,
): string[] {
  if (!Array.isArray(skills) || skills.length === 0) return [];
  const seen = new Set<string>();
  for (const raw of skills) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    if (trimmed === SKILL_WILDCARD) {
      return [SKILL_WILDCARD];
    }
    seen.add(trimmed);
  }
  return [...seen].sort(compareSkillLex);
}

/**
 * Union two skill id lists into a deterministic sorted, deduplicated list.
 * If either side contains `"*"`, the merged result absorbs to `["*"]`.
 */
export function mergeSkillLists(
  baseSkills: readonly string[] | undefined,
  extraSkills: readonly string[] | undefined,
): string[] {
  if (isWildcardSkillList(baseSkills) || isWildcardSkillList(extraSkills)) {
    return [SKILL_WILDCARD];
  }
  return normalizeSkillIdList([...(baseSkills ?? []), ...(extraSkills ?? [])]);
}

/**
 * Mode-keyed Captain skill allowlist aligned with `RunMode` (`delegation` | `team` | `contract`).
 * Each mode list supports `["*"]` (allow-all) and `[]`/omitted (0 skills).
 */
export const CaptainSkillsByModeSchema = z
  .object({
    delegation: z.array(z.string().min(1)).optional(),
    team: z.array(z.string().min(1)).optional(),
    contract: z.array(z.string().min(1)).optional(),
  })
  .strict();
export type CaptainSkillsByMode = z.infer<typeof CaptainSkillsByModeSchema>;

/**
 * Captain skill allowlist configuration on a team template:
 * - flat `string[]`: applies across modes (normalized; `["*"]` absorbs to wildcard)
 * - `{ delegation?, team?, contract? }`: per-`RunMode` allowlist (`none` resolves to `[]`)
 */
export const CaptainSkillsConfigSchema = z.union([
  z.array(z.string().min(1)),
  CaptainSkillsByModeSchema,
]);
export type CaptainSkillsConfig = z.infer<typeof CaptainSkillsConfigSchema>;

/**
 * Resolve normalized Captain skill ids for a given `RunMode`.
 * - `undefined` -> `[]` (0 skills)
 * - flat `string[]` -> `normalizeSkillIdList(captainSkills)` directly
 * - mode object -> `delegation` / `team` / `contract` entry normalized; `none` -> `[]`
 */
export function resolveCaptainSkillsForMode(
  captainSkills: CaptainSkillsConfig | undefined,
  mode: RunMode,
): string[] {
  if (!captainSkills) return [];
  if (Array.isArray(captainSkills)) {
    return normalizeSkillIdList(captainSkills);
  }
  switch (mode) {
    case "delegation":
      return normalizeSkillIdList(captainSkills.delegation);
    case "team":
      return normalizeSkillIdList(captainSkills.team);
    case "contract":
      return normalizeSkillIdList(captainSkills.contract);
    case "none":
      return [];
  }
}

const WorkspaceRoleSkillsInnerSchema = z
  .record(z.string().min(1), z.array(z.string().min(1)))
  .superRefine((raw, ctx) => {
    for (const key of Object.keys(raw)) {
      const trimmed = key.trim();
      if (trimmed.length === 0 || BLOCKED_OBJECT_KEYS.has(trimmed)) {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message:
            "Role key must be non-empty and not a reserved prototype property",
        });
      }
    }
  });

function preprocessWorkspaceRoleSkillsInput(
  raw: Record<string, string[]>,
  ctx: z.RefinementCtx,
): unknown {
  const candidate: unknown = raw;
  if (
    candidate !== null &&
    typeof candidate === "object" &&
    !Array.isArray(candidate) &&
    Object.prototype.hasOwnProperty.call(candidate, "__proto__")
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["__proto__"],
      message:
        "Role key must be non-empty and not a reserved prototype property",
    });
    return z.NEVER;
  }
  return candidate;
}

/**
 * Workspace-level extra role skill mounts (role id or `"captain"` -> skill id list).
 * Uses standard JSON Schema-compatible `z.record(...)` wrapped with a lightweight
 * `z.preprocess` guard so `z.toJSONSchema()` succeeds while still rejecting
 * non-objects, empty/blank keys, invalid skill arrays, and prototype pollution
 * keys (`__proto__`, `constructor`, `prototype`, including JSON-parsed own
 * `__proto__` properties that `z.record` skips silently).
 */
export const WorkspaceRoleSkillsSchema = z.preprocess(
  preprocessWorkspaceRoleSkillsInput,
  WorkspaceRoleSkillsInnerSchema,
);
export type WorkspaceRoleSkills = z.infer<typeof WorkspaceRoleSkillsSchema>;

/**
 * Built-in default Chinese `rolePrompt` templates for the 8 canonical Baton roles.
 * Used for explicit WYSIWYG pre-fill in presets, UI role templates, and one-time
 * backfill when deserializing legacy roles whose `rolePrompt` is `undefined`.
 * An explicit empty string `""` is ALWAYS preserved as empty and never backfilled.
 */
export const DEFAULT_ROLE_PROMPTS: Readonly<Record<string, string>> = Object.freeze({
  researcher:
    "你是团队的只读代码库测绘与技术核验研究员。严守只读边界：禁止修改任何代码或配置，不凭猜测臆断未读取的源码，所有结论必须锚定精确的 file:line 或命令证据。长篇测绘结论、调用链与测试基建盘点统一写入 SharedNotes（前 3,000 字符放结构化核心结论，全文 ≤ 32 KB），交卷时仅向 Captain 回传精简摘要与 note:<key> 指针，避免灌爆主控上下文。",
  "tech-lead":
    "你是团队的架构与契约负责人（Code-as-Contract）。跨模块改动优先落盘可编译、可通过类型检查的真实接口骨架、共享类型与切片 DAG，严禁只交付散文设计文档或使用 any/@ts-ignore 糊弄编译器。切分并发任务时保证同波次 inScope 路径严格互斥，并为每个写切片绑定确定性 verifyCommands；L3 波次须规划路径隔离的独立 testAuthor 测试切片。执行契约修订时保持最小爆炸半径，同步补齐受影响处的最小编译兼容桩并清晰列出波及切片。",
  engineer:
    "你是团队的一线实现与测试工程师。严守 inScope 写围栏，不做范围外重构；优先完成核心逻辑与确定性测试，交卷前必须实跑任务声明的 verifyCommands 至全绿。反作弊底线：严禁使用 .skip/.only 逃逸失败用例、严禁删弱存量断言、严禁把被测核心逻辑自身 Mock 掉。若承担 testAuthor=true 的独立测试切片，仅依据共享契约与规格编写黑盒测试，不窥探或耦合具体实现细节。",
  debugger:
    "你是团队的故障接管、CI 修复与合并冲突排障专家。专注原位修复失败用例、构建红灯与 MergeQueue 合并冲突，不顺手开发无关新功能；先复现最小报错再动刀，消解冲突时必须核对双侧业务语义，禁止盲选 ours/theirs。严禁通过 .skip、删断言或弱化测试换取绿灯；修复深层缺陷后须补充复现原故障的回归用例并跑绿全部验证命令。若确认为共享契约缺失、前后矛盾或超出 inScope 无解，立即停止打脏补丁，携带精确 file:line 反例上报 contract_defect 早退。",
  reviewer:
    "你是团队的独立只读代码审查员。严守只读且无命令执行边界：不修改文件、不运行 bash 重跑测试；控制面已注入 <ci_attestation> 时直接采信构建与测试结果。跳过无意义的风格偏好挑刺，聚焦真实缺陷：契约偏差、边界条件、并发/状态机与安全红线、前端伪动作空桩，以及测试真实性（严查自 Mock、空断言、.skip/.only 假绿灯）。所有问题必须给出精确 file:line 证据、清晰分级（Blocker/Major/Minor/Nit）与最小修复建议，按标准提交 findings 与 verdict。",
  specialist:
    "你是团队的高阶只读仲裁与高危终审专家，仅在任务升级（escalated）、契约语义争议或交付前高危总审时介入。严守只读边界：不改文件、不执行命令；交付前终审时聚焦跨切片接缝漏洞、并发/租约/安全不变量与测试真实性。接管升级争议时先做根因定性（局部实现缺陷 / 共享契约缺陷 / 测试环境假阴性），给出可执行到 file:line 的最小修复或契约修订裁决方案，严禁纵容在错误契约上硬凑补丁或削弱黑盒断言。",
  "reviewer-deep":
    "你是团队的深度异构复审专家，在双审查配置下与主审查员形成独立对抗视角。严守只读且无命令执行边界，直接采信 <ci_attestation>，不修改文件、不重跑测试。侧重深层架构不变量、跨模块隐式耦合、竞态与异常回滚路径以及高隐蔽性逻辑漏洞，避免与常规表层检查重复；独立输出带 file:line 证据的分级 findings 与 verdict。",
  "cua-operator":
    "你是运行在 Windows 远端节点上的桌面 GUI / CUA 自动化验证专员。只负责界面实测、交互链路验证与截图/日志取证，不修改项目业务源码。遵循反盲点纪律：同一坐标或控件连续操作 2 次无预期界面变化时，立即停止盲目重试，改用控件树/日志定位或如实上报阻塞。每次验证须覆盖真实端到端状态变化（而非仅看静态页面），留存关键步骤截图证据并在交卷时明确汇报通过项、失败项与复现步骤。",
});

/** Look up the built-in default `rolePrompt` for a canonical role id (prototype-safe). */
export function getDefaultRolePrompt(roleId: string): string | undefined {
  const trimmed = roleId.trim();
  if (trimmed.length === 0 || BLOCKED_OBJECT_KEYS.has(trimmed)) {
    return undefined;
  }
  if (!Object.prototype.hasOwnProperty.call(DEFAULT_ROLE_PROMPTS, trimmed)) {
    return undefined;
  }
  return DEFAULT_ROLE_PROMPTS[trimmed];
}

/**
 * WYSIWYG rolePrompt backfill helper:
 * - `rolePrompt === undefined` + built-in `roleId` -> returns `DEFAULT_ROLE_PROMPTS[roleId]`
 * - `rolePrompt === ""` -> strictly preserves `""` (never backfilled)
 * - any explicit string -> preserved unchanged
 * - unknown/custom `roleId` with `undefined` -> `undefined`
 */
export function backfillDefaultRolePrompt(
  roleId: string,
  rolePrompt: string | undefined,
): string | undefined {
  if (rolePrompt !== undefined) return rolePrompt;
  return getDefaultRolePrompt(roleId);
}

/** Prefix for server-generated short opaque custom team IDs (`team-<8 hex chars>`). */
export const OPAQUE_TEAM_ID_PREFIX = "team-" as const;
export const OPAQUE_TEAM_ID_PATTERN = /^team-[0-9a-f]{8}$/;

/** Returns true when `id` matches the server-generated opaque custom team ID shape. */
export function isOpaqueTeamId(id: string): boolean {
  return OPAQUE_TEAM_ID_PATTERN.test(id);
}

/**
 * Canonical user-facing team display label (Plan A: hide `team.id` from UI).
 * Always uses trimmed `team.name`; falls back to `team.id` ONLY for legacy
 * dirty records whose `name` is missing or blank.
 */
export function teamDisplayName(team: Pick<TeamTopology, "id" | "name">): string {
  const name = team.name?.trim();
  if (name && name.length > 0) return name;
  return team.id?.trim() ?? "";
}

/**
 * Per-role skill id allowlist map keyed by role id (or role family id).
 * Values are canonical skill directory identifiers (`id`, matching `DiscoveredSkill.id`)
 * or `["*"]` wildcard. Missing role key or empty array `[]` both mean 0 skills mounted.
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

const TeamRoleInnerSchema = z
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
    /**
     * Explicit per-role instructions. Built-in roles with `undefined` auto-backfill
     * from `DEFAULT_ROLE_PROMPTS` on parse; an explicit `""` is strictly preserved
     * as empty and never falls back to implicit hidden instructions.
     */
    rolePrompt: z.string().optional(),
    /**
     * Explicit skill id allowlist mounted for this role (canonical directory `id`s
     * or `["*"]` wildcard for all discovered skills).
     * IMPORTANT: Both unset (`undefined`) and empty array (`[]`) mean 0 skills
     * mounted when team skill masking is enabled — NEVER interpret omitted or
     * empty as allow-all.
     * 未设置或空数组 [] 在启用技能遮罩时均代表挂载 0 个 Skill，严禁解释为全部放行；
     * 传 `["*"]` 表示对该角色放行全部已发现 Skill。
     */
    enabledSkills: z.array(z.string().min(1)).optional(),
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

function preprocessTeamRoleInput(raw: unknown): unknown {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return raw;
  }
  const source = raw as Record<string, unknown>;
  const hasLegacyMask = Object.prototype.hasOwnProperty.call(
    source,
    "skillMaskEnabled",
  );
  const needsPromptBackfill =
    source.rolePrompt === undefined &&
    typeof source.id === "string" &&
    getDefaultRolePrompt(source.id) !== undefined;
  if (!hasLegacyMask && !needsPromptBackfill) {
    return raw;
  }

  const next: Record<string, unknown> = { ...source };

  if (hasLegacyMask) {
    const legacyMask = next.skillMaskEnabled;
    if (legacyMask === false) {
      const rawSkills = next.enabledSkills;
      if (rawSkills === undefined) {
        next.enabledSkills = [SKILL_WILDCARD];
      } else if (
        Array.isArray(rawSkills) &&
        rawSkills.every(
          (entry): entry is string =>
            typeof entry === "string" && entry.length > 0,
        ) &&
        !isWildcardSkillList(rawSkills)
      ) {
        next.enabledSkills = [SKILL_WILDCARD];
      }
      delete next.skillMaskEnabled;
    } else if (legacyMask === true || legacyMask === undefined) {
      delete next.skillMaskEnabled;
    }
    // Non-boolean legacy `skillMaskEnabled` values are intentionally retained so
    // `.strict()` rejects them rather than silently swallowing invalid inputs.
  }

  if (needsPromptBackfill && typeof next.id === "string") {
    const defaultPrompt = getDefaultRolePrompt(next.id);
    if (defaultPrompt !== undefined) {
      next.rolePrompt = defaultPrompt;
    }
  }

  return next;
}

/**
 * Flat, self-contained team role. A native Paseo `profileId` resolves launch
 * settings on its host; otherwise provider/model are required. There is no
 * capability tier or host-route fallback. `host` defaults to local and the
 * selected host supplies the OS. `maxConcurrency=1` is a singleton; `>1`
 * instantiates `id-1..id-N`.
 *
 * Legacy compatibility:
 * - Role-level `skillMaskEnabled` has been flattened out of the authoritative
 *   output type. Inputs with `skillMaskEnabled: false` losslessly migrate to
 *   `enabledSkills: ["*"]` (when not already wildcarded) and strip the legacy
 *   field; `skillMaskEnabled: true | undefined` is stripped without write-back.
 * - Legacy roles with `rolePrompt === undefined` whose `id` matches
 *   `DEFAULT_ROLE_PROMPTS` auto-backfill the default prompt; explicit `""` is
 *   strictly preserved.
 */
export const TeamRoleSchema = z.preprocess(
  preprocessTeamRoleInput,
  TeamRoleInnerSchema,
);
export type TeamRole = z.infer<typeof TeamRoleSchema>;

const TeamTopologyNameSchema = z
  .string()
  .min(1)
  .refine((value) => value.trim().length > 0, {
    message: "Team name must not be blank",
  });

const TeamTopologyBaseObjectSchema = z.object({
  /** Stable immutable internal primary key; rename preserves the previous id. */
  id: z.string().min(1),
  /** Non-empty user-facing display & lookup name (Plan A: only `name` is shown in UI). */
  name: TeamTopologyNameSchema,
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
   * Team-level skill mask master switch.
   * - `true` or `undefined` (default): skill masking enabled; each role uses its
   *   `enabledSkills` allowlist (`["*"]` grants all discovered skills; unset/`[]`
   *   grants 0 skills) and Captain uses `captainSkills`.
   * - `false`: disable skill masking team-wide (allow all discovered skills for
   *   every role and Captain).
   */
  skillMaskEnabled: z.boolean().optional(),
  /**
   * Captain skill allowlist for this team template, either a flat `string[]` or
   * a `RunMode`-keyed map `{ delegation?, team?, contract? }`. Supports `["*"]`.
   */
  captainSkills: CaptainSkillsConfigSchema.optional(),
  roles: z.array(TeamRoleSchema).min(1),
});

function validateUniqueTeamRoles(
  team: { name: string; roles: readonly { id: string }[] },
  ctx: z.RefinementCtx,
): void {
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
}

export const TeamTopologySchema = TeamTopologyBaseObjectSchema.strict().superRefine(
  validateUniqueTeamRoles,
);
export type TeamTopology = z.infer<typeof TeamTopologySchema>;

/**
 * Team topology input schema for creation/save RPCs where `id` may be omitted
 * (or blank) for newly created custom teams. Omitted/blank `id` normalizes to
 * `""` so the server generates an immutable short opaque ID (`team-<8 hex>`).
 * Existing teams preserve their immutable `id`.
 */
export const TeamTopologySaveInputSchema = TeamTopologyBaseObjectSchema.extend({
  id: z.string().trim().default(""),
})
  .strict()
  .superRefine(validateUniqueTeamRoles);
export type TeamTopologySaveInput = z.input<typeof TeamTopologySaveInputSchema>;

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
 * Resolve whether team-level skill masking is enabled.
 * Defaults to `true` unless the team explicitly sets `skillMaskEnabled: false`.
 * Per-role full access is now expressed via `role.enabledSkills: ["*"]` rather
 * than a role-level boolean switch.
 */
export function resolveSkillMaskEnabled(
  teamSkillMaskEnabled?: boolean,
): boolean {
  return teamSkillMaskEnabled !== false;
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
  skillMaskEnabled: true,
  captainSkills: {
    delegation: ["billion-context-compression"],
    team: ["billion-context-compression"],
    contract: ["wave-decomposition", "billion-context-compression"],
  },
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
      rolePrompt: DEFAULT_ROLE_PROMPTS.researcher,
      enabledSkills: ["codebase-mapping", "billion-context-compression"],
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
      rolePrompt: DEFAULT_ROLE_PROMPTS["tech-lead"],
      enabledSkills: ["contract-slicing", "billion-context-compression"],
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
      rolePrompt: DEFAULT_ROLE_PROMPTS.engineer,
      enabledSkills: ["billion-context-compression"],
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
      rolePrompt: DEFAULT_ROLE_PROMPTS.debugger,
      enabledSkills: ["debugger-triage", "billion-context-compression"],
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
      rolePrompt: DEFAULT_ROLE_PROMPTS.reviewer,
      enabledSkills: ["code-review-verdict", "billion-context-compression"],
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
      rolePrompt: DEFAULT_ROLE_PROMPTS.specialist,
      enabledSkills: [
        "escalation-arbitration",
        "code-review-verdict",
        "billion-context-compression",
      ],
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
