# Baton 二次开发与贡献指南

本文档面向希望阅读 Baton 源码、扩展新宿主适配器、调整编排内核策略或参与代码贡献的开发者，集中介绍仓库的 Monorepo 包结构、跨包红线约束、本地构建校验与自动化测试体系。

---

## 一、Monorepo 拓扑与包职责边界

Baton 采用 `pnpm` Workspaces 组织为 5 个严格分层的 TypeScript 包，依赖方向单向流动，把纯逻辑状态机（Plane A）与物理执行及宿主 UI（Plane B）彻底隔开：

```mermaid
flowchart TB
  Client["@baton/paseo-plugin (client)\nReact Native 跨端 UI · 零 DOM / 零 node: 依赖"]
  PluginServer["@baton/paseo-plugin (server)\nPaseo RPC / 订阅 / HostDriver 桥接"]
  Server["@baton/server\nOrchestratorEngine · 工具路由 · ActiveLeaseRegistry · Direct-MCP · CLI"]
  Iso["@baton/isolation\n异步 Git · 血缘级 WorktreeManager · KernelVerifier · MergeQueue"]
  Core["@baton/core\n纯函数状态机 (DAG / 租约 / 模式表 / Outbox / SharedNotes / 活性恢复)"]
  Proto["@baton/protocol\n纯 Zod 数据契约与错误码定义 · 零 node: 依赖"]

  Client -->|"RPC + Events"| PluginServer
  PluginServer --> Server
  Server --> Core
  Server --> Iso
  Iso --> Proto
  Core --> Proto
  Server --> Proto
```

| 包名 | 所在目录 | 核心职责与修改入口 |
| :--- | :--- | :--- |
| **`@baton/protocol`** | `packages/protocol` | 定义所有跨端共享的 Zod Schema（Run、Task、Lease、TeamTopology、HostRoutes、自愈错误载荷 `{ code, message, hint, nextSteps }`）。**硬红线：严禁引入任何 `node:*` 模块**，确保可被客户端安全引用。 |
| **`@baton/core`** | `packages/core` | 编排器纯逻辑大脑：包含 `MODE_POLICY_TABLE` 四档规则（`mode.ts`）、Kahn 拓扑与 `reviewQuorum` 双审汇合（`dag.ts`）、单调纪元租约（`lease.ts`）、动态配额 `CaptainOutbox` 与 `SharedNotes`（`comm.ts`）、L1/L2/L3 停滞检测与冷崩溃恢复（`liveness.ts`），以及原子文件持久化 `FsStore`。 |
| **`@baton/isolation`** | `packages/isolation` | 物理环境与客观取证层：包含全异步 Git 进程封装、按任务血缘 `rootTaskId` 原位交棒并打回滚锚点的 `WorktreeManager`、亲自实跑命令与 NUL 安全路径扫描的 `KernelVerifier`，以及串行合入与冲突提取的 `MergeQueue`。 |
| **`@baton/server`** | `packages/server` | 运行时组装与传输层：包含总调度器 `OrchestratorEngine`、队长 8 工具与成员 5 工具路由器、`ActiveLeaseRegistry` 会话动态租约与 5 门控热复用、`CaptainOutboxScheduler` 快慢双档保活定时器、Streamable HTTP/Stdio MCP 服务、Unix Socket IPC 以及 `baton` / `orch` CLI。 |
| **`@baton/paseo-plugin`** | `packages/paseo-plugin` | Paseo 全平台原生插件：`server/` 目录实现 `PaseoHostDriver`、21 个 RPC（含异步 AI 团队设计任务）与生命周期钩子；`client/` 目录实现五合一 `OrchestratorPanel`、`InboxCard`、`RunsScreen` 与 `TeamsScreen`。 |

---

## 二、三条绝对工程红线（CI / 本地静态门禁）

在提交任何代码修改前，必须遵守以下三条架构约束（仓库内配有自动化脚本硬性拦截）：

1. **客户端与协议层跨界隔离（`pnpm lint:paseo-dom`）**
   - `packages/protocol` 与 `packages/paseo-plugin/shared` 中严禁出现任何 `node:*` 导入；
   - `packages/paseo-plugin/client` 必须可在移动端 React Native 环境原生渲染：**严禁使用 HTML/DOM 标签（如 `<div>`、`<span>`、`<button>`）或浏览器专属全局对象**，严禁反向导入 `server/` 目录代码；
   - Paseo 客户端贡献项 `id` 必须为纯 kebab-case 短名（不含 `.` 或 `:`），图标名统一使用 PascalCase Lucide 名称。
2. **UI 零硬编码中文与双语对齐（`pnpm lint:ui-i18n`）**
   - `packages/paseo-plugin/client` 下除 `i18n.ts` 词典文件外，所有 `.ts` / `.tsx` 组件代码剥离注释后不得包含硬编码中文字符；
   - 新增任何界面文案必须在 `client/i18n.ts` 中同步补齐 `en` 与 `zh` 键值（由 TypeScript 类型系统在编译期校验键集合完全对称），并保持 Light/Dark 双主题下文本与表面对比度满足 WCAG AA（`>= 4.5:1`）。
3. **生产路径全异步子进程**
   - 生产代码中严禁使用 `execSync` / `spawnSync` 阻塞 Node 事件循环；所有外部 Git 操作与 `verifyCommands` 均须通过异步子进程执行，且超时终止时必须连同进程组（Unix `-pid`）一并清理。

---

## 三、本地开发、构建与测试命令

```bash
# 安装全仓依赖
pnpm install

# 全量编译 5 个子包
pnpm build

# TypeScript 严格类型检查（5/5 包）
pnpm typecheck

# 静态边界审计（DOM / node: 跨界泄漏检查）与 UI 国际化硬编码检查
pnpm lint:paseo-dom
pnpm lint:ui-i18n

# 运行全量单元与集成测试套件（Vitest，含真实临时 Git 多路并发 Worktree 测试）
pnpm test
```

### 移动端 / 窄屏 Web E2E 测试（Playwright）

仓库在 `e2e/mobile-web/` 下内置了隔离沙箱环境的 Playwright 套件（模拟 `390×844` 窄屏视口、浅色/深色双主题、插件审批、指挥舱交互与 `InboxCard` 折叠）：

```bash
# 运行隔离 Paseo 测试守护进程下的 Mobile Web E2E
pnpm test:e2e-mobile
```

> **测试沙箱隔离提示**：运行任何连接真实 Paseo Daemon 的联调脚本（如 `scripts/test-paseo-live.mjs`）时，脚本默认强制使用独立临时沙箱目录联动隔离 `PASEO_HOME` 与 `ORCH_RUNS_DIR`，切勿在未确认时指向你日常使用的生产配置目录。

---

## 四、常见二次开发扩展入口

- **接入新的宿主运行时（如独立 Web IDE 或第三方 CLI 容器）**：无需改动 `@baton/core` 与 `@baton/isolation`，只需在 `@baton/server` 中实现 `HostDriver` 接口（包含 `spawnAgent`、`sendMessage`、`abortAgent`、`archiveAgent` 与在线主机查询），即可复用全套契约调度、Worktree 隔离与独立取证能力。
- **扩展团队能力档位或内置模板**：编辑仓库当前入库的 `.orchestrator/teams/` 模板文件（如 `.orchestrator/teams/mixed-team.yaml`、`.orchestrator/teams/agy-team.yaml`；若存在 `.baton/teams/` 则优先加载），或在 `@baton/protocol` 的 `TeamTopologySchema` 中扩展新的角色元数据。
- **新增队长或成员 MCP 工具动作**：
  1. 在 `packages/protocol/src/` 对应的工具参数 Schema 中补充 Zod 定义；
  2. 在 `packages/core/src/` 实现纯状态机变更函数并补齐单测；
  3. 在 `packages/server/src/tool-router-captain.ts`（或 `tool-router-member.ts`）挂载路由分支，确保失败路径统一返回带 `hint` 与 `nextSteps` 的结构化自愈错误。
