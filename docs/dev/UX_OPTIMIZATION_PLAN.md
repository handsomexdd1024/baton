# Baton v1.1 统一路线与 UX 优化方案（UX Optimization Plan）

> **文档状态**：`FINALIZED DESIGN`（Carbon 对 Baton v1.1 三大议题的最终架构与交互裁决已融合并经用户确认；基线 `0d645db` / tag `v1.0.0`，未改动任何生产或测试代码）
> **四份定稿文档互链**：
> - [USER_INTERACTION_CASES.md](./USER_INTERACTION_CASES.md)（UC-01 ～ UC-50 实测基线与优先修复建议）
> - [RFC_L1_L2_INPLACE_MODES.md](./RFC_L1_L2_INPLACE_MODES.md)（**Wave 1**：L1/L2 回归主工作区就地共驾、Worktree/MergeQueue 收归 L3、`inScope` 路径锁、`VerifyMutex` 与差集归因）
> - [RFC_STALL_TRIAGE_SIDECAR.md](./RFC_STALL_TRIAGE_SIDECAR.md)（**Wave 2**：阶段感知基线、Layer 1 确定性遥测漏斗 + Layer 2 无状态 `T_-90s`/`T_now` 双切片侧车）
> - [UX_OPTIMIZATION_PLAN.md](./UX_OPTIMIZATION_PLAN.md)（本文：**Wave 3** UI 打磨三切片与全仓验收基线）

## Baton v1.1 统一三波落地总览

| 波次 | 主题 | 核心交付文档 / 范围 | 关键里程碑与依赖 |
| :---: | :--- | :--- | :--- |
| **Wave 1** | **内核就地共驾与轻量防撞** | [RFC_L1_L2_INPLACE_MODES.md](./RFC_L1_L2_INPLACE_MODES.md) | `MODE_POLICY_TABLE` L1/L2 重划（L1 `maxActiveTasks:4`/`allowSharedNotes:true`/`maxConcurrentWriters:1`；L2 `allowWorktree:false`/`autoEscalateConcurrentWritersToWorktree:false`/`allowMergeQueue:false`/`maxConcurrentWriters:3`）、模板隔离静默 clamp + 显式传 `worktree` 报 `ERR_TIER_LIMIT`、调度 `inScope` 路径锁、每仓 `VerifyMutex` + `issueLease` `(path, sha256)` 差集归因、近 60s 热文件提示与禁破坏性 git 命令 |
| **Wave 2** | **停滞判定漏斗与双切片侧车** | [RFC_STALL_TRIAGE_SIDECAR.md](./RFC_STALL_TRIAGE_SIDECAR.md) | 阶段感知活性基线（探索型 6–8min 不考核 `dirtyBytes>0`）+ Layer 1 确定性遥测漏斗（近 120s >=2 新目标只读放行、`activeTurn=false>15s` 与 streaming/usage 无增量 `>120s` Fast-Fail）+ Layer 2 灰区无状态侧车（`15s`/`maxOutputTokens:256`/`~3,000` 字 `T_-90s`/`T_now` 双切片/5 枚举含 `overthinking_no_write`/Quiet Grace `triageGraceUsed`/红线 8m & 12–15m） |
| **Wave 3** | **UI 打磨（三切片并行）** | 本文（§2–§5） | 在 Wave 0 共享基座与单测剥离（`Slice-0A/0B`）之上，并行交付 ① `MembersView` + 动态 `DeliverView` + 三向联动；② `RunPill` 严格 4 行速览 Popover（`280–320px`、`<=220px`）；③ `TeamsScreen` 概览瘦身（`<=240px` 名片卡）+ 右上角常驻 `[✨ AI 定制]` 全局抽屉 + `>=840px` Master-Detail 双栏 |

> **历史证据来源**：
> 1. `docs/dev/USER_INTERACTION_CASES.md`（UC-01 ～ UC-50，Vitest `41/41` 文件 `515/515` 用例全绿；隔离 Paseo `0.23.0` Mobile Web Playwright E2E Light & Dark `390×844`：`26 passed / 2 skipped / 0 failed`）
> 2. 共享笔记 `note:ux-verification-findings`、`note:user-ux-pain-points` 与 `note:carbon-v1-1-rulings`（Carbon 最终裁决，用户已确认）
> 3. 对 `packages/paseo-plugin/**`、`packages/protocol/src/{run,task,team}.ts`、`packages/isolation/src/verifier.ts`、`packages/server/src/{engine-dispatch,tool-router-captain}.ts` 及 `e2e/mobile-web/**` 的只读源码核验

---

## 0. 执行摘要与用户拍板勾选表

Baton v1.0.0 在内核可靠性（零信任 `KernelVerifier`、血缘 Worktree、星型 `CaptainOutbox`）与 5 合 1 指挥舱骨架上已打牢基础，但结合 **50 条用户级实证用例**、**用户亲测的 4 项核心痛点** 以及 **独立源码深读新发现的 5 处隐蔽交互漏洞**（含 `TeamsScreen` 无确认清空并 500ms 自动覆盖、`TasksView` 托管错误横幅永久无法关闭、`Activity` Tab 徽章与内部 Errors 计数不一致、`RunsScreen` 选中详情在底部无滚动反馈、以及 `ui-kit.tsx` 移动端按钮高度反向小于桌面端），当前存在以下值得立刻打磨的高杠杆体验项：

### 供用户直接勾选拍板的清单

| 勾选 | 编号 | 级别 | 标题 | 来源 | 建议波次 |
| :---: | :--- | :---: | :--- | :--- | :---: |
| `[x]` | **UX-P0-01** | **P0** | 高危不可逆操作补齐二次确认 Modal（`RunsScreen` Close/GC、`TeamsScreen` Reset/Remove、`TasksView` 活跃 Cancel） | UC-18 + 源码审计 | Wave 0/1/2 |
| `[x]` | **UX-P0-02** | **P0** | `TasksView` 补齐 `KernelVerifier` 实际验证输出展开（命令退出码/stdout/stderr/越界路径/审查发现，**零协议改动**） | UC-22 | Wave 0/1 |
| `[x]` | **UX-P0-03** | **P0** | **聊天框上方 `RunPill` 恢复并重构轻量「速览（Quick Peek）」Popover**（先速览、再按需展开指挥舱） | **用户重点 #2** + UC-17 | Wave 1 |
| `[x]` | **UX-P0-04** | **P0** | 指挥舱补齐活跃 Run 控制入口（暂停/恢复/关闭）+ 修复 `TasksView` 托管错误横幅无法关闭的 Bug | UC-17 + 源码审计 | Wave 0/1 |
| `[x]` | **UX-P0-05** | **P0** | `DeliverView` 提交前置门禁明确化 + 修复 `Activity` Tab 徽章与 Errors 胶囊计数不一致 | UC-28 + 源码审计 | Wave 0/1 |
| `[x]` | **UX-P1-01** | **P1** | **指挥舱新增按成员分组的「成员（Members）」Tab**（活跃/挂靠任务成员置顶，展示职责/任务/模型/档位/宿主状态） | **用户重点 #1** | Wave 0/1 |
| `[x]` | **UX-P1-02** | **P1** | **`TeamsScreen`「概览（Overview）」去混杂与信息层级重构**（收口 AI 助手、补拓扑健康摘要、拆分语义卡片与危险区） | **用户重点 #3** | Wave 2 |
| `[x]` | **UX-P1-03** | **P1** | **`TeamsScreen`「能力档位（Tiers）」与「角色（Anchors/Dynamic）」宽屏 Master-Detail 双栏布局改造**（兼容窄屏单列） | **用户重点 #4** | Wave 0/2 |
| `[x]` | **UX-P1-04** | **P1** | 修复 5 处 ARIA/UIA 语义错用与交互嵌套（消除读屏噪音与按钮嵌套冲突） | UC-15/30/45 | Wave 1 |
| `[x]` | **UX-P1-05** | **P1** | 纠偏 `ui-kit.tsx` 移动端热区反向缩小缺陷，全端对齐 `>= 44px` 触控热区 | UC-42/44 | Wave 0/2 |
| `[x]` | **UX-P1-06** | **P1** | 补齐 `InboxCard` / `RunPillPopover` / `CaptainToggle` 动态对比度校正 & E2E 提升至 WCAG AA `4.5:1` | UC-34/43 | Wave 1/3 |
| `[x]` | **UX-P2-01** | **P2** | 消除中文模式下 11 个客户端文件的硬编码英文标签与原始状态枚举混排 | UC-06/25 + 源码审计 | Wave 0/1/2 |
| `[x]` | **UX-P2-02** | **P2** | 执行反馈与微交互补齐（`gc-worktrees` 可见反馈、`RunsScreen` 选中高亮与滚至详情、日志/笔记/Brief 文本 `selectable`） | UC-04 + 源码审计 | Wave 0/1/2 |
| `[ ]` | **UX-P2-03** | **P2** | 次要流转打磨（`confirm_brief` 双入口去重、历史关闭 Run 卡片可点击跳转、`approveTaskPlan` 精确匹配 `kind === "plan"`） | UC-16 + 源码审计 | Wave 0/1 |
| `[x]` | **UX-P2-04** | **P2** | 自动化覆盖补齐（新增 `zh-CN` E2E、新增 UC-51～UC-56、补齐关键交互路径 Vitest & Playwright 回归） | UC-05..50 缺口 | Wave 3 |

---

## 1. 用户级用例验证总览与真实覆盖矩阵

### 1.1 实测基线汇总（基线 `0d645db`）

| 验证维度 | 命令 / 环境 | 实测结果 | 备注 |
| :--- | :--- | :---: | :--- |
| 构建与类型门禁 | `pnpm build` / `pnpm typecheck` | **PASS**（5/5 包） | `@baton/{protocol,core,isolation,server,paseo-plugin}` |
| 跨界与国际化静态门禁 | `pnpm lint:paseo-dom` / `pnpm lint:ui-i18n` | **PASS**（0 violations） | 覆盖 22 个客户端文件；注意 `lint:ui-i18n` 仅拦截硬编码中文，不拦截中文模式下泄露的硬编码英文 |
| 单元与集成测试 | `pnpm test`（Vitest） | **PASS**（41/41 文件，515/515 用例） | 含纯状态机、真实 Git Worktree 与 React 树渲染单测 |
| Mobile Web E2E | `pnpm test:e2e-mobile`（Paseo `0.23.0`，`390×844` Light & Dark） | **PASS**（26 passed / 2 skipped / 0 failed） | 2 个 skip 均为隔离 HOME 无 Provider/Model 凭据导致的宿主门控（`ComposerItem`/`RunPill`/`InboxCard`） |

### 1.2 UC-01 ～ UC-50 真实覆盖与摩擦分类矩阵

| 分类 | 数量 | 占比 | 对应 UC 清单 | 核心特征与处理去向 |
| :--- | :---: | :---: | :--- | :--- |
| **完全通过（Vitest + 真机 Mobile Web E2E 双闭环）** | **9** | 18.0% | UC-01, UC-02, UC-08, UC-19, UC-24, UC-26, UC-29, UC-31, UC-46 | 核心审批、窄屏堆叠、零横向溢出、L1 禁用、任务-动态联动已扎实稳固，后续仅防回归 |
| **仅单测通过 / 真机 E2E 仅局部覆盖（`PARTIAL`）** | **25** | 50.0% | **宿主无凭据阻塞（5）**：UC-05, UC-09, UC-10, UC-35, UC-49<br>**仅单测/缺完整 E2E 断言（20）**：UC-11, UC-12, UC-14, UC-16, UC-20, UC-21, UC-23, UC-27, UC-32, UC-33, UC-36, UC-37, UC-38, UC-39, UC-40, UC-41, UC-43, UC-47, UC-48, UC-50 | 5 项受限于隔离 Paseo 守护进程无外部 LLM 凭据（见第 4 节 Non-Goals）；其余 20 项中高频路径在 Wave 3 补齐 E2E |
| **真实交互摩擦项（`FRICTION`）** | **14** | 28.0% | **高危/功能级（3）**：UC-18（无确认 Close/GC）、UC-28（脏树/冲突仍可点 Deliver）、UC-04（GC 无反馈）<br>**无障碍与对比度（4）**：UC-15, UC-30, UC-34, UC-45<br>**移动端热区（2）**：UC-42, UC-44<br>**文案混排（2）**：UC-06, UC-25<br>**次要/宿主限制（3）**：UC-03（顶栏按钮无 testID）、UC-07（RNW `aria-checked`）、UC-13（单角色换绑与桌面 36px 按钮） | 除 2 项宿主底层限制（UC-03 顶栏 testID、UC-07 RNW 属性透传）明确归入 Non-Goals/上游约束外，其余 12 项全部纳入 P0/P1/P2 |
| **用户期望能力空白（`GAP`）** | **2** (+4 用户新增) | 4.0% | **已有文档检出（2）**：UC-17（指挥舱缺暂停/关闭控制 + `RunPillPopover` 生产不可达）、UC-22（缺 `KernelVerifier` 输出展开）<br>**用户亲测新增重点（4）**：Members Tab（UP-1）、RunPill 速览 Popover（UP-2）、TeamsScreen 概览重构（UP-3）、TeamsScreen 宽屏分栏（UP-4） | 全部作为本轮 L2 核心交付项，并将在 Wave 3 补充 UC-51 ～ UC-56 |

### 1.3 源码深度审计新增发现（已同步补入 `USER_INTERACTION_CASES.md` §9）

在独立逐行核验 `packages/paseo-plugin/client/**` 与 `server/rpc-handlers.ts` 时，额外检出 **5 处真实高影响交互漏洞**，一并纳入优化清单：

1. **`TeamsScreen` 破坏性操作无确认 + 500ms 自动保存静默覆盖（P0，归入 UX-P0-01）**：`TeamsScreen.tsx:2113-2121`（`Remove team`）、`TeamsScreen.tsx:2732-2741`（团队 `Reset to defaults`）、`TeamsScreen.tsx:3384-3395`（`Remove route`）、`TeamsScreen.tsx:3418-3429`（路由 `Reset to defaults`）均无确认弹窗；结合 500ms 自动保存机制，误触即在半秒后永久覆写 Host Settings。
2. **`TasksView` 托管错误横幅永久不可关闭（P0，归入 UX-P0-04）**：`TasksView.tsx:845` 条件写死 `{!actionError && localError ? (`，但 `useOrchestratorState.ts:1549, 1600, 1626, 1649` 所有操作失败均捕获并写入 `actionError`（不抛给 `localError`），导致 `ERR_NO_UPGRADE_TIER` 等错误横幅缺少关闭按钮、长期滞留顶部。
3. **`Activity` Tab 徽章计数与页内 `Errors` 胶囊计数失同步（P0，归入 UX-P0-05）**：`useOrchestratorState.ts:1365-1367` 仅统计 `logsQuery` 中的 `error`/`warn`，漏计 `event` 级错误（验证失败、合并冲突、租约停滞、审查打回）与 `comm` 丢弃告警，而 `ActivityView.tsx:148-151` 统计全量 `severity === "error" || "warn"`，导致 Tab 徽章显示 `0` 时页内却显示多条错误。
4. **`RunsScreen` 详情面板无视觉定位与自动滚动（P2，归入 UX-P2-02）**：`RunsScreen.tsx:598-745` 点击某条 Run 的 `Details` 后，详情卡片固定追加在全部 Run 列表最底部（`:731`）且当前选中卡片无边框高亮；在 390px 移动端多条 Run 场景下，用户点击 `Details` 后首屏无任何可见变化。
5. **`ui-kit.tsx` 移动端触控热区反向缩小（P1，归入 UX-P1-05）**：`ui-kit.tsx:361`（`TierChip`: `compact ? 28 : 32`）与 `ui-kit.tsx:431`（`ActionButton`: `compact ? 36 : 40`）将移动触屏尺寸设得**比桌面端更小**，与触控人机工程及指挥舱新组件（`compact ? 44 : 36`）完全相反。

---

## 2. 用户亲测 4 项核心痛点专题架构设计

本节针对 `note:user-ux-pain-points` 提出的 4 项用户亲测重点，先给出完整的现状代码锚点、后端数据结构核查结论与推荐交互/组件架构，再于第 3 节并入统一 P0/P1/P2 清单与验收标准。

### 2.1 痛点 #1：指挥舱新增按成员分组的「成员（Members）」Tab（对应 `UX-P1-01`）

#### 现状源码锚点
- `packages/paseo-plugin/shared/ui-contracts.ts:21`：`OrchestratorTabId = "tasks" | "deliver" | "activity"`，无 `"members"`。
- `packages/paseo-plugin/index.client.tsx:50-54, 90-99`：`orchestratorPanelParamsSchema`（`:50-54`）与 `openOrchestratorPanel` 参数类型（`:91`）仅支持 3 个 Tab。
- `packages/paseo-plugin/client/command-center/OrchestratorPanel.tsx:59-88, 250-360`：仅渲染 3 个 Tab 入口及对应视图。
- `packages/paseo-plugin/client/hooks/useOrchestratorState.ts:583-662`：`buildRunSnapshot` 仅汇总 `memberCount` 与 `activeMemberCount`，未向 ViewModel 投影 `run.members` 详情与成员-任务映射。
- `packages/paseo-plugin/client/ui-kit.tsx:251-300`：**已内置** `formatMemberModel`（`:251`）与 `MemberStateNode`（`:276`）原语，但在指挥舱完全未复用。

#### 后端 Snapshot / RPC 字段核查结论（关键）
逐项核查 `packages/protocol/src/run.ts:126-184`、`packages/paseo-plugin/shared/rpc.ts:184-210`、`packages/server/src/engine.ts:1283-1287` 与 `packages/server/src/{engine-dispatch.ts:1209-1210,1949-1950, tool-router-captain.ts:234,266-268,551-556}` 后确认：**落盘指挥舱 `Members` Tab 所需的核心数据已 100% 存在于 `orch.run.detail` 返回的 `RunState` 与 `useOrchestratorState` 已加载的 `teamsQuery.data?.teams` 中，无需修改协议或新增服务端 RPC！**

| 页面需展示信息 | 现有后端字段来源 | 是否需改后端 |
| :--- | :--- | :---: |
| 成员角色名、运行状态（`working`/`idle`/`stalled`/`attention`/`offline`/`retired`） | `run.members[role].role` / `.state` | **否（已有）** |
| 实际使用的模型、Provider、思考档位 | `run.members[role].provider` / `.model` / `.reasoningEffort`（由 `engine-dispatch.ts:1209-1210, 1949-1950` 在派发与升档时写入） | **否（已有）** |
| 能力档位、传输模式、能力降级标记、宿主 ID | `run.members[role].tier` / `.transportMode` / `.degradedCapabilities` / `.agentRef.hostId` | **否（已有）** |
| 宿主显示名、在线态与跨机跳转 `serverId` | `catalogQuery.data.hosts`（`useOrchestratorState.ts:1057` 已加载）+ `resolveServerId` | **否（已有）** |
| 角色职责说明与升档链 | 须按 `const resolvedTopology = run.teamTopology ?? rawTopologies.find((t) => t.name === run.teamName)` 回退解析（已核实 `packages/protocol/src/run.ts:160` 中 `teamTopology: TeamTopologySchema.optional()`，且 `engine.ts:1283-1287` / `tool-router-captain.ts:266-268` 证实使用全局默认团队创建的 Run 上 `run.teamTopology` 可能为 `undefined`，而 `teamsQuery` 已由 `useOrchestratorState` 加载）；随后读取 `resolvedTopology.anchors[].instructions` / `dynamicRoles[].instructions`（按 `pattern` 匹配）+ `tiers[tier].summary` + `dynamicRoles[].upgradeTiers` | **否（已有）** |
| 成员名下进行中 / 待办 / 暂挂 / 异常 / 已完成任务 | 遍历 `Object.values(run.tasks).filter(t => t.role === role)`，并关联 `run.leases[t.activeAttemptId]` 获取 `worktreePath`/`branchName`/`leaseEpoch`/`lastActivityAt` | **否（已有）** |
| 路由曾触发的 Fallback 历史提示 | 遍历 `detailQuery.data.events` 中的 `route.fallback` 事件按 `role` 聚合最近一次降级记录 | **否（已有）** |
| Captain 自身模型/状态展示（置顶卡片） | `run.captainRef` + `resolvedTopology?.orchestratorTier` + `workspaceTeamQuery.data?.config?.profile` + `run.captainWakePaused` | **否（已有）** |

#### 推荐数据结构与交互组件设计
1. **ViewModel 扩展（`shared/ui-contracts.ts`）**：
   - `OrchestratorTabId = "tasks" | "members" | "deliver" | "activity"`；
   - 新增 `MemberCardItem`：
     ```ts
     export interface MemberTaskBrief {
       readonly id: string;
       readonly title: string;
       readonly status: TaskStatus;
       readonly kind: TaskKind;
       readonly stalled: boolean;
     }
     export interface MemberCardItem {
       readonly role: string;
       readonly tier: string;
       readonly tierSummary: string;
       readonly roleInstructionsHeadline: string;
       readonly state: MemberState;
       readonly provider?: string;
       readonly model?: string;
       readonly reasoningEffort?: string;
       readonly hostId: string;
       readonly hostLabel: string;
       readonly hostOnline?: boolean;
       readonly transportMode: TransportMode;
       readonly agentId: string;
       readonly degradedCapabilities: ReadonlyArray<string>;
       readonly lastFallbackNote?: string;
       readonly activeTasks: ReadonlyArray<MemberTaskBrief>;   // doing / waiting_dependency
       readonly pendingTasks: ReadonlyArray<MemberTaskBrief>;  // todo / pending / failed / escalated
       readonly completedTaskCount: number;
       readonly lastSeenAt: number;
       readonly hasOpenTasks: boolean;
       readonly isRetired: boolean;
     }
     ```
   - `OrchestratorPanelViewModel` 新增可选字段 `memberGroups?: { active: MemberCardItem[]; retired: MemberCardItem[] }`，`badges` 新增可选 `membersAttentionCount?: number`（在 Wave 0 保持可选以兼容 `command-center-skeleton.test.ts:308-338` 的 `makeViewModel`，避免破坏 Wave 0 `typecheck`；仅在有 `stalled`/`offline`/`attention` 成员时高亮红/黄点，避免 4 Tab 徽章过噪）。
2. **Carbon 裁决收敛：动态 `DeliverView` 显隐与 `MembersView` 三向联动**：
   - **动态 Tab 栏（对齐 [RFC_L1_L2_INPLACE_MODES.md](./RFC_L1_L2_INPLACE_MODES.md) §4）**：
     - 仅当 `modePolicy.allowMergeQueue === true`（L3）或 Run 实际存在 `integrationBranch` / 非空 `mergeQueue` 时显示「交付」Tab。
     - **L1 / L2 仅渲染 3 Tab**：`任务 / 成员 / 动态`（`Tasks / Team / Feed`）。
     - **L3 渲染 4 Tab**：`任务 / 成员 / 交付 / 动态`（`Tasks / Team / Merge / Feed`）。
     - 窄屏 **`< 420px`** 隐藏 Tab 图标、仅保留紧凑单数字角标，确保零横向溢出。
   - **分组与排序规则**：
     - **顶部主组「在编 + 持单兜底成员」**：包含所有 `state !== "retired"` 的成员，**以及** `state === "retired"` 但仍有未终结任务的持单兜底成员（打上警告标）；排序优先级严格按：**按需关注（`stalled`/`offline`/`attention`） → 执行中（`working`） → 暂挂 → 热备（`idle`）**；
     - **底部默认折叠区「已完成归档 (N)」**（`orch-members-retired-toggle`）：收纳纯历史已退役且无挂靠未完成任务的成员，保持首屏清爽。
   - **紧凑 3 行成员卡（`MembersView.tsx`，纯 RN）**：
     - **第 1 行**：成员身份（`role`）+ 档位徽章（`tier`）+ 运行状态（`MemberStateNode`）；
     - **第 2 行**：`provider/model · effort` + 职责简述 + 升档/备用标（含 Fallback 提示）；
     - **第 3 行（快捷动作条）**：`[↪ 任务]` + `[打开会话]` + `[看他任务 (N)]` + `[升档]`（均为 `>= 44px` 热区）。
   - **双向联动**：从成员卡点击 `[↪ 任务]` / `[看他任务 (N)]` 跳转 `TasksView` 聚焦对应任务；反向支持从 **任务卡角色徽标** 一键跳转至 `MembersView` 并高亮对应成员卡。

---

### 2.2 痛点 #2：聊天输入框上方 `RunPill` 恢复并重构轻量「速览（Quick Peek）」Popover（对应 `UX-P0-03`）

#### 现状源码锚点
- `packages/paseo-plugin/index.client.tsx:314-323`：`createRunPill` 始终注入 `openOrchestratorPanel`。
- `packages/paseo-plugin/client/chrome/RunPill.tsx:335-341, 403-416`：`RunPillView` 的 `handlePress`（`:403-416`）与待命态 `handleStandbyPress`（`:335-341`）只要 `actions?.openOrchestratorPanel` 存在便直接展开右侧 `OrchestratorPanel` 并 `return`，完全跳过 `openPopover(popoverComponent)`！
- `packages/paseo-plugin/client/chrome/RunPill.tsx:394`：调用 `resolveRunPillTargetTab(run)` 时未传 `detail`，导致其永远不会直接跳到 `"deliver"` Tab（即使存在合并冲突或已就绪待交付）。
- `packages/paseo-plugin/client/chrome/RunPill.tsx:792-1409`：现有 `RunPillPopover` 实际处于“被旁路”状态，且内部把低频的模式切换（4 按钮）与合并策略（2 按钮）堆在顶部、缺少活跃成员列表与按 Tab 跳转能力，同时存在 3 处未走对比度算法的原色文本（`RunPill.tsx:1039, 1241, 1301`）。

#### 推荐交互与组件设计
1. **点击行为反转（恢复速览优先）**：
   - 活跃/暂停/待审/已关闭 Run 状态下点击 `orch-run-status-pill`：**默认调用 `openPopover(popoverComponent)` 弹出轻量速览 Popover**（宽屏锚定在胶囊上方，390px 窄屏由 Paseo 宿主自动承接为底部 Sheet），不强行挤占或展开右侧面板；
   - 待命态 `orch-captain-standby-pill` 保持单步直观提示（可打开极简待命速览或直达向导，建议同样走 Popover 或保留一键直达向导，避免两步冗余——**建议：有 Run 时走速览 Popover，纯待命态无进度可看时保留直达向导或极简确认，方案默认仅对有 Run 态走速览 Popover**）。
2. **Carbon 裁决收敛：严格 4 行速览 Popover（宽 `280–320px`、高 `<= 220px`、零滚动、零表单）**：
   - Popover 只承担「一瞥状态 + 原地救急 + 定向跳转」职责，彻底移除模式切换与合并策略等表单控件（移回指挥舱/Teams 配置）：
     - **Row 1**：Run 标题 + 档位徽章（L1/L2/L3）+ 状态圆点；
     - **Row 2**：紧凑进度条 + 计数（`done/total`）+ 最多 **2 枚**活跃角色胶囊；
     - **Row 3（条件阻塞槽）**：健康推进时**整行隐藏**（不占位）；仅当存在审批/停滞/冲突/待交付时显示 1 行摘要及最多 **1 个**原地救急按钮；
     - **Row 4（底栏双入口）**：`[去 Captain 对话]`（当前已在该 Captain 会话内时自动隐藏）+ `[打开指挥舱 →]`（复用 `resolveRunPillTargetTab(run, detailContext)` 按阻塞上下文直跳对应 Tab：`tasks` / `members` / `deliver` / `activity`）。
3. **测试契约同步（已校准 R2 行号）**：在 Wave 0（`Slice-0A`）先将 `packages/paseo-plugin/test/tasks-view.test.ts:1112-1650`（含 `:1288-1296`）与 `packages/paseo-plugin/test/contracts.test.ts:1075-1156, 2419-2578`（含 `:2472-2476`）、`:2696-2721`、`:2743-2756`、`:5227-5300` 的 RunPill / Popover / CaptainToggle 渲染测试统一剥离至独立 `packages/paseo-plugin/test/run-pill.test.ts`；随后在 Wave 1（`Slice-1D`）同步更新：① 默认点击断言（原 `tasks-view.test.ts:1288-1296`、`contracts.test.ts:2472-2476`、`contracts.test.ts:2696-2721`、`contracts.test.ts:2743-2756`，改为断言默认触发 `openPopover`，再在 Popover 内点击 CTA 触发 `openOrchestratorPanel`）；② 4 行零表单零滚动 Popover 断言（替换原 `contracts.test.ts:5227-5300` 中的 mode/merge 切换断言）；③ Popover `280–320px` 宽 / `<= 220px` 高约束断言（原 `contracts.test.ts:1135-1155`）。

---

### 2.3 痛点 #3：`TeamsScreen`「概览（Overview）」页面去混杂与层级重构（对应 `UX-P1-02`）

#### 现状源码锚点
- `packages/paseo-plugin/client/screens/TeamsScreen.tsx:665, 1858-2046`：`teams-assist-card`（AI 团队设计器）夹在顶部 Tab 栏与子 Tab 之间，且桌面端默认 `assistOpen = !layout.compact`（`:665`），占据整个首屏上部，严重干扰手动浏览与编辑。
- `packages/paseo-plugin/client/screens/TeamsScreen.tsx:2106-2206`：`Overview` 子 Tab 将基础信息、3 组编排策略（含 5 行大段解释文案）、15 项裸铺大瓦片 `TileChoice`（`orchestratorTier`）和危险的 `Remove team` 按钮全部混塞进同一张 `SectionCard`；且缺少团队组成（Tiers / Anchors / Dynamic / 路由覆盖率）的总览指标。
- `packages/paseo-plugin/client/i18n.ts:827-828, 1682-1683`：已预置 `teamsScreen.aiAssistToggle` / `aiAssistHide` 文案，但实际未接线到页头开关。

#### Carbon 裁决收敛：概览瘦身 + 全局 `[✨ AI 定制]` 抽屉
1. **AI 团队定制助手升为右上角常驻 `[✨ AI 定制]` 全局抽屉**：
   - 将 AI 助手从文档顶流卡片收口为页头右上角常驻按钮 **`[✨ AI 定制]`**（`teams-assist-toggle-btn`），点击滑出全局抽屉（跨 `Overview / Tiers / Anchors / Dynamic / Routes` 均可用），默认折叠释放首屏全部核心操作空间。
2. **`Overview` 瘦身为 `<= 240px` 名片卡（删冗余档位大卡片）**：
   - 删除与 `Tiers` 页重复的大段说明和 15 张平铺的 `Orchestrator Tier` 冗余档位大卡片；
   - 概览页精简为紧凑 **名片卡（高 `<= 240px`）**：展示团队名、描述、并发上限、默认协作策略（`Mode`/`Gate`/`Merge Strategy`）及关键计数指标（`Tiers / Anchors / Dynamic` 点击直跳对应子 Tab），`Orchestrator Tier` 改为单行摘要+下拉选择；
   - 独立底部危险区（`Remove team` + `Reset teams to defaults`）保留并接入 `ConfirmModal`（联动 `UX-P0-01`）。

---

### 2.4 痛点 #4：`TeamsScreen`「能力档位（Tiers）」与「角色（Anchors / Dynamic）」宽屏响应式分栏改造（对应 `UX-P1-03`）

#### 现状源码锚点
- `packages/paseo-plugin/client/screens/TeamsScreen.tsx:1640-1650`：根 `ScrollView` 无容器宽度感知（`onLayout` 缺失）与最大内容宽度约束，宽屏下所有卡片拉成超长扁条或左挤右空。
- `packages/paseo-plugin/client/screens/TeamsScreen.tsx:2207-2506`（`tiers` 子 Tab）：14 个档位全部以垂直 `AccordionCard` 堆叠，展开单个档位后表单与内联 Host/Provider/Model 芯片流全部左对齐堆叠，右侧大面积空白且无法对比其他档位。
- `packages/paseo-plugin/client/screens/TeamsScreen.tsx:2508-2730`（`anchors` & `dynamic` 子 Tab）：同为单列垂直手风琴，展开动态角色时 `TileChoice` + `MultiChoice` + `instructions` 垂直拉长超过 900px。
- `packages/paseo-plugin/client/screens/TeamsScreen.tsx:2749-3432`（`routes` Tab）：路由列表存在相同宽屏单列长瀑布问题。

#### 推荐宽屏响应式布局方案（纯 RN `onLayout` 驱动，零 DOM 依赖）
1. **新建纯 RN 通用布局原语 `packages/paseo-plugin/client/components/MasterDetailSplit.tsx`**：
   - 基于根容器 `onLayout` 测得的 `containerWidth` 设定清晰双断点（严格避免 `window.innerWidth` 以通过 `lint:paseo-dom`）：
     - **宽屏模式（`!layout.compact && containerWidth >= 840`）**：
       - 渲染 `flexDirection: "row", alignItems: "flex-start", gap: 16` **Master-Detail 左右双栏**：
         - **左栏（滚动目录，宽度 `260–300px`、`flexShrink: 0`）**：紧凑卡片列表展示全部档位/角色/路由，每项显示名称、实际绑定模型短名、关键状态徽章（`in use` / `optional` / `singleton` / `max N` / 路由问题数），选中项高亮左侧 3px `accent` 指示条；列表底部紧跟紧凑「+ 新增」操作块；
         - **右栏（完整详情表单，`flex: 1, minWidth: 0, maxWidth: 720`）**：展示当前选中项的完整编辑表单，充分利用右侧宽度且保持舒适阅读行宽；
       - 默认自动选中首项（若用户未手动选择），避免宽屏右侧出现空白占位！
     - **中屏/窄屏模式（`layout.compact || containerWidth < 840`）**：
       - 无缝退化为单列手风琴（沿用现有 `AccordionCard` 与全部既有 `testID`，零破坏 `390×844` Mobile Web E2E 零横向溢出保障）。
2. **覆盖范围**：
   - 首期（Wave 2 `Slice-2B`）完整落地于 `Tiers`、`Anchors`、`Dynamic` 三个高频编辑子 Tab，并同套复用于 `Host Routes` 路由列表区（同一组件，低增量成本解决整页宽屏读扫体验）。
3. **测试与兼容性约束**：
   - 保留现有全部 `testID`（`teams-sub-tabs`、`anchor-card-*`、`dynamic-card-*`、`teams-dynamic-pattern-hint` 等）；
   - 新增宽屏（`1280px` / `1440px`）与窄屏（`390px`）双宽度 Vitest 渲染测试及 Playwright 宽屏（`1280×800`）+ 窄屏（`390×844`）双视口视觉回归。

---

## 3. 全量交互摩擦点与能力缺口分级详单（P0 / P1 / P2）

本节汇总 **15 项优化条目**（`P0 × 5`、`P1 × 6`、`P2 × 4`），完整覆盖 4 项用户亲测重点、`USER_INTERACTION_CASES.md` 全部可工程化 `FRICTION/GAP` 以及源码深读新检出的 5 处隐蔽漏洞。每一项均给出精确源码锚点、复现路径、根因分析、具体改造方案与可自动化验收标准。

---

### 3.1 P0 级：安全门禁与核心认知闭环（5 项）

#### UX-P0-01｜高危不可逆操作补齐统一二次确认 Modal
- **来源与关联 UC**：UC-18（`FRICTION`）+ 源码深度审计新增发现 #1
- **精确源码锚点**：
  - `packages/paseo-plugin/client/screens/RunsScreen.tsx:465-468, 700-718`（全局 `Worktree GC`、单 Run `Close`、已关闭 Run `Worktree GC` 直接调用 `controlRun.mutate`）
  - `packages/paseo-plugin/server/rpc-handlers.ts:1410-1413`（收到 `action: "close"` 时服务端自动注入 `confirmDisband: true` 立即解散活跃团队）
  - `packages/paseo-plugin/client/i18n.ts:838-841, 1692-1695`（已定义 `runsScreen.confirmCloseTitle/Message`、`gcConfirmTitle/Message` 但未接线）
  - `packages/paseo-plugin/client/screens/TeamsScreen.tsx:2113-2121, 2732-2741, 3384-3395, 3418-3429`（`Remove team`、`Reset teams to defaults`、`Remove route`、`Reset routes to defaults` 均无确认，且触发 500ms 自动保存永久覆写）
  - `packages/paseo-plugin/client/command-center/TasksView.tsx:558-589`（非终态任务 `Cancel` 单击即取消，正在 `doing` 的任务无确认）
- **复现路径**：
  1. 在 `RunsScreen` 滑动浏览时误触某活跃 Run 的红色 `Close` 或顶部 `Worktree GC`，团队立即被解散或残留 worktree 被物理删除；
  2. 在 `TeamsScreen` 误触 `Remove team` 或 `Reset to defaults`，0.5 秒后自动保存生效，定制拓扑或主机路由不可恢复；
  3. 在 `TasksView` 误触 `doing` 状态任务的 `Cancel`，正在推进的成员租约立即作废。
- **根因分析**：客户端缺少统一的二次确认弹窗原语；历史版本虽预留了 `runsScreen.confirmClose*` / `gcConfirm*` 文案，但按钮回调直接绑定了 mutation。
- **改造方案**：
  1. 在 Wave 0（`Slice-0B`）基于 Paseo 宿主 `@getpaseo/plugin/client/ui` 的 `<Modal>`（参照 `CaptainToggle.tsx:10, 226-382`）新建纯 RN 通用组件 `packages/paseo-plugin/client/components/ConfirmModal.tsx`，支持 `title`、`message`、`detailLines`、`confirmLabel`、`cancelLabel`、`tone: "danger" | "warning"`、`busy` 防双击锁与 `>= 44px` 触控按钮；
  2. 在 `RunsScreen` 接入 `ConfirmModal`：复用已有 `runsScreen.confirmClose*` / `gcConfirm*` 文案，关闭 Run 时展示目标 `displayName`/`runId` 与当前活跃成员数；
  3. 在 `TeamsScreen` 将 `Remove team`、`Reset teams`、`Remove route`、`Reset routes` 全部包裹在 `ConfirmModal` 之后，确认前不修改 draft、不触发 500ms 自动保存；
  4. 在 `TasksView` 对 `doing` / `waiting_dependency` / `todo` / `failed` 等非终态任务的 `Cancel`（以及新增的指挥舱 `CompactTeamHeader` `Close Run`）接入 `ConfirmModal`；
  5. **后端零改动**：服务端 `rpc-handlers.ts:1410-1413` 仍保持人工 UI 确认后传递 `confirmDisband: true` 的既有语义。
- **验收标准**：
  - Vitest 覆盖：单击 `RunsScreen` Close/GC、`TeamsScreen` Remove/Reset、`TasksView` Cancel 时 **不会** 立即发出 RPC / 修改 draft，而是渲染 `testID="orch-confirm-modal"`；点 Cancel 零副作用；点 Confirm 仅触发一次 RPC 且执行中禁用重复点击；
  - Mobile Web E2E（Light & Dark `390×844`）：弹窗内文本对比度 `>= 4.5:1`，按钮热区 `>= 44px`，零横向溢出。

---

#### UX-P0-02｜`TasksView` 补齐 `KernelVerifier` 实际验证输出与审查发现展开（零协议改动）
- **来源与关联 UC**：UC-22（`GAP`）
- **精确源码锚点**：
  - `packages/paseo-plugin/client/command-center/TasksView.tsx:445-495`（`:445` 外层渲染守卫写死 `{task.verifyCommands.length > 0 ? (`，且展开内容仅遍历静态 `task.verifyCommands` 渲染 `$ <cmd>`，无任何验证结果）
  - `packages/paseo-plugin/shared/ui-contracts.ts:177-212`（`TaskCardItem` 仅投影 `verificationPassed: boolean | null` 与 `verdict: VerdictValue | null`，丢弃了 `task.evidence` 与 `task.verdict.findings`）
  - `packages/protocol/src/task.ts:34-121`（后端 `TaskContract.evidence` 已完整携带 `git-diff` 的 `commandsRun[]`、`actualChangedPaths`、`outOfScopeViolations`、`allPassed`、`verifiedAt` 及 `artifact-bundle` 的 `artifacts`/`assertions`；`TaskContract.verdict` 已完整携带 `summary`、`reviewerRole`、`findings[]`）
- **复现路径**：某任务因单测失败、类型报错或越界修改文件触发 `KernelVerifier` 拒收（任务卡标红 `verify failed`），用户展开 `▸ verify (N)` 后只看到静态命令列表 `$ pnpm test`，完全看不到哪条命令失败、退出码多少、stdout/stderr 报错内容是什么；且对于无 `verifyCommands` 的 `review` 任务或 `artifact-bundle` 任务，连折叠区入口本身都不会渲染，审查员提交的 `findings` 与断言结果永远不可见。
- **根因分析**：`useOrchestratorState.ts` 在投影 `RunState.tasks[id]` 为 `TaskCardItem` 时仅抽取了布尔标志 `verificationPassed` 与枚举 `verdict`，未把 `orch.run.detail` 已返回的 `evidence` 与 `verdict` 透传给 `TasksView`；同时 `TasksView.tsx:445` 的外层守卫仅判断 `task.verifyCommands.length > 0`。
- **改造方案**：
  1. 在 `shared/ui-contracts.ts` 为 `TaskCardItem` 增加只读可选字段 `verificationEvidence?: VerificationEvidence | null` 与 `reviewVerdict?: ReviewVerdict | null`（直接复用 `@baton/protocol` 既有类型，**零协议改动**）；
  2. 在 `useOrchestratorState.ts` 投影 `TaskCardItem` 时透传 `task.evidence` 与 `task.verdict`；
  3. **放宽 `TasksView.tsx:445` 外层渲染守卫**为 `task.verifyCommands.length > 0 || task.verificationEvidence != null || task.reviewVerdict != null`，确保无 `verifyCommands` 的 `review` 任务与 `artifact-bundle` 任务也能完整展示审查 `findings` 与断言结果；
  4. 重构 `TasksView.tsx:447-495` 的折叠详情区：
     - 折叠按钮标题显示聚合态（如 `▸ 验证：2/3 通过（1 项失败）` 或 `▸ 验证命令 (3)`），并补齐完整无障碍标签（联动 `UX-P1-04`）；
     - 若存在 `evidence.kind === "git-diff"`：
       - 优先突出渲染 `outOfScopeViolations`（红色警告块列出越界路径）；
       - 逐条展示 `commandsRun[]`：命令文本、通过/失败/超时状态徽章、`exitCode`、`durationMs`；失败命令默认展开 `stderrTail` / `stdoutTail`（等宽 `selectable` 文本，单块限高 180px 可滚动），通过命令默认折叠输出以防刷屏；
       - 底部折叠展示 `actualChangedPaths` 变更文件数与列表；
     - 若存在 `evidence.kind === "artifact-bundle"`：展示 `assertions[]` 通过/失败明细与 `artifacts[]` 列表；
     - 若存在 `reviewVerdict`：展示审查员角色、裁决结果、`summary` 与按严重度着色的 `findings[]`（`file:line` + `problem` + `requiredFix`）；
     - 当任务尚未运行验证（`evidence === null`）时，保持原有静态 `verifyCommands` 预览作为预期验收契约。
- **验收标准**：
  - Vitest 覆盖：`git-diff` 通过/失败/超时/越界、`artifact-bundle` 断言失败、`reviewVerdict.findings` 与无证据 4 种场景渲染与折叠切换；
  - Mobile Web E2E：在种子任务中写入带失败 `stderrTail` 与 `outOfScopeViolations` 的真实 `evidence`，展开后可见退出码、错误尾部与越界路径且满足 `>= 4.5:1` 对比度、零横向溢出。

---

#### UX-P0-03｜聊天输入框上方 `RunPill` 恢复并重构轻量「速览（Quick Peek）」Popover
- **来源与关联 UC**：**用户重点 #2**（`note:user-ux-pain-points`）+ UC-17
- **精确源码锚点**：
  - `packages/paseo-plugin/index.client.tsx:314-323`（注入 `openOrchestratorPanel`）
  - `packages/paseo-plugin/client/chrome/RunPill.tsx:335-341, 394, 403-416, 792-1409`
  - `packages/paseo-plugin/test/tasks-view.test.ts:1112-1650`（含 `:1288-1296`）、`packages/paseo-plugin/test/contracts.test.ts:1075-1156, 2419-2578`（含 `:2472-2476`）、`:2696-2721`、`:2743-2756`、`:5227-5300`（于 Wave 0 `Slice-0A` 统一剥离至 `run-pill.test.ts`）
- **复现路径**：用户在 Captain 聊天窗口工作时点击输入框上方的 `RunPill` 想快速看一眼当前活跃成员与进度，结果右侧整栏 Baton 指挥舱被强行展开并挤压聊天区；且即便存在合并冲突或已就绪交付，`resolveRunPillTargetTab(run)` 因缺少 `detail` 也无法精准导向 `deliver` Tab。
- **根因分析**：`RunPillView` 的 `handlePress` 优先直接调用 `actions.openOrchestratorPanel` 旁路了 `openPopover`；原 `RunPillPopover` 未围绕“轻量速览 + 按需直达指定 Tab”设计，而是堆叠了低频设置项。
- **改造方案**（完整交互分层见第 2.2 节）：
  1. 反转 `RunPillView`（有 Run 态，含 `active`/`paused`/`awaiting_brief`/`closed`）点击行为：**默认调用 `openPopover(popoverComponent)`**，不再强行展开右侧指挥舱；纯待命态 `orch-captain-standby-pill` 保持单步直达指挥舱向导（或轻量待命速览）；
  2. 重构 `RunPillPopover` 为 5 层极简速览：
     - ① 顶部状态头 + 2×2 进度摘要 + 快捷 `Pause`/`Resume`/`Resume wake`；
     - ② 活跃/异常成员速览列表（最多 5 行，复用 `detailQuery.data.run.members` 零新增 RPC，超 5 人提供直达 `members` Tab 链接）；
     - ③ 按需出现的待审批/冲突/待交付阻塞区（保留一键 `Approve`/`Reject`）；
     - ④ 底部主按钮「打开指挥舱」（使用真实 `detail` 上下文调用 `resolveRunPillTargetTab` 修复漏斗）+ 轻量快捷入口（`任务`/`成员`/`交付`/`全部运行`），点击即关闭 Popover 并打开对应目标；
     - ⑤ 将低频 `RunMode` 与 `MergeStrategy` 切换收纳至默认折叠的「运行设置」抽屉；
  3. 同步修复 `RunPillPopover` 内 3 处硬编码对比度问题（`RunPill.tsx:1039, 1241, 1301`，联动 `UX-P1-06`），并在 `Slice-1D` 同步更新已剥离至 `run-pill.test.ts` 的全部断言（原 `tasks-view.test.ts:1112-1650` 含 `:1288-1296`，以及 `contracts.test.ts:1135-1155, 2472-2476, 2696-2721, 2743-2756, 5227-5300`）。
- **验收标准**：
  - Vitest 覆盖：点击活跃/暂停/已关闭 `RunPill` 触发 `openPopover` 且 **不** 直接调用 `openOrchestratorPanel`；在 Popover 内点击主 CTA 与 3 个 Tab 快捷入口分别按正确 `tab`（含 `deliver` 与 `members`）调用 `openOrchestratorPanel` 并调用 `close()`；活跃成员 > 5 人时截断并展示“查看全部 N 名成员”；低频模式切换默认折叠；
  - 双主题下 Popover 内文本对比度全部通过 `WCAG_AA_TEXT_RATIO`（`>= 4.5:1`）。

---

#### UX-P0-04｜指挥舱补齐活跃 Run 控制入口 + 修复 `TasksView` 托管错误横幅不可关闭缺陷
- **来源与关联 UC**：UC-17（`GAP`）+ 源码深度审计新增发现 #2
- **精确源码锚点**：
  - `packages/paseo-plugin/client/command-center/CompactTeamHeader.tsx:113-167`（头部仅提供 `Open Captain` 与 `Switch Profile`，缺失 Run `Pause`/`Resume`/`Close`/`Resume wake` 控制）
  - `packages/paseo-plugin/client/command-center/OrchestratorPanel.tsx:167-179, 349-364`（未向 `CompactTeamHeader` 传递 Run 生命周期控制回调，未向 `TasksView` 传递 `onDismissActionError`）
  - `packages/paseo-plugin/client/command-center/TasksView.tsx:845`（`{!actionError && localError ? (` 导致所有来自 `useOrchestratorState` 的 `actionError` 永无关闭按钮）
  - `packages/paseo-plugin/client/hooks/useOrchestratorState.ts:941, 951, 968, 1010, 1549, 1555, 1600, 1626, 1649, 1692, 1729, 1758, 1826`（当前已导出 `clearActionError`、`approveTaskPlan` 与 `deliverToTargetBranch`；`controlRun` 仅在 `:1010` 私有调用于 `executeNextAction`，**尚未导出** `pauseRun`/`resumeRun`/`closeRun`/`resumeCaptainWake`，需在 `Slice-0A` 封装导出）
- **复现路径**：
  1. 用户身处指挥舱面板内，想暂停或关闭当前失控的 Run，面板内找不到任何按钮，被迫切回聊天栏 `RunPill` 或跳出到侧栏 `RunsScreen`；
  2. 用户在 `TasksView` 对无更高档位的角色点击 `Upgrade tier`，弹出红色 `ERR_NO_UPGRADE_TIER` 横幅，由于无关闭按钮，该错误会一直钉死在任务列表顶部直到刷新面板。
- **根因分析**：M2 骨架拆分时仅把 `pause`/`resume`/`close` 留在 `RunsScreen` 与 `RunPillPopover`；`TasksView` 设计 `onDismiss` 时只考虑了组件内 `localError`，遗漏了受控态 `actionError` 的关闭回调。
- **改造方案**：
  1. 在 `useOrchestratorState.ts` 封装并导出 `pauseRun(reason?)`、`resumeRun(reason?)`、`closeRun(reason?)`、`resumeCaptainWake(reason?)`（调用既有 `orchRunControlRpc` 并在成功后 `invalidateRunQueries`，失败写入 `scope: "header"` 的 `actionError`）；
  2. 在 `CompactTeamHeader.tsx` 头部操作栏补齐紧凑控制组：
     - `active` 态显示 `暂停（Pause）`；`paused` 态显示 `恢复（Resume）`；`captainWakePaused` 时显示警告态 `恢复队长唤醒（Resume wake）`；
     - 非 `closed` 态提供 `关闭运行（Close）` 按钮（触发 `ConfirmModal` 二次确认，联动 `UX-P0-01`）；
     - 窄屏（`compact`）下操作栏采用合理换行与 `>= 44px` 触控高度，不挤压 `displayName` 标题；
  3. 在 `shared/ui-contracts.ts` 为 `TasksViewProps` 增加 `onDismissActionError?: () => void`，在 `OrchestratorPanel.tsx` 传入 `state.clearActionError`；修改 `TasksView.tsx:845` 为当 `localError` 存在或 `(actionError && onDismissActionError)` 存在时均渲染 `orch-tasks-error-dismiss` 按钮并同时清除两边错误。
- **验收标准**：
  - Vitest 覆盖：`CompactTeamHeader` 在 `active`/`paused`/`captainWakePaused`/`closed` 四态下按钮可见性与 `ConfirmModal` 守卫；`TasksView` 在受控 `actionError`（如 `ERR_NO_UPGRADE_TIER`）下渲染关闭按钮且点击触发 `onDismissActionError`；
  - Mobile Web E2E（Light & Dark `390×844`）：指挥舱头部新增按钮热区 `>= 44px`、零横向溢出，关闭弹窗正常打开与取消。

---

#### UX-P0-05｜`DeliverView` 提交前置门禁明确化 + 修复 `Activity` Tab 徽章与 Errors 胶囊计数失同步
- **来源与关联 UC**：UC-28（`FRICTION`）+ 源码深度审计新增发现 #3
- **精确源码锚点**：
  - `packages/paseo-plugin/shared/ui-contracts.ts:324-336`（`DeliverViewProps` 当前未传入 `runStatus`，无法感知 `paused` / `closed` / `awaiting_brief` 等非活跃 Run 状态）
  - `packages/paseo-plugin/client/command-center/DeliverView.tsx:300-340`（`orch-deliver-submit-btn` 仅在 `isDelivering` 时禁用，忽略 `runStatus !== "active"`、`workspaceDirty`、队列存在未决/冲突条目或 `aheadCommits === 0`）
  - `packages/paseo-plugin/server/rpc-handlers.ts:1460-1505`（服务端硬校验：`:1470` 要求 `run.status === "active"`、`:1480-1495` 要求无 `queued/merging/conflict/smoke_failed/failed` 条目、`:1501` 要求 `requireClean: true`）
  - `packages/paseo-plugin/client/hooks/useOrchestratorState.ts:1365-1367`（`unreadErrorCount` 仅过滤 `logsQuery.data?.entries` 的 `error/warn`，漏计 `event` 与 `comm` 异常）
  - `packages/paseo-plugin/client/command-center/ActivityView.tsx:148-151`（页内 `Errors` 胶囊统计全量 `activityItems` 中 `severity === "error" || "warn"`）
- **复现路径**：
  1. 在 `Deliver` Tab 中运行已处于 `paused`/`closed`，或工作树已标脏、合并队列有 `conflict` 条目，主蓝色 CTA `Deliver to main` 仍亮起可点击；用户点击后等待一轮 RPC 往返才看到红色报错横幅；
  2. 任务触发 `verification.failed` 或 `merge.conflict` 事件后，用户看顶部 `Activity` Tab 徽章是空的（`0`），点进去后却发现 `Errors` 胶囊显示 `3`。
- **根因分析**：`DeliverView` 前后端交付前置条件未对齐（且缺少 `runStatus` 透传）；`badges.unreadErrorCount` 与 `ActivityView` 的 `errorsCount` 采用了两套完全不同的数据源口径。
- **改造方案**：
  1. 在 Wave 0（`Slice-0A`）为 `DeliverViewProps`（`shared/ui-contracts.ts:324-336`）新增 `readonly runStatus?: RunStatus`，并在 `OrchestratorPanel.tsx` 传入 `runStatus={vm.activeRun.status}`；
  2. 在 `DeliverView.tsx` 派生结构化前置阻塞原因列表 `deliverBlockers`（严格对齐 `rpc-handlers.ts:1460-1505`）：
     - ① 非活跃 Run 状态（`runStatus !== undefined && runStatus !== "active"`，严格对齐 `rpc-handlers.ts:1470`）；
     - ② 存在未决合并队列条目（`queued`/`merging`/`conflict`/`smoke_failed`/`failed`）；
     - ③ 工作区存在未提交改动（`workspaceDirty === true`）；
     - ④ 尚无可交付的已合并提交（`aheadCommits === 0`）；
     - 当 `deliverBlockers.length > 0` 时，将 `orch-deliver-submit-btn` 置为视觉禁用态（`disabled: true`、`accessibilityState.disabled: true`），并在按钮正下方用一条结构化提示明确列出当前阻塞原因及解除指引（如“运行当前已暂停，请先恢复运行”或“请先解决 1 项合并冲突并清理工作区未提交更改”）；保留 `orch-deliver-dirty-warning`（`testID` 与 `role="alert"` 不变，确保既有 E2E 兼容）；
  3. 在 `useOrchestratorState.ts:1365-1367` 统一错误统计口径：直接从 `activityItems` 计算 `unreadErrorCount = activityItems.filter(i => i.severity === "error" || i.severity === "warn").length`，与 `ActivityView.tsx:148-151` 的未聚焦 `Errors` 胶囊严格保持 100% 一致。
- **验收标准**：
  - Vitest 覆盖（`deliver-view.test.ts`、`contracts.test.ts`）：非活跃 `paused`/`closed` Run / 脏工作树 / 未决冲突 / 0 提交 / 全部就绪 5 态下按钮 `disabled` 态与阻塞提示准确匹配；`useOrchestratorState` 在仅存在 `event` 级错误（`logs` 为空）时 `badges.unreadErrorCount` 等于 `ActivityView` 的 `Errors` 计数；
  - Mobile Web E2E：既有 `workspace-panels.spec.ts` Deliver 用例全部通过，冲突种子态下按钮正确呈禁用并展示阻塞说明。

---

### 3.2 P1 级：高频核心体验升级、无障碍与人机工程（6 项）

#### UX-P1-01｜指挥舱新增按成员分组的「成员（Members）」Tab
- **来源与关联 UC**：**用户重点 #1**（`note:user-ux-pain-points`）
- **精确源码锚点**：`shared/ui-contracts.ts:21, 242`、`index.client.tsx:50-54, 90-99`、`hooks/useOrchestratorState.ts:583-662, 1057`、`command-center/OrchestratorPanel.tsx:59-88, 250-360`、`client/ui-kit.tsx:251-300`、`packages/protocol/src/run.ts:160`、`packages/server/src/engine.ts:1283-1287`
- **复现路径**：当前指挥舱仅有 `Tasks` / `Deliver` / `Activity` 3 个 Tab，用户只能按任务视角反推哪个成员在做什么，无法一屏总览当前活跃/未退役成员清单、各成员职责、名下进行中与待办任务、实际分配的 Provider/Model/思考档位及跨主机状态。
- **根因分析**：`RunState.members` 数据已完整保存在内核并在 `orch.run.detail` 下发，但前端未将其投影为独立成员视图与 Tab。
- **改造方案**（完整字段映射、ViewModel 类型与交互分层见第 2.1 节）：
  1. 扩展 `OrchestratorTabId` 加入 `"members"`，同步更新 `index.client.tsx:50-54`（`orchestratorPanelParamsSchema`）与 `:91`（`openOrchestratorPanel` 参数联合类型）；
  2. 在 `useOrchestratorState.ts` 投影 `memberGroups: { active, retired }`（明确通过 `const resolvedTopology = run.teamTopology ?? rawTopologies.find((t) => t.name === run.teamName)` 回退解析默认团队拓扑以补全角色职责与档位说明，仍保持零新增 RPC；将未退役成员与“已退役但仍有未终结任务”成员置顶展示，按异常 > 执行中 > 有待办空闲 > 纯空闲 > 退役遗留排序，关联 `catalogQuery.data.hosts` 与 `route.fallback` 事件）；
  3. 新增 `packages/paseo-plugin/client/command-center/MembersView.tsx`：置顶 Captain 摘要条 + 活跃/挂靠任务成员卡片列表（复用 `MemberStateNode` 与 `formatMemberModel`，含职责摘要、模型/档位/宿主/传输模式芯片、进行中与待办任务芯片点击跳 `Activity`、`打开会话` 按钮）+ 底部默认折叠的「已退役成员（N）」分组；
  4. `OrchestratorPanel.tsx` 升级为 4 Tab 栏，适配 390px 窄屏短文案与零横向溢出。
- **验收标准**：
  - Vitest（`members-view.test.ts` + `command-center-skeleton.test.ts`）：覆盖活跃/异常/空闲/退役有遗留任务/纯退役 5 类成员分组排序、空态、职责与模型展示、点击任务跳转 `Activity` 聚焦 `taskId`、点击「打开会话」携带跨机 `serverId`、以及 4 Tab 切换；
  - Mobile Web E2E（Light & Dark `390×844` + 桌面 `1280×800`）：`orch-tab-members` 可见可切换，活跃与折叠退役分组渲染无溢出，对比度 `>= 4.5:1`。

---

#### UX-P1-02｜`TeamsScreen`「概览（Overview）」去混杂与信息层级重构
- **来源与关联 UC**：**用户重点 #3**（`note:user-ux-pain-points`）
- **精确源码锚点**：`packages/paseo-plugin/client/screens/TeamsScreen.tsx:665, 1858-2046, 2106-2206`、`packages/paseo-plugin/client/i18n.ts:827-828, 1682-1683`
- **复现路径**：打开 `Teams & Routing`，桌面端首屏上半截直接被展开的 AI 团队设计器占据；切入 `Overview` 后，基础字段、长段说明文案、15 块平铺的 `Orchestrator Tier` 瓦片、以及红色的 `Remove team` 按钮全部混塞在同一张大卡片里，且看不到团队共有多少档位/角色或路由是否缺失。
- **根因分析**：`assistOpen` 在桌面端默认 `true` 且强占顶流位置；`Overview` 未做卡片职责拆分，也未对 15 项 `orchestratorTier` 做折叠收敛。
- **改造方案**（完整信息架构见第 2.3 节）：
  1. AI 助手收口为页头右侧紧凑开关（`teams-assist-toggle-btn`，接线已有 `teamsScreen.aiAssistToggle/aiAssistHide`），默认在桌面与移动端均折叠（进行中 AI Job 时自动展开）；
  2. `Overview` 拆分为 4 个独立语义区（宽屏下基础卡与策略卡双列排布、窄屏单列）：
     - ① 团队拓扑健康摘要条（`Tiers 路由覆盖率` / `Anchors 数量` / `Dynamic 数量` / `Orchestrator 解析模型`，每张指标卡点击直跳对应 Tab）；
     - ② 基础身份卡（名称、并发上限、描述）；
     - ③ 默认协作策略卡（`Mode`/`Gate`/`Merge Strategy` 精简为选中项单行说明 + `Orchestrator Tier` 收敛为「当前档位摘要条 + 默认折叠选择器」）；
     - ④ 独立底部危险区卡片（`Remove team` + `Reset teams to defaults`，接入 `ConfirmModal`）。
- **验收标准**：
  - Vitest（`teams-screen.test.ts`）：默认渲染时 AI 助手处于折叠态、拓扑健康摘要准确反映缺失路由数、`Orchestrator Tier` 15 项默认折叠点击后可切换、危险区操作触发 `ConfirmModal`；
  - Playwright 双视口（`1280×800` & `390×844`）：首屏 1 屏内即可完整看到团队摘要与基础/策略卡，无横向溢出。

---

#### UX-P1-03｜`TeamsScreen`「能力档位（Tiers）」与「角色（Anchors/Dynamic）」宽屏 Master-Detail 双栏布局改造
- **来源与关联 UC**：**用户重点 #4**（`note:user-ux-pain-points`）
- **精确源码锚点**：`packages/paseo-plugin/client/screens/TeamsScreen.tsx:1640-1650, 2207-2506, 2508-2730, 2749-3432`
- **复现路径**：在 1280px～1920px 宽屏桌面打开 `TeamsScreen` 切换到 `Capability Tiers`、`Anchors`、`Dynamic Roles` 或 `Host Routes`，所有卡片与表单控件全部垂直单列挤在左侧，右侧大面积空白，编辑多个档位或角色时频繁上下滚屏、难以对比模型绑定情况。
- **根因分析**：`TeamsScreen` 缺少容器 `onLayout` 宽度感知与宽屏双栏容器原语，沿用了面向移动端的垂直手风琴堆叠。
- **改造方案**（完整断点与组件规范见第 2.4 节）：
  1. 在 Wave 0（`Slice-0B`）新建纯 RN `packages/paseo-plugin/client/components/MasterDetailSplit.tsx`（基于根容器 `onLayout` 宽度，`!layout.compact && width >= 840` 启用宽屏模式，严禁访问 `window` 以遵守 `lint:paseo-dom`）；
  2. 在 `TeamsScreen` 于 `Tiers`、`Anchors`、`Dynamic` 以及 `Host Routes` 接入 `MasterDetailSplit`：
     - 宽屏左栏（`260–300px` 滚动目录）：主索引列表（名称、实际绑定模型短名、状态徽章、`3px` 选中指示条）+ 底部紧凑新增区；默认自动选中首项防止右侧留白；
     - 宽屏右栏（`flex: 1, minWidth: 0, maxWidth: 720`）：当前选中项的完整详情表单；
     - 窄屏 / `< 840px`：无缝退化回既有单列 `AccordionCard` 并保留全部既有 `testID`。
- **验收标准**：
  - Vitest（`ui-primitives.test.ts` + `teams-screen.test.ts`）：验证 `width = 1280` 渲染左右双栏且左选右显、`width = 390` 退化为单列手风琴、新增/删除项时自动维护有效选中项；
  - Playwright 双视口：桌面 `1280×800` 验证左右双栏横排且两栏均有可见内容、右栏宽度 `>= 50%` 容器宽；移动端 `390×844` 零横向溢出。

---

#### UX-P1-04｜修复 5 处 ARIA / UIA 语义错用与交互嵌套
- **来源与关联 UC**：UC-15, UC-30, UC-45（`FRICTION`）
- **精确源码锚点**：
  1. `packages/paseo-plugin/client/command-center/NextActionBanner.tsx:59`：`descriptor.kind === "none"` 平静进度条误设 `accessibilityRole="alert"`（导致读屏软件在每次轮询更新时强行中断朗读）；
  2. `packages/paseo-plugin/client/command-center/TasksView.tsx:270`：非交互外层卡片 `<View testID="orch-task-card-*">` 误设 `accessibilityRole="button"`，内部嵌套多个 `<Pressable accessibilityRole="button">`，违反 WCAG/ARIA 禁止交互嵌套规则；
  3. `packages/paseo-plugin/client/command-center/DeliverView.tsx:422`：非交互外层合并队列卡片 `<View testID="orch-merge-item-*">` 误设 `accessibilityRole="button"`，内部嵌套 `Retry`/`Resolve` 按钮；
  4. `packages/paseo-plugin/client/command-center/ActivityView.tsx:434`：手风琴折叠条目头 `<Pressable testID="orch-activity-item-*">` 误设 `accessibilityRole="tab"`（无对应 `tablist` 且非选项卡切换）；
  5. `packages/paseo-plugin/client/command-center/TasksView.tsx:448-456`：验证折叠按钮 `orch-task-verify-toggle-*` 的 `accessibilityLabel` 仅为通用 `"Expand"`/`"Collapse"`，读屏器无法区分对应哪张任务卡。
- **复现路径**：使用读屏器或 Playwright accessibility tree 检查指挥舱各视图即可直接复现上述 5 处语义错误。
- **根因分析**：早期为兼容部分单测选择器，给非点击容器或折叠头套用了不恰当的 `accessibilityRole`，且遗漏了带上下文的无障碍标签。
- **改造方案**：
  1. `NextActionBanner.tsx:59`：平静进度条（`kind === "none"`）改为 `accessibilityRole="summary"`（或 `text`），仅在真正需人工干预的高亮横幅（`danger`/`warning`/`accent`）保留 `accessibilityRole="alert"`；
  2. `TasksView.tsx:270` 与 `DeliverView.tsx:422`：将外层 `<View>` 的 `accessibilityRole` 从 `"button"` 改为 `"summary"`（保留 `accessibilityLabel` 与 `testID`）；
  3. `ActivityView.tsx:434`：将折叠卡片头 `accessibilityRole` 从 `"tab"` 改为 `"button"`（保留 `accessibilityState={{ expanded }}`）；
  4. `TasksView.tsx:448-456`：改为带上下文的本地化标签（如 `展开验证详情：${task.title}（${count} 项）` / `Expand verification for ${task.title} (${count})`）。
- **验收标准**：
  - Vitest 断言更新并锁定 5 处正确 `accessibilityRole` 与 `accessibilityLabel`，并增加 AST/树遍历守卫断言“任意 `role="button"` 内部不存在嵌套 `role="button"`”；
  - Mobile Web E2E `workspace-panels.spec.ts` 全量通过且无嵌套按钮回归。

---

#### UX-P1-05｜纠偏 `ui-kit.tsx` 移动端热区反向缩小缺陷，全端对齐 `>= 44px` 触控热区
- **来源与关联 UC**：UC-42, UC-44（`FRICTION`）+ 源码深度审计新增发现 #5
- **精确源码锚点**：
  - `packages/paseo-plugin/client/ui-kit.tsx:361`：`TierChip` 写死 `minHeight: compact ? 28 : 32`（移动端反而更小，距 44px 差 16px！）
  - `packages/paseo-plugin/client/ui-kit.tsx:431`：`ActionButton` 写死 `minHeight: compact ? 36 : 40`（移动端反向小于桌面端！）
  - `packages/paseo-plugin/client/ui-kit.tsx:499`：`TabBar` 内 `<Pressable>` 无 `minHeight`，移动端高度仅约 `34-36px`
  - `packages/paseo-plugin/client/components/DraftNumericInput.tsx:113`：`minHeight: 38`
  - `packages/paseo-plugin/client/screens/TeamsScreen.tsx:172, 245, 1997, 2409, 3171`：CSV `Field`（`:172`, `40px`）、普通 `Field` 单行分支（`:245`, `multiline ? 88 : 40`）、`teams-assist-send`（`:1997`, `compact ? 36 : 40`）、两处 `modelSearch` 输入框（`:2409, 3171`, `34px`）
- **复现路径**：在 390×844 Mobile Web 上操作 `RunsScreen` 筛选 Tab / `ActionButton`、`TeamsScreen` 各类 `TierChip` 与模型搜索框，手指点击易误触相邻控件。
- **根因分析**：早期 `ui-kit.tsx` 把 `compact` 理解为“视觉更小巧”而非“触控屏热区放大”，与 M2 新指挥舱组件（`compact ? 44 : 36`）的设计原则完全背离。
- **改造方案**：
  1. `ui-kit.tsx` 统一反转修正：
     - `ActionButton`: `minHeight: compact ? 44 : 38`；
     - `TabBar` 按钮: `minHeight: compact ? 44 : 38`；
     - `TierChip`（可点击态 `onPress !== undefined`）: `minHeight: compact ? 44 : 32`（只读展示芯片保持紧凑 `28/32`，避免破坏视觉密度）；
  2. `DraftNumericInput.tsx:113`：`minHeight: layout.compact ? 44 : 38`；
  3. `TeamsScreen.tsx` 分类精细修正（**严禁压扁多行文本域**）：
     - `:172`（CSV `Field`）、`:1997`（`teams-assist-send`）、`:2409, 3171`（`modelSearch`）：统一改为 `minHeight: layout.compact ? 44 : 38`；
     - `:245`（`Field` 组件，同时承载多行团队描述/角色指令）：改为 **`minHeight: multiline ? 88 : (layout.compact ? 44 : 38)`**，严格保留 `multiline` 模式下的 `88px` 高度，并在 `Slice-2B` 同步更新已剥离至 `teams-screen.test.ts` 的静态断言（原 `contracts.test.ts:1171`）。
- **验收标准**：
  - Vitest（`ui-primitives.test.ts`、`teams-screen.test.ts`）：`compact: true` 下所有可点击 `ActionButton` / `TierChip` / `TabBar` / `DraftNumericInput` / `TeamsScreen` 控件样式 `minHeight >= 44`；
  - Mobile Web E2E（`390×844`）：在 `sidebar-screens.spec.ts` 新增全量可点击控件边界检查，确认高度 `>= 44px` 且无横向溢出。

---

#### UX-P1-06｜补齐 `InboxCard` / `RunPillPopover` / `CaptainToggle` 动态对比度校正 & 升级 E2E 至 WCAG AA `4.5:1`
- **来源与关联 UC**：UC-34, UC-43（`FRICTION` / `PARTIAL`）
- **精确源码锚点**：
  - `packages/paseo-plugin/client/inbox/InboxCard.tsx:360-365, 401-403, 470, 770-782, 864, 1068, 1122, 1195, 1246, 1274`（10+ 处直接使用原始 `theme.colors.accent / statusDanger / statusWarning / statusSuccess` 文本色，未通过 `resolveReadableTextOnSurface`）
  - `packages/paseo-plugin/client/chrome/RunPill.tsx:1039, 1241, 1301`（成功提示文本与实心选中按钮前景色未走 `resolveReadableTextOnSurface` / `resolveSolidButtonForeground`）
  - `packages/paseo-plugin/client/chrome/CaptainToggle.tsx:118, 246`（`:118` 选中态 `Check` 图标直接使用 `theme.colors.accent` 渲染于 `surface2` 底色、`:246` 加载失败错误标题直接使用 `theme.colors.statusDanger` 渲染于 `surface1` 底色，均未走对比度校正）
  - `e2e/mobile-web/fixtures/app.ts:476`（`expectThemeReadable` 默认 `minContrast = 3.0`，低于 WCAG AA 正文 `4.5:1` 标准）
- **复现路径**：在浅色主题（特别是浅灰/高饱和 accent 配色）下，`InboxCard` 中的警告琥珀色与强调色文字、以及 `RunPillPopover` 的成功反馈绿字对比度可能跌破 `4.5:1`，但现行 E2E 因默认阈值仅 `3.0` 未拦截。
- **根因分析**：`InboxCard`、`RunPillPopover` 与 `CaptainToggle` 早于 `resolveReadableTextOnSurface` / `resolveSolidButtonForeground` 工具函数落地，后续未回填；E2E 为一次性覆盖正文与大字图标折中采用了 `3.0`。
- **改造方案**：
  1. 在 `InboxCard.tsx` 全面接入 `resolveReadableTextOnSurface(color, surfaceBg)`（区分 `surface0`/`surface1`/`surface2` 精确底色）；
  2. 在 `RunPill.tsx:1039, 1241, 1301` 分别接入 `resolveReadableTextOnSurface` 与 `resolveSolidButtonForeground`；在 `CaptainToggle.tsx:118`（`Check` 图标：`resolveReadableTextOnSurface(theme.colors.accent, theme.colors.surface2)`）与 `:246`（错误标题：`resolveReadableTextOnSurface(theme.colors.statusDanger, theme.colors.surface1)`）两处均接入对比度校正；
  3. 升级 `e2e/mobile-web/fixtures/app.ts:476` 的 `expectThemeReadable`：根据元素 `fontSize` 与 `fontWeight` 按 WCAG 2.1 AA 标准分层校验——常规正文（`< 18px` 或 `< 14px bold`）强制 **`>= 4.5:1`**，大号标题与纯图标/边框强制 **`>= 3.0:1`**。
- **验收标准**：
  - Vitest（`activity-inbox.test.ts`、`run-pill.test.ts`）：在浅色与深色双主题下，遍历 `InboxCard`、`RunPillPopover`、`CaptainToggle` 全部文本节点校验 `contrastRatio >= WCAG_AA_TEXT_RATIO (4.5)`；
  - Mobile Web E2E（Light & Dark `390×844`）：升级分层 `4.5:1 / 3.0:1` 门限后全套 5 个 spec `0 failed`。

---

### 3.3 P2 级：文案一致性、微交互打磨与自动化覆盖补齐（4 项）

#### UX-P2-01｜消除中文模式下 11 个客户端文件的硬编码英文标签与原始状态枚举混排
- **来源与关联 UC**：UC-06, UC-25（`FRICTION`）+ 源码深度审计
- **精确源码锚点（11 个客户端文件全清单）**：
  1. `packages/paseo-plugin/client/command-center/TasksView.tsx:49-53, 260-263, 474, 651, 784, 792`（`${task.status} (stalled)`、`verify failed`、`needs revision`、`after:`、`streak:`、`repair:`、`verify (N)`、原始 `approval.kind`、历史 Run 原始 `digest.mode` / `digest.gate`）
  2. `packages/paseo-plugin/client/command-center/DeliverView.tsx:489`（直接渲染原始英文合并队列状态 `smoke_failed` / `queued` / `merging` 等）
  3. `packages/paseo-plugin/client/command-center/ActivityView.tsx:480, 501`（直接渲染原始 `item.category` 如 `event`/`comm`/`note`/`log` 与 `item.severity` 如 `error`/`warn`）
  4. `packages/paseo-plugin/client/command-center/CompactTeamHeader.tsx:87`（标题尾部直接拼原始 `${activeRun.mode}` 如 `contract` 而非本地化模式名）
  5. `packages/paseo-plugin/client/command-center/LaunchWizardCard.tsx:147`（历史关闭 Run 摘要直接拼原始 `digest.mode`）
  6. `packages/paseo-plugin/client/screens/RunsScreen.tsx:128-129, 465, 714, 833, 835`（`taskSummary` 直接拼原始英文任务状态计数 `:128-129, 833`；两处按钮硬编码 `label="Worktree GC"` `:465, 714`；详情页硬编码 `label="MergeQueue"` `:835`）
  7. `packages/paseo-plugin/client/screens/TeamsScreen.tsx:2358, 3306`（硬编码 `<Text>Provider</Text>` 与 `Fallback #{index + 1}`）
  8. `packages/paseo-plugin/client/chrome/RunPill.tsx:1141, 1353`（审批卡直接渲染原始英文 `approval.kind`）
  9. `packages/paseo-plugin/client/hooks/useOrchestratorState.ts:1600-1604, 1740-1744`（前端本地生成的 `ERR_NO_UPGRADE_TIER` 与 `ERR_CAPTAIN_NAV_UNAVAILABLE` 硬编码英文提示）
  10. `packages/paseo-plugin/client/ui-kit.tsx:265`（`formatMemberModel` 在中文模式下仍硬编码拼接 `· effort ${member.reasoningEffort}`）
  11. `packages/paseo-plugin/client/inbox/InboxCard.tsx:1200`（展开的溢出提示块硬编码 `+${data.overflow.remaining} queued`）
- **复现路径**：将 Paseo 语言切至中文（`zh-CN`），浏览指挥舱 Tasks / Deliver / Activity / InboxCard 与 Teams / Runs 屏，多处出现中英夹杂（如 `doing (stalled)`、`smoke_failed`、`after: t1 · repair: 1/2`、`Fallback #1`、`Worktree GC`、`MergeQueue`、`· effort high`、`+3 queued`）。
- **根因分析**：`pnpm lint:ui-i18n` 静态检查仅拦截“在源码里硬编码中文字符”，无法发现“在中文模式下直接输出英文常量或协议枚举值”的问题。
- **改造方案**：
  1. 在 `Slice-0A` 统一于 `client/i18n.ts` 补齐 `taskStatus.*`、`mergeStatus.*`、`activityCategory.*`、`activitySeverity.*`、`approvalKind.*`、`tasks.detailAfter/Streak/Repair`、`tasks.verifySummary`、`runs.worktreeGcBtn`、`runs.labelMergeQueue`、`teams.providerLabel`、`teams.fallbackTitle`、`memberState.effortSuffix`、`inbox.overflowQueued`、`errors.noUpgradeTier`、`errors.captainNavUnavailable` 等全部双语 key；
  2. **既有英文单测兼容性约束**：
     - `en.taskStatus.doing` 保持 `"doing"`（`zh.taskStatus.doing` 为 `"执行中"`），确保 `contracts.test.ts:3580`（`el.props.children === "doing"`）无需跨切片改动即可全绿；
     - `en.memberState.effortSuffix` 保持 `" · effort {{effort}}"`（`zh` 为 `" · 思考深度 {{effort}}"`），确保 `contracts.test.ts:1028`（`"byr/deepseek-flash · effort high"`）全绿；
  3. 在 Wave 0（`Slice-0B`：`ui-kit.tsx`）、Wave 1（`Slice-1A/1B/1C/1D`：含 `InboxCard.tsx:1200`）与 Wave 2（`Slice-2A/2B`：含 `RunsScreen.tsx:128-129, 835`）中完成全部 11 个文件的本地化替换；
  4. 在 Vitest 中补充 `locale: "zh"` 渲染断言，确认中文模式下不泄露 `smoke_failed` / `verify failed` / `Fallback #` / `MergeQueue` / `effort ` / `queued` 等原始英文片段。
- **验收标准**：
  - 全量 11 个文件在 `locale === "zh"` 下无原始协议枚举或硬编码英文 UI 标签泄露，且既有 `en` 单测（含 `contracts.test.ts:1028, 3580`）零破坏；
  - `pnpm lint:ui-i18n` 保持 `0 violations`，新增中文渲染单测与 `zh-CN` E2E 全部通过。

---

#### UX-P2-02｜执行反馈与微交互补齐（`gc-worktrees` 反馈、`RunsScreen` 选中定位与长文本 `selectable`）
- **来源与关联 UC**：UC-04（`FRICTION`）+ 源码深度审计新增发现 #4
- **精确源码锚点**：
  - `packages/paseo-plugin/index.client.tsx:408-427`（`gc-worktrees` 命令仅 `console.info` 无任何 UI 提示，失败时静默强跳 `RunsScreen`）
  - `packages/paseo-plugin/client/screens/RunsScreen.tsx:598-745`（点击某 Run 的 `Details` 后，选中卡片无视觉高亮，详情固定在列表最底且不自动滚动）
  - `packages/paseo-plugin/client/command-center/ActivityView.tsx:630, 648, 662`（展开的共享笔记正文、日志正文与 JSON details `<Text>` 缺少 `selectable`，用户无法复制报错堆栈）
  - `packages/paseo-plugin/client/command-center/NextActionBanner.tsx:255-315`（Brief 目标、验收标准、风险列表 `<Text>` 缺少 `selectable`）
  - `packages/paseo-plugin/client/command-center/TasksView.tsx:383, 490, 672`（任务计划文本、验证命令行与审批摘要 `<Text>` 缺少 `selectable`）
- **复现路径**：
  1. 在 Command Center 执行 `Worktree GC`，界面毫无反应，用户误以为按钮坏了；
  2. 在 `RunsScreen` 有 4+ 条 Run 时（移动端尤其明显），点第 1 条的 `Details` 按钮，首屏纹丝不动；
  3. 用户在 `ActivityView` 展开错误详情想复制报错片段粘贴给 Captain，却无法选中文本。
- **根因分析**：缺少统一的轻量反馈闭环与 `ScrollView` 定位锚点；部分 `<Text>` 节点遗漏了 RN `selectable` 属性。
- **改造方案**：
  1. `index.client.tsx:408-427`：`gc-worktrees` 执行完成或失败后，若宿主 `context` 提供通知/toast API 则直接展示清理结果摘要（移除 `N` 个 worktree / `M` 条分支），否则打开 `RunsScreen` 并通过 query/store 传递一次性的可见反馈横幅（避免“成功无声、失败突跳”）；
  2. `RunsScreen.tsx:598-745`：为当前 `selectedRunId` 对应的 `SectionCard` 增加 `accent` 高亮边框 + `选中中` 标识，并在 `ScrollView` 上挂 `ref` 与详情卡 `onLayout` 坐标，点击 `Details` 时自动平滑滚动到详情区域（同时支持再次点击已选中卡收起详情）；
  3. 为 `ActivityView` 笔记/日志/JSON 详情、`NextActionBanner` Brief 正文与 `TasksView` 验证命令/输出/计划/审批摘要统一添加 `selectable`。
- **验收标准**：
  - Vitest 覆盖：`RunsScreen` 选中卡片高亮样式与再次点击折叠行为；`ActivityView`/`TasksView`/`NextActionBanner` 关键 `<Text>` 节点携带 `selectable: true`；`gc-worktrees` 成功/失败反馈分支单测覆盖。

---

#### UX-P2-03｜次要流转打磨（`confirm_brief` 双入口去重、历史 Run 可点击与 `approveTaskPlan` 精确匹配）
- **来源与关联 UC**：UC-16（`PARTIAL`）+ 源码深度审计（**在拍板勾选表中默认未勾选，供用户决定是否一并纳入**）
- **精确源码锚点**：
  - `packages/paseo-plugin/client/command-center/NextActionBanner.tsx:154-174, 330-357`（`confirm_brief` 态同时出现顶部的 `orch-next-action-primary-cta` 主按钮与 Brief 折叠框底部的 `orch-brief-open-captain-btn` 按钮，两者行为完全相同）
  - `packages/paseo-plugin/client/command-center/TasksView.tsx:766-798` & `LaunchWizardCard.tsx:140-150`（历史关闭 Run 列表仅纯静态展示，点击无法跳转查看详情）；`packages/paseo-plugin/client/screens/RunsScreen.tsx:162-166`（已支持读取 `params.runId` 自动选中目标 Run）
  - `packages/paseo-plugin/client/hooks/useOrchestratorState.ts:1555-1561` & `packages/protocol/src/run.ts:97`（`approveTaskPlan` 按 `a.status === "pending" && a.taskId === taskId` 查找，未校验 `a.kind === "plan"`，若同一任务同时存在 `risk_action` 与 `plan` 审批可能误批）
- **复现路径**：`awaiting_brief` 态下用户看到相邻两个指向同一会话的按钮；点击历史关闭 Run 卡片无响应；同任务并发存在 `risk_action` 与 `plan` 待审批时点击任务内联 `Approve plan` 可能命中错误审批 ID。
- **根因分析**：迭代叠加遗留重复 CTA 与非交互展示；`approveTaskPlan` 过滤条件偏宽。
- **改造方案**：
  1. `useOrchestratorState.ts:1555-1561`：将匹配条件收紧为 `a.status === "pending" && a.taskId === taskId && a.kind === "plan"`（此项安全修正极小，**强烈建议无论是否勾选 UX-P2-03 均在 Wave 0 顺手合入**）；
  2. `NextActionBanner.tsx`：当顶部主 CTA 已指向 `kickoff_run`（即打开 Captain）且 `briefOpen` 展开时，隐藏 Brief 框底部重复的 `orch-brief-open-captain-btn` 按钮；**严禁**改动顶部主 CTA 既有的 `testID="orch-next-action-primary-cta"`（保护 `workspace-panels.spec.ts` E2E 选择器），并在 `Slice-1A` 同步更新 `packages/paseo-plugin/test/command-center-skeleton.test.ts:1780-1782`；
  3. `TasksView.tsx` & `LaunchWizardCard.tsx`：为每条历史关闭 Run 卡片提供 `onPress` 跳转 `openScreen({ screenId: RUNS_SCREEN_ID, params: { runId: digest.runId } })`（复用 `RunsScreen.tsx:166` 既有 `params.runId` 读取逻辑）。
- **验收标准**：
  - Vitest 覆盖：同任务并存 `risk_action` + `plan` 审批时 `approveTaskPlan` 仅解决 `kind === "plan"` 审批；历史关闭 Run 卡片点击传递 `{ screenId: "runs", params: { runId } }` 且热区 `>= 44px`；`orch-next-action-primary-cta` 保持不变。

---

#### UX-P2-04｜自动化覆盖与回归体系补齐（`zh-CN` E2E、宽屏双视口与 UC-51 ～ UC-56）
- **来源与关联 UC**：UC-05 ～ UC-50 中 20 项可测 `PARTIAL` 盲区 + 新增 6 项核心能力（见第 6 节）
- **精确源码锚点**：
  - `e2e/mobile-web/playwright.config.ts`（当前仅配置英文 `light` / `dark` 两个 `390×844` 项目）
  - `e2e/mobile-web/fixtures/seeder.ts`（缺少 `waiting_dependency`、`evidence.commandsRun` 失败输出、多成员含活跃+退役成员的确定性种子）
  - `e2e/mobile-web/tests/{workspace-panels,sidebar-screens,command-center}.spec.ts`
- **复现路径**：`zh-CN` 模式、宽屏 Master-Detail、`waiting_dependency`、`RunsScreen` 详情与新建抽屉、`TeamsScreen` 子 Tab 编辑与自动保存等高频路径目前完全没有真实浏览器 E2E 兜底。
- **改造方案**：
  1. 在 `playwright.config.ts` 增加 `mobile-zh-light`（`390×844`, `locale: "zh-CN"`）与 `desktop-light`（`1280×800`）回归项目；
  2. 扩展 `seeder.ts` 构造确定性种子（含 `waiting_dependency` 任务、带 `commandsRun` 失败日志与 `outOfScopeViolations` 的任务、含 `working`/`idle`/`stalled`/`retired` 成员的团队）；
  3. 补齐 E2E 用例：健康卡不显示 `Retry`/`Upgrade`、`waiting_dependency` 分组、Members Tab 活跃/退役分组与点击跳动态、验证输出展开、ConfirmModal 取消/确认、`TeamsScreen` 宽屏双栏与窄屏单列、`RunsScreen` `+ New Captain` 抽屉与详情滚动、`ActivityView` 分页与 `zh-CN` 无英文枚举泄露；
  4. 同步更新 `docs/dev/USER_INTERACTION_CASES.md` 新增 `UC-51 ～ UC-56` 并复测刷新全量状态矩阵。
- **验收标准**：
  - `pnpm build && pnpm typecheck && pnpm lint:paseo-dom && pnpm lint:ui-i18n && pnpm test` 全绿；
  - 隔离 Paseo `0.23.0` Playwright E2E（含 Light/Dark `390×844`、`zh-CN`、`1280×800` 宽屏）`0 failed`，且分层 `4.5:1 / 3.0:1` 对比度断言全绿。

---

## 4. 克制边界与 Non-Goals（本轮明确不做清单）

为保证本轮 L2 交互打磨 **高杠杆、低回归、零内核风险**，明确冻结以下边界——以下事项 **不纳入** 本轮改造范围：

1. **零协议破坏与零后端内核改动**：
   - 不修改 `packages/protocol/src/**` 任何 Zod Schema 或持久化事件结构；
   - 不新增或破坏性变更 `packages/paseo-plugin/shared/rpc.ts` 与 `packages/server/**` 任何 RPC 契约；
   - 不修改 `packages/core/**`（状态机/门控/命名）与 `packages/isolation/**`（Worktree/KernelVerifier/MergeQueue）核心执行逻辑。所有 15 项优化完全基于现有 `orch.run.detail`、`orch.runs.list`、`orch.catalog` 与 `orch.run.control` 投影实现。
2. **不绕过或硬改 Paseo 宿主与 React Native Web 平台限制**：
   - **UC-03**（`PluginHeaderButtonContribution` 不支持自定义 `data-testid`）：属于 Paseo 插件 API 约束，E2E 继续使用语义化 `aria-label` 定位，不向宿主 DOM 注入 hack；
   - **UC-07**（RNW 未将 `accessibilityState.checked` 透传为 DOM `aria-checked`）：属于 RNW 底层映射行为，保持 `accessibilityRole`/`accessibilityState` 正确即可，严禁引入 DOM 操作绕过 `pnpm lint:paseo-dom`；
   - **UC-05 / UC-09 / UC-10 / UC-35 / UC-49**（隔离 Paseo `0.23.0` 测试 HOME 无外部 LLM Provider 凭据导致 Composer/时间线门控）：本轮不伪造凭据、不旁路宿主执行审批；若需解除上述 2 个 E2E skip，留待后续独立基础设施任务接入可控 Mock Provider；
   - **UC-13**（工作区层面仅支持 Captain 单角色 Profile 换绑）：这是 Baton “工作区仅绑定队长、成员路由统一由全局 Teams & Routing 管理”的架构决策，不退回多角色独立绑定表单。
3. **不做非需求的重型功能扩张或视觉推翻**：
   - 不引入外部 UI 框架、不写原生 CSS/DOM（保持 `pnpm lint:paseo-dom` 零违规）；
   - 不将 `TeamsScreen` 拆分为多套独立宿主路由页，不新增自定义主题配色器；
   - 不在指挥舱内嵌成员实时终端流、可视化节点拖拽连线图或全量 Git Diff 查看器（成员详情仍通过「打开会话」一键直达 Paseo 原生 Agent 会话）。
4. **严格保护既有测试选择器契约**：
   - 除明确列出的 `RunPill` 点击行为与 4 行速览断言更新（剥离至 `run-pill.test.ts` 的原 `tasks-view.test.ts:1112-1650` 含 `:1288-1296` 及 `contracts.test.ts:1135-1155, 2472-2476, 2696-2721, 2743-2756, 5227-5300`）、`TeamsScreen` 概览/确认/多行高度单测更新（剥离至 `teams-screen.test.ts` 的原 `contracts.test.ts:1008-1023, 1171, 4689-4706, 5102-5226`）及 ARIA 语义修正外，保留所有现有 `orch-*`、`teams-*`、`runs-*` `testID` 向后兼容（特别是 `NextActionBanner` 顶部主按钮必须保留 `orch-next-action-primary-cta`）。

---

## 5. L2 分阶段实施切片与文件互斥矩阵（Wave 0 → Wave 3）

为支持多成员在隔离 Worktree 中**高效并行交付且零合并冲突**，本计划将全部改造拆分为 **4 个波次、10 个严格文件互斥的实施切片**。

### 5.1 波次依赖拓扑

```mermaid
flowchart LR
  subgraph W0["Wave 0: 共享契约与基础原语（并行）"]
    S0A["Slice-0A\n契约 / i18n / 状态Hook / 入口"]
    S0B["Slice-0B\nui-kit热区 / ConfirmModal / MasterDetailSplit"]
  end

  subgraph W1["Wave 1: 指挥舱升级 & RunPill速览（4路并行）"]
    S1A["Slice-1A\nMembers Tab + Header控制 + Banner"]
    S1B["Slice-1B\nTasksView验证输出 + Cancel确认 + 错误关闭"]
    S1C["Slice-1C\nDeliver前置门禁 + Activity/Inbox对比度与ARIA"]
    S1D["Slice-1D\nRunPill速览Popover + CaptainToggle对比度"]
  end

  subgraph W2["Wave 2: 全局配置与运行屏重构（2路并行）"]
    S2A["Slice-2A\nRunsScreen二次确认 + 详情高亮滚动"]
    S2B["Slice-2B\nTeamsScreen概览重构 + 宽屏Master-Detail"]
  end

  subgraph W3["Wave 3: 门禁升级与回归闭环（2路并行）"]
    S3A["Slice-3A\nE2E 4.5:1门限 + zh-CN/宽屏/盲区补齐"]
    S3B["Slice-3B\nUSER_INTERACTION_CASES.md UC-51..56同步"]
  end

  S0A --> S1A
  S0A --> S1B
  S0A --> S1C
  S0A --> S1D
  S0B --> S1A
  S0B --> S1B
  S0B --> S1C
  S0B --> S1D

  S0A --> S2A
  S0B --> S2A
  S0A --> S2B
  S0B --> S2B

  S1A --> S3A
  S1B --> S3A
  S1C --> S3A
  S1D --> S3A
  S2A --> S3A
  S2B --> S3A
  S3A --> S3B
```

> **并行度前提与说明**：**必须先在 Wave 0 (`Slice-0A`) 完成既有强耦合 UI 渲染测试从 `contracts.test.ts` 与 `tasks-view.test.ts` 的彻底剥离**（分别迁入 `run-pill.test.ts`、`runs-screen.test.ts`、`teams-screen.test.ts`），并将 `OrchestratorPanelViewModel.memberGroups?` / 新 badge 字段在 `Slice-0A` 设为可选以兼容 `command-center-skeleton.test.ts:308-338`。满足该前置条件并合入 Wave 0 后，**Wave 1（4 切片）与 Wave 2（2 切片）全部 6 个切片均不再触碰 `contracts.test.ts`，写文件集合两两真正零交集**，团队可按需选择「先 Wave 1 后 Wave 2」稳健推进或「Wave 1 + Wave 2 合并 6 路并发」提速。

### 5.2 切片详单与严格文件互斥矩阵

> **硬性互斥规则**：同一波次内任何两个切片的 `独占写文件范围（inScope）` **交集必须为空**。所有 `i18n.ts` 文案键、`ui-contracts.ts` 跨切片接口（含 `DeliverViewProps.runStatus`、`TasksViewProps.onOpenClosedRun/onDismissActionError`、`CompactTeamHeaderProps` 控制回调与可选 `OrchestratorPanelViewModel.memberGroups?`）以及 `contracts.test.ts` 中针对 `RunPill` / `RunsScreen` / `TeamsScreen` 的 UI 渲染测试拆分统一在 **Wave 0 (`Slice-0A`)** 一次性完成，彻底消除后续所有波次的跨切片文件与单测耦合冲突。

| 波次 | 切片 ID | 覆盖优化项 | 建议角色 | 独占写文件范围（`inScope`，同波严格互斥） | 核心交付与注意事项 |
| :---: | :--- | :--- | :--- | :--- | :--- |
| **W0** | **`Slice-0A`** | `UX-P0-02/04/05`<br>`UX-P1-01`<br>`UX-P2-01/02/03`（基座与单测解耦） | `lead-engineer` | - `packages/paseo-plugin/shared/ui-contracts.ts`<br>- `packages/paseo-plugin/client/i18n.ts`<br>- `packages/paseo-plugin/client/hooks/useOrchestratorState.ts`<br>- `packages/paseo-plugin/index.client.tsx`<br>- `packages/paseo-plugin/test/contracts.test.ts`（剥离 RunPill/RunsScreen/TeamsScreen UI 渲染测试，含 `:2696-2721` & `:2743-2756` run-pill 点击断言）<br>- `packages/paseo-plugin/test/tasks-view.test.ts`（剥离 `:1112-1650` 含 `:1288-1296` 的 RunPill/CaptainToggle 测试块）<br>- `packages/paseo-plugin/test/run-pill.test.ts`（**新增**：承接 `tasks-view.test.ts:1112-1650` 与 `contracts.test.ts:1075-1156, 2419-2578, 2696-2721, 2743-2756, 5227-5300`）<br>- `packages/paseo-plugin/test/runs-screen.test.ts`（**新增**：承接 `contracts.test.ts:3055-3270, 4304-4530`）<br>- `packages/paseo-plugin/test/teams-screen.test.ts`（**新增**：承接 `contracts.test.ts:1008-1023, 1157-1175, 4531-4800, 5102-5226`） | 一次性冻结全部跨切片接口（`OrchestratorTabId` 加 `"members"`、`OrchestratorPanelViewModel.memberGroups?` & `badges.membersAttentionCount?` 设为可选以免打断 `command-center-skeleton.test.ts:308-338`、`TaskCardItem.verificationEvidence/reviewVerdict`、`DeliverViewProps.runStatus?: RunStatus`、`TasksViewProps.onOpenClosedRun/onDismissActionError`、`CompactTeamHeaderProps` 生命周期控制回调）与 11 文件全量中英文 i18n key（保持 `en.taskStatus.doing="doing"` 兼容 `contracts.test.ts:3580`、`en.memberState.effortSuffix=" · effort {{effort}}"` 兼容 `contracts.test.ts:1028`）；`index.client.tsx:50-54, 91` 同步支持 `"members"`；`useOrchestratorState` 投影 `memberGroups`（含 `run.teamTopology ?? rawTopologies.find(...)` 回退，`packages/protocol/src/run.ts:160`）、动态计算 `showDeliverTab`（L1/L2 隐去、L3 或含 `integrationBranch`/`mergeQueue` 时展示）、统一 `unreadErrorCount` 口径、**新增封装并导出** `pauseRun/resumeRun/closeRun/resumeCaptainWake`（基于 `:1010` 私有 `controlRun`）、修复 `approveTaskPlan` 精确匹配 `kind === "plan"`；`gc-worktrees` 补齐用户可见反馈。 |
| **W0** | **`Slice-0B`** | `UX-P0-01`<br>`UX-P1-03`<br>`UX-P1-05`<br>`UX-P2-01`（`ui-kit`） | `frontend-engineer` | - `packages/paseo-plugin/client/ui-kit.tsx`<br>- `packages/paseo-plugin/client/components/ConfirmModal.tsx`（**新增**）<br>- `packages/paseo-plugin/client/components/MasterDetailSplit.tsx`（**新增**）<br>- `packages/paseo-plugin/client/components/DraftNumericInput.tsx`<br>- `packages/paseo-plugin/test/ui-primitives.test.ts`（**新增**） | 纠偏 `TierChip`/`ActionButton`/`TabBar`/`DraftNumericInput` 移动端 `>= 44px` 热区；中文化 `ui-kit.tsx:265` `formatMemberModel` 的 `effort` 后缀（保持英文输出兼容 `contracts.test.ts:1028`）；基于 Paseo `<Modal>` 实现统一 `ConfirmModal`；实现纯 RN `onLayout` 驱动的 `MasterDetailSplit`（`containerWidth >= 840px` 宽屏双栏：左 `260–300px` 滚动目录 + 右 `maxWidth: 720px` 完整表单；`< 840px` 窄屏退化单列）。 |
| **W1** | **`Slice-1A`** | `UX-P0-04`（头部）<br>`UX-P0-05`（传 `runStatus`）<br>**`UX-P1-01`（重点 #1）**<br>`UX-P1-04`（Banner）<br>`UX-P2-01/02/03` | `frontend-engineer` | - `packages/paseo-plugin/client/command-center/MembersView.tsx`（**新增**）<br>- `packages/paseo-plugin/client/command-center/OrchestratorPanel.tsx`<br>- `packages/paseo-plugin/client/command-center/CompactTeamHeader.tsx`<br>- `packages/paseo-plugin/client/command-center/NextActionBanner.tsx`<br>- `packages/paseo-plugin/client/command-center/LaunchWizardCard.tsx`<br>- `packages/paseo-plugin/test/command-center-skeleton.test.ts`<br>- `packages/paseo-plugin/test/members-view.test.ts`（**新增**） | 交付指挥舱 4 Tab 与 `MembersView`（活跃/挂靠任务成员置顶、折叠退役、复用 `MemberStateNode`/`:276` 与 `formatMemberModel`）；`OrchestratorPanel` 向 `DeliverView` 透传 `runStatus={vm.activeRun.status}`、向 `TasksView` 透传 `onDismissActionError` 与 `onOpenClosedRun`；`CompactTeamHeader` 增补 Pause/Resume/Resume Wake/Close（接入 `ConfirmModal`）并中文化 `:87` mode；移除 `NextActionBanner` 平静条 `alert` 语义、Brief `selectable`、隐藏重复 `orch-brief-open-captain-btn`（保留 `orch-next-action-primary-cta` 并同步 `command-center-skeleton.test.ts:1780-1782`）；历史 Run 传 `{ screenId: "runs", params: { runId } }` 跳转。 |
| **W1** | **`Slice-1B`** | `UX-P0-01`（Cancel）<br>`UX-P0-02`<br>`UX-P0-04`（错误关闭）<br>`UX-P1-04`（任务卡）<br>`UX-P2-01/02/03` | `frontend-engineer` | - `packages/paseo-plugin/client/command-center/TasksView.tsx`<br>- `packages/paseo-plugin/test/tasks-view.test.ts` | 放宽 `:445` 外层渲染守卫（`verifyCommands.length > 0 || verificationEvidence != null || reviewVerdict != null`）并交付 `KernelVerifier` 实际命令输出（退出码/耗时/stdoutTail/stderrTail/越界路径）与 `reviewVerdict.findings` 折叠详情；活跃任务 Cancel 接入 `ConfirmModal`；修复 `:845` 托管 `actionError` 关闭按钮；修复卡片嵌套 `button` 与验证按钮无障碍标签；中文化状态与元信息（保留英文 `taskStatus.doing="doing"` 兼容 `contracts.test.ts:3580`）、补齐 `:383, 490, 672` `selectable`。 |
| **W1** | **`Slice-1C`** | `UX-P0-05`（Deliver）<br>`UX-P1-04`（Deliver/Activity）<br>`UX-P1-06`（Inbox）<br>`UX-P2-01/02` | `frontend-engineer` | - `packages/paseo-plugin/client/command-center/DeliverView.tsx`<br>- `packages/paseo-plugin/client/command-center/ActivityView.tsx`<br>- `packages/paseo-plugin/client/inbox/InboxCard.tsx`<br>- `packages/paseo-plugin/test/deliver-view.test.ts`<br>- `packages/paseo-plugin/test/activity-inbox.test.ts` | `DeliverView` 基于 `runStatus !== "active"` / 未决冲突 / 脏树 / 0 提交四项前置门禁禁用提交并展示阻塞说明、移除外层 `button`、队列 7 态中文化；`ActivityView` 折叠头改为 `role="button"`、`:480, 501` 分类/级别中文化、`:630, 648, 662` 补齐 `selectable`；`InboxCard` 全量接入 `resolveReadableTextOnSurface` 对比度校正并中文化 `:1200` 溢出计数。 |
| **W1** | **`Slice-1D`** | **`UX-P0-03`（重点 #2）**<br>`UX-P1-06`（RunPill/Captain）<br>`UX-P2-01` | `frontend-engineer` | - `packages/paseo-plugin/client/chrome/RunPill.tsx`<br>- `packages/paseo-plugin/client/chrome/CaptainToggle.tsx`<br>- `packages/paseo-plugin/test/run-pill.test.ts` | 反转 `RunPill` 有 Run 态默认弹出 **严格 4 行速览 Popover（宽 `280–320px`、高 `<= 220px`、零滚动、零表单）**：Row 1 标题+档位+状态点 / Row 2 进度条+计数+最多 2 枚活跃角色胶囊 / Row 3 条件阻塞槽（健康隐藏，最多 1 个原地救急按钮）/ Row 4 `[去 Captain 对话]`（已在会话隐藏）+ `[打开指挥舱 →]`；修复 `:394` `resolveRunPillTargetTab` 漏传 `detail`；补齐 `RunPillPopover`（`:1039, 1241, 1301`）与 `CaptainToggle`（`:118` Check 图标 + `:246` 错误标题）对比度校正、`approval.kind` 中文化；在 `run-pill.test.ts` 同步更新已剥离的原 `tasks-view.test.ts:1112-1650`（含 `:1288-1296`）与 `contracts.test.ts:1135-1155, 2472-2476, 2696-2721, 2743-2756, 5227-5300` 断言（零触碰 `contracts.test.ts`）。 |
| **W2** | **`Slice-2A`** | `UX-P0-01`（Runs）<br>`UX-P2-01/02` | `frontend-engineer` | - `packages/paseo-plugin/client/screens/RunsScreen.tsx`<br>- `packages/paseo-plugin/test/runs-screen.test.ts` | `Close` 与两处 `Worktree GC` 接入 `ConfirmModal`（复用 `runsScreen.confirmClose*`/`gcConfirm*`）；中文化 `:128-129, 833` `taskSummary`、`:465, 714` `Worktree GC` 与 `:835` `MergeQueue`；选中 Run 卡片 `accent` 高亮边框 + 自动滚动至详情面板 + 再次点击收起；在 `runs-screen.test.ts` 同步更新已剥离的既有断言（零触碰 `contracts.test.ts`）。 |
| **W2** | **`Slice-2B`** | `UX-P0-01`（Teams）<br>**`UX-P1-02`（重点 #3）**<br>**`UX-P1-03`（重点 #4）**<br>`UX-P1-05`（Teams热区）<br>`UX-P2-01` | `frontend-engineer` | - `packages/paseo-plugin/client/screens/TeamsScreen.tsx`<br>- `packages/paseo-plugin/test/teams-screen.test.ts` | 右上角常驻 `[✨ AI 定制]` 全局抽屉（默认折叠）；`Overview` 瘦身为 `<= 240px` 名片卡（删冗余档位大卡片）；`Tiers`/`Anchors`/`Dynamic`/`Host Routes` 全量接入 `MasterDetailSplit`（`containerWidth >= 840px` 左 `260–300px` 滚动目录 + 右 `maxWidth: 720px` 完整表单；`< 840px` 窄屏单列，保留稳定 `anchorStableIds`/`dynamicStableIds` key）；4 处高危删/重置接入 `ConfirmModal`；补齐 44px 移动端热区（`:245` 保留 `multiline ? 88 : (layout.compact ? 44 : 38)` 防止压扁多行框）与 `Provider`/`Fallback #N` 中文化；在 `teams-screen.test.ts` 同步更新已剥离的原 `contracts.test.ts:1008-1023, 1171, 4689-4706, 5102-5226` 断言（零触碰 `contracts.test.ts`）。 |
| **W3** | **`Slice-3A`** | `UX-P1-06`（E2E 门限）<br>`UX-P2-04` | `qa-engineer` | - `e2e/mobile-web/playwright.config.ts`<br>- `e2e/mobile-web/fixtures/app.ts`<br>- `e2e/mobile-web/fixtures/seeder.ts`<br>- `e2e/mobile-web/tests/workspace-panels.spec.ts`<br>- `e2e/mobile-web/tests/sidebar-screens.spec.ts`<br>- `e2e/mobile-web/tests/command-center.spec.ts` | 升级 `expectThemeReadable` 至分层 WCAG AA（正文 `4.5:1` / 大字与图标 `3.0:1`）；增配 `zh-CN` 与桌面 `1280×800` 双视口项目；补齐 Members Tab、验证输出展开、ConfirmModal、宽屏 Master-Detail、`waiting_dependency` 等实机 E2E。 |
| **W3** | **`Slice-3B`** | `UX-P2-04`（文档同步） | `qa-engineer` / `architect` | - `docs/dev/USER_INTERACTION_CASES.md` | 新增 `UC-51 ～ UC-56` 用例条目，按最新实测结果刷新全量 UC-01..56 验证矩阵与覆盖统计。 |

### 5.3 每个切片的统一验证门禁

- **Wave 0 / Wave 1 / Wave 2 所有代码切片强制通过**：
  ```bash
  pnpm build && pnpm typecheck && pnpm lint:paseo-dom && pnpm lint:ui-i18n && pnpm test
  ```
- **Wave 3 端到端全量验收门禁**（隔离 Paseo `0.23.0` 守护进程，不污染用户主目录）：
  ```bash
  pnpm build && pnpm typecheck && pnpm lint:paseo-dom && pnpm lint:ui-i18n && pnpm test && \
  PASEO_BIN=/home/billy/.local/bin/paseo \
  PLAYWRIGHT_BROWSERS_PATH=/home/billy/Projects/personal/orchestrator/e2e/mobile-web/.browsers \
  node e2e/mobile-web/scripts/run-playwright.mjs test
  ```
- **独立对抗审查规则**：每个实现切片完成后均需由独立 `reviewer` 核验 `git diff` 未越界、无 DOM hack、无硬编码中英文混排、无热区回退与无对比度退化。

---

## 6. 新增用户级交互用例规划（UC-51 ～ UC-56）与审阅拍板指引

Wave 3 `Slice-3B` 将在 `docs/dev/USER_INTERACTION_CASES.md`（当前基线为 UC-01 ～ UC-50）中正式追加以下 6 条用户级端到端用例，覆盖本轮全部新增交互能力：

| 用例编号 | 标题 | 对应优化项 | 核心断言点 |
| :---: | :--- | :---: | :--- |
| **UC-51** | 指挥舱「成员（Members）」Tab 按成员分组、职责/模型展示与退役折叠 | `UX-P1-01` | 活跃与遗留任务成员置顶排序、模型/思考档位/宿主显示准确（含 `teamTopology` 缺省回退）、退役成员默认折叠、点击任务跳 `Activity` 聚焦 `taskId`、点击打开会话携带跨机 `serverId` |
| **UC-52** | `RunPill` 轻量「速览（Quick Peek）」Popover 与按需直达指挥舱指定 Tab | `UX-P0-03` | 点击 `RunPill` 默认弹出 Popover 不挤占右侧面板；展示进度/活跃成员/阻塞摘要；低频设置默认折叠；点击主 CTA 与快捷入口关闭 Popover 并精准打开 `tasks`/`members`/`deliver` Tab |
| **UC-53** | 高危不可逆操作二次确认 Modal 拦截与防误触闭环 | `UX-P0-01` | `RunsScreen` Close/GC、`TeamsScreen` Remove/Reset、`TasksView` Cancel 与 `CompactTeamHeader` Close 均弹出确认框；取消零副作用；确认防双击执行一次 |
| **UC-54** | `TasksView` `KernelVerifier` 验证命令输出、越界路径与审查意见展开 | `UX-P0-02` | 放宽外层守卫后，无 `verifyCommands` 的 `review`/`artifact-bundle` 任务同样可展开；失败任务可见退出码、耗时、`stderrTail`/`stdoutTail`（`selectable`）、越界路径红框与 `reviewVerdict.findings`；无证据时回退静态命令预览 |
| **UC-55** | `TeamsScreen` 概览分层重构与 AI 助手默认折叠 | `UX-P1-02` | 桌面与移动首屏 AI 助手默认折叠；顶部拓扑健康摘要准确计数且可点击跳转；`Orchestrator Tier` 默认折叠；危险操作隔离至底部危险区 |
| **UC-56** | `TeamsScreen` 宽屏 Master-Detail 双栏与窄屏单列响应式切换 | `UX-P1-03` | `1280×800` 下 `Tiers`/`Anchors`/`Dynamic`/`Host Routes` 呈左列表右详情双栏且默认选中首项；`390×844` 下平滑退化为单列手风琴且零横向溢出 |

---

### 定稿说明

本方案已融合 Carbon 对 Baton v1.1 三大议题的最终裁决（`note:carbon-v1-1-rulings`，用户已确认），可作为后续按 **Wave 1 → Wave 2 → Wave 3** 分波实施的基线文档。文档互链：[USER_INTERACTION_CASES.md](./USER_INTERACTION_CASES.md) · [RFC_L1_L2_INPLACE_MODES.md](./RFC_L1_L2_INPLACE_MODES.md) · [RFC_STALL_TRIAGE_SIDECAR.md](./RFC_STALL_TRIAGE_SIDECAR.md)。

