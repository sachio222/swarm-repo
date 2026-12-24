// 1-command zero-worktree onboarding (`npx swarm-repo init`) for TypeScript, JavaScript/ESM, Vite, Next.js, and Python 3 repositories.
// Pre-warms the RAM AST daemon, writes `.agents/skills/swarm-repo/SKILL.md`, and merges portable `.mcp.json` config.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectProjectStack } from './adapters.mjs';
import { RepoEngine } from './engine.mjs';

const CLI_BIN_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/swarm-repo.mjs');

function findBinaryOnPath(binName) {
  const pathEnv = process.env.PATH || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32' ? ['.cmd', '.exe', '.bat', ''] : [''];
  for (const d of dirs) {
    for (const ext of exts) {
      const cand = path.join(d, binName + ext);
      try {
        if (fs.existsSync(cand) && fs.statSync(cand).isFile()) return cand;
      } catch {}
    }
  }
  return null;
}

/**
 * Non-destructively merge the `swarm-repo` MCP server entry into a JSON config file.
 * @param {string} filePath
 * @param {{ command: string, args: string[] }} mcpEntry
 * @param {{ serversKey?: string, entryExtras?: Record<string, unknown> | null }} [options]
 */
function mergeMcpConfigFile(filePath, mcpEntry, { serversKey = 'mcpServers', entryExtras = null } = {}) {
  let existing = {};
  if (fs.existsSync(filePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        existing = parsed;
      }
    } catch {
      existing = {};
    }
  }
  const existingServers =
    existing[serversKey] && typeof existing[serversKey] === 'object' && !Array.isArray(existing[serversKey])
      ? existing[serversKey]
      : {};
  const mergedEntry = entryExtras ? { ...entryExtras, ...mcpEntry } : mcpEntry;
  const servers = { ...existingServers, 'swarm-repo': mergedEntry };
  const nextMcp = { ...existing, [serversKey]: servers };
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(nextMcp, null, 2) + '\n', 'utf8');
}

export function buildAgentSkillMarkdown() {
  return `---
name: swarm-repo
description: Zero-worktree parallel TypeScript, JavaScript/ESM, React (.tsx & .jsx), Vite, Next.js, and Python 3 nanobot execution plus lock-free N-workers-into-1-file keyed sharding (v1.7.0). Replaces git worktree branches and serial git merge queues for 4+ file changes, breaking shared contract refactors, 10-40 worker data/registry maps, and concurrent multi-session edits using ~30 ms RAM contract locks, 93-95% smaller 1-hop AST slices, optional URL liveness checks, crash-atomic WAL apply, and instant undo.
---

# Zero-Worktree Parallel TypeScript, JavaScript/ESM, Vite, Next.js & Python Waves (\`swarm-repo\` v1.7.0)

Whenever a feature, breaking contract refactor, or research/registry fan-out touches **4 or more TypeScript, JavaScript/ESM, \`.tsx\`, \`.jsx\`, or Python \`.py\` files** (or when 10-40 parallel workers populate one shared file, or multiple coding sessions share one checkout), use \`swarm-repo\` instead of creating \`git worktree\` branches. Isolated Git worktrees duplicate shared contract edits across branches and burn 60-80% of runtime resolving \`<<<<<<<\` merge conflicts; locking contracts and keyed shards in RAM first prevents collisions before any byte touches disk.

*(Keep small 1-3 file bug fixes in a single agent turn, which costs fewer tokens than fanning out a wave.)*

## Supported Stacks (\`v1.7.0\`)

- **TypeScript, Next.js & Vite (\`.ts\`, \`.tsx\`, \`.js\`, \`.jsx\`):** Full \`tsconfig.json\` (JSONC, \`extends\`, \`tsconfig.app.json\` project references, \`@/*\` paths), \`vite.config\` \`resolve.alias\`, and synthesized in-memory \`allowJs\` AST checking for zero-\`tsconfig\` Vite apps.
- **Zero-Config Browser ES Module Folders (\`index.html\` + modular \`.js\`/\`.mjs\`):** Indexes and verifies native ES module websites with zero \`package.json\` or bundler config on disk.
- **Python 3 (\`pyproject.toml\`, \`requirements.txt\`, or \`*.py\`):** Native Python stdlib \`ast\` \`.pyi\` 1-hop slicing, RAM syntax and cross-module import/symbol verification, and \`pytest\` or \`unittest\` copy-on-write staging (zero extra \`pip\` packages needed).
- **Mixed \`Python + web/\` Full-Stack Contract-First Waves:** Lock the shared HTTP/JSON schema first, then run \`--tx\` waves on both the Python root/backend and the \`./web\` frontend (for Go or Rust backends, lock the JSON contract first and assign disjoint 1-file backend slices).

## Preflight Check (0 tokens, < 200 ms)

Run \`swarm_doctor\` (Model Context Protocol tool) or \`npx swarm-repo doctor --smoke\` to verify runtime health, module-graph resolution, baseline diagnostics, and end-to-end test execution (\`vitest\`, \`jest\`, \`node:test\`, \`pytest\`, or \`unittest\`).

## Mode A: Direct 3-Wave Nanobot Runner & Sharded Map-Reduce (when \`GEMINI_API_KEY\` or \`OPENAI_API_KEY\` is set)

Runs Wave 1 (1-hop stub lock + RAM blast-radius caller discovery) -> Wave 2 (parallel single-file builders, caller migrators, and spec tests with 4-5x lower input tokens) -> Wave 3 (copy-on-write test verification, optional \`--verify-urls\` dead-link check, and crash-atomic WAL apply):

\`\`\`sh
npx swarm-repo run "Refactor quote_engine and add Checkout V2 cards" --repo .
npx swarm-repo map "Find official state wildlife agency regulations URL" --items GA,SC,NC,TN --target src/shared/area-urls.mjs --export AREA_URLS --search --verify-urls --apply
\`\`\`

## Mode B: Zero-Key Native Subagent Waves & Concurrent Sessions (MCP tools or CLI \`--tx\`)

**Zero-Restart CLI Fallback:** If \`swarm_doctor\` is active as an MCP tool in the current session, call the \`swarm_*\` MCP tools directly. If MCP has not been reloaded in the current editor chat yet, run the identical \`npx swarm-repo <cmd> ... --tx <id>\` CLI commands immediately (\`ticket-slice\`, \`check\`, \`shard\`, \`blast-radius\`, \`slice\`, \`verify\`, \`apply\`, \`undo\`) so no editor restart is required.
- **Overlay payload schema:** Every \`overlay\` argument is a flat JSON map \`{"src/path.ts": "full file content", "src/deleted.ts": null}\` (accepts a JSON file path, inline JSON string, or \`-\` stdin).
- **N-workers-into-1-file keyed sharding (\`swarm_tx_shard\` / \`swarm-repo shard\`):** When 10-40 parallel research or coding subagents must populate a single shared URL map, registry, route table, barrel export, Python dict, or JSON file, never have workers overwrite the whole file. Have each worker write ONLY its own key in RAM:
  - MCP: \`swarm_tx_shard({ tx_id: "wave1", target: "src/shared/area-urls.mjs", shard_key: "GA", value: "https://georgiawildlife.com/hunting/regulations", export_name: "AREA_URLS" })\`
  - CLI: \`npx swarm-repo shard . src/shared/area-urls.mjs GA '"https://georgiawildlife.com/hunting/regulations"' --export AREA_URLS --tx wave1\`
  Pass \`check: false\` (\`--no-check\`) during high-fanout bursts so shards accumulate lock-free in RAM, then run one \`swarm_overlay_check\` / \`swarm_verify_and_apply\` across all keys at once.
- **Opt-in URL liveness check (\`verify_urls: true\` / \`--verify-urls\`):** Pass \`verify_urls: true\` on \`swarm_verify_and_apply\` (or \`--verify-urls\` on \`verify\`, \`apply\`, \`run\`, or \`map\`) when waves emit external URLs so dead \`404\` links fail in staging before promotion (\`0\` network requests run unless enabled).

1. **Slice the repository surface (~90% fewer tokens than reading every file):**
   - MCP: \`swarm_ticket_slice({ ticket })\`
2. **Wave 1: Lock exported contract stubs in RAM (\`tx_id = "wave1"\`) & check blast radius:**
   - Submit stubs to \`swarm_overlay_check({ tx_id: "wave1", overlay: stubs })\`.
   - If changing an existing signature or deleting a file (\`null\` tombstone), call \`swarm_blast_radius({ overlay: stubs })\` to list every broken downstream caller in ~30 ms and recruit one 1-turn migration worker per caller.
3. **Wave 2: Fan out 1-turn parallel subagents (1 file via \`swarm_target_slice\`, or 1 key via \`swarm_tx_shard\`):**
   - Give each file builder ONLY \`swarm_target_slice({ tx_id: "wave1", targets: ["src/..."] })\` (~3-4 KB) and validate via \`swarm_overlay_check({ tx_id: "wave1", overlay: workerFiles })\`.
   - Give each registry/research shard worker its key and record via \`swarm_tx_shard({ tx_id: "wave1", target: "...", shard_key: "...", value: ... })\`.
   - Merge concurrent top-level sessions (\`tx_id = "session-a"\`, \`"session-b"\`) in RAM via \`swarm_tx_compose({ tx_ids: ["session-a", "session-b"] })\`.
4. **Wave 3: Verify in copy-on-write staging & promote via crash-atomic WAL (or roll back via \`undo\`):**
   - Call \`swarm_verify_and_apply({ tx_id: "wave1", apply: true, verify_urls: false })\` (protects dirty Git files unless \`allow_dirty: true\`, and blocks stale base drift unless \`allow_stale: true\`).
   - Inspect active durable transactions and events via \`swarm_status\`, or roll back the latest wave cleanly via \`swarm_undo\` (\`npx swarm-repo undo\`).
`;
}

export async function initRepository(
  repoRoot = process.cwd(),
  { writeMcp = true, writeCursorMcp = null, writeVscodeMcp = null, binCommand = null, portable = false } = {}
) {
  const absRepo = path.resolve(repoRoot);
  const stack = detectProjectStack(absRepo);
  if (!stack.supported) {
    if (Array.isArray(stack.subprojects) && stack.subprojects.length > 0) {
      throw new Error(
        `No supported module graph at ${absRepo} (${stack.language}), but found subproject(s): ${stack.subprojects.map((s) => './' + s).join(', ')}. Run: npx swarm-repo init ./${stack.subprojects[0]} --portable`
      );
    }
    throw new Error(
      `Unsupported repository (${stack.language}) at ${absRepo}: no TypeScript/JavaScript config, browser ES module entrypoint, or Python 3 project found. Use single or disjoint-file subagents on pure Go, Rust, or non-module static HTML projects.`
    );
  }

  const eng = new RepoEngine(absRepo);
  const idx = await eng.index();
  const chk = await eng.checkOverlay({});
  const runner = eng.detectTestRunner(absRepo);

  const skillPath = path.join(absRepo, '.agents', 'skills', 'swarm-repo', 'SKILL.md');
  fs.mkdirSync(path.dirname(skillPath), { recursive: true });
  fs.writeFileSync(skillPath, buildAgentSkillMarkdown(), 'utf8');

  let mcpPath = null;
  let cursorMcpPath = null;
  let vscodeMcpPath = null;
  let mcpEntry = null;
  if (writeMcp) {
    // Avoid leaking machine-specific `/Users/...` or ephemeral `~/.npm/_npx/...` paths into team `.mcp.json` files!
    const isEphemeralNpxCache = CLI_BIN_PATH.includes(`${path.sep}_npx${path.sep}`);
    if (binCommand) {
      mcpEntry = { command: binCommand, args: ['mcp'] };
    } else if (portable || isEphemeralNpxCache) {
      mcpEntry = { command: 'npx', args: ['-y', 'swarm-repo', 'mcp'] };
    } else if (findBinaryOnPath('swarm-repo')) {
      mcpEntry = { command: 'swarm-repo', args: ['mcp'] };
    } else {
      mcpEntry = { command: process.execPath, args: [CLI_BIN_PATH, 'mcp'] };
    }

    mcpPath = path.join(absRepo, '.mcp.json');
    mergeMcpConfigFile(mcpPath, mcpEntry);

    const cursorDir = path.join(absRepo, '.cursor');
    if (writeCursorMcp === true || (writeCursorMcp !== false && fs.existsSync(cursorDir))) {
      fs.mkdirSync(cursorDir, { recursive: true });
      cursorMcpPath = path.join(cursorDir, 'mcp.json');
      mergeMcpConfigFile(cursorMcpPath, mcpEntry);
    }

    const vscodeDir = path.join(absRepo, '.vscode');
    if (writeVscodeMcp === true || (writeVscodeMcp !== false && fs.existsSync(vscodeDir))) {
      fs.mkdirSync(vscodeDir, { recursive: true });
      vscodeMcpPath = path.join(vscodeDir, 'mcp.json');
      mergeMcpConfigFile(vscodeMcpPath, mcpEntry, {
        serversKey: 'servers',
        entryExtras: { type: 'stdio' },
      });
    }
  }

  return {
    ok: true,
    repo: absRepo,
    stack,
    indexed_files: idx.file_count,
    index_elapsed_ms: idx.elapsed_ms,
    baseline_typecheck_ok: chk.ok,
    baseline_typecheck_ms: chk.elapsed_ms,
    detected_test_runner: runner.kind,
    skill_installed: skillPath,
    mcp_config_updated: mcpPath,
    cursor_mcp_config_updated: cursorMcpPath,
    vscode_mcp_config_updated: vscodeMcpPath,
    mcp_server_entry: mcpEntry,
    next_steps: [
      'If swarm_doctor is loaded as an MCP tool in this chat, use the swarm_* MCP tools directly.',
      'If MCP has not been reloaded yet, run the --tx CLI twins immediately without restarting your editor (npx swarm-repo ticket-slice . "<task>", check . \'{"src/file.ts":"..."}\' --tx wave1, shard . src/map.mjs KEY \'"val"\' --tx wave1, slice . src/file.ts --tx wave1, apply . --tx wave1), or reload your MCP window to activate MCP tools.',
      'Roll back the latest committed wave at any time with swarm_undo or npx swarm-repo undo .',
    ],
  };
}
