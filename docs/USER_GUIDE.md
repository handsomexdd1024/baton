# Baton v1.2.0 详细使用说明与运维调优手册

本手册基于 **Baton v1.2.0**（`@baton/*` 5 包 Monorepo）真实代码实现编写，面向日常使用 Baton 推进多智能体研发的开发者、配置异构模型路由与上下文压缩（DCP / `billion-context`）的技术负责人，以及执行跨机验收与排障的运维工程师。

> **v1.2.0 新增能力摘要**
> - **支柱一（CI/CD、`test:quiet` 与 Verifier 输出预算）**：新增 GitHub Actions 双 Job 工作流（[`.github/workflows/ci.yml`](../.github/workflows/ci.yml)：`static-and-unit` 与按路径过滤的 4 路 `mobile-web-e2e` 矩阵）；新增 `pnpm test:quiet`（`NO_COLOR=1 CI=true vitest run --reporter=dot --silent=true`）；`verifier.ts` 新增 `DEFAULT_VERIFIER_OUTPUT_BUDGET`（`passMaxChars: 240`、`failHeadChars: 512`、`failTailChars: 1_536`），在 `KernelVerifier`、`MergeQueue` 冒烟与 `executeDeliverWithGate` 中默认启用（`runShellCommand` 无参调用仍保持 `TAIL_CHAR_LIMIT = 4_096`）；`CommandRunResultSchema` 扩展可选 `stdoutBytes`、`stderrBytes`、`truncated`。
> - **支柱二（`.baton/verify.yaml` 4 槽位与受保护分支交付门禁）**：支持跨技术栈 4 槽位 `typecheck` / `lint` / `unit` / `e2e`（回退 `.orchestrator/verify.{yaml,yml}` 与零子进程静态 `probeRepoVerifyConfig` 自动探测 Node/Python/Rust/Go）；`MODE_POLICY_TABLE` 扩展 `verificationPolicy`；`routeCaptainTool` 在 `safeParse` 前精确探测 `verifyCommandsProvided`；共享 `executeDeliverWithGate` 统一接入 3 个交付入口，在锁外临时 detached worktree 试合并与全量验证，并以锁内 `withRunLock` CAS 防提交漂移。
> - **支柱三（`RunOverlay`、Typed Patch 配置辅助与语义 Diff 抽屉）**：新增仅驻留 `RunState.runOverlay` 的临时 `RunOverlay`（禁覆写 `toolPolicy`、`reviewQuorum` 仅允许收紧）；`orch.teams.assist` 支持强类型 `mode="patch"`（7 类 `ConfigPatchOpSchema`）、内存草稿工具 `orch_config_propose_patch` 与对 `orch_config_save` 的硬拦截、纯 DI Dry-Run 校验器 `runConfigAssistDryRun`、4 个零 LLM 快捷配方（`cost_saver` / `max_quality` / `fast_iteration` / `enable_hetero_review`）、双 revision 原子 `orch.teams.assist.apply`（共 **22 RPC** + 1 订阅）以及 `TeamsScreen` 语义 Diff 预览抽屉。
> - **实测验收基线**：Vitest **`54/54` 文件 `685/685` 用例全绿**（`pnpm test:quiet`）；`pnpm lint:paseo-dom` 0 违规；`pnpm lint:ui-i18n` **25 文件 0 违规**；Playwright E2E 套件包含 7 个 spec 文件、4 套 project（历史 v1.1.0 实测基线：`33 passed / 2 skipped / 0 failed`）。

---

## 目录

1. [安装、升级与平滑迁移说明](#1-安装升级与平滑迁移说明)
2. [从启动到交付：日常标准工作流](#2-从启动到交付日常标准工作流)
3. [L0–L3 协作档位、人工门禁与高阶任务控制](#3-l0l3-协作档位人工门禁与高阶任务控制)
4. [全端 UI 界面深度导览](#4-全端-ui-界面深度导览)
5. [队长与成员 MCP 工具完整速查表](#5-队长与成员-mcp-工具完整速查表)
6. [异构模型团队拓扑与 `billion-context` (DCP) 生产级协同调优](#6-异构模型团队拓扑与-billion-context-dcp-生产级协同调优)
7. [跨主机协同与远端 Windows CUA 桌面实测接线](#7-跨主机协同与远端-windows-cua-桌面实测接线)
8. [配置目录优先级、CLI 命令与常见故障排查](#8-配置目录优先级cli-命令与常见故障排查)

---

## 1. 安装、升级与平滑迁移说明

### 1.1 环境前置要求
- **操作系统**：Linux / macOS / Windows（跨机协同推荐 Linux 作为主控 `coordinator`，Windows 11 作为 `worker-only` GUI/CUA 测试节点；Windows 节点请确保系统级 `PATH` 中已安装 `Git for Windows` 以避免 `spawn git ENOENT`）。
- **运行时**：Node.js `>= 22.0.0`、pnpm `>= 12.0.0`、Paseo `>= 0.22.1`（推荐使用 `0.23.0+`）。

### 1.2 构建与插件挂载
```bash
# 1. 安装依赖并构建全仓 5 个包
pnpm install
pnpm build

# 2. 运行本地完整性门禁（可选但推荐）
pnpm typecheck && pnpm lint:paseo-dom && pnpm lint:ui-i18n && pnpm test

# 3. 注册进 Paseo Daemon（若已安装旧版，按宿主指引执行插件添加或显式 reload）
paseo plugin add ./packages/paseo-plugin
```

### 1.3 从旧版 `orchestrator` 无感平滑迁移说明
Baton 在初版 `1.0.0` 发布时对包作用域（`@baton/*`）、插件 ID（`"baton"`）与 CLI（`baton`）完成了品牌升级，在 `v1.2.0` 中继续保持这套**零破坏回退兼容链**：
- **配置目录自动发现**：`resolveConfigDir()` 按 `BATON_CONFIG_DIR` → `ORCH_CONFIG_DIR` → `~/.config/baton`（若已存在）→ **`~/.config/orchestrator`（若已存在则直接无缝复用！）** → 全新默认 `~/.config/baton` 的顺序解析。你此前调优好的 `logical-teams.json`、`host-routes.json` 与 `workspace-teams.json` 无需手动搬迁即可自动生效。
- **工作区与 CLI 兼容**：仓库内置团队模板优先读取 `.baton/teams/` 并自动回退 `.orchestrator/teams/`；验证配置优先读取 `.baton/verify.{yaml,yml}` 并自动回退 `.orchestrator/verify.{yaml,yml}`（缺失时回退至零子进程静态自动探测）；CLI 同时提供 `baton` 主命令与 `orch` 兼容别名。
- **协议层恒定兼容**：为保护模型训练先验、历史快照与 DCP 工具保护规则，底层 MCP 工具短名（`orch_*` / `member_*`）、时间线传输标签（`<orchestrator_inbox>`）、插件内部 RPC 名（`orch.*`）与工作区元数据键（`orchestrator.teamConfig`）均完整保留不变。

---

## 2. 从启动到交付：日常标准工作流

### 2.1 三种启动 Captain 的方式
1. **工作区统一指挥舱（最推荐，≤2 次点击）**：打开代码仓库工作区 → 点击右上角顶栏 **「Baton 指挥舱」**（`Cpu` 图标）→ 在启动向导卡片中选择团队模板（如 `mixed-team`）与协作档位（`L1` / `L2` / `L3`）→ 点击 **「启动 Captain」**。
2. **全局运行屏新建**：点击左侧栏 **「Baton 运行」** → 展开顶部 **「+ 新建 Captain」** 抽屉 → 指定目标工作区、团队模板、档位与门禁后一键拉起。
3. **普通会话框就地预设**：在任意普通聊天输入框底部点击 **「团队模板」** 按钮（`Users` 图标），在弹窗内设定当前会话的团队、档位与验收门禁后直接输入需求发送。

### 2.2 待命态闭环（防止空跑与重复建队）
点击「启动 Captain」后，系统会创建标题形如 `Captain L2 · mixed-team`（同工作区多实例自动编号为 `Captain L2 #2 · mixed-team`，适配窄标签栏）的专属会话，此时尚未产生空壳 Run，界面提供三重清晰引导：
- **输入框上方待命药丸**：显示 `Captain · L2 待命`，点击可呼出指挥舱；
- **对话底部引导条**：提示在当前对话直接输入工程目标；
- **指挥舱待命卡**：展示当前就绪的 Captain 状态与「前往 Captain 对话」快捷跳转，防止误点重复拉起多个队长。

### 2.3 简报对齐、隔离施工、独立验审与一键交付
1. **自动语义命名与简报确认（L2/L3 `brief-confirm`）**：输入目标后，Captain 调用 `orch_run(create)` 与 `orch_run(brief)`（系统自动提取目标首句派生可读运行名并附上 `· L2` / `· L3` 徽标）。指挥舱顶部 `NextActionBanner` 会立刻弹出可折叠的 **简报预览卡**（含目标、验收标准、风险与预计角色）。你在聊天框回复确认意见后，Captain 调用 `orch_run(kickoff)` 正式扇出并行任务（内核具备**防自言自语校验**，无真实用户确认回复直接调用 `kickoff` 会被 `ERR_BRIEF_UNCONFIRMED` 拦截）。
2. **两阶段执行与自动修复（L3 `contract`）**：
   - **阶段一**：`researcher-*` 只读测绘并写 `SharedNotes` → `architect` 冻结接口契约与文件级预拆表 → 单例 `lead-engineer` 快速落盘 `light` 级极简骨架。
   - **阶段二**：Captain 动态注入 `contract` 编码切片；每个写者在独立 `git worktree` 中增量落盘，提交 `member_task(done)` 时由控制面 `KernelVerifier` 亲自校验变更范围、秘密文件红线并实跑测试命令；随后自动派发异构独立 `reviewer`（`L`/`X` 核心切片自动触发 `reviewQuorum = 2` 双席并审）。若打回 `needs_revision`，内核自动合并审查意见并在原 Worktree 上派生 `repair -> rereview` 闭环（默认最多 2 轮）。
3. **串行合并与一键 `Deliver`**：过审切片自动进入 `MergeQueue`，在临时集成树上串行 `rebase`（或 `merge`）入集成分支 `orch/<runId>/main` 并跑冒烟命令，同时自动归档已完工的子智能体会话。全部绿灯后，在指挥舱 **「交付」** 页点击 **「交付至 `<目标分支>`」** 即可安全快进合入你的主开发分支。
4. **默认保队复用**：一轮需求交付后，Baton **默认保持 Run 活跃并保留团队配置**，你可以直接在同一个 Captain 会话中继续提出下一阶段需求；仅在确实需要彻底解散团队时，才执行关闭操作（底层强制校验 `confirmDisband: true`）。

---

## 3. L0–L3 协作档位、人工门禁与高阶任务控制

### 3.1 四档策略矩阵（`MODE_POLICY_TABLE` 硬护栏）

| 策略项 | L0 (`none`) | L1 (`delegation`) | L2 (`team`) | L3 (`contract`) |
| :--- | :--- | :--- | :--- | :--- |
| **默认 / 锁定门禁** | `auto`（锁定） | `auto`（锁定） | `brief-confirm`（可切） | `brief-confirm`（可切） |
| **跳过简报与 Kickoff** | `true` | `true` | `false` | `false` |
| **最大活跃任务 / 并发写者** | `0` / `0` | **`4` / `1`** | 无限制 / **`3`** | 无限制 / 无限制 |
| **允许任务等级** | — | 仅 `light` | `light`、`contract` | `light`（仅阶段一）、**阶段二写强制 `contract`** |
| **物理写隔离策略** | 主工作区 | 仅 `shared-soft`（禁 Worktree） | **原地 `shared-soft` + `inScope` 派发锁 + `VerifyMutex`**（可显式 `remote-*`，禁自动建/升 `worktree`） | 强制 `worktree` / `remote-env` / `remote-git` |
| **共享笔记 (`SharedNotes`)** | 禁用 | 启用 | 启用 | 启用 |
| **独立审查与合并队列** | 禁用 | 禁用 | 允许审查；**禁用 `MergeQueue`**（隐藏 `DeliverView` Tab） | **强制独立审查后方可入 `MergeQueue`** |
| **核心切片异构双审** | — | — | 可选显式指定 | **`L` / `X` 难度默认 `reviewQuorum = 2`** |

> **动态升降档守卫**：在 L1 尝试突破 4 任务/单写者上限，或在 L1/L2 请求 `worktree` / `MergeQueue` 时，内核会返回 `ERR_TIER_LIMIT` 并指引升档；而在 L2 下，超过 3 并发写者上限或发生 `inScope` 重叠时并不在建图阶段报错，自动派发会由 `shared-soft` 派发锁排队延后（显式 `member_task(claim)` 触发并发写上限返回 `ERR_CONCURRENCY_LIMIT`，作用域重叠返回 `ERR_LEASE_CONFLICT`）。在存在未合入 Worktree、活跃 `contract` 租约、待审任务或非空合并队列时，内核严禁向低档位降级，杜绝状态丢失。升级到 L3（`contract`）前，还需先清空在途的 `shared-soft` 写租约，且不存在不兼容的非终态阶段二写任务。

### 3.2 三种 Run 级人工门禁与任务级“先审计划再写盘”
- **Run 级门禁（`HumanGate`）**：
  - `auto`：全自动推进（适合 L1 快速委派，或配置了 `budget` 预算守卫的夜间无人值守流水线）。
  - `brief-confirm`：L2/L3 默认推荐；开工前对齐一次简报，确认后全速自动推进。
  - `risk-gate`：日常自动放行，仅在高危操作、解散团队或 Captain 主动调用 `orch_approve(request_user_confirm)` 时挂起等待人工拍板。
- **任务级前置计划审批（`planApprovalRequired: true`）**：
  - 对复杂 `L` 级切片，Captain 可在 `orch_tasks(add)` 时为该任务开启 `planApprovalRequired: true`。成员接单后必须先调 `member_plan(submit)` 提交修改方案（未获批前调 `member_task(done)` 会被内核直接拒绝），待 Captain 或你在指挥舱任务卡内点击批准后再动工写盘，避免方向跑偏浪费大段返工。

### 3.3 原位暂挂（`park` / `unpark`）与跨池职责升档（`upgrade`）
- **预期内依赖等待（`waiting_dependency`）**：当某个在途写者发现前置公共接口缺了个字段、需要等主程补齐时，Captain 可调用 `orch_tasks(action="park")` 将该任务原位暂挂——**既保住了成员珍贵的热上下文与租约纪元，又会自动跳过 3 分钟 `zeroByteStallMs` 停滞催办告警**；前置就绪后 `unpark` 即可无缝续写。
- **一键职责升档（`upgrade`）**：当轻量并发模型在复杂排障或深水区切片上连续受阻时，你可在指挥舱任务卡片上直接点击 **「升档」**（或由 Captain 调用 `orch_role(action="upgrade")`），系统会按角色模板预设的 `upgradeTiers` 链（例如从 `fast-coder` 升至 `core-builder` 乃至旗舰 `lead-escalated`）归档旧会话、拉起高阶模型，并**原位挂载同一个物理 Worktree 分支与已有代码提交继续攻坚**。

### 3.4 `.baton/verify.yaml` 4 槽位验证、静态自动探测与受保护分支交付门禁（v1.2.0）
- **配置加载与回退顺序**：`loadVerifyConfig(repoRoot)` 依次查找 `<repoRoot>/.baton/verify.{yaml,yml}` → `<repoRoot>/.orchestrator/verify.{yaml,yml}` → 零子进程静态 `probeRepoVerifyConfig`（`auto-probe`）→ `none`；存在但非法时返回 `source: "invalid"` 及 `errors`。
- **4 槽位 Schema（`VerifyConfigSchema`）**：支持 `typecheck`、`lint`、`unit`（`fast` / `full` / `byPath`）、`e2e`（`full` / `byPath`），以及 `timeoutMs`（5,000–900,000 ms）、`slotTimeoutsMs`、`protectedBranches`（默认 `["main", "master", "release/*", "hotfix/*"]`）、`docsOnlyGlobs`（与内置 `DEFAULT_DOCS_ONLY_GLOBS` 合并）与 `enforceNonEmptyInL3`。
- **零执行安全自动探测**：仅读取标记文件与 `package.json` 的键名/依赖名，绝不 `spawn` 子进程、绝不拼接 `scripts.*` 命令文本，所有探测模板经 `validateProbedCommand` 校验，覆盖 Node / Python / Rust / Go。
- **`MODE_POLICY_TABLE.verificationPolicy` 分级门禁**：
  - `L0 (none)`：`allowEmptyForCodeTasks: true`、`defaultSlots: []`、`unitScope: "none"`、`requireMinimumSlots: false`、`deliverProtectedBranchGate: "none"`；
  - `L1 (delegation)`：`allowEmptyForCodeTasks: true`、`defaultSlots: ["typecheck", "lint"]`、`unitScope: "none"`、`requireMinimumSlots: false`、`deliverProtectedBranchGate: "none"`；
  - `L2 (team)`：`allowEmptyForCodeTasks: true`、`defaultSlots: ["typecheck", "lint", "unit"]`、`unitScope: "byPathOrFast"`、`requireMinimumSlots: false`、`deliverProtectedBranchGate: "none"`；
  - `L3 (contract)`：`allowEmptyForCodeTasks: false`、`defaultSlots: ["typecheck", "lint", "unit"]`、`unitScope: "byPathOrFast"`、`requireMinimumSlots: true`、`deliverProtectedBranchGate: "block_or_confirm"`。
- **前移显式字段探测与防误拦**：`routeCaptainTool` 在 `safeParse` 之前提取 `rawVerifyProvided` 透传至 `handleTasks`；在有配置或探测结果（或 `enforceNonEmptyInL3: true`）时，L3 下非豁免代码任务显式传 `verifyCommands: []` 会被 `ERR_CONTRACT_VIOLATION` 拦截；空仓无配置无探测时降级为 `warnings[]`。
- **受保护分支交付门禁（`executeDeliverWithGate`）**：统一接入 `orch_merge(deliver)`、`orch.merge.action(deliver)` 与 HTTP IPC 三个入口。命中受保护分支且未传 `skipFullVerify` 时，若 `isIntegrationCommitCoveredBySmoke` 未能证明当前集成提交已被完整覆盖，则在**锁外**创建临时 detached worktree（`merge` 策略先 `--no-commit --no-ff` 试合并）逐槽位跑完验证（默认启用 `DEFAULT_VERIFIER_OUTPUT_BUDGET`），最后在 `withRunLock` 内执行 CAS 校验确认 `expectedIntegrationCommit` 未漂移后再合入目标分支并写入 `merge.delivered`（含可选 `skippedFullVerify` / `skipReason` / `verificationSummary`）。

### 3.5 `RunOverlay` 临时运行覆盖（v1.2.0）
- `orch_run(action="create")` 可选传入 `runOverlay`（`RunOverlaySchema`），仅保存在 `RunState.runOverlay`，**永不写回**全局 `~/.config/baton` 或仓库 `.baton/teams`。
- 支持按次覆写 `tiers`（禁止覆写 `toolPolicy`，防权限越权）、`maxConcurrentWriters`、`reviewQuorum`（仅允许收紧为 `Math.max(base, overlay)`）与 `stallTriage`。
- 优先级严格为 `RunOverlay > Workspace/Repo > Global`，由 `applyRunRouteOverlay` 独立合并与校验。

---

## 4. 全端 UI 界面深度导览

Baton 客户端严格基于 React Native 原语构建，桌面端、Web 与手机窄屏（`390×844` `compact` 单列布局、`>=44px` 触控热区）体验完全一致。

### 4.1 工作区统一指挥舱（`OrchestratorPanel`）
通过工作区顶栏 **「Baton 指挥舱」** 按钮或 Command Center `Baton：打开 Baton 指挥舱` 呼出：
1. **紧凑头部（`CompactTeamHeader`）**：单行展示运行名、档位徽标、成员/任务/暂挂计数，以及直达 Captain 对话按钮和 **「换绑 Profile」** 折叠抽屉（支持乐观锁 `revision` 冲突检测与一键重载）。
2. **置顶唯一主行动横幅（`NextActionBanner`）**：永远只聚合当前最需要你干预的 **1 个最高优先级动作**（恢复暂停运行 → 审批计划/高危门禁 → 确认简报并开跑 → 处理合并冲突 → 处置停滞/失败切片 → 一键交付至目标分支）；平稳运行时自动收起为极窄进度条。
3. **动态核心子视图**（按模式自动显隐 `交付` Tab）：
   - **「任务」（`TasksView`）**：按 *需关注 → 进行中 → 等待中（`waiting_dependency`） → 排队中 → 已完成（默认折叠）* 分组；内嵌任务级计划审批盒、重试/升档/取消（接入统一 `ConfirmModal` 二次确认安全门禁）按钮及联动「查看动态」入口。
   - **「成员」（`MembersView`）**：v1.1.0 新增，集中展示 Captain 与各活跃/退役成员的能力档位、关联任务、实时活动态与快捷跳会话入口。
   - **「交付」（`DeliverView`，L1/L2 自动隐藏）**：仅在启用 `MergeQueue` 的模式下动态呈现；展示 `<集成分支> → <目标分支> (+N commits)`、主工作区未提交脏文件风险提示、合并队列逐项状态（支持失败重试或一键交由 `integrator` 解冲突）及顶部主按钮 **「交付至 `<branch>`」**。
   - **「动态」（`ActivityView`）**：合一呈现系统事件、成员汇报、`SharedNotes`（点击懒加载全文并本地缓存）与结构化错误日志，支持 *全部 / 笔记 / 错误* 精准过滤与单任务聚焦。

此外，输入框上方的 **`RunPill`** 在 v1.1.0 中升级为 **4 行速览 Popover**，可在不切出对话的情况下快速查看当前 Run 状态、待处理阻塞/审批与快捷跳转。

### 4.2 时间线折叠卡（`InboxCard`）
发往 Captain 对话框的 `<orchestrator_inbox>` 微批 XML 会被自动转换为清爽的折叠卡片：
- 若整批动态来自同一成员（如 `[architect]`），折叠头直显该角色专属徽标与单行摘要；
- 多成员混合批次展示事件计数与高优警示标签（`blocker` / `question` / `conflict` / `error`）；
- `210s` 慢档 Prefix Cache 保活包（`kind="keepalive" action_required="false"`）渲染为极简细灰状态条（显示在途耗时与实时 diff 行数），绝不喧宾夺主。

### 4.3 全局「Baton 运行」（`RunsScreen`）与「团队与路由」（`TeamsScreen`）
- **`RunsScreen`**：跨工作区总览所有活跃、暂停、待审与已关闭的 Run，提供 `2×2` 指标卡、一键暂停/恢复/关闭（危险操作接入 `ConfirmModal` 二次确认）、Worktree GC 以及包含 *全量沟通流 / 状态总览 / 日志* 的展开详情面板。
- **`TeamsScreen`**：v1.1.0 引入紧凑概览头、全局 **`[✨ AI 定制]`** 抽屉（异步轮询防 30s 超时）以及宽屏 **`>=840px` `MasterDetailSplit`** 主从分栏布局（窄屏自动回退单列手风琴）；**v1.2.0** 进一步将 AI 定制抽屉升级为 **Patch-First 语义 Diff 预览工作流**：
  - 提供 **4 个零 LLM 快捷配方芯片**（`cost_saver` 省钱模式 / `max_quality` 最高质量 / `fast_iteration` 快速迭代 / `enable_hetero_review` 异构审查），直接同步生成预览而不启动或复用 Designer Agent；
  - 自由文本 `mode="patch"` 会话通过内存草稿工具 `orch_config_propose_patch` 提案（活跃回合硬拦截 `orch_config_save`），经纯 DI Dry-Run 校验器 `runConfigAssistDryRun`（含 `validateTopologyAgainstRoutes`、在线目录与 `supportsReadOnlySandbox` 检查及 1 次自愈重试）后返回 `validation` 与 `diffSummary`；
  - 预览态展示校验横幅（`teams-assist-validation-banner`）、语义 Diff 列表（`teams-assist-diff-list`）与显式「应用 / 放弃」按钮（`teams-assist-apply-btn` / `teams-assist-discard-btn`），**绝不静默覆写草稿**；
  - 点击应用调用双 revision 原子 RPC **`orch.teams.assist.apply`**（任一 `revision` 过期返回 `ERR_CONFLICT` 且零部分落盘），成功后按 `cancelPendingSaves()` → 递增 `saveSeqRef` → 同步更新 `lastSavedTeamsJsonRef`/`lastSavedRoutesJsonRef` 与 revision ref → 更新草稿 → 刷新查询的顺序消除 500ms auto-save 竞态。
  - 集中维护全局 **「逻辑团队」**（4 子标签深编辑）与 **「主机路由」**（Direct-MCP 监听地址、`coordinator` / `worker-only` 节点策略、在线宿主自动适配、无状态双切片 `stall-inspector` 侧车路由，以及按 `RATE_LIMIT` / `QUOTA` / `TIMEOUT` / `SERVER` / `AUTH` 触发的多级 `fallback` 链）。

---

## 5. 队长与成员 MCP 工具完整速查表

### 5.1 队长专属工具（8 个）

| 工具名 | 支持的 `action` | 核心参数摘要 | 用途与关键护栏说明 |
| :--- | :--- | :--- | :--- |
| `orch_status` | *(无)* | `runId?`, `includeTasks?`, `includeMembers?`, `includeMergeQueue?` | 查询名下 Run 列表或指定 Run 全貌（含档位策略、就绪/暂挂/停滞/升级任务列表、Outbox 积压与笔记目录）；**适合放入 DCP `protectedLatestTools`** |
| `orch_run` | `create` \| `brief` \| `kickoff` \| `pause` \| `resume` \| `close` \| `set_mode` \| `set_merge_strategy` \| `resume_wake` | `teamName`, `mode`, `displayName?`, `gate?`, `confirmDisband?`, `mergeStrategy?`, `runOverlay?` | 管理 Run 全生命周期；`create` 支持临时 `runOverlay`；`close` 必填 `confirmDisband: true`；`resume_wake` 用于复位连续发送失败导致的唤醒熔断 |
| `orch_role` | `spawn` \| `upgrade` \| `retire` \| `list` | `runId`, `role`, `tier?` / `targetTier`, `reason?` | 动态扩编角色、按 `upgradeTiers` 跨档升格模型（保留原 Worktree）、或显式退役成员 |
| `orch_tasks` | `add` \| `amend` \| `reassign` \| `cancel` \| `park` \| `unpark` \| `promote` \| `list` \| `detail` | `runId`, `tasks[]` / `taskId`, `inScope?`, `verifyCommands?`, `reviewQuorum?`, `planApprovalRequired?` | 动态建图与契约治理；`X` 级任务必填 `whyNotSplittable`；`park`/`unpark` 原位暂挂与恢复依赖等待；`promote` 将 `light` 升格为强契约任务 |
| `orch_message` | `direct` \| `nudge` \| `broadcast` | `runId`, `targetRole`, `text`, `busyBehavior?` (`steer`\|`queue`\|`interrupt`) | 向成员点对点发信、针对特定任务催办，或按 `working`/`idle` 状态广播 |
| `orch_note` | `write` \| `read` \| `list` | `runId`, `key`, `title?`, `body?`, `expectedRevision?` | 读写拉取式共享笔记（单篇上限 `32 KB`，推荐“前 3,000 字结构化摘要 + 后附详细签名表”） |
| `orch_merge` | `status` \| `enqueue` \| `retry` \| `resolve` \| `deliver` | `runId`, `taskId?` / `entryId?`, `targetBranch?`, `requireClean?`, `skipFullVerify?`, `skipReason?` | 查看队列、手动入队/重试、派 `integrator` 解决冲突，或经 `executeDeliverWithGate` 受保护分支门禁将集成分支安全合入目标分支 |
| `orch_approve` | `approve_plan` \| `reject_plan` \| `approve_risk` \| `reject_risk` \| `request_user_confirm` | `runId`, `taskId?` / `approvalId?`, `feedback?`, `summary?` | 批复成员前置实施计划、裁决风险门禁，或主动挂起请求人类用户确认 |

### 5.2 成员专属工具（5 个）

| 工具名 | 支持的 `action` | 核心参数摘要 | 用途与关键护栏说明 |
| :--- | :--- | :--- | :--- |
| `member_task` | `claim` \| `done` \| `release` \| `show` \| `propose_subtask` | `runId`, `taskId`, `attemptId?`, `summary?`, `artifactPaths?`, `assertions?` | 一步原子认领入 `doing`、提交完工触发 `KernelVerifier` 取证（禁用于 `review` 任务）、优雅释放租约或提议拆分子任务 |
| `member_report` | *(无)* | `runId`, `kind`, `text`, `refs?`, `attemptId?` | 上报 `blocker` / `question` / `conflict`（快档唤醒 Captain）或 `progress` / `finding`（缓冲顺风车搭车） |
| `member_note` | `write` \| `read` \| `list` | `runId`, `key`, `title?`, `body?`, `expectedRevision?` | 按需读写 `SharedNotes`（只传 `note:<key>` 指针，彻底杜绝广播风暴） |
| `member_plan` | `submit` \| `status` | `runId`, `taskId`, `attemptId?`, `planText?` | 在 `planApprovalRequired: true` 的任务上提交实施计划并查询审批结果 |
| `member_verdict` | *(无)* | `runId`, `taskId`, `attemptId`, `verdict` (`pass`\|`needs_revision`\|`reject`), `summary`, `findings?` | 独立审查员专用：绑定实时 `resultTreeHash` 提交裁决，驱动双审栅栏合流或自动返工派生 |

---

## 6. 异构模型团队拓扑与 `billion-context` (DCP) 生产级协同调优

Baton 内置的 `mixed-team`（15 能力档位：11 必选 + 4 可选，含 Wave 2 新增的 `stall-inspector`）专为 **“旗舰模型主控攻坚与双审席 A + 高性价比大模型多路并发扇出与异构双审席 B”** 打造。当配合 `billion-context`（`bili` 动态上下文折叠代理）运行时，遵循以下生产验证规范可将前缀缓存命中率稳定在 **95%–99%** 并消除卡顿。

### 6.1 本地端口避让与四实例物理分池拓扑
Baton 插件的 Direct-MCP 服务端默认监听 **`127.0.0.1:18787`**（独立 CLI `baton serve --mcp http` 默认 `4310`）。为彻底避免多进程争抢同一 SQLite `index.db` 引发秒级 `slow-ingest` 阻塞，建议将 `bili` 按职责池拆分为独立端口与独立 `sessions.dir`：

| 物理池实例 | 推荐监听端口 | 独立 `sessions.dir` | 承载的 Baton 能力档位与角色 |
| :--- | :--- | :--- | :--- |
| **`bili@dsh`**（高并发执行与异构主审池） | `127.0.0.1:8787` | `~/.local/share/billion-context/sessions` | `fast-coder`（`engineer-*`，DeepSeek V4.1 Flash 单目标别名）、`hetero-reviewer`（`reviewer` 常规审 & 双审席 B，Kimi K3.1 Pro）、`fast-researcher`、`fast-verifier`、`merge-integrator`、`fast-mechanical`（Qwen 3.8 Flash）、`re-mapper` |
| **`bili@compact`**（主控与轻量升档池） | `127.0.0.1:8788` | `~/.local/share/billion-context-compact/sessions` | `orchestrator-captain`（Captain 主控，Gemini Neon High / XHigh）及 `agy-verifier` 轻量升档验审 |
| **`bili@deep`**（深度架构与核心攻坚池） | `127.0.0.1:8789` | `~/.local/share/billion-context-deep/sessions` | `architect-brain`（`architect` & 核心双审席 A `core-reviewer`，Gemini Neon XHigh）、`security-principal`（Gemini Carbon High）、`core-builder`（`lead-engineer`，Gemini Helium High）、`lead-escalated` |
| **远端 Win CUA 实例** | 远端本机环回端口 | Windows 本地独立 `sessions` | `windows-ui-tester`（远端 `remote-env` 节点，DeepSeek V4.1 Flash PTC CUA） |
| **Baton Direct-MCP** | `127.0.0.1:18787` *(跨机填主控私网 IP:18787)* | `~/.config/baton/runs` | **Baton Streamable HTTP MCP 服务端（严禁将 `bili` 绑在 18787）** |

### 6.2 五条 DCP (`billion-context`) 实战调优铁律
1. **首折防空转配平不等式**：增长步长 $G$（`nudgeGrowthTokens`）、最小净收益门槛 $B$（`minPressureBenefitTokens`）、近期保留区 $R$（`preserveRecentTokens`）与最新快照锁定量 $P$ 必须满足 $B \le G - R - P$（推荐取 $B \approx 0.45G \sim 0.55G$），避免因 $B = G$ 导致首次折叠被隐性推迟数十万 Token。
2. **真物理窗口做硬墙，低百分比做软目标**：在客户端模型目录与 `bili` 中均如实填写真实物理窗口（1M 填 `1048576`、512K 填 `524288`，输出上限统一对齐 `65536` 并**关闭宿主侧自带自动压缩**以根治 `[acp-drift]` 双重裁剪）；同时将 1M 模型的 `maxContextLimit` 设为 `"22%"–"35%"`（约 220K–360K 软顶），既防止长跑注意力稀释与空闲 TTL 过期后的巨额重灌，又抢在 Antigravity 客户端原生静默裁剪水位前无损保留 `thoughtSignature`。
3. **DeepSeek V4.1 Flash 单目标职责别名准则**：用单目标角色别名（如 `deepseek-v4.1-flash-coder`、`deepseek-v4.1-flash-fast-builder`）替代无粘性轮询 LB；**所有别名必须保留 `deepseek` 子串**并显式设 `reasoning.drop: false`（满足 Strict Reasoning Echo 防 HTTP 400），同时对 DeepSeek 池使用 `"promptPack": "default"` + `"minCompressRangeChars": 15000` 防止微碎块折叠击穿前缀缓存。
4. **`protectedLatestTools` 精确白名单**：主控池（`:8788`）与混合池（`:8787`）仅保护全量状态替代型快照工具 `["orch_status", "mcp__baton__orch_status", "mcp__orchestrator__orch_status", "mcp__paseo__orch_status"]`（纯子代理 `:8789` 设为空数组 `[]`）；`preserveRecentTools` 仅放 `["read", "read_file"]`；**严禁将 `member_task`、`orch_note`、`member_note`、`bash` 或截图工具放入保护列表**。
5. **与 Baton 5 门控热复用协同**：Baton 的 `canReuseIdle` 内置了与 DCP 对齐的 **Gate 4 水位上限**（512K 编码 `105K` / 1M 编码 `180K` / 调研 `160K` / 复审 `280K`）与 **Gate 5 空闲 TTL**（Antigravity `10m` / `byr` 网关 `30m`），仅在同物理目录、高耦合阶段（同血缘 `repair`、`rereview-r1`、同仓 `researcher-*`、连续 `windows-ui-tester-*`）且水位健康时精准热复用。

---

## 7. 跨主机协同与远端 Windows CUA 桌面实测接线

当需要在 Linux 主机完成编译构建后，自动调度局域网内的 Windows 11 主机（如 `exusiai` / `venti-test`）执行真实 GUI 点击与视觉取证时：

1. **打通受信任 Paseo Connected Host**：
   - 在远端 Windows 节点设置访问密码并开启监听：`paseo daemon set-password` → `paseo daemon config set daemon.listen 0.0.0.0:6767` → `paseo daemon restart`（放行防火墙 TCP `6767`）；
   - 在 Linux 主控机注册远端节点：`paseo host add tcp://<WIN_LAN_IP>:6767 --label "win-cua"`，执行 `paseo host list` 确认状态 `online` 并完成 `serverId` 身份固定。
2. **配置 Baton 主机路由与 Direct-MCP 广播地址**：
   - 打开 `TeamsScreen → 主机路由`，将 **Direct-MCP `mcpAdvertiseHost`** 从 `127.0.0.1` 改为 **Linux 主控机的局域网/Tailscale 私网 IP**（端口 `18787`，`assertSafeBindHost` 原生放行 RFC1918 与 `100.64/10` 私网段并拦截危险公网裸绑）；
   - 将远端 Windows 主机策略设为 `worker-only`，白名单勾选 `windows-ui-tester`（隔离级别自动解析为 `remote-env`）。
3. **Windows CUA 运行时调优要点**：
   - 推荐使用 `paseo-dsh-direct`（Provider `dsh-pi`）运行 DeepSeek V4.1 Flash PTC CUA 模式（配置 `DSH_CUA_CONSENT=allow`、插件 `Startup timeout = 120s`）；得益于 Baton 的 30 分钟空闲热复用，连续多条 GUI 测试用例仅需承受一次冷启动。
   - 远端 `bili` 务必开启 `"imageRescale": true` 并注入环境变量 `BILI_IMAGE_RESCALE_MAX_DIM=1920`，配合短尾窗（`preserveRecentMessages: 4`）及时折叠历史旧截图，避免高分 PNG Base64 撑破 8 MiB 请求门控。
   - 测试员调用 `member_task(done)` 交卷时，控制面会自动对照 `/artifacts/:runId/:attemptId` 上传时持久化的 `.manifest.json` 核验每张截图/日志的真实字节大小与 SHA-256 哈希，并要求全部 `assertions` 均为 `passed: true`。

---

## 8. 配置目录优先级、CLI 命令与常见故障排查

### 8.1 关键路径与环境变量一览

| 配置 / 数据项 | Baton v1.2.0 优先路径（及自动回退路径） | 覆盖环境变量 / 备注 |
| :--- | :--- | :--- |
| **全局配置根目录** | `~/.config/baton`（若不存在且 `~/.config/orchestrator` 存在则回退复用后者） | `BATON_CONFIG_DIR`（次优 `ORCH_CONFIG_DIR`） |
| **全局逻辑团队与路由** | `<configDir>/logical-teams.json`、`<configDir>/host-routes.json` | 双向同步 Paseo Host Settings |
| **工作区团队绑定** | Paseo Workspace Metadata `orchestrator.teamConfig`（本地原子镜像 `<configDir>/workspace-teams.json`） | 带 `revision` 乐观并发锁（OCC） |
| **仓库验证配置** | `<repoRoot>/.baton/verify.{yaml,yml}`（回退 `.orchestrator/verify.{yaml,yml}` → 静态 `auto-probe`） | 4 槽位 `typecheck` / `lint` / `unit` / `e2e` |
| **仓库内置团队模板** | `<repoRoot>/.baton/teams/*.{yaml,yml,json}`（回退 `.orchestrator/teams/`） | 内置 `mixed-team`（15 档位）与 `agy-team` |
| **Run 状态快照与日志** | 插件：`<configDir>/runs`；独立 CLI：`<repoRoot>/.baton/runs`（回退 `.orchestrator/runs`） | `ORCH_RUNS_DIR` |
| **独立 CLI IPC Socket** | `~/.local/share/baton/baton.sock`（回退 `~/.local/share/orchestrator/orch.sock`） | `--ipc <sock\|url>`（权限 `0600`） |
| **临时物理 Worktree 池** | `<repoRoot>/.orchestrator/wt/<runId>/<lineageKey>`（已自动写入 `.git/info/exclude` 与秘密拦截表） | 随合入自动销毁或通过 `gc-worktrees` 回收 |

### 8.2 常见故障速查表

| 现象或错误码 | 根因分析 | 解决方案 |
| :--- | :--- | :--- |
| **`ERR_BRIEF_UNCONFIRMED`** | `brief-confirm` 门禁下，Captain 提交简报后时间线内尚无真实人类回复（或仅有空白/`>` 引用行） | 在 Captain 聊天框输入明确确认意见后再由 Captain 调用 `orch_run(kickoff)` |
| **`ERR_TIER_LIMIT`** | 当前档位不允许该操作（如在 L1 创建第 5 个任务、第 2 个写者，或在 L1/L2 请求 `worktree` / `MergeQueue`） | 按错误返回中的 `nextSteps` 指引，先调用 `orch_run(action="set_mode", mode="team"\|"contract")` 升档 |
| **`ERR_RISK_GATE_REQUIRED`（关闭 Run 时）** | 默认保队护栏阻止了未确认的自动解散 | 若仅阶段性完工请保持 Run 活跃以便后续复用；确需解散时显式传 `confirmDisband: true` |
| **`ERR_INVALID_STATE` (`leaseStatus: "waiting_dependency"`)** | 任务正处于 `park` 原位暂挂等待前置依赖态（租约仍存活，放行 `show` 与 `member_report`，阻断写提交） | 勿丢弃工作区代码，等待前置任务完工后由 Captain 调用 `orch_tasks(action="unpark")` 恢复 |
| **`ERR_LEASE_REVOKED`（MCP 或 403 上传）** | 该尝试已完结解绑、被新 `leaseEpoch` 顶替（如重派/升档）或 Run 已暂停/归档 | 旧实例立即停止写盘；若属服务重启触发冷恢复 `paused`，在指挥舱横幅点 **「恢复运行」** 即可 |
| **`ERR_CONFLICT`（保存配置或换绑 Profile）** | 多窗口并发修改触发乐观锁 `revision` 过期 | 点击界面警示横幅上的 **「重新加载最新配置」** 获取最新 `revision` 后重新保存 |
| **Captain 长时间收不到自动唤醒或心跳** | 连续 5 次投递失败触发 `sendCircuitOpen` 熔断，或处于 `captainWakePaused` | 在 Captain 会话调用 `orch_run(action="resume_wake")` 或通过状态胶囊弹窗点击 **「恢复自动唤醒」** |
| **Windows 节点报 `spawn git ENOENT`** | Windows Paseo Daemon 启动时的系统级 `PATH` 未包含 `Git\cmd` | 通过 `winget install Git.Git` 安装并确认 `C:\Program Files\Git\cmd` 写入系统环境变量后执行 `paseo daemon restart` |
