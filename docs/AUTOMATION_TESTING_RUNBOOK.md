# Baton v1.2.0 自动化测试全流程 Runbook

本手册是 **Baton v1.2.0**（`@baton/*` 5 包 Monorepo，Paseo 插件 `id="baton"`）的**可执行自动化测试运维文档**，统一覆盖从本地静态门禁、GitHub Actions CI 双 Job、`pnpm test:quiet` 与 Verifier 输出预算、Vitest 单元/契约/真实 Git 套件、隔离沙箱 `test-paseo-live`、隔离测试主机 `venti-test` 部署验证、Windows CUA 桌面 UI 实测、Mobile Web Playwright E2E 到编排器契约自验证闭环的全部流程。

> **安全边界总则**：一切探索性测试、自动化脚本与 UI 回归**严禁污染生产 Paseo Daemon（`192.168.13.3:6767`）与生产目录（`/home/billy/.local/share/paseo`、`~/.config/baton`、`~/.config/orchestrator`）**；未经显式授权禁止对生产主机执行重载或写操作。

---

## 一、事实基准与自动化测试总览

### 1.1 事实基准与能力边界（Baton v1.2.0）

| 项目 | 已核对事实 |
| :--- | :--- |
| **品牌与包版本** | **Baton `1.2.0`**（`@baton/{protocol,core,isolation,server,paseo-plugin}`），Paseo 插件 manifest `id: "baton"`、`name: "Baton"`，CLI 主命令 `baton`（兼容别名 `orch`），MCP server `{ name: "baton", version: "1.2.0" }` |
| **运行时与工具链** | Node.js `>=22.0.0`（宿主机实测 `v24.22.3`）、pnpm `>=12.0.0`（`pnpm@12.29.0`）、TypeScript `^5.9.3`、Vitest `^4.1.11`（实装 `4.1.12`） |
| **Paseo 兼容契约** | `requirements.paseo >= 0.22.1`（**Paseo `0.23.0` ready**；历史 `venti-test` 与 CUA 实测记录基于 `0.22.4`） |
| **配置与协议兼容** | 配置优先 `BATON_CONFIG_DIR`（回退 `ORCH_CONFIG_DIR`）、`~/.config/baton`（回退已有 `~/.config/orchestrator`）、`.baton/teams`（回退 `.orchestrator/teams`）、`.baton/verify.{yaml,yml}`（回退 `.orchestrator/verify.{yaml,yml}` → 零执行静态 `auto-probe`）；底层 MCP 工具短名（`orch_*` / `member_*`）、`<orchestrator_inbox>`、`orch.*` RPC 名与 `orchestrator.teamConfig` 键完整保留 |
| **v1.2.0 自动化验证基线** | `pnpm build` & `pnpm typecheck` 5/5 包通过；`pnpm lint:paseo-dom` **0 violations**；`pnpm lint:ui-i18n` **0 violations（25 文件）**；`pnpm test:quiet` **54/54 files、685/685 tests passed**；GitHub Actions CI 双 Job（[`.github/workflows/ci.yml`](../.github/workflows/ci.yml)）与 `.baton/verify.yaml` 已落地；Playwright 套件含 7 个 spec 文件 / 4 个 project（历史 v1.1.0 实测基线：`33 passed / 2 skipped / 0 failed`） |
| **能力边界与未执行项** | 1. **移动端自动化**：L1 Web 移动视口 Playwright 套件已落地（[../e2e/mobile-web/README.md](../e2e/mobile-web/README.md)，`pnpm test:e2e-mobile`）；L2 原生 Android（Agent Device / 真机或模拟器）**尚未在本机执行**（历史调研归档已随 v1.0.0 文档整理移除）。<br>2. **CI 中 `mobile-web-e2e` 的 Paseo 运行时**：若 Runner 未预装 `/opt/Paseo/resources/bin/paseo` 且未配置 `vars.PASEO_CLI_INSTALL_CMD`，`push`/`pull_request` 会发出 warning 并显式 skip（`workflow_dispatch` 硬失败）。<br>3. **上行 `<orchestrator_inbox>` 传输**：已正式固定为单路径架构（运输层统一 N:1 XML `CaptainOutboxScheduler`，表现层由 `InboxCard` 单来源角色徽标与连续保活折叠承担），不再拆分原生 `sourceAgentId` 双路径。 |

### 1.2 全流程自动化测试总览表

| 流程层级 | 入口脚本 / 工具 | 运行环境与前置条件 | 核心命令 | 证据与输出 | 隔离与安全边界 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **L0 静态门禁** | `package.json` + `scripts/lint-boundaries.mjs` + `scripts/lint-ui-i18n.mjs` | 本地/CI；已执行 `pnpm install` | `pnpm build && pnpm typecheck && pnpm lint:paseo-dom && pnpm lint:ui-i18n` | `tsc` 退出码、`Boundary checks passed (0 violations).`、`UI i18n check passed (0 violations across 25 file(s)).` | 纯只读静态检查，无外部副作用 |
| **L1/L2 Vitest 全量套件** | `vitest.config.ts`（54 文件） | 本地/CI；支持真实 `git` CLI 与系统临时目录 | `pnpm test:quiet`（或 `pnpm test`） | **54/54 files、685/685 tests passed** | 仅在 `os.tmpdir()` 创建临时 Git 仓库与 `FsStore`，用例结束自动清理 |
| **GitHub Actions CI 双 Job** | `.github/workflows/ci.yml` | GitHub Actions（`push` / `pull_request` / `workflow_dispatch`） | `static-and-unit` + 4 路 `mobile-web-e2e` 矩阵 | `static-and-unit` 必跑 5 项门禁；`mobile-web-e2e` 按路径过滤并发跑 4 个 project，失败上传 `.artifacts/`（7 天） | 只读 `contents: read`；`workflow_dispatch` 缺 Paseo CLI 时硬失败 |
| **Mobile Web E2E (L1)** | `e2e/mobile-web/`（7 spec / 4 project） | 隔离临时 HOME + Playwright Chromium | `pnpm test:e2e-mobile` | 4 个 project：`mobile-web-chromium-light`、`mobile-web-chromium-dark`、`desktop-chromium-light`、`mobile-web-chromium-zh`；产物 `e2e/mobile-web/.artifacts/{screenshots,test-results,html-report}` | `assertIsolatedHome()` 拦截任何生产目录或 symlink 穿透 |
| **L3 真实 Paseo E2E** | `scripts/test-paseo-live.mjs` | 宿主机（非受限沙箱）；就绪 LLM Provider + 显式授权 | `pnpm test:paseo-live` | Stages 0–6 结构化日志、`paseo ls` 洁净度断言 | **默认强制隔离沙箱**：自动创建 `dpo-live-sandbox-*` 并拒绝命中生产 `$HOME`（除非显式 `--allow-prod-home`）；默认 `PLUGIN_ID="baton"` |
| **隔离主机 `venti-test` 插件部署验证** | `paseo` CLI + `systemctl --user` | Linux 测试服务 `paseo-test-daemon.service`（`192.168.13.3:6770`） | `pnpm build && paseo --host tcp://192.168.13.3:6770 plugin reload baton --json` | `plugin ls`（`running`/`enabled`/空 `ERROR`）、`plugin logs` 出现 `Plugin ready` | 严格隔离于 `/home/billy/.local/share/paseo-test` 与 `/home/billy/.cache/orchestrator-test/*`；禁用生产 `6767` |
| **Windows CUA 桌面 UI 实测** | Paseo MCP `mcp__paseo__send_agent_prompt` + `cua_run_code` | Windows `exusiai` 桌面已解锁；Paseo Desktop 直连 `venti-test`（`192.168.13.3:6770`） | 向 CUA Agent 下发用例指令（见第五节模板） | `C:\Users\venti\Documents\paseo-venti-evidence\<case>\` 截图 + 界面文本 + UI 断言 | 禁止 `host add`、禁止改 `exusiai` 本地主机、禁止访问生产 `6767`；非无头 CI |
| **编排器契约任务自验证闭环** | `KernelVerifier` + `executeDeliverWithGate` + `member_task(done)` + `member_verdict` | 活跃 Run（持有有效 `AttemptLease`） | `.baton/verify.yaml` 4 槽位 / `auto-probe` + `verifyCommands` + 锁外 detached worktree 试合并与 CAS + 独立审查员 `member_verdict` | 受限 `git -z` diff、输出预算摘要（`DEFAULT_VERIFIER_OUTPUT_BUDGET`）、`resultTreeHash` / `artifact-bundle` SHA-256、审查 findings | `inScope` 强校验、`HARD_BLOCKED_SECRET_GLOBS` 硬阻断、严禁自审自验 |

---

## 二、本地静态门禁与 Vitest 测试套件

### 2.1 根目录脚本与全量本地门禁

根目录 `package.json` 定义的验证脚本：

```bash
# 依赖安装（Node >= 22, pnpm >= 12）
pnpm install

# Baton v1.2.0 全量静态门禁 + 单元/契约/场景测试（静默预算输出）
pnpm build && pnpm typecheck && pnpm lint:paseo-dom && pnpm lint:ui-i18n && pnpm test:quiet
```

| 脚本 | 实际执行命令 | 说明 |
| :--- | :--- | :--- |
| `pnpm build` | `tsc -b tsconfig.json && pnpm --filter @baton/paseo-plugin typecheck` | 编译 `protocol`/`core`/`isolation`/`server`，并对 `paseo-plugin` 做类型检查 |
| `pnpm typecheck` | `pnpm -r typecheck` | 对全部 5 个 `@baton/*` workspace 包执行 `tsc --noEmit` |
| `pnpm lint:paseo-dom` | `node scripts/lint-boundaries.mjs` | 跨层边界与无 DOM/无 `node:` 静态检查 |
| `pnpm lint:ui-i18n` | `node scripts/lint-ui-i18n.mjs` | AST 剥离注释后扫描 UI 硬编码中文（排除 `client/i18n.ts` 与测试/fixture，覆盖 25 文件） |
| `pnpm test:quiet` | `NO_COLOR=1 CI=true vitest run --reporter=dot --silent=true` | 静默预算全量运行全部 **54 个** Vitest 测试文件（支持透传路径参数；CI 默认使用） |
| `pnpm test` | `vitest run` | 单次常规运行全部 **54 个** Vitest 测试文件（开发态可用 `pnpm test:watch`） |
| `pnpm test:e2e-mobile` | `node e2e/mobile-web/scripts/run-playwright.mjs test` | 运行隔离沙箱 Mobile Web / Desktop Playwright E2E（4 个 project，7 个 spec 文件） |
| `pnpm test:paseo-live` | `node scripts/test-paseo-live.mjs` | 真实 Paseo Daemon L3 E2E 验证（**不随 `pnpm test` 自动执行**） |

### 2.2 静态边界门禁规则（`scripts/lint-boundaries.mjs`）

| 检查项 | 扫描目录 | 禁止模式 | 例外 |
| :--- | :--- | :--- | :--- |
| `protocol-no-node` | `packages/protocol/src` | `from "node:..."`、`require(`、`process.env` | 无 |
| `paseo-shared-no-node-or-runtime` | `packages/paseo-plugin/shared` | `node:`、`../server`、`../client`、`react`、`react-native` | 无 |
| `paseo-client-no-dom-or-node` | `packages/paseo-plugin/client` | `document.`、`window.`、`localStorage`、`navigator.`、`node:`、`../server`、HTML 标签（`<div>`/`<span>`/`<button>` 等）、`className=`、`onClick=` | 排除 `client/web.ts` |
| `paseo-server-no-client-or-react` | `packages/paseo-plugin/server` | `from "../client"`、`react`、`react-native` | 无 |

### 2.3 5 包 / 54 测试文件分层清单

根目录 `vitest.config.ts` 匹配 `packages/*/test/**/*.test.{ts,tsx}` 与 `tests/**/*.test.ts`，在 Baton v1.2.0 共计 **54 个测试文件 / 685 个用例**（实际数字以当次 `pnpm test:quiet` 输出为准）：

| 分层 / 包 | 文件数 | 测试文件清单与核心覆盖 |
| :--- | :---: | :--- |
| **`@baton/protocol`** | 4 | `protocol.test.ts`、`error-hints.test.ts`、`tools-close.test.ts`、`v1-2-schemas.test.ts`（协议零 `node:` 纯净度、Zod 契约、Verify/RunOverlay/ConfigPatch/Events v1.2 Schema、自愈错误 `hint`/`nextSteps`、关闭护栏） |
| **`@baton/core`** | 10 | `dag.test.ts`、`lease.test.ts`、`mode-gate.test.ts`、`routing-comm.test.ts`、`liveness-parked.test.ts`、`liveness-prompts-store.test.ts`、`naming.test.ts`、`stall-triage.test.ts`、`v1-2-core.test.ts`、`audit-regressions.test.ts`（`MODE_POLICY_TABLE.verificationPolicy`、DAG 与 `reviewQuorum`、单调租约、`.baton/verify.yaml` + 零执行静态 `auto-probe`、`applyRunRouteOverlay`、`ConfigPatch` 与 4 配方、`stall-triage`、`FsStore`） |
| **`@baton/isolation`** | 4 | `git.test.ts`、`worktree.test.ts`、`verifier.test.ts`、`merge-queue.test.ts`（异步 Git、血缘级 Worktree 与回滚锚点、NUL 安全路径与秘密扫描、`DEFAULT_VERIFIER_OUTPUT_BUDGET` 输出预算截断、串行合并队列） |
| **`@baton/server`** | 14 | `workspace-team.test.ts`、`mcp.test.ts`、`ipc-cli.test.ts`、`error-hints.test.ts`、`dynamic-lease.test.ts`、`member-lifecycle.test.ts`、`outbox-keepalive.test.ts`、`parked-state.test.ts`、`review-quorum.test.ts`、`l1-l2-inplace.test.ts`、`stall-triage.test.ts`、`worktree-lineage.test.ts`、`v1-2-server.test.ts`、`audit-regressions.test.ts`（`ActiveLeaseRegistry` 与 5 门控热复用、L1/L2 原地并发、`executeDeliverWithGate` 锁外 detached worktree 试合并与 CAS、`runConfigAssistDryRun`、`rawVerifyProvided` 前移探测、HTTP IPC / Streamable HTTP MCP） |
| **`@baton/paseo-plugin`** | 15 | `workspace-teams.test.ts`、`logger.test.ts`、`contracts.test.ts`、`plugin.test.ts`、`activity-inbox.test.ts`、`command-center-skeleton.test.ts`、`deliver-view.test.ts`、`members-view.test.ts`、`run-pill.test.ts`、`runs-screen.test.ts`、`stall-triage-sidecar.test.ts`、`tasks-view.test.ts`、`teams-screen.test.ts`、`ui-primitives.test.ts`、`v1-2-assist.test.ts`（**22 RPC** + `orch.run.events` 订阅、异步 `orch.teams.assist` + `patch` 模式硬拦截 `orch_config_save` + `orch.teams.assist.apply` 双 revision 原子提交、`TeamsScreen` 配方与语义 Diff 抽屉、`MembersView` / `RunPill` / `RunsScreen`、`InboxCard` 折叠、`docs/routes.example.yaml` 解析校验） |
| **`tests/e2e-git`** | 4 | `worktree.test.ts`、`verifier.test.ts`、`merge-queue.test.ts`、`audit-regressions.test.ts`（真实 `git` 并发隔离 Worktree、脏文件净变化基线、`HARD_BLOCKED_SECRET_GLOBS`、超时强杀） |
| **`tests/e2e-scenarios`** | 2 | `chaos.test.ts`、`r1-regressions.test.ts`（7 大混沌端到端场景与 R1 阻塞回归） |
| **`tests/` 根目录** | 1 | `test-paseo-live.test.ts`（验证 `scripts/test-paseo-live.mjs` 沙箱路径隔离守卫与 `--allow-prod-home` 拦截逻辑） |

### 2.4 定向运行命令示例

```bash
# 按目录定向运行
pnpm exec vitest run packages/protocol/test
pnpm exec vitest run packages/core/test
pnpm exec vitest run packages/isolation/test
pnpm exec vitest run packages/server/test
pnpm exec vitest run packages/paseo-plugin/test
pnpm exec vitest run tests/e2e-git
pnpm exec vitest run tests/e2e-scenarios

# 按单文件定向运行
pnpm exec vitest run packages/paseo-plugin/test/plugin.test.ts
pnpm exec vitest run packages/server/test/review-quorum.test.ts
pnpm exec vitest run tests/test-paseo-live.test.ts

# 单包类型检查
pnpm --filter @baton/paseo-plugin typecheck
```

---

## 三、真实 Paseo 端到端脚本（`scripts/test-paseo-live.mjs`）

`scripts/test-paseo-live.mjs` 通过 `@getpaseo/client` 连接真实 Paseo Daemon 的 owner unix socket（回退 `listen` 地址），驱动真实插件 RPC、真实 Agent 会话、真实 Git Worktree 与合并队列（Stages 0–6）。

**沙箱隔离守卫已落地**：脚本默认在临时目录创建独立 `dpo-live-sandbox-*`，联动隔离 `PASEO_HOME`、`XDG_CONFIG_HOME`、`BATON_CONFIG_DIR`、`ORCH_CONFIG_DIR`、`ORCH_RUNS_DIR` 与 `ORCH_LOG_DIR`；`validateLivePaths()` 会主动拒绝任何命中真实 `$HOME` / 生产目录的路径，除非显式传入 `--allow-prod-home`。

### 3.1 入口命令、参数与环境变量

```bash
# 仅在显式授权且就绪 LLM Provider 后执行
pnpm test:paseo-live

# 自定义沙箱根目录、跳过 reload 或失败保留现场
node scripts/test-paseo-live.mjs --sandbox-root /tmp/my-baton-sandbox --skip-reload --keep-on-fail

# 自定义超时与团队
DPO_E2E_TIMEOUT_MS=420000 E2E_TEAM=mixed-team node scripts/test-paseo-live.mjs
```

| 参数 / 环境变量 | 默认值 | 作用与注意事项 |
| :--- | :--- | :--- |
| `--sandbox-root <dir>` / `ORCH_SANDBOX_ROOT` | `<tmp>/dpo-live-sandbox-*` | 指定隔离沙箱根目录（默认自动创建并在 `finally` 清理） |
| `--allow-prod-home` | 关闭 | 显式放行指向生产 `$HOME` 的路径（**日常测试严禁使用**） |
| `--skip-reload` | 关闭 | 跳过 Stage 0 的 `paseo plugin reload` |
| `--keep-on-fail` | 关闭 | 任一断言失败时保留临时目录、Run 与测试 Agent 供排障 |
| `PLUGIN_ID` | `baton` | 被测 Paseo 插件 ID |
| `DPO_E2E_TIMEOUT_MS` | `300000` | Stage 4 双任务执行与合并队列轮询超时（毫秒） |
| `E2E_TEAM` | 未设置（优先 `mixed-team`） | Stage 3 创建 Captain 使用的逻辑团队名称 |

### 3.2 Stages 0–6 验证流水线

| Stage | 核心操作 | 关键硬断言 |
| :--- | :--- | :--- |
| **Stage 0** | 按需 `paseo plugin reload baton` → `plugin ls` → `plugin logs` → 连接 `@getpaseo/client` | 插件状态 `running`、`enabled`、`error` 为空；`Plugin ready` 之后无 `ERR_INTERNAL` / `assertSafeBindHost` / 未捕获异常 |
| **Stage 1** | 创建隔离仓库 `/tmp/dpo-e2e-<ts>`（含初始提交与基线脏文件 `untracked-baseline.txt`），注册临时 workspace | `HEAD` 为 40 位有效 SHA；`orch.catalog` 可见新建 `e2eWorkspaceId` |
| **Stage 2** | 调用 `orch.wake`、`orch.catalog({ refresh: true })`、`orch.teams.read`/`save`、`orch.teams.assist`（异步任务 + `orch.teams.assist.status`）、`orch.run.events` | `bootId` 非空、至少 1 个 ready provider、旧 `revision` 触发 `ERR_CONFLICT`、Designer 返回正常、空 `runId` 订阅被拒 |
| **Stage 3** | 调用 `orch.captain.create({ workspaceId, teamName, mode: "contract", gate: "auto" })` 并 `inspectAgent` | `metadata["orchestrator.captain"] === true`、`team`/`mode`/`gate`/`hostId === "local"` 绑定完整 |
| **Stage 4** | 下发双任务（`t-impl` worktree + `t-rev` 独立 review），验证脏/净两次 `deliver` | `memberImpl.cwd` 严格落在 `<e2eRepo>/.orchestrator/wt/<runId>/t-impl`、`t-rev` 独立角色 `member_verdict=pass`、自动唤醒 Captain、脏仓拒收且净仓合入成功 |
| **Stage 5** | 校验 `orch.runs.list(includeClosed: false/true)` 与 `orch.run.detail` | 截断元数据合法、实时事件 `seq` 严格单调递增无重复 |
| **Stage 6** | `finally` 强制清理（除非失败且传入 `--keep-on-fail`） | 关闭 Run → GC worktrees → 清理所有测试 Agent → 归档临时 workspace → 删除临时目录 → 终态 `paseo ls` 零残留 |

---

## 四、Paseo 隔离测试主机 `venti-test` 与插件应用流程

为避免开发、回归与桌面 UI 实测污染生产环境，宿主机部署了独立的 Linux 隔离测试 Daemon `venti-test`。

### 4.1 隔离测试主机 vs 生产主机拓扑对照

| 维度 | 隔离测试主机 `venti-test`（**测试专用**） | 生产主机（**测试严禁触碰**） |
| :--- | :--- | :--- |
| **systemd 服务** | `paseo-test-daemon.service` | 生产 Paseo Daemon 服务 |
| **直连地址与端口** | `192.168.13.3:6770` | `192.168.13.3:6767` |
| **Server ID** | `srv_zyv4rFGesq8B` | 生产 serverId（测试不可写入） |
| **Paseo Home 目录** | `/home/billy/.local/share/paseo-test` | `/home/billy/.local/share/paseo` |
| **Baton / 历史配置目录** | `/home/billy/.cache/orchestrator-test/{config,runs,logs,repos/e2e-fixture,results,artifacts}` | `~/.config/baton`（回退 `~/.config/orchestrator`） |
| **插件安装路径（directory 模式）** | `packages/paseo-plugin` | `packages/paseo-plugin` |

### 4.2 构建、重载与健康验证流程

```bash
# 1. 编译 4 个核心包并对 @baton/paseo-plugin 做类型检查
pnpm build

# 2. 在隔离测试主机 venti-test 热重载 baton 插件
paseo --host tcp://192.168.13.3:6770 plugin reload baton --json

# 3. 验证插件状态（确认 status=running, enabled=yes, ERROR 为空）
paseo --host tcp://192.168.13.3:6770 plugin ls baton

# 4. 检查插件日志末尾是否出现 "Loading plugin" -> "Plugin ready" 且无异常
paseo --host tcp://192.168.13.3:6770 plugin logs baton
```

**生产主机重载（仅在显式授权发布/上线时执行，日常测试严禁运行）**：

```bash
paseo --host tcp://192.168.13.3:6767 plugin reload baton --json
paseo --host tcp://192.168.13.3:6767 plugin ls baton
paseo --host tcp://192.168.13.3:6767 plugin logs baton
```

**宿主机检查 systemd 与日志（需具备 user D-Bus 的宿主机终端）**：

```bash
systemctl --user status paseo-test-daemon.service
tail -n 100 /home/billy/.local/share/paseo-test/daemon.log
```

> **提示**：每当插件客户端 bundle hash 变化时，Windows Paseo Desktop 会弹出插件执行审批或置为黄色「已阻止」，需在客户端点击「在此设备上允许」。新增 RPC 方法须遵守小写连字符规范（如 `orch.workspace-team.read`）。

---

## 五、Windows CUA 桌面 UI 实测流程（`exusiai` → `venti-test`）

真实桌面 UI 回归通过 Windows 主机 `exusiai` 上的 Paseo Desktop 直连 `venti-test`（`192.168.13.3:6770`），由运行在 `exusiai` 上的 CUA Agent 调用 Windows 内建 `cua_run_code` 执行可视化交互与取证。

### 5.1 拓扑与 MCP 连接参数

| 参数项 | 实测固定值 / 要求 |
| :--- | :--- |
| **MCP Host `serverId`** | `srv_CuDQMQ02R0Ge`（`exusiai`） |
| **Workspace `workspaceId`** | `wks_e8ee82bed3e91a7b` |
| **工作目录 `cwd`** | `C:\Users\venti\Documents` |
| **Provider / Model** | `dsh-pi/byr/deepseek-v4.1-flash`（`mode: "standard"`） |
| **CUA Agent ID** | 优先复用已就绪的 idle Agent `63771cd4-6b6f-4bdf-8e2a-0f65fd233f6c` |
| **桌面自动化工具** | 必须使用 Windows CUA 内建工具 `cua_run_code` |
| **隔离夹具仓库（后端）** | `/home/billy/.cache/orchestrator-test/repos/e2e-fixture` |
| **证据根目录（Windows）** | `C:\Users\venti\Documents\paseo-venti-evidence\<case-timestamp>\` |

### 5.2 Windows 会话前置、键盘约束与权限审批

1. 执行前确认 Windows 会话已解锁；遇 `SESSION_LOCKED` 立即停止并人工解锁。
2. 仅允许窗口级键盘配置：`keyboard: ["window"]`、`systemInput: false`。
3. 应用访问权限弹窗选择 `Allow for this session`；CLI 兜底放行模板：

```bash
paseo --host tcp://<当前控制面daemon地址:端口> permit allow <agentId> <requestId> \
  --input '{"answers":{"cua-app-access":"Allow for this session"}}' --json
```

### 5.3 历史已验证最小连通记录（`minimal-20261229-014853`，pre-rebrand `0.22.4` 基线）

- `2026-12-29` 在 `exusiai` → `venti-test`（`192.168.13.3:6770`）完成最小连通、插件授权与 `TeamsScreen` 只读子标签切换实测，全程无错误边界或弹窗，10 张证据截图落盘于 `C:\Users\venti\Documents\paseo-venti-evidence\minimal-20261229-014853\`（品牌升级为 Baton 后，UI 文案以 `packages/paseo-plugin/client/i18n.ts` 与 [USER_GUIDE.md](./USER_GUIDE.md) 为准）。
- **强制禁令**：严禁 `paseo host add` 修改桌面端拓扑；严禁修改 `exusiai` 本地主机；严禁触碰生产 `192.168.13.3:6767`；严禁将有头 CUA 纳入无头 CI。

---

## 六、移动端自动化验证流程（Mobile Web L1）

L1 Web 移动视口自动化套件已落地于 [../e2e/mobile-web/README.md](../e2e/mobile-web/README.md)：

- **覆盖范围**：7 个 spec 文件（`command-center.spec.ts`、`desktop-wave3.spec.ts`、`mobile-zh-wave3.spec.ts`、`plugin-approval.spec.ts`、`seeder-and-surfaces.spec.ts`、`sidebar-screens.spec.ts`、`workspace-panels.spec.ts`）、4 个 Playwright project（`mobile-web-chromium-light`、`mobile-web-chromium-dark`、`desktop-chromium-light`、`mobile-web-chromium-zh`；历史 v1.1.0 实测基线为 **33 passed / 2 skipped / 0 failed**，2 个 skip 为隔离沙箱无真实 provider/model 凭据所致）。
- **运行命令**：在仓库根目录直接执行 `pnpm test:e2e-mobile`（或通过 `-- --project=<name>` 指定单路，CI `.github/workflows/ci.yml` 默认 4 路矩阵并发）。
- **产物目录**：`e2e/mobile-web/.artifacts/{screenshots,test-results,html-report}`（可通过 `npm --prefix e2e/mobile-web run report` 查看 HTML 报告）。
- **边界说明**：L1 运行于 `react-native-web` 视口，不覆盖原生 Android/iOS 手势、IME 避让与安全区；L2 原生 Android 自动化（Agent Device）目前尚未在本机执行，且严禁未经用户明确授权使用日常生产手机（如 `192.168.13.14`）。

---

## 七、编排器任务契约自验证与独立审查闭环

在 Baton 多智能体编排运行（`L3 contract`）中，自动化验证直接内嵌为每个任务的强制准出与合入门禁：

```mermaid
flowchart LR
    Exec["成员执行任务<br/>限定 inScope + 活跃 AttemptLease"] --> Verify["实跑 verifyCommands<br/>并提交 member_task(done)"]
    Verify --> KV["KernelVerifier 控制面独立核验<br/>git -z diff 范围 / 秘密硬拦 / verifyCommands /<br/>resultTreeHash 或 artifact-bundle SHA-256"]
    KV -->|失败 ERR_VERIFY_FAILED| Fix1["读取 hint & nextSteps<br/>修正输入或代码后重试"]
    Fix1 --> Verify
    KV -->|通过| Rev["独立异构审查员 (kind=review)<br/>L/X 默认 reviewQuorum=2 双审"]
    Rev --> Verdict["提交 member_verdict<br/>(校验 verdictStartTreeHash 防篡改)"]
    Verdict -->|needs_revision| Repair["180s 尾随合并意见 -> 原 Worktree 派生 repair + rereview"]
    Repair --> Verify
    Verdict -->|pass| MQ["进入串行 MergeQueue<br/>rebase/merge + smokeCommands -> deliver"]
```

- **`worktree` 任务**：使用 `git -c core.quotepath=false ... -z` 按 NUL 字节核验路径（封堵中文/空格秘密路径绕过），核验 `inScope` / `outOfScope` / `HARD_BLOCKED_SECRET_GLOBS`，异步子进程组（超时强杀 `-pid`）实跑 `verifyCommands`（默认启用 `DEFAULT_VERIFIER_OUTPUT_BUDGET`：`passMaxChars: 240`、`failHeadChars: 512`、`failTailChars: 1_536`，同时记录 `stdoutBytes`/`stderrBytes`/`truncated`），固化不可变 `resultTreeHash`。
- **`.baton/verify.yaml` 4 槽位与受保护分支交付门禁**：支持 `typecheck` / `lint` / `unit` / `e2e`（回退 `.orchestrator/verify.{yaml,yml}` 与零执行静态 `probeRepoVerifyConfig`）；L3 交付命中受保护分支（默认 `["main", "master", "release/*", "hotfix/*"]`）时，3 个交付入口统一走 `executeDeliverWithGate`，在锁外临时 detached worktree 试合并并跑全量槽位验证（精确覆盖时跳过重跑），再于 `withRunLock` 内通过 CAS 防止提交漂移。
- **`read-only` / `shared-soft` 任务**：按相对租约签发基线（`baselineDirty`）的净变化路径校验。
- **`remote-env` / `artifact-bundle` 任务**：校验位于 `artifacts/<attemptId>/` 且已登记 `.manifest.json` 的 `artifactPaths`（SHA-256 + 字节大小）与全部 `passed: true` 的 `assertions`。
- **独立双审栅栏**：`kind === "review"` 任务严禁调 `member_task(done)`，须调 `member_verdict`；L3 下 `L`/`X` 核心切片默认 `reviewQuorum = 2`，强制异源互斥（`author !== reviewerA !== reviewerB`）。

---

## 八、推荐执行顺序、CI Checklist 与故障排查

### 8.1 推荐执行顺序（分层门禁漏斗）

1. **阶段 1 — 全量构建、类型与静态/国际化门禁**：`pnpm build && pnpm typecheck && pnpm lint:paseo-dom && pnpm lint:ui-i18n`
2. **阶段 2 — 全量 Vitest 套件（静默预算）**：`pnpm test:quiet`（**54/54 files、685/685 tests**）
3. **阶段 3 — Mobile Web / Desktop Playwright E2E (L1)**：`pnpm test:e2e-mobile`（4 个 project，7 个 spec；CI 经 `.github/workflows/ci.yml` 矩阵并发）
4. **阶段 4 — 真实 Paseo Live E2E（显式授权后）**：`pnpm test:paseo-live`（默认自动隔离沙箱，默认 `PLUGIN_ID="baton"`）
5. **阶段 5 — 隔离主机部署与 Windows CUA 实测**：`venti-test`（`192.168.13.3:6770`）`plugin reload baton` → Windows CUA 场景验证

### 8.2 CI / 发布前 Checklist

- [ ] `pnpm build`（4 库编译 + 插件 typecheck exit 0）
- [ ] `pnpm typecheck`（5/5 包 exit 0）
- [ ] `pnpm lint:paseo-dom`（`0 violations`）
- [ ] `pnpm lint:ui-i18n`（`0 violations across 25 file(s)`）
- [ ] `pnpm test:quiet`（`54/54` files / `685/685` tests passed）
- [ ] `pnpm test:e2e-mobile`（4 个 project 矩阵通过；无凭据 surface 按基线 explicit skip）
- [ ] 核对工作树无临时产物或越界改动；确认 `docs/routes.example.yaml` 与 `.baton/verify.yaml` 完整保留
- [ ] （显式授权）`venti-test` 热重载 `baton` 确认 `status=running` / `enabled=yes` / `Plugin ready`

### 8.3 常见故障排查

| 现象 / 报错 | 常见根因 | 排查与恢复步骤 |
| :--- | :--- | :--- |
| `Refusing to run test-paseo-live.mjs against production $HOME` | 环境变量覆盖命中生产 `$HOME` 或 `.config/baton` / `.config/orchestrator` | 移除生产路径覆盖或显式传 `--sandbox-root <tmpDir>`（切勿误加 `--allow-prod-home`） |
| `Cannot connect to daemon` | 处于受限沙箱（socket 隔离）或目标 daemon 未启动 | 在宿主机终端检查 `--host tcp://192.168.13.3:6770` 及 `daemon.log` |
| `plugin reload baton` 后客户端无入口或呈「已阻止」 | 客户端 bundle hash 更新触发执行审批 | 在桌面端「设置 → 插件」点击「在此设备上允许」 |
| Windows CUA 返回 `SESSION_LOCKED` 或权限弹窗阻塞 | 桌面锁屏或 CUA 授权未通过 | 解锁 Windows 会话；弹窗选 `Allow for this session` 或用 `permit allow` CLI 放行 |
| `Windows 节点报 spawn git ENOENT` | 系统级 `PATH` 未包含 `Git\cmd` | 安装 Git for Windows 并确保 `C:\Program Files\Git\cmd` 在系统 `PATH` 中，重启 daemon |

---

## 九、环境变量速查与安全红线

| 环境变量 | 生效组件 | 默认值 / 优先级 | 用途 |
| :--- | :--- | :--- | :--- |
| `BATON_CONFIG_DIR` | `@baton/core` / 插件 | 最高优先（回退 `ORCH_CONFIG_DIR` → `~/.config/baton` → 已有 `~/.config/orchestrator`） | 全局配置、缓存与日志根目录 |
| `ORCH_CONFIG_DIR` | `@baton/core` / 插件 | 兼容旧版覆盖 | 同上（次优于 `BATON_CONFIG_DIR`） |
| `ORCH_RUNS_DIR` | `@baton/paseo-plugin` server | `<configDir>/runs` | `FsStore` 运行快照 / WAL / 通信日志目录 |
| `ORCH_LOG_DIR` | `@baton/paseo-plugin` server | `<configDir>/logs` | 结构化 JSONL 日志目录 |
| `ORCH_REPO_ROOT` | `@baton/paseo-plugin` server | `process.cwd()` | 默认仓库根目录 |
| `ORCH_SANDBOX_ROOT` | `scripts/test-paseo-live.mjs` | `<tmp>/dpo-live-sandbox-*` | L3 Live E2E 隔离沙箱根目录 |
| `PLUGIN_ID` | `scripts/test-paseo-live.mjs` | `baton` | 被测 Paseo 插件 ID |
| `DPO_E2E_TIMEOUT_MS` | `scripts/test-paseo-live.mjs` | `300000` | Stage 4 轮询超时（毫秒） |
| `E2E_TEAM` | `scripts/test-paseo-live.mjs` | 优先 `mixed-team` | Stage 3 创建 Captain 的团队模板名 |

**安全红线**：
1. 测试与实验操作仅允许指向 `venti-test`（`192.168.13.3:6770`）或临时隔离沙箱，严禁污染生产 `192.168.13.3:6767` 与 `~/.config/baton` / `~/.config/orchestrator`。
2. 严禁篡改桌面端主机拓扑（禁用 `paseo host add` 修改 `exusiai`），严禁未经授权触碰用户日常手机。
3. 严禁跳过 `verifyCommands`、伪造证据或自审自验。

---

## 相关文档

- [README.md](../README.md) — Baton v1.2.0 项目概览与快速上手
- [CONTRIBUTING.md](../CONTRIBUTING.md) — 5 包 Monorepo 边界约束与贡献指南
- [docs/USER_GUIDE.md](./USER_GUIDE.md) — Baton v1.2.0 详细使用说明与运维调优手册
- [docs/DESIGN_PHILOSOPHY.md](./DESIGN_PHILOSOPHY.md) — 设计思路与架构演进录
- [docs/dev/RFC_V1_2_VERIFY_AND_CONFIG_ASSIST.md](./dev/RFC_V1_2_VERIFY_AND_CONFIG_ASSIST.md) — v1.2.0 验证体系与配置辅助架构契约（已实现）
- [e2e/mobile-web/README.md](../e2e/mobile-web/README.md) — L1 Mobile Web Playwright E2E 套件说明
