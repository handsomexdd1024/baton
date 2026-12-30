# Baton

> **Agents bound by verifiable contracts and clean handoffs — not noisy group chat.**  
> 面向真实软件工程的双平面、契约驱动（Contract-Driven）多智能体协作与交棒编排引擎。以 **原生 Paseo 全平台插件**（`id: "baton"`）与 **独立 Daemon / MCP Server / CLI**（`baton`）双形态运行。

[![Version](https://img.shields.io/badge/version-1.0.0-blue.svg)](#) [![Node](https://img.shields.io/badge/node-%3E%3D22.0.0-brightgreen.svg)](#) [![Paseo](https://img.shields.io/badge/Paseo-%3E%3D0.22.1%20%280.23.0%20ready%29-purple.svg)](#) [![Tests](https://img.shields.io/badge/vitest-515%2F515%20passed-success.svg)](#)

*注：这份 README 由 Carbon 先写完，我在此基础上小改，可能出现人话和哈基米语混杂的情况。不过我觉得，总比 GPT-6 的满嘴龙语没有人话好。*

---

## 为什么叫 Baton？

**Baton** 兼具 **“乐团指挥棒”** 与 **“接力赛交接棒”** 双重寓意：

1. **指挥棒（Single-Beacon Command）**：拒绝全员广播的“群聊黑板”噪音。全场只有 **Captain** 执棒统筹全局 DAG，所有子智能体通过星型微批收件箱（`CaptainOutbox`）与无推送共享笔记（`SharedNotes`）按节拍协同，同时设置主 session 保活，在保证上游 Prefix Cache 命中率的同时，通过非阻塞式的 Captain Session 动态调整需求与项目进度。  
2. **接力棒（In-Place Lineage Handoff）**：单任务在“初写 → 独立审查 → 返工修复（`repair`）→ 跨模型职责升档（`upgrade`）→ 串行合并队列（`MergeQueue`）”的全链路流转中，按任务血缘原位交接同一物理 `git worktree` 与单调回滚锚点，避免手动 cherry-pick、越界覆写和缺少强测试的“口头交卷”。

---

## 灵感来源与诞生背景（Inspiration & Origin）

Baton 的来源是我 2026 年 12 月底开始准备毕设，做一套面向自主指令集的 LLVM 工具链和编译优化项目。自从我迷上 DSH AgentTeams 的协作模式后，我很快开始大量调度 Agent 团队，做一些以前想都不敢想的，或是玩具，或是多少有点实际价值的小工程：为指令集完整移植全功能 `qemu-system`、`kvirt` 桌面虚拟化客户端、甚至是在仅行为对齐而不参考源码的情况下，实现 Linux 兼容的 WebView2 这种系统工程。

后来也借着迁移工作流到 Paseo 调度 DSH + Antigravity CLI 的机会，我开始调研类似的 Agent 团队协作型编排工具，并且在对 Agent 团队协作流的观察，以及 Captain 的自我评价并总结中发现：

- **来自重型工程实战的血泪教训**  
  - 高性价比并行模型面对 >400 行大文件时容易陷入长思维链“过度思考”，导致数十分钟 0 字节落盘；而提前一次性拍脑袋建全图又必然导致切片体积失控——这催生了 Baton 在 L3 模式下强制执行的 **“阶段一冻结契约与极简骨架 → 阶段二 ≤400 行小切片动态建图”** 铁律与 L1/L2 反停滞巡检。  
  - 配置双主程会导致任务向高阶主程坍缩、丧失并发吞吐——这催生了逻辑拓扑中的 **`singleton: true` 单路主程锚点 + 多路动态并行工程师 + 按难度 `upgradeTiers` 职责升档**。  
- **来自双平台候选插件的正反合（Synthesis）**  
  - DSH [`agent-teams`](https://github.com/NanmiCoder/dsh-agent-teams) 启发了零信任契约、能力租约与中央 DAG 调度，但受限于单一定式重流程、协议头部截断倒挂、两步认领漏标状态以及共享工作目录无物理隔离；  
  - Paseo [`paseo-ensemble`](https://github.com/DueGin/paseo-ensemble) 启发了轻量委派分流、候选能力池与跨端宿主集成，但受困于首跑模式锁死整场会话、全员读黑板引发的近似 $O({N}^{2})$ 上下文膨胀，以及“看板绿 ≠ 构建绿”的自报式验收。

再加上和 Neon 聊天时灵光一闪，然后便有了这个项目。**Baton v1.0.0** 将“渐进式协作弹性”与“零信任物理隔离取证内核”合二为一，并且在不断迭代中完成了自举并行交付（Dogfooding），直到发布 1.0.0 版本。

当然，这套编排器还远不够灵活：它目前针对我的可用模型池、协作流程、项目规模，甚至 DCP 设置进行了深度优化，而将来可能的解耦合并不是一件容易的事。但至少，它真的，让我获得了人类源自劳动的满足感。我很开心，这就足够了。

当然代价是什么呢，我很快就得升级哈基米 $200 订阅了（哭）

## L0–L3 渐进协作档位速览

| 维度 | L0 单兵直出 (`none`) | L1 轻量委派 (`delegation`) | L2 团队协作 (`team`) | L3 契约工程 (`contract`) |
| :---- | :---- | :---- | :---- | :---- |
| **典型场景** | 普通单 Agent 对话与顺手改码 | 1–3 个只读检索、日志排查或单文件无冲突小修 | 2–6 角色需求探索、中小型特性并行开发 | 5–30+ 切片重型工程、跨模块重构、跨机无人值守交付 |
| **人工门禁** | `auto`（锁定） | `auto`（锁定，**跳过简报与 kickoff**） | 默认 `brief-confirm`（可切 `risk-gate` / `auto`） | 默认 `brief-confirm` + **强制两阶段建图** |
| **并发与隔离** | 主工作区直写 | 活跃任务 ≤3、写者 ≤1；`read-only` / `shared-soft`（**禁建 Worktree**） | 单写 `shared-soft`；**并发写 ≥2 自动升格 `worktree`** | 阶段二写切片强制 `contract` + `worktree` / `remote-*` |
| **验收与审查** | 无 | 摘要或轻量命令；不进审查与合并队列 | `KernelVerifier` 实跑命令与范围/秘密扫描 | `KernelVerifier` + **强制独立审查（`L`/`X` 默认异构双审）** |
| **合入与交付** | 直接落工作区 | 直接落工作区 | `MergeQueue` 串行合入集成分支 → 一键 `Deliver` | 审查 `pass` 后入 `MergeQueue` + 冒烟测试 → 一键 `Deliver` |

目前只有 L3 档在项目开发（包括自举迭代）中经过实战验证，其它团队模式还有待打磨。

---

## 快速上手（Quick Start）

### 1. 环境要求与构建校验

- **Node.js** `>= 22.0.0`  
- **pnpm** `>= 12.0.0`  
- **Git** `>= 2.38`（支持 `git worktree`）  
- **Paseo** `>= 0.22.1`（推荐 `0.23.0+`）

```sh
pnpm install
pnpm build
pnpm typecheck
pnpm lint:paseo-dom
pnpm lint:ui-i18n
pnpm test
```

### 2. 安装为 Paseo 原生插件（推荐日常主力形态）

```sh
paseo plugin add ./packages/paseo-plugin
```

安装并允许加载后，插件会自动完成配置初始化（平滑兼容继承历史 `~/.config/orchestrator` 配置，默认落盘 `~/.config/baton`），并在存在 `direct-mcp` 路由时启动本地 Streamable HTTP MCP 服务（默认 `127.0.0.1:18787`）。

**两步开跑**：

1. 打开任意代码工作区，点击右上角顶栏按钮 **「Baton 指挥舱」**（`Cpu` 图标）；  
2. 选择团队模板（如异构混编 `mixed-team` 或全旗舰 `agy-team`）与档位（`L1` / `L2` / `L3`），点击 **「启动 Captain」**，在自动聚焦的 Captain 对话框中输入你的工程目标即可。

### 3. 作为独立 CLI / MCP Server 运行

构建后可通过 `baton`（或兼容别名 `orch`）在无 Paseo UI 的无头或第三方 MCP 客户端环境中使用：

```sh
# 启动独立 Streamable HTTP 或 Stdio MCP 编排服务
baton serve --repo /path/to/repo --mcp http --host 127.0.0.1 --port 4310
baton serve --repo /path/to/repo --mcp stdio

# 查看运行状态、列表、快照详情、恢复暂停运行与清理过期 Worktree
baton status --repo /path/to/repo
baton runs --repo /path/to/repo
baton inspect <runId> --repo /path/to/repo
baton resume <runId> --repo /path/to/repo
baton gc-worktrees --repo /path/to/repo
```

---

## 深入阅读文档

- 📖 [**详细使用说明与运维调优手册 (`docs/USER_GUIDE.md`)**](./docs/USER_GUIDE.md)：完整 UI 导览、13 个队长/成员 MCP 工具参数速查、14 档位异构模型团队与 `billion-context`（DCP）四实例分池调优配置、跨机 Windows CUA 接线与故障排查。  
- 🏛️ [**设计思路与架构演进录 (`docs/DESIGN_PHILOSOPHY.md`)**](./docs/DESIGN_PHILOSOPHY.md)：从实战痛点与前代方案复盘到双平面契约内核、血缘 Worktree 原位交棒、5 门控热复用、异构双审栅栏及 Prefix Cache 调度经济学的完整设计推演。
- 🛠️ [**二次开发与贡献指南 (`CONTRIBUTING.md`)**](./CONTRIBUTING.md)：5 包 Monorepo 拓扑与职责边界、静态/国际化红线门禁、本地构建与 Mobile E2E 测试命令及扩展入口。
- 🧪 [**自动化测试全流程 Runbook (`docs/AUTOMATION_TESTING_RUNBOOK.md`)**](./docs/AUTOMATION_TESTING_RUNBOOK.md)：静态门禁、Vitest `41/41` 套件（`515/515` 用例）、隔离沙箱 `test-paseo-live`、Mobile Web Playwright E2E（`26 passed / 2 skipped`）与跨机 Windows CUA 实测指南。

---

## 质量门禁与致谢（Built with Baton）

Baton v1.0.0 通过了严格的工程质量与跨端真机验收基线：

- **静态边界与国际化审计**：`5/5` 包 TypeScript 严格类型检查通过；`@baton/protocol` 零 `node:` 依赖；客户端零 HTML/DOM 泄漏、22 个 UI 文件零硬编码中文（`pnpm lint:ui-i18n` 0 违规）。  
- **自动化与真机测试套件**：Vitest `41/41` 测试文件、**`515/515` 用例全绿**；隔离环境 Mobile Web Playwright E2E（`390×844` Light/Dark 双主题）通过；Windows 11 Desktop CUA R3 真机全链路验收零缺陷通过。

本项目由人类架构师（作者）与 *Gemini Carbon* 主导设计，并由 **Baton 自身编排智能体团队**（*Gemini Neon、DeepSeek V4.1 Flash、Gemini Helium、Kimi K3.1 Pro、Qwen 3.8 Flash*）在物理隔离 Worktree 与独立双审门禁下自举协作完成。
