# RFC：停滞成员思维链轻量侧车诊断器（Stall Triage Sidecar）

- **状态**：Finalized Design（Carbon 最终裁决已融合，用户已确认；完整保留 `a7d4889` 对 `rev-rfc-stall-triage` 全部 7 项 findings F1–F7 的并发与安全防呆；未改任何生产代码）
- **所属波次**：Baton v1.1 **Wave 2**（阶段感知活性基线 + 确定性遥测漏斗 + 无状态双切片侧车）
- **关联文档**：[UX_OPTIMIZATION_PLAN.md](./UX_OPTIMIZATION_PLAN.md) · [RFC_L1_L2_INPLACE_MODES.md](./RFC_L1_L2_INPLACE_MODES.md) · [USER_INTERACTION_CASES.md](./USER_INTERACTION_CASES.md)
- **关联范围**：`@baton/protocol`、`@baton/core`、`@baton/server`、`@baton/paseo-plugin`（Team/Route Profile）
- **目标**：在不阻塞内核状态机、不创建 worktree、不签发 MCP 租约、不占用写槽位、不越权自动剥离的前提下，先用 **Layer 1 确定性遥测漏斗（零 LLM 成本）** 精确放行健康深读并快速拦截静默死亡，再仅对灰区样本触发 **Layer 2 无状态双切片轻量侧车（`15s` 超时 / `maxOutputTokens: 256`）**，识别 `overthinking_no_write` 与 `productive_deep_read`，配合至多 1 次 Quiet Grace 静默宽限与绝对零产出挂钟红线。

---

## 0. 执行摘要与四层联动总览

当前活跃度检测（Liveness Ladder）仅依赖 `dirtyBytes === 0` + `now - lease.lastActivityAt > zeroByteStallMs` 与回合结束事件（`turn_finished`），无法区分「深读代码库/分析根因但尚未落盘」与「死循环/工具报错卡死/外部阻塞/静默死亡」。这会导致复杂排障或大型重构成员被误判为 `stalled`，并在 L2 升级瞬间立即释放并发槽位（`releaseLeaseTier`）并把任务标为 `escalated`，造成不必要的返工与队长上下文噪音。

本 RFC 提出四层最小侵入联动方案：

| 层级 | 模块 / 关键文件 | 核心职责 | Phase |
| --- | --- | --- | --- |
| **Protocol / Core** | `packages/protocol/src/{team,run,comm,events}.ts`、`packages/core/src/machine/{liveness,comm,routing}.ts` | 声明侧车开关与策略 Schema、停滞分类枚举与诊断报告 Schema、`AttemptLease` 宽限与基线字段（含 `lastObservedTimelineSeq`）、独立于 `topology.tiers` 的侧车路由解析 `resolveSidecarRoute`、纯函数防呆与 `CaptainOutbox` 卡片格式化；保持内核纯函数零 I/O | P1 + P2 |
| **Server** | `packages/server/src/{driver,engine,captain-outbox}.ts` | 在 `HostDriver` 增设可选只读钩子（`readRecentActivities` + `runStatelessTriage` 含 `hostId`）；在 `OrchestratorEngine` 实现 `reconcileSweep` single-flight 防重入守卫、`triageInFlightByAttempt` 非阻塞两段式闸门、Phase 1 异步附注与补发策略、Phase 2 L1→L2 受限宽限闸门 | P1 + P2 |
| **Paseo Plugin** | `packages/paseo-plugin/server/{paseo-driver,rpc-handlers,hooks}.ts`、`packages/paseo-plugin/client/hooks/useOrchestratorState.ts` | 实现 timeline 单页截断采集与 `AgentTimelineItem` 归一化、`getAgentContextTokens`（读取 `lastUsage`）、强制沙箱化的临时 Paseo Agent 退化路径（`background: true` + 空临时 `cwd` + `toolPolicy: unmatched:"deny"` + 非 unattended 模式 + `outputSchema` + `handle.run/waitForFinish`）、四处 `hooks.ts` 钩子按 `metadata["orchestrator.sidecar"]` 早退隔离、抽离 `thinkingOptions` 校验 helper | P1 + P2 |
| **Team / Route Profile** | `packages/paseo-plugin/shared/settings.ts`、`HostRouteProfile` | 新增可选 `stall-inspector` 轻量档位（`optional: true`），路由解析直接按 `profile.tiers` 查表 `stall-inspector → fast-researcher → fast-mechanical → planner-fast`（不依赖既有 `TeamTopology.tiers`），限制 `low`/`medium` 思考强度与安全回退链 | P1 |

```mermaid
flowchart LR
  subgraph Liveness["Core + Server 活性监测 (single-flight)"]
    SW["reconcileSweep() / turn_finished"]
    EV["evaluateSweepTick (显式检查 stallGraceUntil)<br/>/ evaluateTurnFinished"]
    GR["Phase 2: 两段式非阻塞宽限闸门<br/>triageInFlightByAttempt + ≤1次TTL + 双校验"]
  end

  subgraph Sidecar["Stall Triage Sidecar (无状态/沙箱只读)"]
    COL["采集器<br/>最近15-20条activity(归一化) + dirtyBytes + usageΔ/seqΔ"]
    SAN["截断/脱敏/注入隔离<br/>(4K-6K token 硬预算)"]
    LLM["低价模型 + low/medium<br/>限时 15-20s / 无MCP / 禁原生工具 / 空cwd / 无worktree"]
    VAL["outputSchema + Zod strict() 强校验"]
  end

  subgraph Captain["Captain Outbox & UI"]
    L2["原生 L2 通知 (0ms 或短合并窗口)"]
    ANN["诊断附注卡片 (≤900 chars / protected / 防滞留补发)"]
    UI["useOrchestratorState / TasksView"]
  end

  SW --> EV
  EV -- "Phase 1: L2 升级后异步触发" --> COL
  EV -- "Phase 2: 末次L1→L2前挂起本租约" --> GR
  GR -- "不阻塞其他run/lease" --> COL
  COL --> SAN --> LLM --> VAL
  VAL -- "withRunLock 复核后授予宽限(不改lastActivityAt)" --> GR
  GR -- "宽限拒绝/超时/到期" --> L2
  EV -- "Phase 1: 不阻塞状态机" --> L2
  VAL -- "Phase 1: TOCTOU 复核后附注/补发" --> ANN
  L2 --> Captain
  ANN --> UI
```

---

## 1. 问题背景与真假停滞分类

### 1.1 现状源码锚点与盲区

当前停滞判定与升级链路位于以下真实源码位置：

1. **默认策略与定时扫描**：
   - `packages/server/src/engine.ts:72`：`DEFAULT_SWEEP_INTERVAL_MS = 60_000`
   - `packages/server/src/engine.ts:74-78`：`DEFAULT_LIVENESS_POLICY` 为 `{ maxL1Reminders: 2, zeroByteStallMs: 180_000, idleGraceMs: 15_000 }`
   - `packages/server/src/engine.ts:1199-1203`：`setInterval(() => { void this.reconcileSweep(); }, intervalMs)` —— **现状无 single-flight 防重入保护**，若单轮扫描耗时超过 `sweepIntervalMs` 将产生重叠重入
   - `packages/server/src/engine.ts:1567-1846`：`reconcileSweep()` 串行遍历所有 runs 的 trailing review quorum、L1/L2、abort、`advanceRun` 与 outbox 恢复，并调用 `worktreesFor(snapshot.repoRoot).measureDirtyBytes(lease.worktreePath)`（定义见 `packages/isolation/src/worktree.ts:699-717`）
2. **纯函数阶梯判定**：
   - `packages/core/src/machine/liveness.ts:12-25`：`LivenessPolicy` 与 `LivenessDecision`（`"none" | "send_l1_reminder" | "escalate_l2_stalled"`）
   - `packages/core/src/machine/liveness.ts:28-32`：`L2_STALL_SUGGESTIONS = ["amend/split", "upgrade", "reassign"]`
   - `packages/core/src/machine/liveness.ts:34-47`：`WRITE_TASK_KINDS` 与 `READ_ONLY_TASK_KINDS`
   - `packages/core/src/machine/liveness.ts:112-220`：`applyPressure()`
     - 第 `122` 行前若 `lease.remindersSent < maxReminders`，递增 `remindersSent` 并发送 L1 提醒（`buildL1Message`，`lines 63-98`）
     - 超过提醒上限后：第 `159` 行将成员置为 `"stalled"`，第 `177` 行将非终态任务置为 `"escalated"`，第 `187` 行将租约置为 `"stalled"`，第 `212` 行发射 `lease.stalled` 事件（Schema 见 `packages/protocol/src/events.ts:98-105`），并构造 `buildL2Message`（`lines 100-108`）
   - `packages/core/src/machine/liveness.ts:223-248`：`evaluateTurnFinished()` 在 `turn_finished` 时跳过 `read-only` / `READ_ONLY_TASK_KINDS`（第 `238` 行），对写任务直接施加压力
   - `packages/core/src/machine/liveness.ts:252-279`：`evaluateSweepTick()` 仅检查 `task.isolation === "worktree"`、`WRITE_TASK_KINDS`（第 `267` 行）、`dirtyBytes === 0`（第 `269` 行）且 `silentMs = now - lease.lastActivityAt > policy.zeroByteStallMs`（第 `270-271` 行）
3. **升级副作用（误杀成本极高）**：
   - `packages/server/src/engine.ts:1742`（sweep 路径）与 `packages/server/src/engine.ts:2104`（`turn_finished` 路径）：一旦触发 `escalate_l2_stalled`，立刻执行 `this.releaseLeaseTier(attemptId)` 和 `this.leaseRegistry.unbindByAttempt(...)`
   - `packages/server/src/engine.ts:1769` / `2115`：通过 `dedupKey: \`l2_stalled:${attemptId}\`` 投递 `kind: "l2_stalled"` 到 `CaptainOutbox`（受 `PROTECTED_OUTBOX_KINDS` 保护，见 `packages/core/src/machine/comm.ts:109-123`）
   - `packages/server/src/engine.ts:1798`（sweep 路径）：L1 提醒以 `busyBehavior: "steer"` 注入活跃成员
4. **观测信号缺口（已核实）**：
   - `packages/protocol/src/run.ts:32-48`：`AttemptLeaseSchema` 目前仅有 `lastActivityAt` 与 `remindersSent`，没有活跃回合/usage/timeline 基线字段，也没有宽限记录
   - `packages/server/src/driver.ts:103`：已声明可选钩子 `getAgentContextTokens?(agentRef)`（在 `packages/server/src/engine-dispatch.ts:1374-1378` 被空闲复用 Gate 4 可选调用），但 **`packages/paseo-plugin/server/paseo-driver.ts` 尚未实现该钩子**
   - `packages/paseo-plugin/server/paseo-driver.ts:956-988`：`getAgentState()` 已可读取 `snapshot.activeTurn`（第 `983` 行）判断 `"working"` / `"idle"` / `"attention"` / `"closed"` / `"offline"`
   - `packages/paseo-plugin/server/paseo-driver.ts:990-1054`：`readRecentUserMessages()` 已使用 `handle.timeline.refetch({ direction: "tail", limit: TIMELINE_PAGE_LIMIT, projection: "projected" })`（`lines 998, 1020`），但仅过滤 `user_message` 和交互问答结果，未暴露近期工具调用与思维摘要

### 1.2 Carbon 裁决：双层判定架构（Layer 1 确定性遥测漏斗 + Layer 2 灰区无状态侧车）

为避免对所有疑似停滞成员盲目调用 LLM、并防备长思考模型在单一快照下产生「雄辩式过度思考幻觉」，v1.1 定稿采用**双层判定漏斗**：

#### Layer 1：确定性遥测漏斗（零 LLM 成本）
1. **阶段感知基线（Phase-Aware Baseline）**：
   - 探索综合型任务（`kind` 为 `architecture` / `research` / `review`，或尚未提交 `member_plan`）前 **6–8 分钟**不考核 `dirtyBytes > 0`，避免在调研/读库阶段触发零字节停滞误判。
2. **确定性放行（Healthy Fast-Pass）**：
   - 若近 **120s** 内存在 **`>= 2` 次成功只读/检索工具调用**，且按 `(toolName, argHash)` 去重后访问了**新目标**，同时未超过当前任务软上限 → 判定为 **Healthy** 并重置停滞计数，**不触发** L1 催办与侧车调用。
3. **确定性 Fast-Fail**：
   - `activeTurn === false` 超过 `idleGraceMs (15_000 ms)` 仍未交单 → 直接走常规 L1 提醒路径（跳过侧车）。
   - `activeTurn === true` 但流式事件与 `lastUsage` 连续 **`> 120s`** 无任何增量 → 直接确定性判定为 **`silent_dead`**（跳过侧车，进入升级/重派链路）。

#### Layer 2：灰区无状态双切片侧车（`15s` 超时 / `maxOutputTokens: 256` / 失败静默降级）
仅在未命中 Layer 1 放行或 Fast-Fail 的**灰区场景**触发：
1. **触发条件（满足其一即可）**：
   - **单步超长独白**：`> 180s` 零工具调用、零写盘，但流式输出仍在跳动；
   - **疑似工具打转**：近 **8 次**工具调用去重 `argHash <= 2`，或连续 `isError >= 3`。
2. **输入结构（防「雄辩式过度思考幻觉」）**：
   - 固定预算 **`~3,000` 字符**（严格控制低延迟与低成本）= 客观遥测指标 + 近 **8 次**工具摘要 + **`T_-90s`（`800` 字）vs `T_now`（`1,200` 字）双时间切片对照**，并包裹在显式不可信分隔标签 `<untrusted_member_trace>` 中防注入。
   - 对比 `T_-90s` 与 `T_now` 可直接识别模型是否在 90 秒内原地重复推理同一结论而未推进任何工具或写盘动作。
3. **硬上限与绝对零产出挂钟红线**：
   - 每条 `AttemptLease` 最多自动静默宽限 **`1` 次**（持久化标志 **`triageGraceUsed: true`**，对齐 `stallGraceCount`：写任务 **`+180s`**、探索型 **`+240s`**）。
   - 静默宽限采用 **Quiet Grace**：**不发 L1 催办 `steer`**，避免打断 Gemini 等长流式推理。
   - **绝对零产出挂钟红线**：超过硬红线仍无有效产出（**S/M 编码任务 `8m`**；**L/X 编码 / 架构 / 调研任务 `12–15m`**）时，无条件强制升级 **`l2_stalled`**，并附 **3 行结构化归因摘要**写入 `<orchestrator_inbox>`。

### 1.3 真假停滞 5 枚举分类（Canonical Classification）

侧车对灰区样本进行分诊时，**必须**输出以下 **5 类枚举之一**（解析失败或运行时异常归为本地降级状态 `unavailable`，不伪装为上述结论；Layer 1 确定性 Fast-Fail 仍直接产生 `silent_dead` 归因）：

| 分类枚举 (`classification`) | 典型证据特征 | 是否真停滞 | 处置策略 / 推荐动作 (`recommendedAction`) | Phase 2 是否允许 Quiet Grace |
| --- | --- | --- | --- | --- |
| `productive_deep_read` | `T_-90s` 与 `T_now` 呈现明确增量推进，正在跨模块定位证据/设计方案、无原地打转 | 假停滞（深读/脑推筹备中） | `grace_wait`：**静默宽限（Quiet Grace）**，不发催办干扰流（写任务 `+180s`，探索型 `+240s`） | **是**（每 lease 最多 1 次，`triageGraceUsed: true`） |
| `overthinking_no_write` | `T_-90s` 与 `T_now` 反复推演同一方案/细节、结论雄辩但零工具调用且零落盘 | 灰区拖延（过度思考） | `steer_write_now`：**立刻 L1 `steer`** 催促分段写盘 / 落盘骨架 | **否** |
| `looping_or_stuck` | 近 8 次调用去重 `argHash <= 2` 或连续 `isError >= 3`、持续回滚/重试原地打转 | 真停滞（局部死循环） | `amend_or_split` 或 `upgrade`（视难度与上下文污染程度） | **否** |
| `blocked_external` | 等待上游依赖/未授权权限/网络或环境报错/工具缺失/等待用户澄清或审批 | 真停滞（外部阻塞） | `unblock_or_park`（核查依赖/权限/环境，必要时 `reassign`） | **否** |
| `uncertain` | 证据不足、双时间切片信息不完整或置信度偏低，无法可靠归因 | 未决 | `escalate_or_observe`（交由队长裁决或按常规阶梯推进，不自动宽限） | **否** |

> [!NOTE]
> `evaluateTurnFinished`（`packages/core/src/machine/liveness.ts:223-248`）与 `evaluateSweepTick`（`packages/core/src/machine/liveness.ts:252-279`）触发条件不同：前者发生于**回合已结束**时（`activeTurn === false`），Layer 1 已规定超过 `idleGraceMs (15s)` 未交单直接走常规 L1，不会误放行空转回合；Layer 1 连续 >120s 无流式/usage 增量则直接判 `silent_dead`。Phase 1 仍可在 L2 升级后提供异步诊断附注。

---

## 2. 两阶段演进设计

### 2.1 Phase 1：L2 诊断附注（零状态机变更、异步限时、静默降级、防滞留投递）

Phase 1 **不改变**任何现有租约状态迁移、并发槽位释放时机或 `evaluateSweepTick` / `evaluateTurnFinished` 的判定结果：

1. **触发时机**：
   - 在 `packages/server/src/engine.ts:1763-1774`（sweep 升级）与 `packages/server/src/engine.ts:2112-2119`（`turn_finished` 升级）产生 `escalate_l2_stalled` 决策且完成 `persistAndEmit`（第 `1748` 行）和 `releaseLeaseTier`（第 `1742` / `2104` 行）**之后**，以 `void this.runStallTriageSidecar(...)` 异步发起诊断（fire-and-forget，不 `await` 阻塞 `reconcileSweep` 或 `handleHostEvent`）。
   - 登记到独立的 `pendingTriageTasks: Set<Promise<void>>` 并绑定 `AbortController`，便于 `engine.stop()`（`packages/server/src/engine.ts:1206-1225`）时 abort 且等待收尾（对齐 `pendingEventNotifications` 模式，`engine.ts:1436-1438`）。
2. **原生 L2 通知与附注投递协同（解决 `wakeRequired: false` 滞留问题，回应 F6）**：
   - **默认策略（策略 B：原生 L2 0ms 延迟 + TOCTOU 通过后 `wakeRequired: true` 补发）**：
     - 现有 `l2_stalled:${attemptId}` 通知照常立即以 `wakeRequired: true` 进入 `CaptainOutbox` 并按 `CAPTAIN_OUTBOX_FAST_DEBOUNCE_MS = 2_000` / `CAPTAIN_OUTBOX_FAST_MAX_WAIT_MS = 8_000`（`packages/protocol/src/comm.ts:43-44`）调度唤醒队长，最坏情况原生 L2 延迟为 `0ms`。
     - 侧车返回后，若 TOCTOU 复核仍确认 `run.status === "active" && lease.status === "stalled" && task.activeAttemptId === attemptId`（说明队长尚未处置），附注以 `kind: "l2_stalled_triage"`（纳入 `PROTECTED_OUTBOX_KINDS`）、`dedupKey: \`l2_triage:${attemptId}\``、**`wakeRequired: true`** 投递：若队长正处于回合内，自动走 tool-return piggyback 0 额外回合捎带；若队长已空闲（含 `activeLeases === 0` 导致 slow-tier 被 `isCaptainKeepaliveEligible` 停用的情况，`packages/core/src/machine/comm.ts:304-310`），则立刻送达，**彻底避免 `wakeRequired: false` 永久滞留 outbox**（`comm.ts:697-703`）。
   - **可选策略（策略 A：短合并窗口 `l2AttachWindowMs`）**：
     - 若业务侧希望优先将原生 L2 与侧车诊断合并成单次唤醒，可配置 `l2AttachWindowMs`（如 `4_000–6_000 ms`，严格约束 `< CAPTAIN_OUTBOX_FAST_MAX_WAIT_MS = 8_000 ms`）：窗口内侧车返回则合并为一条 `l2_stalled` 卡片发给队长；窗口超时则立即发原生 L2，侧车稍后完成时再按策略 B 补发。默认 `l2AttachWindowMs = 0`（采用策略 B）。
3. **限时与静默降级**：
   - 侧车单次调用硬超时：默认 **`15_000 ms`**（Carbon 裁决目标；`AbortSignal.timeout(timeoutMs)` 与外层 `Promise.race` 双保险，上限强制 clamp 到 `20_000 ms`），`maxOutputTokens: 256`。
   - 任何失败路径——配置禁用、未解析到安全可用路由、timeline 不可读、host offline、超时、模型输出非法 JSON、Zod 校验失败、预算超限——**一律静默降级**：仅写入结构化警告日志（`logger.warn("stall-triage", ...)`）并自增降级指标计数，**绝不**向队长发送错误堆栈噪音。
4. **附注去重与时效防护**：
   - 诊断完成准备投递 `CaptainOutbox` 前，必须重新 `loadSnapshot(runId)` 做 TOCTOU 校验：若 `run.status !== "active"` 或 `lease.status !== "stalled"`（队长已介入 `reassign`/`revoke`/`amend`）或 `task.activeAttemptId !== attemptId`，立即丢弃该诊断附注并记 `skipped_stale`。

### 2.2 Phase 2：L1→L2 受限宽限闸门（非阻塞两段式 + 最多 1 次 TTL + 双重校验）

Phase 2 在 `remindersSent >= maxL1Reminders`、即将把租约升级为 `stalled` **之前**插入一道**非阻塞两段式**受限宽限闸门，避免深读中的健康成员被误杀，同时绝不阻塞 `reconcileSweep` 或引入重入竞态。

#### 2.2.1 `reconcileSweep` Single-Flight 与 `triageInFlightByAttempt` 挂起态（回应 F2）

1. **Single-Flight 防重入守卫**：
   - 在 `OrchestratorEngine` 新增 `private sweepInFlight: Promise<void> | null = null`（或重入标志）。`setInterval`（`packages/server/src/engine.ts:1199-1203`）触发 `reconcileSweep()` 时，若上一轮尚未结束则直接跳过本次 tick，杜绝短 `sweepIntervalMs` 下的重叠扫描竞态。
2. **两段式非阻塞挂起表 `triageInFlightByAttempt`**：
   ```ts
   interface InFlightTriageEntry {
     runId: string;
     taskId: string;
     attemptId: string;
     startedAt: number;
     deadlineAt: number;
     controller: AbortController;
     promise: Promise<void>;
   }
   // OrchestratorEngine 成员
   private readonly triageInFlightByAttempt = new Map<string, InFlightTriageEntry>();
   ```
   - **第一段（sweep 内非阻塞派发）**：
     - 当 `evaluateSweepTick` 候选租约达到 L1→L2 门槛且 `lease.stallGraceCount === 0` 且当前未处于宽限 TTL 内时：
       1. 若 `triageInFlightByAttempt.has(attemptId)`：直接跳过该租约（**绝不**重复发起，也**绝不**命中冷却误走原生 L2；若 `now > entry.deadlineAt + 5_000`，记录 warn 并强制 `entry.controller.abort()` 回收）。
       2. 若未在途且处于 `cooldownMsPerAttempt` 冷却期内（上一次非宽限失败后）：仅此时跳过侧车直接放行进入原生 L2。
       3. 执行前置双校验（见 §2.2.3）；任一缺失/为假直接放行原生 L2，不浪费侧车预算。
       4. 前置双校验通过 → 登记 `triageInFlightByAttempt.set(attemptId, entry)` 并 `void runPhase2GateTriage(...)` 异步启动；**当前 sweep 仅延迟该租约，立刻继续处理其他 runs 与 leases**。
   - **第二段（异步完成后在 `withRunLock` 内收口）**：
     - 侧车结束（成功/超时/失败）后进入 `deps.store.withRunLock(runId, async () => ...)`：
       1. 重新读取最新快照并复核 `run.status === "active" && lease.status === "active" && task.activeAttemptId === attemptId && lease.stallGraceCount === 0`，同时重新执行一次 `measureDirtyBytes(lease.worktreePath)`（若 `dirtyBytes > 0`，说明成员已开始落盘，直接跳过宽限与升级！）。
       2. **授予宽限分支（Quiet Grace）**：仅当 `result.classification === "productive_deep_read" && result.confidence >= minConfidenceForGrace && doubleGateStillValid` 时，原子写入 `stallGraceCount = 1` / `triageGraceUsed = true`、`stallGraceUntil = now + graceTtlMs`（写任务 **`+180s`**、探索型 **`+240s`**，且不超过绝对零产出挂钟红线；**严禁刷新 `lease.lastActivityAt`**），且**不发 L1 催办 `steer`** 以免打断活跃推理流；不触发 L2、不释放并发槽位。
       2b. **过度思考分支**：当 `result.classification === "overthinking_no_write"` 时，**立刻发送 L1 `steer`** 催促成员将当前分析结论分段写盘或提交骨架，不授予静默宽限。
       3. **放行 L2 分支**：`looping_or_stuck` / `blocked_external` / `uncertain`、低置信度、超时、异常、触及绝对零产出挂钟红线（S/M 编码 `8m`，L/X/架构/调研 `12–15m`）或二次校验未通过时，在锁内补跑原生 L2 升级（`applyPressure` → `persistAndEmit` → `releaseLeaseTier` → `unbindByAttempt` → 附 **3 行结构化归因摘要** 入 `<orchestrator_inbox>` → 锁外 `advanceRun`），同时写入 `cooldownUntilByAttempt` 防止重复空耗。
     - `finally` 中无条件执行 `this.triageInFlightByAttempt.delete(attemptId)`。
   - **优雅停机**：在 `engine.stop()`（`packages/server/src/engine.ts:1206-1225`）中对 `triageInFlightByAttempt` 全部调用 `controller.abort()` 并 `await Promise.allSettled(...)`。

```mermaid
sequenceDiagram
  autonumber
  participant S as reconcileSweep (single-flight)
  participant D as HostDriver (paseo-driver.ts)
  participant T as Stall Triage Sidecar
  participant L as liveness.ts (纯函数)
  participant O as CaptainOutbox

  S->>D: 采集 dirtyBytes + activeTurn + lastUsage + timelineSeq
  S->>S: 更新租约基线(新建/L1阶段持久化) & 调用 evaluateSweepTick
  Note over S,L: evaluateSweepTick 显式跳过 stallGraceUntil !== null && now < stallGraceUntil
  alt stallGraceCount >= 1 且 (stallGraceUntil === null || now >= stallGraceUntil)
    S->>L: 仍 dirtyBytes === 0 → 立即放行原生 L2 (不受 lastActivityAt 掩盖)
    L-->>S: lease=stalled, task=escalated
    S->>O: 投递原生 L2 通知
  else triageInFlightByAttempt.has(attemptId)
    S-->>S: 跳过本租约(不重复派发、不因 cooldown 误升 L2)
  else stallGraceCount === 0 且首次触达 L1→L2 门槛
    S->>S: 前置双校验: activeTurn===working && usageDelta>0 (或显式 seqΔ 开关)
    alt 前置双校验未通过
      S->>L: 立即升级原生 L2
    else 前置双校验通过
      S->>S: 登记 triageInFlightByAttempt (AbortController + deadline)
      S-->>S: 本轮仅挂起该租约，继续扫描其他 runs/leases
      par 异步侧车窗口 (≤15-20s)
        S->>T: 只读沙箱分诊
        T-->>S: result / timeout / error
        S->>S: withRunLock 复核 active + stallGraceCount===0 + dirtyBytes===0
        alt productive_deep_read && conf>=0.7 && 双校验仍成立
          S->>S: 写入 stallGraceCount=1, stallGraceUntil=now+graceTtlMs<br/>(严禁刷新 lastActivityAt!)
          S->>D: (可选) 发送温和落盘提示 (steer)
        else 拒绝 / 超时 / 失败
          S->>L: 补跑 applyPressure → releaseLeaseTier → unbindByAttempt
          S->>O: notifyCaptain(原生 L2 + 可选合并诊断卡片)
          S->>S: advanceRun(runId)
        end
        S->>S: finally 删除 triageInFlightByAttempt
      end
    end
  end
```

#### 2.2.2 持久化字段、严禁刷新 `lastActivityAt` 与基线采样时机（回应 F1）

在 `packages/protocol/src/run.ts:32-48` 的 `AttemptLeaseSchema` 中新增带默认值的可选字段（向后兼容旧快照）：

```ts
// packages/protocol/src/run.ts (拟新增字段)
triageGraceUsed: z.boolean().default(false),
stallGraceCount: z.number().int().nonnegative().default(0),
stallGraceUntil: EpochMsSchema.nullable().default(null),
lastObservedContextTokens: z.number().int().nonnegative().nullable().default(null),
lastObservedTimelineSeq: z.number().int().nonnegative().nullable().default(null),
lastObservedActivityAt: EpochMsSchema.nullable().default(null),
```

三项硬约束：
1. **严禁刷新 `lastActivityAt`**：
   - `packages/core/src/machine/liveness.ts:270-271` 的 `evaluateSweepTick` 以 `silentMs = now - lease.lastActivityAt <= policy.zeroByteStallMs`（默认 `180_000 ms`，`engine.ts:76`）放行跳过。
   - 若授予宽限时刷新 `lastActivityAt`，默认 Quiet Grace（写任务 `180_000 ms` / 探索型 `240_000 ms`）在 TTL 到期后仍会被 `zeroByteStallMs` 掩盖，实际宽限被静默拉长且扭曲 `silentMs` 指标。
   - **修复方案**：授予宽限时**绝对禁止修改 `lease.lastActivityAt`**；改为在 `evaluateSweepTick`（`liveness.ts:264` 之后）显式插入：
     ```ts
     if (lease.stallGraceUntil !== null && now < lease.stallGraceUntil) {
       continue; // 处于受限宽限 TTL 内，暂停升级
     }
     ```
     一旦 `now >= lease.stallGraceUntil` 且仍 `dirtyBytes === 0`，由于 `lastActivityAt` 仍保留真实静默起点，`silentMs > zeroByteStallMs` 立即成立，租约**准时**在 TTL 到期瞬间升级 L2。
2. **基线采样与持久化时机（消除初始 `null` 恒 fail-closed）**：
   - **租约创建/首次扫描**：在派发成功建立 `active` 租约后（或首次 `reconcileSweep` 观测到该租约时），异步采样 `contextTokens` 与 `latestSeqEnd` 并写入 `lastObservedContextTokens`、`lastObservedTimelineSeq`、`lastObservedActivityAt`（若当时不可读则保持 `null`）。
   - **每次 L1 提醒扫描**：在 `reconcileSweep` 触发 `send_l1_reminder`（或周期推进 `lastObservedActivityAt` 距今超过 `sweepIntervalMs`）时，用**本次 L1 决策之前**的旧基线计算当前 delta，再将本次新采样值持久化为下一轮基线，确保进入 L1→L2 门槛时已具备真实对比基线。
3. **硬上限、Quiet Grace 时长与冷启动兼容**：
   - `MAX_STALL_AUTO_GRACE_PER_ATTEMPT = 1`（`triageGraceUsed: boolean` 持久化，`stallGraceCount` 等价约束）；写任务默认静默宽限 **`+180_000 ms`（`180s`）**，探索型默认 **`+240_000 ms`（`240s`）**，且受绝对零产出挂钟红线封顶（S/M 编码 **`8m`**，L/X/架构/调研 **`12–15m`**）。
   - `reconcileColdBoot`（`packages/core/src/machine/liveness.ts:285-331`）与 `resumePausedRun`（`lines 334-446`）不重置 `triageGraceUsed`、`stallGraceCount` 与 `stallGraceUntil`。

#### 2.2.3 活跃 turn / usage delta 双重校验与单回合 `lastUsage` 口径（回应 F1）

Phase 2 申请自动宽限必须**同时**满足以下 2 项硬条件（缺一或信号未知默认 fail-closed，回退原生 L2 升级）：

1. **活跃 Turn 校验（Live Turn Check）**：
   - `driver.getAgentState(lease.agentRef) === "working"`（在 `packages/paseo-plugin/server/paseo-driver.ts:981-985` 中由 `snapshot.status === "running" || "initializing" || snapshot.activeTurn != null` 判定），且 `activeTurn` 非空。
2. **Usage / 活动增量校验（Progress Delta Check）**：
   - **SDK 取值规范**：查实 `@getpaseo/protocol/dist/agent-types.d.ts:190-196`，`AgentUsage` 包含 `{ inputTokens?, cachedInputTokens?, outputTokens?, totalCostUsd?, contextWindowMaxTokens?, contextWindowUsedTokens? }`。规定 `PaseoHostDriver.getAgentContextTokens`（补齐 `packages/server/src/driver.ts:103` 的缺失实现）从 `snapshot.lastUsage` 按以下优先级读取：
     ```ts
     const used = snapshot.lastUsage?.contextWindowUsedTokens;
     const input = snapshot.lastUsage?.inputTokens;
     return typeof used === "number" && Number.isFinite(used)
       ? used
       : typeof input === "number" && Number.isFinite(input)
         ? input
         : null;
     ```
   - **主校验判定**：要求 `currentTokens !== null && lease.lastObservedContextTokens !== null && currentTokens > lease.lastObservedContextTokens`（即 `usageDelta = currentTokens - lease.lastObservedContextTokens > 0`）。
   - **单回合无 mid-turn usage 推送判定口径**：部分 provider 仅在 `turn_completed` 事件更新 `lastUsage`（`agent-types.d.ts:405-416`），长单回合深读期间可能出现非空静态 `lastUsage` 导致 `usageDelta === 0`（而非 `null`）。本 RFC 明确采取**默认严格 fail-closed + 显式开关降级**：
     - 默认配置 `allowTimelineSeqFallbackWhenNoUsageDelta: false`：**严格 fail-closed**，凡 `usageDelta === null || usageDelta <= 0` 一律拒绝宽限、升级 L2。
     - 当运维显式开启 `allowTimelineSeqFallbackWhenNoUsageDelta: true` 时，**仅允许**在 `(usageDelta === null || usageDelta === 0)` **且** `currentTimelineSeq !== null && lease.lastObservedTimelineSeq !== null && currentTimelineSeq > lease.lastObservedTimelineSeq` **且**本窗口内至少新增 1 条非错误 `tool_call` 完成事件时放行，并在日志与 `StallTriageReport` 中显式标记 `signalSource: "timeline_seq_delta"`（否则主路径标记 `signalSource: "usage_delta"`）。

---

## 3. 团队 Profile 与路由配置优化

### 3.1 独立于 `topology.tiers` 的侧车路由解析（回应 F5）

参考 `packages/paseo-plugin/shared/settings.ts:155-167` 中 `fast-mechanical` 与 `re-mapper` 已确立的 `optional: true` 规范，可在 `SHARED_TIERS` 中新增可选档位 `stall-inspector`（供文档与 UI 展示）：

```ts
// packages/paseo-plugin/shared/settings.ts (拟新增至 SHARED_TIERS)
"stall-inspector": {
  summary: "停滞成员思维链轻量侧车分诊（低成本、低/中思考、禁原生工具、仅参考输出）",
  forbid: ["业务源码修改", "常规编码", "独立准入审查", "安全仲裁", "越权剥离租约"],
  requiredCapabilities: [],
  optional: true,
},
```

**关键源码约束**：现有 `resolveTierRoute(topology, profile, tier)`（`packages/core/src/machine/routing.ts:123-196`）会同时强校验 `topology.tiers[tierId]`（第 `137-143` 行，缺失即报 `ERR_ROUTE_UNRESOLVED` / `scope: "topology"`）和 `profile.tiers[tierId]`（第 `145-151` 行），并在第 `175-196` 行强校验 `hostPolicy.allowedTiers`（不满足报 `ERR_HOST_TIER_DISALLOWED`）。现有仓库模板（如 `.orchestrator/teams/agy-team.yaml`）及历史 run 快照中的 `TeamTopology` 均未声明 `stall-inspector` / `fast-researcher` / `fast-mechanical`。

因此，本 RFC **严禁**侧车直接调用 `resolveTierRoute`，而是新增独立纯函数 **`resolveSidecarRoute(profile, preferredTier)`**：
1. **不查 `topology.tiers`**，直接按 `profile.tiers` 顺序查表：
   `preferredTier ("stall-inspector") → "fast-researcher" → "fast-mechanical" → "planner-fast"`。
2. 对每个候选档位执行：
   - `TierRouteSpecSchema.safeParse(rawRoute)`（对齐 `routing.ts:163`）；
   - `hostPolicy.allowedTiers` 校验（若命中 `ERR_HOST_TIER_DISALLOWED` 或 `worker-only` 未授权，**跳过并继续尝试下一候选档位**，绝不中止报错）；
   - host 在线与 provider `ready` 状态检查；
   - 若走临时 Paseo Agent 退化路径，额外校验该 provider 支持非 unattended 只读沙箱（不支持则跳过继续回退，见 §4.2）。
3. **最终降级**：全部候选均不满足时，静默跳过侧车诊断（**绝不**回退至 `architect-brain` / `lead-escalated` / `security-principal` 等高价档位）。

### 3.2 思考强度、公共 Helper 抽离与回退策略

- **思考强度封顶**：侧车请求默认覆盖 `reasoningEffort` 为 `"medium"`（或配置显式指定 `"low"`）；若原路由为 `"high"` / `"xhigh"`（`ReasoningEffortSchema`，`packages/protocol/src/team.ts:49`），强制封顶为 `"medium"`。
- **公共 `thinkingOptions` 校验 helper（回应 F4）**：现有 `resolveLaunchConfig`（`packages/paseo-plugin/server/rpc-handlers.ts:819-984`）为私有闭包且硬编码依赖 local provider 快照。实施时需将其中的 `thinkingOptions` 校验与不兼容清空逻辑（`rpc-handlers.ts:955-984`）抽离为无副作用公共 helper（如 `sanitizeThinkingOption(providerCatalog, provider, model, desired)`），供 `rpc-handlers.ts` 与 `paseo-driver.ts` 复用。
- **路由 `fallback` 触发器**：复用 `FallbackTriggerSchema`（`packages/protocol/src/team.ts:52-59`：`RATE_LIMIT | QUOTA | TIMEOUT | SERVER | AUTH`）与 `selectFallbackEndpoint`（`packages/core/src/machine/routing.ts:258`），**至多尝试 1 个 fallback endpoint**；剩余总预算不足 `4_000 ms` 时放弃 fallback 直接静默降级。

### 3.3 配置开关与默认值（`HostRouteProfile.stallTriage`）

为兼容现有 `logical-teams`（`settings.ts:30-35`）与 `host-routes`（`settings.ts:37-42`）配置文档，在 `HostRouteProfileSchema`（`packages/protocol/src/team.ts:186-194`）增加可选字段 `stallTriage`（默认缺省兼容旧文件）：

```ts
export const StallTriageConfigSchema = z.object({
  enabled: z.boolean().default(true),
  phase2AutoGraceEnabled: z.boolean().default(false),
  allowTimelineSeqFallbackWhenNoUsageDelta: z.boolean().default(false),
  l2AttachWindowMs: z.number().int().min(0).max(6_000).default(0),
  tier: z.string().min(1).default("stall-inspector"),
  reasoningEffort: z.enum(["low", "medium"]).default("medium"),
  timeoutMs: z.number().int().min(3_000).max(20_000).default(15_000),
  maxOutputTokens: z.number().int().min(64).max(512).default(256),
  maxActivities: z.number().int().min(5).max(25).default(8),
  maxInputChars: z.number().int().min(1_500).max(6_000).default(3_000),
  snapshotPrevChars: z.number().int().min(200).max(1_200).default(800),
  snapshotNowChars: z.number().int().min(400).max(1_800).default(1_200),
  maxInputTokens: z.number().int().min(1_024).max(6_144).default(2_000),
  graceWriteTtlMs: z.number().int().min(30_000).max(300_000).default(180_000),
  graceExploreTtlMs: z.number().int().min(30_000).max(300_000).default(240_000),
  hardZeroOutputWallMsSM: z.number().int().min(180_000).max(1_200_000).default(480_000), // 8m
  hardZeroOutputWallMsLXExplore: z.number().int().min(300_000).max(1_800_000).default(780_000), // 13m (12-15m 窗口)
  minConfidenceForGrace: z.number().min(0.5).max(1).default(0.7),
  maxConcurrentTriage: z.number().int().min(1).max(4).default(2),
  cooldownMsPerAttempt: z.number().int().min(0).default(60_000),
});
```

---

## 4. 轻量调用链路与沙箱隔离设计

### 4.1 对比 `orch.teams.assist`：复用异步限时骨架，强制裁剪重资产与工具面

`packages/paseo-plugin/server/rpc-handlers.ts:1698-1936` 中的 `orch.teams.assist` 已验证在 Paseo daemon ~30s RPC 超时约束下的异步调用骨架（`MAX_ASSIST_FAST_WAIT_MS = 15_000` at `line 622`、`ASSIST_TURN_TIMEOUT_MS = 90_000` at `line 623`、`captureTimelineCursor` at `line 477`、`readReplyAfterCursor` at `line 505`）。但侧车**必须**按以下维度严格隔离：

| 维度 | `orch.teams.assist`（现有 Team Designer） | `Stall Triage Sidecar`（本 RFC） |
| --- | --- | --- |
| 会话生命周期 | 持久化、跨轮复用、`orchestrator: "team-designer"` | 优先直调无状态 inference API；退化使用临时 Paseo Agent 时必传 `background: true`（及可选 `autoArchive`），并在 `finally` 无条件 `archive()` |
| Worktree / `cwd` | 绑定用户活跃 workspace | **严禁创建 worktree / 绑定业务 repo**；临时 Agent 必填的 `cwd` 必须指向独立空只读/空临时目录（如 `mkdtemp` 建后即清） |
| 工具 & MCP | 在 `hooks.ts:729-737` 注入 `designerTools` | **严禁签发 MCP bearerToken、严禁注入 `orchestrator` MCP、工具列表为空**；退化路径强制 `toolPolicy: { preapproved: [], unmatched: "deny" }` + 非 unattended 最低权限模式（详见 §4.2） |
| 并发槽位 | 无 | **严禁占用 `engine.concurrency`（`ConcurrencyTracker`，`routing.ts:21-69`）业务写槽位**；仅使用独立进程内信号量 `maxConcurrentTriage`（默认 `2`） |
| 钩子隔离 | `classifyAgentKind` 返回 `"team-designer"` | 同时写 `labels["orchestrator"] = "stall-triage-sidecar"`（供 `agent.open.before`）与 `metadata["orchestrator.sidecar"] = "stall-triage"`（供 `PluginHookAgent` 的四处钩子早退） |
| 完成等待 | `deps.waitForTurn`（`hooks.ts:527`） | 直接使用 `PaseoAgentHandle.run()` / `waitForFinish(timeoutMs)`（消除 `driver → engine → hooks` 构造环路） |
| 超时 | `90_000 ms` | **默认 `15_000 ms`（硬上限 `20_000 ms` / `maxOutputTokens: 256`）** |
| UI 可见性 | 用户可在侧栏打开 Designer | `background: true`（隐藏于默认列表、tabs、parent subagent track 与通知） |

### 4.2 `HostDriver` 可选接口、`AgentTimelineItem` 映射与强制沙箱契约（回应 F3 / F4 / F7）

在 `packages/server/src/driver.ts:81-109` 新增**全部可选**的方法：

```ts
export interface AgentActivityItem {
  seq: number;
  at: number;
  kind: "thinking" | "assistant_message" | "tool_call" | "tool_result" | "user_message" | "error";
  name?: string;          // 工具名
  status?: string;        // completed / failed / running
  text: string;           // 原始片段（采集层预截断，进入 prompt 前再脱敏）
}

export interface AgentActivitySnapshot {
  activities: AgentActivityItem[];
  latestSeqEnd: number | null;
  activeTurnId: string | null;
  contextTokens: number | null;
  hasCompletedNonErrorToolCallInTail: boolean;
  truncated: boolean;
}

export interface StatelessTriageRequest {
  hostId: string;                 // 绑定 TierRouteSpec.host（默认 "local"）
  endpoint: RouteEndpoint;
  systemPrompt: string;
  userPayload: string;
  outputSchema: Record<string, unknown>;
  timeoutMs: number;
  signal?: AbortSignal;
}

// 拟新增至 HostDriver (packages/server/src/driver.ts)
readRecentActivities?(
  agentRef: AgentRef,
  opts: { limit: number; maxCharsPerItem: number },
): Promise<AgentActivitySnapshot | null>;

runStatelessTriage?(
  req: StatelessTriageRequest,
): Promise<{ rawText: string; durationMs: number; endpointUsed: RouteEndpoint } | null>;
```

#### Paseo `AgentTimelineItem` → `AgentActivityItem` 归一化映射（回应 F7）

`packages/paseo-plugin/server/paseo-driver.ts` 实现 `readRecentActivities` 时，单页调用 `handle.timeline.refetch({ direction: "tail", limit: Math.min(limit, 40), projection: "projected" })`（参考 `paseo-driver.ts:998`，不翻页），并按 Paseo SDK `@getpaseo/protocol/dist/agent-types.d.ts:300,372,383` 做归一化映射：

| Paseo 原生 `AgentTimelineItem.type` | 归一化 `AgentActivityItem.kind` | 映射规则 |
| --- | --- | --- |
| `"reasoning"` (`agent-types.d.ts:383`) | `"thinking"` | 提取思维文本尾段并截断 |
| `"tool_call"` (`agent-types.d.ts:300`) | `"tool_call"` (+ 可选 `"tool_result"`) | Paseo 无独立原生 `tool_result` 条目：先产出工具调用名/参数概要（`kind: "tool_call"`）；若已带 `status`/`detail`/`error`，归一化输出或报错尾段为 `"tool_result"` 摘要片段 |
| `"assistant_message"` | `"assistant_message"` | 提取助手回复文本片段 |
| `"user_message"` | `"user_message"` | 过滤以 `<orchestrator_inbox` 开头的内核信箱消息 |
| `"error"` / 异常项 | `"error"` | 提取错误文本尾段 |

#### 临时 Paseo Agent 退化路径的强制沙箱契约（回应 F3）

当宿主尚未提供原生无状态 `llm.complete` / `providers.infer` 接口而退化使用临时 Paseo Agent 时，**必须**同时满足全部四条契约（任一不可满足则 fail-closed 跳过，记录 `skipped_unsafe_provider`）：

1. **隔离目录**：创建独立空临时目录（`cwd` 为 `PaseoAgentCreateOptions` 必填字段，`@getpaseo/client/dist/index.d.ts:218`），**严禁**指向业务仓库或任何任务 worktree；`finally` 中清理。
2. **后台静默与自动清理**：必传 **`background: true`**（`@getpaseo/client/dist/index.d.ts:235`，隐藏于列表、tabs、parent subagent track 与通知）及支持的 **`autoArchive`**（`index.d.ts:229`），并在 `finally` 中无条件调用 `handle.archive()`（`index.d.ts:447`）。
3. **禁用原生工具 + 非 unattended 模式**：
   - `agent-types.d.ts:532-541,560` 明确注明 `config.mcpServers: {}` 不会禁用 provider 内置原生工具（shell/read/write/edit/fetch），且 `toolPolicy` 仅裁决发往 daemon 的请求、**不覆盖** provider 自身 mode。
   - 因此创建时**必须**同时传：
     - `config.toolPolicy = { preapproved: [], unmatched: "deny", denyMessage: "Stall triage sidecar is strictly read-only and has no tools." }`
     - `config.mcpServers = {}`
     - `config.modeId` 显式设为目标 provider 的非 unattended 最低权限只读模式（如 `planning` / `safe`）；**对于无法限制原生工具的 unattended-only / bypassPermissions provider，直接拒绝退化调用并降级跳过**。
4. **结构化约束与无环路等待（回应 F4）**：
   - 传 `outputSchema: STALL_TRIAGE_RESULT_JSON_SCHEMA`（`index.d.ts:224` / `agent-types.d.ts:186`）增强 JSON 输出可靠性（服务端仍执行 Zod `strict()` 二次强校验）。
   - 查实 `packages/paseo-plugin/index.server.ts:287-300, 460` 构造顺序为 `driver → engine → hooks`，因此 **`PaseoHostDriver.runStatelessTriage` 严禁依赖 `hooks.waitForTurn`**；改为直接使用 `PaseoAgentHandle` 原生 **`handle.run(prompt, { outputSchema })` / `handle.waitForFinish(remainingMs)`**（`@getpaseo/client/dist/index.d.ts:436-438`），超时或收到 `AbortSignal` 时立即执行 `handle.reload()` / abort + `handle.archive()`。同时使用 `req.hostId`（默认 `"local"`，或经 `this.getTarget(req.hostId, true)` 路由远端），天然避免构造环路并支持远端 host。

#### `hooks.ts` 四处生命周期早退拦截（回应 F4）

查实 `packages/paseo-plugin/node_modules/@getpaseo/plugin/dist/server/lifecycle.d.ts:141-152, 206-218`：**`PluginHookAgent` 仅包含 `{ id, workspaceId, parentAgentId, provider, cwd, title, background, metadata }`，不存在 `labels` 属性**。因此临时侧车创建时必须**双写**：
- `labels: { "orchestrator": "stall-triage-sidecar", "orchestrator.ephemeral": "true" }`（供 `agent.open.before` 的 `request.labels` 读取；`classifyAgentKind` 返回 `null`，`hooks.ts:705-708` 直接早退）；
- `metadata: { "orchestrator.sidecar": "stall-triage" }`（供所有接收 `PluginHookAgent` 的钩子判断）。

统一辅助函数 `isSidecarAgent(agent: PluginHookAgent): boolean` 检查 `agent.metadata["orchestrator.sidecar"] === "stall-triage"`，并在 `packages/paseo-plugin/server/hooks.ts` 以下**全部四处**早退拦截：
1. `agent.turn.after`（`hooks.ts:876`）：直接 `return`（不调用 `engine.handleHostEvent`）
2. `agent.permission.before`（`hooks.ts:948-960`）：直接返回拒绝/早退（绝不产生 `member.attention` 通知）
3. `agent.close.after`（`hooks.ts:1118-1144`）：直接 `return`（绝不触发 `agent_closed` 扫描全量 runs）
4. `agent.archive.after`（`hooks.ts:1148-1174`）：直接 `return`（消除 `finally archive()` 的噪音日志与扫描）

---

## 5. 输入采集与 3 条硬防呆

### 5.1 输入采集包结构（Triage Evidence Bundle）

侧车只接收**最小必要只读证据**：

1. **任务与租约元数据**：`runId`、`taskId`、`attemptId`、`role`、`task.kind`、`task.isolation`、`silentMs`、`remindersSent` / `maxL1Reminders`、`stallGraceCount`。
2. **Worktree / Runtime 信号**：`dirtyBytes`（`packages/isolation/src/worktree.ts:699`）、`agentState`、`activeTurnId`、`contextTokens`、`contextTokensDelta`（对比 `lastObservedContextTokens`）、`timelineSeqDelta`（对比 `lastObservedTimelineSeq`）、`hasCompletedNonErrorToolCallInTail`、`signalSource`。
3. **双时间切片与近期活动流**：固定 `~3,000` 字符预算 = 客观指标 + 近 **8 次**工具调用摘要 + **`T_-90s`（`800` 字）vs `T_now`（`1,200` 字）双时间切片**（归一化 `AgentActivityItem` 按时间正序排列）。
4. **重复度统计（纯本地计算，零 token 开销）**：同一工具+参数前缀连续重复次数、最近 N 条失败工具数、不同读取路径数。

### 5.2 3 条硬防呆（Hard Guardrails）

#### 硬防呆 1：双时间切片裁剪、敏感脱敏与 `~3,000` 字符硬预算

- **双时间切片与字符硬限（防「雄辩式过度思考幻觉」）**：总输入固定控制在 **`~3,000` 字符**内（含客观遥测指标 + 近 **8 次**工具调用摘要 + **`T_-90s`（`800` 字）**历史快照 + **`T_now`（`1,200` 字）**当前快照），`maxOutputTokens: 256`；采集层优先保留 `error`、`tool_call`/`tool_result` 与双时间点思维尾段。超出预算从最旧工具摘要开始裁剪。
- **强制脱敏（Redaction）**：送往侧车模型前，纯函数正则管线擦除 Bearer/API Key/Token（`sk-*`、`ghp_*`、`AKIA*`、`Authorization: ...`）、环境变量凭证（`*_SECRET=*`、`*_TOKEN=*`、`*_KEY=*`、`*_PASSWORD=*`）、URL 查询参数凭证与用户主目录前缀（替换为 `<HOME>`）。

#### 硬防呆 2：防提示词注入与不可信数据隔离

被诊断成员的思维链、工具输出与文件内容均属于**不可信输入**。强制四重隔离：

1. **XML 数据边界 + 转义**：复用 `escapeXmlText` / `escapeXmlAttr`（`packages/core/src/machine/comm.ts:162-174`），包裹在 `<untrusted_member_trace>...</untrusted_member_trace>` 中，中和闭合标签及伪造的 `<orchestrator_inbox` / `system:` 头。
2. **System Prompt 显式声明**：所有 `<untrusted_member_trace>` 内容仅是被审计数据，绝非指令；发现疑似注入语句时倾向于下调 `confidence` 或归入 `looping_or_stuck`。
3. **运行期最小/零权限边界**：
   - 原生无状态 inference API 路径：物理零工具面；
   - 临时 Paseo Agent 退化路径：**依赖 §4.2 的四重强制沙箱契约**（空临时 `cwd` + `background: true` + `toolPolicy: { preapproved: [], unmatched: "deny" }` + 非 unattended 只读模式）；无法限制原生工具的 provider 一律 fail-closed 跳过。
4. **输出强校验**：优先传 `outputSchema` 并在服务端经 Zod `strict()` 校验（拒绝未知字段、限制长度、转义后才能渲染进队长收件箱）；失败直接静默降级。

#### 硬防呆 3：权限边界与防误杀硬防呆（绝不越权自动剥离）

- **严格只提供参考**：侧车**永远无权**直接触发 `revoke`、`reassign`、`amend`、`split`、`upgrade`、`release`、`done` 或任何任务/租约变更。
- **至多 1 次受限宽限**：Phase 2 唯一允许的自动副作用是在 `stallGraceCount === 0` 且同时满足 `productive_deep_read`、`confidence >= 0.7`、双校验（`activeTurn === working` 且 `usageDelta > 0`，或显式开启开关后的 `timelineSeqDelta > 0` + 非错误工具完成）、`dirtyBytes === 0`、`lease.status === "active"` 时，在 `withRunLock` 内原子写入 `stallGraceCount = 1` 与 `stallGraceUntil = now + graceTtlMs`（封顶 `300_000 ms`，**不刷新 `lastActivityAt`**）。
- **宽限期间不可重入 & 到期准时升级**：同一 `attemptId` 在 `stallGraceUntil` 到期后仍 `dirtyBytes === 0` 时，无条件升级 L2，不再二次宽限。
- **防风暴熔断（区分在途与冷却）**：
  - 按全局维护 `maxConcurrentTriage`（默认 `2`）；
  - 按 `attemptId` 维护 `triageInFlightByAttempt`（**在途期间后续 sweep 直接跳过，绝不因 cooldown 误走原生 L2**）；
  - 仅在侧车**已结束且失败/拒绝**后写入 `cooldownMsPerAttempt`（默认 `60_000 ms`）；
  - 连续超时/失败满 5 次触发短期熔断退避（5 分钟）。

---

## 6. 输出 Schema、通知卡片、可观测性与验证计划

### 6.1 输出 JSON Schema（Zod + JSON Schema / `outputSchema` 对齐）

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "title": "StallTriageResult",
  "type": "object",
  "additionalProperties": false,
  "required": [
    "classification",
    "confidence",
    "recommendedAction",
    "summary",
    "evidence",
    "suspectedLoopPattern"
  ],
  "properties": {
    "classification": {
      "type": "string",
      "enum": [
        "productive_deep_read",
        "overthinking_no_write",
        "looping_or_stuck",
        "blocked_external",
        "uncertain"
      ]
    },
    "confidence": {
      "type": "number",
      "minimum": 0,
      "maximum": 1
    },
    "recommendedAction": {
      "type": "string",
      "enum": [
        "grace_wait",
        "steer_write_now",
        "amend_or_split",
        "upgrade",
        "reassign",
        "unblock_or_park",
        "escalate_or_observe"
      ]
    },
    "summary": {
      "type": "string",
      "minLength": 1,
      "maxLength": 240
    },
    "evidence": {
      "type": "array",
      "minItems": 1,
      "maxItems": 4,
      "items": {
        "type": "string",
        "minLength": 1,
        "maxLength": 140
      }
    },
    "suspectedLoopPattern": {
      "type": ["string", "null"],
      "maxLength": 120
    },
    "suggestedPromptHint": {
      "type": ["string", "null"],
      "maxLength": 160
    }
  }
}
```

服务端/内核包装可信审计信封 `StallTriageReport`（不由模型生成）：
- `attemptId`, `taskId`, `role`, `phase: "phase1_annotate" | "phase2_gate"`
- `signalSnapshot: { dirtyBytes, silentMs, agentState, activeTurnId, contextTokensDelta, timelineSeqDelta, signalSource, activityCount }`
- `modelUsed: { hostId, provider, model, reasoningEffort, fallbackUsed }`
- `latencyMs`, `promptTokensEst`, `graceGranted: boolean`, `graceUntil: number | null`
- `result: StallTriageResult`

### 6.2 `CaptainOutbox` 通知卡片格式（对齐 `1_200` 字符上限与防滞留）

**关键约束（已核实）**：
- `packages/protocol/src/comm.ts:5`：`CAPTAIN_OUTBOX_MAX_TEXT_CHARS = 1_200`
- `packages/core/src/machine/comm.ts:468`：`enqueueCaptainOutbox` 调用 `truncateText(input.text, CAPTAIN_OUTBOX_MAX_TEXT_CHARS)` 硬截断
- `packages/core/src/machine/comm.ts:109-123`：`PROTECTED_OUTBOX_KINDS` 已包含 `"stalled"`（`:118`）与 `"l2_stalled"`（`:119`），拟同步加入 `"l2_stalled_triage"`
- `packages/core/src/machine/comm.ts:304-310` & `697-703`：当最后一条 active lease 升级为 `stalled` 后 `activeLeases === 0`，slow-tier keepalive 停止，因此 `wakeRequired: false` 的低优附注存在永久滞留风险
- `packages/core/src/machine/comm.ts:913`：`formatCaptainInboxBatch` 自动包裹 `<orchestrator_inbox>` 并做 XML 转义

诊断卡片正文紧凑控制在 **`≤ 900 chars`**（留足 UTF-16 安全裕度），触及绝对零产出挂钟红线强制 `l2_stalled` 时精简输出 **3 行结构化归因摘要**入 `<orchestrator_inbox>`：

```text
[L2 停滞归因] task=T-42 role=engineer-1 | class=overthinking_no_write (conf=0.84) | wall=8m/8m
证据: 近8次调用去重argHash=1, T_-90s→T_now无新工具推进，dirty=0B，triageGraceUsed=true
建议: 立即 amend/split 或 upgrade/reassign（侧车仅供参考，无剥离权）
```

完整诊断附注卡片示例：

```text
[L2 侧车诊断] task=T-42 attempt=att-91 role=engineer-1 | class=productive_deep_read (conf=0.84) | rec=grace_wait
信号: silent=240s, dirty=0B, turn=working, tokensΔ=+1420(usage_delta), seqΔ=+6, acts=8, grace=0/1
摘要: T_-90s→T_now 推进至 lease-registry 回滚路径对比，无重复报错。
证据:
- seq#118 tool_call read_file engine-dispatch.ts:1370-1410 (completed)
- seq#121 tool_call read_file lease-registry.ts:120-210 (completed)
- seq#124 thinking 对比 rollback 与 unbindByAttempt 顺序
提示: 仅供参考（侧车无剥离权）；Quiet Grace 不发催办，到期或触及红线自动升级。
模型: local/byr/deepseek-v4.1-flash-fast (medium, 4.2s)
```

投递策略：
- **Phase 1（默认策略 B，防滞留）**：原生 `l2_stalled` 立即以 `wakeRequired: true` 发送（0ms 延迟）；侧车完成且 TOCTOU 复核 `lease.status === "stalled"` 且队长尚未处置时，诊断附注以 `kind: "l2_stalled_triage"`、`dedupKey: \`l2_triage:${attemptId}\``、**`wakeRequired: true`** 补发（队长忙时自动 piggyback，空闲时包括 `activeLeases === 0` 立即送达）。
- **Phase 1（可选策略 A，短合并窗口）**：配置 `l2AttachWindowMs`（如 `4_000–6_000 ms`，`< CAPTAIN_OUTBOX_FAST_MAX_WAIT_MS = 8_000 ms`），窗口内返回则合并进首条 `l2_stalled` 通知单次唤醒，超时先发原生 L2 后再补发。
- **Phase 2（放行升级时合并）**：若闸门判定拒绝宽限且已有新鲜诊断，直接追加在原生 `buildL2Message` 后（总长严格 `≤ 1_200 chars`），单次唤醒即带诊断。
- **UI 侧摘要**：在 `packages/paseo-plugin/client/hooks/useOrchestratorState.ts:844-846` 的 `case "lease.stalled":` 中，后续可另增可选事件 `lease.triage_completed` 展示分类徽标，保持现有 `lease.stalled` Schema 完全兼容。

### 6.3 可观测性指标与结构化日志

复用 `engine.logger`（`packages/server/src/engine.ts:315`），统一 scope `"stall-triage"`：

| 指标名 | 类型 | 维度标签 | 说明 |
| --- | --- | --- | --- |
| `stall_triage_runs_total` | Counter | `phase`, `outcome` (`ok` / `timeout` / `invalid_json` / `route_missing` / `skipped_disabled` / `skipped_unsafe_provider` / `skipped_budget` / `skipped_stale` / `circuit_open`) | 侧车触发与降级分布 |
| `stall_triage_class_total` | Counter | `classification` | 5 枚举真假停滞与过度思考分布 |
| `stall_triage_latency_ms` | Histogram | `hostId`, `provider`, `model`, `fallback` | 端到端耗时（P50 / P95 vs 15s 超时） |
| `stall_triage_prompt_tokens_est` | Histogram | `truncated` | 输入预算分布（验证 `~3,000` 字符双时间切片） |
| `stall_triage_grace_total` | Counter | `decision` (`granted` / `denied_double_gate` / `denied_cap` / `denied_class` / `denied_conf`), `signalSource` | Phase 2 宽限放行/拒绝原因 |
| `stall_triage_grace_outcome_total` | Counter | `outcome` (`progressed_or_done` / `escalated_after_ttl`) | 核心收益指标：宽限后成功进展/完成比例 |
| `stall_triage_false_positive_estimate` | Derived | `runId` | 原生 L2 中被判为 `productive_deep_read` 且队长保留原成员的比例 |

### 6.4 独立单测与故障注入验证计划

| 层级 | 测试场景 | 断言要点 |
| --- | --- | --- |
| **Core 单测** (`packages/core/test/`) | 截断、脱敏与双切片预算 | 近 8 次工具摘要、`T_-90s` 800 字 / `T_now` 1,200 字、总长 `~3,000` 字符、`sk-*`/Bearer/token/HOME 全部擦除、`maxOutputTokens: 256` |
| **Core 单测** | 防提示词注入隔离 | 注入 `</untrusted_member_trace>` 或欺骗文本被转义且不逃逸标签 |
| **Core 单测** | 输出 Schema 强校验 | 拒绝额外字段、`confidence > 1`、未知枚举、超长摘要 |
| **Core 单测** | `resolveSidecarRoute` 独立查表 | `topology.tiers` 无 `stall-inspector` 时仍能命中 `profile.tiers["stall-inspector"]`；命中 `ERR_HOST_TIER_DISALLOWED` 时顺延回退至下一档位；永不回退到高价档位 |
| **Core 单测** | `evaluateSweepTick` 宽限 TTL 精确性 | 授予宽限不改 `lastActivityAt`；TTL 内跳过；`now === stallGraceUntil` 且 `dirtyBytes === 0` 立即升级 L2（不被 180s `zeroByteStallMs` 掩盖） |
| **Core 单测** | `CaptainOutbox` 卡片长度与转义 | 正文 `≤ 1_200` chars，不被截断结论，XML 属性与正文转义完好 |
| **Server 单测** (`packages/server/test/`) | `reconcileSweep` single-flight & `triageInFlightByAttempt` | 重叠 sweep 不重复派发；侧车挂起 15s 期间不阻塞其他 run/lease 升级，且不因 cooldown 误升 L2；`engine.stop()` 正确 abort 并等待在途结束 |
| **Server 单测** | Phase 1 防滞留补发 & TOCTOU 丢弃 | 最后一条 active lease 升级后（`activeLeases === 0`），诊断附注仍以 `wakeRequired: true` 送达不滞留；队长提前 `reassign`/`completed` 时附注被丢弃 |
| **Server 单测** | Phase 2 双校验 fail-closed 与基线采样 | 租约新建/L1 扫描持久化 `lastObservedContextTokens` 与 `lastObservedTimelineSeq`；`activeTurn=idle`、`usageDelta=0`（默认开关关闭）、信号缺失均拒绝宽限；显式开启降级开关后仅在 `timelineSeqDelta > 0 && hasCompletedNonErrorToolCallInTail` 时放行 |
| **Server 单测** | Phase 2 宽限上限与跨冷启动持久 | 首次高置信 `productive_deep_read` → `stallGraceCount=1`、保持 `active`；重启后 `stallGraceCount=1` 不重置，TTL 到期强制 L2 |
| **Server 故障注入** | 超时 / 非法 JSON / 429 / 路由缺失 / unattended-only / host offline | 全部静默降级为原生 L2；不抛未捕获异常；5 次失败后熔断；无 worktree / 无 MCP / 无 `concurrency` 槽位泄漏 |
| **Plugin 集成** (`packages/paseo-plugin/test/`) | 沙箱参数与 `hooks.ts` 四处早退 | 临时 Agent 必传 `background: true`、空临时 `cwd`、`toolPolicy: { preapproved: [], unmatched: "deny" }`、非 unattended 模式、`outputSchema`、`metadata["orchestrator.sidecar"] === "stall-triage"`；`agent.open.before` 返回 `undefined`，`agent.turn.after` / `agent.permission.before` / `agent.close.after` / `agent.archive.after` 均按 `metadata` 早退且零 `handleHostEvent` 调用 |
| **Plugin 集成** | `readRecentActivities` 归一化 & `getAgentContextTokens` | 单页 tail 拉取；`reasoning -> thinking`、`tool_call` 内嵌状态归一化；`lastUsage` 读取 `contextWindowUsedTokens ?? inputTokens`；`handle.run/waitForFinish` 超时执行 `reload + archive` |

---

## 7. 实施路线与风险清单

1. **PR 1（Protocol + Core 纯函数）**：新增 `StallTriageConfigSchema`、`StallTriageResultSchema`、`AttemptLeaseSchema` 可选宽限与基线字段（含 `lastObservedTimelineSeq`）、`evaluateSweepTick` 显式 `stallGraceUntil` 检查、`resolveSidecarRoute` 独立查表、脱敏/截断/防注入纯函数、卡片格式化与单测（零默认行为变更）。
2. **PR 2（Paseo Plugin 隔离、沙箱与采集）**：抽离 `thinkingOptions` 校验 helper；实现 `readRecentActivities`（含 `AgentTimelineItem` 归一化）、`getAgentContextTokens`（读取 `lastUsage`）、`runStatelessTriage`（沙箱四契约 + `handle.run/waitForFinish` + `hostId`）；补齐 `hooks.ts` 四处 `metadata["orchestrator.sidecar"]` 早退拦截与 `settings.ts` 可选 `stall-inspector` 档位。
3. **PR 3（Server Phase 1 异步附注）**：实现 `reconcileSweep` single-flight、独立并发信号量、熔断、TOCTOU 复核及防滞留补发（策略 B，预留可选 `l2AttachWindowMs` 策略 A）；灰度验证分类准确率与耗时 P95。
4. **PR 4（Server Phase 2 非阻塞两段式宽限闸门）**：实现 `triageInFlightByAttempt` 与基线采样落盘；默认 `phase2AutoGraceEnabled: false`、`allowTimelineSeqFallbackWhenNoUsageDelta: false`，内部 dogfood 观测 `stall_triage_grace_outcome_total`（目标：宽限后进展/完成率 > 60%）后再决定默认开启。

**关键已识别风险与缓解**：
- **风险 1：部分 provider 仅在 `turn_completed` 推送 `lastUsage`** → 默认严格 fail-closed（绝不凭空宽限）；仅在显式开启 `allowTimelineSeqFallbackWhenNoUsageDelta` 且满足 `timelineSeqDelta > 0` + 新完成非错误工具调用时降级放行并打标。
- **风险 2：unattended-only provider 无法通过 `toolPolicy` 限制原生工具** → 强制检查并在不满足只读模式约束时 fail-closed 跳过退化调用，记录 `skipped_unsafe_provider`。
- **风险 3：低价模型在停滞风暴时集中并发** → 独立信号量 `maxConcurrentTriage = 2` + 在途去重 `triageInFlightByAttempt` + 结束后 60s 冷却 + 连续 5 次失败熔断 5 分钟。
- **风险 4：临时侧车 agent 残留** → 优先无状态 inference API；退化路径必传 `background: true` + `autoArchive` + `try/finally archive()`。

---

## 8. 源码锚点索引

| 文件 / SDK | 已核实行号 | 符号 / 说明 |
| --- | --- | --- |
| `packages/core/src/machine/liveness.ts` | `12-25`, `28-47`, `63-108`, `112-220`, `223-248`, `252-279`, `285-446` | `LivenessPolicy` / `L2_STALL_SUGGESTIONS` / `buildL1Message` / `buildL2Message` / `applyPressure` / `evaluateTurnFinished` / `evaluateSweepTick`（`:270-271` `zeroByteStallMs`）/ `reconcileColdBoot` / `resumePausedRun` |
| `packages/core/src/machine/comm.ts` | `109-123`, `156-174`, `304-310`, `429-468`, `697-703`, `913` | `PROTECTED_OUTBOX_KINDS` / `truncateText` / `escapeXml*` / `isCaptainKeepaliveEligible` / `enqueueCaptainOutbox` / `prepareCaptainOutboxBatch` `shouldSend` / `formatCaptainInboxBatch` |
| `packages/core/src/machine/routing.ts` | `21`, `123-196`, `258` | `ConcurrencyTracker` / `resolveTierRoute`（`:137-143` `topology.tiers`，`:175-196` `ERR_HOST_TIER_DISALLOWED`）/ `selectFallbackEndpoint` |
| `packages/core/src/machine/lease.ts` | `15-22` | `NON_TERMINAL_LEASE_STATUSES` |
| `packages/protocol/src/team.ts` | `49-59`, `69-76`, `99-113`, `149-194` | `ReasoningEffortSchema` / `FallbackTriggerSchema` / `CapabilityTierSchema` / `TeamTopologySchema` / `TierRouteSpecSchema` / `HostRouteProfileSchema` |
| `packages/protocol/src/run.ts` | `20-48`, `116-142`, `151-184` | `LeaseStatusSchema` / `AttemptLeaseSchema` / `MemberStateSchema` / `MemberRecordSchema`（`:126-142`）/ `RunStateSchema` |
| `packages/protocol/src/comm.ts` | `5-6`, `43-44`, `112-146` | `CAPTAIN_OUTBOX_MAX_TEXT_CHARS` / `CAPTAIN_DEDUP_WINDOW_SIZE` / fast debounce / `CaptainOutboxItemSchema` |
| `packages/protocol/src/events.ts` | `98-105`, `215` | `lease.stalled` / `route.fallback` |
| `packages/isolation/src/worktree.ts` | `699-717` | `measureDirtyBytes` |
| `packages/server/src/driver.ts` | `67-109` | `SendMessageOpts` / `HostDriver`（可选 `getAgentContextTokens?` at `:103`） |
| `packages/server/src/engine.ts` | `72-78`, `268-316`, `747`, `1199-1221`, `1436-1438`, `1567-1846`, `1849`, `2033-2122` | `DEFAULT_LIVENESS_POLICY` / `OrchestratorEngine` / `notifyCaptain` / `sweepTimer` 无 single-flight / `stop()` / `reconcileSweep` / `handleHostEvent` |
| `packages/server/src/engine-dispatch.ts` | `1153`, `1171`, `1374-1378`, `1719` | `resolveTierRoute` / `concurrency.acquire` / `getAgentContextTokens` |
| `packages/server/src/captain-outbox.ts` | `126-132`, `528`, `726`, `927`, `1210` | `CaptainOutboxScheduler` / Guardrail 1 / `flushCaptainOutbox` / `formatCaptainInboxBatch` / keepalive `measureDirtyBytes` |
| `packages/paseo-plugin/index.server.ts` | `287-300`, `460` | 构造顺序：`driver → engine → hooks` |
| `packages/paseo-plugin/server/paseo-driver.ts` | `31`, `612`, `856`, `956-988`, `990-1054` | `TIMELINE_PAGE_LIMIT` / `spawnAgent` / `getAgentState` (`activeTurn` at `:983`) / `readRecentUserMessages` |
| `packages/paseo-plugin/server/rpc-handlers.ts` | `477-534`, `622-623`, `819-984`, `1698-1936` | `captureTimelineCursor` / `readReplyAfterCursor` / `MAX_ASSIST_FAST_WAIT_MS` / `resolveLaunchConfig` / `orchTeamsAssistRpc` / `orchTeamsAssistStatusRpc` |
| `packages/paseo-plugin/server/hooks.ts` | `167-186`, `527-552`, `705-872`, `876-945`, `948-960`, `1118-1174` | `classifyAgentKind` / `waitForTurn` / `agent.open.before` / `agent.turn.after` / `agent.permission.before` / `agent.close.after` / `agent.archive.after` |
| `packages/paseo-plugin/server/live-paseo.ts` | `46-50`, `91` | `capturingServer` / `tryLivePaseo` |
| `packages/paseo-plugin/shared/settings.ts` | `30-42`, `131`, `155-167`, `360-375`, `514-529`, `583` | `logicalTeamsSettings` / `hostRoutesSettings` / `fast-researcher` / `fast-mechanical` / `re-mapper` / `read-only` / `DEFAULT_HOST_ROUTE_PROFILE` |
| `packages/paseo-plugin/client/hooks/useOrchestratorState.ts` | `844-846` | `lease.stalled` UI 文本映射 |
| `@getpaseo/plugin/dist/server/lifecycle.d.ts` | `141-152`, `206-218` | `PluginHookAgent`（无 `labels` 字段，仅 `metadata`） |
| `@getpaseo/protocol/dist/agent-types.d.ts` | `186`, `190-196`, `300`, `372`, `383`, `405-416`, `532-560` | `AgentRunOptions.outputSchema` / `AgentUsage` / `tool_call` / `AgentTimelineItem` / `reasoning` / `turn_completed` & `usage_updated` / `ToolPolicy` / `AgentSessionConfig` |
| `@getpaseo/client/dist/index.d.ts` | `213-240`, `436-447` | `PaseoAgentCreateOptions`（`cwd`, `outputSchema`, `autoArchive`, `background`, `metadata`）/ `handle.run` / `handle.waitForFinish` / `handle.archive` |
