# Changelog

## [2.0.0-next.7] (unreleased) — pre-release

Correct results for three graph tools. Users who read communities, modularity or weighted paths should upgrade.

- **`graph.community_detect` returned connected components, not communities.** Two dense groups joined by one relation came back as one. It now uses Louvain, and `algorithm` is `'louvain'`.
- **`graph.modularity` was wrong**, and divided by the relations of the whole table even with a `filter`. It now follows the definition.
- **`graph.weighted_path`:** `cheapest` missed targets a few relations away, `combined` could go round in circles, and a call without `weight_column` failed.
- **Names with an apostrophe** failed in paths and modularity; names with a comma split a path in two.

## [2.0.0-next.6] (2026-12-23) — pre-release (`npm i @seed-ship/duckdb-mcp-native@next`)

Correct `LEFT JOIN` results and a completed security review of the DuckDB 2.x line. Users of earlier 2.0.0 pre-releases should upgrade.

- **Wrong results:** the two DuckDB 2.0.1 optimizer passes behind duckdb#27641 and duckdb#27652 are turned off by default. Some joins are slower.
- **Confirmation gate and sandbox filter (security):** both now read SQL text the way DuckDB 2.x does, including the forms of `WITH` that only 2.x accepts, and the sandbox filter also refuses the statements DuckDB 2.x added to connect to other systems or manage extensions. The confirmation gate of 1.7.x does not have this difference.
- **Engine connector:** `@duckdb/node-api` `2.0.1-r.1` → `2.0.1-r.2` (exact pin). Hosts that use their own `@duckdb/node-api` must move to the same version. Closing a connection while a query runs no longer stops the process.

## [2.0.0-next.5] (2026-12-23) — pre-release (`npm i @seed-ship/duckdb-mcp-native@next`)

Same security update as 1.7.8, on the DuckDB 2.0.1 line. Users of earlier 2.0.0 pre-releases should upgrade.

- **Content sent by an attached server (high)** could be taken for the name of a local file, which was then read and deleted.
- **A WebSocket or TCP server (high)** could stop or block the whole process.
- HTTP redirects are followed only within the same server; the cache folder must be private; values in server URLs are hidden in logs and results.
- **HTTP servers are attached with the standard MCP protocol.** A server that only has the former private endpoints can no longer be attached.
- `federate_query` and `mcp://` addresses in SQL are removed from the bundled server, where neither worked.
- The row limit applies to every read query, failed tool calls are flagged with `isError`, and files can be loaded into a space.

Details and upgrade notes: the 1.7.8 entry in the [`main` changelog](https://github.com/theseedship/duckdb_mcp_node/blob/main/docs/CHANGELOG.md). Known issues of 2.0.0-next.1 are unchanged.

## [2.0.0-next.4] (2026-12-23) — pre-release (`npm i @seed-ship/duckdb-mcp-native@next`)

Same security update as 1.7.7, on the DuckDB 2.0.1 line. Users of earlier 2.0.0 pre-releases should upgrade.

- **SQL injection through tool arguments (high):** the row limit of `query_duckdb` and `query_hybrid`, the `filter` of the graph tools, and the names and settings of the DuckLake and MotherDuck tools are now validated or escaped.
- **Confirmation gate (high):** in production mode, more SQL forms that change or remove data now ask for a confirmation, including the data-modifying `WITH` clauses of DuckDB 2.x, and so do tools that replace an existing table.
- `json_to_parquet` no longer writes to a table named by the caller; DuckLake `rollback` is transactional, on a connection of its own so that concurrent queries are not affected.

Details and upgrade notes: the 1.7.6 and 1.7.7 entries in the [`main` changelog](https://github.com/theseedship/duckdb_mcp_node/blob/main/docs/CHANGELOG.md).

## [2.0.0-next.3] (2026-12-23) — pre-release (`npm i @seed-ship/duckdb-mcp-native@next`)

Same security update as 1.7.5, on the DuckDB 2.0.1 line. Users of 2.0.0-next.1 and next.2 should upgrade.

- **`attach_mcp` allowlist bypass (critical)** and missing allowlist in `mcpAttach` and VFS `autoConnect`; attached stdio servers no longer receive the whole host environment (`MCP_STDIO_ENV_ALLOWLIST`).
- **SQL injection in `createTableFromJSON` (high)**; rows are now appended in bulk.
- `detach_mcp` stops every process started by `attach_mcp`.
- `axios` floor `^1.23.0`; lockfile refresh, 0 `npm audit` vulnerabilities.

Details and upgrade notes: the 1.7.5 entry in the [`main` changelog](https://github.com/theseedship/duckdb_mcp_node/blob/main/docs/CHANGELOG.md). Known issues of 2.0.0-next.1 are unchanged.

## [2.0.0-next.2] (2026-12-05) — pre-release (`npm i @seed-ship/duckdb-mcp-native@next`)

Same dependency security update as 1.7.4, on the DuckDB 2.0.1 line: `ws` `^8.23.1` and `zod` `^4.6.7` floors; lockfile refresh for `hono`, `@hono/node-server`, `body-parser`, `fast-uri`, `cross-spawn`, `follow-redirects`; dev `happy-dom` ^21.0.4. No source change; known issues of 2.0.0-next.1 unchanged.

## [2.0.0-next.1] (2026-11-25) — pre-release (`npm i @seed-ship/duckdb-mcp-native@next`)

Pre-release on **DuckDB 2.0.1** for host qualification. `latest` stays on 1.7.x (DuckDB 1.5.6).

### Breaking

- **Engine:** `@duckdb/node-api` `1.5.6-r.2` → `2.0.1-r.1` (exact pin). Hosts that use their own `@duckdb/node-api` must move to the same version.
- **SQL/PGQ grammar is opt-in per connection on DuckDB 2.x.** The service enables it on its own connection before the sandbox locks the configuration. Hosts that open their own connections must run `SET active_grammar_extensions = ['duckpgq']` on **each** connection, or `CREATE PROPERTY GRAPH` / `GRAPH_TABLE` fail with a parser error.
- **Storage:** `.duckdb` files created by 2.0.1 cannot be opened by DuckDB 1.5.x. Existing 1.5.x files open and stay readable by 1.5.x after 2.0.1 writes; a rollback of new files needs an export or `STORAGE_VERSION 'v1.5.0'` at creation.

### Security

- **Environment credentials on DuckDB 2.0.1.** A plain `RESET` no longer clears the `s3_*` values imported from `AWS_*`, so `current_setting('s3_secret_access_key')` returned the environment value in `strict` and `no-local-fs`. The hardened levels now use `RESET GLOBAL`, which also clears them for every connection of the instance (a plain `RESET` was session-scoped on 1.5.x and 2.0.0 as well). Published 1.7.x releases are not affected.

### Known issues (why this is not `latest` yet)

- DuckDB 2.0.1 still returns wrong results for [duckdb#27641](https://github.com/duckdb/duckdb/issues/27641) (`sum()` over a LEFT JOIN with an empty side) and [duckdb#27652](https://github.com/duckdb/duckdb/issues/27652) (outer-join simplification).
- The 2.0 statement surface (extension repositories, `CONNECT`, `IN connection` secrets) has only spot checks against the sandbox, not a full review.
- MotherDuck support for 2.0 clients is unverified. No DuckPGQ build for macOS x86_64.

See [docs/CHANGELOG.md](docs/CHANGELOG.md) for details.

## [1.7.3] (2026-10-22)

### Changed

- **security (forward-compatible):** the hardened levels now reset the environment-derived S3 settings unconditionally. On DuckDB 2.0 these legacy settings are no longer listed by `duckdb_settings()` while `current_setting()` still returns the imported values, so the 1.7.2 listing-based reset would have silently done nothing there. Behaviour on DuckDB 1.5.6 is unchanged.
- **deps:** Vitest tooling 4.1.11 → 4.1.12 (dev only); clears the remaining moderate `npm audit` advisories.
- **duckpgq:** the message shown when no community binary exists no longer claims DuckDB 1.4.x; it names the actual cause (no build for this engine version / platform).

## [1.7.2] (2026-10-22)

### Security

Fixes for weaknesses in the 1.7.0 sandbox, found by an internal review after 1.7.1. Upgrade from 1.7.0 and 1.7.1.

- **Credentials readable by SQL (1.7.0, 1.7.1).** When S3 was configured and `AWS_*`, `DUCKDB_S3_*` or `HTTP_PROXY` variables were present in the process environment, SQL could read those values back with `current_setting()`, even in `strict` mode. They are now reset before the configuration is locked. If untrusted SQL could reach such a deployment, rotate those credentials.
- **Statement gate gaps (1.7.0, 1.7.1).** `INSTALL` / `LOAD` / `ATTACH` could slip past the lexical gate behind invisible characters or an `EXPLAIN` prefix. The engine settings still blocked file, network and extension effects, so these were gate gaps rather than confirmed sandbox escapes. The gate is fixed; it remains defence in depth.
- **`MCP_SECURITY_MODE` typos (1.7.0, 1.7.1).** `Production`, ` production` or `production\r` were silently treated as development, leaving the sandbox and the confirmation gate off. These now count as production.
- **`json_to_parquet` (1.7.0, 1.7.1)** created missing directories (directories only) at a caller-chosen path even with a sandbox active. It no longer does.
- Documentation: the statement-gate wording was too absolute and the temporary-directory behaviour of `strict` was undocumented; both are corrected.

### Upgrade notes: startup can now fail

- Any `MCP_SECURITY_MODE` other than `production`, `development` or empty (for example `prod`, `true`, `staging`), and the misspelled variable `MCP_SECURITY_MODEL`, now stop the server and `DuckDBService.initialize()` with a clear error. Before, such deployments ran with no protection and no message. Set the value to `production`.

See [docs/CHANGELOG.md](docs/CHANGELOG.md) for details.

## [1.7.1] (2026-10-22)

### Changed

- **duckdb:** Upgrade DuckDB 1.5.4 → 1.5.6 (`@duckdb/node-api` `1.5.4-r.1` → `1.5.6-r.2`, exact pin retained). This includes the upstream 1.5.5 and 1.5.6 bug-fix releases (1.5.5 backported out-of-bounds fixes, [duckdb/duckdb#23197](https://github.com/duckdb/duckdb/pull/23197)); 1.5.5 has no DuckPGQ build, so the package moves from 1.5.4 straight to 1.5.6.
- **duckpgq:** The community build for DuckDB 1.5.x is now `61f5d082` (was `f386a6cf` on 1.5.4); the capability report stays at 15/20 ✅ with identical results.
- 564 tests pass and 26 are skipped on 1.5.6, the same counts as on 1.5.4; the engine sandbox (`MCP_SANDBOX`) tests behave identically.
- **onager:** The community build resolved for 1.5.6 is `0.4.0` (`ab472a7`); `onagerLoaded` and the documented graceful degradation are unchanged.
- **deps:** Refresh dependencies to clear `npm audit` findings published after 1.7.0 (lockfile only, the declared ranges are unchanged): `@modelcontextprotocol/sdk` 1.30.0 → 1.32.1 (two high advisories), `follow-redirects` 1.16.1, `proxy-addr` 2.0.8 (critical, reached through Express), `hono` 4.13.13, `ip-address` 10.7.4, plus patch updates of the dev-only Vite, Rolldown, PostCSS, nanoid and source-map-js. `npm audit --audit-level=high` is clean again; four moderate advisories remain in the dev-only Vitest tooling.

See [docs/CHANGELOG.md](docs/CHANGELOG.md) for the validation details.

## [1.7.0] (2026-10-03)

### Security

- Strengthen the production SQL security policy and initialization safeguards.
- Upgrade from 1.6.2 or earlier, enable `MCP_SECURITY_MODE=production` or `MCP_SANDBOX=strict` for untrusted SQL, and restart the process.
- Strict mode disables external data access, including S3. Review the compatibility notes before upgrading.
- Refresh compatible transitive dependencies for registry audit fixes.
- Thanks to **Zureno** for coordinated disclosure.

See [docs/CHANGELOG.md](docs/CHANGELOG.md) for upgrade notes.

## [1.6.2] (2026-09-14)

### Release

- Retry npm publication after 1.6.1 was rejected by the registry; 1.6.1 was not published to npm.
- Version and documentation update only; dependencies and runtime code are unchanged from the validated 1.6.1 candidate. DuckDB remains pinned to `1.5.4-r.1`.

## [1.6.1] (2026-09-14)

### Fixes

- Refresh MCP SDK (1.30.0), Axios, dotenv, ws, Zod, and compatible development dependencies; retain the exact `@duckdb/node-api@1.5.4-r.1` pin for DuckPGQ.
- Use Node.js 22 and blocking quality checks for npm publication.
- Update the README, compatibility documentation, and release instructions.

Validation: 514 tests passed and 24 skipped on Node.js 20, 22, and 24; native DuckPGQ/Onager and MCP stdio checks passed. Lockfile audits reported zero vulnerabilities.

See [docs/CHANGELOG.md](docs/CHANGELOG.md) for details.

## [1.6.0](https://github.com/theseedship/duckdb_mcp_node/compare/v1.5.0...v1.6.0) (2026-07-03)

### Features

- **onager:** optional loading of the Onager graph-analytics extension (`ENABLE_ONAGER=true`) — ~65 native graph table functions (betweenness, louvain, dijkstra, link prediction, …) with graceful degradation + `DuckDBService.onagerLoaded` getter
- **docs:** deep documentation overhaul — Onager section, DuckLake-emulation honesty note, MotherDuck 1.5.4 support refresh (tools back inside supported window), env-vars table, CLAUDE.md status
- 514 tests pass (+4 Onager loading tests)

See `docs/CHANGELOG.md` for the full detailed entry.

## [1.5.0](https://github.com/theseedship/duckdb_mcp_node/compare/v1.4.0...v1.5.0) (2026-07-03)

### Features

- **duckdb:** Upgrade DuckDB 1.5.0 → 1.5.4 (`@duckdb/node-api@1.5.4-r.1`)
- **duckpgq:** Community binary `aec2e25` → `f386a6cf` — first working DuckPGQ build on a recent DuckDB since 1.5.0 (1.5.1 SIGSEGV'd, 1.5.2/1.5.3 never built; see cwida/duckpgq-extension#305/#307)
- 510 tests pass on 1.5.4, zero regressions; DuckPGQ capability report unchanged at 15/20 ✅
- Onager (`onager_pagerank`) now present on 1.5.4 (BIGINT inputs required)
- Unlocks downstream: real DuckLake (≥1.5.2) and Quack (≥1.5.3) are now version-reachable

See `docs/CHANGELOG.md` for the full detailed entry.

## [1.4.0](https://github.com/theseedship/duckdb_mcp_node/compare/v1.3.0...v1.4.0) (2026-04-27)

### Features

- v1.4.0 — closes audit (GraphError + ComputeSession.metrics) ([82082c4](https://github.com/theseedship/duckdb_mcp_node/commit/82082c486b9e7a1b9154c7a6e46c68b07cf1d808))

## [1.1.0](https://github.com/theseedship/duckdb_mcp_node/compare/v1.0.1...v1.1.0) (2026-03-12)

### Features

- **duckdb:** Upgrade to DuckDB 1.5.0 "Variegata" (`@duckdb/node-api@1.5.0-r.1`)
- **duckpgq:** DuckPGQ community extension confirmed working on 1.5.0 (version `aec2e25`)
- All 469 tests pass on DuckDB 1.5.0

### DuckDB 1.5.0 Highlights

- VARIANT type support, `read_duckdb` function, `ALTER DATABASE RENAME TO`
- `ATTACH` with recovery mode and `NO_WAL`
- Roaring boolean compression, parallel row group destruction
- Buffer-managed query results for lower memory usage

## [1.0.0](https://github.com/theseedship/duckdb_mcp_node/compare/v0.11.2...v1.0.0) (2026-02-22)

### Features

- **hitl:** MCP SDK 1.26.0 alignment + HITL elicitation for destructive SQL in production mode (S3)
- **graph:** add 8 graph algorithm MCP tools (S2: F1-F5) ([b089a57](https://github.com/theseedship/duckdb_mcp_node/commit/b089a57))
  - `graph.pagerank` — iterative PageRank centrality
  - `graph.eigenvector` — power iteration eigenvector centrality
  - `graph.community_detect` — label propagation community detection
  - `graph.modularity` — modularity score Q
  - `graph.weighted_path` — strongest/cheapest/combined path modes
  - `graph.temporal_filter` — filter graph by time period
  - `graph.compare_periods` — classify edge changes between periods
  - `graph.export` — JSON, CSV (Gephi), D3, GraphML, Parquet
  - All use iterative SQL with temp tables (no recursive CTEs)
- **tests:** S1+S2+S3 test stabilization — 469 tests, 0 failures

### Package

- New `@seed-ship/duckdb-mcp-native/graph` subpath export
- All graph types exported from main entry point
- MCP SDK pinned to `^1.26.0`

## [0.11.2](https://github.com/theseedship/duckdb_mcp_node/compare/v0.11.0...v0.11.2) (2026-02-21)

### Bug Fixes

- **tests:** S1 test stabilization — 422/422 tests green, 0 failures
  - V1: ESM class-based mocks (f10c9d5)
  - V2: transport mock rewrite (c9ced21)
  - V3: federation + context alignment (3e06480)
  - V4: median tests + test isolation (f577eda)

## [0.11.0](https://github.com/theseedship/duckdb_mcp_node/compare/v0.10.4...v0.11.0) (2025-11-04)

### Features

- **mastra:** phase 0 - mastra AI integration preparation ([#16](https://github.com/theseedship/duckdb_mcp_node/issues/16)) ([341f253](https://github.com/theseedship/duckdb_mcp_node/commit/341f253dbe0d02059b073948d9555bc03eaf0749))

## [Unreleased]

## [0.10.5] - 2025-11-04

### Changed

- **docs(mastra)**: Removed deposium-specific documentation, clarified generic scope
  - Deleted `docs/WORK_DISTRIBUTION.md` (internal team coordination)
  - Deleted `docs/MASTRA_QUICKSTART.md` (internal implementation guide)
  - Updated `docs/MASTRA_INTEGRATION.md` with experimental warning and scope clarification
  - Updated `README.md` Mastra section with experimental badge
  - Clarified CHANGELOG entry for Phase 0
  - **Result**: Clear that Mastra adapter is generic (for any DuckDB+Mastra project), NOT deposium-specific

### Removed

- Obsolete git branches: `feature/mastra-phase-0`, `feature/mastra-phase-1-adapter`

### Note

**Mastra Integration Status**: Phase 0 (skeleton only) remains experimental and community-driven. deposium project implements Mastra agents separately in `deposium_edge_runtime` repository using MCP client-server architecture (no adapter needed).

## [0.10.4] - 2025-11-04

### Added

- **Mastra AI Integration Phase 0**: Generic adapter preparation (Q1 2026, community-driven)
  - Export path `/mastra` for Mastra adapter module (generic tool conversion)
  - Adapter skeleton (`src/adapters/mastra-adapter.ts`) with comprehensive JSDoc
  - Complete integration roadmap (`docs/MASTRA_INTEGRATION.md`) documenting Phase 1-3
  - API stability guarantees documented in main entry point
  - README.md Mastra section with use cases and experimental warning
  - **Scope**: Generic adapter only (NOT deposium-specific agents)
  - **Status**: EXPERIMENTAL - Skeleton only, Phase 1 implementation community-driven
  - **Breaking Changes**: NONE - All functions throw "Not yet implemented" errors
  - **Related**: PR #16, Issue #17 (Epic tracking)

## [0.10.4] - 2025-11-04

### Fixed

- **CRITICAL:** Export process mining tools (`processToolHandlers`, `processToolDefinitions`) for external use - unblocks deposium_MCPs integration
- **export:** Add data helper tools exports (`dataHelperToolHandlers`, `dataHelperToolDefinitions`) for json_to_parquet, profile_parquet, sample_parquet
- **export:** Add DuckLake tools exports (`createDuckLakeToolDefinitions`, `createDuckLakeToolHandlers`) for ACID transactions and time travel
- **export:** Add MotherDuck tools exports (`getMotherDuckToolDefinitions`, `createMotherDuckHandlers`) for cloud integration
- **types:** Export TypeScript types for process mining (`ProcessDescribeResult`, `ProcessSimilarResult`, `ProcessComposeResult`, etc.)
- **pkg:** Add optional export paths `./process`, `./data-helpers`, `./ducklake`, and `./motherduck` in package.json

### Context

Process tools with P2.8/P2.9 bug fixes (median calculation, edge deduplication) were built but not exported in v0.10.3, blocking external consumers from accessing validated production-ready features.

## [0.10.2](https://github.com/theseedship/duckdb_mcp_node/compare/v0.10.1...v0.10.2) (2025-11-04)

### Bug Fixes

- **ci:** add .npmrc to ensure consistent npm registry and access settings ([d2e2dd0](https://github.com/theseedship/duckdb_mcp_node/commit/d2e2dd096a82b2ad693915babc315fcf9b9f69f2))

## [0.10.1](https://github.com/theseedship/duckdb_mcp_node/compare/v0.10.0...v0.10.1) (2025-11-04)

### Bug Fixes

- **pkg:** include test utilities, scripts, and validation docs in npm package ([4f7a604](https://github.com/theseedship/duckdb_mcp_node/commit/4f7a6042db6a358c9ac4b52d115d6b5e8fe79d6d))

## [0.10.0](https://github.com/theseedship/duckdb_mcp_node/compare/v0.9.5...v0.10.0) (2025-11-04)

### Features

- **test:** expose process mining validation scripts as npm package feature ([f461700](https://github.com/theseedship/duckdb_mcp_node/commit/f461700c54f7e4921f61dd034d878dcb714e70df))

## [0.9.5](https://github.com/theseedship/duckdb_mcp_node/compare/v0.9.4...v0.9.5) (2025-11-04)

### Bug Fixes

- **process:** make embedding dimension configurable ([88cfb2f](https://github.com/theseedship/duckdb_mcp_node/commit/88cfb2fb653b98b4775424ceb57bc09270554fdb))

## [0.9.3](https://github.com/theseedship/duckdb_mcp_node/compare/v0.9.2...v0.9.3) (2025-11-03)

### Bug Fixes

- **ci:** remove vitest config files from tsconfig include ([dd5f2fc](https://github.com/theseedship/duckdb_mcp_node/commit/dd5f2fc2717744e629a35e9b9b9e0a38e830e13a))

## [0.9.1](https://github.com/theseedship/duckdb_mcp_node/compare/v0.9.0...v0.9.1) (2025-10-20)

### Bug Fixes

- **npm:** include DuckPGQ documentation files in npm package ([1595cf0](https://github.com/theseedship/duckdb_mcp_node/commit/1595cf0e1804ec573d3be9eb611475463773a22f))

## [0.9.0](https://github.com/theseedship/duckdb_mcp_node/compare/v0.8.1...v0.9.0) (2025-10-20)

### Features

- **docs:** add comprehensive DuckPGQ documentation suite ([e324d28](https://github.com/theseedship/duckdb_mcp_node/commit/e324d2863e60061f4306df9445deccc635f9b0f1))

## [0.8.1](https://github.com/theseedship/duckdb_mcp_node/compare/v0.8.0...v0.8.1) (2025-10-20)

### Bug Fixes

- **build:** resolve TypeScript compilation errors for CI ([a2e0d04](https://github.com/theseedship/duckdb_mcp_node/commit/a2e0d04a1b6d6125426a9a017d0881f72e1dcbe1))

## [0.8.0](https://github.com/theseedship/duckdb_mcp_node/compare/v0.7.2...v0.8.0) (2025-10-20)

### Features

- **duckpgq:** add comprehensive DuckPGQ integration with 7705c5c support ([623cebe](https://github.com/theseedship/duckdb_mcp_node/commit/623cebea62c64eb6aba4a31a1f49c8fb9d5deac1))

### Bug Fixes

- **mcp-server:** add type casting for federateQuery result ([8386f1b](https://github.com/theseedship/duckdb_mcp_node/commit/8386f1b671af7d2510f751ad4bf92d2226733608))

## [0.7.2](https://github.com/theseedship/duckdb_mcp_node/compare/v0.7.1...v0.7.2) (2025-10-19)

### Bug Fixes

- **ci:** allow test failures temporarily to unblock releases ([1db9120](https://github.com/theseedship/duckdb_mcp_node/commit/1db9120d3d376aba2eaa6cc962bf827b66016f81))
- **deps:** upgrade happy-dom to 20.0.5 to fix critical vulnerability ([f9a504e](https://github.com/theseedship/duckdb_mcp_node/commit/f9a504e590da96bb64a6f784f6201d71ee6d01b6))
