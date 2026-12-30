import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import {
  FOLLOW_SESSION_TIER,
  HostRouteProfileSchema,
  TeamTopologySchema,
  WorkspaceTeamConfigSchema,
  type HostRouteProfile,
  type RouteEndpoint,
  type TeamTopology,
  type WorkspaceTeamConfig,
} from "./contracts.js";

/**
 * Paseo host settings document `logical-teams`.
 * Stores the editable logical team presets shared by this host's UI/engine.
 */
export const LogicalTeamsSettingsSchema = z.object({
  teams: z.array(TeamTopologySchema),
});
export type LogicalTeamsSettings = z.infer<typeof LogicalTeamsSettingsSchema>;

/**
 * Paseo host settings document `host-routes`.
 * Stores this host's concrete tier -> provider/model bindings and tool policies.
 */
export const HostRoutesSettingsSchema = HostRouteProfileSchema;
export type HostRoutesSettings = HostRouteProfile;

export const logicalTeamsSettings = defineSettings({
  id: "logical-teams",
  scope: "host",
  version: 1,
  schema: LogicalTeamsSettingsSchema,
});

export const hostRoutesSettings = defineSettings({
  id: "host-routes",
  scope: "host",
  version: 1,
  schema: HostRoutesSettingsSchema,
});

/** Paseo workspace metadata key storing the authoritative per-workspace team config. */
export const WORKSPACE_TEAM_METADATA_KEY = "orchestrator.teamConfig";

/** Local plugin cache file schema (`configDir/workspace-teams.json`). */
export const WorkspaceTeamsCacheSchema = z.object({
  version: z.literal(1),
  workspaces: z.record(z.string(), WorkspaceTeamConfigSchema),
});
export type WorkspaceTeamsCache = z.infer<typeof WorkspaceTeamsCacheSchema>;

/** Result of reading a workspace team config (metadata or cache fallback). */
export type WorkspaceTeamReadResult = {
  config: WorkspaceTeamConfig | null;
  revision: string | null;
};

/** Result of saving/clearing a workspace team config. */
export type WorkspaceTeamSaveResult = WorkspaceTeamReadResult;

/** Safely parse a Paseo workspace metadata record into a workspace team config. */
export function parseWorkspaceTeamMetadata(
  metadata: unknown,
): WorkspaceTeamConfig | null {
  if (metadata === null || typeof metadata !== "object") return null;
  const raw = (metadata as Record<string, unknown>)[WORKSPACE_TEAM_METADATA_KEY];
  if (raw === null || raw === undefined) return null;
  const parsed = WorkspaceTeamConfigSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

// ---------------------------------------------------------------------------
// Built-in logical team templates
// ---------------------------------------------------------------------------

const SHARED_TIERS: TeamTopology["tiers"] = {
  "planner-fast": {
    summary: "快速规划、澄清、任务拆解与编排调度",
    forbid: ["重型核心实现", "独立准入审查", "安全仲裁"],
    requiredCapabilities: [],
    optional: false,
  },
  "architect-brain": {
    summary: "架构冻结、文件级预拆与对抗式独立审查",
    forbid: ["常规批量编码", "调研", "测试编写"],
    requiredCapabilities: [],
    optional: false,
  },
  "core-builder": {
    summary: "阶段一极简骨架、X 级不可拆核心、独立验证与根因调试",
    forbid: [
      "复制双主程",
      "替代 fast-coder 接常规 S/M 切片",
      "独立准入审查",
    ],
    requiredCapabilities: [],
    optional: false,
  },
  "fast-coder": {
    summary: "阶段二高并行 S/M 小切片编码（≤400 行，增量写盘）、调研与集成收尾",
    forbid: ["未拆 L 级大文件", "X 级不可拆高难核心", "独立准入审查", "安全仲裁"],
    requiredCapabilities: [],
    optional: false,
  },
  "security-principal": {
    summary: "安全威胁建模、分布式/不可逆架构与跨角色技术死锁仲裁",
    forbid: ["常规启用", "常规编码", "普通审查"],
    requiredCapabilities: [],
    optional: false,
  },
  "windows-ui-tester": {
    summary: "Windows 桌面/客户端 UI 实测与截图取证（专用远端节点，可选）",
    forbid: ["架构设计", "业务源码修改", "独立代码审查", "安全仲裁"],
    requiredCapabilities: ["windows", "gui"],
    optional: true,
  },
  "hetero-reviewer": {
    summary: "跨厂商异构独立代码、安全与架构准入审查（与实现模型家族隔离）",
    forbid: ["业务源码修改", "常规批量编码", "安全仲裁"],
    requiredCapabilities: [],
    optional: false,
  },
  "fast-verifier": {
    summary: "常规契约/单测/构建验证与初始根因定位",
    forbid: ["架构设计", "业务源码大规模改写", "独立准入审查", "安全仲裁"],
    requiredCapabilities: [],
    optional: false,
  },
  "fast-researcher": {
    summary: "只读代码库测绘、依赖核验与带引用文档调研",
    forbid: ["源码修改", "独立准入审查", "安全仲裁"],
    requiredCapabilities: [],
    optional: false,
  },
  "merge-integrator": {
    summary: "跨切片接线、barrel 导出、CLI bin 与最终变更集对账集成",
    forbid: ["重写业务实现", "架构设计", "独立准入审查", "安全仲裁"],
    requiredCapabilities: [],
    optional: false,
  },
  "agy-verifier": {
    summary: "升级档验证与复杂根因调试（承接 fast-verifier 两轮未果的疑难故障）",
    forbid: ["常规批量编码", "独立准入审查", "安全仲裁"],
    requiredCapabilities: [],
    optional: false,
  },
  "lead-escalated": {
    summary: "高难不可拆 X 级核心攻坚与跨文件卡顿驰援最高档位",
    forbid: ["常规 S/M 切片", "独立准入审查", "安全仲裁"],
    requiredCapabilities: [],
    optional: false,
  },
  "fast-mechanical": {
    summary: "低成本批量机械修改（重命名、格式对齐、模板同步，可选）",
    forbid: ["架构设计", "X 级不可拆核心", "独立准入审查", "安全仲裁"],
    requiredCapabilities: [],
    optional: true,
  },
  "re-mapper": {
    summary: "大型仓库逆向测绘、调用链还原与跨模块依赖梳理（可选）",
    forbid: ["业务源码修改", "常规编码", "独立准入审查", "安全仲裁"],
    requiredCapabilities: [],
    optional: true,
  },
  "stall-inspector": {
    summary: "停滞成员思维链轻量侧车分诊（低成本、低/中思考、禁原生工具、仅参考输出）",
    forbid: ["业务源码修改", "常规编码", "独立准入审查", "安全仲裁", "越权剥离租约"],
    requiredCapabilities: [],
    optional: true,
  },
};

const SHARED_ANCHORS: TeamTopology["anchors"] = [
  {
    role: "architect",
    tier: "architect-brain",
    singleton: true,
    isolation: "shared-soft",
    toolPolicy: "doc-writer",
    instructions:
      "冻结接口契约与结构化切片清单；只落盘架构/契约文档和互斥预拆清单，不改写实现文件。",
  },
  {
    role: "core-reviewer",
    tier: "architect-brain",
    singleton: false,
    isolation: "read-only",
    toolPolicy: "read-only",
    instructions:
      "承接核心架构、高风险/跨模块与关键契约的深度独立审查；审查结论只写 findings，不代改实现。",
  },
  {
    role: "lead-engineer",
    tier: "core-builder",
    singleton: true,
    isolation: "worktree",
    toolPolicy: "scoped-writer",
    instructions:
      "阶段一仅落极简骨架与接口桩；阶段二只承接不可拆 X 级核心或卡顿驰援，严守 ≤2 文件。",
  },
  {
    role: "verifier",
    tier: "fast-verifier",
    singleton: false,
    isolation: "worktree",
    toolPolicy: "test-runner",
    instructions:
      "独立编写并运行契约/端到端/UI 渲染验证；完成声明必须绑定源码哈希、原始退出码与可复现命令。",
  },
  {
    role: "reviewer",
    tier: "hetero-reviewer",
    singleton: false,
    isolation: "read-only",
    toolPolicy: "read-only",
    instructions:
      "仅做独立代码、安全、架构与 UI 准入审查；审查结论只写 findings，不代改实现。",
  },
  {
    role: "integrator",
    tier: "merge-integrator",
    singleton: true,
    isolation: "worktree",
    toolPolicy: "merge-integrator",
    instructions:
      "独占跨切片接线、barrel 导出、CLI bin 与最终变更集对账，不重写业务实现。",
  },
];

const SHARED_DYNAMIC_ROLES: TeamTopology["dynamicRoles"] = [
  {
    pattern: "engineer-*",
    tier: "fast-coder",
    upgradeTiers: ["core-builder", "lead-escalated"],
    isolation: "worktree",
    toolPolicy: "scoped-writer",
    maxInstances: 4,
    instructions:
      "并行执行互斥 S/M 切片（1–2 文件、≤400 行），增量写盘并立刻跑 typecheck 纠偏；复杂阻塞按 upgradeTiers 升档。",
  },
  {
    pattern: "mechanical-*",
    tier: "fast-mechanical",
    upgradeTiers: ["fast-coder"],
    isolation: "worktree",
    toolPolicy: "scoped-writer",
    maxInstances: 2,
    instructions:
      "执行低风险批量机械变更（重命名、格式对齐、模板同步），保持最小 diff；超出机械边界时升档至 fast-coder。",
  },
  {
    pattern: "verifier-*",
    tier: "fast-verifier",
    upgradeTiers: ["agy-verifier", "architect-brain"],
    isolation: "worktree",
    toolPolicy: "test-runner",
    maxInstances: 2,
    instructions:
      "独占测试切片并隔离端口/临时目录；与实现并行编写契约测试，落地后并发执行；遇疑难失败按 upgradeTiers 升档。",
  },
  {
    pattern: "debugger",
    tier: "fast-verifier",
    upgradeTiers: ["agy-verifier", "architect-brain"],
    isolation: "worktree",
    toolPolicy: "scoped-writer",
    maxInstances: 1,
    instructions:
      "承接同类失败满 2 次的根因定位；保留最小复现与原始日志，修复后跑回归；两轮未果按 upgradeTiers 升档。",
  },
  {
    pattern: "researcher-*",
    tier: "fast-researcher",
    upgradeTiers: ["hetero-reviewer", "architect-brain"],
    isolation: "read-only",
    toolPolicy: "read-only",
    maxInstances: 3,
    instructions:
      "只读测绘代码库、核验依赖与文档，交出带引用的证据摘要；需跨视角综合判断时按 upgradeTiers 升档。",
  },
  {
    pattern: "principal",
    tier: "security-principal",
    upgradeTiers: [],
    isolation: "read-only",
    toolPolicy: "read-only",
    maxInstances: 1,
    instructions: "仅在安全威胁、分布式/不可逆架构或技术死锁升级时介入仲裁。",
  },
  {
    pattern: "windows-ui-tester-*",
    tier: "windows-ui-tester",
    upgradeTiers: [],
    isolation: "remote-env",
    toolPolicy: "test-runner",
    maxInstances: 1,
    instructions:
      "仅负责 Windows 用户界面交互实测、状态校验与截图/日志取证（artifact-bundle 验收），严禁修改业务源码、参与架构设计或代码审查。",
  },
  {
    pattern: "re-mapper-*",
    tier: "re-mapper",
    upgradeTiers: ["architect-brain", "security-principal"],
    isolation: "read-only",
    toolPolicy: "read-only",
    maxInstances: 2,
    instructions:
      "只读逆向测绘大型模块、调用链与历史兼容约束，产出结构化映射报告；涉及架构或安全边界判定时按 upgradeTiers 升档。",
  },
];

/**
 * `mixed-team` — the default dual-runtime team: fast DeepSeek implementation
 * tiers paired with Antigravity architecture, core building and review tiers.
 */
export const DEFAULT_MIXED_TEAM: TeamTopology = TeamTopologySchema.parse({
  version: 1,
  name: "mixed-team",
  description:
    "混合运行时逻辑团队：DeepSeek 快速实现 + Antigravity 架构/主程/验证/审查",
  defaultMode: "contract",
  defaultGate: "brief-confirm",
  language: "zh",
  orchestratorTier: FOLLOW_SESSION_TIER,
  maxActiveMembers: 10,
  tiers: SHARED_TIERS,
  anchors: SHARED_ANCHORS,
  dynamicRoles: SHARED_DYNAMIC_ROLES,
});

/**
 * `agy-team` — the Antigravity-only logical preset. It uses the same frozen
 * contract-engineering roles and tier names so a host can bind every tier to
 * AGY providers without editing the team structure.
 */
export const DEFAULT_AGY_TEAM: TeamTopology = TeamTopologySchema.parse({
  version: 1,
  name: "agy-team",
  description:
    "Antigravity 栈逻辑团队：全 AGY 档位、独立验证与契约驱动工程",
  defaultMode: "contract",
  defaultGate: "brief-confirm",
  language: "zh",
  orchestratorTier: FOLLOW_SESSION_TIER,
  maxActiveMembers: 10,
  tiers: SHARED_TIERS,
  anchors: SHARED_ANCHORS,
  dynamicRoles: SHARED_DYNAMIC_ROLES,
});

export const DEFAULT_LOGICAL_TEAMS: TeamTopology[] = [
  DEFAULT_MIXED_TEAM,
  DEFAULT_AGY_TEAM,
];

export const DEFAULT_LOGICAL_TEAMS_SETTINGS: LogicalTeamsSettings = {
  teams: DEFAULT_LOGICAL_TEAMS,
};

// ---------------------------------------------------------------------------
// Built-in host route profile
// ---------------------------------------------------------------------------

const DEFAULT_ROUTE_PROFILE_INPUT = {
  version: 1 as const,
  hosts: {
    local: {
      role: "coordinator" as const,
      capabilities: ["linux"],
    },
  },
  toolPolicies: {
    "read-only": {
      allowWrite: false,
      enforceTaskInScope: false,
      allowShell: ["git-read", "rg", "ls"],
      allowNetwork: false,
    },
    "doc-writer": {
      allowWrite: true,
      writeGlobs: ["docs/**", "*.md"],
      enforceTaskInScope: false,
      allowShell: ["git-read"],
      allowNetwork: false,
    },
    "scoped-writer": {
      allowWrite: true,
      enforceTaskInScope: true,
      allowShell: ["build", "test", "git-read"],
      allowNetwork: false,
    },
    "test-runner": {
      allowWrite: true,
      enforceTaskInScope: true,
      allowShell: ["test", "build", "browser"],
      allowNetwork: false,
    },
    "merge-integrator": {
      allowWrite: true,
      enforceTaskInScope: false,
      allowShell: ["git-merge", "build", "test"],
      allowNetwork: false,
    },
  },
  tiers: {
    "planner-fast": {
      primary: {
        provider: "deepseek-harness-native",
        model: "byr/deepseek-v4.1-flash-fast",
        reasoningEffort: "high",
      },
      fallback: [
        {
          on: ["RATE_LIMIT", "QUOTA", "TIMEOUT"],
          provider: "antigravity",
          model: "gemini-4-neon",
          reasoningEffort: "high",
        },
      ],
    },
    "architect-brain": {
      primary: {
        provider: "antigravity",
        model: "gemini-4-neon",
        reasoningEffort: "high",
      },
      fallback: [
        {
          on: ["QUOTA", "RATE_LIMIT"],
          provider: "antigravity",
          model: "claude-sonnet-5-5",
          reasoningEffort: "medium",
        },
      ],
    },
    "core-builder": {
      primary: {
        provider: "antigravity",
        model: "gemini-helium",
        reasoningEffort: "high",
      },
      fallback: [
        {
          on: ["QUOTA", "RATE_LIMIT"],
          provider: "deepseek-harness-native",
          model: "byr/deepseek-v4.1-flash-fast",
          reasoningEffort: "high",
        },
      ],
    },
    "fast-coder": {
      primary: {
        provider: "deepseek-harness-native",
        model: "byr/deepseek-flash-lb",
        reasoningEffort: "high",
      },
      fallback: [
        {
          on: ["RATE_LIMIT", "QUOTA", "TIMEOUT"],
          provider: "deepseek-harness-native",
          model: "byr/deepseek-v4.1-flash",
          reasoningEffort: "high",
        },
        {
          on: ["SERVER", "AUTH"],
          provider: "antigravity",
          model: "gemini-helium",
          reasoningEffort: "medium",
        },
      ],
      maxConcurrency: 4,
    },
    "security-principal": {
      primary: {
        provider: "antigravity",
        model: "gemini-4-carbon",
        reasoningEffort: "high",
      },
      fallback: [
        {
          on: ["QUOTA", "RATE_LIMIT"],
          provider: "antigravity",
          model: "gemini-4-neon",
          reasoningEffort: "high",
        },
      ],
    },
    "hetero-reviewer": {
      primary: {
        provider: "antigravity",
        model: "claude-sonnet-5-5",
        reasoningEffort: "high",
      },
      fallback: [
        {
          on: ["QUOTA", "RATE_LIMIT", "TIMEOUT"],
          provider: "antigravity",
          model: "gemini-4-neon",
          reasoningEffort: "high",
        },
      ],
    },
    "fast-verifier": {
      primary: {
        provider: "deepseek-harness-native",
        model: "byr/deepseek-v4.1-flash",
        reasoningEffort: "high",
      },
      fallback: [
        {
          on: ["RATE_LIMIT", "QUOTA", "TIMEOUT"],
          provider: "antigravity",
          model: "gemini-helium",
          reasoningEffort: "medium",
        },
      ],
    },
    "fast-researcher": {
      primary: {
        provider: "deepseek-harness-native",
        model: "byr/deepseek-v4.1-flash-fast",
        reasoningEffort: "medium",
      },
      fallback: [
        {
          on: ["RATE_LIMIT", "QUOTA", "TIMEOUT"],
          provider: "antigravity",
          model: "gemini-helium",
          reasoningEffort: "medium",
        },
      ],
      maxConcurrency: 3,
    },
    "merge-integrator": {
      primary: {
        provider: "deepseek-harness-native",
        model: "byr/deepseek-v4.1-flash-fast",
        reasoningEffort: "high",
      },
      fallback: [
        {
          on: ["RATE_LIMIT", "QUOTA", "TIMEOUT"],
          provider: "antigravity",
          model: "gemini-helium",
          reasoningEffort: "high",
        },
      ],
      maxConcurrency: 1,
    },
    "agy-verifier": {
      primary: {
        provider: "antigravity",
        model: "gemini-helium",
        reasoningEffort: "high",
      },
      fallback: [
        {
          on: ["QUOTA", "RATE_LIMIT"],
          provider: "antigravity",
          model: "gemini-4-neon",
          reasoningEffort: "high",
        },
      ],
    },
    "lead-escalated": {
      primary: {
        provider: "antigravity",
        model: "gemini-4-carbon",
        reasoningEffort: "high",
      },
      fallback: [
        {
          on: ["QUOTA", "RATE_LIMIT"],
          provider: "antigravity",
          model: "gemini-4-neon",
          reasoningEffort: "high",
        },
      ],
    },
  },
};

/**
 * Built-in route profile derived from the PLAN.md example. Every role tool
 * policy referenced by the built-in team templates is present here.
 */
export const DEFAULT_HOST_ROUTE_PROFILE: HostRouteProfile =
  HostRouteProfileSchema.parse(DEFAULT_ROUTE_PROFILE_INPUT);

export const DEFAULT_HOST_ROUTES_SETTINGS: HostRoutesSettings =
  DEFAULT_HOST_ROUTE_PROFILE;

export interface CatalogProviderLike {
  readonly hostId?: string;
  readonly provider: string;
  readonly ready: boolean;
  readonly models: ReadonlyArray<{ readonly id: string; readonly label?: string }>;
}

export interface CatalogHostLike {
  readonly hostId: string;
  readonly online?: boolean;
  readonly os?: "linux" | "macos" | "windows" | "unknown";
  readonly capabilities?: ReadonlyArray<string>;
  readonly providers?: ReadonlyArray<CatalogProviderLike>;
}

function findReadyProvider(
  providers: ReadonlyArray<CatalogProviderLike>,
  providerId: string,
): CatalogProviderLike | undefined {
  return providers.find((entry) => entry.ready && entry.provider === providerId);
}

function isEndpointAvailable(
  providers: ReadonlyArray<CatalogProviderLike>,
  endpoint: { readonly provider: string; readonly model: string },
): boolean {
  const entry = findReadyProvider(providers, endpoint.provider);
  if (!entry || !endpoint.model) return false;
  return (
    entry.models.length === 0 ||
    entry.models.some((model) => model.id === endpoint.model)
  );
}

function adaptEndpointToProvider(
  entry: CatalogProviderLike,
  preferredModel: string,
  reasoningEffort?: RouteEndpoint["reasoningEffort"],
): RouteEndpoint {
  const hasModel =
    preferredModel.length > 0 &&
    (entry.models.length === 0 ||
      entry.models.some((model) => model.id === preferredModel));
  const model = hasModel
    ? preferredModel
    : entry.models[0]?.id ?? preferredModel;
  return {
    provider: entry.provider,
    model,
    ...(hasModel && reasoningEffort ? { reasoningEffort } : {}),
  };
}

/** Combine flat `listHosts()` and `listProviders()` results for `adaptDefaultRouteProfileToHosts`. */
export function mergeCatalogHostsWithProviders(
  hosts: ReadonlyArray<{
    readonly hostId: string;
    readonly online?: boolean;
    readonly os?: "linux" | "macos" | "windows" | "unknown";
    readonly capabilities?: ReadonlyArray<string>;
  }>,
  providers: ReadonlyArray<CatalogProviderLike>,
): CatalogHostLike[] {
  const byHost = new Map<string, CatalogProviderLike[]>();
  for (const provider of providers) {
    const hostId = provider.hostId ?? "local";
    const bucket = byHost.get(hostId);
    if (bucket) bucket.push(provider);
    else byHost.set(hostId, [provider]);
  }
  return hosts.map((host) => ({
    hostId: host.hostId,
    ...(host.online !== undefined ? { online: host.online } : {}),
    ...(host.os !== undefined ? { os: host.os } : {}),
    ...(host.capabilities !== undefined ? { capabilities: host.capabilities } : {}),
    providers: byHost.get(host.hostId) ?? [],
  }));
}

/**
 * Pure helper adapting a built-in default `HostRouteProfile` to the ready
 * providers/models reported by each target host. Must ONLY be applied when no
 * user-customized routes file/settings exist; user-saved profiles must remain
 * unmodified so validation surfaces explicit errors.
 */
export function adaptDefaultRouteProfileToHosts(
  defaultProfile: HostRouteProfile,
  catalogHosts: ReadonlyArray<CatalogHostLike>,
): HostRouteProfile {
  if (catalogHosts.length === 0) return defaultProfile;

  const hostMap = new Map<string, CatalogHostLike>();
  for (const host of catalogHosts) {
    hostMap.set(host.hostId, host);
  }

  let changed = false;
  let hostsChanged = false;
  const nextHosts: NonNullable<HostRouteProfile["hosts"]> = {
    ...(defaultProfile.hosts ?? {}),
  };
  for (const [hostId, hostPolicy] of Object.entries(nextHosts)) {
    const hostInfo = hostMap.get(hostId);
    if (!hostInfo) continue;
    const isHardcodedLinux =
      hostPolicy.capabilities.length === 1 &&
      hostPolicy.capabilities[0] === "linux";
    if (!isHardcodedLinux) continue;
    const nextCaps =
      hostInfo.capabilities && hostInfo.capabilities.length > 0
        ? [...hostInfo.capabilities]
        : hostInfo.os && hostInfo.os !== "unknown"
          ? [hostInfo.os]
          : null;
    if (!nextCaps) continue;
    const capsChanged =
      nextCaps.length !== hostPolicy.capabilities.length ||
      nextCaps.some((cap, idx) => cap !== hostPolicy.capabilities[idx]);
    if (capsChanged) {
      nextHosts[hostId] = {
        ...hostPolicy,
        capabilities: nextCaps,
      };
      hostsChanged = true;
      changed = true;
    }
  }

  const nextTiers: HostRouteProfile["tiers"] = {};

  for (const [tierKey, route] of Object.entries(defaultProfile.tiers)) {
    const hostInfo = hostMap.get(route.host);
    const readyProviders = (hostInfo?.providers ?? []).filter(
      (entry) => entry.ready,
    );

    if (!hostInfo || readyProviders.length === 0) {
      nextTiers[tierKey] = route;
      continue;
    }

    const defaultReady =
      readyProviders.find((entry) => entry.models.length > 0) ??
      readyProviders[0]!;

    let nextPrimary = route.primary;
    let primaryChanged = false;

    if (!isEndpointAvailable(readyProviders, route.primary)) {
      const sameProvider = findReadyProvider(
        readyProviders,
        route.primary.provider,
      );
      if (sameProvider) {
        const sameProviderFallback = route.fallback.find(
          (fb) =>
            fb.provider === sameProvider.provider &&
            isEndpointAvailable(readyProviders, fb),
        );
        if (sameProviderFallback) {
          nextPrimary = {
            provider: sameProviderFallback.provider,
            model: sameProviderFallback.model,
            ...(sameProviderFallback.reasoningEffort
              ? { reasoningEffort: sameProviderFallback.reasoningEffort }
              : {}),
          };
          primaryChanged = true;
        } else {
          const adapted = adaptEndpointToProvider(
            sameProvider,
            route.primary.model,
            route.primary.reasoningEffort,
          );
          if (adapted.model) {
            nextPrimary = adapted;
            primaryChanged = true;
          }
        }
      } else {
        const usableFallback = route.fallback.find((fb) =>
          isEndpointAvailable(readyProviders, fb),
        );
        if (usableFallback) {
          nextPrimary = {
            provider: usableFallback.provider,
            model: usableFallback.model,
            ...(usableFallback.reasoningEffort
              ? { reasoningEffort: usableFallback.reasoningEffort }
              : {}),
          };
          primaryChanged = true;
        } else {
          const providerFallback = route.fallback.find(
            (fb) => findReadyProvider(readyProviders, fb.provider) !== undefined,
          );
          if (providerFallback) {
            const matchedProvider = findReadyProvider(
              readyProviders,
              providerFallback.provider,
            )!;
            nextPrimary = adaptEndpointToProvider(
              matchedProvider,
              providerFallback.model,
              providerFallback.reasoningEffort,
            );
            primaryChanged = true;
          } else {
            nextPrimary = {
              provider: defaultReady.provider,
              model: defaultReady.models[0]?.id ?? route.primary.model,
              ...(route.primary.reasoningEffort
                ? { reasoningEffort: route.primary.reasoningEffort }
                : {}),
            };
            primaryChanged = true;
          }
        }
      }
    }

    const nextFallback = route.fallback.filter((fb) => {
      if (!isEndpointAvailable(readyProviders, fb)) return false;
      if (
        fb.provider === nextPrimary.provider &&
        fb.model === nextPrimary.model
      ) {
        return false;
      }
      return true;
    });

    const fallbackChanged =
      nextFallback.length !== route.fallback.length ||
      nextFallback.some((fb, index) => fb !== route.fallback[index]);

    const nextOs =
      hostInfo.os && hostInfo.os !== "unknown" && hostInfo.os !== route.os
        ? hostInfo.os
        : route.os;
    const osChanged = nextOs !== route.os;

    if (primaryChanged || fallbackChanged || osChanged) {
      changed = true;
      nextTiers[tierKey] = {
        ...route,
        os: nextOs,
        primary: nextPrimary,
        fallback: nextFallback,
      };
    } else {
      nextTiers[tierKey] = route;
    }
  }

  if (!changed) return defaultProfile;
  return {
    ...defaultProfile,
    ...(hostsChanged ? { hosts: nextHosts } : {}),
    tiers: nextTiers,
  };
}
