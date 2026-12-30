# Baton v1.1.0 用户级交互测试用例集（User Interaction Cases）

> **文档状态**：基于 `c5db23f` + Wave 3D 对比度与 E2E 闭环修复，源码逐项核验 + 全量实测完成（Vitest `50/50` 文件 / **`602/602`** 用例通过；隔离 Paseo **`0.23.0`** Playwright E2E 全部 4 个 project **`33 passed / 2 skipped / 0 failed`**）。
>
> **覆盖范围**：`packages/paseo-plugin/client/**`、`index.client.tsx`、`shared/ui-contracts.ts`、`server/rpc-handlers.ts`、`packages/core/src/machine/{gate,naming,stall-triage}.ts`、`packages/server/src/{tool-router-captain,stall-triage-runner}.ts`、`packages/paseo-plugin/test/*.test.ts` 与 `e2e/mobile-web/**`。
>
> **验证等级说明**：
> - `PASS`：源码语义完整且已被 Vitest / Playwright E2E 实证通过。
> - `PARTIAL`：主流程通过，但部分子场景、目标阈值或端到端链路仅覆盖到单测/降级路径/宿主凭据门禁 skip。
> - `GAP`：用户期望能力或自动化测试存在明确缺失（未实现或未覆盖）。
> - `FRICTION`：功能可用，但存在真实的交互摩擦、无障碍噪音、触控热区不足或文案/状态不一致。

---

## 0. 执行基线与实测环境

| 维度 | 基线值 |
| --- | --- |
| Git 基线 | `c5db23f`（分支 `feat/ux-polish-l2`）+ Wave 3D 工作区微修（`ActivityView.tsx`、`LaunchWizardCard.tsx`、`NextActionBanner.tsx`、`TeamsScreen.tsx`、`ui-kit.tsx`、`i18n.ts`、`useOrchestratorState.ts`、`e2e/mobile-web/**`） |
| 宿主 Paseo 版本 | `/home/billy/.local/bin/paseo` (`0.23.0`)；`paseo-plugin.json` 声明 `requirements.paseo: ">=0.22.1"` |
| `pnpm build` | PASS（`tsc -b tsconfig.json && pnpm --filter @baton/paseo-plugin typecheck`） |
| `pnpm typecheck` | PASS（5 个 workspace 包全部通过） |
| `pnpm lint:paseo-dom` | PASS（`Boundary checks passed (0 violations).`） |
| `pnpm lint:ui-i18n` | PASS（`UI i18n check passed (0 violations across 25 file(s)).`） |
| `pnpm test` (Vitest) | PASS（`Test Files 50 passed (50)`, `Tests 602 passed (602)`, `Duration 8.58s`） |
| `e2e/mobile-web` TypeScript | PASS（`npx --prefix e2e/mobile-web tsc -p e2e/mobile-web/tsconfig.json --noEmit`） |
| Playwright 4 projects 汇总 | PASS（**`33 passed / 2 skipped / 0 failed`**，35 条总计；`seeder-and-surfaces.spec.ts:216` 在 light & dark 因隔离 HOME 无 provider 凭据显式 skip） |

### 测试文件简称索引

- `V-ACT`：`packages/paseo-plugin/test/activity-inbox.test.ts`
- `V-CTR`：`packages/paseo-plugin/test/contracts.test.ts`
- `V-DLV`：`packages/paseo-plugin/test/deliver-view.test.ts`
- `V-MBR`：`packages/paseo-plugin/test/members-view.test.ts`
- `V-NAM`：`packages/core/test/naming.test.ts`
- `V-PLG`：`packages/paseo-plugin/test/plugin.test.ts`
- `V-RNS`：`packages/paseo-plugin/test/runs-screen.test.ts`
- `V-RPL`：`packages/paseo-plugin/test/run-pill.test.ts`
- `V-SKL`：`packages/paseo-plugin/test/command-center-skeleton.test.ts`
- `V-STS`：`packages/paseo-plugin/test/stall-triage-sidecar.test.ts`
- `V-TMS`：`packages/paseo-plugin/test/teams-screen.test.ts`
- `V-TSK`：`packages/paseo-plugin/test/tasks-view.test.ts`
- `V-UIP`：`packages/paseo-plugin/test/ui-primitives.test.ts`
- `V-WST`：`packages/paseo-plugin/test/workspace-teams.test.ts`
- `E-APP`：`e2e/mobile-web/tests/plugin-approval.spec.ts`
- `E-CMD`：`e2e/mobile-web/tests/command-center.spec.ts`
- `E-DSK`：`e2e/mobile-web/tests/desktop-wave3.spec.ts`
- `E-SDB`：`e2e/mobile-web/tests/sidebar-screens.spec.ts`
- `E-SRF`：`e2e/mobile-web/tests/seeder-and-surfaces.spec.ts`
- `E-WSP`：`e2e/mobile-web/tests/workspace-panels.spec.ts`
- `E-ZHW`：`e2e/mobile-web/tests/mobile-zh-wave3.spec.ts`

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
  - `lint:ui-i18n` 扫描 25 个客户端文件 0 硬编码中文违规。
  - 原生 `_one` / `_other` 复数键（如 `banner.approveTitle`, `banner.mergeConflictTitle`, `banner.stalledTitle`, `teams.routeIssues`, `assist.messageCount`）以及 `EN_SINGULAR_TEMPLATES`（`live.showing`, `banner.deliverSubtitle`）正确区分单复数。
- **关联代码锚点**：`packages/paseo-plugin/client/i18n.ts:1765-1861`、`packages/paseo-plugin/paseo-plugin.json:8-13`。
- **自动化覆盖映射**：`V-SKL:656, 1795, 2020`、`V-ACT:1420`、`pnpm lint:ui-i18n`、`E-ZHW`。
- **实测验证结果**：`PASS`（Wave 3 已将 `i18n.ts` `singletonToggle` 改为纯中文 `"单例角色"`，`DeliverView.tsx:61` 接入 `mergeStatus.*` i18n，`pnpm lint:ui-i18n` 扫描 25 个文件 0 违规；新增 `mobile-web-chromium-zh` Playwright project（`E-ZHW`）在 `390×844 zh-CN` 下对 `TasksView`/`MembersView`/`DeliverView`/`ActivityView`/`RunsScreen`/`TeamsScreen`（Overview/Anchors/Routes）执行 `expectNoEnglishEnumLeaks` 全部通过）。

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

### UC-15 NextActionBanner 严格优先级派生与主 CTA

- **前置条件**：活跃或空 Run 处于不同状态组合（叠加多种待处理信号）。
- **操作步骤**：逐级验证 `deriveNextAction` 优先级输出与 `orch-next-action-primary-cta` 行为：
  1. 无活跃 Run -> `launch_captain`（`accent`）
  2. `status === "paused"` -> `run_paused`（`warning`，CTA `Resume Run`）
  3. `pendingApprovals.length > 0` -> `approve_gate`（`warning`，CTA `Review & Approve`，跳 `tasks`）
  4. `gate === "brief-confirm" && status === "awaiting_brief" && !briefConfirmed` -> `confirm_brief`（`accent`，CTA `Confirm & Kickoff`）
  5. `mergeQueue` 含 `conflict`/`failed`/`smoke_failed` -> `resolve_merge_conflict`（`danger`，CTA `Open Deliver`，跳 `deliver`）
  6. 任务含 `stalled`/`escalated`/`failed`/`verificationPassed === false`（排除 `done`/`cancelled`/`waiting_dependency`）-> `resolve_stalled_or_fail`（`danger`，CTA `Open Tasks`，跳 `tasks`）
  7. `status === "active"`、L3 隔离模式（非 L1/L2）、任务全为 `done`/`cancelled`（>=1 个）、无 `queued`/`merging` 且 `aheadCommits > 0` -> `ready_to_deliver`（`success`，CTA `Deliver to <branch>`）
  7b. L1/L2 就地模式且全部任务已 `done`/`cancelled`（>=1 个）、无 `queued`/`merging` -> `local_done`（`success` 摘要条，无合并交付 CTA，`ui-contracts.ts:710-725`）
  8. 其余正常执行中或 `closed` 终态 -> `none`（`neutral`，窄条进度提示且无写操作 CTA）
- **预期可观测结果**：
  - 任何叠加场景下严格只展示最高优先级动作，不并排堆叠多个主横幅。
  - `closed` 终态绝不展示任何变更性 CTA。
- **关联代码锚点**：`packages/paseo-plugin/shared/ui-contracts.ts:413-603`、`packages/paseo-plugin/client/command-center/NextActionBanner.tsx:31-180`。
- **自动化覆盖映射**：`V-SKL:363-641, 969`、`E-WSP:240`（`run_paused`）、`E-WSP:619`（`confirm_brief`）。
- **实测验证结果**：`PASS`（Wave 3 已修复 `NextActionBanner.tsx:55-63`：平静推进态 `kind === "none"` 与 L1/L2 全完摘要条 `kind === "local_done"` 均改用 `accessibilityRole="summary"`，消除读屏器/UIA 误报；`surface2` 副标题对比度已通过 `resolveReadableTextOnSurface(..., { fallback: theme.colors.foreground })` 达标 WCAG AA `>= 4.5`）。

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

### UC-17 暂停 / 恢复 / 取消运行与多表面控制入口

- **前置条件**：存在 `active` 或 `paused` Run。
- **操作步骤**：
  1. 在聊天框上方点击 `RunPill`（`orch-run-status-pill`），检查是否弹出 `RunPillPopover` 或直接打开指挥舱。
  2. 检查指挥舱 `CompactTeamHeader` 是否有暂停/恢复/关闭/恢复队长唤醒控制按钮。
  3. 切换至全局 `RunsScreen`，在卡片操作区检查 `Pause` / `Resume` / `Close` / `Worktree GC`。
  4. 在全端 UI 查找 `resume_captain_wake`、`set_mode` 与 `set_merge_strategy` 的可达操作入口。
- **预期可观测结果**：
  - Wave 3 已修复指挥舱与 `RunPill` 控制面：`CompactTeamHeader.tsx:121, 150, 179, 208` 现提供 `orch-header-resume-wake-btn`、`orch-header-pause-btn`、`orch-header-resume-btn`、`orch-header-close-btn`（带 `ConfirmModal` 二次确认）；
  - `RunPill.tsx:1143-1413` 已重构为 4 行速览 Popover（`run-pill-popover`，详见 UC-53），包含档位/状态点、进度条与角色胶囊、阻塞快捷动作、`Go Captain` 与 `Open Command Center`。
- **关联代码锚点**：`packages/paseo-plugin/client/command-center/CompactTeamHeader.tsx:121-235, 469`、`packages/paseo-plugin/client/chrome/RunPill.tsx:1143-1413`、`packages/paseo-plugin/client/screens/RunsScreen.tsx:844-855`。
- **自动化覆盖映射**：`V-RPL`、`V-RNS`、`E-WSP:539`、`E-DSK:145, 206`。
- **实测验证结果**：`PARTIAL`（Wave 3 已补齐 `CompactTeamHeader` 全部运行控制按钮及 `Close` 二次确认并由 `E-WSP`/`E-DSK` 实证；`RunPillPopover` 由 `V-RPL` 全覆盖，但真实 Composer 时间线 E2E 仍因隔离 HOME 无 provider 凭据显式 skip）。

### UC-18 关闭 Run 的 `confirmDisband` 门禁与 UI 二次确认

- **前置条件**：存在活跃 Run，分别从 Captain MCP 工具路径与人类 UI（`RunsScreen`）发起关闭。
- **操作步骤**：
  1. Captain 调用 `orch_run(action="close")` 且不传 `confirmDisband: true`。
  2. 人类用户在 `RunsScreen` 点击红色 `Close` 按钮（`RunsScreen.tsx:843`）。
- **预期可观测结果**：
  - **工具侧门禁正常**：`tool-router-captain.ts:403-413` 拦截未带 `confirmDisband: true` 的调用，返回 `ERR_RISK_GATE_REQUIRED` 与 `requiresUserDisbandConfirmation: true`。
  - **UI 侧门禁已补齐**：Wave 3 已在 `RunsScreen.tsx:543, 844, 855, 1006`（全局 GC、关闭 Run、单 Run GC）与 `CompactTeamHeader.tsx:36, 213, 469`（指挥舱关闭 Run）全部接入 `ConfirmModal` 二次确认弹窗，取消不生效、确认后才提交 RPC（全端 9 处触发点详见 UC-55）。
- **关联代码锚点**：`packages/server/src/tool-router-captain.ts:403-413`、`packages/paseo-plugin/client/components/ConfirmModal.tsx:40`、`packages/paseo-plugin/client/screens/RunsScreen.tsx:543, 844, 855, 1006`、`packages/paseo-plugin/client/command-center/CompactTeamHeader.tsx:213, 469`。
- **自动化覆盖映射**：`V-RNS`、`E-WSP:539`、`E-DSK:145, 206`。
- **实测验证结果**：`PASS`（`E-DSK` 实测 `RunsScreen` Close/GC 与指挥舱 Close 取消不修改状态，`E-WSP` 在 Light/Dark 390×844 下实测指挥舱 Close `ConfirmModal` 通过）。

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
  - 展开展示等宽命令行、执行结果与越界路径摘要：`TasksView.tsx:434-812` 已补齐 `orch-task-verify-oos-*`、`cmd-*`、`cmd-toggle-*`、`stderr-*`、`stdout-*`、`paths-toggle-*`、`artifacts-*` 与 `verdict-*` 折叠预览；
  - `TasksView.tsx:1625` `orch-tasks-error-dismiss` 现同时支持关闭 `localError` 与托管 `actionError`。
- **关联代码锚点**：`packages/paseo-plugin/client/command-center/TasksView.tsx:434-812, 1197-1226, 1584-1645`。
- **自动化覆盖映射**：`V-TSK`、`E-WSP:555-568`。
- **实测验证结果**：`PARTIAL`（Wave 3 已补齐验证 stdout/stderr/退出码/越界路径/verdict 展开及托管 `actionError` 关闭按钮，由 `V-TSK` 单测覆盖；`E-WSP:555-568` 已注入并实测失败验证 `stderr` 输出 `orch-task-verify-stderr-task-failed-0` 及其默认展开、折叠收起与再展开切换，目前仅剩 `stdout`、越界路径与 `verdict` 样本尚未在 E2E 注入）。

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
- **关联代码锚点**：`packages/protocol/src/run.ts:71-79`、`packages/paseo-plugin/client/command-center/DeliverView.tsx:61, 520-712`。
- **自动化覆盖映射**：`V-DLV:305`、`E-WSP:427-505`、`E-ZHW`（零英文枚举泄露）。
- **实测验证结果**：`PARTIAL`（Wave 3 已修复 `DeliverView.tsx:61` 接入 `tKey(locale, "mergeStatus.${status}")`，`E-ZHW` 实测中文模式零原始英文枚举泄露；E2E 仅覆盖 `conflict` 与 `merged`，其余 5 态由 `V-DLV` 覆盖）。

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
- **关联代码锚点**：`packages/paseo-plugin/client/command-center/DeliverView.tsx:355-465`、`packages/paseo-plugin/server/rpc-handlers.ts:1460-1505`。
- **自动化覆盖映射**：`V-DLV:479, 495, 632`、`V-CTR:2921`、`E-WSP:485-495`、`E-ZHW`。
- **实测验证结果**：`PARTIAL`（Wave 3 已在 `DeliverView.tsx:358-465` 增加 `deliverDisabled` 视觉禁用态并新增 `orch-deliver-blockers` 列表说明阻塞原因，避免点击后才报错；E2E 已验证脏工作树警告与按钮可达性）。

### UC-29 L1/L2 就地模式下 Deliver Tab 动态隐藏与直连守卫

- **前置条件**：活跃 Run 为 `mode === "delegation"`（L1）或 L2 无隔离分支变更（`showDeliverTab === false`）。
- **操作步骤**：
  1. 打开指挥舱观察 Tab 栏（3 Tab：Tasks / Members / Activity，不含 `orch-tab-deliver`）。
  2. 若直接渲染 `DeliverView`（`state.hiddenInL1 === true`），观察降级卡片。
- **预期可观测结果**：
  - `OrchestratorPanel.tsx:108-154` 根据 `showDeliverTab` 动态排除 `orch-tab-deliver`（L1/L2 仅 3 Tab，L3 显示 4 Tab）。
  - 若 `params.tab === "deliver"` 且 `!showDeliverTab`，自动回退展示 `tasks` Tab。
  - 直接渲染 `DeliverView` 时隐藏队列、脏警告与提交按钮，仅展示 `deliver.l1HiddenTitle` / `deliver.l1HiddenDesc`。
- **关联代码锚点**：`packages/paseo-plugin/client/command-center/OrchestratorPanel.tsx:108-154`、`packages/paseo-plugin/client/hooks/useOrchestratorState.ts`、`packages/paseo-plugin/client/command-center/DeliverView.tsx:94-127`。
- **自动化覆盖映射**：`V-DLV:221`、`V-UIP`、`E-WSP:503-513`、`E-DSK`。
- **实测验证结果**：`PASS`（Light & Dark 390×844 与 Desktop 1280×800 E2E 均已实证 L1 工作区 `orch-tab-deliver` `toHaveCount(0)` 与零溢出/可读性通过；直接渲染 `hiddenInL1` 卡片及 `computeShowDeliverTab` 排除 `baseBranch`/`orch/<runId>/main` 由 Vitest 覆盖）。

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
- **关联代码锚点**：`packages/paseo-plugin/client/command-center/ActivityView.tsx:131-155, 224-289, 439`、`packages/paseo-plugin/client/hooks/useOrchestratorState.ts:1294-1359`、`packages/paseo-plugin/server/rpc-handlers.ts:1375-1384`。
- **自动化覆盖映射**：`V-SKL:1303`、`V-ACT:263, 291`、`E-WSP:619`、`E-ZHW`。
- **实测验证结果**：`PASS`（Wave 3 已将 `ActivityView.tsx:439` 折叠卡片头部从 `accessibilityRole="tab"` 修复为 `accessibilityRole="button"`，并修复 line 475 非 note 类别徽章 `surface2` 对比度；`E-WSP`（Light/Dark）与 `E-ZHW`（zh-CN）均通过 `>= 4.5` 对比度与零溢出检查）。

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
- **关联代码锚点**：`packages/paseo-plugin/client/inbox/InboxCard.tsx:9, 472-484, 419-1290`、`packages/paseo-plugin/client/inbox/transformer.ts:440-545`。
- **自动化覆盖映射**：`V-ACT:702-1054, 1722`、`V-CTR:1201-2253`、`E-SRF:158`（仅解析/Schema 契约）；`E-SRF:216`（**宿主阻塞 skip**）。
- **实测验证结果**：`PARTIAL`（Wave 3 已在 `InboxCard.tsx:9, 472-484` 接入 `resolveReadableTextOnSurface` 修复角色/强调色可读性；真实时间线 E2E 仍因隔离 HOME 无 provider 凭据显式 skip）。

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
- **自动化覆盖映射**：`V-CTR:1008, 1075, 4531, 4801`、`E-SDB:29-60`、`E-DSK`、`E-ZHW`。
- **实测验证结果**：`PARTIAL`（Wave 3 已由 `E-DSK` 覆盖 `Tiers`/`Anchors`/`Dynamic`/`Routes` 的 `MasterDetailSplit` 双栏与克隆临时团队后取消/确认移除闭环，由 `E-ZHW` 覆盖 `Anchors`/`Dynamic`/`Routes` 窄屏展开态、零溢出、对比度与零英文泄露；`TeamsScreen.tsx:606, 2148, 2186, 2228` 顶部 Tab 与 `AccordionCard` 折叠头已设为 `minHeight: layout.compact ? 44 : undefined`。仅剩 CSV/模型搜索等深度编辑交互待 E2E 扩写）。

### UC-39 TeamsScreen 异步 AI 团队设计器与轮询容错

- **前置条件**：处于 `teams-screen`，点击右上角 `teams-assist-toggle-btn` 展开 `teams-assist-card`（`TeamsScreen.tsx:699, 1898`，全端默认折叠）。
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
  1. 检查 `teams-assist-card` 默认折叠态（全端默认折叠，`TeamsScreen.tsx:699, 1898`，由 `desktop-wave3.spec.ts:43` 校验 `toHaveCount(0)`，展开后跨 Tab 保持）。
  2. 检查 `FieldPair`、`SegmentedChoice`、`TileChoice` 在窄屏的单列/换行堆叠。
  3. 检查模型数量 `> 16` 时搜索框过滤与切 Tab 自动清空搜索词。
- **预期可观测结果**：
  - 窄屏无横向溢出（`teams-screen-tabs` 等有意横向滚动栏除外）。
  - 切 Tab 或切换展开的 tier/route 自动清空 `modelSearch`。
- **关联代码锚点**：`packages/paseo-plugin/client/screens/TeamsScreen.tsx:266-465, 665, 948-950, 2395-2420`。
- **自动化覆盖映射**：`V-CTR:1075, 4531`、`V-TMS`、`E-DSK`、`E-ZHW`、`E-SDB:35-60`。
- **实测验证结果**：`PARTIAL`（Wave 3 已由 `E-DSK` 实测 `1280×800` 宽屏 `<=240px` 概览名片、全局 AI 抽屉与 `MasterDetailSplit` 双栏布局，并由 `E-ZHW` 实测 `390×844` 窄屏单列堆叠、零溢出与 `teams-assist-toggle-btn` `>=44px`；子表单内部分搜索框在 compact 下仍可继续巡检热区）。

---

## 第八章：跨视口、双主题对比度、触控热区、无障碍、错误恢复与跨表面命名/导航（UC-43 ～ UC-50）

### UC-43 Light & Dark 双主题 WCAG AA 对比度核验

- **前置条件**：在 `colorScheme: "light"` 与 `colorScheme: "dark"` 下渲染全部页面与组件。
- **操作步骤**：
  1. Vitest 侧使用 Paseo `0.22.4` 真实深浅色板调用 `contrastRatio` 校验 `>= 4.5`。
  2. Mobile Web E2E 侧在隔离 Paseo `0.23.0` 执行 `expectThemeReadable` 对全可见启用文本节点做 alpha 合成对比度计算。
- **预期可观测结果**：
  - 所有核心指挥舱、向导、任务卡、交付卡、动态流、RunsScreen、TeamsScreen 主/次文本与徽章在深浅主题下清晰可读。
- **关联代码锚点**：`packages/paseo-plugin/client/ui-kit.tsx:100-185, 338-346, 505-525`、`packages/paseo-plugin/client/components/DraftNumericInput.tsx:70`、`packages/paseo-plugin/client/command-center/ActivityView.tsx:133, 480`、`packages/paseo-plugin/client/command-center/LaunchWizardCard.tsx:102, 498, 505, 559, 635`、`packages/paseo-plugin/client/command-center/NextActionBanner.tsx:160`、`packages/paseo-plugin/client/command-center/DeliverView.tsx:344`、`packages/paseo-plugin/client/command-center/OrchestratorPanel.tsx:316`、`packages/paseo-plugin/client/screens/TeamsScreen.tsx:156, 237`、`e2e/mobile-web/fixtures/app.ts:470-480`。
- **自动化覆盖映射**：`V-UIP`、`V-CTR:3271, 3793, 4304`、`V-TSK:938`、`E-SDB` / `E-WSP` / `E-DSK` / `E-ZHW`。
- **实测验证结果**：`PASS`（Wave 3D 已将 E2E 默认 `minNormalContrast` 从 `3.0` 提升至 **`4.5`**，并修复 `ui-kit.tsx`、`NextActionBanner.tsx`、`TeamsScreen.tsx`、`ActivityView.tsx:480`、`LaunchWizardCard.tsx:498, 505, 559, 635`、`DraftNumericInput.tsx:70`、`DeliverView.tsx:344` 与 `OrchestratorPanel.tsx:316` 全部 `foregroundMuted` on `surface2`（原 `4.40 < 4.5`）缺陷；全部 4 个 Playwright project（含 `zh-CN` 展开 `Dynamic`/`Routes` 卡片态）在 `>= 4.5` 门限下 **0 failed** 通过。注：`InboxCard` 实时时间线仍因隔离 HOME 无 provider 凭据显式 skip，已由 `V-ACT` 单测校验）。

### UC-44 移动端 44px 触控热区合规盘点

- **前置条件**：`compact === true`（390×844 手机视口）。
- **操作步骤**：逐组件测量所有可点击控件 `minHeight`。
- **预期可观测结果**：理想状态下移动端所有主要/次要交互控件高度均 `>= 44px`。
- **关联代码锚点**与**实测盘点表**：
  - **已达标 (`>= 44px`)**：`LaunchWizardCard` 全部按钮与单选卡、`OrchestratorPanel` 动态 3/4 Tab 与错误关闭、`CompactTeamHeader`（compact 下 44px，桌面 36px）、`NextActionBanner` CTA 与简报折叠、`TasksView` 全部按钮/折叠头、`DeliverView` 全部按钮、`ActivityView`（compact 下 44px，桌面 36px）、`CaptainToggle` ChoiceRow、`RunPillPopover` mode/merge 按钮、`RunsScreen` `runs-new-captain-toggle`。
  - **Wave 3 改进后已达标 (`compact >= 44px`)**：`ui-kit.tsx:362` 可交互 `TierChip`、`ui-kit.tsx:436` `ActionButton`、`ui-kit.tsx:520` `TabBar`、`DraftNumericInput.tsx:113`，以及指挥舱/MembersView/DeliverView/ActivityView/RunsScreen/TeamsScreen 核心切换按钮与折叠头（`TeamsScreen.tsx:606, 2148, 2186, 2228`，`E-WSP` 与 `E-ZHW` 实测 `>= 44px`）。
  - **尚待核查**：非交互纯展示 `TierChip`（`28px`）及桌面端（`!compact`）次要按钮（`32–38px`）。
- **自动化覆盖映射**：`E-WSP`、`E-DSK`、`E-ZHW`、`V-UIP`。
- **实测验证结果**：`PARTIAL`（Wave 3 已将核心交互基础组件 compact 高度统一提升至 `>= 44px`；部分低频表单内控件待全页面热区扫描覆盖）。

### UC-45 ARIA 语义与 Windows UIA 无障碍树兼容性

- **前置条件**：通过屏幕阅读器或 Windows UIA 检查各页面无障碍树。
- **操作步骤**：遍历关键组件的 `accessibilityRole`、`accessibilityLabel`、`accessibilityState` 与嵌套关系。
- **预期可观测结果**：
  - 交互控件具唯一且明确的 role 与非空 label，不出现按钮嵌套按钮、普通进度条误用 `alert`、列表折叠项误用 `tab` 等噪音。
- **关联代码锚点**：
  - **Wave 3 已修复（移出未决清单）**：
    1. `NextActionBanner.tsx:63`：`kind === "none"` 与 `local_done` 摘要条已改用 `accessibilityRole="summary"`。
    2. `TasksView.tsx:977`：任务卡外层容器已改用 `accessibilityRole="summary"`，消除按钮嵌套冲突。
    3. `DeliverView.tsx:521`：合并队列项外层容器已改用 `accessibilityRole="summary"`，消除按钮嵌套冲突。
    4. `ActivityView.tsx:439`：时间线展开条目 `<Pressable>` 已改用 `accessibilityRole="button"`。
    5. `TasksView.tsx:940-951, 1199`：`orch-task-verify-toggle-<id>` 的 `accessibilityLabel` 已包含任务标题与验证命令数量。
    6. `LaunchWizardCard.tsx:604-605`：档位单选卡已补齐 `accessibilityState={{ selected, checked: selected }}`、`aria-checked` 与 `aria-selected`。
  - **剩余低优先级/待真机复核项**：
    1. `InboxCard.tsx:963`：外层 `Pressable` 内仍保留 `accessible={false}` 的 disabled 内层 `Pressable` (`inbox-card-toggle`) 冗余包装。
- **自动化覆盖映射**：`V-ACT:901, 1005`、`V-SKL:1566`、`E-APP`、`E-WSP`、`E-DSK`、`E-ZHW`。
- **实测验证结果**：`PARTIAL`（Wave 3 已修复上述 6 项 ARIA 语义问题；剩余 `InboxCard.tsx:963` 冗余包装与 Windows UIA 真机巡检待人工执行）。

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

## 第九章：Wave 1–3 新增交互能力（UC-51 ～ UC-56）

### UC-51 `MembersView` 成员面板（置顶活跃/持单 + 已退役折叠 + 反向跳转）

- **前置条件**：工作区存在活跃 Run，且包含 Captain、活跃/持单成员与已退役成员。
- **操作步骤**：
  1. 打开指挥舱切换到 `Members` Tab（`orch-tab-members`）。
  2. 查看置顶的 `orch-members-captain-card`（含 `wake` 状态徽章与 `orch-members-captain-resume-wake-btn` / `orch-members-captain-open-btn`）。
  3. 核查 `orch-members-group-active` 中活跃/持单兜底置顶成员卡片（`orch-member-card-<role>`），点击 `orch-member-jump-task-<role>` / `orch-member-view-tasks-<role>` 跳转 `TasksView` 并自动聚焦对应任务或角色。
  4. 展开默认折叠的 `orch-members-retired-toggle`，确认已退役成员显示且支持只读回看。
- **预期可观测结果**：
  - 活跃与持单成员置顶，已退役成员默认折叠收起不干扰主视图；
  - 支持与 `TasksView` 双向焦点跳转（含清除焦点横幅 `orch-members-clear-focus-btn`）；
  - 双主题及 `zh-CN` 模式下对比度 `>= 4.5`、零横向溢出、移动端核心控件 `>= 44px`。
- **关联代码锚点**：`packages/paseo-plugin/client/command-center/MembersView.tsx:170-825`。
- **自动化覆盖映射**：`V-MBR`、`E-WSP`（`MembersView groups active/retired members, jumps bidirectionally with TasksView`）、`E-DSK`、`E-ZHW`。
- **实测验证结果**：`PASS`（4 个 Playwright project 对应视口/主题/语言全部实测通过，Vitest `V-MBR` 全绿）。

### UC-52 动态 `DeliverView` Tab 与 L1/L2 全完就地落盘摘要条

- **前置条件**：分别准备 L1/L2 就地共驾 Run（无合并队列项且 `integrationBranch` 为占位符 `orch/<runId>/main` 或等于 `baseBranch`）与 L3 契约隔离 Run。
- **操作步骤**：
  1. 打开 L1/L2 就地 Run 指挥舱，检查 Tab 栏数量与 `orch-tab-deliver` 存在性。
  2. 打开 L3 Run 指挥舱，检查 Tab 栏是否展示 4 个 Tab（含 `Deliver`）。
  3. 当 L1/L2 所有任务完成且无待处理合并项时，检查 `NextActionBanner` 渲染的 `local_done` 摘要条。
- **预期可观测结果**：
  - `computeShowDeliverTab` 同时排除占位符 `orch/<runId>/main` 与 `baseBranch`，L1/L2 就地模式动态隐藏 `Deliver` Tab（仅展示 `Tasks` / `Members` / `Activity` 3 个 Tab），L3 或有实际集成队列项时展示 4 个 Tab；
  - L1/L2 全任务完成态渲染 `accessibilityRole="summary"` 的绿色边框 `local_done` 摘要条，不误导用户进入合并交付流程；
  - 直连 `DeliverView` 时仍保留 `hiddenInL1` 守卫与 `orch-deliver-blockers` 阻塞清单。
- **关联代码锚点**：`packages/paseo-plugin/client/hooks/useOrchestratorState.ts:779-799`、`packages/paseo-plugin/client/command-center/OrchestratorPanel.tsx:108-154`、`packages/paseo-plugin/client/command-center/NextActionBanner.tsx:55-104`、`packages/paseo-plugin/client/command-center/DeliverView.tsx:95-145, 355-465`。
- **自动化覆盖映射**：`V-UIP`、`V-DLV`、`V-SKL`、`E-WSP`（L1 隐藏 Deliver）、`E-DSK`（L3 4 Tab vs L1 3 Tab）。
- **实测验证结果**：`PASS`（`computeShowDeliverTab` 排除 `baseBranch` 已有 `V-UIP` 单测回归锁定，L3 vs L1 动态 Tab 切换已由 `E-DSK` & `E-WSP` 双主题实证）。

### UC-53 `RunPill` 4 行速览 Popover（Quick Peek）

- **前置条件**：处于任意挂载活跃 Run 的 Captain 会话 Composer 上方。
- **操作步骤**：
  1. 点击 `orch-run-status-pill` 弹出 `run-pill-popover`。
  2. 依次检查 4 行结构：`run-pill-row-1`（档位徽章 `run-pill-tier-badge` 与状态点 `run-pill-status-dot`）、`run-pill-row-2`（进度条 `run-pill-progress-bar` / 计数 `run-pill-progress-count` / 角色胶囊 `run-pill-role-capsule-<role>`）、`run-pill-row-3`（可选阻塞快捷操作按钮）、`run-pill-row-4`（`run-pill-go-captain` 与 `run-pill-open-command-center`）。
- **预期可观测结果**：
  - 4 行布局紧凑清晰，一眼可读 Run 档位、状态、进度与阻塞项，并支持一键跳回 Captain 或打开完整指挥舱；
  - 所有文本与徽章在深浅双主题下满足对比度要求。
- **关联代码锚点**：`packages/paseo-plugin/client/chrome/RunPill.tsx:1143-1413`。
- **自动化覆盖映射**：`V-RPL`；`E-SRF:216`（隔离 HOME 无 provider 凭据显式 skip）。
- **实测验证结果**：`PARTIAL`（`V-RPL` 单测全覆盖 4 行结构与跳转回调；真实 Composer 时间线 E2E 因隔离 HOME 无 provider 凭据显式 skip）。

### UC-54 `TeamsScreen` 概览瘦身（`<=240px`）+ 全局 AI 抽屉 + `>=840px` `MasterDetailSplit`

- **前置条件**：分别在桌面宽屏 `1280×800` 与手机窄屏 `390×844` 打开 `teams-screen`。
- **操作步骤**：
  1. 在 `1280×800` 下测量 `teams-overview-card` 高度。
  2. 点击右上角 `teams-assist-toggle-btn`（`[✨ AI 定制]`）展开 `teams-assist-card`，切换到 `Host Routes`（`teams-tab-routes`）验证抽屉跨 Tab 保持展开，再点击 `teams-assist-close-btn` 收起。
  3. 依次打开 `Tiers`（`teams-tiers-split`）、`Anchors`（`teams-anchors-split`）、`Dynamic`（`teams-dynamic-split`）与 `Host Routes`（`teams-routes-split`），核验宽屏左右双栏（Master `260–300px`、Detail `<=720px`）与窄屏单列堆叠。
- **预期可观测结果**：
  - 桌面端概览名片高度 `<= 240px`；
  - AI 定制抽屉默认折叠、右上角一键开关且跨团队/路由 Tab 保持状态；
  - `>= 840px` 下 4 个编辑区均渲染 `*-wide` 左右双栏（无横向溢出），`390×844` 下切换为 `*-narrow` 单列布局。
- **关联代码锚点**：`packages/paseo-plugin/client/screens/TeamsScreen.tsx:1861, 1920, 1925, 2325, 3005, 3191, 3379, 4147`。
- **自动化覆盖映射**：`V-TMS`、`E-DSK:15-143`、`E-ZHW:84-160`。
- **实测验证结果**：`PASS`（`E-DSK` 实测 `<=240px`、抽屉跨 Tab 持久、4 组 Master-Detail 几何尺寸与 `>= 4.5` 对比度全部通过；`E-ZHW` 实测中文窄屏 `Overview`/`Anchors`/`Dynamic`/`Routes` 展开态零溢出、对比度 `>= 4.5` 与零英文泄露通过）。

### UC-55 全端 `ConfirmModal` 二次确认安全门禁（9 处触发点）

- **前置条件**：分别位于 `RunsScreen`、`TeamsScreen`、`CompactTeamHeader` 与 `TasksView`。
- **操作步骤**：
  1. `RunsScreen`：分别点击全局 `runs-global-gc-btn`、单 Run `run-close-btn-<id>` 与单 Run GC 按钮，先点击取消确认状态未变更。
  2. `TeamsScreen`：分别点击 `teams-reset-defaults-btn`、`routes-reset-defaults-btn` 以及移除团队/路由触发器，先点击取消确认界面未变更。
  3. `CompactTeamHeader`：点击 `orch-header-close-btn`，在 `orch-header-close-confirm-modal` 点击取消确认 Run 仍保持打开。
  4. `TasksView`：点击任务取消按钮，通过 `ConfirmModal` 二次确认后才执行取消。
- **预期可观测结果**：
  - 全端 4 个组件共 9 处高危不可逆触发点统一复用 `ConfirmModal`（`RunsScreen.tsx:543, 844, 855, 1006`、`TeamsScreen.tsx:2690, 2699, 3468, 4113, 4252, 4262`、`CompactTeamHeader.tsx:213, 469`、`TasksView.tsx:1303, 1660`）；
  - 取消不触发任何 RPC 或状态突变；确认后才真正执行目标操作；弹窗在深浅主题与宽窄视口下对比度 `>= 4.5` 且按钮 `>= 44px`。
- **关联代码锚点**：`packages/paseo-plugin/client/components/ConfirmModal.tsx:40` 及上述 4 个组件对应行。
- **自动化覆盖映射**：`V-RNS`、`V-TMS`、`V-TSK`、`E-DSK`、`E-WSP:539`。
- **实测验证结果**：`PASS`（取消无副作用已由 `E-DSK` 与 `E-WSP` 在桌面/移动双主题实证；确认生效闭环已由 `E-DSK` 实证 `TeamsScreen` 克隆临时团队后取消保留、确认移除以及 `RunsScreen` 全局 GC 取消无副作用、确认后弹窗关闭且受保护活跃/暂停 Run 仍可见；其余确认分支由对应 Vitest 单测覆盖）。

### UC-56 Wave 2 停滞遥测漏斗与无状态诊断侧车（Stall Triage Sidecar）

- **前置条件**：Run 内活跃成员任务触达疑似停滞窗口，服务端启用停滞遥测漏斗与无状态侧车。
- **操作步骤**：
  1. 采集窗口内最近活动记录（上限 `8` 条）与前后快照（`prev` 最多 `800` chars，`now` 最多 `1200` chars，`prev` 目标年龄 `90s`）。
  2. 执行 `redactSensitiveTrace` 与 `escapeUntrustedTrace` 脱敏转义并包裹 `<untrusted_member_trace>` 标签，限制总输入 `<= 3000` chars、输出 `<= 256` tokens、卡片 `<= 900` chars。
  3. 侧车执行受 `MAX_TRIAGE_TIMEOUT_MS = 20_000ms`、熔断阈值 `5` 次 / 冷却 `5min` 与回退剩余时间 `4_000ms` 保护；异常或超硬上限时输出 `formatHardCeilingSummary` 确定性摘要。
- **预期可观测结果**：
  - 敏感信息（密钥/路径等）在送入侧车前完成脱敏，不可信成员输出严格隔离防提示词注入；
  - 侧车完全无状态，单次失败或熔断绝不阻塞主调度引擎；
  - `waiting_dependency` 等预期暂挂状态不进入误报诊断。
- **关联代码锚点**：`packages/core/src/machine/stall-triage.ts:13-578`、`packages/server/src/stall-triage-runner.ts:43-234`。
- **自动化覆盖映射**：`packages/core/test/stall-triage.test.ts`、`packages/server/test/stall-triage.test.ts`、`V-STS`。
- **实测验证结果**：`PARTIAL`（核心漏斗脱敏、重复统计、Prompt 组装、解析、熔断/超时与硬上限降级均已通过 Vitest 集成单测；真实在线 provider 端到端诊断 E2E 尚待外部凭据环境补测）。

---

## 第十章：实测汇总、覆盖空白清单与后续演进建议

### 10.1 隔离 Paseo 0.23.0 Playwright 4-Project 实测明细

执行命令（已修复 `e2e/mobile-web/scripts/run-playwright.mjs` 剥离 pnpm 转发的字面量 `--`，确保 `--project=` 生效）：
```bash
pnpm test:e2e-mobile -- --project=mobile-web-chromium-light
pnpm test:e2e-mobile -- --project=mobile-web-chromium-dark
pnpm test:e2e-mobile -- --project=desktop-chromium-light
pnpm test:e2e-mobile -- --project=mobile-web-chromium-zh
```

结果总计：**`33 passed / 2 skipped / 0 failed`**（总计 35 条测试，**0 failed**，全部 `exit 0`）

| Project | 视口 / 主题 / 语言 | 结果 | 耗时 | 覆盖说明 |
| --- | --- | :---: | :---: | --- |
| `mobile-web-chromium-light` | `390×844` / Light / `en-US` | `14 passed / 1 skipped / 0 failed` | `1.8m` | 审批、命令中心、侧栏双屏、指挥舱/向导/任务/交付/成员/动态流/简报与 `ConfirmModal`；`seeder-and-surfaces.spec.ts:216` skip |
| `mobile-web-chromium-dark` | `390×844` / Dark / `en-US` | `14 passed / 1 skipped / 0 failed` | `1.8m` | 与 Light 同矩阵双主题深色对比度 `>= 4.5` 验证；`seeder-and-surfaces.spec.ts:216` skip |
| `desktop-chromium-light` | `1280×800` / Light / `en-US` | `3 passed / 0 skipped / 0 failed` | `24.8s` | `TeamsScreen` `<=240px` 概览/全局 AI 抽屉/4 组 `MasterDetailSplit`/克隆团队移除 `ConfirmModal`（取消保留+确认移除）、`RunsScreen` GC（取消+确认）与 Close `ConfirmModal`、桌面 `MembersView` & L3 vs L1 动态 Tab & Close `ConfirmModal` |
| `mobile-web-chromium-zh` | `390×844` / Light / `zh-CN` | `2 passed / 0 skipped / 0 failed` | `25.3s` | `OrchestratorPanel` 4 视图与 `RunsScreen`/`TeamsScreen`（Overview/Anchors/Dynamic/Routes 折叠展开态）零英文枚举泄露、`>= 44px` 核心热区、零溢出、`>= 4.5` 对比度 |

### 10.2 验证状态分布（UC-01 ～ UC-56，共 56 条）

| 状态 | 数量 | 对应用例 |
| --- | :---: | --- |
| `PASS` | 18 | UC-01, UC-02, UC-06, UC-08, UC-15, UC-18, UC-19, UC-24, UC-26, UC-29, UC-30, UC-31, UC-43, UC-46, UC-51, UC-52, UC-54, UC-55（注：UC-43 备注 `InboxCard` 实时时间线由 `V-ACT` 覆盖） |
| `PARTIAL` | 34 | UC-05, UC-09, UC-10, UC-11, UC-12, UC-14, UC-16, UC-17, UC-20, UC-21, UC-22, UC-23, UC-25, UC-27, UC-28, UC-32, UC-33, UC-34, UC-35, UC-36, UC-37, UC-38, UC-39, UC-40, UC-41, UC-42, UC-44, UC-45, UC-47, UC-48, UC-49, UC-50, UC-53, UC-56 |
| `FRICTION` | 4 | UC-03, UC-04, UC-07, UC-13 |
| `GAP` | 0 | Wave 1–3 已清零全部原 `GAP`（UC-17 指挥舱控制与 `RunPillPopover`、UC-22 验证 stdout/stderr 展开均已落地） |

### 10.3 Wave 3 闭环摘要与后续演进建议

1. **已在本轮闭环的高危/阻断项**：
   - 全端 9 处高危操作接入 `ConfirmModal` 二次确认（UC-18, UC-55）；
   - `CompactTeamHeader` 补齐暂停/恢复/关闭/恢复唤醒控制，`RunPillPopover` 重构为 4 行速览（UC-17, UC-53）；
   - `TasksView` 补齐验证命令输出（stdout/stderr/退出码/越界路径/verdict）展开与托管 `actionError` 关闭按钮（UC-22）；
   - 动态 `DeliverView` Tab 排除 `orch/<runId>/main` 与 `baseBranch`，补齐 L1/L2 `local_done` 摘要条与 `orch-deliver-blockers` 禁用说明（UC-28, UC-29, UC-52）；
   - E2E 默认对比度门限提升至 WCAG AA `4.5:1`，修复 `ui-kit.tsx`、`NextActionBanner.tsx`、`TeamsScreen.tsx`、`ActivityView.tsx:480`、`LaunchWizardCard.tsx:498, 505, 559, 635`、`DraftNumericInput.tsx:70`、`DeliverView.tsx:344`、`OrchestratorPanel.tsx:316` 与 `InboxCard.tsx` 可读性（UC-34, UC-43）；
   - 新增 `desktop-chromium-light`（`1280×800`）与 `mobile-web-chromium-zh`（`390×844 zh-CN`）两个 Playwright project，`i18n.ts` `singletonToggle` 与 `DeliverView` `mergeStatus.*` 实现零英文枚举泄露；`desktop-wave3.spec.ts` 补齐 `TeamsScreen` 克隆临时团队移除与 `RunsScreen` 全局 GC 的 `ConfirmModal` 取消不生效/确认生效闭环，`mobile-zh-wave3.spec.ts` 补齐 `Dynamic` 与 `Routes` 折叠卡片展开态巡检（UC-06, UC-25, UC-54, UC-55）；
   - 修复 `NextActionBanner.tsx:63` `none`/`local_done` `summary`、`TasksView.tsx:977` / `DeliverView.tsx:521` 卡片 `summary`、`TasksView.tsx:940-951, 1199` 验证按钮上下文 label、`ActivityView.tsx:439` 卡片头 `button` 及 `LaunchWizardCard.tsx:604-605` `aria-checked`（UC-15, UC-30, UC-45）。
2. **剩余待演进/需外部环境事项**：
   - 提供可控 mock provider/profile 环境以解除 `seeder-and-surfaces.spec.ts:216`（`Composer` pills、`RunPillPopover` 与 `InboxCard` 实时时间线）的 2 处显式 skip，并补测 `Rebind Profile` 与 Wave 2 侧车在线诊断 E2E（UC-09, UC-13, UC-34, UC-35, UC-53, UC-56）；
   - `Command Center` 的 `gc-worktrees` 命令补齐用户可见 Toast/反馈横幅（UC-04）；
   - 补齐 `TasksView` 验证 `stdout`/越界路径/`verdict` 样本（`stderr` 失败输出及折叠切换已由 `workspace-panels.spec.ts:555-568` 实测）、`waiting_dependency` 样本、`ActivityView` 100 条分页与笔记报错重试的 E2E 用例（UC-22, UC-23, UC-32, UC-33）；
   - 安排一次 Windows UIA / 读屏器人工无障碍走查（UC-07, UC-45）。

> **Baton v1.1 定稿关联文档**：[UX_OPTIMIZATION_PLAN.md](./UX_OPTIMIZATION_PLAN.md)（统一三波路线与 Wave 3 UI 打磨）· [RFC_L1_L2_INPLACE_MODES.md](./RFC_L1_L2_INPLACE_MODES.md)（Wave 1：L1/L2 就地共驾与防撞内核）· [RFC_STALL_TRIAGE_SIDECAR.md](./RFC_STALL_TRIAGE_SIDECAR.md)（Wave 2：停滞判定漏斗与双切片侧车）。
