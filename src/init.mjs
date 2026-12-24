// 1-command zero-worktree onboarding (`npx swarm-repo init`) for any TypeScript or Next.js/React `.tsx` Git repository.
// Pre-warms the RAM `.d.ts` daemon, writes `.agents/skills/swarm-repo/SKILL.md`, and merges portable `.mcp.json` config.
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
description: Zero-worktree parallel TypeScript, JavaScript, React (.tsx & .jsx), Vite, and Next.js nanobot execution for multi-file edits (4+ files, cross-cutting API + UI changes, breaking shared contract refactors, or multi-session concurrent edits). Replaces git worktree branches and serial git merge queues with a ~30 ms in-memory contract stub lock, compiler-recruited blast-radius migration, 93-95% smaller 1-hop AST prompt slices, crash-atomic WAL apply, and instant undo.
---

# Zero-Worktree Parallel TypeScript, JSX, Vite & Next.js Waves (\`swarm-repo\`)

Whenever a feature, breaking contract refactor, or component batch touches **4 or more TypeScript / JavaScript / \`.tsx\` / \`.jsx\` files** (or when multiple coding sessions share one checkout), use \`swarm-repo\` instead of creating \`git worktree\` branches. Isolated Git worktrees duplicate shared contract edits across branches and lose 60-80% of runtime resolving \`<<<<<<<\` merge conflicts; locking stubs in RAM first prevents branch conflicts before implementation begins.

*(Leave small 1-3 file bug fixes to a single agent, which uses fewer tokens than fanning out a wave.)*

## Preflight Check (0 tokens, < 200 ms)

Run \`swarm_doctor\` (MCP) or \`npx swarm-repo doctor --smoke\` to verify \`tsconfig.json\` (or synthesized zero-\`tsconfig\` Vite \`.js\`/\`.jsx\` mode), \`@/*\` / \`vite.config\` path aliases, baseline diagnostics, and end-to-end test execution (\`vitest\`, \`jest\`, or \`node:test\`).

## Mode A: Direct 3-Wave Nanobot Runner (when \`GEMINI_API_KEY\` or \`OPENAI_API_KEY\` is set)

Runs Wave 1 (1-hop stub lock + RAM blast-radius caller discovery) -> Wave 2 (parallel single-file builders, caller migrators, and spec tests with 4-5x lower input tokens) -> Wave 3 (copy-on-write test verification & crash-atomic WAL apply):

\`\`\`sh
npx swarm-repo run "Refactor quote_engine and add Checkout V2 TSX cards" --repo .
\`\`\`

## Mode B: Zero-Key Native Subagent Waves & Concurrent Sessions (MCP tools or CLI \`--tx\`)

**Zero-Restart CLI Fallback:** If \`swarm_doctor\` is loaded as an MCP tool in the current session, use the \`swarm_*\` MCP tools. If MCP has not been reloaded in the current editor chat yet, run the identical \`npx swarm-repo <cmd> ... --tx <id>\` CLI twins immediately (\`npx swarm-repo ticket-slice . "<task-or-ticket.md>"\`, \`npx swarm-repo check . '{"src/foo.ts":"export ..."}' --tx wave1\`, \`npx swarm-repo blast-radius . '{"src/foo.ts":"export ..."}'\`, \`npx swarm-repo slice . <file> --tx wave1\`, \`npx swarm-repo apply . --tx wave1\`, \`npx swarm-repo undo .\`) so no editor restart is needed for the first wave.
- **Overlay payload schema:** Every \`overlay\` argument (and CLI \`<overlay.json-or-inline-json>\`) is a flat JSON map \`{"src/path.ts": "full file content", "src/deleted.ts": null}\` (accepts a JSON file path, inline JSON string, or \`-\` stdin).
- **Single-pass Wave 3 verification:** \`npx swarm-repo apply . --tx wave1\` (and \`swarm_verify_and_apply({ tx_id: "wave1", apply: true })\`) automatically extracts Vitest \`--project\` flags from \`package.json\` \`scripts.test\`, mirrors parent workspace siblings (\`../supabase\`, \`../fixtures\`, \`../scripts\`) in virtual copy-on-write staging with a 300s default suite budget, and writes to disk only when green. Pass \`--selective\` (\`selective: true\`) for AST-impacted tests only, \`--project <name>\` to override projects, or \`--test-timeout <seconds>\` (\`timeout_ms\`) for longer suites.

1. **Slice the repository surface (~90% fewer tokens than reading every file):**
   - MCP: \`swarm_ticket_slice({ ticket })\`
2. **Wave 1: Lock exported contract / function stubs in RAM (\`tx_id = "wave1"\`) & check blast radius:**
   - Submit stubs to \`swarm_overlay_check({ tx_id: "wave1", overlay: stubs })\`.
   - If refactoring an existing signature or deleting a file (\`null\` tombstone), call \`swarm_blast_radius({ overlay: stubs })\` to get the exact list of broken downstream \`src/\` callers in ~30 ms and recruit one 1-turn migration worker per caller.
3. **Wave 2: Fan out 1-turn parallel subagents (1 file + \`swarm_target_slice\` per worker):**
   - Give each subagent ONLY \`swarm_target_slice({ tx_id: "wave1", targets: ["src/..."] })\` (~3-4 KB) and check its output via \`swarm_overlay_check({ tx_id: "wave1", overlay: workerFiles })\` (pass \`expected_version\` for optimistic CAS when needed).
   - When running multiple top-level agent sessions concurrently on 1 checkout (\`tx_id = "session-a"\`, \`"session-b"\`), merge them in memory via \`swarm_tx_compose({ tx_ids: ["session-a", "session-b"] })\`.
4. **Wave 3: Verify in hardlink staging & promote via crash-atomic WAL (or roll back via \`undo\`):**
   - Call \`swarm_verify_and_apply({ tx_id: "wave1", apply: true })\` (refuses to overwrite dirty Git files unless \`allow_dirty: true\`, and blocks stale base drift unless \`allow_stale: true\`).
   - Use \`swarm_status\` to inspect active durable transactions and flight-recorder events, or \`swarm_undo\` (\`npx swarm-repo undo\`) to roll back the latest committed wave cleanly.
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
        `No JS/TS config at ${absRepo} (${stack.language}), but found JS/TS subproject(s): ${stack.subprojects.map((s) => './' + s).join(', ')}. Run: npx swarm-repo init ./${stack.subprojects[0]} --portable`
      );
    }
    throw new Error(
      `Unsupported repository (${stack.language}) at ${absRepo}: no tsconfig.json, jsconfig.json, vite.config.*, or package.json found. swarm-repo coordinates JavaScript/TypeScript module graphs; use single or native subagents on pure Python, Go, Rust, or static HTML projects.`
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
      'If MCP has not been reloaded yet, run the --tx CLI twins immediately without restarting your editor (npx swarm-repo ticket-slice . "<task>", check . \'{"src/file.ts":"..."}\' --tx wave1, slice . src/file.ts --tx wave1, apply . --tx wave1), or reload your MCP window to activate MCP tools.',
      'Roll back the latest committed wave at any time with swarm_undo or npx swarm-repo undo .',
    ],
  };
}
