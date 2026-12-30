# `swarm-repo` (v1.7.5)

[![Cross-OS Smoke & Transaction CI](https://github.com/sachio222/swarm-repo/actions/workflows/ci.yml/badge.svg)](https://github.com/sachio222/swarm-repo/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/swarm-repo?color=10E589&label=npm)](https://www.npmjs.com/package/swarm-repo)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

`swarm-repo` coordinates multiple open coding agent windows on one Git checkout through a shared in-memory Air-Traffic Control Tower, runs parallel single-turn TypeScript, JavaScript/ESM, React/JSX (`.tsx` & `.jsx`), **Vite**, **Next.js**, and **Python 3** nanobots, and accumulates lock-free keyed sub-file shards across 10-40 parallel workers without creating `git worktree` branches or stalling in serial `git merge` queues.

## In Plain English (60-Second Overview)

Normally, when you run several AI coding agents on the same repo at once, Git worktrees give each agent its own cloned folder and branch so they do not step on each other. Every worktree duplicates your working tree on disk, eats memory, and forces you to merge branches one by one at the end, where shared files often stall in merge conflicts.

`swarm-repo` keeps one Git checkout and runs a lightweight local daemon in memory between your open agent windows, like an air traffic control tower for file edits. Each window gets its own callsign and private staging cart. Before an agent spends tokens writing code, it reserves the files it plans to touch in under five milliseconds so a second window cannot collide with it. When two or thirty agents need to add entries to the same shared file, such as a route table, barrel export, JSON config, or Python dictionary, each agent submits its own keyed entry and the tower merges and auto-rebases them in memory. No worktree folders, no throwaway branch sprawl, and no merge queue.

Nothing touches your real files until it passes checks. The tower checks types and imports across the whole repo in about thirty milliseconds of memory, then runs your test suite in an isolated scratch copy first. If an agent crashes, its lease expires automatically. If files on disk changed underneath a run, the tower refuses to overwrite them. And if an agent makes a bad edit, you have a sixteen-step undo ring in memory while drafting, plus surgical per-agent undo on disk that pulls out one agent's changes without wiping out another agent's work, while Git stays your permanent vault for commits and pull requests.

On a Next.js shop benchmark, three agents editing shared features finished in thirty-one seconds through the tower versus seventy-six seconds across three Git worktrees, about two and a half times faster, and burned thirty-five percent fewer tokens.

## Measured Benchmarks Across Vite (`.jsx`), Next.js (`.tsx` + `@/*`), and 220-File Repositories

- **220-file multi-domain feature (`CommerceMesh`, 220 baseline tests):** 5 parallel Git worktrees coded in `43 s` and then lost `135 s` resolving `<<<<<<<` merge conflicts and broken cross-branch route tests (`177.8 s` total wall time). `swarm-repo` locked `.d.ts` stubs in RAM (`~30 ms`), sliced each nanobot prompt by `95.3%` (`84.2 KB -> 4.0 KB`), and promoted one clean diff in **`52.5 s` (`3.38x` faster, `0` conflicts, `12.5%` lower price-weighted token cost, `242/242` tests passing)**.
- **140-file `.tsx` + `@/*` breaking contract refactor (`NextShop`, 132 baseline `.ts`/`.tsx` tests):** Replacing a shared `quote_engine.ts` function signature across 6 unlisted `.ts`/`.tsx` callers while shipping 4 new `.tsx` Checkout V2 components caused **`23` conflicted file merges (`171.4 s`)** across 5 Git worktrees. `swarm-repo` discovered all 6 broken callers in RAM, auto-recruited 6 migration nanobots alongside 7 builders and 7 `.test.tsx` writers, and finished in **`49.1 s` (`3.49x` faster, `0` conflicts, `7/7` unseen `.tsx` holdout)**.
- **3 concurrent coding sessions on 1 checkout (`NextShop`):** 3 top-level agents editing shared `commerce.ts` and `router.ts` at the same time merged in RAM via `txCompose` in **`31.4 s` (`0` worktrees, `-34.6%` token cost)** vs **`75.9 s`** across 3 Git worktrees (`2.42x` faster).
- **Zero-`tsconfig` Vite 6 + React 19 `.jsx` feature wave (`swarm-lab/hub`):** Synthesized an in-memory `allowJs` graph, built 3 new `.js`/`.jsx` UI modules, updated `src/App.jsx`, verified `6/6` `.test.js`/`.test.jsx` suites (`0` retries), and passed production `vite build` (`4,583` modules in `2.55 s`) in **`38.3 s`**.

## Air-Traffic Control Tower: Running Multiple Agents on One Checkout (`v1.7.5`)

When two or more open agent windows (Antigravity, Claude Code, Cursor, or Codex) run at the same time on one repository checkout, they coordinate automatically through the shared local Unix-socket (or Windows named-pipe) RAM daemon:

- **Per-window MCP session callsigns & owner lease guard (`tx_id: "auto"`, `SWARM_E_TX_OWNER_MISMATCH`):** Each Model Context Protocol (MCP) `stdio` server assigns a unique session callsign (`<client>-<pid>-<4hex>`) and binds `tx_id: "auto"` to an isolated cart for that window. Accidental writes to another live window's cart fail with `SWARM_E_TX_OWNER_MISMATCH` so sibling sessions cannot clobber a shared `"wave1"` cart, and leases expire automatically if an editor process exits.
- **Up-front flight-plan claims in `< 5 ms` & live peer radar (`swarm_claim`, `npx swarm-repo claim`, `SWARM_E_CLAIM_CONFLICT`):** Before generating edits, each window reserves its target files or sub-file shard keys along with a short task intent. Overlapping file or shard-key claims return `SWARM_E_CLAIM_CONFLICT` before model tokens are spent on colliding code, while `swarm_ticket_slice`, `doctor`, and `status` broadcast live `air_traffic` peer radar banners whenever sibling windows hold active claims or staged overlays.
- **Owner-scoped `swarm_tx_clear` (`tx-clear`):** Resetting without an explicit `tx_id` clears only the calling window's transactions (plus expired dead-process leases), so resetting one chat never wipes another window's in-flight work unless `all: true` (`--all`) is passed.
- **Serialized `promote.lock` & algebraic disjoint-shard auto-rebase:** Concurrent `apply` promotions queue through `promote.lock`, and when two agent windows promote disjoint `swarm_tx_shard` keys into one shared file sequentially, the second promotion rebases its keys onto the newly committed file automatically without tripping a false `SWARM_E_STALE_BASE` failure.

```sh
# Lock a flight plan in < 5 ms before generating edits:
npx swarm-repo claim . src/checkout/refund.tsx --intent "Add Checkout V2 refund card" --tx checkout-a8f1
```

## Supported Stacks (`ts-js-vite` & `python` Adapters)

- **Vite (`.js` / `.jsx` zero-`tsconfig` SPAs & `react-ts` `tsconfig.app.json` project references):** Synthesizes an in-memory `allowJs` AST graph when `tsconfig.json` is absent (`0` config files written to disk), follows `"references": [{ "path": "./tsconfig.app.json" }]`, parses `resolve.alias` from `vite.config.{js,ts,mjs}`, and catches JS/JSX syntax errors plus broken relative/alias imports and missing named exports in RAM.
- **Zero-Config Browser ES Module Folders (`index.html` + modular `.js` / `.mjs`):** Indexes native ES module websites with zero `package.json` or bundler config, and verifies module imports, named exports, and `node:test` suites in RAM and copy-on-write staging.
- **Next.js, SvelteKit, Nuxt, Astro & React (`.ts` / `.tsx`):** Supports `"jsx": "preserve"`, JSONC comments + `"extends"` chains, `@/*` `paths` aliases, generated `.json` and `.d.ts` type configs from `.svelte-kit/`, `.nuxt/`, `.astro/`, and `.next/types/` in staging (`< 2 ms`, without copying multi-hundred-MB framework build caches), CSS Modules (`*.module.css` identity Proxy), and `.svg`/`.png` asset imports.
- **Static-Site Generators & Compiled CLIs (`dist/`, `build/`, `out/` Staging):** Auto-detects test suites that inspect `dist/`, `build/`, or `out/`, copies existing output folders into staging without shared hardlinks, runs `scripts.pretest` and `scripts.build` inside staging before tests whenever non-test files change or output folders are missing, and emits `post_apply_build_recommended` when working-tree `dist/` should be refreshed after `apply` (with `--stage-build`, `--no-stage-build`, and `--include-dist` overrides; standard unit-test staging stays under `50 ms` when tests do not read build outputs).
- **Python 3 (`pyproject.toml`, `requirements.txt`, or `*.py`):** Uses Python's standard-library `ast` module (zero extra `pip` dependencies) to extract compact `.pyi` 1-hop signature slices, validate syntax plus cross-module `from pkg.mod import sym` linkages in RAM, and run `pytest` or `unittest` inside copy-on-write staging.
- **Mixed `Python + pnpm/web/` Full-Stack Repositories (`--adapter python|ts-js-vite`):** Workspace roots that pair Python modules with a root `package.json` or `pnpm-workspace.yaml` auto-detect as `python` at the root while listing child JS/TS apps (such as `./v2` or `./web`) in `subprojects`. Pass `--adapter python|ts-js-vite` (or `adapter` on MCP tool calls) when you want to target a specific language adapter explicitly, lock the shared API/JSON contract first, and run `--tx` waves on both the Python backend and JS/TS frontend.
- **Node (`>= 20.10.0`), Lockfile Package Managers & Custom `scripts.test` Harnesses:** Works across Node 20, 22 LTS, and 24 LTS (with synchronous `module.registerHooks` active automatically on Node `>= 22.15`), detects `pnpm`, `yarn`, `bun`, or `npm` from lockfiles, runs `vitest` (`--project` flags and `300 s` default budget), `jest`, `node --test`, or custom `package.json` `scripts.test` harnesses (`mocha`, `ava`, `uvu`, `tsx`, `bun test`, and custom Node verifier scripts), symlink-mirrors parent workspace siblings (`../supabase`, `../fixtures`, `../scripts`) in `COPYFILE_FICLONE` copy-on-write staging, and baseline-filters pre-existing errors in untouched legacy files.

## Sub-File Keyed Sharding (`N` Workers Into `1` Shared File) & Opt-In URL Liveness

When 10-40 parallel research or coding workers populate one shared URL registry, state map, route table, barrel export, Python dictionary, or JSON config, whole-file edits collide on the last writer. `swarm_tx_shard` (and `npx swarm-repo shard` / `npx swarm-repo map`) lets every worker write only its own key into a shared RAM transaction:

```sh
# 1. Parallel subagents pour individual keys into one shared module in RAM (lock-free, 0 overwrites):
npx swarm-repo shard . src/shared/area-urls.mjs GA '"https://georgiawildlife.com/hunting/regulations"' --export AREA_URLS --tx area-urls-a8f1 --no-check
npx swarm-repo shard . src/shared/area-urls.mjs SC '"https://www.dnr.sc.gov/regs/"' --export AREA_URLS --tx area-urls-a8f1 --no-check

# 2. Verify whole-repo imports, tests, and live HTTP URL status (catches 404 links before disk write):
npx swarm-repo apply . --tx area-urls-a8f1 --verify-urls
```

Or run the entire fan-out directly over structured JSON APIs with `swarm-repo map`:

```sh
npx swarm-repo map "Return the official state wildlife hunting regulations URL" \
  --items GA,SC,NC,TN \
  --target src/shared/area-urls.mjs \
  --export AREA_URLS \
  --search --verify-urls --apply
```

- **4 deterministic shard assembly modes:** `'object'` (sorted JS/TS exported object literal, optional `--as-const` and `--raw-expr`), `'json'` (sorted JSON object), `'python-dict'` (sorted Python dictionary literal), and `'barrel'` (`export *` / named barrel re-exports), plus `null` tombstones to remove a key.
- **Opt-in `--verify-urls` (`verify_urls: true`):** Performs `0` network calls by default; when enabled on `verify`, `apply`, `run`, or `map`, runs concurrent HTTP HEAD/GET checks across URLs in the candidate overlay and blocks promotion if dead `404` URLs are present.

## Distributed Safety & Crash-Recovery Guarantees (`v1.7.5`)

- **Dirty-Worktree & Branch-Drift Refusal (`SWARM_E_DIRTY_WORKTREE`, `SWARM_E_STALE_BASE`):** Promotion blocks overwriting uncommitted Git edits unless `--allow-dirty` is passed, and blocks promoting transactions whose underlying disk files drifted after `tx_id` opened unless `--allow-stale` is passed (while auto-rebasing disjoint `txShard` additions across concurrent agent windows).
- **True Copy-on-Write (`COPYFILE_FICLONE`) Isolated Staging Inodes:** Replaces shared `fs.linkSync` hardlinks in staging with `COPYFILE_FICLONE` copy-on-write clones (with automatic `copyFileSync` fallback) so every staged file receives an independent inode and in-place `fs.writeFileSync` (`O_TRUNC`) writes by tests, SQLite fixtures, snapshots, or codegen never mutate checkout files.
- **Path & Symlink Sandbox (`SWARM_E_PATH_SANDBOX`, `SWARM_E_PAYLOAD_TOO_LARGE`):** Rejects `../` traversal, null bytes, symlink escapes outside `repoRoot`, writes into `.git/**`, `node_modules/**`, or `.env` secret files, overlays above `4 MiB` per file, and socket frames above `32 MiB`.
- **Durable `tx_id` Sessions, Owner Leases & Optimistic Compare-and-Swap (`SWARM_E_TX_OWNER_MISMATCH`, `SWARM_E_TX_CAS_MISMATCH`, `SWARM_E_TX_NOT_FOUND`):** Active transactions (including session owner leases, flight-plan claims, and accumulated `txShard` entries) persist atomically across `180 s` daemon idle shutdowns and `SIGTERM` restarts, reconnect in-flight RPCs automatically, advance monotonic integer versions (`expected_version` compare-and-swap (CAS)), and support deletion tombstones (`null`).
- **Mid-Flight RAM Checkpoint Ring & Surgical Cart Eviction (`swarm_tx_rollback`, `tx-rollback`):** Retains up to 16 prior checkpoint versions (`history_versions` in `txstore.json`) per active `tx_id` session so an agent can step back to an earlier in-memory version or evict specific bad files (`drop_files`) and shard keys (`drop_shards`) without discarding verified sibling work in the same transaction.
- **Binary-Safe Two-Phase Write-Ahead Log (WAL) Rollback Journal (`SWARM_E_APPLY_ROLLED_BACK`) & Surgical Per-`tx_id` `undo`:** Records pre-apply bytes (including lossless `base64` preimages whenever a deleted or replaced file contains non-UTF-8 binary bytes such as `.webp`, `.png`, `.ico`, `.woff2`, or `.wasm`), per-`tx_id` file and shard attribution (including composed multi-session promotions via `npx swarm-repo apply . --compose <tx1,tx2>`), and post-apply SHA-256 digests before touching any checkout file. Any mid-batch failure rolls back every touched file byte-for-byte automatically. Running `npx swarm-repo undo` restores the latest wave, while `npx swarm-repo undo --tx <id>` (`swarm_undo({ tx_id })`) reverts only that agent session's files and shard keys and replays surviving agents' shards from pre-promote baselines so auto-rebased sibling edits stay intact (and blocks overwrites of subsequent hand-edits with `SWARM_E_UNDO_CONFLICT` unless `--force`).
- **HTTP Backoff & Rotating Flight Recorder (`observability.mjs`):** Header-only API auth (`x-goog-api-key`), `AbortController` timeouts (`SWARM_E_PROVIDER_TIMEOUT`), jittered retry + `Retry-After` on HTTP `429`/`5xx`, `MAX_TOKENS` truncation checks (`SWARM_E_OUTPUT_TRUNCATED`), and a `2 MiB` rotating JSONL flight log inspectable via `status` and `events`.

## Requirements

- Node `>= 20.10.0` (Node 20, 22 LTS, and 24 LTS work out of the box)
- `typescript >= 5.5.0` (installed automatically as a direct dependency of `swarm-repo`, so pure `.js`/`.mjs`/`.jsx` and Python repos need zero extra npm packages)
- Python `>= 3.9` on `PATH` only when targeting Python repositories (uses Python stdlib `ast` and `unittest` or installed `pytest`; zero `pip` dependencies required by `swarm-repo`)

## Quickstart

### Install or run via `npx` (`@latest`, `@next`, `@stable` release channels)

```sh
# Zero-install via npx (keep npx tagless so global installs resolve locally in ~15 ms):
npx swarm-repo doctor --smoke

# Or install persistently onto PATH (like Claude Code):
npm install -g swarm-repo@latest   # current production release
npm install -g swarm-repo@next     # same-day preview / dogfood channel
npm install -g swarm-repo@stable   # conservative 7-day-aged channel

# If ~/.npmrc sets min-release-age (npm 11 "No versions available" on npx):
npm install -g --min-release-age-exclude=swarm-repo swarm-repo@latest
```

Run `doctor --smoke` before spending model tokens to verify runtime hooks, module-graph resolution, baseline diagnostics, active `air_traffic` peer claims, auto-detected test runner (`vitest`, `jest`, `node:test`, `pytest`, `unittest`, or custom `scripts.test`), and `COPYFILE_FICLONE` copy-on-write staging.

### Onboard a repository for team-portable MCP + skill routing (zero API key required)

```sh
npx swarm-repo init --portable
```

Warms the resident Unix-socket AST daemon, writes `.agents/skills/swarm-repo/SKILL.md`, and merges a team-portable `swarm-repo` entry (`npx -y swarm-repo mcp`, zero machine-specific paths) into `.mcp.json`, `.cursor/mcp.json`, and `.vscode/mcp.json` while preserving existing MCP server entries.

### Run a multi-wave nanobot build over structured JSON APIs (`4.3x` lower input tokens)

When `GEMINI_API_KEY` (or `GOOGLE_API_KEY`) or `OPENAI_API_KEY` is set in your shell or `.env`:

```sh
npx swarm-repo run "Refactor quote_engine to multi-currency breakdowns and add Checkout V2 TSX cards" --repo .
```

Calling structured JSON endpoints directly strips the `~12.5k`-token per-subagent tool-schema header down to `~3.8k` input tokens per nanobot (`57.7k` uncached input tokens across a 15-nanobot wave on a 220-file repo instead of `246.1k`), and recruits migration nanobots automatically for downstream callers broken by a contract refactor.

### Inspect live transactions, peer claims, flight-recorder events, or roll back a committed wave

```sh
npx swarm-repo status --repo .
npx swarm-repo events --repo . --limit 30
npx swarm-repo tx-rollback . --tx checkout-a8f1
npx swarm-repo undo --repo . --tx checkout-a8f1
```

Use `status` and `events` to inspect active `tx_id` checkpoint versions, `air_traffic` peer radar, WAL commit receipts, and typed `SWARM_E_*` diagnostics. Run `tx-rollback` to step an in-flight RAM transaction back (or drop specific files or shard keys) before promotion, or run `undo` (with optional `--tx <id>`) to revert a committed wave in `< 20 ms` without wiping auto-rebased sibling shards or files edited by hand afterward.

### Zero-key MCP server for logged-in coding agents & concurrent sessions

```sh
npx swarm-repo mcp --repo .
```

Exposes JSON-RPC 2.0 `stdio` tools backed by the warm RAM daemon:

- `swarm_doctor`: Verify module-graph config, baseline cleanliness, active `air_traffic` peer radar, and detected Vitest/Jest/`node:test`/`pytest`/`unittest`/custom `scripts.test` runner before starting a wave.
- `swarm_ticket_slice`: Cut 100-220+ file `.d.ts` or `.pyi` planning prompts by `88-90%` while keeping 1-hop contract neighbors intact and broadcasting active `air_traffic` peer claims.
- `swarm_claim`: Lock target files and sub-file shard keys in `< 5 ms` with an explicit task intent (`tx_id: "auto"` or task-scoped ID), and return `SWARM_E_CLAIM_CONFLICT` before model tokens are spent if a peer window holds an overlapping target.
- `swarm_overlay_check`: Catch cross-file type, syntax, and import errors across the repository in `~20-60 ms` of RAM (or advance an owner-leased `tx_id` with `expected_version` CAS) before writing to disk.
- `swarm_tx_shard`: Accumulate keyed sub-file entries from 10-40 parallel coding or research workers into one shared `.ts`, `.mjs`, `.js`, `.json`, or `.py` file in RAM without whole-file collisions.
- `swarm_tx_rollback`: Step an active `tx_id` transaction back across up to 16 retained checkpoint versions (`history_versions` in `txstore.json`) or evict specific `drop_files` and `drop_shards` in RAM (`npx swarm-repo tx-rollback`) without clearing the rest of the cart.
- `swarm_blast_radius`: Pinpoint every unlisted broken caller in RAM immediately after locking a refactored contract stub or `null` deletion tombstone.
- `swarm_target_slice`: Restrict each Wave 2 nanobot to its `2-4 KB` 1-hop `.d.ts`/`.pyi` + stub neighborhood (`93-95%` smaller prompt) so small models stay focused on their assigned target.
- `swarm_impact`: Run only the test suites transitively importing edited modules during inner repair loops so feedback stays sub-second.
- `swarm_tx_compose`: Auto-merge disjoint files and shard keys across concurrent `tx_id` agent sessions on one checkout (ready for joint promotion via `apply --compose <tx1,tx2>`) and isolate overlapping shared files for 1-turn arbitration.
- `swarm_verify_and_apply`: Execute tests (with auto-detected `dist/`, `build/`, and `out/` stage builds, `stage_build` / `include_dist` overrides, and optional `verify_urls: true` HTTP dead-link verification) inside a `COPYFILE_FICLONE` copy-on-write staging tree, serialize promotion through `promote.lock` (auto-rebasing disjoint shard keys across windows and recording per-`tx_id` attribution across `apply --compose <tx1,tx2>` promotions), and commit via the binary-safe crash-atomic WAL only when every check passes.
- `swarm_undo`: Restore the working tree (including binary assets via lossless `base64` preimages) from the latest WAL commit receipt, or pass `tx_id` (`swarm_undo({ tx_id })` / `npx swarm-repo undo --tx <id>`) to revert one specific agent session's files and shard keys while replaying surviving agents' auto-rebased shards from pre-promote baselines and protecting any file edited by hand after commit.
- `swarm_status`: Inspect active durable `tx_id` sessions, `air_traffic` peer radar claims, recent WAL `commit_receipt` digests, and recent JSONL flight-recorder events.
- `swarm_tx_clear`: Drop finished or aborted `tx_id` overlays for the calling window (plus expired leases) without disturbing active sibling agent windows unless `all: true` is passed.
