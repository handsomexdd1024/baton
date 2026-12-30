# Baton v1.0.0 用户级交互测试用例集（User Interaction Cases）

> **文档状态**：基线 `0d645db`（tag `v1.0.0`）源码逐项核验 + 全量实测完成（Vitest `41/41` 文件 / **`515/515`** 用例通过；隔离 Paseo **`0.23.0`** Mobile Web Playwright E2E Light & Dark 双主题 **`26 passed / 2 skipped / 0 failed`**，耗时 `3.2m`）。
>
> **覆盖范围**：`packages/paseo-plugin/client/**`、`index.client.tsx`、`shared/ui-contracts.ts`、`server/rpc-handlers.ts`、`packages/core/src/machine/{gate,naming}.ts`、`packages/server/src/tool-router-captain.ts`、`packages/paseo-plugin/test/*.test.ts` 与 `e2e/mobile-web/**`。
>
> **验证等级说明**：
> - `PASS`：源码语义完整且已被 Vitest / Mobile Web E2E 实证通过。
> - `PARTIAL`：主流程通过，但部分子场景、目标阈值或端到端链路仅覆盖到单测/降级路径/较低阈值。
> - `GAP`：用户期望能力或自动化测试存在明确缺失（未实现或未覆盖）。
> - `FRICTION`：功能可用，但存在真实的交互摩擦、无障碍噪音、触控热区不足或文案/状态不一致。

---

## 0. 执行基线与实测环境

| 维度 | 基线值 |
| --- | --- |
| Git 基线 | `0d645db` (`tag: v1.0.0`) |
| 宿主 Paseo 版本 | `/home/billy/.local/bin/paseo` (`0.23.0`)；`paseo-plugin.json` 声明 `requirements.paseo: ">=0.22.1"` |
| `pnpm build` | PASS（`tsc -b tsconfig.json && pnpm --filter @baton/paseo-plugin typecheck`） |
| `pnpm typecheck` | PASS（5 个 workspace 包全部通过） |
| `pnpm lint:paseo-dom` | PASS（`Boundary checks passed (0 violations).`） |
| `pnpm lint:ui-i18n` | PASS（`UI i18n check passed (0 violations across 22 file(s)).`） |
| `pnpm test` (Vitest) | PASS（`Test Files 41 passed (41)`, `Tests 515 passed (515)`, `Duration 8.24s`） |
| `e2e/mobile-web` (Paseo 0.23.0 Light & Dark 390×844) | PASS（`26 passed / 2 skipped / 0 failed`, `3.2m`, `PASEO_BIN=/home/billy/.local/bin/paseo PLAYWRIGHT_BROWSERS_PATH=/home/billy/Projects/personal/orchestrator/e2e/mobile-web/.browsers`） |

### 测试文件简称索引

- `V-ACT`：`packages/paseo-plugin/test/activity-inbox.test.ts`
- `V-CTR`：`packages/paseo-plugin/test/contracts.test.ts`
- `V-DLV`：`packages/paseo-plugin/test/deliver-view.test.ts`
- `V-NAM`：`packages/core/test/naming.test.ts`
- `V-PLG`：`packages/paseo-plugin/test/plugin.test.ts`
- `V-SKL`：`packages/paseo-plugin/test/command-center-skeleton.test.ts`
- `V-TSK`：`packages/paseo-plugin/test/tasks-view.test.ts`
- `V-WST`：`packages/paseo-plugin/test/workspace-teams.test.ts`
- `E-APP`：`e2e/mobile-web/tests/plugin-approval.spec.ts`
- `E-CMD`：`e2e/mobile-web/tests/command-center.spec.ts`
- `E-SDB`：`e2e/mobile-web/tests/sidebar-screens.spec.ts`
- `E-WSP`：`e2e/mobile-web/tests/workspace-panels.spec.ts`
- `E-SRF`：`e2e/mobile-web/tests/seeder-and-surfaces.spec.ts`

---

## 第一章：首次安装、插件审批、入口收敛与中英文切换（UC-01 ～ UC-06）

### UC-01 拒绝插件执行审批时保持 Baton UI 未加载

- **前置条件**：全新隔离 Paseo 环境，已发现插件 `id="baton"`，尚未授予执行权限。
- **操作步骤**：
  1. 打开 Paseo Mobile Web（390×844），弹出 `plugin-execution-approval` 对话框。
  2. 点击 Decline（拒绝执行）。
  3. 打开侧栏，并点击 `sidebar-more` 打开更多菜单。
- **预期可观测结果**：
  - `plugin-execution-approval` 隐藏。
  - 侧栏不渲染任何 `[data-testid^="plugin-sidebar-baton"]` 入口及 `sidebar-plugins-header`。
  - Paseo `0.23.0` 的内置 `sidebar-more-sheet-content` 中若存在 `sidebar-plugins`，仅允许为宿主自身的单个 `role="menuitem"` 且文本为 `"Plugins"`。
- **关联代码锚点**：`packages/paseo-plugin/paseo-plugin.json:1-14`、`packages/paseo-plugin/index.client.tsx:66-71`。
- **自动化覆盖映射**：`E-APP`（`declining keeps Baton UI unloaded`，Light & Dark）。
- **实测验证结果**：`PASS`（Light & Dark 双主题 E2E 实测通过；`sidebar-plugins` 宿主行为与 `0.23.0` 契约一致）。

### UC-02 允许插件执行审批并挂载全部客户端入口

- **前置条件**：全新隔离 Paseo 环境，已触发插件执行审批。
- **操作步骤**：
  1. 点击 Allow 允许执行 Baton 插件。
  2. 打开侧栏查看插件分组。
- **预期可观测结果**：
  - 客户端 `contribute(client)` 执行并立即触发 `orchWakeRpc` 唤醒服务端冷启动协调。
  - 侧栏挂载两个入口：
    - `plugin-sidebar-baton-sidebar-orchestrator`（`role="button"`，`aria-label="Baton Runs"` / 中文 `"Baton 运行"`）
    - `plugin-sidebar-baton-sidebar-teams`（`role="button"`，`aria-label="Teams"` / 中文 `"团队"`）
- **关联代码锚点**：`packages/paseo-plugin/index.client.tsx:78-82, 261-289`、`packages/paseo-plugin/client/chrome/SidebarEntry.tsx:13-34`。
- **自动化覆盖映射**：`E-APP`（`allowing loads the client and exposes accessible sidebar entries`）、`V-CTR:2580`。
- **实测验证结果**：`PASS`（Light & Dark 双主题 E2E 与 Vitest 均通过）。

### UC-03 工作区顶栏按钮切换统一指挥舱（桌面内联 vs 手机折叠菜单）

- **前置条件**：已授权 Baton 插件，处于任意有效工作区。
- **操作步骤**：
  1. 桌面 `1280×800` 下点击顶栏内联 `Baton` 按钮（`role="button"`, `aria-label="Baton"`）。
  2. 手机 `390×844` 下点击 `workspace-header-menu-trigger` -> 选择 `role="menuitem"` `"Baton"`。
  3. 再次点击同一按钮验证 toggle 关闭逻辑。
- **预期可观测结果**：
  - 首次点击调用 `workspaceLayout.open({ panelId: "orchestrator" }, { placement: { type: "explorer" } })` 并挂载 `orch-panel-root`。
  - 面板已处于聚焦或 Explorer 可见激活态时，再次点击调用 `layout.close(existing.id)` 关闭面板。
  - 面板 launcher 仅暴露单一入口 `workspace-new-tab-plugin:baton:orchestrator`（旧 5 入口 `team-runs`/`dag`/`merge`/`board`/`logs` 已移除）。
  - 若 `workspaceLayout` 抛错或宿主缺失，降级 `openScreen({ screenId: "runs" })`。
- **关联代码锚点**：`packages/paseo-plugin/index.client.tsx:107-170, 276-284`、`packages/paseo-plugin/client/i18n.ts:699-700, 1557-1558`。
- **自动化覆盖映射**：`V-CTR:2580`、`V-PLG:3697`、`E-WSP`（launcher 单一面板、移动顶栏、桌面 `1280×800` 内联按钮）。
- **实测验证结果**：`FRICTION`（宿主限制：`PluginHeaderButtonContribution` 不支持自定义 `data-testid="orch-header-toggle-btn"`，E2E 只能通过 `aria-label` 定位；且 `toggle` 二次关闭在 E2E 中未显式断言）。

### UC-04 Command Center 收敛为 3 条核心命令与 Worktree GC 入口

- **前置条件**：工作区内已授权 Baton 插件。
- **操作步骤**：
  1. 打开 Command Center（`sidebar-search` -> `command-center-panel`）。
  2. 输入 `"Baton"` 过滤命令。
  3. 依次验证可见命令并点击 `Baton: Open Command Center`、`Baton: Open Teams`、`Baton: Run Worktree GC`。
- **预期可观测结果**：
  - 仅展示 3 条命令：`Baton: Open Command Center`（workspace 上下文）、`Baton: Open Teams`（global）、`Baton: Run Worktree GC`（global）。
  - 废弃的 6 条旧命令（`New Captain Session` / `Open Runs` / `Open Workspace Team Tab` / `Open DAG Tasks` / `Open Merge Queue` / `Open Comm Feed & Notes`）均不存在。
  - 点击 `Open Command Center` 关闭 Command Center 并打开 `orch-panel-root`；点击 `Open Teams` 跳转 `/h/<serverId>/plugin/baton/surface/teams`。
  - 点击 `Run Worktree GC` 调用 `orchRunControlRpc({ action: "gc" })`。
- **关联代码锚点**：`packages/paseo-plugin/index.client.tsx:373-427`、`packages/paseo-plugin/client/i18n.ts:62-72`。
- **自动化覆盖映射**：`E-CMD`（2 用例 × Light/Dark）。
- **实测验证结果**：`FRICTION`（E2E `PASS`；但 `gc-worktrees` 命令执行成功或失败仅写入 `console.info` / `console.error`，缺乏用户可见 Toast/通知反馈；失败时直接强制跳转 `runs` 屏幕且未携带错误提示，见 `index.client.tsx:419-424`）。

### UC-05 Composer 工具栏单按钮团队/模式/门禁选择器（CaptainTeamSelect）

- **前置条件**：处于新建会话 Composer（`composer.context !== "agent"`）。
- **操作步骤**：
  1. 点击 Composer 项 `orch-captain-toggle-pill`（`accessibilityRole="switch"`）。
  2. 在弹出 Modal 中选择某个团队模板（或 `captain-team-off`），再切换 `captain-mode-{none|delegation|team|contract}` 与 `captain-gate-{auto|brief-confirm|risk-gate}`。
- **预期可观测结果**：
  - `CaptainModeSelect` 与 `CaptainGateSelect` 返回 `null` 以防止 Paseo 自适应工具栏折叠控件，仅保留单一紧凑 `Action` 按钮。
  - 开启后 `accessibilityState.checked=true`；所有 `ChoiceRow` 最小高度 `44px`。
  - 未知/已删除团队显示 `composer.unknownTeam` 警告行；加载失败显示 `composer.teamsLoadError`；加载中显示内置默认模板提示 `composer.teamsLoadingDesc`。
- **关联代码锚点**：`packages/paseo-plugin/client/chrome/CaptainToggle.tsx:50-398`、`packages/paseo-plugin/index.client.tsx:351-370`。
- **自动化覆盖映射**：`V-TSK:1329`；`E-SRF:216`（**宿主阻塞 skip**）。
- **实测验证结果**：`PARTIAL`（Vitest `PASS`；隔离 E2E 因临时 HOME 无 provider/model 凭据未挂载 `addComposerItem`，无法实机点击）。

### UC-06 中英文（en / zh / zh-CN）i18n 键对称性与复数规则

- **前置条件**：客户端以 `en`、`zh` 或 `zh-CN` locale 初始化。
- **操作步骤**：
  1. 通过 `useTranslation(messages)` 或 `tKey(locale, key, vars)` 解析各模块文案。
  2. 验证含数量变量文案在 `count=1` 与 `count=2` 下的英文单复数与中文渲染。
- **预期可观测结果**：
  - `EnsureKeyParity<typeof en, typeof zh>` 在编译期强制键集合完全一致。
  - `lint:ui-i18n` 扫描 22 个客户端文件 0 硬编码中文违规。
  - 原生 `_one` / `_other` 复数键（如 `banner.approveTitle`, `banner.mergeConflictTitle`, `banner.stalledTitle`, `teams.routeIssues`, `assist.messageCount`）以及 `EN_SINGULAR_TEMPLATES`（`live.showing`, `banner.deliverSubtitle`）正确区分单复数。
- **关联代码锚点**：`packages/paseo-plugin/client/i18n.ts:1765-1861`、`packages/paseo-plugin/paseo-plugin.json:8-13`。
- **自动化覆盖映射**：`V-SKL:656, 1795, 2020`、`V-ACT:1420`、`pnpm lint:ui-i18n`。
- **实测验证结果**：`FRICTION`（部分组件仍夹杂英文技术标签，如 `TasksView.tsx:49-52` 的 ` (stalled)` / ` (verify failed)` / ` (needs revision)` / ` (plan)` 与 `TasksView.tsx:260-263` 的 `after: ` / `streak: ` / `repair: `、`TasksView.tsx:474` 的 `verify (n)`、`DeliverView.tsx:489` 直接显示原始枚举 `item.status`、`TeamsScreen.tsx:2358` 的硬编码 `Provider` 及 `TeamsScreen.tsx:3306` 的 `Fallback #N`，中文模式下出现中英混排；E2E 仅运行 `locale: "en-US"`，缺少 `zh-CN` 端到端截图验证）。

---

## 第二章：启动向导（LaunchWizardCard）与 Captain 待命态闭环（UC-07 ～ UC-12）

### UC-07 LaunchWizardCard 模板选择、默认配置同步与 L1/L2/L3 档位切换

- **前置条件**：工作区无活跃 Run 且无待命 Captain；存在 `orchestrator.teamConfig` 或全局默认模板。
- **操作步骤**：
  1. 打开 `orch-panel-root`，观察 `orch-wizard-card` 默认预选的团队与协作档位。
  2. 点击 `orch-wizard-team-select` 展开模板下拉列表（带 `nestedScrollEnabled`, `maxHeight: 200`）。
  3. 选择目标团队 `orch-wizard-team-option-<teamId>`。
  4. 点击 `orch-wizard-tier-delegation` / `orch-wizard-tier-team` / `orch-wizard-tier-contract`。
- **预期可观测结果**：
  - 若工作区配置了 `orchestrator.teamConfig`（如 `agy-team` + `team`），异步加载完成后自动同步默认值（未触碰前覆盖）。
  - 切换团队时同时更新 `selectedMode = team.defaultMode`。
  - 档位卡位于 `role="radiogroup"` (`orch-wizard-tier-group`) 内，每张卡片 `role="radio"`, `aria-checked`, `aria-selected`, `minHeight >= 44px`。
  - 无可用团队时 `orch-wizard-team-select` 与 `orch-wizard-launch-btn` 均禁用。
  - 若存在历史已关闭 Run，底部 `orch-wizard-recent-runs-toggle` 默认折叠，展开显示最多 3 条摘要（`displayName || teamName · mode · completed/total`）。
- **关联代码锚点**：`packages/paseo-plugin/client/command-center/LaunchWizardCard.tsx:55-96, 114-147, 369-578`。
- **自动化覆盖映射**：`V-SKL:799, 1566`、`E-WSP:43, 145`。
- **实测验证结果**：`FRICTION`（RNW 平台未把 `accessibilityState.checked` 输出为 DOM `aria-checked`——虽然代码已传 `aria-checked={selected}`，但 E2E 仍需通过边框颜色比对来验证选中态；需在真机/Web 确认读屏器播报）。

### UC-08 LaunchWizardCard 桌面宽屏三列 vs 390px 窄屏单列堆叠

- **前置条件**：同一 `orch-wizard-card` 分别渲染在宽屏（`>= 520px`, `!compact`）与窄屏（`390×844` / `compact` 或容器宽度 `< 520px`）。
- **操作步骤**：
  1. 在桌面端打开指挥舱，观察向导卡片宽度与档位排列。
  2. 在 `390×844` 手机视口打开指挥舱，检查档位排列与按钮排列。
- **预期可观测结果**：
  - 宽屏：`cardConstraintStyle` 居中限制 `maxWidth: 840`；`stackTiers = false`，3 张档位卡横向 `flexDirection: "row"` 等宽排列；底部 Launch / Manage global teams 按钮横排。
  - 窄屏：`stackTiers = true`，3 张档位卡纵向 `flexDirection: "column"` 单列堆叠，`y` 坐标严格递增无重叠，零横向溢出；底部按钮纵向铺满 `alignItems: "stretch"`。
- **关联代码锚点**：`packages/paseo-plugin/client/command-center/LaunchWizardCard.tsx:66-67, 113-115, 491-565`。
- **自动化覆盖映射**：`V-SKL:799, 1566`、`E-WSP:43, 145`。
- **实测验证结果**：`PASS`（Light & Dark 双主题 E2E 验证 390×844 单列垂直堆叠、无重叠、零横向溢出及预选团队/档位均通过；Vitest 校验桌面 `maxWidth: 840` 与横排通过）。

### UC-09 启动 Captain 并进入待命态闭环（卡片 / 状态胶囊 / 聊天底部横幅）

- **前置条件**：无活跃 Run，点击 `orch-wizard-launch-btn` 启动新 Captain。
- **操作步骤**：
  1. 点击 `Launch Captain`（启动期间显示 `ActivityIndicator`、`Launching…`、`busy: true` 且禁用）。
  2. 启动成功后跳转 Captain 会话，观察 Composer 胶囊与聊天底部横幅。
  3. 切回指挥舱面板观察 `orch-captain-standby-card`。
- **预期可观测结果**：
  - `orch.captain.create` 返回 `agentId`，`useOrchestratorState` 立即写入 `standbyCaptainCache` 并 invalidate `standbyCaptainKey`。
  - 指挥舱切换为 `orch-captain-standby-card`：展示 `Captain ready — awaiting goal`、状态徽章（`Idle`/`Running`/`Initializing`/`Attention`）、`{{team}} · {{tier}}` 标签、`orch-standby-open-captain-btn` 与 `orch-standby-new-wizard-btn`。
  - Composer 在该 Captain 会话挂载 `orch-captain-standby-pill`（`Captain · L1/L2/L3 Standby`），普通非 Captain 会话严格不显示。
  - 聊天底部挂载 `orch-captain-standby-footer`（`orch-standby-footer-open-btn`, `minHeight: 44px`），指导用户输入目标。
  - 一旦产生活跃 Run，待命卡片、胶囊与底部横幅全部自动隐藏并清空缓存。
- **关联代码锚点**：`packages/paseo-plugin/client/command-center/LaunchWizardCard.tsx:149-319`、`packages/paseo-plugin/client/chrome/RunPill.tsx:249-307, 419-670`、`packages/paseo-plugin/client/hooks/useOrchestratorState.ts:360-465, 1085-1164`。
- **自动化覆盖映射**：`V-SKL:1566, 1668, 1853`、`V-TSK:1363, 1441, 1556`。
- **实测验证结果**：`PARTIAL`（Vitest 全覆盖；**Mobile Web E2E 空白**——隔离 daemon 无 provider 凭据，无法端到端启动真实 Captain 或验证 `orch-captain-standby-card` / `pill` / `footer`）。

### UC-10 同工作区多 Captain 会话 `#2` 自动序号命名

- **前置条件**：工作区内已存在至少 1 个未关闭/未归档的同团队 Captain 会话（`metadata["orchestrator.captain"] === true`）。
- **操作步骤**：
  1. 在同一工作区再次通过 `orch.captain.create` 或向导 `New / Reconfigure` 发起同团队 Captain 会话。
- **预期可观测结果**：
  - 首个会话标题：`Captain <L1|L2|L3> · <teamId>`。
  - 第二个及后续会话标题自动追加序号：`Captain <L1|L2|L3> #2 · <teamId>`、`#3`……跳过已占用标题；忽略已关闭、已归档或其他工作区的会话。
  - 不会因为 `paseo.agents.list` 忽略 filter 而误把跨工作区会话计入序号。
- **关联代码锚点**：`packages/paseo-plugin/server/rpc-handlers.ts:189-260, 1226-1248`。
- **自动化覆盖映射**：`V-PLG:4041`、`V-CTR:4801`。
- **实测验证结果**：`PARTIAL`（Vitest `PASS`；E2E 未覆盖真实多 Captain 并发创建）。

### UC-11 待命态切换向导（New / Reconfigure）与返回待命卡片

- **前置条件**：当前处于 `orch-captain-standby-card`。
- **操作步骤**：
  1. 点击 `orch-standby-new-wizard-btn`（`New / Reconfigure`）。
  2. 检查右上角返回按钮 `orch-standby-back-btn`（`Back to standby Captain`）。
  3. 点击 `orch-standby-back-btn` 返回待命卡片。
- **预期可观测结果**：
  - 点击新建/重选配置后 `showWizardOverride = true`，渲染完整 `orch-wizard-card` 并出现 `orch-standby-back-btn`。
  - 点击返回后恢复 `orch-captain-standby-card`。
  - 若期间检测到新的 `standbyCaptain.agentId`，自动重置 `showWizardOverride = false` 并聚焦新 Captain。
- **关联代码锚点**：`packages/paseo-plugin/client/command-center/LaunchWizardCard.tsx:70-76, 185, 312, 345, 395`。
- **自动化覆盖映射**：`V-SKL:1566`。
- **实测验证结果**：`PARTIAL`（Vitest `PASS`；待补 E2E）。

### UC-12 归档/关闭待命 Captain 后的缓存清理与防僵尸状态

- **前置条件**：客户端 `standbyCaptainCache` 已缓存某个待命 Captain。
- **操作步骤**：
  1. 在 Paseo 中归档或关闭该 Captain 会话（`includeArchived: false` 列表中不再返回，或 `status === "closed"`）。
  2. 触发 `agents.list` / `agents.ref` 轮询或超过复制宽限期 `STANDBY_CACHE_REPLICATION_GRACE_MS (10_000ms)`。
- **预期可观测结果**：
  - `resolveStandbyCaptain` 识别 `inClosedIds` 或 `missingAfterAuthoritativeFetch`（已观测过远端匹配后消失，或超过 10s 宽限期仍不存在），将 `shouldClearCache` 置 `true` 并清空缓存。
  - `LaunchWizardCard` 从待命态回到正常向导；`CaptainStandbyFooterView` 自动返回 `null`。
  - 若新建替换 Captain 且远端拉取早于 `cachedAt`，优先保留新缓存避免闪回旧会话。
- **关联代码锚点**：`packages/paseo-plugin/client/hooks/useOrchestratorState.ts:104, 360-445`、`packages/paseo-plugin/client/chrome/RunPill.tsx:529-586`。
- **自动化覆盖映射**：`V-SKL:1853`、`V-TSK:1441`。
- **实测验证结果**：`PARTIAL`（Vitest `PASS`；待补 E2E）。

---

## 第三章：活跃 Run 指挥舱（Header / NextActionBanner / 控制门禁）（UC-13 ～ UC-18）

### UC-13 CompactTeamHeader 概览与换绑 Profile 抽屉

- **前置条件**：工作区存在活跃 Run。
- **操作步骤**：
  1. 查看 `orch-compact-team-header` 标题 `orch-header-display-name` 与摘要行。
  2. 点击 `orch-header-open-captain-btn` 验证跳转 Captain 会话。
  3. 点击 `orch-team-rebind-toggle` 展开 `orch-team-rebind-drawer`。
  4. 当有可用 Profile 时点击 `orch-role-profile-option-captain-<profileId>` 换绑并保存；无可用 Profile 时检查空态。
- **预期可观测结果**：
  - 标题展示 `${displayName || teamName} · ${mode}`；摘要行包含活跃/总成员、完成/总任务、可选 `Waiting (n)` 与 `Custom name` / `Auto-named` 标记。
  - 抽屉为单列 `ScrollView`（`nestedScrollEnabled`, `maxHeight: compact ? 280 : 340`），无横向溢出。
  - 若宿主 `orch.catalog.profiles` 为空，显示 `"No Agent Profiles available on this host."`（不渲染 `orch-role-profile-select-captain`）。
  - 保存期间单选行 `disabled` 且显示 `Saving binding…`。
- **关联代码锚点**：`packages/paseo-plugin/client/command-center/CompactTeamHeader.tsx:46-359`。
- **自动化覆盖映射**：`V-SKL:918`、`V-CTR:3793`、`E-WSP:240`。
- **实测验证结果**：`FRICTION`（① 桌面端 `orch-header-open-captain-btn` 与 `orch-team-rebind-toggle` 为 `minHeight: 36px`；② 抽屉仅支持换绑 `captain` 单角色，不支持锚点或动态角色；③ 隔离 Paseo 无 `agentProfiles` 注入能力，E2E 仅覆盖空态分支，未覆盖真实 Profile 切换保存）。

### UC-14 CompactTeamHeader OCC 版本冲突提示与恢复（Reload latest）

- **前置条件**：两个会话/客户端同时修改工作区团队配置，当前持有的 `revision`（SHA-256 哈希字符串或 `null`）已过期。
- **操作步骤**：
  1. 用户在换绑抽屉选择新 Profile 触发 `orch.workspace-team.save`。
  2. 服务端返回 `ERR_CONFLICT` / `"revision conflict"`。
  3. 观察警告横幅并点击 `orch-occ-reload-btn`（`Reload latest`）。
- **预期可观测结果**：
  - `isOccConflictError` 识别冲突并置 `occConflictDetected = true`。
  - 卡片外框切换为 `theme.colors.statusDanger`，内部渲染 `accessibilityRole="alert"` 横幅（`header.occTitle` + `header.occMessage`）。
  - 点击 `Reload latest` 重置 `occConflictDetected = false`、清除 `actionError` 并重新拉取最新 `workspaceTeamQuery`。
  - 元数据不可用且 `expectedRevision: null` 时服务端执行 fail-closed OCC 拒绝覆盖。
- **关联代码锚点**：`packages/paseo-plugin/shared/ui-contracts.ts:606-621`、`packages/paseo-plugin/client/command-center/CompactTeamHeader.tsx:167-225`、`packages/paseo-plugin/client/hooks/useOrchestratorState.ts:1376-1385`。
- **自动化覆盖映射**：`V-SKL:642, 918`、`V-WST:117`、`V-PLG:2156`。
- **实测验证结果**：`PARTIAL`（Vitest 全覆盖；**E2E 缺失**）。

### UC-15 NextActionBanner 8 级严格优先级派生与主 CTA

- **前置条件**：活跃或空 Run 处于不同状态组合（叠加多种待处理信号）。
- **操作步骤**：逐级验证 `deriveNextAction` 优先级输出与 `orch-next-action-primary-cta` 行为：
  1. 无活跃 Run -> `launch_captain`（`accent`）
  2. `status === "paused"` -> `run_paused`（`warning`，CTA `Resume Run`）
  3. `pendingApprovals.length > 0` -> `approve_gate`（`warning`，CTA `Review & Approve`，跳 `tasks`）
  4. `gate === "brief-confirm" && status === "awaiting_brief" && !briefConfirmed` -> `confirm_brief`（`accent`，CTA `Confirm & Kickoff`）
  5. `mergeQueue` 含 `conflict`/`failed`/`smoke_failed` -> `resolve_merge_conflict`（`danger`，CTA `Open Deliver`，跳 `deliver`）
  6. 任务含 `stalled`/`escalated`/`failed`/`verificationPassed === false`（排除 `done`/`cancelled`/`waiting_dependency`）-> `resolve_stalled_or_fail`（`danger`，CTA `Open Tasks`，跳 `tasks`）
  7. `status === "active"`、非 L1、任务全为 `done`/`cancelled`（>=1 个）、无 `queued`/`merging` 且 `aheadCommits > 0` -> `ready_to_deliver`（`success`，CTA `Deliver to <branch>`）
  8. 其余正常执行中或 `closed` 终态 -> `none`（`neutral`，窄条进度提示且无写操作 CTA）
- **预期可观测结果**：
  - 任何叠加场景下严格只展示最高优先级动作，不并排堆叠多个主横幅。
  - `closed` 终态绝不展示任何变更性 CTA。
- **关联代码锚点**：`packages/paseo-plugin/shared/ui-contracts.ts:413-603`、`packages/paseo-plugin/client/command-center/NextActionBanner.tsx:31-180`。
- **自动化覆盖映射**：`V-SKL:363-641, 969`、`E-WSP:240`（`run_paused`）、`E-WSP:547`（`confirm_brief`）。
- **实测验证结果**：`FRICTION`（`NextActionBanner.tsx:59` 在 `kind === "none"` 平静推进态仍然设置了 `accessibilityRole="alert"`，会导致读屏器/UIA 将日常进度更新误播报为警报！应改为普通 `text`/`summary` 或无 alert 角色）。

### UC-16 confirm_brief 折叠预览与反自确认（Anti-Self-Talk）防护

- **前置条件**：Run 为 L2/L3，`gate === "brief-confirm"`，`status === "awaiting_brief"`，Captain 已提交 `brief` 但用户尚未在时间线回复。
- **操作步骤**：
  1. 打开指挥舱，查看 `orch-next-action-banner` 内的 `orch-brief-preview` 卡片。
  2. 点击 `orch-brief-preview-toggle` 折叠/展开预览（包含目标、验收标准、风险、预计角色）。
  3. 点击 `orch-brief-open-captain-btn` 或顶部主 CTA `Confirm & Kickoff`（`orch-next-action-primary-cta`）。
- **预期可观测结果**：
  - `orch-brief-preview` 默认展开（`useState(true)`），可一键折叠/展开，`aria-expanded` 同步更新。
  - **反自确认保护**：点击 `Confirm & Kickoff` **不会**直接从面板跳过用户确认调用 kickoff RPC；`executeNextAction` 将 `kickoff_run` 路由到 `onOpenCaptain()` 跳回 Captain 对话（若无导航则展示 `ERR_CAPTAIN_NAV_UNAVAILABLE` 错误横幅）。
  - 服务端内核 `confirmBriefAndKickoff` 强制校验时间线在 `brief.submittedAt` 之后存在真实用户消息且含实质内容（否则返回 `ERR_BRIEF_UNCONFIRMED`）。
- **关联代码锚点**：`packages/paseo-plugin/client/command-center/NextActionBanner.tsx:41, 182-367`、`packages/paseo-plugin/client/hooks/useOrchestratorState.ts:1716-1729`、`packages/core/src/machine/gate.ts:117-169`。
- **自动化覆盖映射**：`V-SKL:1741`、`E-WSP:615-659`（仅测 banner 文案与可读性，**未测预览折叠与点击跳转**）。
- **实测验证结果**：`PARTIAL`（Vitest `PASS`；E2E 缺失 `orch-brief-preview-toggle` 交互与 `confirm_brief` 反自确认跳转验证）。

### UC-17 暂停 / 恢复 / 取消运行与多表面控制入口（含 `RunPillPopover` 生产不可达缺口）

- **前置条件**：存在 `active` 或 `paused` Run。
- **操作步骤**：
  1. 在聊天框上方点击 `RunPill`（`orch-run-status-pill`），检查是否弹出 `RunPillPopover` 或直接打开指挥舱。
  2. 检查指挥舱 `CompactTeamHeader` 是否有暂停/恢复/关闭/恢复队长唤醒控制按钮。
  3. 切换至全局 `RunsScreen`，在卡片操作区检查 `Pause` / `Resume` / `Close` / `Worktree GC`。
  4. 在全端 UI 查找 `resume_captain_wake`、`set_mode` 与 `set_merge_strategy` 的可达操作入口。
- **预期可观测结果**：
  - **生产态现状（重大交互缺口）**：`index.client.tsx:314-323` 始终向 `createRunPill` 注入 `openOrchestratorPanel`，且 `RunPill.tsx:403-416` 优先执行 `openOrchestratorPanel(...)` 并立即 `return`，**完全旁路了 `openPopover(popoverComponent)`**。因此 Baton v1.0.0 生产 UI 中 `RunPillPopover`（`:792-1409`）实际**完全不可达**（仅 Vitest 单测直接渲染 `RunPillPopover` 或不传 `openOrchestratorPanel` 时可触达）。
  - `OrchestratorPanel` / `CompactTeamHeader` 当前同样**未提供**暂停、恢复或关闭 Run 的直接按钮（仅在 `paused` 时通过 `NextActionBanner` 暴露 `Resume Run`）。
  - 结果：生产全端**仅全局 `RunsScreen` 提供 `Pause` / `Resume` / `Close` / `Worktree GC`**，而 `resume_captain_wake`、`set_mode` 与 `set_merge_strategy` 在生产 UI 层**完全没有任何可达入口**。
- **关联代码锚点**：`packages/paseo-plugin/index.client.tsx:314-323`、`packages/paseo-plugin/client/chrome/RunPill.tsx:403-416, 792-1409`、`packages/paseo-plugin/client/screens/RunsScreen.tsx:644-725`、`packages/paseo-plugin/client/command-center/CompactTeamHeader.tsx:1-363`。
- **自动化覆盖映射**：`V-CTR:2419, 5227`、`V-TSK:1113, 1212`（均为单测直接调用 `RunPillPopover` 或断言直跳面板）。
- **实测验证结果**：`GAP`（① 指挥舱主面板缺乏活跃 Run 暂停/恢复/关闭控制入口；② 生产态点击 `RunPill` 直接旁路 `RunPillPopover`，导致用户既无法速览也无法通过 `RunPill` 执行暂停/恢复/切换模式/切换合并策略/恢复队长唤醒，当前全端仅 `RunsScreen` 可暂停/关闭，`resume_captain_wake`/`set_mode`/`set_merge_strategy` 在生产 UI 中完全不可达；口径与 `UX_OPTIMIZATION_PLAN.md` §2.2 / `UX-P0-03` / `UX-P0-04` 完全一致）。

### UC-18 关闭 Run 的 `confirmDisband` 门禁与 UI 二次确认缺失

- **前置条件**：存在活跃 Run，分别从 Captain MCP 工具路径与人类 UI（`RunsScreen`）发起关闭。
- **操作步骤**：
  1. Captain 调用 `orch_run(action="close")` 且不传 `confirmDisband: true`。
  2. 人类用户在 `RunsScreen` 点击红色 `Close` 按钮（`RunsScreen.tsx:707`）。
- **预期可观测结果**：
  - **工具侧门禁正常**：`tool-router-captain.ts:403-413` 拦截未带 `confirmDisband: true` 的调用，返回 `ERR_RISK_GATE_REQUIRED` 与 `requiresUserDisbandConfirmation: true`。
  - **UI 侧无二次确认（真实 UX 摩擦）**：`i18n.ts:838-841, 1692-1695` 已定义 `runsScreen.confirmCloseTitle` / `confirmCloseMessage` 与 `gcConfirmTitle` / `gcConfirmMessage`，但 `RunsScreen.tsx:468, 707, 717` **从未渲染确认弹窗**，单击 `Close` 即通过 `rpc-handlers.ts:1411` 自动注入 `confirmDisband: true` 立即解散团队并退休所有成员！同理单击顶部或卡片 `Worktree GC` 也无确认弹窗。
- **关联代码锚点**：`packages/server/src/tool-router-captain.ts:403-413`、`packages/paseo-plugin/server/rpc-handlers.ts:1408-1413`、`packages/paseo-plugin/client/screens/RunsScreen.tsx:468, 707, 717`、`packages/paseo-plugin/client/i18n.ts:838-841, 1692-1695`。
- **自动化覆盖映射**：工具门禁见 `packages/server/test/`；**UI 二次确认弹窗无任何测试**。
- **实测验证结果**：`FRICTION`（高危操作：单击误触 `Close` 即刻解散活跃 Run 与所有成员，且未复用已有的 `runsScreen.confirmClose*` i18n 文案）。

---

## 第四章：TasksView 任务视图（UC-19 ～ UC-24）

### UC-19 任务 5 态分组、默认折叠与空态历史 Run 可达

- **前置条件**：Run 中同时包含需关注、进行中、等待前置依赖、排队中、已完成任务，以及历史 `closed` Run。
- **操作步骤**：
  1. 进入 `Tasks` Tab（`orch-tab-tasks`）。
  2. 依次检查 `orch-tasks-group-attention`、`active`、`waiting`、`queued`、`completed`。
  3. 点击 `orch-tasks-completed-toggle` 与 `orch-tasks-recent-runs-toggle` 展开/收起。
- **预期可观测结果**：
  - 5 个分组顺序固定：`attention` -> `active` -> `waiting` -> `queued` -> `completed`。
  - `completed` 与 `recentClosedRuns` 默认折叠；任务为空且无待审批时仍保留错误横幅与 `recentClosedRuns` 入口。
- **关联代码锚点**：`packages/paseo-plugin/client/command-center/TasksView.tsx:866-1015`、`packages/paseo-plugin/client/hooks/useOrchestratorState.ts:480-525`。
- **自动化覆盖映射**：`V-TSK:328, 825`、`E-WSP:335-430`。
- **实测验证结果**：`PASS`（Light & Dark 双主题 E2E 验证分组渲染、已完成与历史 Run 默认折叠及展开交互全部通过；Vitest 覆盖空态分支）。

### UC-20 内联计划审批与待审批风险卡（Approve / Reject + 交叉防双击锁）

- **前置条件**：存在 `planStatus === "pending"` 任务及/或 `pendingApprovals` 审批卡。
- **操作步骤**：
  1. 在 `orch-approval-card-<id>` 点击 `Approve` / `Reject`。
  2. 在 `orch-task-plan-box-<taskId>` 滚动长计划文本（`nestedScrollEnabled`），点击 `Approve plan` / `Reject plan`。
  3. 快速连点同一按钮或同时点同任务对应的 Approval 卡与 Plan 卡按钮。
- **预期可观测结果**：
  - 同步 `pendingTaskIdsRef` 与 `pendingApprovalIdsRef` 双重防重入，且通过 `hasBusyApprovalForTask` / `hasBusyTaskForApproval` 交叉锁定关联任务与审批卡。
  - 失败时在顶部 `orch-tasks-error-banner` 内联展示 `message`、`hint`、`nextSteps` 与可关闭按钮 `orch-tasks-error-dismiss`。
  - 英文标签使用本地化 `Approve`/`Reject` 与 `Approve plan`/`Reject plan`。
- **关联代码锚点**：`packages/paseo-plugin/client/command-center/TasksView.tsx:165-225, 344-428, 639-733`。
- **自动化覆盖映射**：`V-TSK:424, 483, 676, 1041`、`E-WSP:335-380`。
- **实测验证结果**：`PARTIAL`（Light & Dark 双主题 E2E 验证审批卡与内联计划卡 `Approve`/`Reject` 可见性与 `>=44px` 热区通过；并发双击交叉锁由 Vitest 实证通过，E2E 未模拟并发点击）。

### UC-21 仅在可操作失败/停滞态展示 Retry / Upgrade（健康任务精简双列）

- **前置条件**：同时存在健康执行中/排队中任务与失败/停滞/验证失败/待修订任务。
- **操作步骤**：
  1. 对比健康任务卡与需恢复任务卡的底部按钮行。
  2. 在 `failed` 任务卡点击 `orch-task-retry-<id>` 与 `orch-task-upgrade-<id>`。
  3. 对无更高 `upgradeTiers` 的角色点击 `Upgrade tier`。
- **预期可观测结果**：
  - `needsRecoveryActions(task)` 仅对非终态且 `stalled || failed || escalated || verificationPassed === false || verdict === "needs_revision"` 返回 `true`。
  - 需恢复任务展示 `Retry`、`Upgrade tier`、`Cancel`、`View activity`（compact 下单列全宽 `>=44px`）。
  - 健康非终态任务隐藏 `Retry`/`Upgrade`，将 `Cancel` 与 `View activity` 收敛为紧凑双列行（`flex: 1`）。
  - 无更高档位时返回 `ERR_NO_UPGRADE_TIER` 内联错误提示。
- **关联代码锚点**：`packages/paseo-plugin/client/command-center/TasksView.tsx:52-61, 467-579`、`packages/paseo-plugin/client/hooks/useOrchestratorState.ts:1566-1620`。
- **自动化覆盖映射**：`V-TSK:483, 1041`、`E-WSP:345-365`。
- **实测验证结果**：`PARTIAL`（Light & Dark 双主题 E2E 验证失败任务卡 `Retry`/`Upgrade`/`Cancel`/`View activity` 可见性与 44px 热区通过；健康任务隐藏 `Retry`/`Upgrade` 与 `ERR_NO_UPGRADE_TIER` 分支由 Vitest 覆盖，E2E 未断言健康卡不显示 `Retry`/`Upgrade`）。

### UC-22 验证命令列表展开（与“验证输出展开”能力差距）

- **前置条件**：任务 `verifyCommands.length > 0`。
- **操作步骤**：
  1. 点击 `orch-task-verify-toggle-<taskId>`（默认折叠 `▸ verify (N)`）。
  2. 查看 `orch-task-verify-list-<taskId>` 展开内容。
- **预期可观测结果**：
  - 展开展示等宽命令行 `$ <cmd>`，再次点击折叠隐藏。
- **关联代码锚点**：`packages/paseo-plugin/client/command-center/TasksView.tsx:447-490`。
- **自动化覆盖映射**：`V-TSK:328`、`E-WSP:385-400`。
- **实测验证结果**：`GAP`（**重大能力空白**：当前仅展开静态 `verifyCommands` 命令字符串列表，**未展示** `KernelVerifier` 实际执行的 stdout/stderr、退出码与失败日志摘要；且按钮 `accessibilityLabel` 仅为通用 `"Expand"`/`"Collapse"`，缺少任务名与 `"verify"` 上下文）。

### UC-23 `waiting_dependency` 预期暂挂驻留与零误报隔离

- **前置条件**：任务或租约处于 `waiting_dependency` 状态。
- **操作步骤**：
  1. 检查 `TasksView` 中 `orch-tasks-group-waiting` 分组及 `orch-task-waiting-hint-<taskId>` 提示。
  2. 检查 `NextActionBanner` 与 `CompactTeamHeader` 徽章计数。
- **预期可观测结果**：
  - 独立归入平静的 `Waiting (n)` 分组，不进入 `Needs attention`，不触发 `stalled` 计数或 `resolve_stalled_or_fail` 横幅。
  - 状态标签使用冻结文案 `Waiting on dependency` / `等待前置依赖`，提示停滞计时已暂停、前置解除后原位恢复。
  - 深浅双主题下分组标题、徽章与提示文字对比度均满足 WCAG AA `>= 4.5`。
- **关联代码锚点**：`packages/paseo-plugin/client/command-center/TasksView.tsx:44-45, 326-333, 945-958`、`packages/paseo-plugin/shared/ui-contracts.ts:389-396`、`packages/paseo-plugin/client/hooks/useOrchestratorState.ts:480-525, 566-590`。
- **自动化覆盖映射**：`V-TSK:856, 938`、`V-CTR:3793, 4119`。
- **实测验证结果**：`PARTIAL`（Vitest 全覆盖；**E2E 未构造 `waiting_dependency` 种子任务验证实机渲染**）。

### UC-24 任务卡片跨 Tab 跳转至 Activity 并自动聚焦 `taskId`

- **前置条件**：在 `TasksView` 查看任意任务卡片。
- **操作步骤**：
  1. 点击 `orch-task-activity-<taskId>`（`View activity`）。
  2. 验证面板自动切换到 `Activity` Tab 且显示任务焦点芯片。
- **预期可观测结果**：
  - 调用 `inspectActivityForTask(taskId)` 设置 `focusedTaskId` 并切换 `activeTab = "activity"`。
  - `ActivityView` 渲染 `orch-activity-clear-focus-btn`（`Task: <taskId> ×`），列表与筛选计数均按该任务收敛。
- **关联代码锚点**：`packages/paseo-plugin/client/command-center/TasksView.tsx:592-615`、`packages/paseo-plugin/client/hooks/useOrchestratorState.ts:1773-1776`。
- **自动化覆盖映射**：`V-TSK:483`、`E-WSP:560-570`。
- **实测验证结果**：`PASS`（Light & Dark 双主题 E2E 验证点击 `orch-task-activity-task-failed` 跳转并清除焦点的完整闭环通过）。

---

## 第五章：DeliverView 交付视图（UC-25 ～ UC-29）

### UC-25 合并队列 7 态视觉与语义区分

- **前置条件**：处于 L2/L3 模式，`deliverState.queueItems` 分别包含全部 7 种 `MergeQueueStatus`。
- **操作步骤**：打开 `Deliver` Tab（`orch-tab-deliver`），逐项核查 7 态渲染：
  `queued`（`accent`）、`merging`（`statusWarning` + `ActivityIndicator`）、`merged`（`statusSuccess`）、`conflict`（`statusDanger`）、`smoke_failed`（`statusDanger`）、`failed`（`statusDanger`）、`aborted`（`foregroundMuted` + 中性边框）。
- **预期可观测结果**：
  - 每项显示 `orch-merge-item-<id>`、`orch-merge-status-<id>`、分支与任务元信息。
  - 仅 3 种失败态（`conflict`/`failed`/`smoke_failed`）渲染红色恢复操作行（`Retry merge` / `Resolve with integrator`）。
  - 所有前景色均经过 `resolveReadableTextOnSurface` 对 `surface2` 做对比度修正。
- **关联代码锚点**：`packages/protocol/src/run.ts:71-79`、`packages/paseo-plugin/client/command-center/DeliverView.tsx:16-33, 417-630`。
- **自动化覆盖映射**：`V-DLV:305`、`E-WSP:442-505`（仅覆盖 `conflict` 与 `merged`）。
- **实测验证结果**：`FRICTION`（① `DeliverView.tsx:489` 直接渲染原始英文枚举值如 `smoke_failed`，未做 i18n 映射；② E2E 未覆盖 `queued`/`merging`/`smoke_failed`/`failed`/`aborted` 5 态）。

### UC-26 冲突文件列表与错误详情展示

- **前置条件**：队列条目包含非空 `conflictFiles` 与 `error`。
- **操作步骤**：在 `DeliverView` 查看 `conflict` 卡片内部结构。
- **预期可观测结果**：
  - 渲染 `orch-merge-conflicts-<id>`，列出所有 `selectable` 冲突文件路径（`dangerOnSurface2`）。
  - 渲染 `orch-merge-error-<id>`（`accessibilityRole="alert"`, `selectable`）。
- **关联代码锚点**：`packages/paseo-plugin/client/command-center/DeliverView.tsx:497-537`。
- **自动化覆盖映射**：`V-DLV:305`、`E-WSP:466-476`。
- **实测验证结果**：`PASS`（Light & Dark 双主题 E2E 验证 `orch-merge-conflicts-mq-conflict-1` 与 `orch-merge-error-mq-conflict-1` `role="alert"` 渲染通过）。

### UC-27 合并队列 Retry / Resolve 防双击锁与失败自恢复

- **前置条件**：队列条目处于 `conflict` / `failed` / `smoke_failed`。
- **操作步骤**：
  1. 快速连点 `orch-merge-retry-<id>` 或 `orch-merge-resolve-<id>`（或同时点击二者）。
  2. 模拟回调 rejected 后再次点击。
- **预期可观测结果**：
  - `inFlightItemsRef` + `localPendingItemIds` + 受控 `pendingItemId` 三重守卫保证同一条目仅发出一次请求。
  - 请求完成后（含 reject）在 `finally` 中释放锁，按钮恢复可点击。
  - 窄屏下两按钮纵向堆叠（`minHeight: 44`），桌面横排等宽。
- **关联代码锚点**：`packages/paseo-plugin/client/command-center/DeliverView.tsx:96-119, 540-625`。
- **自动化覆盖映射**：`V-DLV:387, 443, 569`。
- **实测验证结果**：`PARTIAL`（Vitest `PASS`；E2E 仅校验按钮可访问性与 44px 热区，未执行真实点击防双击）。

### UC-28 首屏置顶 Deliver CTA、脏工作树警告与交付失败横幅

- **前置条件**：L2/L3 模式，`workspaceDirty` 为 `true` 或 `lastDeliverError` 非空。
- **操作步骤**：
  1. 进入 `Deliver` Tab，无需向下滚动合并队列即可检视顶部摘要卡 `orch-deliver-branch-summary`。
  2. 点击 `orch-deliver-submit-btn`（`Deliver to <branch>`）。
- **预期可观测结果**：
  - `orch-deliver-submit-btn`、`orch-deliver-dirty-warning`（`accessibilityRole="alert"`）与 `orch-deliver-error-banner` 均**置顶在顶部摘要卡内**，位于 `orch-deliver-queue` 之上，避免长队列把主按钮挤出首屏。
  - 提交中展示 `Delivering…`、`ActivityIndicator`、`busy: true` 且 `deliveringRef` 阻断双击。
  - 后端交付强校验 `requireClean: true`，且要求 `run.status === "active"` 及队列无未决条目（`queued`/`merging`/`conflict`/`smoke_failed`/`failed`）。
- **关联代码锚点**：`packages/paseo-plugin/client/command-center/DeliverView.tsx:169-340`、`packages/paseo-plugin/server/rpc-handlers.ts:1460-1505`。
- **自动化覆盖映射**：`V-DLV:479, 495, 632`、`V-CTR:2921`、`E-WSP:485-495`。
- **实测验证结果**：`FRICTION`（`DeliverView.tsx:307` 即使 `workspaceDirty === true` 或 `queueItems` 存在冲突/未决项或 `aheadCommits === 0`，主按钮仍保持可点击而非视觉禁用提示；用户点击后才会收到服务端拒绝错误）。

### UC-29 L1 轻量委派模式下 Deliver Tab 禁用与直连守卫

- **前置条件**：活跃 Run 为 `mode === "delegation"`（L1）。
- **操作步骤**：
  1. 打开指挥舱观察 `orch-tab-deliver`。
  2. 若直接渲染 `DeliverView`（`state.hiddenInL1 === true`），观察降级卡片。
- **预期可观测结果**：
  - `orch-tab-deliver` `disabled={true}`、`opacity: 0.45`，`accessibilityLabel` 追加 `"Deliver is hidden in L1 Delegation mode."`。
  - 若 `params.tab === "deliver"`，自动回退展示 `tasks` Tab。
  - 直接渲染 `DeliverView` 时隐藏队列、脏警告与提交按钮，仅展示 `deliver.l1HiddenTitle` / `deliver.l1HiddenDesc`。
- **关联代码锚点**：`packages/paseo-plugin/client/command-center/OrchestratorPanel.tsx:78-96, 267-277`、`packages/paseo-plugin/client/command-center/DeliverView.tsx:62-94`。
- **自动化覆盖映射**：`V-DLV:221`、`V-SKL:987`、`E-WSP:505-545`。
- **实测验证结果**：`PASS`（Light & Dark 双主题 E2E 验证 L1 工作区 `orch-tab-deliver` `disabled` 与零溢出/可读性通过；直接渲染 `hiddenInL1` 卡片由 Vitest 覆盖）。

---

## 第六章：ActivityView 动态流与 InboxCard 时间线卡片（UC-30 ～ UC-35）

### UC-30 All / Notes / Errors 精确总计数与分段筛选

- **前置条件**：Run 包含超过 100 条混合记录（`event` / `comm` / `note` / `log`，含 `warn`/`error`）。
- **操作步骤**：
  1. 查看 `orch-activity-filter-all`、`orch-activity-filter-notes`、`orch-activity-filter-errors` 胶囊计数。
  2. 在 3 个筛选之间来回切换。
- **预期可观测结果**：
  - `useOrchestratorState` 传递**未预过滤且未在 100 条截断**的完整合并时间线给 `ActivityView`（但注意 `orch.run.detail` 服务端上限为最近 300 条 events/commLog，`orchLogsListRpc` 默认拉取 100 条）。
  - 胶囊显示精确总计数，`errors` 计数包含 `error` 和 `warn` 级别。
  - `All` / `Notes` / `Errors` 胶囊具有 `role="tab"`, `aria-selected`。
- **关联代码锚点**：`packages/paseo-plugin/client/command-center/ActivityView.tsx:131-155, 224-289`、`packages/paseo-plugin/client/hooks/useOrchestratorState.ts:1294-1359`、`packages/paseo-plugin/server/rpc-handlers.ts:1375-1384`。
- **自动化覆盖映射**：`V-SKL:1303`、`V-ACT:263, 291`、`E-WSP:572-612`。
- **实测验证结果**：`FRICTION`（E2E 验证 `All`/`Notes`/`Errors` `role="tab"` 筛选与已注入错误日志可见通过；但 `ActivityView.tsx:434` 每个列表卡片头部的 `<Pressable>` 错用了 `accessibilityRole="tab"`，语义上应为 `button`）。

### UC-31 任务焦点联动与清除筛选

- **前置条件**：从 `TasksView` 跳转携带 `focusedTaskId`（或面板参数 `params.taskId`）。
- **操作步骤**：
  1. 观察 `orch-activity-clear-focus-btn`（`Task: <taskId> ×`）以及重新计算的胶囊计数。
  2. 点击 `orch-activity-clear-focus-btn` 清除焦点。
- **预期可观测结果**：
  - 仅显示 `item.taskId === focusedTaskId` 的条目（若整个列表均无 `taskId` 元数据则保留调用方预过滤结果）。
  - 清除后芯片消失，恢复全量记录与计数。
- **关联代码锚点**：`packages/paseo-plugin/client/command-center/ActivityView.tsx:125-135, 291-311`。
- **自动化覆盖映射**：`V-ACT:263, 291`、`E-WSP:560-570`。
- **实测验证结果**：`PASS`（Light & Dark 双主题 E2E 验证任务焦点芯片显示与一键清除闭环通过）。

### UC-32 SharedNotes 懒加载、缓存隔离与报错重试

- **前置条件**：时间线包含 `category === "note"` 条目（仅含标题元信息，未预拉正文）。
- **操作步骤**：
  1. 点击 `orch-activity-item-<noteId>` 展开笔记。
  2. 观察加载态 `orch-activity-note-loading-<id>` -> 正文 `orch-activity-note-body-<id>`。
  3. 模拟 `onReadNote` 报错 -> 观察 `orch-activity-note-error-<id>` 与 `orch-activity-note-retry-<id>` -> 点击重试恢复。
  4. 收起再展开同时间戳笔记确认命中缓存不重复请求；更新时间戳后自动失效重拉。
- **预期可观测结果**：
  - 缓存键为 `${runId}:${noteKey}:${timestamp}`，跨 Run 严格隔离、内容更新自动 bust。
  - 重试按钮位于头部折叠 `Pressable` 外部，避免嵌套交互冲突。
  - 同步抛错与返回 `null` 均安全降级。
- **关联代码锚点**：`packages/paseo-plugin/client/command-center/ActivityView.tsx:166-210, 520-599`。
- **自动化覆盖映射**：`V-ACT:349, 458`、`E-WSP:580-590`（成功路径；错误重试待补 E2E）。
- **实测验证结果**：`PARTIAL`（Vitest 全覆盖；E2E 仅覆盖成功展开正文）。

### UC-33 100 条分页加载（Load earlier）与筛选切换自动重置

- **前置条件**：过滤后记录数 `> 100`（如 250 条）。
- **操作步骤**：
  1. 验证首屏仅渲染 100 条，底部显示 `orch-activity-load-earlier-btn`（`Expand +100`）。
  2. 点击加载更多 -> 显示 200 条。
  3. 切换筛选到 `Errors` 再切回 `All`，验证分页重置回 100 条。
- **预期可观测结果**：
  - `ACTIVITY_PAGE_SIZE = 100`，`paginationRef` 以 `${runId}|${filter}|${focusedTaskId}` 为签名同步重置，避免切回时复活旧 limit。
  - 元信息条 `orch-activity-meta-bar` 显示 `visibleItems.length/filteredItems.length`。
- **关联代码锚点**：`packages/paseo-plugin/client/command-center/ActivityView.tsx:13, 102-115, 625-652`。
- **自动化覆盖映射**：`V-ACT:553`。
- **实测验证结果**：`PARTIAL`（Vitest `PASS`；**E2E 未覆盖分页**）。

### UC-34 InboxCard 单来源与混合来源批次折叠卡片

- **前置条件**：Captain 会话时间线收到 `<orchestrator_inbox>` 消息（含 `kernel_events` / `member_reports` / `progress_summary` / `<inbox_overflow>`）。
- **操作步骤**：
  1. 观察 `createInboxTimelineTransformer` 转换后的折叠卡片 `orch-inbox-card-<batchId>`（外层 `testID="inbox-card"`）。
  2. 对比单来源真实成员批次与混合/系统批次的徽章与摘要。
  3. 点击展开查看分组条目、`note:` 引用芯片、`inbox-open-run` 与 `inbox-open-board` 导航按钮。
- **预期可观测结果**：
  - 永不泄露原始 XML（流式阶段显示 `Receiving team inbox…`，解析失败显示紧凑降级提示）。
  - 单来源（无 kernel 事件、完整未截断且全部为同一真实成员角色）显示 `orch-inbox-role-badge-<role>` 与单行 `orch-inbox-single-headline`。
  - 混合来源显示 `orch-inbox-mixed-badge` 与分类计数芯片（`done`/`blocked`/`question`/`system`）。
  - `overflow.remaining > 0` 显示 `orch-inbox-overflow-badge`（`+N`）与展开说明。
  - 折叠头部仅外层暴露单个 `accessibilityRole="button"`（内层兼容 `inbox-card-toggle` 设 `accessible={false}`）。
- **关联代码锚点**：`packages/paseo-plugin/client/inbox/InboxCard.tsx:419-1290`、`packages/paseo-plugin/client/inbox/transformer.ts:440-545`。
- **自动化覆盖映射**：`V-ACT:702-1054, 1722`、`V-CTR:1201-2253`、`E-SRF:158`（仅解析/Schema 契约）；`E-SRF:216`（**宿主阻塞 skip**）。
- **实测验证结果**：`FRICTION`（① `InboxCard` 多处直接使用原始 `theme.colors.accent` / `statusWarning` / `statusDanger` / `statusSuccess` 文本色，**未调用** `resolveReadableTextOnSurface`，深浅主题可能出现低对比度；② 桌面端 `keepaliveRow` 仅 `minHeight: 30`、`inbox-open-run`/`board` 仅 `36px`；③ 真实时间线 E2E 被隔离 HOME 无凭据阻塞）。

### UC-35 InboxCard 连续 keepalive 保活批次与纯 ACK 自动折叠

- **前置条件**：时间线出现连续 `kind="keepalive" action_required="false"` 且无 `kernelEvents`/`memberReports` 的批次，以及紧随其后的纯 ACK 回复。
- **操作步骤**：
  1. 观察 `foldConsecutiveKeepaliveItems` 折叠后的细灰状态栏 `orch-inbox-keepalive-bar`。
  2. 点击展开 `orch-inbox-keepalive-details` 查看最近最多 24 条原始记录（`MAX_KEEPALIVE_GROUP_ENTRIES = 24`）。
- **预期可观测结果**：
  - 多条连续纯保活及紧邻单条 ACK 折叠为一条：`Keepalive & progress sync (Nx)`、`ACK` 徽章、耗时/行数字节摘要、最新时间。
  - 已有 ACK 后不再吞并额外的连续 ACK；含实质内容、动作或可操作批次立即打断折叠。
  - 展开提示 `Read-only · no action required`。
- **关联代码锚点**：`packages/paseo-plugin/client/inbox/transformer.ts:272-415`、`packages/paseo-plugin/client/inbox/parseInbox.ts:69-85`、`packages/paseo-plugin/client/inbox/InboxCard.tsx:480-715`。
- **自动化覆盖映射**：`V-ACT:1055-1721`。
- **实测验证结果**：`PARTIAL`（Vitest 全覆盖；**E2E 被宿主阻塞**）。

---

## 第七章：全局 RunsScreen 与 TeamsScreen（UC-36 ～ UC-42）

### UC-36 RunsScreen 折叠式 `+ New Captain` 抽屉与一键创建

- **前置条件**：通过侧栏 `Baton Runs` 打开 `runs-screen`。
- **操作步骤**：
  1. 确认默认状态下 `runs-new-captain-drawer` 处于折叠态。
  2. 点击 `runs-new-captain-toggle` 展开抽屉。
  3. 切换工作区（多工作区时可见）、团队、模式（4 档）与门禁（3 档），点击 `runs-new-captain-submit`。
- **预期可观测结果**：
  - 折叠按钮 `minHeight: 44px`、`accessibilityState={{ expanded }}`，展开/收起文案含 `▾`/`▴`。
  - 模式与门禁分为独立行（`runs-captain-mode-row` / `runs-captain-gate-row`）。
  - 提交成功后展示 `runs.captainCreated` 提示并自动跳转新 Captain 会话；失败显示 `ErrorBanner`。
- **关联代码锚点**：`packages/paseo-plugin/client/screens/RunsScreen.tsx:437-530`。
- **自动化覆盖映射**：`V-CTR:4304`。
- **实测验证结果**：`PARTIAL`（Vitest `PASS`；**E2E `sidebar-screens.spec.ts` 未点击展开 `+ New Captain` 抽屉**）。

### UC-37 RunsScreen 2×2 指标卡、5 态 Tab 筛选与详情 3 子 Tab

- **前置条件**：系统存在 `active`（重启后冷启动转为 `paused`）与 `closed` Run。
- **操作步骤**：
  1. 在 `runs-screen-tabs` 依次切换 `All`、`Active`、`Paused / interrupted`、`Awaiting review`、`Closed`。
  2. 检查卡片 `run-metrics-<runId>` 的 2×2 网格（Tasks / Members / Branch / Updated）。
  3. 点击卡片或 `Details` 打开 `run-detail`，切换 `Activity feed` / `Overview` / `Logs`。
- **预期可观测结果**：
  - Tab 筛选精确匹配并显示对应 badge 计数。
  - `feed` 与 `logs` 两个 `ActivityView` 实例以不同 `key` 隔离筛选状态；`logsQuery` 仅在切到 `logs` Tab 时启用轮询（10s）。
  - 顶部显示实时流状态徽章 `runs-live-status`；事件超过 300 条时显示 `runs.truncated`。
- **关联代码锚点**：`packages/paseo-plugin/client/screens/RunsScreen.tsx:641-860`。
- **自动化覆盖映射**：`V-CTR:3055, 4304`、`E-SDB:20-130`。
- **实测验证结果**：`PARTIAL`（Light & Dark 双主题 E2E 验证 Tab 筛选与冷启动 `paused`/`closed` 卡片回显通过；`E-SDB` 未覆盖 `run-detail` 展开、`logs` 子 Tab 及 `run-metrics-*` 网格几何校验）。

### UC-38 TeamsScreen 浏览器式顶部 Tab 与 4 子 Tab 编辑

- **前置条件**：通过侧栏 `Teams` 或 Command Center 打开 `teams-screen`。
- **操作步骤**：
  1. 查看 `teams-screen-tabs`：`[team-1] [team-2] [+] | [Host Routes (N)]`。
  2. 点击 `teams-tab-add` 快速克隆新建团队。
  3. 在 `teams-sub-tabs` 依次切换 `Overview`、`Tiers`、`Anchors`、`Dynamic`。
  4. 测试 CSV 输入（支持中英文逗号保序）、`DraftNumericInput` 清空不闪变 `0`、锚点/动态角色增删及 `tier` 内联直绑模型搜索。
- **预期可观测结果**：
  - 稳定 key（`teamIdsRef`/`anchorIdsRef`/`dynamicIdsRef`）避免编辑角色名或增删卡片时焦点丢失。
  - `Dynamic` 子 Tab 显示 `teams-dynamic-pattern-hint` 说明 `*` 多实例规则。
  - 被角色或队长引用的 tier 禁用 `Remove tier` 并提示 `teams.tierInUseHint`。
  - `scopeHint` 明确区分全局团队/路由与工作区级 Captain Profile 绑定。
- **关联代码锚点**：`packages/paseo-plugin/client/screens/TeamsScreen.tsx:1645-1845, 2090-2720`、`packages/paseo-plugin/client/components/DraftNumericInput.tsx:1-127`。
- **自动化覆盖映射**：`V-CTR:1008, 1075, 4531, 4801`、`E-SDB:29-60`（仅测进入与切到 Routes Tab）。
- **实测验证结果**：`PARTIAL`（**E2E 未覆盖 4 子 Tab 内部展开编辑与新建团队**；且 `TeamsScreen` 顶部 Tab 与 `AccordionCard` 等控件缺 `minHeight: 44px`）。

### UC-39 TeamsScreen 异步 AI 团队设计器与轮询容错

- **前置条件**：处于 `teams-screen`，展开 `teams-assist-card`（桌面默认展开，compact 默认折叠）。
- **操作步骤**：
  1. 选择 `Designer 工作区`（目录未就绪时显示预留高度的 `teams-assist-workspace-placeholder` 防布局跳动）。
  2. 输入自然语言需求，点击 `teams-assist-send`。
  3. 观察后台异步轮询 `orch.teams.assist.status` 直至终态（`completed`/`failed`/`canceled`/`timeout`），或点击 `New Chat` / `Open Session`。
- **预期可观测结果**：
  - `orch.teams.assist({ async: true })` 立即返回 `jobId`，前端按 `ASSIST_POLL_INTERVAL_MS = 1000ms` 轮询；容忍最多连续 2 次失败（第 3 次 `ASSIST_POLL_MAX_ERRORS = 3` 报错终止）。
  - 切换工作区、点击 `New Chat` 或组件卸载时立即自增 `assistPollSeqRef` 并清理 timer，防止竞态回写。
  - AI 更新成功后自动取消待执行的手动防抖自动保存、更新 `lastSaved*JsonRef` 与 draft，并刷新 `teams`/`routes`/`catalog` 与 latest revision。
- **关联代码锚点**：`packages/paseo-plugin/client/screens/TeamsScreen.tsx:68-70, 770-920, 1855-2040`。
- **自动化覆盖映射**：`V-CTR:2759, 4531`、`V-PLG:2914, 4230`。
- **实测验证结果**：`PARTIAL`（Vitest 全覆盖；**E2E 零覆盖**）。

### UC-40 Host Routes 路由自适应、主机白名单策略与 Fallback 降级链

- **前置条件**：在 `teams-screen` 切换到 `teams-tab-routes`。
- **操作步骤**：
  1. 检查 `direct-mcp` 配置卡（`mcpAdvertiseHost`、`mcpPort` 1–65535）。
  2. 展开 `host-card-<hostId>` 切换 `coordinator` / `worker-only` 并配置 `allowedTiers` 白名单与能力标签。
  3. 在缺失必需/可选档位提示卡点击一键补齐或绑定。
  4. 展开某条路由，配置主 Provider/Model（超 16 个模型显示搜索框）、触发条件（`RATE_LIMIT`/`QUOTA`/`TIMEOUT`/`SERVER`/`AUTH`）与多级 Fallback 链。
- **预期可观测结果**：
  - `local` 主机标题以 `当前守护进程` 标识避免 `(local)` 歧义。
  - 无自定义配置时 `orch.routes.read` 自动调用 `adaptDefaultRouteProfileToHosts` 适配本机/单 Provider 目录。
  - 校验器实时拦截主机离线、白名单禁止、`maxConcurrency <= 0`、空 `fallback.on`、Provider 未就绪或模型缺失并显示红色问题计数。
- **关联代码锚点**：`packages/paseo-plugin/client/screens/TeamsScreen.tsx:2740-3400`、`packages/paseo-plugin/server/rpc-handlers.ts:805, 1938`。
- **自动化覆盖映射**：`V-PLG:3787, 4409`、`V-CTR:4531, 4801`、`E-SDB:51-55`（仅切 Tab）。
- **实测验证结果**：`PARTIAL`（Vitest 全覆盖；**E2E 仅切换 Tab 未展开配置校验与 Fallback 编辑**）。

### UC-41 TeamsScreen 500ms 防抖自动保存与 OCC 冲突保护

- **前置条件**：在 `teams-screen` 编辑合法或临时不合法草稿。
- **操作步骤**：
  1. 修改团队描述或路由并发数，观察顶部自动保存徽章状态流转。
  2. 清空必填字段使 schema 校验失败。
  3. 模拟并发修改导致保存返回 `saved: false`（`revisionConflict`）。
  4. 点击 `Reload` 刷新最新配置。
- **预期可观测结果**：
  - 初始静态提示为低对比静音文字 `teams-autosave-hint`（`Valid changes auto-save`）。
  - 合法变更 500ms 防抖后自动调用 `orch.teams.save` / `orch.routes.save` 携带 `revision`，状态徽章依次展示 `Auto-saving…` -> `Auto-saved`。
  - Schema 不合法时暂停自动保存并展示 `warning` 徽章。
  - 冲突或网络错误时展示 `danger` 徽章并保留本地草稿供修复/刷新；`reloadAll` 使用 `reloadSeqRef` 取消在途保存并保护基线引用。
- **关联代码锚点**：`packages/paseo-plugin/client/screens/TeamsScreen.tsx:940-1040, 1445-1500, 1665-1705`。
- **自动化覆盖映射**：`V-CTR:912, 1008, 4531`。
- **实测验证结果**：`PARTIAL`（Vitest `PASS`；**E2E 未覆盖自动保存与冲突状态**）。

### UC-42 TeamsScreen 移动端与桌面端响应布局与搜索过滤

- **前置条件**：`layout.compact === true`（390×844）对比 `!layout.compact`（桌面）。
- **操作步骤**：
  1. 检查 `teams-assist-card` 默认展开态（移动端折叠、桌面展开）。
  2. 检查 `FieldPair`、`SegmentedChoice`、`TileChoice` 在窄屏的单列/换行堆叠。
  3. 检查模型数量 `> 16` 时搜索框过滤与切 Tab 自动清空搜索词。
- **预期可观测结果**：
  - 窄屏无横向溢出（`teams-screen-tabs` 等有意横向滚动栏除外）。
  - 切 Tab 或切换展开的 tier/route 自动清空 `modelSearch`。
- **关联代码锚点**：`packages/paseo-plugin/client/screens/TeamsScreen.tsx:266-465, 665, 948-950, 2395-2420`。
- **自动化覆盖映射**：`V-CTR:1075, 4531`、`E-SDB:35-60`。
- **实测验证结果**：`FRICTION`（`TeamsScreen` 的模型搜索框 `minHeight: 34`、AI 发送按钮在 compact 下 `minHeight: 36`、工作区占位框 `36px`，均低于 44px 移动端触控建议值）。

---

## 第八章：跨视口、双主题对比度、触控热区、无障碍、错误恢复与跨表面命名/导航（UC-43 ～ UC-50）

### UC-43 Light & Dark 双主题 WCAG AA 对比度核验

- **前置条件**：在 `colorScheme: "light"` 与 `colorScheme: "dark"` 下渲染全部页面与组件。
- **操作步骤**：
  1. Vitest 侧使用 Paseo `0.22.4` 真实深浅色板调用 `contrastRatio` 校验 `>= 4.5`。
  2. Mobile Web E2E 侧在隔离 Paseo `0.23.0` 执行 `expectThemeReadable` 对全可见启用文本节点做 alpha 合成对比度计算。
- **预期可观测结果**：
  - 所有核心指挥舱、向导、任务卡、交付卡、动态流、RunsScreen、TeamsScreen 主/次文本与徽章在深浅主题下清晰可读。
- **关联代码锚点**：`packages/paseo-plugin/client/ui-kit.tsx:100-185`、`e2e/mobile-web/fixtures/app.ts:465-670`。
- **自动化覆盖映射**：`V-CTR:3271, 3793, 4304`、`V-TSK:938`、`E-SDB` / `E-WSP`。
- **实测验证结果**：`PARTIAL`（**E2E 阈值缺口**：`fixtures/app.ts:476` 默认 `minContrast = 3.0`，未达到正文 WCAG AA `4.5:1` 标准；且 `InboxCard` 多处未接入 `resolveReadableTextOnSurface`）。

### UC-44 移动端 44px 触控热区合规盘点

- **前置条件**：`compact === true`（390×844 手机视口）。
- **操作步骤**：逐组件测量所有可点击控件 `minHeight`。
- **预期可观测结果**：理想状态下移动端所有主要/次要交互控件高度均 `>= 44px`。
- **关联代码锚点**与**实测盘点表**：
  - **已达标 (`>= 44px`)**：`LaunchWizardCard` 全部按钮与单选卡、`OrchestratorPanel` 3 Tab 与错误关闭、`CompactTeamHeader`（compact 下 44px，桌面 36px）、`NextActionBanner` CTA 与简报折叠、`TasksView` 全部按钮/折叠头、`DeliverView` 全部按钮、`ActivityView`（compact 下 44px，桌面 36px）、`CaptainToggle` ChoiceRow、`RunPillPopover` mode/merge 按钮、`RunsScreen` `runs-new-captain-toggle`。
  - **未达标（真实摩擦）**：
    - `ui-kit.tsx:361` `TierChip`：`minHeight: compact ? 28 : 32`
    - `ui-kit.tsx:431` `ActionButton`：`minHeight: compact ? 36 : 40`（影响 `RunsScreen`、`TeamsScreen`、`RunPillPopover`、`ErrorBanner` 内大量按钮）
    - `ui-kit.tsx:499` `TabBar`：无 `minHeight: 44`（仅靠 `paddingVertical: 8`）
    - `TeamsScreen.tsx:172, 245, 1997, 2409, 3171`：`Field`/`CsvField` `40px`、`teams-assist-send` compact `36px`、`modelSearch` `34px`、`teams-screen-tabs` 无 `minHeight: 44`
    - `DraftNumericInput.tsx:113`：`minHeight: 38`
    - `InboxCard.tsx:574, 1237, 1265`：桌面 `keepaliveRow` `30px`、`inbox-open-run`/`board` `36px`（compact 下 `44px`）
- **自动化覆盖映射**：`E-WSP` 仅对指挥舱核心按钮断言 `>= 44px`，未扫描 `RunsScreen`/`TeamsScreen`。
- **实测验证结果**：`FRICTION`（全局 UI Kit 基础组件 `ActionButton` / `TierChip` / `TabBar` 在 compact 下仍小于 `44px`）。

### UC-45 ARIA 语义与 Windows UIA 无障碍树兼容性

- **前置条件**：通过屏幕阅读器或 Windows UIA 检查各页面无障碍树。
- **操作步骤**：遍历关键组件的 `accessibilityRole`、`accessibilityLabel`、`accessibilityState` 与嵌套关系。
- **预期可观测结果**：
  - 交互控件具唯一且明确的 role 与非空 label，不出现按钮嵌套按钮、普通进度条误用 `alert`、列表折叠项误用 `tab` 等噪音。
- **关联代码锚点**（检出的真实语义问题）：
  1. `NextActionBanner.tsx:59`：`kind === "none"` 平静推进窄条误设 `accessibilityRole="alert"`（噪音）。
  2. `TasksView.tsx:270`：任务卡外层 `<View>` 设 `accessibilityRole="button"` 并包裹内部多个真实按钮（嵌套交互角色冲突）。
  3. `DeliverView.tsx:422`：合并队列项外层 `<View>` 同样误设 `accessibilityRole="button"` 并包裹 `Retry`/`Resolve`。
  4. `ActivityView.tsx:434`：时间线展开条目 `<Pressable>` 误设 `accessibilityRole="tab"`（非 tablist 内标签页，应为 `button`）。
  5. `TasksView.tsx:448-455`：`orch-task-verify-toggle-<id>` 的 `accessibilityLabel` 仅为通用 `"Expand"`/`"Collapse"`，缺失任务名与命令数量上下文。
  6. `LaunchWizardCard.tsx:557-565`：RNW 未透传 `accessibilityState.checked` 为 DOM `aria-checked`。
  7. `InboxCard.tsx:922`：外层 `Pressable` 内仍保留不可访问的 disabled 内层 `Pressable` (`inbox-card-toggle`)，虽已 `accessible={false}` 但仍属冗余包装。
- **自动化覆盖映射**：`V-ACT:901, 1005`、`V-SKL:1566`、`E-APP`、`E-WSP`。
- **实测验证结果**：`FRICTION`（存在 6 处明确 ARIA/UIA 语义瑕疵；Windows UIA 真机巡检待人工执行）。

### UC-46 零横向溢出（含 RNW `<ScrollView>` 内层节点裁剪检查）

- **前置条件**：390×844 手机视口加载长标题、长分支名、长报错与多按钮卡片。
- **操作步骤**：调用 `expectContainerNoHorizontalOverflow` 逐层检查文档与非横向滚动后代节点的 `scrollWidth <= clientWidth + 1` 及 `rect.right <= clipRight + 1`。
- **预期可观测结果**：全部已测表面均零横向溢出（仅 `role="tablist"` 或纯 X 轴滚动栏豁免）。
- **关联代码锚点**：`e2e/mobile-web/fixtures/app.ts:288-433`。
- **自动化覆盖映射**：`E-CMD`、`E-SDB`、`E-WSP`。
- **实测验证结果**：`PASS`（Light & Dark 双主题 E2E 对 Command Center、RunsScreen、TeamsScreen、LaunchWizardCard、CompactTeamHeader、NextActionBanner、TasksView、DeliverView、ActivityView 及 L1/Brief 工作区全数通过容器级零溢出断言）。

### UC-47 错误恢复边界、实时流重连与冷启动中断自愈

- **前置条件**：模拟 RPC 超时/拒绝、SSE/订阅断连恢复（`error`/`closed` -> `live`）或守护进程重启（`bootId` 变化）。
- **操作步骤**：
  1. 重启隔离 daemon 触发 `active` Run 冷启动降级为 `paused`，检查 `NextActionBanner` 提示与 `RunsScreen` 筛选归类。
  2. 订阅状态从 `error`/`closed` 恢复到 `live`，验证 `useOrchestratorState` 自动 `invalidateRunQueries()`。
  3. 逐个触发 `runsQuery` / `detailQuery` / `logsQuery` / `teamsQuery` / `routesQuery` / `catalogQuery` / `onReadNote` 错误，验证 `ErrorBanner` 重试或内联 dismiss。
- **预期可观测结果**：
  - 守护进程重启后活跃 Run 自动标为 `paused`（`waiting_dependency` 租约保持完好不被误杀为 stalled），指挥舱与 `RunsScreen` 均提供一键 `Resume`。
  - 订阅重连自动补拉最新状态，无需手动刷新浏览器。
  - 所有查询报错均有明确 `ErrorBanner` + `Retry` / `Dismiss`；操作报错按 `wizard`/`header`/`tasks`/`deliver` scope 就近展示。
- **关联代码锚点**：`packages/core/src/machine/liveness.ts:282-435`、`packages/paseo-plugin/client/hooks/useOrchestratorState.ts:1391-1407`、`packages/paseo-plugin/client/command-center/OrchestratorPanel.tsx:196-255`。
- **自动化覆盖映射**：`E-WSP:290-308`（冷启动 `run_paused`）、`E-SDB:106-116`、`V-CTR:3055`、`V-ACT:349, 458`、`V-DLV:443, 495`。
- **实测验证结果**：`PARTIAL`（冷启动路径有 E2E 覆盖；**订阅断连重连、RPC 500 报错重试等错误恢复边界缺少 E2E**）。

### UC-48 Run 自动命名派生、自定义重命名与历史 Run 兼容回退

- **前置条件**：创建新 Run（提供自然语言目标 / 简报标题或显式自定义 `displayName`），或读取未写入 `displayName` 的历史 Run。
- **操作步骤**：
  1. 分别检查无自定义名称时由 `deriveRunDisplayName` 派生出的中/英文标题（去除 Markdown 前缀与客套引导词、按 Unicode code points 安全截断并追加 `· L1/L2/L3`）。
  2. 检查显式提供自定义名称（`customDisplayName: true`）时在 `CompactTeamHeader`（`orch-header-display-name`）与 `RunsScreen` 卡片的呈现与徽章标记。
  3. 检查历史旧 Run（`displayName` 缺失）在各表面回退为 `teamName` 的兼容表现。
- **预期可观测结果**：
  - `normalizeCustomDisplayName` 过滤控制字符与空白并按码点截断至 `64`（不撕裂 emoji 代理对），空串返回 `null`。
  - `deriveRunDisplayName` 在存在 `customName` 时完整保留不覆盖不追加模式后缀；自动派生时中文限 `24` 码点、英文限 `36` 码点并优先按词边界截断，同时支持 `naming.autoLabel` / `naming.customLabel` 徽章渲染。
  - 无 `displayName` 的历史 Run 平滑回退 `teamName`，零崩溃。
- **关联代码锚点**：`packages/core/src/machine/naming.ts:1-283`、`packages/paseo-plugin/client/command-center/CompactTeamHeader.tsx:87-109`、`packages/paseo-plugin/client/screens/RunsScreen.tsx:614-633`。
- **自动化覆盖映射**：`V-NAM:26-315`、`V-CTR:3793, 4119`、`V-ACT:1420`。
- **实测验证结果**：`PARTIAL`（核心命名算法与 UI 渲染 Vitest 全覆盖；**E2E 未覆盖自定义重命名与长 CJK/Emoji 截断实机呈现**）。

### UC-49 `InboxCard` 导航桥接（`inbox-open-run` / `inbox-open-board`）与失败降级

- **前置条件**：Captain 会话时间线展开 `InboxCard`，宿主分别处于完整能力（`openScreen` + `workspaceLayout` + `rpc`）、仅 `openScreen`、RPC 失败及无导航能力 4 种环境。
- **操作步骤**：
  1. 点击展开卡片底部的 `inbox-open-run`（打开 Runs 详情）与 `inbox-open-board`（打开工作区指挥舱 `Activity` Tab）。
  2. 模拟 `orch.run.detail` RPC 抛错或返回缺失 `captainRef.workspaceId`。
  3. 模拟旧宿主不提供任何导航桥接（`hasInboxNavigator() === false`）。
- **预期可观测结果**：
  - `openRun(runId)` 调用 `openScreen({ screenId: "runs", params: { runId } })`。
  - `openBoard(runId)` 先经 RPC 解析 `captainRef.workspaceId`，成功则调用 `workspaceLayout(workspaceId).open({ panelId: "orchestrator", params: { tab: "activity", runId } }, { placement: { type: "explorer" } })`；若 RPC 抛错或缺少 `workspaceId`，自动降级调用 `openRun(runId)` 不抛未捕获异常。
  - 宿主无导航能力时隐藏两个按钮并展示提示文本。
- **关联代码锚点**：`packages/paseo-plugin/client/inbox/runtime.ts:47-120`、`packages/paseo-plugin/client/inbox/InboxCard.tsx:1226-1290`。
- **自动化覆盖映射**：`V-ACT:1030`、`V-CTR:1642-1740, 1998-2215`。
- **实测验证结果**：`PARTIAL`（Vitest 全覆盖 4 种宿主降级分支；**E2E 因隔离 HOME 无 provider 凭据阻塞时间线挂载**）。

### UC-50 `RunsScreen` 详情跨主机 `Open workspace` 导航

- **前置条件**：在 `RunsScreen` 选中某条 Run 展开详情的 `Overview` 子 Tab，且 `detail.captainRef.hostId` 指向本机或远端主机节点。
- **操作步骤**：
  1. 点击详情 `Overview` 底部的 `Open workspace` 按钮（`RunsScreen.tsx:839-846`）。
  2. 对比 `hostId` 对应本机与远端主机目录项（`catalogHosts`）时的 `navigation.openWorkspace` 传参。
- **预期可观测结果**：
  - 通过 `resolveServerId(ref.hostId, catalogHosts)` 解析目标宿主 `serverId`；匹配远端主机时透传 `{ workspaceId: ref.workspaceId, serverId }`，本机或无映射时省略 `serverId`。
  - 当 `navigation` 未注入时按钮自动置 `disabled`。
- **关联代码锚点**：`packages/paseo-plugin/client/screens/RunsScreen.tsx:398-406, 839-846`。
- **自动化覆盖映射**：`V-CTR:3055, 3257`。
- **实测验证结果**：`PARTIAL`（Vitest 覆盖按钮渲染与 `navigation` 绑定；**E2E 未覆盖真实跨主机 `openWorkspace` 跳转**）。

---

## 第九章：实测汇总、覆盖空白清单与优先修复建议

### 9.1 隔离 Paseo 0.23.0 Mobile Web E2E 实测明细

执行命令（从主仓库只读运行，未污染 worktree）：
```bash
PASEO_BIN=/home/billy/.local/bin/paseo \
PLAYWRIGHT_BROWSERS_PATH=/home/billy/Projects/personal/orchestrator/e2e/mobile-web/.browsers \
node scripts/run-playwright.mjs test
```

结果总计：**`26 passed / 2 skipped / 0 failed`（总耗时 `3.2m`，`exit 0`）**

| Spec | Light (`390×844`) | Dark (`390×844`) | 说明 |
| --- | :---: | :---: | --- |
| `plugin-approval.spec.ts` | 2 PASS | 2 PASS | Decline 未加载 / Allow 侧栏入口 `role="button"` + `aria-label` |
| `command-center.spec.ts` | 2 PASS | 2 PASS | 3 核心命令 + 6 废弃项已移除 + 打开指挥舱/Teams |
| `sidebar-screens.spec.ts` | 1 PASS | 1 PASS | Teams/Runs 导航、Tab 切换、冷启动 `paused`/`closed` 回显 |
| `workspace-panels.spec.ts` | 6 PASS | 6 PASS | 单一面板 launcher、桌面 `1280×800` 顶栏按钮、seeded `teamConfig`、活跃 L3 / Deliver / L1 禁用 / Activity 笔记与错误 / `confirm_brief` |
| `seeder-and-surfaces.spec.ts` | 2 PASS / 1 SKIP | 2 PASS / 1 SKIP | 隔离守卫 + Inbox XML 解析通过；Composer pills 与 `InboxCard` 因隔离 HOME 无 provider 凭据显式 skip |

### 9.2 验证状态分布（UC-01 ～ UC-50，共 50 条）

| 状态 | 数量 | 对应用例 |
| --- | :---: | --- |
| `PASS` | 9 | UC-01, UC-02, UC-08, UC-19, UC-24, UC-26, UC-29, UC-31, UC-46 |
| `PARTIAL` | 25 | UC-05, UC-09, UC-10, UC-11, UC-12, UC-14, UC-16, UC-20, UC-21, UC-23, UC-27, UC-32, UC-33, UC-35, UC-36, UC-37, UC-38, UC-39, UC-40, UC-41, UC-43, UC-47, UC-48, UC-49, UC-50 |
| `FRICTION` | 14 | UC-03, UC-04, UC-06, UC-07, UC-13, UC-15, UC-18, UC-25, UC-28, UC-30, UC-34, UC-42, UC-44, UC-45 |
| `GAP` | 2 | UC-17（指挥舱缺暂停/关闭控制 + `RunPillPopover` 生产不可达）, UC-22（缺验证 stdout/stderr 输出展开） |

### 9.3 优先修复建议（供架构师评审）

#### P0 / 高风险交互与安全门禁
1. **高危不可逆操作补齐二次确认弹窗**（UC-18 + 源码审计）：
   - `RunsScreen.tsx:468, 707, 717` 单击 `Close` / `Worktree GC` 无确认弹窗（`i18n.ts:838-841, 1692-1695` 已有文案未接线，且 `rpc-handlers.ts:1411` 自动注入 `confirmDisband: true`）；
   - `TeamsScreen.tsx:2113-2121, 2732-2741, 3384-3395, 3418-3429` 4 处破坏性操作（`Remove team`、`Reset teams`、`Remove route`、`Reset routes`）均无确认弹窗，且触发 500ms 自动保存静默覆盖 Host Settings。
2. **`TasksView` 验证输出展开 + 修复托管 `actionError` 永久无法关闭缺陷**（UC-22 + 源码审计）：
   - 补齐 `KernelVerifier` 实际执行输出（stdout/stderr/退出码/越界路径）及审查 `findings` 折叠预览，并放宽 `TasksView.tsx:445` 外层渲染守卫；
   - 修复 `TasksView.tsx:845` `{!actionError && localError ? ...}` 导致来自 `useOrchestratorState.ts:1549, 1600, 1626, 1649` 的托管 `actionError` 横幅永久缺少关闭按钮的问题。
3. **指挥舱 `CompactTeamHeader` 增补活跃 Run 控制 + 恢复 `RunPill` 轻量速览 Popover**（UC-17）：
   - 鉴于 v1.0.0 生产态 `RunPill.tsx:403-416` 旁路了 `RunPillPopover` 导致 `resume_captain_wake`/`set_mode`/`set_merge_strategy` 在 UI 层完全不可达，需同时在指挥舱头部补齐暂停/恢复/关闭控制，并恢复重构 `RunPillPopover` 轻量速览入口。
4. **修复 `Activity` Tab 徽章与页内 `Errors` 胶囊计数失同步**（源码审计）：
   - `useOrchestratorState.ts:1365-1367` 仅统计 `logsQuery` 错警，漏计 `event`/`comm` 异常，而 `ActivityView.tsx:148-151` 统计全量 `activityItems`；应统一口径。

#### P1 / 无障碍（ARIA/UIA）、对比度与移动端热区
5. **修复 5 处 ARIA 语义错用**（UC-45）：
   - 移除 `NextActionBanner.tsx:59` 平静推进条（`kind === "none"`）上的 `accessibilityRole="alert"`；
   - 移除 `TasksView.tsx:270` 与 `DeliverView.tsx:422` 外层容器的 `accessibilityRole="button"`（消除嵌套交互）；
   - 将 `ActivityView.tsx:434` 折叠卡片头从 `accessibilityRole="tab"` 改为 `button`；
   - 为 `TasksView.tsx:448` 验证折叠按钮补充任务名与命令数 `accessibilityLabel`。
6. **统一 UI Kit 移动端 44px 热区**（UC-44）：提升 `ActionButton`（`36 -> 44`）、`TabBar`、`TierChip`（`28 -> 44` 或扩大 hitSlop）、`TeamsScreen` 的 `modelSearch`（`34px`）/`teams-assist-send`（`36px`）与 `DraftNumericInput`（`38px`）。
7. **`InboxCard` 接入 `resolveReadableTextOnSurface` & 提升 E2E 对比度门限**（UC-34, UC-43）：修复 `InboxCard` 原始语义色直出；评估将 `e2e/mobile-web/fixtures/app.ts:476` 的 `minContrast` 从 `3.0` 分层提升至正文 `4.5` / 大字与 UI 边框 `3.0`。

#### P2 / 文案一致性、反馈闭环与 E2E 覆盖补齐
8. **消除中文模式混排英文标签**（UC-06, UC-25）：i18n 化 `TasksView.tsx:49-52, 260-263, 474`、`DeliverView.tsx:489` 队列状态枚举、`TeamsScreen.tsx:2358, 3306`。
9. **`Command Center` 的 `gc-worktrees` 增加用户可见执行反馈**（UC-04），并评估 `DeliverView.tsx:307` 在脏工作树/冲突/0 提交态下给出更明确的禁用或确认提示（UC-28）。
10. **补齐 E2E 盲区**：新增 `zh-CN` project、`confirm_brief` 预览折叠与跳转、健康 vs 失败任务按钮对比、`waiting_dependency` 渲染、`RunsScreen` `+ New Captain` 抽屉与详情/Logs Tab、`TeamsScreen` 4 子 Tab / AI Designer 轮询 / Fallback 链、`ActivityView` 100 条分页与笔记报错重试；以及提供可控 mock provider/profile 环境以解除 `InboxCard` / `CaptainToggle` / `RunPill` / `Rebind Profile` 的 E2E skip。

> **Baton v1.1 定稿关联文档**：[UX_OPTIMIZATION_PLAN.md](./UX_OPTIMIZATION_PLAN.md)（统一三波路线与 Wave 3 UI 打磨）· [RFC_L1_L2_INPLACE_MODES.md](./RFC_L1_L2_INPLACE_MODES.md)（Wave 1：L1/L2 就地共驾与防撞内核）· [RFC_STALL_TRIAGE_SIDECAR.md](./RFC_STALL_TRIAGE_SIDECAR.md)（Wave 2：停滞判定漏斗与双切片侧车）。
