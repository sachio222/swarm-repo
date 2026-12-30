#!/usr/bin/env node
// `swarm-repo` v1.7.4 - Zero-worktree parallel TypeScript, JavaScript/ESM, Vite, Next.js & Python nanobot CLI & MCP server.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { RepoEngine, normalizeProjectList, parseDurationMs } from '../src/engine.mjs';
import { initRepository } from '../src/init.mjs';
import { startMcpStdioServer } from '../src/mcp.mjs';
import { runNanobotWaves, runShardedMap } from '../src/runner.mjs';

const HELP_TEXT = `swarm-repo v1.7.5 - Zero-worktree parallel TypeScript, JavaScript/ESM, Vite, Next.js & Python nanobot engine

Commands:
  swarm-repo doctor [repo] [--smoke] [--adapter python|ts-js-vite] [--project NAME] [--test-timeout SEC] [--owner NAME] [--json]
      Verifies Node/Python runtime, tsconfig or zero-config ESM/Vite/Python graph, baseline health, and
      auto-detected Vitest/Jest/node:test/pytest/unittest runner in <200 ms before spending model tokens.

  swarm-repo init [repo] [--portable] [--adapter python|ts-js-vite] [--cursor] [--vscode] [--no-mcp]
      Warms the RAM AST daemon and installs .agents/skills/swarm-repo/SKILL.md + portable .mcp.json
      so coding agents run parallel waves and keyed shards in memory instead of spawning git worktrees.

  swarm-repo claim <repo> [file1 file2 ...] [--tx ID|auto] [--owner NAME] [--intent TEXT] [--shards file:k1,k2] [--shared-tx]
      Registers an Air-Traffic Control flight plan in shared memory (<5 ms, 0 disk writes) for whole files
      or sub-file shard keys so concurrent agent windows see active leases and reject overlapping claims early.

  swarm-repo run <prompt-or-file.md> [--repo .] [--provider gemini|openai] [--model NAME] [--search] [--verify-urls] [--dry-run] [--json-out FILE]
      Locks contract stubs in RAM, auto-recruits migration nanobots for broken downstream callers,
      cuts subagent tool-schema input tokens 4-5x via structured JSON calls, and writes one green diff.

  swarm-repo shard <repo> <target-file> <shard-key> <value-or-json> [--tx ID|auto] [--owner NAME] [--intent TEXT] [--shared-tx] [--export NAME] [--mode object|json|python-dict|barrel] [--raw-expr] [--as-const] [--no-check]
      Inserts one worker's keyed entry into a shared .ts/.mjs/.js/.json/.py module in RAM without whole-file
      overwrite collisions (defaults --tx to 'wave1'; pass --no-check during high-fanout bursts).

  swarm-repo map <prompt-or-file> --items <a,b,c-or-json-file> --target <file> [--repo .] [--tx ID] [--export NAME] [--mode MODE] [--search] [--verify-urls] [--apply] [--allow-dirty]
      Fans out parallel structured-JSON workers across --items, accumulates all keyed shards in RAM via
      txShard, runs one whole-repo type/syntax check (+ optional URL check), and promotes when --apply is set.

  swarm-repo mcp [--repo .] [--adapter python|ts-js-vite]
      Starts the stdio Model Context Protocol server so logged-in IDE/CLI agents share in-memory
      tx_id overlays, flight-plan claims, keyed shards, blast-radius checks, and 1-hop AST slices with zero API-key setup.

  swarm-repo ticket-slice <repo> <ticket.md-or-text> [--adapter python|ts-js-vite] [--owner NAME]
      Extracts only the 1-hop .d.ts/.pyi neighborhood referenced by a task (~90% smaller on 200+ file repos).

  swarm-repo slice <repo> <target1> [target2 ...] [--tx ID] [--adapter python|ts-js-vite] [--owner NAME]
      Builds the minimal 2-4 file .d.ts/.pyi + stub slice for one nanobot builder or test writer.

  swarm-repo check <repo> <overlay.json-or-inline-json> [--tx ID|auto] [--owner NAME] [--intent TEXT] [--shared-tx]
      Catches broken downstream callers across the full repo in ~20-60 ms of RAM with zero disk writes.

  swarm-repo blast-radius <repo> <stub-overlay.json-or-inline-json>
      Pinpoints every unlisted downstream caller broken by a contract change so each gets a 1-turn migrator.

  swarm-repo tx-compose <repo> [tx1,tx2,...]
      Auto-merges disjoint files and sub-file shards across concurrent RAM sessions on 1 checkout and isolates colliding shared files.

  swarm-repo tx-rollback <repo> [tx_id] [--tx ID|auto] [--steps N] [--to-version N] [--drop-file PATH] [--drop-shard FILE:K1,K2] [--expected-version N] [--owner NAME] [--shared-tx] [--no-check]
      Rolls an active RAM transaction back by N steps, restores a checkpoint version (up to 16), or evicts specific files or shard keys without disk tombstones.

  swarm-repo impact <repo> [overlay.json] [--tx ID]
      Selects only test suites transitively importing touched modules for sub-second repair loops.

  swarm-repo verify <repo> [overlay.json] [--tx ID|auto] [--compose tx1,tx2] [--owner NAME] [--shared-tx] [--selective] [--verify-urls] [--stage-build] [--no-stage-build] [--include-dist] [--project NAME] [--test-timeout SEC]
      Runs parallel tests (+ optional staged build, dist/ copy-seeding, and HTTP dead-link checks) in a virtual workspace hardlink staging tree.

  swarm-repo apply <repo> [overlay.json] [--tx ID|auto] [--compose tx1,tx2] [--owner NAME] [--shared-tx] [--selective] [--verify-urls] [--stage-build] [--no-stage-build] [--include-dist] [--project NAME] [--test-timeout SEC] [--expected-version N] [--allow-dirty] [--allow-stale]
      Verifies tests (+ optional staged build, dist/ copy-seeding, and URL liveness) in copy-on-write staging and commits via a crash-atomic WAL with per-tx provenance.

  swarm-repo undo [repo] [journal_id] [--journal ID] [--tx ID] [--steps N] [--to-version N] [--drop-file PATH] [--drop-shard FILE:K1,K2] [--owner NAME] [--shared-tx] [--force]
      Rolls back a committed WAL promotion on disk (by latest wave, journal_id, or tx_id while preserving sibling shards and composed peers) or rolls back an unpromoted RAM tx.

  swarm-repo status [repo] [--owner NAME] | swarm-repo events [repo] [--limit 25]
      Inspects durable tx_id sessions, flight-plan claims, recent WAL commit receipts, and the 2 MiB JSONL event flight recorder.

  swarm-repo index <repo> | swarm-repo repo-map <repo> | swarm-repo tx-clear <repo> [tx_id] [--owner NAME] [--all]
      Inspects the cached bidirectional .d.ts/.pyi import graph or resets active RAM transactions (--all clears across all owners).

Payload format:
  <overlay.json> accepts a JSON file path, inline JSON '{"src/foo.ts":"export ...","src/old.ts":null}', or '-' (stdin).
  <ticket.md> accepts a file path, inline task string, or '-' (stdin).
`;

function parseFlags(argv) {
  const pos = [];
  const flags = {};
  const BOOL_KEYS = new Set([
    'no-mcp',
    'no-check',
    'dry-run',
    'selective',
    'help',
    'portable',
    'cursor',
    'vscode',
    'json',
    'allow-dirty',
    'allow-stale',
    'force',
    'smoke',
    'verify-urls',
    'stage-build',
    'no-stage-build',
    'include-dist',
    'search',
    'raw-expr',
    'as-const',
    'apply',
    'shared-tx',
    'all',
    'version',
  ]);
  const LIST_KEYS = new Set([
    'project',
    'projects',
    'shards',
    'drop-file',
    'drop-files',
    'drop-shard',
    'drop-shards',
    'compose',
  ]);

  const recordFlag = (k, val) => {
    if (LIST_KEYS.has(k)) {
      if (k === 'shards') {
        if (!Array.isArray(flags.shardsList)) flags.shardsList = [];
        flags.shardsList.push(val);
      } else if (k === 'drop-file' || k === 'drop-files') {
        if (!Array.isArray(flags.dropFilesList)) flags.dropFilesList = [];
        flags.dropFilesList.push(val);
      } else if (k === 'drop-shard' || k === 'drop-shards') {
        if (!Array.isArray(flags.dropShardsList)) flags.dropShardsList = [];
        flags.dropShardsList.push(val);
      } else if (k === 'compose') {
        if (!Array.isArray(flags.composeList)) flags.composeList = [];
        flags.composeList.push(val);
      } else {
        if (!Array.isArray(flags.projects)) flags.projects = [];
        flags.projects.push(val);
      }
    } else {
      flags[k] = val;
    }
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const raw = a.slice(2);
      const eq = raw.indexOf('=');
      if (eq > 0) {
        const k = raw.slice(0, eq);
        const v = raw.slice(eq + 1);
        recordFlag(k, BOOL_KEYS.has(k) ? v !== 'false' : v);
      } else if (BOOL_KEYS.has(raw)) {
        flags[raw] = true;
      } else {
        recordFlag(raw, argv[++i]);
      }
    } else {
      pos.push(a);
    }
  }
  return { pos, flags };
}

function resolveCliOwner(flags) {
  if (flags.owner) return String(flags.owner);
  return process.env.SWARM_OWNER || process.env.SWARM_AGENT || null;
}

function resolveCliTxId(rawTx, { fallback = null } = {}) {
  const candidate = rawTx ? String(rawTx).trim() : process.env.SWARM_TX ? String(process.env.SWARM_TX).trim() : '';
  if (candidate === 'auto') return `cli-${crypto.randomBytes(2).toString('hex')}`;
  if (candidate) return candidate;
  return fallback;
}

function parseCliShardsFlag(rawShardsList) {
  const out = {};
  if (!Array.isArray(rawShardsList) || rawShardsList.length === 0) return out;
  const mergeKeys = (target, keys) => {
    const cleanTarget = String(target || '').trim();
    if (!cleanTarget || keys.length === 0) return;
    if (!out[cleanTarget]) out[cleanTarget] = [];
    for (const k of keys) {
      if (k && !out[cleanTarget].includes(k)) out[cleanTarget].push(k);
    }
  };

  for (const item of rawShardsList) {
    if (item === undefined || item === null) continue;
    const trimmed = String(item).trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('{')) {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [target, val] of Object.entries(parsed)) {
          const keys = Array.isArray(val)
            ? val.map((s) => String(s).trim()).filter(Boolean)
            : String(val)
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean);
          mergeKeys(target, keys);
        }
      }
    } else {
      const colonIdx = trimmed.indexOf(':');
      if (colonIdx <= 0) {
        throw new Error(`Invalid --shards value '${trimmed}'. Expected '<file>:<k1>,<k2>' or JSON object.`);
      }
      const target = trimmed.slice(0, colonIdx).trim();
      const keys = trimmed
        .slice(colonIdx + 1)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      mergeKeys(target, keys);
    }
  }
  return out;
}

function parseCliDropFilesFlag(rawList) {
  const out = [];
  if (!Array.isArray(rawList) || rawList.length === 0) return out;
  const pushClean = (p) => {
    const trimmed = String(p || '').trim();
    if (trimmed && !out.includes(trimmed)) out.push(trimmed);
  };
  for (const item of rawList) {
    if (item === undefined || item === null) continue;
    const trimmed = String(item).trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('[')) {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        for (const p of parsed) pushClean(p);
      }
    } else {
      for (const part of trimmed.split(',')) {
        pushClean(part);
      }
    }
  }
  return out;
}

function parseCliDropShardsFlag(rawList) {
  const out = {};
  if (!Array.isArray(rawList) || rawList.length === 0) return out;
  const mergeKeys = (target, keys) => {
    const cleanTarget = String(target || '').trim();
    if (!cleanTarget || keys.length === 0) return;
    if (!out[cleanTarget]) out[cleanTarget] = [];
    for (const k of keys) {
      if (k && !out[cleanTarget].includes(k)) out[cleanTarget].push(k);
    }
  };

  for (const item of rawList) {
    if (item === undefined || item === null) continue;
    const trimmed = String(item).trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('{')) {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [target, val] of Object.entries(parsed)) {
          const keys = Array.isArray(val)
            ? val.map((s) => String(s).trim()).filter(Boolean)
            : String(val)
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean);
          mergeKeys(target, keys);
        }
      }
    } else {
      let currentTarget = null;
      for (const rawPart of trimmed.split(',')) {
        const part = rawPart.trim();
        if (!part) continue;
        const colonIdx = part.lastIndexOf(':');
        if (colonIdx > 0) {
          currentTarget = part.slice(0, colonIdx).trim();
          const key = part.slice(colonIdx + 1).trim();
          if (key) mergeKeys(currentTarget, [key]);
        } else if (currentTarget) {
          mergeKeys(currentTarget, [part]);
        } else {
          throw new Error(`Invalid --drop-shard value '${trimmed}'. Expected '<file>:<key>' or JSON object.`);
        }
      }
    }
  }
  return out;
}

function parseCliComposeFlag(rawList) {
  if (!Array.isArray(rawList) || rawList.length === 0) return null;
  const out = [];
  const pushClean = (id) => {
    const trimmed = String(id || '').trim();
    if (trimmed && !out.includes(trimmed)) out.push(trimmed);
  };
  for (const item of rawList) {
    if (item === undefined || item === null) continue;
    const trimmed = String(item).trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('[')) {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        for (const id of parsed) pushClean(id);
      }
    } else {
      for (const part of trimmed.split(',')) {
        pushClean(part);
      }
    }
  }
  return out.length > 0 ? out : null;
}

function parseCliTimeoutFlag(flags) {
  const raw = flags['test-timeout'] ?? flags.timeout ?? null;
  if (raw === null || raw === undefined || raw === '') return null;
  const s = String(raw).trim().toLowerCase();
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const n = Number(s);
    if (!Number.isFinite(n) || n <= 0) return null;
    return n <= 3600 ? Math.round(n * 1000) : Math.round(n);
  }
  return parseDurationMs(s);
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
    Object.keys(parsed).every((k) =>
      ['overlay', 'tx_id', 'expected_version', 'intent', 'owner', 'allow_shared_tx'].includes(k)
    )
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

function parseShardCliValue(rawArg) {
  if (rawArg === undefined) return null;
  const str = String(rawArg);
  const trimmed = str.trim();
  if (trimmed === 'null') return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return str;
  }
}

function parseMapItemsArg(rawItems) {
  if (!rawItems) return [];
  const str = String(rawItems).trim();
  if (!str) return [];
  if (str.startsWith('[')) {
    const parsed = JSON.parse(str);
    return Array.isArray(parsed) ? parsed : [];
  }
  const maybeFile = path.resolve(str);
  if (fs.existsSync(maybeFile) && fs.statSync(maybeFile).isFile()) {
    const body = fs.readFileSync(maybeFile, 'utf8').trim();
    if (!body) return [];
    try {
      const parsed = JSON.parse(body);
      if (Array.isArray(parsed)) return parsed;
      if (parsed && typeof parsed === 'object') {
        return Object.entries(parsed).map(([key, val]) =>
          val && typeof val === 'object' ? { key, ...val } : { key, label: String(val) }
        );
      }
    } catch {
      return body
        .split(/\r?\n|,/)
        .map((s) => s.trim())
        .filter(Boolean);
    }
  }
  return str
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function isExistingDirectory(arg) {
  if (!arg) return false;
  try {
    const p = path.resolve(String(arg));
    return fs.existsSync(p) && fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

async function main() {
  process.stdout.on('error', (err) => {
    if (err && err.code === 'EPIPE') process.exit(0);
  });
  const rawArgs = process.argv.slice(2);
  if (rawArgs[0] === '-v' || rawArgs[0] === '-V' || rawArgs[0] === '--version' || rawArgs[0] === 'version') {
    const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    process.stdout.write(`${pkg.version}\n`);
    return;
  }
  if (rawArgs.length === 0 || rawArgs[0] === '-h' || rawArgs[0] === '--help' || rawArgs[0] === 'help') {
    process.stdout.write(HELP_TEXT);
    return;
  }

  const cmd = rawArgs[0];
  const { pos, flags } = parseFlags(rawArgs.slice(1));
  if (flags.version || pos.includes('-v') || pos.includes('-V')) {
    const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    process.stdout.write(`${pkg.version}\n`);
    return;
  }
  if (flags.help || pos.includes('-h')) {
    process.stdout.write(HELP_TEXT);
    return;
  }

  const cliOwner = resolveCliOwner(flags);
  const cliAdapter = flags.adapter ? String(flags.adapter).trim() : process.env.SWARM_REPO_ADAPTER || null;

  if (cmd === 'mcp') {
    const repo = path.resolve(flags.repo || pos[0] || process.cwd());
    startMcpStdioServer(repo, { adapter: cliAdapter });
    return;
  }

  if (cmd === 'claim') {
    let repo;
    let files;
    if (flags.repo && pos.length > 0 && !isExistingDirectory(pos[0])) {
      repo = path.resolve(flags.repo);
      files = pos.map((f) => String(f));
    } else {
      repo = path.resolve(pos[0] || flags.repo || process.cwd());
      files = pos.slice(1).map((f) => String(f));
    }
    const eng = new RepoEngine(repo, { adapter: cliAdapter });
    const txId = resolveCliTxId(flags.tx, { fallback: `cli-${crypto.randomBytes(2).toString('hex')}` });
    const shards = parseCliShardsFlag(flags.shardsList);
    const res = await eng.txClaim(txId, {
      files,
      shards,
      owner: cliOwner,
      intent: flags.intent ? String(flags.intent) : null,
      allowSharedTx: Boolean(flags['shared-tx']),
    });
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
    process.exit(res.ok ? 0 : 1);
  }

  if (cmd === 'status') {
    const repo = path.resolve(pos[0] || flags.repo || process.cwd());
    const eng = new RepoEngine(repo, { adapter: cliAdapter });
    const st = await eng.status({
      eventLimit: flags.limit ? Number(flags.limit) : 25,
      viewerOwner: cliOwner,
    });
    if (cliOwner && Array.isArray(st.active_transactions)) {
      const owned = st.active_transactions.filter((t) => t && t.owner === cliOwner);
      st.owner_filter = cliOwner;
      st.peer_transaction_count = st.active_transactions.length - owned.length;
      st.active_transactions = owned;
    }
    process.stdout.write(JSON.stringify(st, null, 2) + '\n');
    return;
  }

  if (cmd === 'events') {
    const repo = path.resolve(pos[0] || flags.repo || process.cwd());
    const eng = new RepoEngine(repo, { adapter: cliAdapter });
    const st = await eng.status({
      eventLimit: flags.limit ? Number(flags.limit) : 40,
      viewerOwner: cliOwner,
    });
    process.stdout.write(JSON.stringify(st.recent_events, null, 2) + '\n');
    return;
  }

  if (cmd === 'tx-rollback') {
    let repo;
    let posTx;
    if (flags.repo && pos.length > 0 && !isExistingDirectory(pos[0])) {
      repo = path.resolve(flags.repo);
      posTx = pos[0];
    } else {
      repo = path.resolve(pos[0] || flags.repo || process.cwd());
      posTx = pos[1];
    }
    const eng = new RepoEngine(repo, { adapter: cliAdapter });
    const txId = resolveCliTxId(posTx && !posTx.startsWith('-') ? posTx : flags.tx, { fallback: 'auto' });
    const toVersion =
      flags['to-version'] !== undefined && flags['to-version'] !== null && flags['to-version'] !== ''
        ? Number(flags['to-version'])
        : null;
    const steps =
      flags.steps !== undefined && flags.steps !== null && flags.steps !== '' ? Number(flags.steps) : 1;
    const expVer =
      flags['expected-version'] !== undefined && flags['expected-version'] !== null && flags['expected-version'] !== ''
        ? Number(flags['expected-version'])
        : null;
    const shouldCheck = !flags['no-check'] && flags.check !== false && flags.check !== 'false';
    const dropFiles = parseCliDropFilesFlag(flags.dropFilesList);
    const dropShards = parseCliDropShardsFlag(flags.dropShardsList);
    const res = await eng.txRollback(txId, {
      toVersion,
      steps,
      dropFiles,
      dropShards,
      check: shouldCheck,
      expectedVersion: expVer,
      owner: cliOwner,
      allowSharedTx: Boolean(flags['shared-tx']),
    });
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
    process.exit(res.ok ? 0 : 1);
  }

  if (cmd === 'undo') {
    const firstIsJournal = Boolean(pos[0] && pos[0].startsWith('wal-') && !isExistingDirectory(pos[0]));
    const repo = path.resolve(firstIsJournal ? flags.repo || process.cwd() : pos[0] || flags.repo || process.cwd());
    const journalPos = firstIsJournal ? pos[0] : pos[1] && !pos[1].startsWith('-') ? pos[1] : null;
    const eng = new RepoEngine(repo, { adapter: cliAdapter });
    const txId = flags.tx ? resolveCliTxId(flags.tx, { fallback: null }) : null;
    const toVersion =
      flags['to-version'] !== undefined && flags['to-version'] !== null && flags['to-version'] !== ''
        ? Number(flags['to-version'])
        : null;
    const steps =
      flags.steps !== undefined && flags.steps !== null && flags.steps !== '' ? Number(flags.steps) : 1;
    const dropFiles = parseCliDropFilesFlag(flags.dropFilesList);
    const dropShards = parseCliDropShardsFlag(flags.dropShardsList);
    const res = await eng.undo({
      journalId: journalPos || flags.journal || null,
      txId,
      toVersion,
      steps,
      dropFiles,
      dropShards,
      force: Boolean(flags.force),
      owner: cliOwner,
      allowSharedTx: Boolean(flags['shared-tx']),
    });
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
    process.exit(res.ok ? 0 : 1);
  }

  const cliTimeoutMs = parseCliTimeoutFlag(flags);
  const cliProjects = normalizeProjectList(flags.projects);
  const cliStageBuild = flags['no-stage-build'] ? false : flags['stage-build'] !== undefined ? flags['stage-build'] : null;
  const cliIncludeDist = flags['include-dist'] !== undefined ? flags['include-dist'] : null;

  if (cmd === 'doctor') {
    const repo = path.resolve(pos[0] || flags.repo || process.cwd());
    const eng = new RepoEngine(repo, { adapter: cliAdapter });
    const rep = await eng.doctor({
      smoke: Boolean(flags.smoke),
      timeoutMs: cliTimeoutMs,
      projects: cliProjects,
      viewerOwner: cliOwner,
      ...(cliStageBuild !== null ? { stageBuild: cliStageBuild } : {}),
      ...(cliIncludeDist !== null ? { includeDist: cliIncludeDist } : {}),
    });
    if (flags.json) {
      process.stdout.write(JSON.stringify(rep, null, 2) + '\n');
    } else {
      process.stdout.write(`swarm-repo doctor - ${rep.repo} (${rep.elapsed_ms} ms)\n\n`);
      for (const c of rep.checks) {
        const mark = c.ok ? '✔' : '✖';
        process.stdout.write(`  ${mark} [${c.check}] ${c.detail}\n      -> ${c.advice}\n`);
      }
      process.stdout.write(
        `\nStatus: ${rep.ok ? 'READY' : 'ACTION NEEDED'}${rep.baseline_clean ? '' : ' (note: pre-existing baseline errors in repo)'}\n`
      );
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
      adapter: cliAdapter,
    });
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
    if (!flags.json && process.stdout.isTTY) {
      const next = Array.isArray(res.next_steps) ? res.next_steps.join('; ') : res.next_steps || '';
      process.stderr.write(`swarm-repo init: indexed ${res.indexed_files} files, skill=${res.skill_installed}\n`);
      process.stderr.write(
        `MCP configs: mcp=${res.mcp_config_updated}, cursor=${res.cursor_mcp_config_updated}, vscode=${res.vscode_mcp_config_updated}\n`
      );
      process.stderr.write(`Next steps: ${next}\n`);
    }
    return;
  }

  if (cmd === 'run') {
    if (!pos[0]) {
      process.stderr.write(
        'Usage: swarm-repo run <prompt-or-ticket.md> [--repo .] [--provider gemini|openai] [--model NAME] [--search] [--verify-urls]\n'
      );
      process.exit(1);
    }
    const repo = path.resolve(flags.repo || process.cwd());
    const ticketText = readTextOrFileArg(pos[0]);
    const res = await runNanobotWaves({
      repoRoot: repo,
      ticketText,
      provider: flags.provider || null,
      model: flags.model || null,
      search: Boolean(flags.search),
      verifyUrls: Boolean(flags['verify-urls']),
      concurrency: flags.concurrency ? Number(flags.concurrency) : 16,
      maxFilesPerBuilder: flags['max-files'] ? Number(flags['max-files']) : 1,
      dryRun: Boolean(flags['dry-run']),
      allowDirty: Boolean(flags['allow-dirty']),
      testTimeoutMs: cliTimeoutMs,
      projects: cliProjects,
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

  if (cmd === 'shard') {
    if (!pos[0] || !pos[1] || !pos[2] || pos[3] === undefined) {
      process.stderr.write(
        'Usage: swarm-repo shard <repo> <target-file> <shard-key> <value-or-json> [--tx ID|auto] [--owner NAME] [--intent TEXT] [--shared-tx] [--export NAME] [--mode object|json|python-dict|barrel] [--raw-expr] [--as-const] [--no-check]\n'
      );
      process.exit(1);
    }
    const eng = new RepoEngine(path.resolve(pos[0]), { adapter: cliAdapter });
    const txId = resolveCliTxId(flags.tx, { fallback: 'wave1' });
    const expVer = flags['expected-version'] !== undefined ? Number(flags['expected-version']) : null;
    const shouldCheck = !flags['no-check'] && flags.check !== false && flags.check !== 'false';
    const res = await eng.txShard(txId, {
      target: String(pos[1]),
      shardKey: String(pos[2]),
      value: parseShardCliValue(pos[3]),
      options: {
        exportName: flags.export || flags['export-name'] || undefined,
        mode: flags.mode || undefined,
        rawExpr: Boolean(flags['raw-expr']),
        asConst: Boolean(flags['as-const']),
      },
      check: shouldCheck,
      expectedVersion: expVer,
      owner: cliOwner,
      intent: flags.intent ? String(flags.intent) : null,
      allowSharedTx: Boolean(flags['shared-tx']),
    });
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
    process.exit(res.ok ? 0 : 1);
  }

  if (
    cmd === 'map' &&
    (flags.items !== undefined ||
      flags.target !== undefined ||
      !pos[0] ||
      !isExistingDirectory(pos[0]))
  ) {
    const promptArg = pos[0] || flags.prompt;
    if (!promptArg || !flags.items || !flags.target) {
      process.stderr.write(
        'Usage: swarm-repo map <prompt-or-file> --items <a,b,c-or-json-file> --target <file> [--repo .] [--tx ID] [--export NAME] [--mode MODE] [--search] [--verify-urls] [--apply] [--allow-dirty]\n'
      );
      process.exit(1);
    }
    const repo = path.resolve(flags.repo || process.cwd());
    const promptText = readTextOrFileArg(promptArg);
    const items = parseMapItemsArg(flags.items);
    const res = await runShardedMap({
      repoRoot: repo,
      promptText,
      items,
      targetPath: String(flags.target),
      exportName: flags.export || flags['export-name'] || null,
      mode: flags.mode || null,
      provider: flags.provider || null,
      model: flags.model || null,
      search: Boolean(flags.search),
      verifyUrls: Boolean(flags['verify-urls']),
      concurrency: flags.concurrency ? Number(flags.concurrency) : 12,
      txId: resolveCliTxId(flags.tx, { fallback: null }),
      apply: Boolean(flags.apply),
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
  const eng = new RepoEngine(repoArg, { adapter: cliAdapter });

  if (cmd === 'index') {
    const idx = await eng.index();
    if (flags.summary) {
      const fileKeys = idx && idx.files ? Object.keys(idx.files).sort() : [];
      process.stdout.write(
        JSON.stringify(
          {
            ok: idx?.ok !== false,
            repo: eng.repo,
            file_count: fileKeys.length,
            files_sample: fileKeys.slice(0, 20),
            elapsed_ms: idx?.elapsed_ms ?? null,
          },
          null,
          2
        ) + '\n'
      );
    } else {
      process.stdout.write(JSON.stringify(idx, null, 2) + '\n');
    }
  } else if (cmd === 'map' || cmd === 'repo-map') {
    process.stdout.write((await eng.compactRepoMap()) + '\n');
  } else if (cmd === 'ticket-slice') {
    if (!pos[1]) {
      process.stderr.write(
        'Usage: swarm-repo ticket-slice <repo> <ticket.md-or-inline-text> [--adapter python|ts-js-vite] [--owner NAME]\n'
      );
      process.exit(1);
    }
    const ticketTxt = readTextOrFileArg(pos[1]);
    const res = await eng.sliceForTicket(ticketTxt, null, { viewerOwner: cliOwner });
    process.stdout.write(res.text + '\n');
  } else if (cmd === 'slice') {
    const targets = pos.slice(1);
    if (targets.length === 0) {
      process.stderr.write(
        'Usage: swarm-repo slice <repo> <target1> [target2 ...] [--tx ID] [--adapter python|ts-js-vite] [--owner NAME]\n'
      );
      process.exit(1);
    }
    const txId = resolveCliTxId(flags.tx, { fallback: null });
    let stubs = {};
    if (txId) {
      stubs = (await eng.txGet(txId)).overlay || {};
    }
    const res = await eng.sliceForTargets(targets, stubs, null, {
      viewerOwner: cliOwner,
      excludeTxId: txId,
    });
    if (res && res.ok === false) {
      process.stdout.write(JSON.stringify(res, null, 2) + '\n');
      process.exit(1);
    }
    if (flags.json) {
      process.stdout.write(JSON.stringify(res, null, 2) + '\n');
    } else {
      process.stdout.write(res.text + '\n');
    }
  } else if (cmd === 'check') {
    const ov = readOverlayArg(pos[1]);
    const expVer = flags['expected-version'] !== undefined ? Number(flags['expected-version']) : null;
    const txId = resolveCliTxId(flags.tx, { fallback: null });
    const res = txId
      ? await eng.txPut(txId, ov, true, {
          expectedVersion: expVer,
          owner: cliOwner,
          intent: flags.intent ? String(flags.intent) : null,
          allowSharedTx: Boolean(flags['shared-tx']),
        })
      : await eng.checkOverlay(ov);
    if (res && Array.isArray(res.downstream_errors) && res.downstream_errors.length > 0) {
      const baseErrs = await eng._getBaselineErrorSet();
      const newDownstream = [];
      let baselineFilteredCount = 0;
      for (const e of res.downstream_errors) {
        if (e?.file && !(e.file in (ov || {})) && baseErrs.has(`${e.file}::${e.msg}`)) {
          baselineFilteredCount += 1;
        } else {
          newDownstream.push(e);
        }
      }
      if (baselineFilteredCount > 0) {
        res.baseline_filtered_count = baselineFilteredCount;
        res.new_downstream_errors = newDownstream;
        res.downstream_errors = newDownstream;
        const overlayOk = !Array.isArray(res.overlay_errors) || res.overlay_errors.length === 0;
        const tcOk = overlayOk && newDownstream.length === 0;
        if ('typecheck_ok' in res) res.typecheck_ok = tcOk;
        const hasConflicts = Array.isArray(res.cross_tx_conflicts) && res.cross_tx_conflicts.length > 0;
        if (tcOk && !hasConflicts) {
          res.ok = true;
          res.error_code = null;
        }
      }
    }
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
    process.exit(res.ok ? 0 : 1);
  } else if (cmd === 'impact') {
    let ov = pos[1] ? readOverlayArg(pos[1]) : {};
    const txId = resolveCliTxId(flags.tx, { fallback: null });
    if (txId) ov = { ...((await eng.txGet(txId)).overlay || {}), ...ov };
    process.stdout.write(JSON.stringify(await eng.affectedTests(ov), null, 2) + '\n');
  } else if (cmd === 'verify') {
    const directOv = pos[1] ? readOverlayArg(pos[1]) : {};
    const isInvalidDirectOv = !directOv || typeof directOv !== 'object' || Array.isArray(directOv);
    const hasDirectOverlay = isInvalidDirectOv || Object.keys(directOv).length > 0;
    const composeTxIds = parseCliComposeFlag(flags.composeList);
    const vTxId = flags.tx ? resolveCliTxId(flags.tx) : composeTxIds ? null : resolveCliTxId(null, { fallback: null });
    let ov = directOv;
    if (composeTxIds && !isInvalidDirectOv) {
      const comp = await eng.txCompose(composeTxIds);
      if (!comp || comp.ok === false) {
        process.stdout.write(JSON.stringify(comp || { ok: false, stage: 'tx_compose' }, null, 2) + '\n');
        process.exit(1);
      }
      const unresolved = (comp.overlapping_files || []).filter(
        (u) =>
          u &&
          !Object.prototype.hasOwnProperty.call(directOv, u.path) &&
          !Object.prototype.hasOwnProperty.call(directOv, './' + u.path)
      );
      if (unresolved.length > 0) {
        const conflictRes = {
          ok: false,
          error_code: 'SWARM_E_CLAIM_CONFLICT',
          stage: 'tx_compose',
          compose_tx_ids: composeTxIds,
          overlapping_files: comp.overlapping_files,
          error:
            'Cannot verify composed transactions (' +
            composeTxIds.join(', ') +
            ') because ' +
            unresolved.length +
            ' overlapping whole-file edit(s) need arbitration (' +
            unresolved.map((u) => u.path).join(', ') +
            '). Pass resolved file contents in overlay or use swarm_tx_shard.',
        };
        process.stdout.write(JSON.stringify(conflictRes, null, 2) + '\n');
        process.exit(1);
      }
      const txPart = vTxId ? (await eng.txGet(vTxId)).overlay || {} : {};
      ov = { ...txPart, ...(comp.disjoint_overlay || {}), ...directOv };
    } else if (vTxId) {
      const tx = await eng.txGet(vTxId);
      if (!tx.exists) {
        if (!hasDirectOverlay) {
          const notFoundRes = {
            ok: false,
            error_code: 'SWARM_E_TX_NOT_FOUND',
            stage: 'tx_lookup',
            tx_id: vTxId,
            error: `Transaction '${vTxId}' does not exist or was cleared.`,
          };
          process.stdout.write(JSON.stringify(notFoundRes, null, 2) + '\n');
          process.exit(1);
        }
        const putRes = await eng.txPut(vTxId, directOv, false, {
          owner: resolveCliOwner(flags),
          allowSharedTx: Boolean(flags['shared-tx']),
        });
        if (
          !putRes.ok &&
          (putRes.error_code === 'SWARM_E_TX_OWNER_MISMATCH' ||
            putRes.error_code === 'SWARM_E_PATH_SANDBOX' ||
            putRes.error_code === 'SWARM_E_PAYLOAD_TOO_LARGE')
        ) {
          process.stdout.write(JSON.stringify(putRes, null, 2) + '\n');
          process.exit(1);
        }
        ov = directOv;
      } else {
        ov = { ...(tx.overlay || {}), ...directOv };
      }
    }
    const verRes = await eng.verifyInStaging(ov, {
      selective: Boolean(flags.selective),
      verifyUrls: Boolean(flags['verify-urls']),
      timeoutMs: cliTimeoutMs,
      projects: cliProjects,
      stageBuild: cliStageBuild,
      includeDist: cliIncludeDist,
    });
    const res = {
      ...verRes,
      ...(vTxId ? { tx_id: vTxId } : {}),
      ...(composeTxIds ? { compose_tx_ids: composeTxIds } : {}),
    };
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
    process.exit(res.ok ? 0 : 1);
  } else if (cmd === 'apply') {
    const ov = pos[1] ? readOverlayArg(pos[1]) : {};
    const expVer = flags['expected-version'] !== undefined ? Number(flags['expected-version']) : null;
    const composeTxIds = parseCliComposeFlag(flags.composeList);
    const txId = flags.tx ? resolveCliTxId(flags.tx) : composeTxIds ? null : resolveCliTxId(null, { fallback: null });
    const res = await eng.applyVerified(ov, {
      txId,
      composeTxIds,
      expectedVersion: expVer,
      selective: Boolean(flags.selective),
      verifyUrls: Boolean(flags['verify-urls']),
      timeoutMs: cliTimeoutMs,
      projects: cliProjects,
      stageBuild: cliStageBuild,
      includeDist: cliIncludeDist,
      allowDirty: Boolean(flags['allow-dirty']),
      allowStale: Boolean(flags['allow-stale']),
      owner: cliOwner,
      allowSharedTx: Boolean(flags['shared-tx']),
    });
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
    process.exit(res.ok ? 0 : 1);
  } else if (cmd === 'tx-clear') {
    const targetTx = pos[1] || flags.tx || null;
    const res = await eng.txClear(targetTx, {
      owner: cliOwner,
      forceAll: Boolean(flags.all),
      respectActiveOwners: !flags.all && !cliOwner && !targetTx,
    });
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
  } else if (cmd === 'blast-radius') {
    const ov = readOverlayArg(pos[1]);
    const res = await eng.discoverBlastRadius(ov);
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
  } else if (cmd === 'tx-compose') {
    const txIds = parseCliComposeFlag(pos.slice(1));
    const res = await eng.txCompose(txIds);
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
