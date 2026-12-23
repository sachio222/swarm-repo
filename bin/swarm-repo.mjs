#!/usr/bin/env node
// `swarm-repo` v1.4 - Zero-worktree parallel TypeScript/TSX nanobot CLI & MCP server (zero Python required).
import fs from 'node:fs';
import path from 'node:path';
import { RepoEngine } from '../src/engine.mjs';
import { initRepository } from '../src/init.mjs';
import { startMcpStdioServer } from '../src/mcp.mjs';
import { runNanobotWaves } from '../src/runner.mjs';

const HELP_TEXT = `swarm-repo v1.6.7 - Zero-worktree parallel TypeScript, JSX, Vite & Next.js nanobot engine

Commands:
  swarm-repo doctor [repo] [--smoke] [--json]
      Verifies Node runtime, tsconfig JSONC/extends/paths/jsx, baseline TypeScript health, auto-detected
      Vitest/Jest/node:test runner, and same-filesystem O(1) hardlink staging in <200 ms (0 tokens).

  swarm-repo init [repo] [--portable] [--cursor] [--vscode] [--no-mcp]
      Warms the RAM TypeScript/TSX daemon and installs .agents/skills/swarm-repo/SKILL.md + portable .mcp.json
      so coding agents run parallel waves in memory instead of spawning git worktrees.

  swarm-repo run <prompt-or-file.md> [--repo .] [--provider gemini|openai] [--model NAME] [--dry-run] [--json-out FILE]
      Locks .d.ts stubs in RAM, auto-recruits migration nanobots for any broken downstream .ts/.tsx
      callers, cuts subagent tool-schema input tokens 4-5x via structured JSON calls, and writes one green diff.

  swarm-repo mcp [--repo .]
      Starts the stdio Model Context Protocol server so logged-in IDE/CLI agents share in-memory
      tx_id overlays, blast-radius checks, and 1-hop AST slices with zero API-key setup.

  swarm-repo ticket-slice <repo> <ticket.md-or-text>
      Extracts only the 1-hop .d.ts neighborhood referenced by a task (~90% smaller on 200+ file repos).

  swarm-repo slice <repo> <target1.ts> [target2.tsx ...] [--tx ID]
      Builds the minimal 2-4 file .d.ts + stub slice for one nanobot builder or test writer.

  swarm-repo check <repo> <overlay.json-or-inline-json> [--tx ID]
      Catches broken downstream callers across the full repo in ~30 ms of RAM with zero disk writes.

  swarm-repo blast-radius <repo> <stub-overlay.json-or-inline-json>
      Pinpoints every unlisted downstream src/ caller broken by a contract change so each gets a 1-turn migrator.

  swarm-repo tx-compose <repo> [tx1,tx2,...]
      Auto-merges disjoint files across concurrent RAM sessions on 1 checkout and isolates colliding shared files.

  swarm-repo impact <repo> [overlay.json] [--tx ID]
      Selects only test suites transitively importing touched src/ modules for sub-second repair loops.

  swarm-repo verify <repo> [overlay.json] [--tx ID] [--selective]
      Runs parallel Node .ts/.tsx tests in a hardlink copy-on-write staging tree without touching working-tree inodes.

  swarm-repo apply <repo> [overlay.json] [--tx ID] [--expected-version N] [--allow-dirty] [--allow-stale]
      Verifies tests in copy-on-write staging and commits via a Two-Phase Write-Ahead Rollback Journal (WAL).

  swarm-repo undo [repo] [journal_id] [--force]
      Restores the working tree from the latest COMMITTED WAL receipt (refusing to clobber post-commit edits unless --force).

  swarm-repo status [repo] | swarm-repo events [repo] [--limit 25]
      Inspects durable tx_id sessions, recent WAL commit receipts, and the 2 MiB JSONL event flight recorder.

  swarm-repo index <repo> | swarm-repo map <repo> | swarm-repo tx-clear <repo> [tx_id]
      Inspects the cached bidirectional .d.ts import graph or resets active RAM transactions.

Payload format:
  <overlay.json> accepts a JSON file path, inline JSON '{"src/foo.ts":"export ...","src/old.ts":null}', or '-' (stdin).
  <ticket.md> accepts a file path, inline task string, or '-' (stdin).
`;

function parseFlags(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      if (['no-mcp', 'dry-run', 'selective', 'help', 'portable', 'cursor', 'vscode', 'json', 'allow-dirty', 'allow-stale', 'force', 'smoke'].includes(k)) {
        flags[k] = true;
      } else {
        flags[k] = argv[++i];
      }
    } else {
      pos.push(a);
    }
  }
  return { pos, flags };
}

function readOverlayArg(arg) {
  if (!arg) return {};
  const trimmed = String(arg).trim();
  let raw;
  if (trimmed === '-') {
    raw = fs.readFileSync(0, 'utf8');
  } else if (trimmed.startsWith('{')) {
    raw = trimmed;
  } else {
    raw = fs.readFileSync(path.resolve(arg), 'utf8');
  }
  const parsed = JSON.parse(raw);
  if (
    parsed &&
    typeof parsed === 'object' &&
    !Array.isArray(parsed) &&
    parsed.overlay &&
    typeof parsed.overlay === 'object' &&
    !Array.isArray(parsed.overlay) &&
    Object.keys(parsed).every((k) => ['overlay', 'tx_id', 'expected_version'].includes(k))
  ) {
    return parsed.overlay;
  }
  return parsed;
}

function readTextOrFileArg(arg) {
  if (!arg) return '';
  if (arg === '-') return fs.readFileSync(0, 'utf8');
  const maybeFile = path.resolve(arg);
  if (fs.existsSync(maybeFile) && fs.statSync(maybeFile).isFile()) {
    return fs.readFileSync(maybeFile, 'utf8');
  }
  return String(arg);
}

async function main() {
  const rawArgs = process.argv.slice(2);
  if (rawArgs.length === 0 || rawArgs[0] === '-h' || rawArgs[0] === '--help' || rawArgs[0] === 'help') {
    process.stdout.write(HELP_TEXT);
    return;
  }

  const cmd = rawArgs[0];
  const { pos, flags } = parseFlags(rawArgs.slice(1));
  if (flags.help || pos.includes('-h')) {
    process.stdout.write(HELP_TEXT);
    return;
  }

  if (cmd === 'mcp') {
    const repo = path.resolve(flags.repo || pos[0] || process.cwd());
    startMcpStdioServer(repo);
    return;
  }

  if (cmd === 'status') {
    const repo = path.resolve(pos[0] || flags.repo || process.cwd());
    const eng = new RepoEngine(repo);
    process.stdout.write(JSON.stringify(await eng.status({ eventLimit: flags.limit ? Number(flags.limit) : 25 }), null, 2) + '\n');
    return;
  }

  if (cmd === 'events') {
    const repo = path.resolve(pos[0] || flags.repo || process.cwd());
    const eng = new RepoEngine(repo);
    const st = await eng.status({ eventLimit: flags.limit ? Number(flags.limit) : 40 });
    process.stdout.write(JSON.stringify(st.recent_events, null, 2) + '\n');
    return;
  }

  if (cmd === 'undo') {
    const repo = path.resolve(pos[0] || flags.repo || process.cwd());
    const eng = new RepoEngine(repo);
    const res = await eng.undo({ journalId: pos[1] || flags.journal || null, force: Boolean(flags.force) });
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
    process.exit(res.ok ? 0 : 1);
  }

  if (cmd === 'doctor') {
    const repo = path.resolve(pos[0] || flags.repo || process.cwd());
    const eng = new RepoEngine(repo);
    const rep = await eng.doctor({ smoke: Boolean(flags.smoke) });
    if (flags.json) {
      process.stdout.write(JSON.stringify(rep, null, 2) + '\n');
    } else {
      process.stdout.write(`swarm-repo doctor - ${rep.repo} (${rep.elapsed_ms} ms)\n\n`);
      for (const c of rep.checks) {
        const mark = c.ok ? '✔' : '✖';
        process.stdout.write(`  ${mark} [${c.check}] ${c.detail}\n      → ${c.advice}\n`);
      }
      process.stdout.write(`\nStatus: ${rep.ok ? 'READY' : 'ACTION NEEDED'}${rep.baseline_clean ? '' : ' (note: pre-existing TS errors in repo)'}\n`);
    }
    process.exit(rep.ok ? 0 : 1);
  }

  if (cmd === 'init') {
    const repo = path.resolve(pos[0] || flags.repo || process.cwd());
    const res = await initRepository(repo, {
      writeMcp: !flags['no-mcp'],
      writeCursorMcp: flags.cursor ? true : null,
      writeVscodeMcp: flags.vscode ? true : null,
      portable: Boolean(flags.portable),
    });
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
    if (!flags.json && process.stdout.isTTY) {
      const next = Array.isArray(res.next_steps) ? res.next_steps.join('; ') : (res.next_steps || '');
      process.stderr.write(`swarm-repo init: indexed ${res.indexed_files} files, skill=${res.skill_installed}\n`);
      process.stderr.write(`MCP configs: mcp=${res.mcp_config_updated}, cursor=${res.cursor_mcp_config_updated}, vscode=${res.vscode_mcp_config_updated}\n`);
      process.stderr.write(`Next steps: ${next}\n`);
    }
    return;
  }

  if (cmd === 'run') {
    if (!pos[0]) {
      process.stderr.write('Usage: swarm-repo run <prompt-or-ticket.md> [--repo .] [--provider gemini|openai] [--model NAME]\n');
      process.exit(1);
    }
    const repo = path.resolve(flags.repo || process.cwd());
    const ticketText = readTextOrFileArg(pos[0]);
    const res = await runNanobotWaves({
      repoRoot: repo,
      ticketText,
      provider: flags.provider || null,
      model: flags.model || null,
      concurrency: flags.concurrency ? Number(flags.concurrency) : 16,
      maxFilesPerBuilder: flags['max-files'] ? Number(flags['max-files']) : 1,
      dryRun: Boolean(flags['dry-run']),
      allowDirty: Boolean(flags['allow-dirty']),
      onLog: (line) => process.stderr.write(`${line}\n`),
    });
    if (flags['json-out']) {
      const outP = path.resolve(flags['json-out']);
      fs.mkdirSync(path.dirname(outP), { recursive: true });
      fs.writeFileSync(outP, JSON.stringify(res, null, 2) + '\n', 'utf8');
    }
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
    process.exit(res.ok ? 0 : 1);
  }

  const repoArg = pos[0] || flags.repo;
  if (!repoArg) {
    process.stderr.write(HELP_TEXT);
    process.exit(1);
  }
  const eng = new RepoEngine(repoArg);

  if (cmd === 'index') {
    process.stdout.write(JSON.stringify(await eng.index(), null, 2) + '\n');
  } else if (cmd === 'map') {
    process.stdout.write((await eng.compactRepoMap()) + '\n');
  } else if (cmd === 'ticket-slice') {
    if (!pos[1]) {
      process.stderr.write('Usage: swarm-repo ticket-slice <repo> <ticket.md-or-inline-text>\n');
      process.exit(1);
    }
    const ticketTxt = readTextOrFileArg(pos[1]);
    const res = await eng.sliceForTicket(ticketTxt);
    process.stdout.write(res.text + '\n');
  } else if (cmd === 'slice') {
    const targets = pos.slice(1);
    if (targets.length === 0) {
      process.stderr.write('Usage: swarm-repo slice <repo> <target1.ts> [target2.tsx ...] [--tx ID]\n');
      process.exit(1);
    }
    let stubs = {};
    if (flags.tx) {
      stubs = (await eng.txGet(flags.tx)).overlay || {};
    }
    const res = await eng.sliceForTargets(targets, stubs);
    process.stdout.write(res.text + '\n');
  } else if (cmd === 'check') {
    const ov = readOverlayArg(pos[1]);
    const expVer = flags['expected-version'] !== undefined ? Number(flags['expected-version']) : null;
    const res = flags.tx
      ? await eng.txPut(flags.tx, ov, true, { expectedVersion: expVer })
      : await eng.checkOverlay(ov);
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
    process.exit(res.ok ? 0 : 1);
  } else if (cmd === 'impact') {
    let ov = pos[1] ? readOverlayArg(pos[1]) : {};
    if (flags.tx) ov = { ...((await eng.txGet(flags.tx)).overlay || {}), ...ov };
    process.stdout.write(JSON.stringify(await eng.affectedTests(ov), null, 2) + '\n');
  } else if (cmd === 'verify') {
    let ov = pos[1] ? readOverlayArg(pos[1]) : {};
    if (flags.tx) ov = { ...((await eng.txGet(flags.tx)).overlay || {}), ...ov };
    const res = await eng.verifyInStaging(ov, { selective: Boolean(flags.selective) });
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
    process.exit(res.ok ? 0 : 1);
  } else if (cmd === 'apply') {
    const ov = pos[1] ? readOverlayArg(pos[1]) : {};
    const expVer = flags['expected-version'] !== undefined ? Number(flags['expected-version']) : null;
    const res = await eng.applyVerified(ov, {
      txId: flags.tx || null,
      expectedVersion: expVer,
      allowDirty: Boolean(flags['allow-dirty']),
      allowStale: Boolean(flags['allow-stale']),
    });
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
    process.exit(res.ok ? 0 : 1);
  } else if (cmd === 'tx-clear') {
    const res = await eng.txClear(pos[1] || flags.tx || null);
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
  } else if (cmd === 'blast-radius') {
    const ov = readOverlayArg(pos[1]);
    const res = await eng.discoverBlastRadius(ov);
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
  } else if (cmd === 'tx-compose') {
    const txIds = pos.slice(1);
    const res = await eng.txCompose(txIds.length > 0 ? txIds : null);
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
  } else {
    process.stderr.write(`Unknown command: ${cmd}\n\n${HELP_TEXT}`);
    process.exit(1);
  }
}

main().catch((err) => {
  process.stderr.write(`swarm-repo error: ${err && err.message ? err.message : err}\n`);
  process.exit(1);
});
