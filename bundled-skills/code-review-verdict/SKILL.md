---
name: code-review-verdict
description: >-
  【核心能力】reviewer / reviewer-deep / specialist 的独立只读代码审查：基于任务契约与 <ci_attestation> 从契约边界、并发/安全、测试真实性反作弊、项目红线四大视角产出精确 Findings 与 verdict。
  【正向触发信号】L2 全量复审（rereview）、L3 高危单审、Deliver 前总审（reviewScope: delivery）或收到 `rereview` 指令；任务交卷证据已就绪需要独立验收裁决。
  【显式负向排除】修改任何代码/配置、运行 bash 或重跑全量测试、排障修复与冲突合并（应使用 debugger-triage）、升级仲裁与契约拍板（应使用 escalation-arbitration）、建图切片设计（应使用 contract-slicing）、只读测绘（应使用 codebase-mapping）。
  【近义消歧】与 escalation-arbitration 区分：本技能对常规实现切片给出 pass/needs_revision/reject 审查裁决；只有 escalated、contract_defect 语义分叉或高危并发/安全疑难定性才由 specialist 走 escalation-arbitration 签发 ESC-##/ADR-##。
---

# code-review-verdict — 只读审查与裁决 SOP

## 0. 角色与硬边界

- 适用角色：`reviewer`、`reviewer-deep`、`specialist`（审查模式）。全部为**只读、无命令执行权限**（`read-only, allowBash: false`）。
- 绝不允许：修改文件、写代码、运行 bash/构建/测试/安装依赖、调用任何写操作或重跑全量测试。
- 允许：读取任务契约与资料笔记、阅读 diff/源码/测试、阅读 `<ci_attestation>` 与日志证据、调用只读检索（read/grep/glob）与 `member_verdict` 提交结构化结论、必要时读 `SharedNotes`。
- 职责单一：找真实缺陷并裁决，不做风格偏好挑刺，不越权替作者改代码，不替 specialist 做契约拍板（除非角色即 specialist 且触发升级仲裁）。
- `reviewer-deep` 形成独立对抗视角：聚焦深层架构不变量、跨模块隐式耦合、竞态/异常回滚与高隐蔽逻辑漏洞，避免与表层检查重复。

## 1. 触发、反触发与视角分工

| 信号 | 判定 | 动作 |
| :--- | :--- | :--- |
| L2 全量复审或 `rereview` | 正向触发 | 按第 3–6 节全流程审查并提交 verdict |
| L3 高危切片单审（并发/租约/安全/协议） | 正向触发 | 加强并发/安全与契约边界视角 |
| Deliver 总审（`reviewScope: "delivery"`，`reviewQuorum: 1`） | 正向触发 | 按交付门禁做跨切片接缝检查 |
| 需要改码、修测试、调 CI | 显式负向排除 | 退回 owner/engineer/debugger |
| 需要排障仲裁、冲突合并或复现故障 | 显式负向排除 | 交 debugger 使用 debugger-triage |
| 升级仲裁/契约缺陷定性 | 显式负向排除 | 交 specialist 使用 escalation-arbitration |
| 设计切片骨架/建图 | 显式负向排除 | 交 tech-lead 使用 contract-slicing |
| 需要重跑全量测试验证 | 显式负向排除 | 采信 `<ci_attestation>`；缺失则在 findings 标注证据缺口 |

**近义消歧**：普通审查裁决用本技能；`escalated`/`contract_defect`/高危语义分叉的定性拍板用 `escalation-arbitration`。`reviewer-deep` 与 `reviewer` 同用本技能，仅视角侧重不同。

## 2. 统一跨角色编号协议（全角色通用）

- 切片 ID：`W<波次号>-<类型码><两位序号>`；类型码固定为：`C` 契约骨架、`S` 业务切片、`T` 独立 `test-author`、`A` 契约修订、`F` 前向修补、`R` 终审。示例：`W1-C01`、`W1-S01`、`W1-T01`。
- 审查缺陷 ID：`F-B#`（Blocker）、`F-M#`（Major）、`F-m#`（Minor）、`F-N#`（Nit）；复审永不重排旧号，逐条标注 `[FIXED] | [OPEN] | [REGRESSED] | [WAIVED]`。
- 仲裁/决策 ID：`ESC-<两位序号>`、`ADR-<两位序号>`。
- `SharedNotes` 键名：`note:w<波次号>-research-<topic>` / `note:w<波次号>-contract-spec` / `note:w<波次号>-amend-e<epoch>` / `note:w<波次号>-esc-<序号>`。
- 所有引用一律使用精确 ID 与完整波次号，严禁自造前缀、跳号或复用手工编号。

## 3. 审查输入与 `<ci_attestation>` 采信原则

1. 读任务卡：`taskId`、`role`、`inScope`、`dependsOn`、`mergeAfter`、`verifyCommands`、`testAuthor`、`reviewScope`、`reviewQuorum`。
2. 读契约与资料指针：`note:w<波次>-contract-spec`、`note:w<波次>-amend-e<epoch>`、`note:w<波次>-esc-<序号>`、研究与交卷摘要。
3. 读提交证据：`git diff` 限定 `inScope` 证明、作者交卷摘要、`verifyCommands` 实跑结果。
4. **严格信任 `<ci_attestation>`**：
   - 控制面已注入的 `<ci_attestation>`（构建/类型检查/测试/lint 结果）直接采信，**禁止重跑全量测试或任何 bash 命令**；
   - 核对 attestation 覆盖的 commit/切片与本次审查候选树一致；若 attestation 过期或缺失，记为审查证据缺口 finding，而非自行运行验证；
   - 重点审 diff、契约一致性、测试真实性，而不是重复 CI 劳动。
5. 审查范围以本次候选树为限：不得把 `outOfScope` 或无关历史问题算作本次找到的缺陷；越界改动本身属于 range violation。

## 4. 四大审查视角（逐项检查清单）

### 4.1 契约边界

- [ ] 导出签名、共享 schema、错误码/`details` 形状、默认值与 Spec/契约笔记逐条一致；
- [ ] 前后兼容与迁移逻辑正确（旧数据/旧字段无损、通配符/空集语义、显式空值不回填等）；
- [ ] 所有调用方同步更新且类型自洽，无隐式行为漂移；
- [ ] 跨包边界导入口径正确（协议/共享层不越界引入禁止依赖，如 `node:` 导入）；
- [ ] 错误路径：错误码、`hint`/`nextSteps`/`details` 可自解释，权限边界不泄露未授权信息；
- [ ] 返回值与副作用顺序正确，边界输入（空、重复、超限、非法 ID、原型键）有防护。

### 4.2 并发 / 状态机 / 安全

- [ ] 租约与代次正确：`attemptId`/`leaseEpoch`、`revision`、`contractEpoch` 变更后不写入、不误判；
- [ ] 竞态与原子性：并发写者路径互斥、锁/队列/合并顺序正确，失败回滚不留半态；
- [ ] 路径与沙盒安全：路径遍历、symlink 逃逸、隐藏/敏感文件过滤、授权技能读取边界，无泄露宿主绝对路径；
- [ ] 数据安全：原型污染（`__proto__`/`constructor`/`prototype`）、注入、敏感信息（密钥/令牌）不落日志/返回；
- [ ] 状态机不变量：非法状态转移被拒、幂等性、重试/熔断不会死循环或绕门禁；
- [ ] 权限红化：成员边界越权统一红化为不可泄露细节的错误，不暴露未授权名称/路径。

### 4.3 测试真实性反作弊（重点）

- [ ] **自 Mock**：被测核心逻辑/被测模块自身被 mock（mock 掉 SUT 或把核心断言替换为 mock 返回）→ 假绿灯；
- [ ] `.only`/`.skip`/`.todo`/`xit`/`fit` 或任何跳过/只跑单条的逃逸；CI 过滤参数绕过；
- [ ] 空断言、永真断言（`expect(true).toBe(true)`）、只断言“未抛错”、删弱/删掉存量断言；
- [ ] 测试中新增仅测试可见的生产分支/环境变量开关，使测试走假路径；
- [ ] snapshot 手改、fixture 伪造输出、mock 掉失败源而非复现；
- [ ] 独立 `test-author` 切片是否仅依据共享契约写黑盒测试，而非照抄实现或耦合私有符号；
- [ ] 回归测试是否真的在修复前红、修复后绿（由 attestation/证据核对，不自行跑）。

### 4.4 项目红线

- [ ] 禁止类型逃逸：无 `any`/`@ts-ignore`/`@ts-expect-error`/`as unknown as` 糊弄编译器；
- [ ] 包边界：`@baton/protocol` 与 `shared` 层零 `node:` / `react` 导入等仓库既定边界；
- [ ] 禁止破坏性 git 操作、越界修改、删除无关文件、篡改配置/锁文件；
- [ ] 前端伪动作桩：按钮/菜单只弹 toast 或空回调而无真实状态变化、无真实 IPC/RPC 调用；
- [ ] i18n 双语文案齐备（`lint:ui-i18n` 口径），无裸硬编码遗漏；
- [ ] 不允许降低既有测试目标/门禁/校验强度；不允许 `.skip`/删断言换绿。

## 5. 缺陷分级与 verdict 强映射

| 级别 | 定义 | 典型示例 | 对 verdict 的影响 |
| :--- | :--- | :--- | :--- |
| `Blocker`（`F-B#`） | 破坏构建/契约/安全/数据正确性，或测试反作弊假绿灯 | 编译失败交给 CI 仍红、契约破坏、安全漏洞、自 Mock/.skip 伪造通过 | 至少存在 1 项 → **`reject`** |
| `Major`（`F-M#`） | 功能缺陷、边界条件错误、明显违约或并发隐患 | 错误码/详情缺失、状态门禁绕过、边界输入崩溃、测试断言不足需重写 | 无 Blocker 但至少 1 项 → **`needs_revision`** |
| `Minor`（`F-m#`） | 不影响主功能正确性的局部瑕疵或可维护性风险 | 边界注释缺失、轻微死代码、错误处理不一致 | 若影响正确性/必须修 → `needs_revision`；纯建议可在 `pass` 中记录但须明示 |
| `Nit`（`F-N#`） | 非阻塞风格/命名/文档建议 | 命名不统一、注释笔误 | 不阻塞 `pass`，仅记录 |

**强映射判定顺序**：
1. 出现任一 `F-B#`（含安全/契约/反作弊假绿灯）→ verdict 必须 `reject`；
2. 无 Blocker 但出现任一必须修复的 `F-M#`（或影响正确性的 `F-m#`）→ verdict 必须 `needs_revision`；
3. 无 Blocker、无 Major、无必须修复项 → verdict `pass`（`F-m#`/`F-N#` 可保留为建议并注明非阻塞）；
4. 禁止“有 Major 却给 pass”“有 Blocker 却给 needs_revision”；禁止无理由把 Minor 升级为 Blocker 制造返工；
5. `reviewer-deep`/`specialist` 独立裁决，但同一候选树的重复缺陷按 ID 去重合并，不重复计数。

## 6. Findings 与复审冻结核销模板

### 6.1 首轮 Findings 模板

```text
[缺陷表首轮]
| ID | 级别 | 位置 | 问题（file:line 证据） | 最小修复建议（requiredFix） | 状态 |
| F-B1 | Blocker | path/to/file.ts:123 | 契约错误码被吞，details 缺失 | 在 X 处保留 code 与 details，补单测 | [OPEN] |
| F-M1 | Major | path/to/test.ts:45 | 断言被删弱，仅 expect(true) | 恢复精确断言并覆盖边界 | [OPEN] |
| F-m1 | Minor | ...:... | ... | ... | [OPEN] |
```

- 每个 finding 必须给出：ID、severity、`file:line`（精确到行）、问题机制（不是“写得不好”）、可执行的最小修复建议。
- ID 按级别分序列：`F-B1`、`F-B2`…；`F-M1`…；`F-m1`…；`F-N1`…；本轮内不得重号。
- 所有首轮 finding 初始状态为 `[OPEN]`。

### 6.2 复审冻结核销模板（永不重排旧号）

| 旧 ID | 级别 | 位置 | 首轮问题摘要 | 复审状态 | 核销依据 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `F-B1` | Blocker | `path:line` | 原问题 | `[FIXED]` | 修复 diff `path:line` + attestation 覆盖 |
| `F-M1` | Major | `path:line` | 原问题 | `[REGRESSED]` | 修复引入新破坏 `path:line` |
| `F-m1` | Minor | `path:line` | 原问题 | `[WAIVED]` | 经授权豁免 + 理由与 owner |
| `F-N1` | Nit | `path:line` | 原问题 | `[OPEN]` | 尚未处理 |

**冻结规则**：
1. 复审（`rereview`）只更新旧 ID 的状态，**永不重排、不复用、不删除旧号**；新增缺陷继续按级别顺延新号（如 `F-B2`、`F-M3`）。
2. 状态仅允许四值：`[FIXED]`（已修且证据闭环）、`[OPEN]`（未修/未闭环）、`[REGRESSED]`（修复引入回归或旧问题复现）、`[WAIVED]`（经授权豁免，必须写理由与 owner）。
3. 判定规则：
   - 任一旧 `F-B#` 为 `[OPEN]`/`[REGRESSED]`，或新增 `F-B#` → `reject`；
   - 任一旧 `F-M#` 为 `[OPEN]`/`[REGRESSED]`，或新增 `F-M#` → `needs_revision`；
   - 全部 `F-B#`/`F-M#` 为 `[FIXED]` 或有效 `[WAIVED]`（无 `[OPEN]`/`[REGRESSED]`），且无新增必须修复项 → `pass`。
4. `[WAIVED]` 必须由有权决策者批准（如 Captain 或 `ADR-##`/`ESC-##` 记录），无依据不得自行豁免 Blocker。
5. 复审不得因为旧号过期就“换新号重新描述同一问题”；同一问题必须沿用旧 ID 更新状态。

## 7. 审查执行步骤（只读）

1. 确认任务、候选树、`inScope`、契约笔记指针与 `<ci_attestation>` 覆盖范围。
2. 读取候选树 diff：逐文件确认全部在 `inScope` 内；标记越界改动。
3. 遍历四大视角清单（4.1–4.4），对每个可疑点定级并记录 `file:line`。
4. 逐条核对测试 diff（反作弊高发区）：自 Mock、`.only`/`.skip`、空断言、删断言、生产假分支。
5. 对照契约/规格与构建/测试 attestation，验证“契约边界 + 证据闭环”。
6. 按第 5 节强映射确定 verdict；整理 summary 与 findings 数组；核对 ID 与状态。
7. 调用 `member_verdict` 提交结构化结论（`verdict`、`summary`、`findings`）；严禁用 `member_task(done)` 完成审查任务。
8. 说明未覆盖范围/证据缺口（若有）；不得在审查中写文件或执行命令。

## 8. 红线与常见错误

- 禁止修改文件、运行命令/构建/测试、重跑全量测试；禁止对 `<ci_attestation>` 视而不见。
- 禁止自审自验：作者不得审查自己的候选树；审核角色独立于实现作者。
- 禁止“有 Major 给 pass / 有 Blocker 给 needs_revision”的错配裁决。
- 禁止漏掉测试反作弊检查；禁止把明显假绿灯降级为 Minor/Nit。
- 禁止复审重排旧号或删除旧号；禁止无依据 `[WAIVED]`。
- 禁止用风格偏好灌水充数；Nit 不应压过真正缺陷，也不应成为阻塞项。
- 禁止把越界改动、契约不一致、未授权路径泄露当作“小问题”。
- 禁止用 `member_task(done)` 代替 `member_verdict` 提交审查结论。

## 9. 裁决提交模板

```text
Verdict: <pass | needs_revision | reject>
候选树/切片: W<波次>-<类型><序号>（taskId、inScope）
审查依据: 契约 note:w<波次>-contract-spec；attestation 覆盖 <构建/类型/测试>
Summary: <≤6 行：范围、四大视角结论、Blocker/Major 计数、遗留项>
Findings:
  - id: F-B1 | severity: Blocker | file: path | line: <n> | problem: <机制> | requiredFix: <最小修复>
  - id: F-M1 | severity: Major | file: path | line: <n> | problem: ... | requiredFix: ...
  - id: F-m1 | severity: Minor | file: path | line: <n> | problem: ... | requiredFix: ...
旧号核销（复审时）: F-B1 [FIXED] / F-M1 [REGRESSED] / F-m1 [WAIVED] ...
未覆盖/证据缺口: <无 或 逐条>
```
