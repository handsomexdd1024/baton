# Baton 设计思路与架构演进录

> 从“共享目录多 Agent 群聊”到“双平面零信任契约与原位交棒内核”的完整工程推演。

---

## 一、起点：真实重型系统工程暴露的五大结构性痛点

Baton 的所有核心机制，都直接对应着我们在多轮复杂系统开发（`qemu-system-gpt-dev` 全系统模拟器移植、`rust-kv-demo` 存储引擎、`kvirt` 虚拟化桌面端，以及 Baton 自身的跨端自举重构）中亲历的真实故障模式：

### 1. 大文件引发小模型“过度思考”与 0 落盘死锁
在并行编码实战中，高性价比主力模型（如开启高思考档位的 `deepseek-v4.1-flash`）一旦接手超过 350–400 行（25–80+ KB）的大文件任务，极易试图在单轮内部思维链（CoT）中一次性推演完整千行代码再调写盘工具，导致长达 40–80 分钟 0 字节落盘；反之，只要把切片严格控制在 **单一职责、1–2 个文件、≤350–400 行**，或及时注入“停止全文件脑推、立即分段增量落盘”的催办提醒，它们就能展现出极高的并发吞吐性价比。

### 2. 前置拍脑袋建全图导致切片体积全面失控
早期在架构契约与公共类型桩尚未落盘时，如果让主控 Agent 在开局一次性把所有实现任务全部拆好，写者在施工期会发现大量隐式耦合被迫塞进同一个文件，最终导致每个切片都膨胀到上千行。这确立了 Baton 在 L3 工程模式下的 **两阶段动态建图铁律**：
- **阶段一（探索 + 契约预拆 + 极简骨架 Gate）**：先由 `architect` 冻结接口并将预计超 400 行的模块在**文件级别**预拆为互斥子文件，再由唯一单路 `lead-engineer` 落地极简可编译骨架；
- **阶段二（量化动态建图 + 物理隔离并发）**：骨架合入集成分支后，Captain 再按持久化的切片清单动态注入 `contract` 编码 DAG。

### 3. “双主程”诱发任务向高阶模型坍缩
当我们尝试在团队中配置两个高阶主程（`lead-engineer`）时，主控模型会产生明显的路径依赖——把本该并发扇出给轻量工程师的常规切片全部堆给主程串行执行，既打满旗舰配额又丧失并发度。因此，Baton 在拓扑层引入了 **`singleton: true` 单例锚点**与 **`upgradeTiers` 按需职责升档链**：常态下仅设 1 名主程负责骨架与深水区，常规切片强制扇出给多路 `fast-coder`，仅在具体切片受阻时才原地升档攻坚。

### 4. 网状黑板广播引发 $O(N^2)$ 上下文与缓存灾难
多智能体框架常见的“全员共享聊天室 / 多频道广播黑板”在超过 5 个角色后就会急剧恶化：每条进度更新都被塞进所有成员的上下文中，不仅迅速冲淡写者的代码注意力，更会频繁打断上游大模型的 **Prefix Cache（前缀缓存）**，让单轮首字延迟（TTFT）与 Token 成本成倍飙升。

### 5. “口头交卷”与共享工作区踩踏
没有物理隔离的多写者共享同一个 Git 工作树时，A 成员跑测试时的未提交改动会直接炸毁 B 成员的编译；而仅靠检查成员返回的文本总结非空（或让成员自填修改文件列表）来判定完工，经常出现“看板一片全绿，实际主干无法编译，甚至偷偷改动了范围外配置或 `.env` 密钥”的假阳性交付。

---

## 二、灵感源泉：两套前代方案的对撞与正反合

在动手从零编写 Baton 之前，我们深度使用并剖析了两套极具代表性的前代多智能体插件，Baton 的**双平面（Dual-Plane）基因**正是对这两套范式的扬弃与融合：

| 架构维度 | 灵感源 A：DSH `agent-teams` | 灵感源 B：Paseo `paseo-ensemble` | Baton v1.0.0 的正反合突破 |
| :--- | :--- | :--- | :--- |
| **核心哲学** | 零信任合同 + 租约 + 中央 DAG 调度 | 多模式分流 + 共享黑板 + 语义候选模型池 | **L0–L3 渐进协作阶梯 × 零信任物理隔离取证内核** |
| **启动成本与弹性** | 单一重型 DAG 仪式，查个小 Bug 也要走全套建队流程 | 支持轻量 `delegation`，但首跑模式会锁死整场会话 | **`MODE_POLICY_TABLE` 驱动同会话安全升降档**；L1 零简报零 Worktree 秒级直出 |
| **团队与模型解耦** | 静态成员表绑定具体模型，支持 `effort` / `fallback` | 语义化候选池 + 动态建岗，但丢失 `effort` / `fallback` 且绑死本机模型名 | **Plane A 逻辑 `CapabilityTier`（含 `upgradeTiers`）× Plane B 主机路由（含错误码 `fallback`）** |
| **状态握手与防错结** | `claim` + `update(in_progress)` 两步无门禁握手，小模型 60% 漏标状态 | 无显式租约，依赖派发时间戳启发式防错结 | **一步原子入 `doing` 签发 `(attemptId, leaseEpoch)`**，支持 `park`/`unpark` 原位依赖暂挂 |
| **并发写隔离** | 共享目录 + 提交期路径字符串比对 | 共享目录 + 软认领（无法动态修订任务范围） | **血缘级 `git worktree` 物理隔离 + 单调回滚锚点 + 串行 `MergeQueue`** |
| **验收与审查真实性** | 校验成员自报字段，控制面不亲自实跑命令 | 仅校验 `result` 非空 + 全局多轮互评 | **`KernelVerifier` 控制面亲自抓 `git -z` diff、扫秘密路径、实跑命令 + `reviewQuorum` 异构双审** |
| **人机交互界面** | 偏底层工具流 | 早期演化出 5 个分散面板 + 4 子标签工作区深编辑，移动端极难操作 | **5 合 1 统一编排指挥舱（`OrchestratorPanel`）+ 置顶唯一 `NextActionBanner` + `InboxCard` 折叠卡** |

---

## 三、五大核心架构设计详解

### 3.1 Plane A × Plane B 双平面解耦与运行期快照冻结
Baton 将**“需要什么样的工程组织（Plane A）”**与**“在哪些机器上用哪些模型和隔离环境跑（Plane B）”**彻底拆开：
- **Plane A（`@baton/protocol` + `@baton/core`）** 是纯确定性状态机，零 `node:` 依赖、零宿主 SDK 耦合。团队模板（如 14 档位的 `mixed-team`）可以放进仓库 `.baton/teams/` 随 Git 跨机器共享。
- **Plane B（`@baton/isolation` + `@baton/server` + `@baton/paseo-plugin`）** 负责将抽象能力档位映射到本机或远端 Windows 节点的 Provider、模型思考档位、传输错误码 `fallback` 链以及物理 Git Worktree。
- **运行期快照隔离**：每当 Run 创建时，当时的生效团队拓扑会被深拷贝冻结进 `RunState.teamTopology`——即使你在运行中途去全局 `TeamsScreen` 调整了模板，也不会导致在途 Run 发生状态撕裂。

### 3.2 星型微批收件箱（`CaptainOutbox`）与前缀缓存经济学
为了同时达成 **“低延迟事件响应”**、**“高注意力信噪比”** 与 **“跨厂商 95%+ Prefix Cache 命中率”** 三个看似矛盾的目标，Baton 彻底废除了网状广播黑板，改为 **星型控制流（`CaptainOutbox`）+ 拉取式数据流（`SharedNotes`）**：

1. **只传指针，不传长文**：调研报告与接口契约一律写入 `SharedNotes`（单篇上限 32 KB），成员向 Captain 汇报时仅回传轻量的 `note:<key>` 指针，下游写者按需拉取，将通信复杂度从 $O(N^2)$ 严格降为 $O(N)$。
2. **三段式封顶动态配额**：根据当前未退役活跃成员数 $N$，动态计算单批投递条数、提前冲刷水位与总缓冲容量：
   $$\text{Limit}(N) = \min\Big(M_{\max},\ \max\big(C,\ \lceil k \cdot N \rceil\big)\Big)$$
   - **单次投递上限 `maxBatchSize`**（$C=6,\ k=1.5,\ M_{\max}=20$）：防止大规模并发交卷时单轮灌入超过 20 条事件导致 Captain 漏调工具；溢出条目保留队列并附带 `<inbox_overflow>` 提示，在 Captain 紧接着调用的第一个 `orch_*` 工具返回值中自动顺风车捎走。
   - **提前冲刷水位 `earlyFlushWatermark`**（$C=4,\ k=0.75,\ M_{\max}=12$）：大半数并发成员交卷即刻成批唤醒，无需死等慢任务。
   - **缓冲总上限 `maxBufferCapacity`**（$C=24,\ k=4.0,\ M_{\max}=120$）：触顶时先按 `(taskId, fromRole, kind)` 同源折叠普通进度，并绝对保护状态跃迁与阻塞事件（`task_done`、`review_verdict`、`plan_submitted`、`merge_conflict`、`blocker` 等）零丢弃。
3. **顺风车搭车 + 快慢双档定时保活**：
   - **忙碌期顺风车（`0ms`）**：Captain 正在执行回合时暂停主动推送，积压消息直接附在任意 `orch_*` 工具返回尾部零额外回合排空；
   - **快档微批防抖（`2s` 防抖 / `8s` 封顶 + `5s` 纯内存看门狗）**：聚合瞬时并发完工事件，杜绝毫秒级连环唤醒与竞态漏单；
   - **慢档 Prefix Cache 保活（距上轮开始 `210s` / 距上轮结束 `180s`）**：精准卡在主流大模型（如 Anthropic / 第三方托管网关）最短 **5 分钟（300s）** 缓存过期窗口之前，在后台仍有 `doing` 租约且非等待人工确认时，发送 `action_required="false"` 的极简进度心跳（Captain 仅静默回复 `ACK`），用几十个输出 Token 保住数万 Token 历史前缀免于冷重算。
   - **智能降噪抑制**：自动抑制 Captain 同步工具自回声（`suppressSelfEcho`），并在多切片流水线连续过审合入中途自动缓冲 `merge_succeeded` 事件，避免割裂 Captain 决策回合。

### 3.3 血缘级 Worktree 原位交棒（Lineage-Based Worktree Handoff）
在传统编排器中，如果每个子任务或每次重试都新建一个独立 Worktree，一旦任务在独立审查中被打回（`needs_revision -> repair`），或者因难度过高触发职责升档（`fast-coder -> core-builder`），就会面临棘手的代码搬运与上下文断层。

Baton 的 `WorktreeManager` 将物理隔离粒度从单次 `attemptId` 提升到了 **任务血缘键（`lineageKey = rootTaskId ?? taskId`）**：
- 原实现任务、自动派生的 `repair-r1..rN` 以及跨模型池 `upgrade` 后的新租约，**原位接力同一个物理 Worktree 目录与分支**；
- 每次新租约接棒前，内核自动落盘不可变轻量回滚锚点 `refs/orch/<runId>/<lineageKey>/attempt-<N>` 并清理残留锁文件；
- `KernelVerifier` 在复跑校验时，自动基于 `git merge-base` 计算相对集成分支的真实净差异基线——即便并行兄弟切片在此期间已经合入主干推进了集成分支，也绝不会误报范围越界。

### 3.4 Direct-MCP 会话级动态租约与 5 门控精准热复用
为了在“默认保队不解散”架构下兼顾 **Prefix Cache 连续性** 与 **上下文洁净度**，Baton 在 `@baton/server` 中构建了 `ActiveLeaseRegistry`：
- **恒定会话凭证，动态租约指针**：子智能体启动时挂载绑定 `{ runId, agentId, role }` 的恒定 `msess_*` Bearer 凭证（MCP URL 与 Tool Schema 字节在整个生命周期内纹丝不动），服务端在内存中原子切换 `agentId -> activeLease` 指针并严格区分 `waiting_dependency` 暂挂态（返回 `ERR_INVALID_STATE`）与终态吊销（返回 `ERR_LEASE_REVOKED`）。
- **克制的 5 门控热复用（`canReuseIdle`）**：并非盲目复用一切空闲实例，而是必须同时通过：**① 安全空闲态**、**② 物理 `cwd` 完全一致**、**③ 高耦合白名单**（仅限同血缘 `repair`、首轮复审 `rereview-r1`、同仓只读 `researcher-*`、连续远端 `windows-ui-tester-*`；跨任务写切片坚持新建以防跨任务幻觉串扰）、**④ DCP 四档上下文水位健康线**、以及 **⑤ 双平面空闲缓存 TTL（10m / 30m）**。一旦切片最终过审入队，立即触发 `archiveAgent` 干净回收写者与审查员实例，做到“该热则热，该清立清”。

### 3.5 控制面独立取证与 `reviewQuorum` 并行异构双审栅栏
Baton 将工程质量建立在两道不依赖写者自觉性的硬栅栏之上：
1. **第一道栅栏（确定性机器取证 `KernelVerifier`）**：使用 `git -c core.quotepath=false ... -z` 按 NUL 字节解析路径（彻底封堵含空格或中文路径如 `中文/.env` 的 C 引号转义绕过漏洞），核验 `inScope` 与秘密文件黑名单，通过临时 Git Index 无副作用固化 `resultTreeHash`，并亲自拉起异步子进程组（超时连同 `-pid` 进程组强杀）实跑全部 `verifyCommands`。
2. **第二道栅栏（跨模型家族异构审查与 `reviewQuorum` 汇合）**：
   - 强制异源互斥（`author !== reviewerA !== reviewerB`），且审查裁决提交时实时重算工作树哈希对比 `resultTreeHash`，拦截任何“验后偷改”；
   - 对 L3 下的 `L`/`X` 核心或高危切片，内核默认开启 `reviewQuorum = 2`，针对同一 `resultTreeHash` 同时向旗舰推理池（如 Gemini Neon XHigh / Carbon High）与异构大模型池（如 Kimi K3.1 Pro）派发双席独立审查；
   - **反乒乓汇合算法**：只有收齐 `pass + pass` 才放行入 `MergeQueue`；若一席先返回 `needs_revision`，状态机不会贸然中断另一席或立刻单边派修，而是开启 **180 秒尾随窗口** 等兄弟审查自然收尾，将双席意见合并去重后**仅生成 1 个综合 `repair` 任务**（若双席意见直接冲突或任一席 `reject` 则立即置为 `escalated` 上报裁决），用一次返工解决所有隐患。

---

## 四、客户端减法哲学：围绕“下一步唯一行动”重构交互

在客户端体验上，Baton v1.0.0 彻底摒弃了早期将后端模块 1:1 暴露为 5 个分散面板的做法，确立了三条交互设计准则：

1. **低频建模与高频执行物理分离**：将复杂的 4 子标签逻辑拓扑建模与主机路由配置全部收归全屏 `TeamsScreen`（辅以异步轮询 AI 设计助手），让日常代码工作区只保留“选团队 + 选档位 + 一键启动 Captain”的 ≤2 步极简路径。
2. **置顶唯一主行动（`NextActionBanner`）**：无论后台有 15 个切片还是 30 条事件在流转，开发者打开 `OrchestratorPanel` 第一眼看到的永远是经过严格优先级排序的唯一主 CTA（恢复运行 > 门禁审批 > 简报确认 > 合并冲突 > 异常切片 > 一键交付），无需在多个标签页间巡逻找阻塞点。
3. **全平台原生无妥协**：全组件零 DOM 依赖、零硬编码语言字符串，内置动态表面对比度算法（`resolveReadableTextOnSurface`）确保浅色/深色双主题均严格满足 WCAG AA（≥4.5:1）可读性，让桌面 IDE 侧栏与手机 390px 窄屏拥有完全对等的掌控力。
