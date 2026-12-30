# Mobile Web UI verification (L1)

L1 自动化层：**Playwright + Paseo Web（React Native Web）+ 390×844 手机视口（浅色 / 深色双主题 project）** 驱动真实隔离 Paseo daemon（预置 `orchestrator.teamConfig`、活跃 L3/brief/L1 Run、空运行向导工作区 + 归档 `closed` Run 与结构化日志），验证 **Baton v1.0.0**（`@baton/*`，插件 `id="baton"`，`packages/paseo-plugin`）统一指挥舱 UI 渲染、无障碍属性、窄屏零横向溢出（含 RNW `<ScrollView>` 内层节点）与双主题全文本对比度可读性。

> **Baton v1.0.0 验证基线**：Paseo `>= 0.22.1`（`0.23.0` ready；下列沙箱宿主限制实测于 Paseo `0.22.4`）；全仓 Vitest `41/41` 测试文件 / **`515/515`** 用例通过；本套件 **`26 passed / 2 skipped`**（28 用例 = 14 用例 × Light/Dark 双主题）。

它不是原生设备测试：不覆盖 Android/iOS 原生手势、IME/键盘避让、原生抽屉动画、通知与真机性能。

## 覆盖矩阵

| Spec | 用例 / project | 覆盖内容 |
| --- | :---: | --- |
| `tests/plugin-approval.spec.ts` | 2 | 插件执行审批 decline/allow 与侧栏入口 `role="button"` / `aria-label` |
| `tests/command-center.spec.ts` | 2 | Command Center 收敛为 3 个统一命令（断言废弃 6 项已移除），打开统一 `orch-panel-root` 与 `teams-screen` |
| `tests/sidebar-screens.spec.ts` | 1 | `teams-screen` / `runs-screen` 导航、Tab 切换、seeded active（重启后经冷启动恢复为 `paused`）+ closed Run 回显、空 `active` 过滤、容器级零溢出与双主题全文本对比度 |
| `tests/workspace-panels.spec.ts` | 6 | 单一面板 launcher（断言旧 5 入口已移除）、移动端菜单呼出 `orch-panel-root`、`LaunchWizardCard` 单列堆叠与 `radio` a11y；独立 `wizardWorkspace` 验证 Paseo 端到端加载非默认 `orchestrator.teamConfig`（`agy-team` + `team` 档位）与 `orch-wizard-recent-runs-toggle`；桌面 `1280×800` 顶栏按钮从零打开 `orch-panel-root`；seeded L3 `CompactTeamHeader`（含 `orch-header-open-captain-btn`）+ Profile 换绑抽屉（显式断言空 Profile 回退文案）+ `NextActionBanner`（`run_paused` / `Resume Run`）+ `orch-tab-bar` + `TasksView`（待审批/失败切片/内联计划全部交互按钮 `role="button"`/`aria-label`/`>=44px`、验证展开、已完成折叠、历史 `closed` Run 折叠）；`DeliverView`（含 `orch-merge-error-mq-conflict-1` 与按钮 a11y/高度）与 L1 禁用 Deliver；`ActivityView` 分段筛选/笔记正文展开/跨 Tab 任务焦点联动、Errors 筛选显式断言已注入日志 `verifier:verification_failed` 与 `merge:merge_conflict_detected`、`briefWorkspace` 显式断言 `confirm_brief`（`Run brief awaiting confirmation` / `Confirm & Kickoff`）与横幅可读性 |
| `tests/seeder-and-surfaces.spec.ts` | 3 (1 skip) | `assertIsolatedHome`（`os.userInfo().homedir`、`realpathWithAncestor` symlink 穿透、覆盖 `process.env.HOME`、自定义 `PASEO_HOME`/`XDG_*`/`BATON_*`/`ORCH_*`）；`buildSeededInboxXml` 经真实 `parseOrchestratorInbox` 与 `inboxRenderDataSchema` 校验（`complete===true`、`truncated===false`、单来源 vs 混合来源）；带明确宿主阻塞原因 skip 的 `orch-captain-toggle-pill` / `orch-run-status-pill` / `orch-inbox-card-*` |

双主题 project（`playwright.config.ts`，共 28 个用例）：
- `mobile-web-chromium-light`（`colorScheme: "light"`）
- `mobile-web-chromium-dark`（`colorScheme: "dark"`）

核心辅助断言（`fixtures/app.ts`）：
- `expectContainerNoHorizontalOverflow(page, target: Locator | string, label)`：同时校验文档、目标容器以及所有非横向滚动后代（包含 RNW 垂直 `<ScrollView>` 的 `scrollWidth <= clientWidth + 1` 与可见后代 `rect.right <= clipRight + 1`，跳过纯横向 `overflow-x: auto|scroll` 标签栏）。
- `expectThemeReadable(page, target: Locator | string, expectedScheme, { minContrast = 3.0 })`：校验 `prefers-color-scheme` 极性、根背景亮度，并对容器内所有可见非禁用文本节点（主文本、次文本、徽章、按钮、横幅）执行 alpha 混合对比度计算，失败时打印具体节点 `testID`、文本、前/背景色与对比度。
- `expectElementFitsViewport(page, target: Locator | string)`：支持传入作用域 `Locator` 或 `testId`。

## 前置条件与隔离保证

- Node.js ≥ 22
- 已安装 Paseo ≥ 0.22.1（`0.23.0` ready；自动识别 `/opt/Paseo/resources/bin/paseo`，或通过 `PASEO_BIN=/path/to/paseo` 指定）
- Playwright Chromium：若 `e2e/mobile-web/.browsers/` 存在会自动使用，否则显式指定 `PLAYWRIGHT_BROWSERS_PATH` 或执行：
  `cd e2e/mobile-web && PLAYWRIGHT_BROWSERS_PATH=$PWD/.browsers npx playwright install chromium`
- 隔离机制：`fixtures/daemon.ts` 与 `fixtures/seeder.ts` 强制通过 `assertIsolatedHome()` 拦截任何指向真实 OS 用户主目录（`os.userInfo().homedir`）、`os.homedir()`、`env.HOME`、其生产子目录（`.paseo`、`.local/share/paseo`、`.config/baton`、`.config/orchestrator`）、父目录（`.config`、`.local`、`.local/share`）、自定义环境变量（`PASEO_HOME`、`XDG_DATA_HOME`、`XDG_CONFIG_HOME`、`BATON_CONFIG_DIR`、`ORCH_CONFIG_DIR`、`ORCH_RUNS_DIR`、`ORCH_LOG_DIR`）或 symlink 穿透路径；`createIsolatedEnv()` 清理继承的 `PASEO_*`/`XDG_*`/`BATON_*`/`ORCH_*` 并显式将 `HOME`、`USERPROFILE`、`PASEO_HOME`、`XDG_CONFIG_HOME`、`XDG_DATA_HOME`、`BATON_CONFIG_DIR`、`ORCH_CONFIG_DIR`、`ORCH_RUNS_DIR`、`ORCH_LOG_DIR` 与 `ORCH_REPO_ROOT` 绑定在临时目录内；停服与重启使用 `waitForDaemonStopped()` 有界轮询确认 HTTP 端点已下线。

## 运行

在仓库根目录执行（已注册 `test:e2e-mobile`）：

```bash
pnpm test:e2e-mobile
```

或在 `e2e/mobile-web/` 内执行：

```bash
cd e2e/mobile-web
npm ci
PLAYWRIGHT_BROWSERS_PATH=$PWD/.browsers npx playwright install chromium  # 首次
npm test
npm run test:headed
npm run report
```

## 架构

- `fixtures/seeder.ts`：隔离 Fixture Seeder（`realpathWithAncestor`、`assertIsolatedHome`、`buildSeededWorkspaceTeamConfig`、`buildSeededActiveRun`、`buildSeededBriefRun`、`buildSeededL1Run`、`buildSeededClosedRun`、`buildSeededLogs`、`buildSeededInboxXml`、`patchPaseoWorkspaceMetadata`、`seedWorkspaceTeamsCache`、`seedRunToStore`、`seedLogsToFile`）。
- `fixtures/daemon.ts`：worker 级隔离 Paseo daemon 生命周期、`waitForDaemonStopped()`、`seedMatrix()`（创建 `activeWorkspace` / `briefWorkspace` / `l1Workspace` / `wizardWorkspace`，停服并确认下线后写入权威 `paseo.db`（`workspaces.record_json`，Paseo 0.23.0+；不存在时回退旧版 `projects/workspaces.v2.json`）metadata + 缓存 + `runs/` + `logs/`、重启 daemon）。
- `fixtures/app.ts`：真实宿主交互、launcher / 移动顶栏菜单 / 桌面顶栏按钮打开指挥舱、支持 `Locator | string` 的后代级溢出断言、全文本节点 alpha 混合对比度校验、按 project 命名的证据截图。
- `fixtures/test.ts`：扩展 `daemon`、`seededMatrix`（worker 级）与 `workspace`（测试级）fixture，失败时自动附带截图与 daemon 日志尾部。

## 实测宿主限制与发现（Paseo 0.22.4 沙箱基线；0.23.0 兼容）

1. **`orch-header-toggle-btn` testID**：`@getpaseo/plugin` 的 `PluginHeaderButtonContribution` 仅接受 `{ id, workspaceId, button }`，不支持插件指定 `data-testid`。桌面 `1280×800` 下内联渲染为 `role="button"` + `aria-label="Baton"`；手机 `390×844` 下折叠至 `workspace-header-menu-trigger` 菜单内的 `role="menuitem"` `"Baton"`。
2. **`agentProfiles` 与 `orch-role-profile-select-captain`**：Paseo 0.22.4 校验拒绝在 `config.json` 写入顶层 `agentProfiles` 或 `agents.profiles` 字段，因此隔离 daemon 中 `orch.catalog.profiles` 返回 `[]`，换绑抽屉仅渲染空态提示（测试显式断言 `orch-role-profile-select-captain` 不存在且空态文案可见，并执行容器零溢出与可读性检查）。
3. **Composer pills 与 `InboxCard`**：临时隔离 HOME 无已配置 provider/model 凭据与真实 agent 会话，`workspace-new-tab-agent` 仅挂载导入入口（`composer-import-agent-pill`），不挂载插件 `addComposerItem`（`orch-captain-toggle-pill`）、`addComposerPillItem`（`orch-run-status-pill`）或 agent timeline（`orch-inbox-card-*`）。对应测试在 `tests/seeder-and-surfaces.spec.ts` 中显式 `test.skip`，XML 契约通过真实 `parseOrchestratorInbox` + `inboxRenderDataSchema` 校验。
4. **RNW `accessibilityState.checked`**：React Native Web 在 `LaunchWizardCard` 档位单选卡上未将 `accessibilityState.checked` 输出为 DOM `aria-checked` 属性，因此 E2E 通过真实选中边框样式（匹配 `accent` 背景色）校验切换与预选状态。
5. **深色主题对比度修复与双主题全绿**：全文本节点采样曾检出 4 组低于 3.0 对比度的深色模式配色（`accent` on `surface1`/`surface2`、`accentForeground` on `statusWarning`/`statusDanger`），对应修复及 `ActivityView` 胶囊计数修复合入后重跑双主题 `pnpm test:e2e-mobile`，实测 **26 passed / 2 skipped / 0 failed**（`exit 0`），浅色与深色主题全部屏幕与组件均通过对比度、溢出与无障碍断言。

## 相关文档

- [README.md](../../README.md) — Baton v1.0.0 项目概览与快速上手
- [docs/USER_GUIDE.md](../../docs/USER_GUIDE.md) — 详细使用说明与运维调优手册
- [docs/AUTOMATION_TESTING_RUNBOOK.md](../../docs/AUTOMATION_TESTING_RUNBOOK.md) — 自动化测试全流程 Runbook
- [CONTRIBUTING.md](../../CONTRIBUTING.md) — Monorepo 规范与贡献指南
