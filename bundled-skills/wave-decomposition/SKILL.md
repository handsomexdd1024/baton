---
name: wave-decomposition
description: >-
  【核心能力】Captain 在 L3 与多模块工程中以波次（Wave）为单位完成需求摸底、阶段一可编译契约落盘、阶段二互斥并发派单与阶段三收口总审的三阶段 DAG 编排。
  【正向触发信号】改动横跨 3 个及以上模块/包且预计切分 3 个及以上跨模块切片；L3 契约模式（contract）启动；多模块重构、协议变更或需要并行写者与独立测试切片的工程任务。
  【显式负向排除】L1 直修（delegation）单点修复、预计改动不足 100 行的单模块小改、纯只读调研、只有一个切片的小修；禁止为凑波次而人为拆分。
  【近义消歧】与 contract-slicing 区分：本技能由 Captain 做波次编排与派单控流，contract-slicing 由 tech-lead 产出具体契约骨架与切片表；与 codebase-mapping 区分：本技能不亲自做只读测绘，只派 researcher 并传递 note:<key> 指针；与 debugger-triage 区分：阶段三失败收口交由 debugger 原位排障而非 Captain 直接动刀。
---

# wave-decomposition — Captain 波次拆解与三阶段编排 SOP

## 0. 角色、边界与硬原则

- 适用角色：Captain（仅控制面编排，不写业务代码、不直接改文件、不替代子角色执行）。
- 波次（Wave）是并发与收口的原子单位：同一个 Wave 内的写切片 `inScope` 必须两两互斥，跨 Wave 才允许依赖递进。
- 三阶段铁律：**先摸底 → 再契约 → 后并发 → 统一收口**，任何阶段未过门禁不得开启下一阶段。
- 所有长文资料一律走 `SharedNotes`，派单与汇报只传 `note:<key>` 指针与 ≤8 行摘要。
- 最小改动原则：能用 L1/L2 或单切片解决的任务不得强行升格为 L3 波次。

## 1. 触发判定与反触发

| 信号 | 判定 | 动作 |
| :--- | :--- | :--- |
| 改动横跨 3+ 模块/包且预计 3+ 跨模块切片 | 正向触发 | 进入本 SOP 三阶段 |
| L3 `contract` 模式启动或存在共享契约冻结需求 | 正向触发 | 阶段一先派 tech-lead |
| L2 team 内出现多模块并发写者与契约变更 | 正向触发 | 按波次拆解，必要时升级 L3 |
| L1 直修 / 预计 <100 行 / 纯调研 / 单切片小修 | 显式负向排除 | 走 L1 直修或单切片派单，不使用本技能 |
| 只需回答代码位置或盘点测试基建 | 显式负向排除 | 派 researcher 使用 `codebase-mapping` |
| 只有一个模块的局部缺陷 | 显式负向排除 | 派 engineer/debugger 原位修复 |

**近义消歧**：Captain 负责“波次怎么切、谁先谁后、谁和谁并行、何时收口”；tech-lead 负责“每个切片的接口骨架与文件级围栏”。不得让 Captain 越俎代庖写契约，也不得让 tech-lead 替 Captain 做跨波次排程。

## 2. 统一跨角色编号协议（全角色通用）

- 切片 ID：`W<波次号>-<类型码><两位序号>`；类型码固定为：`C` 契约骨架、`S` 业务切片、`T` 独立 `test-author`、`A` 契约修订、`F` 前向修补、`R` 终审。示例：`W1-C01`、`W1-S01`、`W1-T01`。
- 审查缺陷 ID：`F-B#`（Blocker）、`F-M#`（Major）、`F-m#`（Minor）、`F-N#`（Nit）；复审永不重排旧号，逐条标注 `[FIXED] | [OPEN] | [REGRESSED] | [WAIVED]`。
- 仲裁/决策 ID：`ESC-<两位序号>`、`ADR-<两位序号>`。
- `SharedNotes` 键名：`note:w<波次号>-research-<topic>` / `note:w<波次号>-contract-spec` / `note:w<波次号>-amend-e<epoch>` / `note:w<波次号>-esc-<序号>`。
- 所有引用一律使用精确 ID 与完整波次号，严禁自造前缀、跳号或复用手工编号。

## 3. 阶段 0 — 只派 researcher 摸底（不传长文）

1. 先写清本次波次要回答的 3–5 个问题：模块边界、入口与调用链、共享契约面、测试基建、已知红线。
2. 只向 researcher 下发 `codebase-mapping` 任务：声明只读、`inScope` 仅调研范围、产出笔记键 `note:w<波次>-research-<topic>`。
3. 派单提示中**只传 `note:<key>` 指针与问题清单**，禁止把历史长报告整段粘进提示；researcher 负责写笔记，Captain 只拉取。
4. 验收 researcher 交卷：只接收 `≤8 行摘要 + note:<key>`；摘要必须含可切分模块列表与关键 `path:line` 证据。
5. 摸底未闭环（关键调用链未锚定或测试基建不明）时，不得进入阶段一；可补派一次窄化 topic 的 researcher 任务。
6. Captain 汇总摸底结论到 `note:w<波次>-research-<topic>` 指针列表，作为阶段一派单输入。

## 4. 阶段 1 — tech-lead 落可编译契约 `W*-C*`

1. 派单 tech-lead（`contract-slicing`）产出契约骨架切片 `W<波次>-C01`（必要时 `C02`），`inScope` 为协议/接口/类型/错误码文件，不得与后续业务切片路径重叠。
2. 契约必须 Code-as-Contract：**可编译、可类型检查的真实接口/类型/最小桥接桩**；零 `any`、零 `@ts-ignore`；禁止只交散文设计文档。
3. 契约内容必须冻结：cross-module 导出签名、共享 schema、错误码与 details、兼容迁移、行为边界与不变量、`verifyCommands`。
4. tech-lead 将契约写入 `SharedNotes` 键 `note:w<波次>-contract-spec`：前 3,000 字符为自包含摘要，全文 ≤32 KB，禁整段粘源码。
5. Captain 在放开阶段二前执行“契约门禁自检”：
   - [ ] 契约骨架已落盘且 `pnpm build` / `pnpm typecheck`（或切片声明的编译命令）全绿；
   - [ ] 每个业务切片有明确 `inScope` 写围栏，彼此零交集；
   - [ ] 每个切片表格字段齐全：`Slice ID`、评级 `S/M/L/X`、角色、`inScope`、`dependsOn`、`mergeAfter`、`verifyCommands`、门控；
   - [ ] L3 存在独立 `test-author` 测试切片 `W<波次>-T*`，路径与实现隔离，`dependsOn` 指向契约骨架，`mergeAfter` 指向业务实现切片；
   - [ ] 无路径冲突、无循环依赖、无 `X` 级缺失 `whyNotSplittable`。
6. 契约缺陷需要修订时，只允许 tech-lead 发起 `W<波次>-A<序号>`，变更说明落 `note:w<波次>-amend-e<epoch>`；修订后重新执行上述自检。
7. Captain 不得自行修改契约文件；发现缺口时退回 tech-lead 补 `C*`/`A*`。

## 5. 阶段 2 — 同波次并发派单与控流

### 5.1 `inScope` 互斥（硬门禁）

- 把本波次所有切片的 `inScope` 路径集合做两两交集检测；任意交集（含父子目录通配重叠）必须拆到不同波次或并入同一 owner，禁止“口径不同实为重叠”。
- `dependsOn` 只用于编译/类型前置；`mergeAfter` 只用于测试切片在实现切片合入后再合并，二者不得混用。
- 同一波次内同一文件/目录只允许一个写者；测试切片只写其隔离测试路径，实现切片严禁顺手改测试文件。
- 独立 `test-author: true` 切片必须由独立实例承担，且与实现作者分离；其黑盒测试只能依据共享契约与规格，不得窥探实现细节或耦合内部私有符号。

### 5.2 `verifyCommands` 必配与 CI 优先

- 每个写切片必须声明可执行的 `verifyCommands`（确定性命令，覆盖构建/类型检查/相关单测/边界 lint）；缺少或写成空泛描述的直接拒派。
- CI 优先：优先复用仓库既有脚本与 CI 等价命令，不私造弱化校验、不绕过 `lint:*`；不得通过删测试、加 `--passWithNoTests` 或 `.skip` 换取绿灯。
- `verifyCommands` 必须在该切片 `inScope` 内可独立运行且结果可复现；跨切片全量验证放阶段三统一执行。
- 派单后要求子角色交卷证据包含 `verifyCommands` 实跑结果（全绿）与该切片 `git diff` 限定 `inScope` 的证明。

### 5.3 非对称通道控流

- 下行（Captain → member）：单条微批任务卡一次发全，字段固定为 `taskId / role / inScope / dependsOn / mergeAfter / verifyCommands / note:<key> / testAuthor?`；不夹带无关历史与长文。
- 上行（member → Captain）：仅回传 `≤8 行摘要 + note:<key>` 指针，长篇结论写 `SharedNotes`；禁止把源码、整段日志或设计散文灌回 Captain 上下文。
- 横向（member ↔ member）：禁止广播；只能拉取 `SharedNotes` 或 `note:<key>`，需要协作时先上报 Captain 由 Captain 追加任务卡。
- 兼容 `billion-context-compression`：只在阶段边界、且所有并行工具调用闭合后折叠上下文；禁止在并发工具中途压缩。
- 并发数遵循当前模式策略表（`maxActiveTasks` / `maxConcurrentWriters`），超限时按依赖顺序排队，不强行并发。

### 5.4 `W1-C01 / W1-S01 / W1-T01` 派单自检表

| 自检项 | `W*-C*` 契约骨架（示例 W1-C01） | `W*-S*` 业务切片（示例 W1-S01） | `W*-T*` 独立测试切片（示例 W1-T01） |
| :--- | :--- | :--- | :--- |
| 承担角色 | tech-lead | engineer（实现作者） | engineer（独立实例 `testAuthor: true`） |
| `inScope` | 仅协议/接口/类型/错误码与最小编译桥接 | 仅业务实现源码路径 | 仅隔离测试路径（与实现零交集） |
| `dependsOn` | 无（或阶段 0 摸底结论） | 指向 `W*-C*` 契约已冻结 | 指向 `W*-C*` 契约骨架（不依赖实现代码） |
| `mergeAfter` | 无 | 无 | 指向对应 `W*-S*` 实现切片合入之后 |
| `verifyCommands` | 编译/类型检查 + 契约测试 | 切片构建 + 类型检查 + 相关单测 | 类型检查；合入后跑其测试目录 |
| 资料输入 | `note:w<波次>-research-<topic>` | `note:w<波次>-contract-spec` | `note:w<波次>-contract-spec`（仅共享契约） |
| 交卷证据 | 契约 diff + 编译绿灯 + 波及切片清单 | diff 限定 inScope + `verifyCommands` 全绿 | 黑盒测试 diff + 合并后测试绿灯 |
| 禁止事项 | 禁止散文代替可编译骨架、禁止 `any` | 禁止越界改测试或契约、禁止自 Mock 核心 | 禁止照抄实现、禁止降低断言强度 |

## 6. 阶段 3 — 收口、连败交接与 Deliver 总审

1. 监控每个切片的连续失败次数：同一任务/同一验证 **连续 3 次失败** 即触发熔断，Captain 立即停止重试并转派 `debugger-triage`。
2. 转派 debugger 时附上：失败命令原文、错误摘要、相关 `note:<key>`、切片 ID 与 `inScope`，要求先复现再分诊。
3. MergeQueue 冲突或冒烟失败由 debugger 做双侧业务语义合并，**禁止盲选 `ours`/`theirs`**；若发现共享契约矛盾，走 `contract_defect` 早退。
4. `contract_defect` 或契约语义分叉由 Captain 升级 `escalated` 至 `specialist`（`escalation-arbitration`，只读无命令）；specialist 出具 `ESC-##`/`ADR-##`，B 类由 tech-lead 发起 `W*-A*` 并落 `note:w<波次>-amend-e<epoch>`。
5. Deliver 前只执行**单次总审**：派 `W<波次>-R01`（`code-review-verdict`，`reviewScope: "delivery"`，`reviewQuorum: 1`）；不要在中间反复总审消耗预算。
6. 总审只读、默认采信 `<ci_attestation>`，不重跑全量测试；缺陷按 `F-B#`/`F-M#`/`F-m#`/`F-N#` 编号并逐条标注 `[FIXED] | [OPEN] | [REGRESSED] | [WAIVED]`。
7. 总审 verdict 为 `needs_revision`/`reject` 时，按 findings 指派原 owner 修复或 debugger 接管；复审永不重排旧号，修复后逐条冻结核销。
8. Deliver 放行门禁（全部满足才可宣告完成）：
   - [ ] 全量 `verifyCommands` 全绿，CI 留痕完整；
   - [ ] 所有 `F-B#`/`F-M#` 为 `[FIXED]` 或经授权 `[WAIVED]`，无 `[OPEN]`/`[REGRESSED]`；
   - [ ] 所有变更严格落在各任务 `inScope` 内，无越界改动；
   - [ ] 每个 `note:<key>` 指针有效，阶段契约与修订记录可追溯；
   - [ ] 未闭环项与遗留风险写入交接摘要，不含糊了事。

## 7. 反模式与红线

- 禁止把“波次拆解”退化成全体广播群聊：所有沟通必须星型经由 Captain 或 `SharedNotes` 指针。
- 禁止阶段一未完成就并发派业务切片；禁止在契约未冻结时允许自行发挥。
- 禁止用“多派几个切片碰运气”掩盖设计不清；切片数由模块与契约边界决定。
- 禁止安排两个切片共享同一写文件“回头合并”；禁止把 `test-author` 切片交给实现作者自编自测。
- 禁止篡改、弱化或跳过 `verifyCommands`；禁止 Captain 跳过阶段门禁直接宣布交付。
- 禁止在总审前后反复全额重跑测试而忽略 `<ci_attestation>`；禁止自审自验。

## 8. 派单与交卷模板

```text
【波次任务卡】
Slice ID: W<波次>-<类型码><序号>
Role: <角色>  | testAuthor: <true|false>
inScope: <互斥路径列表>
dependsOn: <前置切片 ID 或 无>
mergeAfter: <合入后置切片 ID 或 无>
verifyCommands: <确定性命令列表>
Context: note:<key>（仅指针，不粘长文）
Guard: 禁止越界、禁止 .skip/删断言/自 Mock/@ts-ignore、证据须含 git diff 与 verifyCommands 实跑结果
```

```text
【波次收口摘要】
波次: W<波次号>
阶段: 0/1/2/3
切片状态: W*-C* 完成 | W*-S* 完成 | W*-T* 完成
验证: <verifyCommands 摘要（全绿）>
总审: W*-R01 verdict=<pass|needs_revision|reject>，F-* 核销状态
未闭环/风险: <无 或 逐条列出>
SharedNotes: note:<key>（≤8 行摘要）
```
