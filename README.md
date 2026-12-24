# `swarm-repo` (v1.6.8)

[![Cross-OS Smoke & Transaction CI](https://github.com/sachio222/swarm-repo/actions/workflows/ci.yml/badge.svg)](https://github.com/sachio222/swarm-repo/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/swarm-repo?color=10E589&label=npm)](https://www.npmjs.com/package/swarm-repo)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

`swarm-repo` runs parallel single-turn TypeScript, JavaScript, React/JSX (`.tsx` & `.jsx`), **Vite**, and **Next.js** nanobots, and merges concurrent coding sessions, directly in memory against a single Git checkout without creating `git worktree` branches or stalling in serial `git merge` queues.

## Measured Benchmarks Across Vite (`.jsx`), Next.js (`.tsx` + `@/*`), and 220-File Repositories

- **220-file multi-domain feature (`CommerceMesh`, 220 baseline tests):** 5 parallel Git worktrees coded in `43 s` and then lost `135 s` resolving `<<<<<<<` merge conflicts and broken cross-branch route tests (`177.8 s` total). `swarm-repo` locked `.d.ts` stubs in RAM (`~30 ms`), sliced each nanobot prompt by `95.3%` (`84.2 KB -> 4.0 KB`), and promoted one clean diff in **`52.5 s` (`3.38×` faster, `0` conflicts, `12.5%` lower price-weighted token cost, `242/242` tests passing)**.
- **140-file `.tsx` + `@/*` breaking contract refactor (`NextShop`, 132 baseline `.ts`/`.tsx` tests):** Replacing a shared `quote_engine.ts` function signature across 6 unlisted `.ts`/`.tsx` callers while shipping 4 new `.tsx` Checkout V2 components caused **`23` conflicted file merges (`171.4 s`)** across 5 Git worktrees. `swarm-repo` discovered all 6 broken callers in RAM, auto-recruited 6 migration nanobots alongside 7 builders and 7 `.test.tsx` writers, and finished in **`49.1 s` (`3.49×` faster, `0` conflicts, `7/7` unseen `.tsx` holdout)**.
- **3 concurrent coding sessions on 1 checkout (`NextShop`):** 3 top-level agents editing shared `commerce.ts` and `router.ts` at the same time merged in RAM via `txCompose` in **`31.4 s` (`0` worktrees, `-34.6%` token cost)** vs **`75.9 s`** across 3 Git worktrees (`2.42×` faster).
- **Zero-`tsconfig` Vite 6 + React 19 `.jsx` feature wave (`swarm-lab/hub`):** Synthesized an in-memory `allowJs` graph, built 3 new `.js`/`.jsx` UI modules, updated `src/App.jsx`, verified `6/6` `.test.js`/`.test.jsx` suites (`0` retries), and passed production `vite build` (`4,583` modules in `2.55 s`) in **`38.3 s`**.

## Supported Stacks (`ts-js-vite` Adapter)

- **Vite (`.js` / `.jsx` zero-`tsconfig` SPAs & `react-ts` `tsconfig.app.json` project references):** Synthesizes an in-memory `allowJs` AST graph when `tsconfig.json` is absent (zero config files written to disk), follows `"references": [{ "path": "./tsconfig.app.json" }]`, parses `resolve.alias` from `vite.config.{js,ts,mjs}`, and catches JS/JSX syntax errors plus broken relative/alias imports and missing named exports in RAM.
- **Next.js & React (`.ts` / `.tsx`):** Supports `"jsx": "preserve"`, JSONC comments + `"extends"` chains, `@/*` `paths` aliases, CSS Modules (`*.module.css` identity Proxy), and `.svg`/`.png` asset imports.
- **Node (`>= 20.10.0`) + Multi-Project Vitest / Jest / `node:test`:** Supports Node 20, 22 LTS, and 24 LTS out of the box (with zero-thread `module.registerHooks` active automatically on Node `>= 22.15`), auto-detects `vitest` (including `package.json` `scripts.test` `--project` flags such as `--project node --project browser`, with 300s default timeout and `--test-timeout` / `--selective` overrides), `jest`, or native `node --test`, symlink-mirrors parent monorepo / full-stack workspace siblings (`../supabase`, `../fixtures`, `../scripts`) in virtual `O(1)` hardlink staging, skips `.next`/`.turbo`/`dist`/`coverage` caches, and baseline-filters pre-existing errors in untouched legacy files so brownfield waves never stall on unrelated dormant code.

## Distributed Safety & Crash-Recovery Guarantees (`v1.6.8`)

- **Dirty-Worktree & Branch-Drift Refusal (`SWARM_E_DIRTY_WORKTREE`, `SWARM_E_STALE_BASE`):** Promotion refuses to overwrite uncommitted Git edits unless `--allow-dirty` is passed, and refuses to promote transactions whose underlying disk files drifted after `tx_id` opened (such as an external `git pull` or branch switch) unless `--allow-stale` is passed.
- **Path & Symlink Sandbox (`SWARM_E_PATH_SANDBOX`, `SWARM_E_PAYLOAD_TOO_LARGE`):** Rejects `../` traversal, null bytes, symlink escapes outside `repoRoot`, writes into `.git/**`, `node_modules/**`, or `.env` secret files, overlays above `4 MiB` per file, and socket frames above `32 MiB`.
- **Durable `tx_id` Sessions & Optimistic CAS (`SWARM_E_TX_CAS_MISMATCH`, `SWARM_E_TX_NOT_FOUND`):** Active transactions persist atomically across `180 s` daemon idle shutdowns and `SIGTERM` restarts, reconnect in-flight RPCs automatically, advance monotonic integer versions (`expected_version` compare-and-swap), and support deletion tombstones (`null`).
- **Two-Phase Write-Ahead Rollback Journal (`SWARM_E_APPLY_ROLLED_BACK`) & `undo`:** Records pre-apply bytes and post-apply SHA-256 digests before touching any checkout file. Any mid-batch failure rolls back every touched file automatically, and `npx swarm-repo undo` restores the prior working tree while refusing to overwrite subsequent hand-edits (`SWARM_E_UNDO_CONFLICT` unless `--force`).
- **HTTP Backoff & Rotating Flight Recorder (`observability.mjs`):** Header-only API auth (`x-goog-api-key`), `AbortController` timeouts (`SWARM_E_PROVIDER_TIMEOUT`), jittered retry + `Retry-After` on HTTP `429`/`5xx`, `MAX_TOKENS` truncation checks (`SWARM_E_OUTPUT_TRUNCATED`), and a `2 MiB` rotating JSONL flight log inspectable via `status` and `events`.

## Requirements

- Node `>= 20.10.0` (Node 20, 22 LTS, and 24 LTS work out of the box, with zero-thread `module.registerHooks` active automatically on Node `>= 22.15`)
- `typescript >= 5.5.0` (declared as a direct dependency of `swarm-repo`, so pure `.js`/`.jsx` Vite repos need zero extra packages)
- Zero Python runtime dependencies

## Quickstart

### Preflight any Vite, Next.js, or TypeScript repository (`< 200 ms`, `0` tokens)

```sh
npx swarm-repo doctor --smoke
```

Run before spending model tokens to verify Node runtime hooks, `tsconfig` / zero-`tsconfig` Vite mode, baseline diagnostics, auto-detected test runner (`vitest`, `jest`, or `node:test`), and same-filesystem `O(1)` hardlink staging.

### Onboard a repository for team-portable MCP + skill routing (zero API key required)

```sh
npx swarm-repo init --portable
```

Warms the resident Unix-socket `.d.ts` daemon, writes `.agents/skills/swarm-repo/SKILL.md`, and automatically merges a team-portable `swarm-repo` entry (`npx -y swarm-repo mcp`, zero machine-specific paths) into `.mcp.json`, `.cursor/mcp.json`, and `.vscode/mcp.json` while preserving existing MCP server entries so Codex, Antigravity, Cursor, and VS Code coordinate parallel edits in RAM instead of spawning `git worktree` checkouts.

### Run a multi-wave nanobot build over structured JSON APIs (`4.3×` lower input tokens)

When `GEMINI_API_KEY` (or `GOOGLE_API_KEY`) or `OPENAI_API_KEY` is set in your shell or `.env`:

```sh
npx swarm-repo run "Refactor quote_engine to multi-currency breakdowns and add Checkout V2 TSX cards" --repo .
```

Calling structured JSON endpoints directly strips the `~12.5k`-token per-subagent tool-schema header down to `~3.8k` input tokens per nanobot (`57.7k` uncached input tokens across a 15-nanobot wave on a 220-file repo instead of `246.1k`), and recruits migration nanobots automatically for downstream callers broken by a contract refactor.

### Inspect live transactions, flight-recorder events, or roll back a committed wave

```sh
npx swarm-repo status --repo .
npx swarm-repo events --repo . --limit 30
npx swarm-repo undo --repo .
```

Use `status` and `events` to inspect active `tx_id` versions, WAL commit receipts, and typed `SWARM_E_*` diagnostics; run `undo` to roll back the latest committed wave in `< 20 ms` without touching files edited by hand afterward.

### Zero-key MCP server for logged-in coding agents & concurrent sessions

```sh
npx swarm-repo mcp --repo .
```

Exposes JSON-RPC 2.0 `stdio` tools backed by the warm RAM daemon (when each saves time or prevents breakage):

- `swarm_doctor`: Run once on an unfamiliar repository to verify `tsconfig` / Vite zero-`tsconfig` resolution, baseline cleanliness, and detected Vitest/Jest/`node:test` runner before starting a wave.
- `swarm_ticket_slice`: Use before Wave 1 planning to cut 100–220+ file `.d.ts` prompts by `88–90%` without hiding 1-hop contract neighbors.
- `swarm_overlay_check`: Catch cross-file type and export errors across the repository in `~20–60 ms` of RAM (or advance a durable `tx_id` with `expected_version` CAS) before writing a single byte to disk.
- `swarm_blast_radius`: Run immediately after locking a breaking contract stub (or file deletion `null` tombstone) to find every unlisted broken `src/` caller in RAM and recruit 1-turn migration workers before merge.
- `swarm_target_slice`: Restrict each Wave 2 nanobot to its `2–4` KB 1-hop `.d.ts` + stub neighborhood (`-93%` to `-95%` prompt size), preventing small models from overwriting unrelated files.
- `swarm_impact`: Run only the test suites transitively importing edited modules during inner repair loops so feedback stays sub-second.
- `swarm_tx_compose`: Auto-merge disjoint files across concurrent `tx_id` agent sessions on one checkout and isolate overlapping shared files for parallel 1-turn arbitration instead of serial `git merge` conflicts.
- `swarm_verify_and_apply`: Execute `.ts`, `.tsx`, `.js`, and `.jsx` tests across 8 workers inside a copy-on-write hardlink tree and promote through the crash-atomic WAL only when all tests pass and dirty/stale checks clear.
- `swarm_undo`: Restore the working tree from the latest WAL commit receipt while protecting any file edited by hand after commit.
- `swarm_status`: Inspect active durable `tx_id` sessions, recent WAL `commit_receipt` digests, and recent JSONL flight-recorder events.
- `swarm_tx_clear`: Drop finished or aborted `tx_id` overlays so subsequent sessions check against clean working-tree state.
