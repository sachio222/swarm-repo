# Release Notes (`swarm-repo`)

Every published release of `swarm-repo` (and its synchronized mirror `nanite-swarm`), newest first.

## v1.7.5 (2026-12-30)

- **Mixed `Python + pnpm/package.json` workspace root auto-detection and `--adapter` override (`src/adapters.mjs`, `src/engine.mjs`, `src/daemon.mjs`, `src/mcp.mjs`, `src/init.mjs`, `bin/swarm-repo.mjs`):** Full-stack workspace roots that combine Python packages (`pyproject.toml`, `requirements.txt`, `conftest.py`, `*.py`) with a root workspace `package.json` or `pnpm-workspace.yaml` and child JS/TS apps (such as `./v2` or `./web`) now auto-detect as `python` at the root while listing child JS/TS apps in `subprojects`. Added `--adapter python|ts-js-vite` across CLI commands, `init`, `.swarm-repo.json`, and MCP tool schemas to force either adapter explicitly.
- **Sub-second warm TypeScript scoped reverse-importer checking, `ModuleResolutionCache`, baseline cache, and `.next` exclusion (`src/daemon.mjs`, `bin/swarm-repo.mjs`):** Reuses a persistent `ts.createModuleResolutionCache` across warm checks, strips stale `.next`, `.turbo`, `out`, and `coverage` files from parsed `tsconfig.json` root lists and `.d.ts` emission (while keeping `next-env.d.ts`), caches the baseline diagnostic set in RAM, and scopes warm `checkOverlay` semantic diagnostics to touched overlay files plus their transitive reverse-importer closure (`<= 64` files before full-repo fallback) so warm Next.js 15 checks finish in under one second instead of re-checking hundreds of untouched files.
- **Unquoted filename, compound stem, and case-insensitive symbol ranking in `ticket-slice` (`src/engine.mjs`):** Extracts bare filenames without requiring backticks (for example `people-cohorts.tsx` and `people.tsx`), matches compound kebab-case, snake_case, and camelCase stems plus case-insensitive exported symbols (with per-file symbol boost caps and repository basename frequency checks), and pins explicit file mentions to the front of the seed list.
- **Unique path-suffix resolution and typed `SWARM_E_TARGET_NOT_INDEXED` diagnostics on `slice` / `swarm_target_slice` (`src/contracts.mjs`, `src/engine.mjs`, `src/mcp.mjs`, `bin/swarm-repo.mjs`):** Resolves unambiguous basename or path suffixes (such as `people-cohorts.tsx` -> `src/components/people-cohorts.tsx`) automatically, and returns `ok: false` with `error_code: "SWARM_E_TARGET_NOT_INDEXED"` (exit `1` on CLI, `isError: true` on MCP) plus active adapter and subproject hints when a target belongs to another language adapter or matches zero indexed files.
- **Nearest-boundary stop in `findEnclosingWorkspaceRoot` (`src/engine.mjs`):** Stops immediately when the target directory itself carries `.git` or a monorepo workspace marker and returns at the nearest enclosing `.git` or workspace root instead of walking up into outer parent Git vaults.
- **Non-zero `doctor --smoke` exit on failing smoke suites and parent-workspace / Homebrew `pytest` discovery (`src/engine.mjs`, `src/python_adapter.mjs`):** Includes `runner_smoke` in required `doctor` checks whenever `--smoke` runs so failing smoke tests set `ok: false` and exit `1`, and discovers `pytest` across parent workspace `conftest.py` / `requirements.txt` / `.venv` roots as well as Homebrew `PATH` directories (`/opt/homebrew/bin`, `/usr/local/bin`).
- **Daemon `EPIPE` socket guards, 180 s cold RPC timeout, baseline filtering on `check`, and CLI polish (`src/daemon.mjs`, `bin/swarm-repo.mjs`, `src/engine.mjs`):** Attaches immediate error handlers and `safeWrite` guards on incoming daemon sockets, extends `sendRpcOnce` from `90 s` to `180 s` for cold 800+ file repositories, supports `--version` / `-v` / `-V` / `version`, exits `0` on `stdout` `EPIPE`, filters untouched pre-existing baseline errors on CLI `check`, adds `index --summary` and `status --owner`, and exposes top-level `journal_id` on `apply`.

## v1.7.4 (2026-12-27)

- **Mid-flight RAM checkpoint ring and surgical file/shard eviction (`swarm_tx_rollback`, `tx-rollback`, `history_versions`):** Retains a bounded ring of up to 16 prior checkpoint versions (`history_versions` in `txstore.json`) per active `tx_id` session and adds `swarm_tx_rollback` (`npx swarm-repo tx-rollback`) so an agent can step back to an earlier in-memory version or evict specific bad files (`drop_files`) and shard keys (`drop_shards`) without clearing verified work in the rest of the cart.
- **Surgical per-`tx_id` and shard-aware Write-Ahead Log (WAL) `undo` (`swarm_undo({ tx_id })`, `undo --tx <id>`, `apply --compose <tx1,tx2>`):** Records per-`tx_id` file and shard attribution in WAL commit receipts across single-session, sequential auto-rebased, and composed (`apply --compose <tx1,tx2>`) promotions. Calling `swarm_undo({ tx_id })` or `npx swarm-repo undo --tx <id>` reverts only that agent session's files and shard keys and replays surviving agents' shards from pre-promote baselines so reverting an earlier or composed agent session never wipes a sibling agent's auto-rebased edits.

## v1.7.3 (2026-12-24)

- **Direct `apply` and `verify` with `overlay` + unopened `tx_id` (plus peer-window Air-Traffic conflict checks):** Calling `swarm_verify_and_apply` (or `apply` / `verify --tx`) with a non-empty `overlay` and a fresh `tx_id` (such as `tx_id: "auto"`) now stages `overlay` into `tx_id` automatically instead of failing with `SWARM_E_TX_NOT_FOUND` when `swarm_claim` was not called first (`SWARM_E_TX_NOT_FOUND` now fires only on empty `{}` overlays). `applyVerified` also checks active peer window claims (`SWARM_E_CLAIM_CONFLICT`) so concurrent editors such as Claude Code and Antigravity cannot overwrite each other's reserved files even on direct `apply` calls.
- **Leaf test-failure attribution and head-preserving failure excerpts (`failed_tests`, Node TAP `location:`):** Replaces `.slice(-2500)` tail-only output truncation and 35-line TAP `file:` scanning with `extractStructuredTestFailures` (parsing leaf test names, file paths, line numbers, and assertion messages across Node 20-26 TAP `location:`, Vitest, Jest, `pytest`, and `unittest`) and `buildFailureFocusedSnippet` (`8,000` chars; strips passing `ok N` TAP blocks and middle-truncates large HTML or JSON value dumps so `not ok 1 - <test name>` and its assertion message are never cut off), plus a top-level `failed_tests` array and `error` summary on failed runs.

## v1.7.2 (2026-12-24)

- **Auto-detected `dist/` / `build/` / `out/` staging, pre-test stage builds, and post-apply build hints (`--stage-build`, `--include-dist`):** Automatically detects when selected tests read `dist/`, `build/`, or `out/` (such as static-site HTML tests and compiled CLI tests), copies existing output folders into staging without shared hardlinks, runs `scripts.pretest` and `scripts.build` inside `stageDir` when non-test files changed or output folders are missing, and emits `post_apply_build_recommended` when working-tree `dist/` should be refreshed after `apply` (with `--stage-build`, `--no-stage-build`, and `--include-dist` CLI, MCP, and `.nanite-swarm.json` / `.swarm-repo.json` overrides; standard unit-test staging stays under `50 ms` when tests do not read build output folders).
- **True copy-on-write (`COPYFILE_FICLONE`) staging inodes:** Replaces shared `fs.linkSync` hardlinks in staging with `COPYFILE_FICLONE` copy-on-write clones (with automatic `copyFileSync` fallback) so every staged file receives an independent inode and in-place `fs.writeFileSync` (`O_TRUNC`) writes by tests, SQLite fixtures, snapshots, or codegen never mutate the real checkout.
- **SvelteKit, Nuxt, Astro, and Next.js generated `tsconfig` staging:** Copies generated `.json` and `.d.ts` type configs from `.svelte-kit/`, `.nuxt/`, `.astro/`, and `.next/types/` into staging (`< 2 ms`) without copying multi-hundred-MB framework build caches.
- **Lockfile package-manager detection and custom `scripts.test` runners:** Detects `pnpm`, `yarn`, `bun`, or `npm` from lockfiles and executes custom `package.json` `scripts.test` harnesses (`mocha`, `ava`, `uvu`, `tsx`, `bun test`, and custom Node verifier scripts) automatically in staging.
- **Binary-safe WAL deletion rollback and `undo`:** Stores lossless `base64` preimages in the Write-Ahead Log (WAL) rollback journal whenever a deleted or replaced file contains non-UTF-8 binary bytes (`.webp`, `.png`, `.ico`, `.woff2`, `.wasm`) so rollback and `undo` restore binary assets byte-for-byte.

## v1.7.1 (2026-12-24)

- **Air-Traffic Control flight-plan claims and live peer radar (`swarm_claim`, `claim`, `SWARM_E_CLAIM_CONFLICT`):** Reserves target files and sub-file shard keys in RAM in `< 5 ms` before code generation starts, returns `SWARM_E_CLAIM_CONFLICT` on overlapping claims, and broadcasts automatic `air_traffic` radar banners on `swarm_ticket_slice`, `swarm_doctor`, and `swarm_status` so concurrent agent windows route around active peer tasks before spending generation tokens.
- **Per-window MCP session callsigns and owner leases (`tx_id: "auto"`, `SWARM_E_TX_OWNER_MISMATCH`):** Each Model Context Protocol (MCP) `stdio` server assigns a unique session owner (`<client>-<pid>-<4hex>`) and auto-scoped cart ID, blocks accidental `"wave1"` cross-window cart collisions with `SWARM_E_TX_OWNER_MISMATCH`, and expires leases automatically if an editor process exits.
- **Owner-scoped transaction resets (`swarm_tx_clear`, `tx-clear`):** Calling `swarm_tx_clear` without `tx_id` clears only the calling window's transactions (plus expired leases) so sibling agent windows stay intact unless `all: true` (`--all`) is explicitly passed.
- **Serialized multi-window promotion and disjoint-shard auto-rebase (`promote.lock`):** Serializes concurrent `apply` promotions across open agent windows via `promote.lock` and automatically rebases disjoint `txShard` entries onto newly committed shared files so sequential multi-window shard promotions succeed without false `SWARM_E_STALE_BASE` failures.

## v1.7.0 (2026-12-24)

- **Sub-file keyed shard map-reduce (`swarm_tx_shard`, `shard`, `map`):** Parallel coding or research workers can now write keyed entries into one shared target file (`.ts`, `.mjs`, `.js`, `.json`, or `.py` URL maps, route tables, barrel exports, and locale dictionaries) in shared memory without whole-file collisions. Concurrent `tx_id` sessions touching disjoint shard keys on the same file auto-merge cleanly via `txCompose`.
- **Zero-config browser ES module folders (`vanilla-esm`):** Automatically detects folders and `web/` subprojects containing `index.html` and modular `.js` or `.mjs` ES modules (`import` / `export`) even when `package.json`, `jsconfig.json`, and `tsconfig.json` are absent, and validates syntax, imports, and named exports in memory with zero config files written to disk.
- **Native Python 3 adapter (`python`):** Zero-pip stdlib `ast` `.pyi` 1-hop signature slicing, ~40 ms in-memory syntax, local module import, exported symbol, and call-arity blast-radius checks, virtual `.venv` symlinked `pytest` and `unittest` copy-on-write staging, and crash-atomic WAL `apply` and `undo`.
- **Opt-in dead-link verification and grounded `map` (`--verify-urls`, `map --search`):** Optional HTTP `HEAD`/`GET` URL status verification in staging catches broken `404` links before disk promotion, and opt-in `--search` enables Gemini or OpenAI web search grounding on headless `map` and `run` commands while keeping default MCP mode 100% local (`0` cloud calls).

## v1.6.8 (2026-12-24)

- **Multi-project Vitest `--project` auto-detection:** Parses `package.json` `scripts.test` (including 1-level delegated `npm`, `pnpm`, `yarn`, and `bun` sub-scripts) to forward `--project` and structural Vitest flags automatically, and avoids forcing `CI=1` locally so multi-core Macs are not throttled by CI worker caps.
- **300s default suite budgets and 64 MiB buffers:** Raises default staging timeouts from `45 s` to `300 s` (`vitest` / `jest`) and `180 s` (`node:test`), adds `--test-timeout`, adds `--selective` on `apply`, and raises `spawnSync` `maxBuffer` to `64 MiB`.
- **Virtual parent-workspace sibling staging:** Mirrors enclosing workspace siblings (`../supabase`, `../fixtures`, `../scripts`, `../../web`) via `O(1)` symlinks (`junction` on Windows) with a root `.git` marker for Vite `searchForWorkspaceRoot`, and strips `git rev-parse --show-prefix` in subproject dirty-worktree checks.

## v1.6.7 (2026-12-23)

- **Split test `tsconfig` and Vitest globals:** Automatically merges `tests/tsconfig.json` (`vitest/globals`) and `vitest.config.*` (`globals: true`) during test overlay checks and relaxes `isolatedDeclarations` inside test files.
- **New-test target slicing and inline CLI payloads:** Infers subject source modules when slicing brand-new test targets, surfaces sibling test import headers, supports inline JSON and inline ticket text on CLI commands, and handles subcommand `--help`.

## v1.6.6 (2026-12-23)

- **Native Windows (`win32`) support:** Adds Windows named pipes (`\\.\pipe\swarm-repo-v15-*`), `os.tmpdir()` daemon lock metadata, `'junction'` staging links, and `file://` ESM loader URLs, verified across Ubuntu, macOS, and Windows GitHub Actions CI.

## v1.6.5 (2026-12-23)

- **15-repository open-source gauntlet hardening:** Adds TypeScript 7 (`tsgo`) bundled-compiler fallback, busy-daemon `.pid` liveness guards, unindexed `"include": ["src"]` test failure attribution, CommonJS `require()` link verification, `.env.example` staging seeds, and `doctor --smoke`.

## v1.6.3 - v1.6.4 (2026-12-23)

- **Node `>= 20.10.0` compatibility:** Lowers the Node runtime floor from `22.6.0` to `20.10.0` via automatic `module.register` TypeScript transpilation on Node 20 while preserving zero-thread `module.registerHooks` on Node `22.15+` and `24+`.
- **Deep N-hop failure attribution:** Expands `suspect_src_files` in staging verification to full cycle-safe transitive import closures and distinguishes newly created tests from modified existing tests.

## v1.6.0 - v1.6.2 (2026-12-22 - 2026-12-23)

- **Crash-atomic WAL and 20 ms `undo`:** Introduces the Two-Phase Write-Ahead Rollback Journal (`commitOverlayWithWal`), post-commit hash-checked `undo`, durable `txstore.json` sessions with `expected_version` compare-and-swap (CAS), path/symlink sandboxing, dirty-worktree and stale-base refusal, and a `2 MiB` rotating JSONL flight recorder.
- **Zero-context multi-IDE onboarding:** `init --portable` merges team-safe MCP configs across `.mcp.json`, `.cursor/mcp.json`, and `.vscode/mcp.json` alongside `.agents/skills/` with a zero-restart `--tx` CLI fallback.

## v1.3.0 - v1.5.0 (2026-12-22)

- **Vite zero-`tsconfig` `.js`/`.jsx` and Next.js `.tsx` + `@/*`:** Synthesizes in-memory `allowJs` graphs for config-free Vite apps, parses `vite.config` aliases and `tsconfig.app.json` references, discovers unlisted broken callers via `blast-radius`, merges concurrent sessions via `txCompose`, and adds `doctor` preflight diagnostics.
