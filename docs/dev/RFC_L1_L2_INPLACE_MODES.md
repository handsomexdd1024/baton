# RFC：L1 / L2 回归就地共驾，Worktree 与 MergeQueue 收归 L3 专属

- **状态**：Finalized Design（Carbon 最终裁决，用户已确认；基线 `0d645db` / v1.0.0；未改动任何生产或测试代码）
- **所属波次**：Baton v1.1 **Wave 1**（内核就地共驾与轻量防撞）
- **关联文档**：[UX_OPTIMIZATION_PLAN.md](./UX_OPTIMIZATION_PLAN.md) · [RFC_STALL_TRIAGE_SIDECAR.md](./RFC_STALL_TRIAGE_SIDECAR.md) · [USER_INTERACTION_CASES.md](./USER_INTERACTION_CASES.md)

---

## 0. 背景与核心决策摘要

在 Baton v1.0.0 现状中，L2 (`team`) 默认开启 `allowWorktree: true`、`autoEscalateConcurrentWritersToWorktree: true` 与 `allowMergeQueue: true`（`packages/core/src/machine/mode.ts:103-120`），导致日常中小团队协作只要存在 2 个并发写任务就会自动创建隔离 Worktree 与 `orch/<runId>/main` 集成分支，破坏了「人机同一工作区就地共驾」的即时反馈体验；同时 L1 (`delegation`) 禁用 `SharedNotes` 且上限仅 3 个活跃任务（`mode.ts:83-101`），对轻量并行调研与交接偏紧。

**Carbon 最终裁决（用户已确认）**：将 **Worktree 隔离与 `MergeQueue` 交付流水线彻底收归 L3 (`contract`) 专属**，让 **L1 (`delegation`) 与 L2 (`team`) 全面回归主工作区 `shared-soft` 就地共驾**，并通过三层轻量防撞机制保障并发安全与人机共驾防覆写。

### 关键架构不变量
1. L1 / L2 永不创建本地 `git worktree` 或要求经过 `MergeQueue` 才能落盘到当前工作区。
2. 角色模板自带 `worktree` 配置在 `allowWorktree === false` 的模式下静默 clamp 为 `shared-soft`；**仅当 Captain 在 `orch_tasks(add)` 显式硬传 `isolation: "worktree"` 时**返回 `ERR_TIER_LIMIT` 并指引升档至 L3 (`contract`)。
3. L2 最多允许 `3` 个并发写任务（按 `inScope` 互斥锁调度），配合每仓 `VerifyMutex` + `issueLease` `(path, sha256)` 脏文件基线差集归因，兼顾吞吐与零越界误杀。
4. UI「交付（Deliver）」Tab 按能力与 Run 实际数据动态显隐，不再在 L1/L2 占位或显示置灰 Tab。

---

## 1. 模式策略表重构（`MODE_POLICY_TABLE`）

对照现状 `packages/core/src/machine/mode.ts:62-141`，v1.1 目标策略如下（加粗为本次变更项）：

| 策略字段 | L0 (`none`) | **L1 (`delegation`)**（v1.0 → **v1.1**） | **L2 (`team`)**（v1.0 → **v1.1**） | L3 (`contract`) |
| --- | :---: | :---: | :---: | :---: |
| `skipBriefAndKickoff` | `true` | `true` | `false` | `false` |
| `defaultGate` / `lockedGate` | `"auto"` / `"auto"` | `"auto"` / `"auto"` | `"brief-confirm"` / `null` | `"brief-confirm"` / `null` |
| `maxActiveTasks` | `0` | `3` → **`4`** | `null` | `null` |
| `maxConcurrentWriters` | `0` | `1` | `null` → **`3`**（按 `inScope` 互斥） | `null` |
| `allowedGrades` | `[]` | `["light"]` | `["light", "contract"]` | `["light", "contract"]` |
| `phase2WriteGrade` | `null` | `null` | `null` | `"contract"` |
| `defaultWriteIsolation` | `"shared-soft"` | `"shared-soft"` | `"shared-soft"` | `"worktree"` |
| `allowedWriteIsolations` | `["shared-soft"]` | `["shared-soft"]` | `["shared-soft", "worktree", "remote-env", "remote-git"]` → **`["shared-soft", "remote-env", "remote-git"]`** | `["worktree", "remote-env", "remote-git"]` |
| `allowWorktree` | `false` | `false` | `true` → **`false`** | `true` |
| `autoEscalateConcurrentWritersToWorktree` | `false` | `false` | `true` → **`false`** | `false` |
| `allowSharedNotes` | `false` | `false` → **`true`** | `true` | `true` |
| `allowReviewTasks` | `false` | `false` | `true` | `true` |
| `allowMergeQueue` | `false` | `false` | `true` → **`false`** | `true` |
| `requireIndependentReviewForMerge` | `false` | `false` | `false` | `true` |
| `requireTwoPhasePlanning` | `false` | `false` | `false` | `true` |

### 1.1 关联模式守卫同步调整
- **`packages/core/src/machine/dag.ts:385-402`**：活跃任务上限报错文案与 `limit` 自动读取更新后的 `policy.maxActiveTasks`（L1 放宽至 `4`）。
- **`packages/core/src/machine/dag.ts:440-452`**：将现有仅拦截 `state.mode === "delegation"` 的 `isolation === "worktree"` 守卫，扩展为拦截所有 `!policy.allowWorktree` 模式（即 L1 与 L2）；报错码维持 `ERR_TIER_LIMIT`，`recommendedMode` 改为 `"contract"`（指引升 L3）。
- **`packages/core/src/machine/dag.ts:640-689`**：
  - L1 (`maxConcurrentWriters: 1`) 保持拒绝第 2 个并发写任务；
  - L2 (`maxConcurrentWriters: 3`) **取消**原 `:668-689` 的 `autoEscalateConcurrentWritersToWorktree` 分支，改为在调度层通过 `inScope` 互斥锁自然排队（见 §3.1），仅在静态 DAG 层面保留警告或显式上限检查。
- **`packages/server/src/engine.ts:1300-1305`**：`createRun` 仅在 `effectiveMode === "contract"`（`modePolicy.allowMergeQueue === true`）时调用 `wt.ensureIntegrationBranch(runId, baseBranch)`；L1/L2 不再预先创建 `orch/<runId>/main` 分支（`integrationBranch` 在非 L3 新建 Run 中置空或仅用于兼容旧快照）。
- **`packages/server/src/tool-router-captain.ts:910-955`**：`orch_tasks(add)` 仅在 `pre.mode === "contract"`（或 `policy.allowWorktree`）且存在 `worktree` 任务时确保集成分支。
- **`packages/server/src/tool-router-captain.ts:1680-1735`**：L1 因 `allowSharedNotes: true` 自动放开 `orch_note`（`list`/`read`/`write`），不再返回 `ERR_TIER_LIMIT`。
- **`packages/server/src/tool-router-captain.ts:1762-1835` & `1861-1895`**：L2 因 `allowMergeQueue: false` 自动拦截 `orch_merge` 操作并返回 `ERR_TIER_LIMIT`（提示指引升档至 L3 `contract`）。
- **`packages/server/src/engine-dispatch.ts:1225-1275, 1499-1515, 1898-1915, 2597`**：移除 L2 运行期自动升格 `isolation: "worktree"` 的 3 处分支逻辑（`autoEscalateConcurrentWritersToWorktree` 已恒为 `false`）；仅当 `modePolicy.allowMergeQueue` 为 `true` 时触发自动入队合并。

---

## 2. 角色模板隔离钳制（Clamp vs Hard Error）

为避免历史团队 YAML 或角色模板中自带 `isolation: "worktree"` 在 L1/L2 下意外报错阻断正常派发，同时严格守住 Captain 显式请求的边界，确立**双通道规则**：

| 来源 | 条件 | 行为 | 错误码 / 提示 |
| --- | --- | --- | --- |
| 角色模板默认值 / 隐式派生（`resolveDefaultIsolation`） | `policy.allowWorktree === false`（L1/L2）且非远端非只读 | 静默 **clamp** 为 `"shared-soft"` | 记录 `debug/info` 日志（不阻断派发） |
| `orch_tasks(add)` 显式硬传 `isolation: "worktree"` | `policy.allowWorktree === false`（L1/L2） | **硬拒绝** | `ERR_TIER_LIMIT`（`details.recommendedMode = "contract"`），指引升 L3 |

### 拟改代码落点
1. **`packages/core/src/machine/mode.ts:343-373`（`resolveDefaultIsolation`）**：
   - 增加或复用 `requestedTemplateIsolation` 入参（或在返回前统一钳制）：当 `!policy.allowWorktree` 且 `!remote` 且非 `READ_ONLY_KINDS` 时，无论模板自带何值一律返回 `"shared-soft"`；同时保留 `READ_ONLY_KINDS -> "read-only"` 与远端 `remote-env` / `remote-git` 分支。
2. **`packages/core/src/machine/dag.ts:230-240`（`resolveIsolationForMode`）与 `:440-452`（`addTasksToRun`）**：
   - 区分「调用方在 `orch_tasks(add)` 显式传入 `input.isolation === "worktree"`」与「由角色模板回填的默认值」：
     - 显式传入 → `addTasksToRun` 直接返回 `ERR_TIER_LIMIT`，提示「L1/L2 禁止 worktree，请改用 `shared-soft` 或升档 L3 (`contract`)」。
     - 未显式传入（模板带出）→ 经 `resolveDefaultIsolation` 静默 clamp 为 `"shared-soft"`，附带一条非阻断 warning 告知实际隔离策略。
3. **`packages/core/src/machine/mode.ts:777-795`（`promoteTaskToContract`）**：
   - 保持 L3 契约升格校验逻辑不变；当 Run 从 L2 升档到 L3 后，新派发的 Phase 2 写任务按 `defaultWriteIsolation: "worktree"` 执行。

---

## 3. L2 三大轻量防撞机制

L2 在主工作区最多并发 `3` 个 `shared-soft` 写任务，依赖以下三道内核与调度防线避免相互踩踏或误伤用户未提交修改：

### 3.1 调度层：`inScope` Glob / 目录前缀互斥锁
现状：`packages/core/src/machine/dag.ts:57-83` 已实现纯函数 `scopesOverlap(rawA, rawB)` 与 `scopeFixedPrefix`，但 `:692-720` 仅在建单时发警告（非 `strict`），`packages/server/src/engine-dispatch.ts:1040-1065` 运行期派发并未按 `inScope` 互斥排队。

v1.1 改造规则：
1. **复用并导出 `scopesOverlap`**：从 `packages/core/src/machine/dag.ts:57` 导出（或迁至共享辅助模块），统一规范化路径前缀与通配符判定。
2. **互斥锁判定（仅针对 `shared-soft` 写任务）**：
   - 在 `packages/server/src/engine-dispatch.ts:1045-1065` 派发循环内，统计当前所有非终态活跃 `shared-soft` 写租约（`status` 属于 `active` / `waiting_dependency` / `stalled` / `interrupted` / `host_offline`）：
     - 若并发活跃写租约数已达 `modePolicy.maxConcurrentWriters`（L1=`1`、L2=`3`）→ 跳过派发，任务安全留在 `todo`。
     - **精确路径锁**：待派发任务与任一活跃写租约的 `inScope` 任一对命中 `scopesOverlap(a, b)` → 视为路径冲突，留在 `todo` 自动排队等待前序释放。
     - **退化全仓锁**：若待派发任务或任一活跃写租约未填写非空精确 `inScope`（`inScope.length === 0` 或仅含 `"**"` / `"."`）→ 退化为全仓排他锁，禁止其他 `shared-soft` 写任务并发进入，直至该任务终态释放。
3. **零报错、零升格**：冲突任务**不报错、不打回、不升格 `worktree`**，仅在调度日志记录 `dispatch_deferred_scope_lock`；前序任务完成释放租约后由 `advanceRun` 自动唤醒派发。

### 3.2 验证层：每仓 `VerifyMutex` + `issueLease` `(path, sha256)` 脏文件基线差集归因
现状核实：
- `packages/isolation/src/worktree.ts:185-210`（`captureDirtyFingerprints`）与 `:135-175`（`fingerprintWorkingPath`）**已实现**基于 `(relPath -> sha256)` 的脏文件指纹快照，并在 `provisionWorkspace`（`:639-650`）对 `read-only` / `shared-soft` 返回 `baselineDirty`。
- `packages/server/src/engine.ts:411-423`（`setLeaseBaselineDirty` / `getLeaseBaselineDirty` / `clearLeaseBaselineDirty`）**已实现**内存态基线存储，由 `engine-dispatch.ts:1612-1614, 2018-2020` 在 `issueLease` 成功后写入，并在 `:2277, 2364` 传入 `KernelVerifier.verifyGitDiffTask`。
- `packages/isolation/src/verifier.ts:22-32`（`HARD_BLOCKED_SECRET_GLOBS`）与 `:379-428`（`collectGitDiffSnapshot`）**已实现**基线哈希未变文件过滤（`baselineFilteredPaths`）与敏感路径严拦。

**现状缺口与 v1.1 补齐项**：
1. **每仓 `VerifyMutex` 异步互斥锁**：
   - 在 `packages/server/src/engine.ts` 维护 `private readonly verifyMutexByRepo = new Map<string, Promise<void>>()`（或轻量队列锁），按规范化 `repoRoot` 序列化所有 `shared-soft` 的 `verifyCommands` 执行（`engine-dispatch.ts:2359-2366` 附近），防止并发 `pnpm build` / `vitest` / 写锁文件（如 `cargo` / `.next` / `dist`）互踩。
   - **锁范围控制**：仅包裹 `verifyGitDiffTask`（含 `collectGitDiffSnapshot` + `commandsRun`），不在持有 `VerifyMutex` 期间等待 LLM 或网络 I/O；`finally` 无条件释放。
2. **基线差集归因扩展（剔除其他活跃租约 `inScope` 文件）**：
   - 在 `KernelVerifier.verifyGitDiffTask`（`packages/isolation/src/verifier.ts:471-526`）新增可选参数 `otherActiveScopes?: readonly string[]`（由 `engine-dispatch.ts:2359-2366` 汇总同仓其他活跃 `shared-soft` 写租约的 `inScope` 传入）。
   - 归因过滤顺序严格固定为：
     1. **硬拦截敏感路径（永不豁免）**：命中 `HARD_BLOCKED_SECRET_GLOBS`（`.env`、`.env.*`、`**/*.pem`、`**/*.key`、`**/*.p12`、`**/*id_rsa*`、`.orchestrator/**`、`.baton/**`、`.git/**`，`verifier.ts:22-32`）一律判定越界失败，即便存在于基线或其他租约范围内。
     2. **开租前未变动基线**：存在于 `baselineDirty` 且当前 `sha256` 完全一致 → 归入 `baselineFilteredPaths` 剔除（不计入本任务净变动）。
     3. **其他活跃租约 `inScope` 归属**：既不在本任务 `inScope`（或不在基线未变集合）但匹配同仓另一活跃 `shared-soft` 写租约的 `inScope` 且未命中 `HARD_BLOCKED_SECRET_GLOBS` → 归入 `otherLeaseFilteredPaths` 剔除，避免并发伙伴正在编辑的合法文件误杀本任务。
     4. **无归属越界写**：其余既不在本任务 `inScope`、也未被上述两项剔除的净改动文件（或命中 `outOfScope` 的文件）→ 严格计入 `outOfScopeViolations` 并判定验证失败。
3. **持久化加固（可选增强）**：`leaseBaselineDirty` 当前为内存 `Map`（`engine.ts:415`），建议同步落入 `AttemptLease` 或 sidecar 快照文件以防进程重启后丢失基线。

### 3.3 人机共驾防覆写（热文件提示 + 禁破坏性 Git 命令）
1. **近 60s 热文件唤醒提示**：
   - 在 `engine-dispatch.ts:1515, 1913`（`issueLease` 签发后构建唤醒 prompt 之前），遍历 `task.inScope` 内与当前 `baselineDirty` 相交的文件，检查其 `fs.stat().mtimeMs`；
   - 若存在 `now - mtimeMs <= 60_000` 的脏文件，在唤醒消息头部注入醒目提示：列出最近 60s 刚修改的文件路径（最多 10 条），要求成员**先 `read` 最新磁盘内容再做最小增量编辑，严禁凭旧记忆整文件覆盖**。
2. **`shared-soft` 严禁破坏性 Git 命令**：
   - 在 `shared-soft` 租约的唤醒契约与安全规范中显式禁止：`git checkout --`、`git restore`、`git reset --hard`、`git clean`（会不可逆抹除用户或并发成员未提交修改）。
   - 同时建议在验证/命令审核层或 prompt 边界约束中将其列为高危禁令，成员需撤回自身误改时必须使用精确编辑还原。

---

## 4. UI `Deliver` Tab 动态显隐与就地落盘摘要条

对照现状：
- `packages/paseo-plugin/client/hooks/useOrchestratorState.ts:1265` 硬编码 `const hiddenInL1 = mode === "delegation";`，导致 L2 仍显示「交付」Tab。
- `packages/paseo-plugin/client/command-center/OrchestratorPanel.tsx:79-85, 95-96` 始终渲染 3 个 Tab（其中 L1 把 `deliver` 置为 `disabled: true` 灰显占宽）。
- `packages/paseo-plugin/client/command-center/NextActionBanner.tsx:55-86` 当前在 `descriptor.kind === "none"` 时仅渲染通用平静进度条。

v1.1 改造规则（与 [UX_OPTIMIZATION_PLAN.md](./UX_OPTIMIZATION_PLAN.md) 议题三严格对齐）：
1. **动态显隐判据**（替换 `useOrchestratorState.ts:1265`）：
   ```ts
   const showDeliverTab =
     modePolicy.allowMergeQueue === true ||
     Boolean(runState?.integrationBranch && runState.mode === "contract") ||
     (runState?.mergeQueue.length ?? 0) > 0;
   ```
   - 兼容历史遗留 Run：即使某个旧 L2 Run 已产生 `integrationBranch` 或非空 `mergeQueue`，仍自动显示 `Deliver` Tab 以便用户完成收尾交付；
   - 对于新建的 L1 (`delegation`) 与 L2 (`team`) Run：`allowMergeQueue === false` 且 `mergeQueue` 为空且无独立集成分支，**彻底隐藏** `Deliver` Tab，指挥舱仅渲染 **3 Tab**（`任务 / 成员 / 动态` | `Tasks / Team / Feed`）。
   - L3 (`contract`) Run 渲染 **4 Tab**（`任务 / 成员 / 交付 / 动态` | `Tasks / Team / Merge / Feed`）。
   - 若用户之前停留在 `deliver` Tab 但切到隐藏 `Deliver` 的 Run，`effectiveTab` 自动回退至 `"tasks"`（沿用 `OrchestratorPanel.tsx:95-96` 机制）。
2. **L1/L2 全完就地落盘摘要条（`NextActionBanner.tsx`）**：
   - 当 `mode` 为 L1/L2（`!showDeliverTab`）且所有任务达到终态（`done` / `cancelled`）无阻塞时，在 `NextActionBanner` 展示「就地落盘摘要条」：汇总已完成任务数、本轮净变更文件数（去重 `actualChangedPaths`）与当前工作分支，提示改动已直接写入主工作区可供用户审阅或自行提交（无需走 MergeQueue）。

---

## 5. 验收标准与风险清单

### 5.1 验收标准
- `MODE_POLICY_TABLE` 完整匹配 §1 表格参数（L1 `maxActiveTasks: 4` / `allowSharedNotes: true` / `maxConcurrentWriters: 1`；L2 `allowWorktree: false` / `autoEscalateConcurrentWritersToWorktree: false` / `allowMergeQueue: false` / `maxConcurrentWriters: 3`）。
- 角色模板自带 `worktree` 在 L1/L2 静默 clamp 为 `shared-soft`；`orch_tasks(add)` 显式硬传 `isolation: "worktree"` 返回 `ERR_TIER_LIMIT` 并推荐 `"contract"`。
- L2 并发 2-3 个写任务：互不重叠 `inScope` 并发执行；重叠或缺失精确 `inScope` 自动留在 `todo` 排队且零报错零升 worktree。
- `VerifyMutex` 串行化同仓 `shared-soft` `verifyCommands`；`KernelVerifier` 正确剔除未变动基线与其他活跃租约 `inScope` 文件，但严拦 `HARD_BLOCKED_SECRET_GLOBS` 与无归属越界写。
- 近 60s 脏文件在 `issueLease` 唤醒头触发热文件先读提示；`shared-soft` 禁令明确禁止 4 条破坏性 git 命令。
- UI `Deliver` Tab 仅在满足 `allowMergeQueue || integrationBranch || mergeQueue` 时可见；L1/L2 全完展示就地落盘摘要条。

### 5.2 关键风险与缓解
- **风险 1**：L2 并发 `shared-soft` 写手修改共享索引/锁文件（如 `package-lock.json` / `pnpm-lock.yaml`）→ 引导将锁文件纳入 `inScope` 触发互斥锁，并通过每仓 `VerifyMutex` 串行校验。
- **风险 2**：并发任务 A 在任务 B 验证期间恰好向 `inScope` 写入 → 差集归因剔除「其他活跃租约 `inScope` 文件」防止误杀 B；若 A 写入越界文件或敏感文件，A 自身验证时会被精准拦下。
- **风险 3**：升级旧版本遗留的 L2 `worktree` Run → 动态显隐规则检查 `integrationBranch` 与非空 `mergeQueue`，保证历史 Run 仍可正常进入 `Deliver` Tab 完成交付。

---

## 6. 源码锚点索引

| 文件 | 已核实行号 | 符号 / 说明 |
| --- | --- | --- |
| `packages/core/src/machine/mode.ts` | `62-141`, `343-373`, `777-795` | `MODE_POLICY_TABLE`（L0-L3 策略表）/ `resolveDefaultIsolation` / `promoteTaskToContract` |
| `packages/core/src/machine/dag.ts` | `57-83`, `230-240`, `385-402`, `440-452`, `640-689`, `692-720` | `scopesOverlap` / `resolveIsolationForMode` / `maxActiveTasks` 检查 / `worktree` 禁令 / `maxConcurrentWriters` & `autoEscalateConcurrentWritersToWorktree` / `inScope` 重叠警告 |
| `packages/core/src/machine/lease.ts` | `47-156` | `issueLease` |
| `packages/isolation/src/worktree.ts` | `135-175`, `185-210`, `639-650` | `fingerprintWorkingPath` / `captureDirtyFingerprints` / `provisionWorkspace`（`shared-soft`/`read-only` 基线快照） |
| `packages/isolation/src/verifier.ts` | `22-32`, `379-428`, `451-526` | `HARD_BLOCKED_SECRET_GLOBS` / `collectGitDiffSnapshot` / `KernelVerifier.verifyGitDiffTask` |
| `packages/server/src/engine.ts` | `411-423`, `1292-1306`, `1590-1595` | `setLeaseBaselineDirty` / `getLeaseBaselineDirty` / `createRun`（`ensureIntegrationBranch`）/ `measureDirtyBytes` |
| `packages/server/src/engine-dispatch.ts` | `1040-1065`, `1225-1275`, `1499-1515`, `1612-1614`, `1898-1915`, `2018-2020`, `2277`, `2359-2366`, `2597` | 并发写门控 / L2 自动升 worktree 分支 / `issueLease` 基线登记 / `verifyGitDiffTask` 调用 / 自动入队合并 |
| `packages/server/src/tool-router-captain.ts` | `910-955`, `1680-1735`, `1762-1835`, `1861-1895` | `orch_tasks(add)` 集成分支检查 / `handleNote`（`allowSharedNotes`）/ `orch_merge`（`allowMergeQueue`） |
| `packages/paseo-plugin/client/hooks/useOrchestratorState.ts` | `1264-1285` | `deliverState.hiddenInL1`（拟改为动态显隐） |
| `packages/paseo-plugin/client/command-center/OrchestratorPanel.tsx` | `65-96`, `268-305`, `363-376` | Tab 栏定义、`effectiveTab` 回退、`DeliverView` 挂载 |
| `packages/paseo-plugin/client/command-center/NextActionBanner.tsx` | `16-44`, `55-86` | `NextActionBanner` 平静进度条（拟增 L1/L2 就地落盘摘要条） |
