# Baton Paseo Plugin

> 完整使用手册：[docs/USER_GUIDE.md](../../docs/USER_GUIDE.md)。

Baton provides the Paseo server runtime adapter and a cross-platform React Native UI for team orchestration (formerly Orchestrator). The manifest id is `baton`; all workspace packages use `@baton/*`. Compatibility identifiers (`orch_*` / `member_*` tools, `<orchestrator_inbox>` XML, `orch.*` RPCs and `orchestrator.teamConfig` workspace metadata) remain stable.

## Configuration

- **One flat `TeamTopology`:** `id`, presentation and run defaults, an optional `defaultCaptainProfileId`, and a single flat `roles: TeamRole[]`.
- **Native Paseo AgentProfile:** an enabled role can carry `profileId`. At dispatch, Baton resolves that exact profile through the selected **target host SDK** (including IPv4/TCP relay `PaseoApi` for remote hosts), reads `config.agentProfiles`, and copies native provider/model/mode/thinking/feature/options and the Profile system prompt. Baton then **appends** its task contract and orchestration MCP without replacing the Profile prompt or external MCP entries. Paseo 0.22.4 has **no `profileId` create-API argument**; reading and copying native fields is the installed API's actual inheritance mechanism, not a guessed pointer.
- **No-Profile default:** a role requires `provider` + `model`, with optional `thinking`, `host` defaulting to `local`, and the host OS inherited automatically. `maxConcurrency: 1` is a singleton (`id`); larger pools instantiate `id-1..N`. `enabledInModes`, `permissions`, `allowBash` and `whenToUse` stay on the role.
- **Failures stay attributable:** the exact role reports `ERR_ROLE_UNRESOLVED` for a missing/unreadable native profile. There is no fallback-model chain, no capability-tier promotion, and no cross-model upgrade tool; use a specialist or `orch_tasks(reassign)` instead.
- **Safe migration:** `configDir` resolves the preferred Baton path, with existing legacy paths considered once during startup migration. `logical-teams.json`, `host-routes.json` and `routes.yaml` are merged into flat `teams.json`; legacy `profile` entries stay as JSON passthrough/observation hints, never a model fallback fan-out. Corrupt or missing inputs yield warnings and safe defaults rather than a daemon startup crash.
- **Global MCP listener:** plugin host Settings `id: "mcp"`, `scope: "host"` stores only `mcpAdvertiseHost` (default `127.0.0.1`) and `mcpPort` (default `18787`). `server.registerSettings(mcpSettingsDefinition)` feeds all local/remote MCP endpoints. These values never belong to a team template.
- **Workspace team:** `orchestrator.teamConfig` freezes `version`, `id`, `baseTemplate`, `topology` and timestamps. It does **not** bind per-role models or a Captain OCC profile; the optional one-click start selection is `defaultCaptainProfileId` or the explicit `orch.captain.create` `profileId`.

## Preserved agile state machine

The shipped hardening keeps all five core roles intact, without early contract-epoch or test-anti-cheat work:

| Role | Permissions | `allowBash` | Concurrency | Modes |
| --- | --- | --- | --- | --- |
| `captain` | `read-only` | `false` | 1 | none / delegation / team / contract |
| `researcher` | `read-only` | `false` | 1 | none / delegation / team / contract |
| `tech-lead` | `write` | `true` | 1 | team / contract |
| `engineer` | `write` | `true` | 3 | team / contract |
| `debugger` | `write` | `true` | 1 | team / contract |
| `reviewer` | `read-only` | `false` | 1 | team / contract |
| `specialist` | `write` | `true` | 1 | none / delegation / team / contract |

- L0–L3 input aliases normalize to the fixed state-machine ids `none` (solo), `delegation` (L1), `team` (L2), and `contract` (L3). Run start freezes mode and enabled roles; the Captain prompt exposes only that policy.
- L1/L2 use shared-soft `inScope` locks; L2 requires a run-wide reviewer pass based on `runBaseHead`.
- L3 uses a mandatory independent `engineer` test-author in phase two, disjoint `inScope`, `mergeAfter`, ordinary `reviewQuorum=0` / high-risk `reviewQuorum=1`, first-failure in-place Engineer self-healing, second-failure worktree-preserving Debugger handoff, and a final run-wide reviewer pass.

## Runtime surfaces

- `server/`: engine/runtime wiring, `PaseoHostDriver`, local and remote profile resolution, prompt injection that merges additive fragments while avoiding duplicates, shared-global MCP settings, safe configuration migration, worktrees, verification, delivery and lifecycle hooks.
- `client/`: `TeamsScreen` master/detail character-and-host profile editor; launch wizard with optional Captain native Profile choice; responsive command center, run pill, task cards and inbox cards with inline note reading. All strings go through `client/i18n.ts` (English and Chinese).
- `shared/`: Zod contracts, flat settings and MCP settings, RPC/subscription declarations and UI view models. `@baton/protocol` has no `node:` imports; client code has no DOM/HTML or hardcoded CJK outside its dictionary.
- Verification commands: `pnpm build`, `pnpm typecheck`, `pnpm lint:paseo-dom`, `pnpm lint:ui-i18n`, `pnpm test`, and `pnpm test:e2e-mobile`.

Evidence files (`e2e/mobile-web/evidence-*.json`) are historical snapshots, not contractual status claims; rerun the complete gates above to verify the current tree.

## References

- [README.md](../../README.md)
- [docs/USER_GUIDE.md](../../docs/USER_GUIDE.md)
- [docs/DESIGN_PHILOSOPHY.md](../../docs/DESIGN_PHILOSOPHY.md)
- [CONTRIBUTING.md](../../CONTRIBUTING.md)
- [docs/AUTOMATION_TESTING_RUNBOOK.md](../../docs/AUTOMATION_TESTING_RUNBOOK.md)
- [e2e/mobile-web/README.md](../../e2e/mobile-web/README.md)
