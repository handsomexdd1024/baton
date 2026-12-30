# RFC: Baton v1.2.0 验证体系与配置辅助架构契约冻结

- **状态**：Implemented（Baton `1.2.0`）— 原契约冻结于 Rev 2（已修复 `rev-v1-2-0-rfc` F-01 至 F-09），三大支柱均已在分支 `feat/v1.2.0-verify-and-config` 落地
- **落地 commit 锚点**：
  - **Stage 1**（`cd553c9`）：协议 Schema、`.github/workflows/ci.yml`、`pnpm test:quiet` 与 Verifier 输出预算
  - **Stage 2**（`9d547fe`）：Core `.baton/verify.yaml` / 静态 `auto-probe`、`RunOverlay`、`ConfigPatch` 与 4 配方、受保护分支交付门禁 `executeDeliverWithGate` 与纯 DI Dry-Run 校验器 `runConfigAssistDryRun`
  - **Stage 3**（`2c17e59`）：本仓 `.baton/verify.yaml`、插件 Patch/Recipe 辅助 RPC 与 `orch_config_save` 硬拦截、双 revision 原子 `orch.teams.assist.apply`、`TeamsScreen` 语义 Diff 抽屉与 4-project E2E
- **起草基线提交**：`de55a5f`（`v1.1.0`），开发分支：`feat/v1.2.0-verify-and-config`
- **关联目标**：`note:v1-2-0-goals`（三大核心支柱）
- **范围约束（起草阶段）**：本文起草时仅冻结接口、Schema、优先级、回退语义与阶段切分；不修改 `packages/**`、`e2e/**`、`.github/**`。发版前已由 Stage 1–3 提交按契约落地并同步至 Baton `1.2.0`。

---

## 0. 源码基线与术语对齐

所有行号与符号均在基线 `de55a5f` 实查核验：

| 模块 | 关键文件与行号 | 真实符号 / 约束 |
| --- | --- | --- |
| 根脚本 | `package.json:10-19` | `pnpm@12.29.0`、`node>=22`、`vitest@^4.1.11`（实装 `4.1.12`）；已有 `typecheck`/`build`/`test`/`test:e2e-mobile`/`lint:paseo-dom`/`lint:ui-i18n` |
| 协议层 | `packages/protocol/src/index.ts:1-7` | re-export `errors`/`team`/`task`/`comm`/`run`/`tools`/`events`（`paseo-plugin/shared/contracts.ts:1` 透传 `@baton/protocol`） |
| 协议-团队 | `packages/protocol/src/team.ts:37,148,163,186,210` | `RunModeSchema=["none","delegation","team","contract"]`、`RouteEndpointSchema`、`TierRouteSpecSchema`、`StallTriageConfigSchema`、`HostRouteProfileSchema` |
| 协议-任务/事件 | `packages/protocol/src/task.ts:38-47`、`events.ts:159-163` | `CommandRunResultSchema`（含 `stdoutTail`/`stderrTail`/`timedOut`）、`merge.delivered` 事件 |
| 协议-运行/工具 | `packages/protocol/src/run.ts:157`、`tools-captain.ts:31,87` | `RunStateSchema`、`NewTaskInputSchema.verifyCommands`（`.default([])`）、`OrchRunInputSchema` |
| 核心-模式/路由 | `packages/core/src/machine/mode.ts:17,61,227,241`、`routing.ts:123,329,341,396` | `MODE_POLICY_TABLE`（**`L0=none`/`L1=delegation`/`L2=team`/`L3=contract`**）、`isPhase2WriteKind`（排除 `skeleton`）、`resolveEffectiveReviewQuorum`、`resolveTierRoute`、`resolveSidecarRoute` |
| 核心-配置/DAG | `packages/core/src/store/config-loader.ts:154,266,285`、`dag.ts:424,731,816,924,1202,1373` | `resolveTeamsDir`、`mergeRouteOverlay`、`validateTopologyAgainstRoutes`、`addTasksToRun`、`amendTaskInRun` |
| 隔离层 | `packages/isolation/src/verifier.ts:35,154,172,572`、`merge-queue.ts:258,315` | `TAIL_CHAR_LIMIT=4_096`、`matchesGlob`、`runShellCommand`、`verifyGitDiffTask`、`smokeCommands`、`deliverToBranch` |
| 服务端-引擎 | `packages/server/src/engine.ts:289,307,1363,1369,1667,2814` | `EngineDeps.loadRoutes`、`CreateRunInput`、`resolveRunTopology`、`createRun`、`runReconcileSweep` |
| 服务端-交付/路由 | `tool-router-captain.ts:255,604,916,1784,1810,2006,2019`、`http-ipc.ts:584,622` | `routeCaptainTool`（`safeParse` 在 L2019）、`handleRun`、`handleTasks(add)`、`handleMerge(deliver)`、HTTP IPC deliver |
| 服务端-其他 `loadRoutes` | `engine-dispatch.ts:1268`、`tool-router-member.ts:161`、`stall-triage-runner.ts:1312` | 均直接调用 `engine.deps.loadRoutes()`；`error-remediation.ts` 维护错误提示表 |
| 插件-RPC/Driver | `packages/paseo-plugin/shared/rpc.ts:108,388,423,434,485`、`server/paseo-driver.ts:291` | `MergeDeliveryResultSchema`、`revision` 乐观锁、`OrchTeamsAssistInputSchema`/`OutputSchema`、`supportsReadOnlySandbox` |
| 插件-Handler/Hooks | `rpc-handlers.ts:418,653,1443,1683,1910`、`hooks.ts:248,491,505,661,750`、`index.server.ts:490-507` | `readProviderSnapshot`、`registerOrchestratorRpcHandlers`、`orch_config_read`/`orch_config_save`、`resolveDirectMcpForMember` |
| 插件-配置/UI | `shared/settings.ts:78-171,353`、`client/screens/TeamsScreen.tsx:699,851,988-1075,1898` | `SHARED_TIERS` / `DEFAULT_LOGICAL_TEAMS`、500ms debounced auto-save、AI Designer 抽屉 |
| E2E 基线 | `e2e/mobile-web/playwright.config.ts:46-78`、`fixtures/daemon.ts:226` | 4 个 Playwright project；`features.webUi.enabled: true` 隔离 daemon |

> **术语对齐**：`note:v1-2-0-goals` 中的 `L0 solo` / `L1 direct` 对应真实源码枚举 `RunMode = "none"` / `"delegation"`，本文统一使用 `none | delegation | team | contract`。

---

## 1. 支柱一：CI/CD 卸载、静默测试与 Verifier 输出预算

### 1.1 根 `package.json` 新增 `test:quiet`

在 `package.json` `scripts` 中追加（保留既有 `test`）：

```json
"test:quiet": "NO_COLOR=1 CI=true vitest run --reporter=dot --silent=true"
```

- **实测依据（Vitest `4.1.12`，修复 F-04）**：
  - `--silent` 布尔简写后接路径参数会触发 `TypeError: Unexpected value "--silent=..."`；必须写为 `--silent=true`；
  - 缺少 `NO_COLOR=1` 时 ANSI 转义码使全量输出达 `13,633B`（超 `<2KB` 预算 6.8×）；加 `NO_COLOR=1 CI=true vitest run --reporter=dot --silent=true` 后实测全量输出 `<2KB`（`1,441B`）且支持透传路径参数。
- **跨平台备注**：若需兼容原生 Windows `cmd.exe`，可改为调用 `node scripts/test-quiet.mjs`（注入 `NO_COLOR="1"` / `CI="true"` 并透传 `process.argv.slice(2)`）。

### 1.2 `.github/workflows/ci.yml` 双 Job 设计

- **触发**：`push`（`main`, `"feat/**"`, `"release/**"`）、`pull_request`（`main`, `"release/**"`）、`workflow_dispatch`。
- **并发与权限**：`concurrency: { group: ci-${{ github.workflow }}-${{ github.ref }}, cancel-in-progress: true }`；`permissions: { contents: read }`。
- **缓存**：`actions/setup-node@v4`（`node-version: 22`, `cache: pnpm`）+ `pnpm/action-setup@v4`（读取 `packageManager: pnpm@12.29.0`）。

#### Job 1：`static-and-unit`（所有 push/PR 必跑）

```text
pnpm install --frozen-lockfile
pnpm build          # tsc -b tsconfig.json && @baton/paseo-plugin typecheck
pnpm typecheck      # pnpm -r typecheck
pnpm lint:paseo-dom # node scripts/lint-boundaries.mjs
pnpm lint:ui-i18n   # node scripts/lint-ui-i18n.mjs
pnpm test:quiet     # 全量单测输出预算 < 2048 B
```

#### Job 2：`mobile-web-e2e`（路径过滤 + `workflow_dispatch`）

- **路径过滤**：命中 `packages/paseo-plugin/**`、`e2e/mobile-web/**`、`packages/{protocol,core,server}/**`、`.github/workflows/ci.yml` 或 `workflow_dispatch` 时运行。
- **4 路矩阵并发**（`fail-fast: false`，映射 `playwright.config.ts:46-78`）：`mobile-web-chromium-light`、`mobile-web-chromium-dark`、`desktop-chromium-light`、`mobile-web-chromium-zh`。
- **Playwright 缓存**：`actions/cache@v4` 缓存 `e2e/mobile-web/.browsers`（key 绑定 OS + `e2e/mobile-web/package-lock.json` hash）；miss 时 `cd e2e/mobile-web && npm ci && PLAYWRIGHT_BROWSERS_PATH=$PWD/.browsers npx playwright install chromium && npx playwright install-deps chromium`。
- **Paseo Electron/CLI 运行时获取方案（修复 F-04）**：
  - **事实约束**：实查 `/opt/Paseo/resources/bin/paseo`，其并非独立 npm 包，而是包裹在 Electron 桌面应用内的启动脚本（`ELECTRON_RUN_AS_NODE=1 PASEO_NODE_ENV=production ... "$APP_EXECUTABLE" ... app.asar.unpacked/dist/daemon/node-entrypoint-runner.js node-script app.asar/node_modules/@getpaseo/cli/dist/index.js`），且 `fixtures/daemon.ts:226` 依赖完整 Web UI 资源包（`features.webUi.enabled: true`）。
  - **三级可验证策略**（禁止写死未经核实的 npm 包名或下载 URL）：
    1. 若 runner 预装 `/opt/Paseo/resources/bin/paseo`（self-hosted runner / 预烘焙镜像），直接复用；
    2. 否则若配置了仓库变量 `vars.PASEO_CLI_INSTALL_CMD`（例如拉取官方 `.AppImage` + `--appimage-extract` 或 `.deb` + `dpkg-deb -x`，附 SHA-256 校验，缓存 `~/.cache/baton-paseo-cli` 并写入 `PASEO_BIN` 到 `$GITHUB_ENV`），执行该安装步骤；
    3. 二者均不可用时：`push`/`pull_request` 输出 `::warning::Paseo Electron bundle unavailable; skipping mobile-web-e2e` 并显式标注 skipped（不假绿）；`workflow_dispatch` 硬失败。
- **无 LLM Key 离线运行**：复用 `fixtures/daemon.ts` / `seeder.ts` 的 `createIsolatedEnv()` 与 `assertIsolatedHome()` 隔离临时 `HOME`；不注入任何 LLM Key；`tests/seeder-and-surfaces.spec.ts` 中需真实 provider/session 的 surface 按既有基线显式 `test.skip`。
- **执行与产物**：`pnpm test:e2e-mobile -- --project=${{ matrix.project }}`；`if: failure()` 上传 `e2e/mobile-web/.artifacts/`（`retention-days: 7`）。

### 1.3 `verifier.ts` 与 `merge-queue.ts` 输出预算治理

**兼容性红线**：`packages/isolation/test/verifier.test.ts:415-436` 直接调用 `runShellCommand` 并断言 `envRes.stdoutTail === "ok-env"`、`longRes.stdoutTail.length === 4_096 && longRes.stdoutTail.endsWith("TAIL")`。**禁止改变 `runShellCommand` 无参调用的默认 `4_096` 字符尾截断语义**。

```ts
// packages/isolation/src/verifier.ts
export interface CommandOutputBudget {
  /** pass 时 stdout/stderr 摘要最大 UTF-16 字符数，默认 240 */
  passMaxChars?: number;
  /** fail / timeout 时头部保留 UTF-16 字符数，默认 512 */
  failHeadChars?: number;
  /** fail / timeout 时尾部保留 UTF-16 字符数，默认 1_536 */
  failTailChars?: number;
}
export const DEFAULT_VERIFIER_OUTPUT_BUDGET: Required<CommandOutputBudget> = {
  passMaxChars: 240,
  failHeadChars: 512,
  failTailChars: 1_536,
};
```

- **`CommandRunResultSchema`（`packages/protocol/src/task.ts:38-47`）可选扩展**：`stdoutBytes?: number`（UTF-8 原始字节数）、`stderrBytes?: number`、`truncated?: boolean`。
- **`runShellCommand(cwd, command, opts)` 单位与兜底（修复 F-09）**：
  - 长度截断按 UTF-16 字符（`str.length`），元数据字节数按 UTF-8（`Buffer.byteLength(chunk, "utf8")`）。
  - 未传 `opts.outputBudget`：保持 `TAIL_CHAR_LIMIT = 4_096` 尾截断并填充 `stdoutBytes`/`stderrBytes`/`truncated`。
  - 传入 `opts.outputBudget`：流式维护 `head`、`tail`、`totalChars`、`totalBytes`、`lineCount`、`lastNonEmptyLine`；退出后：
    - `passed === true`：`totalChars <= passMaxChars` 原样返回（`truncated: false`）；否则拼装 `prefix = "[ok: ${lineCount} lines, ${totalBytes}B]"`：若 `lastNonEmptyLine` 为空则仅返回 `prefix.slice(0, passMaxChars)`；若 `prefix.length >= passMaxChars - 1` 则返回 `prefix.slice(0, passMaxChars)`；否则返回 `${prefix} ${lastNonEmptyLine.slice(0, passMaxChars - prefix.length - 1)}`（`truncated: true`）。
    - `passed === false`（非零退出或 `timedOut`）：`totalChars <= failHeadChars + failTailChars` 原样返回；否则输出 `${head}\n...[truncated ${omittedChars} chars / ${totalBytes}B total]...\n${tail}`（`truncated: true`）。
- **启用范围（修复 F-08）**：
  - `KernelVerifier.verifyGitDiffTask`（`verifier.ts:572`）默认启用 `DEFAULT_VERIFIER_OUTPUT_BUDGET`（可传 `opts.outputBudget` 覆盖）；
  - `MergeQueue` 在 `packages/isolation/src/merge-queue.ts:258` 运行 `smokeCommands` **同步默认启用** `DEFAULT_VERIFIER_OUTPUT_BUDGET`；
  - §2.5 `merge-deliver.ts` 在临时 detached worktree 运行全量验证时同步启用 `DEFAULT_VERIFIER_OUTPUT_BUDGET`。

---

## 2. 支柱二：`.baton/verify.yaml`、Auto-Probe 与分级验证策略

### 2.1 `.baton/verify.yaml` Zod Schema 与路径匹配

新增 `packages/protocol/src/verify.ts`（并从 `packages/protocol/src/index.ts` re-export）：

```ts
import { z } from "zod";

export const VerifySlotNameSchema = z.enum(["typecheck", "lint", "unit", "e2e"]);
export type VerifySlotName = z.infer<typeof VerifySlotNameSchema>;

export const VerifyCommandListSchema = z.array(z.string().trim().min(1)).max(8);

export const VerifyUnitSlotSchema = z.object({
  fast: VerifyCommandListSchema.optional(),
  full: VerifyCommandListSchema.optional(),
  byPath: z.record(z.string().min(1), VerifyCommandListSchema).default({}),
});

export const VerifyE2eSlotSchema = z.object({
  full: VerifyCommandListSchema.optional(),
  byPath: z.record(z.string().min(1), VerifyCommandListSchema).default({}),
});

export const VerifyConfigSchema = z.object({
  version: z.literal(1),
  timeoutMs: z.number().int().min(5_000).max(900_000).optional(),
  slotTimeoutsMs: z
    .object({
      typecheck: z.number().int().min(5_000).max(900_000).optional(),
      lint: z.number().int().min(5_000).max(900_000).optional(),
      unit: z.number().int().min(5_000).max(900_000).optional(),
      e2e: z.number().int().min(5_000).max(900_000).optional(),
    })
    .optional(),
  /** 保护分支 glob；默认 ["main", "master", "release/*", "hotfix/*"] */
  protectedBranches: z.array(z.string().min(1)).optional(),
  /** 追加的纯文档豁免 glob（不可移除内置 DEFAULT_DOCS_ONLY_GLOBS） */
  docsOnlyGlobs: z.array(z.string().min(1)).optional(),
  /** 为 true 时即使仓库无配置/无探测命令也在 L3 强拦显式空 verifyCommands */
  enforceNonEmptyInL3: z.boolean().optional(),
  slots: z.object({
    typecheck: VerifyCommandListSchema.default([]),
    lint: VerifyCommandListSchema.default([]),
    unit: VerifyUnitSlotSchema.default({ byPath: {} }),
    e2e: VerifyE2eSlotSchema.default({ byPath: {} }),
  }),
});
export type VerifyConfig = z.infer<typeof VerifyConfigSchema>;
```

- **回退加载顺序**（对齐 `config-loader.ts:154`）：`<repoRoot>/.baton/verify.{yaml,yml}` → `<repoRoot>/.orchestrator/verify.{yaml,yml}` → Auto-Probe（仅内存推导，不落盘、不执行） → `none`；文件存在但 YAML/Zod 非法时返回 `{ source: "invalid", config: null, errors }`，不崩溃。
- **独立 `matchByPathGlob` 与 `isDocsOnlyScope` 纯函数（修复 F-07）**：
  - **禁止复用** `dag.ts:95` 的并发写锁保守上界 `scopesOverlap`（它会把 `byPath["packages/core/**/*.test.ts"]` 误匹配进 `inScope["packages/core/README.md"]`）。
  - 归一化函数 `expandScopePattern(raw)`：POSIX 归一化去 `./` 与尾 `/`；若**无通配符且 basename 无扩展名**（如 `"docs"`、`"docs/dev"`、`"packages/core"`，且排除 `Makefile`/`Dockerfile`/`LICENSE` 等无扩展名文件）视为目录并展开为 `${norm}/**`。
  - `matchByPathGlob(inScopeEntry, byPathKey)`：
    - 若 `inScopeEntry` 是具体文件路径（如 `"packages/core/README.md"`）：仅当 `matchesGlob(entry, byPathKey)` 为 `true` 时命中；
    - 若 `inScopeEntry` 是目录或通配符（如 `"packages/core"` → `"packages/core/**"`、`src/a/**`）：仅当两者固定前缀互相覆盖且若 `byPathKey` 带后缀约束（如 `*.test.ts`）时 `inScopeEntry` 非冲突后缀才命中（多 key 命中按声明顺序去重合并；无命中时回退 `unit.fast` / `unit.full`）。
  - `DEFAULT_DOCS_ONLY_GLOBS`：`["docs/**", "**/*.md", "**/*.mdx", "**/*.txt", "**/*.rst", "**/README*", "**/CHANGELOG*", "**/LICENSE*"]`。`isDocsOnlyScope` 对 `inScope` 中**每一项**判断：先经目录展开（如 `"docs"` → `"docs/**"`），再要求命中 `DEFAULT_DOCS_ONLY_GLOBS ∪ verifyConfig.docsOnlyGlobs`；任一项不命中即返回 `false`。

### 2.2 零配置 Auto-Probe 规则（4 语言栈，安全静态模板）

实现位于 `packages/core/src/store/verify-config.ts` 的 `probeRepoVerifyConfig(repoRoot)`。**红线（修复 F-07）：**
1. 仅读取标记文件与 `package.json` 的键名/依赖名，**绝不 `spawn` 任何命令**；
2. **绝不读取或拼接 `package.json` `scripts.*` 的原始命令文本**，仅输出静态固定模板。

| 语言栈 | 探测特征 | `typecheck` | `lint` | `unit.fast` / `unit.full` | `e2e` |
| --- | --- | --- | --- | --- | --- |
| **Node** | `package.json`（锁文件 `pnpm-lock.yaml` > `yarn.lock` > `package-lock.json`，默认 `npm`） | `scripts.typecheck` 存在 → `<pm> run typecheck` | `scripts.lint` 存在 → `<pm> run lint` | `scripts["test:quiet"]` 存在 → `<pm> run test:quiet`；否则依赖含 `vitest` → `NO_COLOR=1 CI=true <pmExec> vitest run --reporter=dot --silent=true`；含 `jest` → `NO_COLOR=1 CI=true <pmExec> jest --silent`；否则 `scripts.test` 存在 → `<pm> test` | `scripts["test:e2e"]` → `<pm> run test:e2e`；`scripts["test:e2e-mobile"]` → `<pm> run test:e2e-mobile` |
| **Python** | `pyproject.toml`/`setup.cfg`/`requirements.txt` | 含 `mypy` 配置/依赖 → `mypy .` | 含 `ruff` 配置/依赖 → `ruff check .` | 含 `pytest` 配置/依赖或 `tests/` → `pytest -q` | — |
| **Rust** | `Cargo.toml` | `cargo check --workspace` | 含 clippy/rustfmt 配置 → `cargo clippy --all-targets -- -D warnings` | `cargo test --quiet` | — |
| **Go** | `go.mod` | `go vet ./...` | 存在 `.golangci.yml` → `golangci-lint run` | `go test ./...` | — |

（注：`<pmExec>` 在 pnpm 为 `pnpm exec`、yarn 为 `yarn`、npm 为 `npx --no-install`；`validateProbedCommand(cmd)` 仅允许上述静态可执行前缀，严格拒绝 `` ` ``、`$(`、`;`、`&&`、`||`、`|`、`>`、`<`、`\n`、`\r`、`\0`、`..` 路径逃逸、以及 `-e`/`--eval`/`-c` 内联代码执行参数。）

### 2.3 `MODE_POLICY_TABLE.verificationPolicy`

扩展 `packages/core/src/machine/mode.ts:61` 的 `ModePolicy`（对齐 `allowMergeQueue` 真实语义，修复 F-03）：

```ts
export interface VerificationPolicy {
  readonly allowEmptyForCodeTasks: boolean;
  readonly defaultSlots: readonly VerifySlotName[];
  readonly unitScope: "none" | "byPath" | "byPathOrFast" | "full";
  readonly requireMinimumSlots: boolean;
  readonly deliverProtectedBranchGate: "none" | "warn" | "block_or_confirm";
}
```

| 档位 / `RunMode` | `allowEmptyForCodeTasks` | `defaultSlots` | `unitScope` | `requireMinimumSlots` | `deliverProtectedBranchGate` |
| --- | :---: | --- | --- | :---: | --- |
| **L0 (`none`)** | `true` | `[]` | `none` | `false` | `none` |
| **L1 (`delegation`)** | `true` | `["typecheck", "lint"]` | `none` | `false` | `none` |
| **L2 (`team`)** | `true` | `["typecheck", "lint", "unit"]` | `byPathOrFast` | `false` | `none`（因 `allowMergeQueue=false`，三入口已拦截 deliver） |
| **L3 (`contract`)** | `false` | `["typecheck", "lint", "unit"]` | `byPathOrFast` | `true` | `block_or_confirm` |

### 2.4 `resolveTaskVerifyCommands`、前移字段探测与完整 9 类 `TaskKind` 矩阵（修复 F-01）

#### (A) 原始 `verifyCommands` 是否显式传入的精确探测点

`NewTaskInputSchema.verifyCommands` 带 `.default([])`（`tools-captain.ts:31`），而 `routeCaptainTool` 在 L2019 已先调用 `schema.safeParse(rawInput)`，因此在 `handleTasks`（L916）内检测 `hasOwnProperty` 必然恒为 `true`。**冻结方案**：在 `routeCaptainTool`（`tool-router-captain.ts:2017-2019`）调用 `safeParse` **之前**提取原始标志：

```ts
const rawVerifyProvided =
  name === "orch_tasks" &&
  isPlainObject(rawInput) &&
  rawInput.action === "add" &&
  Array.isArray(rawInput.tasks)
    ? rawInput.tasks.map(
        (t) => isPlainObject(t) && Object.prototype.hasOwnProperty.call(t, "verifyCommands") && t.verifyCommands !== undefined,
      )
    : undefined;
```

将该数组透传给 `handleTasks(engine, parsed.data, callerRef, { verifyCommandsProvided: rawVerifyProvided })`（保持 `NewTaskInputSchema` 100% 向后兼容）。

#### (B) 全部 9 种 `TaskKind` 判定矩阵

| `TaskKind` | 是否豁免 | L3 省略 `verifyCommands` | L3 显式传 `[]`（仓库有配置/探测结果） | L3 显式传 `[]`（空仓无配置/无探测） |
| --- | :---: | --- | --- | --- |
| `research` / `review` / `architecture` | 是 (`read-only-kind`) | `exempt` | `exempt` | `exempt` |
| `implementation` / `repair` / `integration` | 否（除非 `isolation=read-only\|remote-env` 或 `docs-only`） | 自动填充 `typecheck`+`lint`+`unit` | **拦截 `ERR_CONTRACT_VIOLATION`** | `warnings[]` 放行（兼容既有空仓测试） |
| `skeleton`（排除于 `isPhase2WriteKind`，`mode.ts:227`） | 半豁免（阶段一骨架） | 自动填充 `typecheck`+`lint`（不强要求 `unit`） | `warnings[]` 放行（鼓励验证但不阻断极简骨架） | `warnings[]` 放行 |
| `verification` | `isolation=remote-env\|read-only` 时豁免 | 自动填充 `typecheck`+`unit` | `warnings[]`（允许自带断言脚本或后续 amend） | `warnings[]` 放行 |
| `custom` | `isolation=remote-env\|read-only` 或 `docs-only` 时豁免 | 若有探测结果则自动填充 `defaultSlots` | **拦截 `ERR_CONTRACT_VIOLATION`**（`inScope` 非空且非 docs-only） | `warnings[]` 放行 |

> **向后兼容关键保证（修复 F-01）**：实查 `packages/server/test/audit-regressions.test.ts` 有 17 处、`outbox-keepalive.test.ts:229,1868` 等多处既有 L3 集成测试在空 `mkdtemp` 仓库添加 `verifyCommands: []` 或省略的 L3 代码任务。采用 **Config/Probe-Gated Enforcement**：仅当仓库存在有效 `.baton/verify.yaml`（或 `.orchestrator/verify.yaml`）或 Auto-Probe 探测出 ≥1 条命令（或显式设 `enforceNonEmptyInL3: true`）时，才对显式 `[]` 返回 `ERR_CONTRACT_VIOLATION`；空临时仓无配置且无探测结果时降级为 `warnings[]`，零破坏既有测试。

#### (C) `orch_tasks(amend)` 防绕过

`amendTaskInRun`（`packages/core/src/machine/dag.ts:816`）接受可选 `context?: { hasAvailableVerifyCommands?: boolean; verifyConfig?: VerifyConfig | null }`：在 L3 下若 `patch.verifyCommands !== undefined` 且去空后为空数组，按上表同一规则对 `implementation`/`repair`/`integration`/`custom`（非豁免、非 docs-only）且 `hasAvailableVerifyCommands === true` 时返回 `ERR_CONTRACT_VIOLATION`。

### 2.5 `orch_merge(deliver)` 保护分支门禁（锁外 Detached Worktree + 3 入口统一，修复 F-03/F-09）

抽取共享模块 `packages/server/src/merge-deliver.ts` 的 `executeDeliverWithGate()`，**统一接入全部 3 个真实交付入口**：
1. `packages/server/src/tool-router-captain.ts:1784`（`orch_merge(deliver)`）
2. `packages/paseo-plugin/server/rpc-handlers.ts:1443`（`orch.merge.action(deliver)`）
3. `packages/server/src/transport/http-ipc.ts:584,622`（`POST /runs/<runId>/merge { action: "deliver" }`）

**精确执行序列（零锁内长阻塞、零验证旧代码）**：
1. **前置校验（短读，无长锁）**：校验 `MODE_POLICY_TABLE[run.mode].allowMergeQueue === true`（否则 `ERR_TIER_LIMIT`）、`run.status === "active"`、无 `queued/merging/conflict/smoke_failed/failed` 条目；记录 `expectedIntegrationCommit = revParse(refs/heads/${run.integrationBranch})` 与 `targetCommit = revParse(refs/heads/${targetBranch})`。
2. **保护分支判定**：默认 `["main", "master", "release/*", "hotfix/*"]`（可由 `.baton/verify.yaml` 的 `protectedBranches` 覆盖）。未命中或 `skipFullVerify: true`（附非空 `skipReason`）时跳至第 4 步并记审计字段；仓库无配置且 Auto-Probe 为空时降级为 `warnings[]` 并跳至第 4 步。
3. **锁外临时 detached worktree 全量验证**（绝对不在 `state.repoRoot` 旧分支运行，也不持有 `withRunLock`）：
   - 收集必需全量命令集 `requiredCommands = dedupe([...slots.typecheck, ...slots.lint, ...(slots.unit.full ?? slots.unit.fast ?? []), ...(slots.e2e.full ?? [])])`；
   - **精确跳过重跑条件（修复 F-09）**：仅当 `mergeQueue` 最新 `merged` entry 记录的集成提交 SHA === `expectedIntegrationCommit` **且** `run.integrationSmokeCommands` 经归一化后**逐项精确包含**全部 `requiredCommands` 时才视为已覆盖并跳过；
   - 否则创建临时 detached worktree 检出 `expectedIntegrationCommit`（若 `strategy === "merge"`，先执行 `--no-commit --no-ff ${targetCommit}` 试合并；冲突则立即清理并返回 `ERR_INVALID_STATE` 与冲突文件），在临时 worktree 中逐槽位执行命令（带 `DEFAULT_VERIFIER_OUTPUT_BUDGET`），`finally` 必清理 worktree。任一失败返回 `ERR_VERIFY_FAILED` + `{ failedSlot, summary }`（不修改目标分支）。
4. **锁内 CAS 校验并交付**：进入 `withRunLock(runId)` 重新读取 `currentIntegrationCommit`；若 `!== expectedIntegrationCommit` 返回 `ERR_INVALID_STATE`（提示集成队列已推进，请重试）；通过后调用 `deliverToBranch(...)` 并追加 `merge.delivered` 事件。

- **Schema 扩展（Stage 1B / Stage 3）**：
  - `packages/protocol/src/events.ts:160` `merge.delivered` 增加可选：`skippedFullVerify?: boolean`、`skipReason?: string`、`verificationSummary?: string`。
  - `packages/paseo-plugin/shared/rpc.ts:108` `MergeDeliveryResultSchema` 增加可选：`warnings?: string[]`、`failedSlot?: VerifySlotName`、`skippedFullVerify?: boolean`、`skipReason?: string`。
  - `OrchMergeInputSchema` 与 `OrchMergeActionInputSchema` 的 `deliver` 分支增加可选：`skipFullVerify?: boolean`、`skipReason?: string`。

---

## 3. 支柱三：Run Overlay 与 `orch.teams.assist` Typed Patch 架构

### 3.1 `RunOverlaySchema`、安全护栏与全消费点（修复 F-05）

```ts
// packages/protocol/src/team.ts — 禁止覆写 toolPolicy 以防单次运行越权提权
export const TierRouteOverlaySchema = z.object({
  host: z.string().min(1).optional(),
  primary: RouteEndpointSchema.partial().optional(),
  fallback: z.array(FallbackRuleSchema).optional(),
  maxConcurrency: z.number().int().positive().optional(),
});

export const RunOverlaySchema = z.object({
  tiers: z.record(z.string().min(1), TierRouteOverlaySchema).optional(),
  maxConcurrentWriters: z.number().int().positive().optional(),
  reviewQuorum: z.union([z.literal(1), z.literal(2)]).optional(),
  stallTriage: StallTriageConfigSchema.partial().optional(),
});
export type RunOverlay = z.infer<typeof RunOverlaySchema>;
```

- **专用纯函数 `applyRunRouteOverlay(baseProfile, runOverlay)`**（`packages/core/src/machine/routing.ts`，**禁止复用**会因单个残缺 tier 整份静默丢弃覆盖的 `mergeRouteOverlay`）：
  - 若 `runOverlay.tiers[tierId]` 引用了 `baseProfile.tiers` 中不存在的 `tierId` 且缺必填字段，立即返回 `err("ERR_CONTRACT_VIOLATION", ...)`（在 `orch_run(create)` 入口拦截）；
  - 校验目标 `hostPolicy`（`worker-only` / `allowedTiers`）护栏；
  - 逐 tier 深合并（`fallback` 等数组整组替换），永不 mutate 入参、过滤原型污染键。
- **治理安全红线**：
  - `toolPolicy` 已从 `TierRouteOverlaySchema` 移除，禁止单次 Run 放宽权限；
  - `reviewQuorum` **仅允许收紧**：`Math.max(baseQuorum, runOverlay?.reviewQuorum ?? 1) as 1 | 2`，不得降低 L3 `L`/`X` 阶段二写任务双审底线（`mode.ts:246-252`）；
  - `resolveEffectiveMaxConcurrentWriters(state)`：若 `policy.maxConcurrentWriters === null`（L3）且设了 `runOverlay.maxConcurrentWriters`，则取 `runOverlay.maxConcurrentWriters` 且**同时约束并发 `worktree` 写入者**；否则取 `Math.min(policy.maxConcurrentWriters, runOverlay.maxConcurrentWriters ?? Infinity)`。
- **三层优先级**：`RunOverlay > Workspace/Repo > Global`（`RunOverlay` 仅随 `RunState.runOverlay` 存于该 Run snapshot，**绝不**写 `~/.config/baton/` 或 `.baton/teams/`）。
- **全部消费点清单（7 处路由 + 并发/仲裁透传）**：
  - 路由：统一经 `engine.resolveEffectiveRoutes(state)` → `engine-dispatch.ts:1268`、`engine.ts:1667,2814`、`tool-router-captain.ts:604`、`tool-router-member.ts:161`、`stall-triage-runner.ts:1312`、**`packages/paseo-plugin/server/hooks.ts:661`（`resolveDirectMcpForMember`）**；
  - 并发：`dag.ts:731,924`、`engine-dispatch.ts:1355,1548,1758,2163`（含 `evaluateSharedSoftDispatchGate`）；
  - 仲裁：`dag.ts:1202,1373`、`mode.ts:265`、`engine-dispatch.ts:1412,2884`、`tool-router-captain.ts:1844`、`tool-router-member.ts:761`。

### 3.2 `ConfigPatchOpSchema`（强类型）与 4 个内置快捷配方（修复 F-06）

定义于 `packages/protocol/src/config-patch.ts`，消除 `value: z.unknown()` 弱类型缺口并显式声明 `primary.*` 嵌套路径：

```ts
export const TierFieldPatchSchema = z.discriminatedUnion("field", [
  z.object({ field: z.literal("host"), value: z.string().min(1) }),
  z.object({ field: z.literal("primary.provider"), value: z.string().min(1) }),
  z.object({ field: z.literal("primary.model"), value: z.string().min(1) }),
  z.object({ field: z.literal("primary.reasoningEffort"), value: ReasoningEffortSchema.nullable() }),
  z.object({ field: z.literal("fallback"), value: z.array(FallbackRuleSchema) }),
  z.object({ field: z.literal("maxConcurrency"), value: z.number().int().positive() }),
  z.object({ field: z.literal("toolPolicy"), value: z.string().min(1).nullable() }),
  z.object({ field: z.literal("transportMode"), value: TransportModeSchema }),
]);

export const TeamFieldPatchSchema = z.discriminatedUnion("field", [
  z.object({ field: z.literal("description"), value: z.string() }),
  z.object({ field: z.literal("defaultMode"), value: RunModeSchema }),
  z.object({ field: z.literal("defaultGate"), value: HumanGateSchema }),
  z.object({ field: z.literal("mergeStrategy"), value: MergeStrategySchema }),
  z.object({ field: z.literal("language"), value: PromptLanguageSchema }),
  z.object({ field: z.literal("orchestratorTier"), value: z.string().min(1) }),
  z.object({ field: z.literal("maxActiveMembers"), value: z.number().int().positive() }),
]);

export const ConfigPatchOpSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("set_tier_route"), tierId: z.string().min(1), route: TierRouteSpecSchema }),
  z.object({ op: z.literal("update_tier_field"), tierId: z.string().min(1) }).and(TierFieldPatchSchema),
  z.object({ op: z.literal("upsert_anchor"), teamName: z.string().min(1), anchor: AnchorRoleSpecSchema }),
  z.object({ op: z.literal("upsert_dynamic_role"), teamName: z.string().min(1), dynamicRole: DynamicRoleTemplateSchema }),
  z.object({ op: z.literal("remove_role"), teamName: z.string().min(1), roleKind: z.enum(["anchor", "dynamic"]), identifier: z.string().min(1) }),
  z.object({ op: z.literal("set_team_field"), teamName: z.string().min(1) }).and(TeamFieldPatchSchema),
  z.object({ op: z.literal("set_stall_triage"), patch: StallTriageConfigSchema.partial() }),
]);
export type ConfigPatchOp = z.infer<typeof ConfigPatchOpSchema>;

export const AssistRecipeIdSchema = z.enum(["cost_saver", "max_quality", "fast_iteration", "enable_hetero_review"]);
```

> **能力边界**：7 类受限 Op **不支持**新建/删除团队、增改 `team.tiers` 定义或编辑 `profile.hosts`（`worker-only`/`allowedTiers`）。若用户要求超出此范围，`mode="patch"` 下禁止静默降级写盘，应返回 `validation.ok: false` 并提示使用表单手动编辑或切换 `mode="full"`。

#### 4 个内置快捷配方（使用真实 `SHARED_TIERS`：`packages/paseo-plugin/shared/settings.ts:78-171`）

| 配方 ID | 目标意图 | `ConfigPatchOp[]` 生成规则 | 边界/降级语义 |
| --- | --- | --- | --- |
| `cost_saver` | 降本运行 | 将 `fast-coder`、`fast-mechanical`、`fast-researcher`、`fast-verifier`、`planner-fast` 的 `primary.reasoningEffort` 降至 `"low"`（若同 provider 在线目录含低成本备选则切换）；`stallTriage.reasoningEffort="low"` | 绝不降级 `security-principal`、`hetero-reviewer`；无低成本备选记 warning |
| `max_quality` | 质量优先 | 将 `architect-brain`、`core-builder`、`security-principal` 的 `primary.reasoningEffort` 提至 `"high"`；设 `defaultMode="contract"`、`defaultGate="risk-gate"` | provider 不支持 `reasoningEffort` 时跳过并记 warning |
| `fast_iteration` | 快速迭代 | 设 `defaultMode="team"`、`defaultGate="brief-confirm"`；写层 `maxConcurrency` 上调（≤6）；`fast-mechanical` 设 `reasoningEffort="low"` | 保持 `stallTriage.enabled=true` |
| `enable_hetero_review` | 异构独立审查 | 为 `hetero-reviewer` / 审查 anchor 优先绑定与 `core-builder` **不同 provider** 的在线就绪模型 | 仅 1 个 ready provider 时退回同 provider 不同 model 并记 warning；无备选则 `validation.errors` 阻断 |

### 3.3 `orch_config_propose_patch` 传输协议与 Dry-Run 校验管线（修复 F-02/F-08/F-09）

#### (A) 冻结 `mode="patch"` 的 LLM 生成链路（封死 `orch_config_save` 旁路）

- 改造 `packages/paseo-plugin/server/hooks.ts:491-528,745` 与 `packages/paseo-plugin/index.server.ts:490-507`：
  1. 向 `team-designer` 额外注入受限草稿工具 `orch_config_propose_patch`（入参 `{ ops: ConfigPatchOp[], rationale?: string }`），仅写入该 `agentId` 对应的 **turn-scoped 内存草稿槽**，绝不落盘；
  2. `rpc-handlers.ts` 在启动 `mode="patch"` turn 前登记 `activePatchTurns.set(agentId, draftSession)`（`finally` 清理）；`orch_config_save` 命中该 map 时**硬拦截并返回错误**：`ERR_CONTRACT_VIOLATION: Direct orch_config_save is forbidden in patch mode; call orch_config_propose_patch instead.`；
  3. 仅当 `mode="patch"` 时向消息前置短约束提示要求调用 `orch_config_propose_patch`；
  4. **纯函数 `recipeId` 路径不创建/不复用真实 Designer Agent**，直接同步调用 `buildRecipePatchOps` + Dry-Run 校验并返回结果。

#### (B) `config-assist-validator.ts` 纯依赖注入管线

位于 `packages/server/src/config-assist-validator.ts`（**仅依赖 `@baton/protocol` 与 `@baton/core`，严禁反向导入 `paseo-plugin`**）：

```ts
export interface RunConfigAssistDryRunDeps {
  baseTeams: readonly TeamTopology[];
  baseProfile: HostRouteProfile;
  /** 合并来源时保留 driver.listProviders()（paseo-driver.ts:291）的 supportsReadOnlySandbox，不得被 LaunchCandidate 覆盖 */
  providers: readonly ProviderCatalogEntry[];
  hosts: readonly HostInfo[];
  /** LLM 模式传入；recipe 模式直接传确定性初始 ops 且 allowRetry=false */
  generatePatchOps: (ctx: { attempt: 0 | 1; previousErrors?: readonly string[] }) => Promise<ConfigPatchOp[]>;
  allowRetry: boolean;
}
```

校验步骤（全部在 `structuredClone` 副本上执行，零写盘）：
1. `ConfigPatchOpSchema` 与变更后 `TeamTopologySchema`/`HostRouteProfileSchema` 校验；
2. 顺序应用 `applyConfigPatchOps` 并执行 `validateTopologyAgainstRoutes`（`config-loader.ts:285`）；
3. 实时在线校验：对受影响 tier 检查 `host` 在线、`provider` ready、`model` 存在（空目录记 warning 不误杀）；
4. 只读沙箱校验：`stallTriage.enabled !== false` 时校验 `stallTriage.tier` 不在 `HIGH_COST_TIER_BLOCKLIST`（`routing.ts:329`）且 `capabilities.supportsReadOnlySandbox !== false`（保留 `driver.listProviders()` 权威值，不被 `readProviderSnapshot` 覆盖）；
5. 失败且 `allowRetry && attempt === 0` 时携带精简结构化错误清单**自愈重试 1 次**；再次失败返回 `validation.ok = false` 与 `errors[]`。

### 3.4 向后兼容 RPC 扩展与原子 `orch.teams.assist.apply`（修复 F-02/F-06）

- **`OrchTeamsAssistInputSchema`（`rpc.ts:423`）**：
  - `message` 放宽为 `z.string().min(1).optional()`；新增 `mode?: "patch" | "full"`、`recipeId?: AssistRecipeId`、`teamsRevision?: string | null`、`routesRevision?: string | null`；加 `.refine((v) => Boolean(v.message?.trim() || v.recipeId))`。
- **`OrchTeamsAssistOutputSchema` / `StatusOutputSchema`（`rpc.ts:434,461`）**：
  - `agentId` 与 `workspaceId` 放宽为 `.optional()`（`recipeId` 纯函数模式省略两者，不伪造会话；legacy/LLM 模式仍必有）；
  - 新增全部 optional 字段：`mode?: "patch" | "full"`、`patchOps?: ConfigPatchOp[]`、`diffSummary?: SemanticDiffEntry[]`、`validation?: DryRunValidation`、`requiresApply?: boolean`、`candidateTeams?: TeamTopology[]`、`candidateProfile?: HostRouteProfile`、`teamsRevision?: string | null`、`routesRevision?: string | null`（对齐 `orch.teams.save`/`orch.routes.save` 的 `revision` 语义）。
- **新增原子应用 RPC `orch.teams.assist.apply`**：
  - 入参：`{ jobId: string, teamsRevision?: string | null, routesRevision?: string | null }`；
  - 语义：服务端持有串行写锁，**先同时校验两份 revision**（任一失配整体返回 `ERR_CONFLICT`，零部分落盘），再写入 `candidateTeams`/`candidateProfile` 并更新 `overlay`，返回 `{ ok, saved: true, teams, profile, teamsRevision, routesRevision }`；过期或 `validation.ok !== true` 的 job 拒绝应用。

### 3.5 `TeamsScreen` 抽屉交互状态机与防竞态时序（修复 F-02/F-06）

```mermaid
stateDiagram-v2
  [*] --> idle
  idle --> submitting: 发送提示 / 点击配方芯片
  submitting --> polling: status == "running"
  submitting --> preview_valid: patch && validation.ok
  submitting --> preview_blocked: patch && !validation.ok
  submitting --> legacy_completed: mode == "full"
  submitting --> error: RPC 失败
  polling --> preview_valid: 轮询完成 (patch && ok)
  polling --> preview_blocked: 轮询完成 (patch && !ok)
  polling --> legacy_completed: 轮询完成 (full)
  polling --> error: 轮询超时/失败
  preview_valid --> applying: 点击「应用修改」
  preview_valid --> discarded: 点击「放弃」
  preview_blocked --> discarded: 点击「放弃」
  preview_blocked --> submitting: 修改提示重试
  applying --> applied: orch.teams.assist.apply 成功
  applying --> preview_valid: ERR_CONFLICT / 失败（保留预览）
  applied --> idle
  discarded --> idle
  legacy_completed --> idle
  error --> idle
```

- **零静默覆写**：`mode === "patch" && requiresApply === true` 时，`TeamsScreen.tsx:851` 严禁自动 `setTeamsDraft`/`setRoutesDraft`。
- **应用成功防 auto-save 竞态时序**（针对 `TeamsScreen.tsx:988-1075` 500ms debounced `useEffect`）：
  1. `cancelPendingSaves()` 并递增 `saveSeqRef` 使在途定时器失效；
  2. 先同步写入 `lastSavedTeamsJsonRef`/`lastSavedRoutesJsonRef` 与 `teamsRevisionRef`/`routesRevisionRef`；
  3. 再调用 `setTeamsDraft`/`setRoutesDraft` 与 `resetStableIds`；
  4. 最后 `invalidateQueries` 刷新 `teams`/`routes`/`catalog`。
- **UI 细节**：仅当 `Boolean(assistAgentId)` 时渲染「打开会话」按钮；保留 `teams-assist-toggle-btn`/`teams-assist-card`/`teams-assist-close-btn`/`teams-assist-send`，新增 `teams-assist-recipe-<id>`、`teams-assist-diff-list`、`teams-assist-validation-banner`、`teams-assist-apply-btn`、`teams-assist-discard-btn`；窄屏 `390×844` 零横向溢出、`minHeight>=44`、双主题 WCAG AA（复用 `resolveReadableTextOnSurface`/`resolveSolidButtonForeground`）、全部新文案入 `i18n.ts`（过 `pnpm lint:ui-i18n`）。

---

## 4. 分阶段实现切分蓝图（严格互斥 `inScope`）

| Stage | 目标 | 精确 `inScope` 文件清单 | 验收用例清单 |
| --- | --- | --- | --- |
| **Stage 1A** | `test:quiet`、CI 双 job、Verifier 与 MergeQueue 输出预算 | `package.json`<br>`.github/workflows/ci.yml`<br>`packages/protocol/src/task.ts`<br>`packages/isolation/src/verifier.ts`<br>`packages/isolation/src/merge-queue.ts`<br>`packages/isolation/test/verifier.test.ts` | 1. `pnpm test:quiet packages/protocol/test/` 退出 0 且无 `--silent` 报错<br>2. 全量 `pnpm test:quiet` 输出 `< 2048B`<br>3. CI YAML 含 4 路 matrix、path filter、Electron Paseo CLI 降级/跳过规则与失败 artifact 上传<br>4. `runShellCommand` 无 `outputBudget` 时保持 `4096B` tail；`verifyGitDiffTask` 与 `merge-queue.ts:258` 启用预算且覆盖空行/prefix 溢出兜底 |
| **Stage 1B** | 协议层 Schema 冻结（Verify / RunOverlay / ConfigPatch / Events） | `packages/protocol/src/verify.ts`（新）<br>`packages/protocol/src/config-patch.ts`（新）<br>`packages/protocol/src/team.ts`<br>`packages/protocol/src/run.ts`<br>`packages/protocol/src/events.ts`<br>`packages/protocol/src/tools-captain.ts`<br>`packages/protocol/src/index.ts`<br>`packages/protocol/test/` | 1. 强类型 `ConfigPatchOpSchema`（含 `primary.*` 映射，无 `z.unknown()`）、`RunOverlaySchema`（无 `toolPolicy`）、`VerifyConfigSchema`、`merge.delivered` 审计字段单测全绿<br>2. 旧 `RunState`/`TaskContract`/`NewTaskInput` JSON 无损兼容<br>3. `pnpm typecheck` 全仓通过 |
| **Stage 2A** | Core 纯逻辑：Verify/Auto-Probe、路径匹配、`verificationPolicy`、`applyRunRouteOverlay`、Patch/Diff/Recipes | `packages/core/src/store/verify-config.ts`（新）<br>`packages/core/src/store/config-loader.ts`<br>`packages/core/src/machine/mode.ts`<br>`packages/core/src/machine/routing.ts`<br>`packages/core/src/machine/dag.ts`<br>`packages/core/src/machine/config-patch.ts`（新）<br>`packages/core/src/index.ts`<br>`packages/core/test/` | 1. `.baton/verify.yaml` 优先、`.orchestrator/verify.yaml` 回退、非法 YAML 降级<br>2. 4 栈 auto-probe（零 spawn、不拼接 `scripts.*`、禁 `-e`/`-c`）<br>3. `matchByPathGlob` 与 `isDocsOnlyScope`（含 `"docs"` 目录字面量与嵌套 `**/*.md`）<br>4. 9 种 `TaskKind` + 空仓兼容 + `amendTaskInRun` 防绕过<br>5. `applyRunRouteOverlay` 未知 tier 报错、`reviewQuorum` 禁降级双审<br>6. 真实 tier 名的 4 配方与 7 类 Op 单测全绿 |
| **Stage 2B** | Server 接入：前移字段探测、RunOverlay 全消费点、锁外 Detached Worktree 3 入口 Deliver、纯 DI Validator | `packages/server/src/engine.ts`<br>`packages/server/src/engine-dispatch.ts`<br>`packages/server/src/tool-router-captain.ts`<br>`packages/server/src/tool-router-member.ts`<br>`packages/server/src/stall-triage-runner.ts`<br>`packages/server/src/transport/http-ipc.ts`<br>`packages/server/src/error-remediation.ts`<br>`packages/server/src/merge-deliver.ts`（新）<br>`packages/server/src/config-assist-validator.ts`（新）<br>`packages/server/test/` | 1. `routeCaptainTool` 在 `safeParse` 前正确探测 `verifyCommandsProvided`；既有 17+ 空临时仓 L3 单测全绿<br>2. `orch_merge(deliver)` 与 `http-ipc` 在锁外临时 detached worktree 验 `integrationBranch`、CAS 防漂移、精确覆盖跳过规则<br>3. `runOverlay` 零落盘且 `maxConcurrentWriters`/`reviewQuorum` 全消费点生效<br>4. `config-assist-validator.ts`（无 `paseo-plugin` 依赖）mock 测试 1-retry 自愈与 `supportsReadOnlySandbox` 保留 |
| **Stage 3** | Plugin Hooks/RPC/UI、原子 Apply、Dogfooding 配置与 E2E 回归 | `.baton/verify.yaml`（新）<br>`packages/paseo-plugin/shared/rpc.ts`<br>`packages/paseo-plugin/server/rpc-handlers.ts`<br>`packages/paseo-plugin/server/hooks.ts`<br>`packages/paseo-plugin/index.server.ts`<br>`packages/paseo-plugin/client/screens/TeamsScreen.tsx`<br>`packages/paseo-plugin/client/i18n.ts`<br>`packages/paseo-plugin/test/`<br>`e2e/mobile-web/tests/` | 1. `mode="patch"` 下硬拦截 `orch_config_save`，`orch_config_propose_patch` 写内存草稿槽；`hooks.ts:661` 叠加 `runOverlay`<br>2. `recipeId` 免启动 Agent 同步返回 Diff 且不污染 `assistAgentId`<br>3. `orch.teams.assist.apply` 双 revision 校验原子提交；`TeamsScreen` 先 `cancelPendingSaves` 再更新 ref/draft<br>4. `orch.merge.action(deliver)` 复用 `executeDeliverWithGate`<br>5. `pnpm lint:ui-i18n`、`pnpm lint:paseo-dom`、`pnpm build`、`pnpm test:quiet` 与 4 路 `pnpm test:e2e-mobile` 全绿 |

> **调度依赖**：`Stage 1A` ∥ `Stage 1B` → `Stage 2A` → `Stage 2B` → `Stage 3`；各 Stage 文件清单严格互斥，无跨包循环依赖。
