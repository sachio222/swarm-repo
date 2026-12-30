#!/usr/bin/env node
// Resident TypeScript, JavaScript/JSX (Vite, Next.js & Vanilla ESM), and Python AST indexer,
// virtual-filesystem RAM overlay checker, Air-Traffic Control Tower, and multi-session `tx_id` + sub-file shard transaction store (`swarm-repo` v1.7.5).
// Supports:
//   - Standard `tsconfig.json` (including JSONC comments & `extends`)
//   - Vite solution-style `tsconfig.json` (`"files": []`, `"references": [{ "path": "./tsconfig.app.json" }]`)
//   - Zero-`tsconfig.json` Vite / React / Vanilla ESM / Node `.js`, `.mjs` & `.jsx` repositories (synthesized in-memory `allowJs` AST graph + link checker)
//   - `vite.config.{ts,mts,js,mjs}` `resolve.alias` mappings
//   - First-class zero-pip Python stdlib `ast` indexing & RAM overlay checking (`adapter === 'python'`)
//   - Lock-free sub-file keyed shards (`txShard` + durable `txstore.json` + zero-conflict `txCompose` shard auto-merge + algebraic shard auto-rebase)
//   - Multi-window Air-Traffic Control leases (`txClaim`, owner/PID lease guards, dead-PID release, peer conflict radar)
//   - Bounded 16-step durable RAM checkpoint ring, surgical or versioned `txRollback`, and `txCompose` provenance metadata
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectProjectStack, extractViteConfigPaths } from './adapters.mjs';
import {
  MAX_OVERLAY_FILE_BYTES,
  MAX_RPC_FRAME_BYTES,
  SWARM_ERROR_CODES,
  isDeleteTombstone,
  isPidAlive,
  normalizeAndValidateOverlay,
  withFileLock,
} from './contracts.mjs';
import { getRepoRuntimeDir, recordRepoEvent, writeJsonAtomic } from './observability.mjs';
import { checkPythonOverlay, indexPythonRepo } from './python_adapter.mjs';
import { assembleShardedContent } from './shards.mjs';

const SELF_PATH = fileURLToPath(import.meta.url);
const SELF_DIR = path.dirname(SELF_PATH);
const SELF_HASH = crypto.createHash('sha1').update(fs.readFileSync(SELF_PATH)).digest('hex').slice(0, 8);
const IDLE_MS = 180_000;
const DEFAULT_LEASE_TTL_MS = 30 * 60 * 1000; // 30m active Air-Traffic Control lease window
const MAX_TX_HISTORY = 16;
const CODE_EXT_RE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i;
const JS_ONLY_EXT_RE = /\.(js|jsx|mjs|cjs)$/i;
const NON_CODE_ASSET_RE = /\.(css|scss|sass|less|json|svg|png|jpe?g|webp|gif|avif|ico|woff2?|ttf|eot|wasm|mp3|mp4|webm|wav)(\?.*)?$/i;

const WALK_SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'out',
  'public',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.astro',
  '.turbo',
  '.vercel',
  '.cache',
  '.parcel-cache',
  'coverage',
  'playwright-report',
  'test-results',
  'shots',
  '.staging',
  '.swarm-repo',
  'deprecated',
  '__pycache__',
  '.venv',
  'venv',
]);

const validatedTsLibCache = new Map();

function isUsableJsTsCompilerLib(candPath) {
  if (!candPath || !fs.existsSync(candPath)) return false;
  let real;
  try {
    real = fs.realpathSync(candPath);
  } catch {
    return false;
  }
  if (validatedTsLibCache.has(real)) return validatedTsLibCache.get(real);
  let ok = false;
  try {
    const req = createRequire(import.meta.url);
    const mod = req(real);
    ok = Boolean(mod && typeof mod.createProgram === 'function' && mod.sys && typeof mod.sys.readFile === 'function');
  } catch {
    ok = false;
  }
  validatedTsLibCache.set(real, ok);
  return ok;
}

export function resolveTsLib(repoRoot) {
  const searchBases = [
    repoRoot,
    path.resolve(repoRoot, '..'),
    path.resolve(repoRoot, '../..'),
    path.resolve(SELF_DIR, '..'),
    path.resolve(SELF_DIR, '../../..'),
    path.resolve(SELF_DIR, '../../../nano/selfhost'),
  ];
  const relLibs = [
    'node_modules/typescript/lib/typescript.js',
    'node_modules/@typescript/typescript6/lib/typescript.js',
  ];
  for (const base of searchBases) {
    if (!base) continue;
    for (const rel of relLibs) {
      const c = path.join(base, rel);
      if (isUsableJsTsCompilerLib(c)) return fs.realpathSync(c);
    }
  }
  for (const anchor of [path.join(repoRoot, 'package.json'), import.meta.url]) {
    for (const pkgName of ['typescript/lib/typescript.js', '@typescript/typescript6/lib/typescript.js', 'typescript']) {
      try {
        const req = createRequire(anchor);
        const resolved = req.resolve(pkgName);
        if (isUsableJsTsCompilerLib(resolved)) return fs.realpathSync(resolved);
      } catch {}
    }
  }
  throw new Error(
    `JavaScript TypeScript Compiler API (typescript 5.5-6.x lib/typescript.js) not found. Run 'npm i -D typescript@^6.0.3' or reinstall 'swarm-repo'.`
  );
}

export function isWindowsNamedPipe(sockPath) {
  return typeof sockPath === 'string' && sockPath.startsWith('\\\\.\\pipe\\');
}

export function socketPathFor(realTsLib, platform = process.platform) {
  if (process.env.SWARM_REPO_SOCKET_PATH) {
    return process.env.SWARM_REPO_SOCKET_PATH;
  }
  const uid =
    platform === 'win32'
      ? process.env.USERNAME || process.env.USER || 'win'
      : typeof process.getuid === 'function'
        ? process.getuid()
        : '0';
  const hash = crypto
    .createHash('sha1')
    .update(`swarm-repo-tscd-v15:${SELF_HASH}:${realTsLib}:${uid}`)
    .digest('hex')
    .slice(0, 12);
  if (platform === 'win32') {
    return `\\\\.\\pipe\\swarm-repo-v15-${hash}`;
  }
  const tmpBase = fs.existsSync('/tmp') ? '/tmp' : os.tmpdir();
  return path.join(tmpBase, `swarm-repo-v15-${hash}.sock`);
}

export function daemonMetaPathFor(sockPath, suffix = '.pid') {
  if (isWindowsNamedPipe(sockPath)) {
    const pipeName = sockPath.slice('\\\\.\\pipe\\'.length).replace(/[^A-Za-z0-9._-]/g, '_');
    return path.join(os.tmpdir(), `${pipeName}${suffix}`);
  }
  return `${sockPath}${suffix}`;
}

function toPosix(p) {
  return p.split(path.sep).join('/');
}

function fnv1aHex(text) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

const AMBIENT_SHIM_NAMES = new Set([
  '__swarm_node_test_ambient__.d.ts',
  '__swarm_test_globals_ambient__.d.ts',
]);

function isGeneratedBuildCachePath(absPath) {
  const normF = toPosix(absPath);
  return normF.includes('/.next/') || normF.includes('/.turbo/') || normF.includes('/coverage/');
}

function matchesPathAlias(spec, pathsObj) {
  if (!spec || !pathsObj || typeof pathsObj !== 'object') return false;
  const clean = spec.replace(/\?.*$/, '');
  for (const pat of Object.keys(pathsObj)) {
    const star = pat.indexOf('*');
    if (star >= 0) {
      const pre = pat.slice(0, star);
      const post = pat.slice(star + 1);
      if (clean.startsWith(pre) && clean.endsWith(post) && clean.length >= pre.length + post.length) {
        return true;
      }
    } else if (clean === pat) {
      return true;
    }
  }
  return false;
}

function specMatchesAnyStem(spec, stemsSet) {
  if (!spec || !stemsSet || stemsSet.size === 0) return false;
  const clean = spec.replace(/\?.*$/, '');
  const segs = clean.split('/');
  const last = segs[segs.length - 1] || '';
  const lastStem = last.replace(/(?:\.d)?\.[^.]+$/, '');
  if (stemsSet.has(last) || stemsSet.has(lastStem)) return true;
  if (segs.length >= 2) {
    const prev = segs[segs.length - 2] || '';
    if (stemsSet.has(prev)) return true;
  }
  return false;
}

function walkSourceFilesForSynthesizedConfig(repoRoot) {
  const out = [];
  const hasSrcDir = fs.existsSync(path.join(repoRoot, 'src')) && fs.statSync(path.join(repoRoot, 'src')).isDirectory();
  const hasViteCfg = ['vite.config.ts', 'vite.config.mts', 'vite.config.js', 'vite.config.mjs'].some((f) =>
    fs.existsSync(path.join(repoRoot, f))
  );

  // In Vite SPAs with a `src/` folder, scope indexing to app & test roots
  // so root maintenance/build scripts or static bundles outside the app graph do not pollute slices.
  const preferredRoots = ['src', 'tests', '__tests__', 'shared', 'lib', 'api', 'components', 'pages', 'app', 'functions'];
  const rootsToWalk =
    hasViteCfg && hasSrcDir
      ? preferredRoots.map((r) => path.join(repoRoot, r)).filter((p) => fs.existsSync(p))
      : [repoRoot];

  function walk(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (WALK_SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && CODE_EXT_RE.test(entry.name) && !entry.name.endsWith('.min.js')) {
        out.push(path.resolve(full));
      }
    }
  }

  for (const r of rootsToWalk) {
    if (!fs.existsSync(r)) continue;
    if (fs.statSync(r).isDirectory()) walk(r);
    else if (CODE_EXT_RE.test(r)) out.push(path.resolve(r));
  }
  return out;
}

export function createRepoDaemonEngine(realTsLib) {
  const require = createRequire(import.meta.url);
  const ts = require(realTsLib);
  const defaultLibDir = path.resolve(path.dirname(realTsLib));
  const immutableAstCache = new Map();
  const repoDtsProgramCache = new Map();
  const repoCheckProgramCache = new Map();
  const repoFileDtsCache = new Map();
  const repoDiskSfCache = new Map();
  const repoModResCache = new Map();
  const repoBaselineDiagCache = new Map();
  const repoImportEdgesCache = new Map();
  const repoTxStore = new Map();
  const repoTxLoadedFromDisk = new Set();
  const TX_TTL_MS = 24 * 60 * 60 * 1000; // 24h durable session retention

  function txStoreDiskPath(repoRoot) {
    return path.join(getRepoRuntimeDir(repoRoot), 'txstore.json');
  }

  function clonePlainObject(obj) {
    if (!obj || typeof obj !== 'object') return {};
    try {
      return JSON.parse(JSON.stringify(obj));
    } catch {
      return { ...obj };
    }
  }

  function serializeClaimedShards(claimedShardsMap) {
    const out = {};
    if (!(claimedShardsMap instanceof Map)) return out;
    for (const rel of Array.from(claimedShardsMap.keys()).sort()) {
      const set = claimedShardsMap.get(rel);
      const arr = Array.from(set || [])
        .filter((k) => typeof k === 'string' && k.length > 0)
        .sort();
      if (arr.length > 0) out[rel] = arr;
    }
    return out;
  }

  function persistRepoTxs(repoRoot, txsMap) {
    try {
      const serial = {};
      for (const [id, entry] of txsMap.entries()) {
        const filesObj = {};
        for (const [rel, meta] of entry.files.entries()) {
          filesObj[rel] = meta;
        }
        const shardsObj = {};
        if (entry.shards instanceof Map) {
          for (const [rel, bucket] of entry.shards.entries()) {
            shardsObj[rel] = {
              baseContent: bucket.baseContent ?? null,
              options: bucket.options && typeof bucket.options === 'object' ? bucket.options : {},
              entries: bucket.entries && typeof bucket.entries === 'object' ? bucket.entries : {},
            };
          }
        }
        serial[id] = {
          version: entry.version || 1,
          state: entry.state || 'OPEN',
          createdAtMs: entry.createdAtMs || entry.updatedAtMs,
          updatedAtMs: entry.updatedAtMs,
          owner: entry.owner ? String(entry.owner) : null,
          ownerPid: Number.isInteger(entry.ownerPid) && entry.ownerPid > 0 ? Number(entry.ownerPid) : null,
          intent: entry.intent ? String(entry.intent) : null,
          leaseTtlMs: Number(entry.leaseTtlMs) > 0 ? Number(entry.leaseTtlMs) : DEFAULT_LEASE_TTL_MS,
          claimed_files: entry.claimedFiles instanceof Set ? Array.from(entry.claimedFiles).sort() : [],
          claimed_shards: serializeClaimedShards(entry.claimedShards),
          files: filesObj,
          shards: shardsObj,
          history: Array.isArray(entry.history) ? entry.history.slice(-MAX_TX_HISTORY) : [],
        };
      }
      writeJsonAtomic(txStoreDiskPath(repoRoot), { version: 1, saved_at_ms: Date.now(), transactions: serial });
    } catch {}
  }

  function getRepoTxs(repoRoot) {
    let m = repoTxStore.get(repoRoot);
    if (!m) {
      m = new Map();
      repoTxStore.set(repoRoot, m);
    }
    if (!repoTxLoadedFromDisk.has(repoRoot)) {
      repoTxLoadedFromDisk.add(repoRoot);
      const diskP = txStoreDiskPath(repoRoot);
      if (fs.existsSync(diskP)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(diskP, 'utf8'));
          const now = Date.now();
          for (const [id, item] of Object.entries(parsed?.transactions || {})) {
            if (!item || (item.updatedAtMs && now - item.updatedAtMs > TX_TTL_MS)) continue;
            const fmap = new Map();
            for (const [rel, meta] of Object.entries(item.files || {})) {
              fmap.set(rel, meta);
            }
            const smap = new Map();
            for (const [rel, bucket] of Object.entries(item.shards || {})) {
              if (bucket && typeof bucket === 'object') {
                smap.set(rel, {
                  baseContent: bucket.baseContent ?? null,
                  options: bucket.options && typeof bucket.options === 'object' ? { ...bucket.options } : {},
                  entries: bucket.entries && typeof bucket.entries === 'object' ? { ...bucket.entries } : {},
                });
              }
            }
            const claimedFiles = new Set(
              Array.isArray(item.claimed_files)
                ? item.claimed_files.filter((f) => typeof f === 'string' && f.trim().length > 0)
                : []
            );
            const claimedShards = new Map();
            if (item.claimed_shards && typeof item.claimed_shards === 'object' && !Array.isArray(item.claimed_shards)) {
              for (const [rel, keys] of Object.entries(item.claimed_shards)) {
                if (Array.isArray(keys)) {
                  const kset = new Set(keys.filter((k) => typeof k === 'string' && k.trim().length > 0));
                  if (kset.size > 0) claimedShards.set(rel, kset);
                }
              }
            }
            const rawPid = item.ownerPid ?? item.owner_pid;
            const rawTtl = item.leaseTtlMs ?? item.lease_ttl_ms;
            const rawHistory = Array.isArray(item.history) ? item.history.slice(-MAX_TX_HISTORY) : [];
            const history = rawHistory
              .filter((snap) => snap && typeof snap === 'object' && !Array.isArray(snap))
              .map((snap) => ({
                version: Number(snap.version || 0),
                state: String(snap.state || 'OPEN'),
                updatedAtMs: Number(snap.updatedAtMs || now),
                intent: snap.intent ? String(snap.intent) : null,
                claimed_files: Array.isArray(snap.claimed_files)
                  ? snap.claimed_files.filter((f) => typeof f === 'string' && f.trim().length > 0).sort()
                  : [],
                claimed_shards:
                  snap.claimed_shards && typeof snap.claimed_shards === 'object' && !Array.isArray(snap.claimed_shards)
                    ? Object.fromEntries(
                        Object.entries(snap.claimed_shards)
                          .filter(([, keys]) => Array.isArray(keys))
                          .map(([rel, keys]) => [
                            rel,
                            keys.filter((k) => typeof k === 'string' && k.trim().length > 0).sort(),
                          ])
                          .filter(([, keys]) => keys.length > 0)
                      )
                    : {},
                files:
                  snap.files && typeof snap.files === 'object' && !Array.isArray(snap.files)
                    ? Object.fromEntries(
                        Object.entries(snap.files)
                          .filter(([, meta]) => meta && typeof meta === 'object')
                          .map(([rel, meta]) => [rel, { ...meta }])
                      )
                    : {},
                shards:
                  snap.shards && typeof snap.shards === 'object' && !Array.isArray(snap.shards)
                    ? Object.fromEntries(
                        Object.entries(snap.shards)
                          .filter(([, b]) => b && typeof b === 'object')
                          .map(([rel, b]) => [
                            rel,
                            {
                              baseContent: b.baseContent ?? null,
                              options: b.options && typeof b.options === 'object' ? clonePlainObject(b.options) : {},
                              entries: b.entries && typeof b.entries === 'object' ? clonePlainObject(b.entries) : {},
                            },
                          ])
                      )
                    : {},
              }));
            m.set(id, {
              version: Number(item.version || 1),
              state: String(item.state || 'OPEN'),
              createdAtMs: Number(item.createdAtMs || now),
              updatedAtMs: Number(item.updatedAtMs || now),
              owner: item.owner ? String(item.owner) : null,
              ownerPid: Number.isInteger(rawPid) && rawPid > 0 ? Number(rawPid) : null,
              intent: item.intent ? String(item.intent) : null,
              leaseTtlMs: Number(rawTtl) > 0 ? Number(rawTtl) : DEFAULT_LEASE_TTL_MS,
              claimedFiles,
              claimedShards,
              files: fmap,
              shards: smap,
              history,
            });
          }
        } catch {}
      }
    }
    return m;
  }

  function isTxLeaseActive(entry, now = Date.now()) {
    if (!entry) return false;
    if (entry.ownerPid && Number.isInteger(entry.ownerPid) && !isPidAlive(entry.ownerPid)) {
      return false;
    }
    const ttl = Number(entry.leaseTtlMs) > 0 ? Number(entry.leaseTtlMs) : DEFAULT_LEASE_TTL_MS;
    return now - Number(entry.updatedAtMs || 0) <= ttl;
  }

  function summarizeTxEntry(id, entry, now = Date.now()) {
    const claimedFiles = Array.from(entry.claimedFiles || []).sort();
    const stagedFiles = Array.from(entry.files.keys()).sort();
    const shardMap = new Map();
    if (entry.claimedShards instanceof Map) {
      for (const [rel, keySet] of entry.claimedShards.entries()) {
        if (!keySet || keySet.size === 0) continue;
        if (!shardMap.has(rel)) shardMap.set(rel, new Set());
        const dst = shardMap.get(rel);
        for (const k of keySet) dst.add(k);
      }
    }
    if (entry.shards instanceof Map) {
      for (const [rel, bucket] of entry.shards.entries()) {
        const keys = Object.keys(bucket?.entries || {}).filter((k) => bucket.entries[k] !== undefined);
        if (keys.length === 0) continue;
        if (!shardMap.has(rel)) shardMap.set(rel, new Set());
        const dst = shardMap.get(rel);
        for (const k of keys) dst.add(k);
      }
    }
    const shardedTargets = {};
    for (const rel of Array.from(shardMap.keys()).sort()) {
      const arr = Array.from(shardMap.get(rel)).sort();
      if (arr.length > 0) shardedTargets[rel] = arr;
    }
    return {
      tx_id: id,
      version: entry.version,
      state: entry.state,
      owner: entry.owner || null,
      owner_pid: entry.ownerPid || null,
      intent: entry.intent || null,
      lease_active: isTxLeaseActive(entry, now),
      age_s: Math.max(0, Math.round((now - Number(entry.updatedAtMs || now)) / 1000)),
      updated_at_ms: entry.updatedAtMs,
      claimed_files: claimedFiles,
      staged_files: stagedFiles,
      files: stagedFiles,
      sharded_files: Object.keys(shardedTargets).sort(),
      sharded_targets: shardedTargets,
      history_versions: Array.isArray(entry.history) ? entry.history.map((h) => h.version) : [],
    };
  }

  function getAirTrafficSnapshot(repoRoot, { excludeTxId = null, viewerOwner = null } = {}) {
    const now = Date.now();
    const activeSessions = [];
    for (const [id, entry] of getRepoTxs(repoRoot).entries()) {
      if (!isTxLeaseActive(entry, now)) continue;
      activeSessions.push(summarizeTxEntry(id, entry, now));
    }
    const activePeers = activeSessions.filter((s) => {
      if (excludeTxId && s.tx_id === excludeTxId) return false;
      if (viewerOwner && s.owner === viewerOwner) return false;
      return true;
    });
    return {
      active_session_count: activeSessions.length,
      active_peer_count: activePeers.length,
      active_sessions: activeSessions,
      active_peers: activePeers,
    };
  }

  function checkOwnerLease(repoRoot, txId, entry, { owner = null, allowSharedTx = false, t0 = performance.now() } = {}) {
    if (!entry || allowSharedTx) return null;
    if (entry.owner && owner && entry.owner !== owner && isTxLeaseActive(entry)) {
      const suggestedTxId = `${txId}-${fnv1aHex(String(owner)).slice(0, 4)}`;
      recordRepoEvent(repoRoot, 'tx.owner_mismatch', {
        ok: false,
        error_code: SWARM_ERROR_CODES.TX_OWNER_MISMATCH,
        tx_id: txId,
        active_owner: entry.owner,
        requested_owner: owner,
        suggested_tx_id: suggestedTxId,
      });
      return {
        ok: false,
        error_code: SWARM_ERROR_CODES.TX_OWNER_MISMATCH,
        stage: 'tx_owner_guard',
        tx_id: txId,
        active_owner: entry.owner,
        requested_owner: owner,
        active_intent: entry.intent || null,
        claimed_files: Array.from(entry.claimedFiles || []).sort(),
        staged_files: Array.from(entry.files.keys()).sort(),
        suggested_tx_id: suggestedTxId,
        error: `Transaction '${txId}' is actively owned by another agent session ('${entry.owner}'${entry.intent ? `, intent: "${entry.intent}"` : ''}). Use a distinct tx_id such as '${suggestedTxId}' (or 'auto') so concurrent windows do not overwrite one cart, or pass allow_shared_tx: true (--shared-tx) when workers belong to the same wave.`,
        elapsed_ms: Math.round((performance.now() - t0) * 10) / 10,
      };
    }
    return null;
  }

  function createEmptyTxEntry(now = Date.now()) {
    return {
      version: 0,
      state: 'OPEN',
      createdAtMs: now,
      updatedAtMs: now,
      owner: null,
      ownerPid: null,
      intent: null,
      leaseTtlMs: DEFAULT_LEASE_TTL_MS,
      claimedFiles: new Set(),
      claimedShards: new Map(),
      files: new Map(),
      shards: new Map(),
      history: [],
    };
  }

  function ensureTxEntryCollections(entry) {
    if (!(entry.files instanceof Map)) entry.files = new Map();
    if (!(entry.shards instanceof Map)) entry.shards = new Map();
    if (!(entry.claimedFiles instanceof Set)) entry.claimedFiles = new Set(entry.claimedFiles || []);
    if (!(entry.claimedShards instanceof Map)) entry.claimedShards = new Map();
    if (!Array.isArray(entry.history)) entry.history = [];
    if (!(Number(entry.leaseTtlMs) > 0)) entry.leaseTtlMs = DEFAULT_LEASE_TTL_MS;
  }

  function snapshotTxEntryState(entry) {
    ensureTxEntryCollections(entry);
    return {
      version: Number(entry.version || 0),
      state: String(entry.state || 'OPEN'),
      updatedAtMs: Number(entry.updatedAtMs || Date.now()),
      intent: entry.intent ? String(entry.intent) : null,
      claimed_files: Array.from(entry.claimedFiles || []).sort(),
      claimed_shards: serializeClaimedShards(entry.claimedShards),
      files: Object.fromEntries(Array.from(entry.files.entries()).map(([k, v]) => [k, { ...v }])),
      shards: Object.fromEntries(
        Array.from((entry.shards || new Map()).entries()).map(([k, b]) => [
          k,
          {
            baseContent: b.baseContent ?? null,
            options: b.options && typeof b.options === 'object' ? clonePlainObject(b.options) : {},
            entries: b.entries && typeof b.entries === 'object' ? clonePlainObject(b.entries) : {},
          },
        ])
      ),
    };
  }

  function pushTxHistorySnapshot(entry) {
    if (!entry) return;
    ensureTxEntryCollections(entry);
    if (
      entry.version > 0 ||
      entry.files.size > 0 ||
      entry.claimedFiles.size > 0 ||
      entry.claimedShards.size > 0
    ) {
      entry.history.push(snapshotTxEntryState(entry));
      if (entry.history.length > MAX_TX_HISTORY) {
        entry.history = entry.history.slice(-MAX_TX_HISTORY);
      }
    }
  }

  function restoreTxEntryFromSnapshot(entry, snap) {
    if (!entry || !snap || typeof snap !== 'object') return;
    entry.state = String(snap.state || 'OPEN');
    if (snap.intent) {
      entry.intent = String(snap.intent);
    }
    entry.claimedFiles = new Set(
      Array.isArray(snap.claimed_files)
        ? snap.claimed_files.filter((f) => typeof f === 'string' && f.trim().length > 0)
        : []
    );
    const nextClaimedShards = new Map();
    if (snap.claimed_shards && typeof snap.claimed_shards === 'object' && !Array.isArray(snap.claimed_shards)) {
      for (const [rel, keys] of Object.entries(snap.claimed_shards)) {
        if (Array.isArray(keys)) {
          const kset = new Set(keys.filter((k) => typeof k === 'string' && k.trim().length > 0));
          if (kset.size > 0) nextClaimedShards.set(rel, kset);
        }
      }
    }
    entry.claimedShards = nextClaimedShards;

    const nextFiles = new Map();
    if (snap.files && typeof snap.files === 'object' && !Array.isArray(snap.files)) {
      for (const [rel, meta] of Object.entries(snap.files)) {
        if (meta && typeof meta === 'object') {
          nextFiles.set(rel, { ...meta });
        }
      }
    }
    entry.files = nextFiles;

    const nextShards = new Map();
    if (snap.shards && typeof snap.shards === 'object' && !Array.isArray(snap.shards)) {
      for (const [rel, bucket] of Object.entries(snap.shards)) {
        if (bucket && typeof bucket === 'object') {
          nextShards.set(rel, {
            baseContent: bucket.baseContent ?? null,
            options: bucket.options && typeof bucket.options === 'object' ? clonePlainObject(bucket.options) : {},
            entries: bucket.entries && typeof bucket.entries === 'object' ? clonePlainObject(bucket.entries) : {},
          });
        }
      }
    }
    entry.shards = nextShards;
  }

  function applyEntryLeaseMetadata(
    entry,
    { owner = null, ownerPid = null, intent = null, leaseTtlMs = null } = {},
    wasLeaseActive = true
  ) {
    const validPid = Number.isInteger(ownerPid) && ownerPid > 0 ? Number(ownerPid) : null;
    if (owner) {
      if (!entry.owner || !wasLeaseActive) {
        entry.owner = String(owner);
        entry.ownerPid = validPid;
      } else if (entry.owner === String(owner) && validPid !== null) {
        entry.ownerPid = validPid;
      }
    } else if (!wasLeaseActive) {
      entry.ownerPid = validPid;
    } else if (!entry.owner && validPid !== null) {
      entry.ownerPid = validPid;
    }
    if (intent) {
      entry.intent = String(intent);
    }
    if (Number(leaseTtlMs) > 0) {
      entry.leaseTtlMs = Number(leaseTtlMs);
    } else if (!(Number(entry.leaseTtlMs) > 0)) {
      entry.leaseTtlMs = DEFAULT_LEASE_TTL_MS;
    }
  }

  function extractKeyFootprint(origTxt, strippedTxt) {
    const norm = (s) =>
      String(s || '')
        .replace(/\{\s*\}(;?)/g, '{\n}$1')
        .split(/\r?\n/)
        .map((l) => l.trim().replace(/,\s*$/, ''))
        .filter(Boolean);
    const strippedCounts = new Map();
    for (const ln of norm(strippedTxt)) {
      strippedCounts.set(ln, (strippedCounts.get(ln) || 0) + 1);
    }
    const removed = [];
    for (const ln of norm(origTxt)) {
      const c = strippedCounts.get(ln) || 0;
      if (c > 0) {
        strippedCounts.set(ln, c - 1);
      } else {
        removed.push(ln);
      }
    }
    return removed.sort().join('\n');
  }

  function tryRebaseShardedEntry(repoRoot, txs, entry) {
    const rebased = [];
    if (!entry || !(entry.files instanceof Map) || !(entry.shards instanceof Map)) return rebased;

    for (const [rel, meta] of entry.files.entries()) {
      if (!meta || meta.sharded !== true || meta.deleted || !entry.shards.has(rel)) continue;
      const abs = path.resolve(repoRoot, rel);
      const diskExists = fs.existsSync(abs) && fs.statSync(abs).isFile();
      if (!diskExists) continue;
      const curDiskContent = fs.readFileSync(abs, 'utf8');
      const curHash = fnv1aHex(curDiskContent);
      if (curHash === meta.baseHash) continue;

      const bucket = entry.shards.get(rel);
      if (!bucket || typeof bucket !== 'object') continue;
      const oldBase = bucket.baseContent;
      const opts = bucket.options || {};
      const entries = bucket.entries || {};
      const keys = Object.keys(entries).filter((k) => entries[k] !== undefined);

      try {
        const orig0 =
          oldBase === null || oldBase === undefined
            ? ''
            : String(assembleShardedContent({ targetPath: rel, baseContent: oldBase, shards: {}, options: opts }) ?? '');
        const orig1 = String(
          assembleShardedContent({ targetPath: rel, baseContent: curDiskContent, shards: {}, options: opts }) ?? ''
        );
        let conflict = false;

        for (const k of keys) {
          const strip0 =
            oldBase === null || oldBase === undefined
              ? ''
              : String(
                  assembleShardedContent({
                    targetPath: rel,
                    baseContent: oldBase,
                    shards: { [k]: null },
                    options: opts,
                  }) ?? ''
                );
          const strip1 = String(
            assembleShardedContent({
              targetPath: rel,
              baseContent: curDiskContent,
              shards: { [k]: null },
              options: opts,
            }) ?? ''
          );
          const wasIn0 = strip0 !== orig0;
          const isIn1 = strip1 !== orig1;
          const withKOn1 = String(
            assembleShardedContent({
              targetPath: rel,
              baseContent: curDiskContent,
              shards: { [k]: entries[k] },
              options: opts,
            }) ?? ''
          );

          if (!wasIn0 && !isIn1) {
            // Disjoint key: safe
          } else if (!wasIn0 && isIn1) {
            if (withKOn1 !== orig1) {
              conflict = true;
              break;
            }
          } else if (wasIn0 && !isIn1) {
            const isTombstone =
              entries[k] === null ||
              Boolean(entries[k] && typeof entries[k] === 'object' && entries[k].__deleted === true);
            if (!isTombstone) {
              conflict = true;
              break;
            }
          } else {
            const foot0 = extractKeyFootprint(orig0, strip0);
            const foot1 = extractKeyFootprint(orig1, strip1);
            if (foot0 !== foot1 && withKOn1 !== orig1) {
              conflict = true;
              break;
            }
          }
        }

        if (!conflict) {
          const reassembled = String(
            assembleShardedContent({
              targetPath: rel,
              baseContent: curDiskContent,
              shards: entries,
              options: opts,
            }) ?? ''
          );
          if (Buffer.byteLength(reassembled, 'utf8') <= MAX_OVERLAY_FILE_BYTES) {
            bucket.baseContent = curDiskContent;
            meta.content = reassembled;
            meta.baseHash = curHash;
            rebased.push(rel);
          }
        }
      } catch {
        continue;
      }
    }

    if (rebased.length > 0) {
      persistRepoTxs(repoRoot, txs);
      recordRepoEvent(repoRoot, 'tx.shards_rebased', { ok: true, rebased_files: rebased });
    }
    return rebased;
  }

  function parseRepoConfig(repoRoot, extraOverlayAbsPaths = [], deletedAbsSet = null) {
    const tsCfgPath = path.join(repoRoot, 'tsconfig.json');
    const jsCfgPath = path.join(repoRoot, 'jsconfig.json');
    const viteAliases = extractViteConfigPaths(repoRoot).paths;

    if (fs.existsSync(tsCfgPath) || fs.existsSync(jsCfgPath)) {
      const activeCfgPath = fs.existsSync(tsCfgPath) ? tsCfgPath : jsCfgPath;
      const isJsConfig = activeCfgPath === jsCfgPath;
      const readRes = ts.readConfigFile(activeCfgPath, ts.sys.readFile);
      if (readRes.error) {
        throw new Error(ts.flattenDiagnosticMessageText(readRes.error.messageText, ' '));
      }
      const parsed = ts.parseJsonConfigFileContent(readRes.config, ts.sys, repoRoot, undefined, activeCfgPath);
      let mergedOptions = { ...parsed.options };
      const fileSet = new Set();
      for (const f of parsed.fileNames) {
        const absF = path.resolve(f);
        if (isGeneratedBuildCachePath(absF)) continue;
        fileSet.add(absF);
      }
      const configErrors = [...(parsed.errors || [])];

      // Support Vite solution-style root `tsconfig.json` (`"files": [], "references": [{ "path": "./tsconfig.app.json" }]`)
      if (fileSet.size === 0 && Array.isArray(readRes.config?.references) && readRes.config.references.length > 0) {
        for (const ref of readRes.config.references) {
          if (!ref?.path) continue;
          let refCfg = path.resolve(repoRoot, ref.path);
          if (fs.existsSync(refCfg) && fs.statSync(refCfg).isDirectory()) {
            refCfg = path.join(refCfg, 'tsconfig.json');
          }
          if (!fs.existsSync(refCfg)) continue;
          const refRead = ts.readConfigFile(refCfg, ts.sys.readFile);
          if (refRead.error) continue;
          const refParsed = ts.parseJsonConfigFileContent(
            refRead.config,
            ts.sys,
            path.dirname(refCfg),
            undefined,
            refCfg
          );
          for (const rf of refParsed.fileNames) {
            const absRf = path.resolve(rf);
            if (isGeneratedBuildCachePath(absRf)) continue;
            fileSet.add(absRf);
          }
          // Adopt app config compilerOptions (e.g. `tsconfig.app.json` JSX & paths) as primary
          if (ref.path.includes('app') || Object.keys(mergedOptions.paths || {}).length === 0) {
            mergedOptions = { ...mergedOptions, ...refParsed.options };
          }
        }
      }

      if (Object.keys(viteAliases).length > 0) {
        mergedOptions.baseUrl = mergedOptions.baseUrl || repoRoot;
        mergedOptions.paths = { ...viteAliases, ...(mergedOptions.paths || {}) };
      }
      if (isJsConfig) {
        mergedOptions.allowJs = true;
      }

      for (const ovAbs of extraOverlayAbsPaths) {
        if (CODE_EXT_RE.test(ovAbs)) {
          fileSet.add(ovAbs);
          if (JS_ONLY_EXT_RE.test(ovAbs)) mergedOptions.allowJs = true;
        }
      }

      // When overlay targets include test files on split-tsconfig repos (e.g. root `include: ["src"]`, `types: []`
      // + `tests/tsconfig.json` with `types: ["vitest/globals"]`), merge test tsconfig `types`/`paths` and relax
      // `isolatedDeclarations` so ambient test globals (`describe`, `test`, `expect`) check cleanly in RAM.
      const hasOverlayTest = extraOverlayAbsPaths.some((p) =>
        /(?:^|[/\\])(?:tests?|__tests__|spec)[/\\]|\.(?:test|spec)\.(?:tsx|jsx|mts|cts|mjs|ts|js)$/i.test(p)
      );
      if (hasOverlayTest) {
        let testTsCfg = null;
        for (const cand of ['tests/tsconfig.json', 'test/tsconfig.json', 'tsconfig.test.json', 'tsconfig.spec.json']) {
          const absCand = path.join(repoRoot, cand);
          if (fs.existsSync(absCand)) {
            testTsCfg = absCand;
            break;
          }
        }
        if (testTsCfg) {
          const tRead = ts.readConfigFile(testTsCfg, ts.sys.readFile);
          if (!tRead.error) {
            const tDir = path.dirname(testTsCfg);
            const tParsed = ts.parseJsonConfigFileContent(tRead.config, ts.sys, tDir, undefined, testTsCfg);
            if (Array.isArray(tParsed.options?.types) && tParsed.options.types.length > 0) {
              const curTypes = Array.isArray(mergedOptions.types) ? mergedOptions.types : [];
              mergedOptions.types = Array.from(new Set([...curTypes, ...tParsed.options.types]));
            }
            if (!tParsed.options?.isolatedDeclarations && mergedOptions.isolatedDeclarations) {
              mergedOptions.isolatedDeclarations = false;
            }
            if (tParsed.options?.paths) {
              const tBase = tParsed.options.baseUrl ? path.resolve(tDir, tParsed.options.baseUrl) : tDir;
              const rebasedPaths = {};
              for (const [pat, targets] of Object.entries(tParsed.options.paths)) {
                if (!Array.isArray(targets)) continue;
                rebasedPaths[pat] = targets.map((tg) => {
                  const absTg = path.resolve(tBase, tg);
                  const relTg = toPosix(path.relative(mergedOptions.baseUrl ? path.resolve(repoRoot, mergedOptions.baseUrl) : repoRoot, absTg));
                  return relTg.startsWith('.') ? relTg : `./${relTg}`;
                });
              }
              mergedOptions.paths = { ...rebasedPaths, ...(mergedOptions.paths || {}) };
            }
          }
        } else if (mergedOptions.isolatedDeclarations) {
          mergedOptions.isolatedDeclarations = false;
        }
      }

      if (deletedAbsSet) {
        for (const delAbs of deletedAbsSet) fileSet.delete(delAbs);
      }

      return {
        options: mergedOptions,
        fileNames: Array.from(fileSet),
        configErrors,
        synthesizedJsMode: isJsConfig && !mergedOptions.checkJs,
      };
    }

    // Zero-tsconfig Vite / React / Vanilla ESM / Node JS+JSX mode: synthesize an in-memory `allowJs` compiler configuration
    const discovered = walkSourceFilesForSynthesizedConfig(repoRoot);
    const fileSet = new Set(discovered);
    for (const ovAbs of extraOverlayAbsPaths) {
      if (CODE_EXT_RE.test(ovAbs)) fileSet.add(ovAbs);
    }
    if (deletedAbsSet) {
      for (const delAbs of deletedAbsSet) fileSet.delete(delAbs);
    }
    const synthOptions = {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      allowJs: true,
      checkJs: false,
      jsx: ts.JsxEmit.Preserve,
      noEmit: true,
      skipLibCheck: true,
      baseUrl: repoRoot,
      paths: Object.keys(viteAliases).length > 0 ? viteAliases : undefined,
    };

    return {
      options: synthOptions,
      fileNames: Array.from(fileSet),
      configErrors: [],
      synthesizedJsMode: true,
    };
  }

  function makeHost(repoRoot, options, overlayMap, prevProgram, deletedAbsSet = null) {
    const baseHost = ts.createCompilerHost(options);
    const origGetSf = baseHost.getSourceFile.bind(baseHost);
    const origFileExists = baseHost.fileExists.bind(baseHost);
    const origReadFile = baseHost.readFile.bind(baseHost);
    const origDirExists = baseHost.directoryExists ? baseHost.directoryExists.bind(baseHost) : null;
    const origGetDirs = baseHost.getDirectories ? baseHost.getDirectories.bind(baseHost) : null;
    const origRealpath = baseHost.realpath ? baseHost.realpath.bind(baseHost) : null;

    let perRepoSfCache = repoDiskSfCache.get(repoRoot);
    if (!perRepoSfCache) {
      perRepoSfCache = new Map();
      repoDiskSfCache.set(repoRoot, perRepoSfCache);
    }

    const overlayDirs = new Set();
    let hasNodeModulesMutation = false;
    if (overlayMap && overlayMap.size > 0) {
      for (const absFile of overlayMap.keys()) {
        if (toPosix(absFile).includes('/node_modules/')) hasNodeModulesMutation = true;
        let cur = path.dirname(absFile);
        while (cur && cur.length >= repoRoot.length && !overlayDirs.has(cur)) {
          overlayDirs.add(cur);
          const parent = path.dirname(cur);
          if (parent === cur) break;
          cur = parent;
        }
      }
    }
    if (deletedAbsSet && deletedAbsSet.size > 0) {
      for (const delFile of deletedAbsSet) {
        if (toPosix(delFile).includes('/node_modules/')) hasNodeModulesMutation = true;
      }
    }

    const statMtime = (p) => {
      try {
        return fs.statSync(p).mtimeMs;
      } catch {
        return 0;
      }
    };
    const modResOptionsKey = JSON.stringify({
      module: options.module ?? null,
      moduleResolution: options.moduleResolution ?? null,
      target: options.target ?? null,
      jsx: options.jsx ?? null,
      allowJs: Boolean(options.allowJs),
      baseUrl: options.baseUrl ?? null,
      paths: options.paths ?? null,
      rootDirs: options.rootDirs ?? null,
      typeRoots: options.typeRoots ?? null,
      customConditions: options.customConditions ?? null,
      resolvePackageJsonExports: options.resolvePackageJsonExports ?? null,
      resolvePackageJsonImports: options.resolvePackageJsonImports ?? null,
      resolveJsonModule: options.resolveJsonModule ?? null,
      allowArbitraryExtensions: options.allowArbitraryExtensions ?? null,
      allowImportingTsExtensions: options.allowImportingTsExtensions ?? null,
      moduleSuffixes: options.moduleSuffixes ?? null,
      preserveSymlinks: Boolean(options.preserveSymlinks),
      pkgMtime: statMtime(path.join(repoRoot, 'package.json')),
      tsCfgMtime: statMtime(path.join(repoRoot, 'tsconfig.json')) || statMtime(path.join(repoRoot, 'jsconfig.json')),
    });
    let modCacheEntry = repoModResCache.get(repoRoot);
    if (!modCacheEntry || modCacheEntry.optionsKey !== modResOptionsKey) {
      const canonicalFn = baseHost.getCanonicalFileName
        ? (s) => baseHost.getCanonicalFileName(s)
        : (s) => s;
      modCacheEntry = {
        cache: ts.createModuleResolutionCache(repoRoot, canonicalFn, options),
        optionsKey: modResOptionsKey,
      };
      repoModResCache.set(repoRoot, modCacheEntry);
    }
    const modCache = modCacheEntry.cache;

    const baseUrlSegCache = new Map();
    const LOCAL_CHECK_EXTS = ['', '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.d.ts', '.json'];
    const mightResolveViaBaseUrl = (spec, effectiveOpts) => {
      if (!effectiveOpts || !effectiveOpts.baseUrl) return false;
      if (spec.startsWith('node:')) return false;
      const clean = spec.replace(/\?.*$/, '');
      const firstSeg = clean.split('/')[0];
      if (!firstSeg || firstSeg === 'node_modules') return false;
      const baseAbs = path.resolve(repoRoot, effectiveOpts.baseUrl);
      const cacheKey = `${baseAbs}\0${firstSeg}`;
      if (baseUrlSegCache.has(cacheKey)) return baseUrlSegCache.get(cacheKey);
      const segAbs = path.join(baseAbs, firstSeg);
      let localHit = overlayDirs.has(segAbs);
      if (!localHit) {
        for (const ext of LOCAL_CHECK_EXTS) {
          const cand = segAbs + ext;
          if (
            (overlayMap && overlayMap.has(cand)) ||
            (deletedAbsSet && deletedAbsSet.has(cand)) ||
            fs.existsSync(cand)
          ) {
            localHit = true;
            break;
          }
        }
      }
      baseUrlSegCache.set(cacheKey, localHit);
      return localHit;
    };

    const canUseModCache = (spec, containingFile, effectiveOpts) => {
      if (!spec || typeof spec !== 'string' || hasNodeModulesMutation) return false;
      if (containingFile) {
        const normContaining = toPosix(containingFile);
        if (
          normContaining.includes('/node_modules/') ||
          path.resolve(containingFile).startsWith(defaultLibDir + path.sep)
        ) {
          return true;
        }
      }
      if (
        spec.startsWith('.') ||
        spec.startsWith('/') ||
        spec.startsWith('#') ||
        matchesPathAlias(spec, effectiveOpts?.paths) ||
        mightResolveViaBaseUrl(spec, effectiveOpts)
      ) {
        return false;
      }
      return true;
    };

    baseHost.fileExists = (fileName) => {
      const resolved = path.resolve(repoRoot, fileName);
      if (deletedAbsSet && deletedAbsSet.has(resolved)) return false;
      if (overlayMap && overlayMap.has(resolved)) return true;
      return origFileExists(fileName);
    };

    baseHost.readFile = (fileName) => {
      const resolved = path.resolve(repoRoot, fileName);
      if (deletedAbsSet && deletedAbsSet.has(resolved)) return undefined;
      if (overlayMap && overlayMap.has(resolved)) return overlayMap.get(resolved);
      return origReadFile(fileName);
    };

    baseHost.directoryExists = (dirName) => {
      const resolved = path.resolve(repoRoot, dirName);
      if (overlayDirs.has(resolved)) return true;
      return origDirExists ? origDirExists(dirName) : ts.sys.directoryExists(dirName);
    };

    if (origGetDirs) {
      baseHost.getDirectories = (dirName) => {
        const resolved = path.resolve(repoRoot, dirName);
        const diskDirs = origDirExists && origDirExists(dirName) ? origGetDirs(dirName) : [];
        if (!overlayDirs.has(resolved)) return diskDirs;
        const merged = new Set(diskDirs);
        for (const vd of overlayDirs) {
          if (vd !== resolved && path.dirname(vd) === resolved) {
            merged.add(path.basename(vd));
          }
        }
        return Array.from(merged);
      };
    }

    if (origRealpath) {
      baseHost.realpath = (p) => {
        const resolved = path.resolve(repoRoot, p);
        if ((overlayMap && overlayMap.has(resolved)) || overlayDirs.has(resolved)) {
          if (!fs.existsSync(resolved)) return resolved;
        }
        return origRealpath(p);
      };
    }

    baseHost.getModuleResolutionCache = () => modCache;

    baseHost.resolveModuleNameLiterals = (
      moduleLiterals,
      containingFile,
      redirectedReference,
      compilerOptions,
      containingSourceFile
    ) => {
      if (!Array.isArray(moduleLiterals) || moduleLiterals.length === 0) return [];
      const effectiveOpts =
        (redirectedReference && redirectedReference.commandLine && redirectedReference.commandLine.options) ||
        compilerOptions ||
        options;
      const callOpts = compilerOptions || options;
      const perFileSeen = new Map();
      const out = new Array(moduleLiterals.length);
      for (let i = 0; i < moduleLiterals.length; i++) {
        const literal = moduleLiterals[i];
        const spec = typeof literal === 'string' ? literal : literal.text;
        const mode =
          containingSourceFile &&
          typeof literal === 'object' &&
          literal !== null &&
          typeof ts.getModeForUsageLocation === 'function'
            ? ts.getModeForUsageLocation(containingSourceFile, literal, effectiveOpts)
            : undefined;
        const dedupKey = `${spec}\0${mode ?? ''}`;
        let res = perFileSeen.get(dedupKey);
        if (!res) {
          const activeCache = canUseModCache(spec, containingFile, effectiveOpts) ? modCache : undefined;
          res = ts.resolveModuleName(
            spec,
            containingFile,
            callOpts,
            baseHost,
            activeCache,
            redirectedReference,
            mode
          );
          perFileSeen.set(dedupKey, res);
        }
        out[i] = res;
      }
      return out;
    };

    baseHost.resolveModuleNames = (
      moduleNames,
      containingFile,
      _reusedNames,
      redirectedReference,
      compilerOptions
    ) => {
      if (!Array.isArray(moduleNames) || moduleNames.length === 0) return [];
      const effectiveOpts =
        (redirectedReference && redirectedReference.commandLine && redirectedReference.commandLine.options) ||
        compilerOptions ||
        options;
      const callOpts = compilerOptions || options;
      return moduleNames.map((spec) => {
        const activeCache = canUseModCache(spec, containingFile, effectiveOpts) ? modCache : undefined;
        const res = ts.resolveModuleName(spec, containingFile, callOpts, baseHost, activeCache, redirectedReference);
        return res ? res.resolvedModule : undefined;
      });
    };

    baseHost.getSourceFile = (fileName, languageVersionOrOptions, onError, shouldCreateNewSourceFile) => {
      const resolved = path.resolve(repoRoot, fileName);
      if (deletedAbsSet && deletedAbsSet.has(resolved)) return undefined;
      if (overlayMap && overlayMap.has(resolved)) {
        const text = overlayMap.get(resolved);
        if (prevProgram && !shouldCreateNewSourceFile) {
          const prevSf = prevProgram.getSourceFile(fileName) || prevProgram.getSourceFile(resolved);
          if (prevSf && !prevSf.redirectInfo && prevSf.text === text) return prevSf;
        }
        return ts.createSourceFile(fileName, text, languageVersionOrOptions);
      }
      const isImmutable =
        resolved.startsWith(defaultLibDir + path.sep) ||
        resolved.includes(`${path.sep}node_modules${path.sep}`);
      if (isImmutable && !shouldCreateNewSourceFile) {
        const hit = immutableAstCache.get(resolved);
        if (hit) return hit.redirectInfo ? hit.redirectInfo.unredirected : hit;
        const sf = origGetSf(fileName, languageVersionOrOptions, onError, false);
        if (sf && !sf.redirectInfo) immutableAstCache.set(resolved, sf);
        return sf;
      }

      let st;
      try {
        st = fs.statSync(resolved);
      } catch {
        return undefined;
      }
      if (!st.isFile()) return undefined;

      const langKey =
        typeof languageVersionOrOptions === 'object' && languageVersionOrOptions !== null
          ? `${languageVersionOrOptions.languageVersion ?? ''}:${languageVersionOrOptions.impliedNodeFormat ?? ''}`
          : String(languageVersionOrOptions ?? '');

      if (!shouldCreateNewSourceFile) {
        const cached = perRepoSfCache.get(resolved);
        if (
          cached &&
          cached.mtimeMs === st.mtimeMs &&
          cached.ctimeMs === st.ctimeMs &&
          cached.ino === st.ino &&
          cached.size === st.size &&
          cached.languageVersion === langKey &&
          (!cached.sf.fileName || cached.sf.fileName === fileName)
        ) {
          return cached.sf;
        }
      }

      let text;
      try {
        text = fs.readFileSync(resolved, 'utf8');
      } catch {
        return undefined;
      }
      let sf = null;
      if (prevProgram && !shouldCreateNewSourceFile) {
        const prevSf = prevProgram.getSourceFile(fileName) || prevProgram.getSourceFile(resolved);
        if (prevSf && !prevSf.redirectInfo && prevSf.text === text && prevSf.fileName === fileName) {
          sf = prevSf;
        }
      }
      if (!sf) {
        sf = ts.createSourceFile(fileName, text, languageVersionOrOptions);
      }
      if (!shouldCreateNewSourceFile && sf && !sf.redirectInfo) {
        perRepoSfCache.set(resolved, {
          mtimeMs: st.mtimeMs,
          ctimeMs: st.ctimeMs,
          ino: st.ino,
          size: st.size,
          text,
          languageVersion: langKey,
          sf,
        });
      }
      return sf;
    };

    return baseHost;
  }

  function collectBindingIdentifiers(nameNode, out) {
    if (!nameNode) return;
    if (ts.isIdentifier(nameNode)) {
      out.push(nameNode.text);
    } else if (ts.isObjectBindingPattern(nameNode) || ts.isArrayBindingPattern(nameNode)) {
      for (const el of nameNode.elements) {
        if (ts.isBindingElement(el)) collectBindingIdentifiers(el.name, out);
      }
    }
  }

  /**
   * Compact AST export signature extractor for both `.ts`/`.tsx` fallback and `.js`/`.mjs`/`.jsx` modules.
   * Never dumps multi-hundred-line array literals or React JSX component bodies into `.d.ts` prompt slices!
   */
  function extractExportHeaderFallback(sf) {
    const lines = [];
    for (const stmt of sf.statements) {
      if (ts.isExportAssignment(stmt)) {
        const exprTxt = sf.text.slice(stmt.expression.getStart(sf), stmt.expression.getEnd()).trim();
        if (/^[A-Za-z_$][\w$]*$/.test(exprTxt)) {
          lines.push(`export default ${exprTxt};`);
        } else {
          lines.push('export default function defaultExport(...args: any[]): any;');
        }
        continue;
      }

      if (ts.isExportDeclaration(stmt)) {
        const oneLine = sf.text.slice(stmt.getStart(sf), stmt.getEnd()).replace(/\s+/g, ' ').trim();
        lines.push(oneLine);
        continue;
      }

      const mods = ts.canHaveModifiers(stmt) ? ts.getModifiers(stmt) : undefined;
      const isExp = mods && mods.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
      if (!isExp) continue;
      const isDefault = mods && mods.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);

      if (ts.isFunctionDeclaration(stmt)) {
        const endPos = stmt.body ? stmt.body.getStart(sf) : stmt.getEnd();
        const head = sf.text.slice(stmt.getStart(sf), endPos).replace(/\s+/g, ' ').trim();
        lines.push(
          (isDefault ? head.replace(/^export\s+default\s+/, 'export default ') : head.replace(/^export\s+/, 'export declare ')) + ';'
        );
      } else if (ts.isClassDeclaration(stmt)) {
        const cname = stmt.name ? stmt.name.text : 'DefaultClass';
        const methods = [];
        for (const mem of stmt.members || []) {
          if ((ts.isMethodDeclaration(mem) || ts.isPropertyDeclaration(mem)) && mem.name) {
            const mName = sf.text.slice(mem.name.getStart(sf), mem.name.getEnd()).trim();
            if (!mName.startsWith('#') && !mName.startsWith('_')) methods.push(mName);
          }
        }
        const summary = methods.slice(0, 8).join('; ');
        lines.push(
          `export ${isDefault ? 'default ' : 'declare '}class ${cname} {${summary ? ' ' + summary + ';' : ''} }`
        );
      } else if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name)) {
            const vname = decl.name.text;
            if (decl.type) {
              const tTxt = sf.text.slice(decl.type.getStart(sf), decl.type.getEnd()).replace(/\s+/g, ' ').trim();
              lines.push(`export declare const ${vname}: ${tTxt};`);
            } else if (
              decl.initializer &&
              (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))
            ) {
              const fn = decl.initializer;
              const params = (fn.parameters || [])
                .map((p, idx) => {
                  if (ts.isIdentifier(p.name)) return p.questionToken ? `${p.name.text}?: any` : `${p.name.text}: any`;
                  return `arg${idx}: any`;
                })
                .join(', ');
              lines.push(`export declare const ${vname}: (${params}) => any;`);
            } else {
              lines.push(`export declare const ${vname}: any;`);
            }
          } else {
            const bound = [];
            collectBindingIdentifiers(decl.name, bound);
            for (const b of bound) lines.push(`export declare const ${b}: any;`);
          }
        }
      } else if (ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt) || ts.isEnumDeclaration(stmt)) {
        const raw = sf.text.slice(stmt.getStart(sf), stmt.getEnd()).trim();
        const rawLines = raw.split('\n');
        lines.push(rawLines.length <= 25 ? raw : rawLines.slice(0, 24).join('\n') + '\n  // ...\n}');
      }
    }
    return lines.join('\n');
  }

  /**
   * Collects the exact set of exported symbol names for an AST SourceFile so `checkOverlay` & `discoverBlastRadius`
   * detect broken named/default imports across untyped `.js`, `.mjs` & `.jsx` modules in ~5 ms of RAM!
   */
  function collectExportedSymbols(sf) {
    const names = new Set();
    let hasWildcard = false;
    const isCommonJs = /\bmodule\.exports\b|\bexports\.[A-Za-z_$]/.test(sf.text);

    for (const stmt of sf.statements) {
      if (ts.isExportAssignment(stmt)) {
        names.add('default');
        continue;
      }
      if (ts.isExportDeclaration(stmt)) {
        if (!stmt.exportClause) {
          hasWildcard = true;
        } else if (ts.isNamespaceExport(stmt.exportClause)) {
          names.add(stmt.exportClause.name.text);
        } else if (ts.isNamedExports(stmt.exportClause)) {
          for (const el of stmt.exportClause.elements) {
            names.add(el.name.text);
          }
        }
        continue;
      }
      const mods = ts.canHaveModifiers(stmt) ? ts.getModifiers(stmt) : undefined;
      const isExp = mods && mods.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
      if (!isExp) continue;
      const isDefault = mods && mods.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
      if (isDefault) names.add('default');

      if ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt) || ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt) || ts.isEnumDeclaration(stmt)) && stmt.name) {
        names.add(stmt.name.text);
      } else if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          const bound = [];
          collectBindingIdentifiers(decl.name, bound);
          for (const b of bound) names.add(b);
        }
      }
    }
    return { names, hasWildcard, isCommonJs };
  }

  function resolveLocalModuleInRepo(spec, containingAbs, repoRoot, options, host) {
    const cleanSpec = spec.replace(/\?.*$/, '');
    try {
      const modRes = ts.resolveModuleName(cleanSpec, containingAbs, options, host);
      const rfn = modRes?.resolvedModule?.resolvedFileName;
      if (rfn) {
        const rAbs = path.resolve(rfn);
        if (
          rAbs.startsWith(repoRoot + path.sep) &&
          !rAbs.includes(`${path.sep}node_modules${path.sep}`) &&
          host.fileExists(rAbs)
        ) {
          return rAbs;
        }
      }
    } catch {}

    let candBase = null;
    if (cleanSpec.startsWith('.')) {
      candBase = path.resolve(path.dirname(containingAbs), cleanSpec);
    } else if (options.paths) {
      const baseAbs = options.baseUrl ? path.resolve(repoRoot, options.baseUrl) : repoRoot;
      for (const [pat, targets] of Object.entries(options.paths)) {
        if (!Array.isArray(targets) || targets.length === 0) continue;
        const star = pat.indexOf('*');
        if (star >= 0 && cleanSpec.startsWith(pat.slice(0, star)) && cleanSpec.endsWith(pat.slice(star + 1))) {
          const mid = cleanSpec.slice(pat.slice(0, star).length, cleanSpec.length - pat.slice(star + 1).length);
          candBase = path.resolve(baseAbs, targets[0].replace('*', mid));
          break;
        } else if (star < 0 && cleanSpec === pat) {
          candBase = path.resolve(baseAbs, targets[0]);
          break;
        }
      }
    }

    if (candBase) {
      const bases = [candBase];
      const stemMatch = candBase.match(/^(.*)\.(js|jsx|mjs|cjs)$/i);
      if (stemMatch) bases.push(stemMatch[1]);
      const exts = ['', '.ts', '.tsx', '.mts', '.cts', '.jsx', '.js', '.mjs', '.cjs', '.d.ts', '/index.ts', '/index.tsx', '/index.jsx', '/index.js', '/index.mjs'];
      for (const b of bases) {
        for (const ext of exts) {
          const p = b + ext;
          if (host.fileExists(p)) {
            try {
              if (!fs.existsSync(p) || fs.statSync(p).isFile()) return p;
            } catch {
              return p;
            }
          }
        }
      }
    }
    return null;
  }

  function indexRepo(repoArg, { adapter = null } = {}) {
    const t0 = performance.now();
    const repoRoot = path.resolve(repoArg);
    const realRepo = fs.existsSync(repoRoot) ? fs.realpathSync(repoRoot) : repoRoot;
    const stack = detectProjectStack(realRepo, { adapter });
    if (stack.adapter === 'python') return indexPythonRepo(repoRoot);

    const { options, fileNames, synthesizedJsMode } = parseRepoConfig(realRepo);
    const dtsOpts = synthesizedJsMode
      ? { ...options, noEmit: true, skipLibCheck: true }
      : {
          ...options,
          noEmit: false,
          declaration: true,
          emitDeclarationOnly: true,
          skipLibCheck: true,
        };
    const prevProgram = repoDtsProgramCache.get(realRepo);
    const host = makeHost(realRepo, dtsOpts, null, prevProgram);
    const program = ts.createProgram(fileNames, dtsOpts, host, prevProgram);
    repoDtsProgramCache.set(realRepo, program);

    let perRepoCache = repoFileDtsCache.get(realRepo);
    if (!perRepoCache) {
      perRepoCache = new Map();
      repoFileDtsCache.set(realRepo, perRepoCache);
    }

    const files = {};
    for (const sf of program.getSourceFiles()) {
      const abs = path.resolve(sf.fileName);
      if (!abs.startsWith(realRepo + path.sep)) continue;
      if (
        abs.includes(`${path.sep}node_modules${path.sep}`) ||
        abs.includes(`${path.sep}dist${path.sep}`) ||
        abs.includes(`${path.sep}.next${path.sep}`) ||
        abs.includes(`${path.sep}.turbo${path.sep}`) ||
        abs.includes(`${path.sep}out${path.sep}`) ||
        abs.includes(`${path.sep}coverage${path.sep}`)
      ) continue;
      const rel = toPosix(path.relative(realRepo, abs));

      const cached = perRepoCache.get(abs);
      if (cached && cached.text === sf.text) {
        files[rel] = {
          path: rel,
          lines: cached.lines,
          local_imports: [...cached.local_imports],
          runtime_imports: [...(cached.runtime_imports || cached.local_imports)],
          external_imports: [...cached.external_imports],
          importers: [],
          exports_dts: cached.exports_dts,
        };
        continue;
      }

      const localImports = [];
      const runtimeImports = [];
      const externalImports = [];

      const recordSpec = (spec, isTypeOnly = false) => {
        if (!spec || NON_CODE_ASSET_RE.test(spec)) return;
        const rAbs = resolveLocalModuleInRepo(spec, abs, realRepo, options, host);
        if (rAbs) {
          const resolvedRel = toPosix(path.relative(realRepo, rAbs));
          if (!localImports.includes(resolvedRel)) localImports.push(resolvedRel);
          if (!isTypeOnly && !runtimeImports.includes(resolvedRel)) runtimeImports.push(resolvedRel);
        } else if (!spec.startsWith('.') && !externalImports.includes(spec)) {
          externalImports.push(spec);
        }
      };

      for (const stmt of sf.statements) {
        if (
          (ts.isImportDeclaration(stmt) || ts.isExportDeclaration(stmt)) &&
          stmt.moduleSpecifier &&
          ts.isStringLiteral(stmt.moduleSpecifier)
        ) {
          const isTypeOnly = Boolean(
            (ts.isImportDeclaration(stmt) && stmt.importClause?.isTypeOnly) ||
              (ts.isExportDeclaration(stmt) && stmt.isTypeOnly)
          );
          recordSpec(stmt.moduleSpecifier.text, isTypeOnly);
        }
      }
      if (sf.text.includes('require(') || sf.text.includes('import(')) {
        const dynRe = /\b(?:require|import)\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
        let dm;
        while ((dm = dynRe.exec(sf.text)) !== null) {
          recordSpec(dm[1], false);
        }
      }

      let dts = '';
      if (sf.isDeclarationFile) {
        dts = sf.text.trim();
      } else if (synthesizedJsMode || (!options.checkJs && JS_ONLY_EXT_RE.test(abs))) {
        // Fast AST export header extraction (~0.05 ms/file): skips full typechecker init on untyped JS/JSX repos!
        dts = extractExportHeaderFallback(sf);
      } else {
        program.emit(
          sf,
          (_outName, text) => {
            dts = text.trim();
          },
          undefined,
          true
        );
        if (!dts) dts = extractExportHeaderFallback(sf);
      }

      const sortedLocal = localImports.sort();
      const sortedRuntime = runtimeImports.sort();
      const sortedExt = externalImports.sort();
      const lineCount = sf.text.split('\n').length;
      perRepoCache.set(abs, {
        text: sf.text,
        lines: lineCount,
        local_imports: sortedLocal,
        runtime_imports: sortedRuntime,
        external_imports: sortedExt,
        exports_dts: dts,
      });

      files[rel] = {
        path: rel,
        lines: lineCount,
        local_imports: [...sortedLocal],
        runtime_imports: [...sortedRuntime],
        external_imports: [...sortedExt],
        importers: [],
        exports_dts: dts,
      };
    }

    for (const [caller, info] of Object.entries(files)) {
      for (const dep of info.local_imports) {
        if (files[dep]) files[dep].importers.push(caller);
      }
    }
    for (const info of Object.values(files)) {
      info.importers.sort();
    }

    return {
      ok: true,
      repo: repoRoot,
      synthesized_js_mode: synthesizedJsMode,
      elapsed_ms: Math.round((performance.now() - t0) * 10) / 10,
      file_count: Object.keys(files).length,
      files,
    };
  }

  const NODE_TEST_AMBIENT_DTS = `
declare module 'node:test' {
  export interface TestContext {
    readonly name: string;
    test: typeof test;
    skip(message?: string): void;
    todo(message?: string): void;
  }
  export interface TestOptions {
    concurrency?: number | boolean;
    only?: boolean;
    skip?: boolean | string;
    todo?: boolean | string;
    timeout?: number;
  }
  export type TestFn = (t: TestContext, done?: (err?: unknown) => void) => void | Promise<void>;
  export function test(name?: string, fn?: TestFn): Promise<void>;
  export function test(name: string, options: TestOptions, fn?: TestFn): Promise<void>;
  export function describe(name?: string, fn?: TestFn): Promise<void>;
  export function describe(name: string, options: TestOptions, fn?: TestFn): Promise<void>;
  export function it(name?: string, fn?: TestFn): Promise<void>;
  export function it(name: string, options: TestOptions, fn?: TestFn): Promise<void>;
  export function before(fn?: () => void | Promise<void>): void;
  export function after(fn?: () => void | Promise<void>): void;
  export function beforeEach(fn?: () => void | Promise<void>): void;
  export function afterEach(fn?: () => void | Promise<void>): void;
  export default test;
}
declare module 'node:assert/strict' {
  function assert(value: unknown, message?: string | Error): asserts value;
  namespace assert {
    function ok(value: unknown, message?: string | Error): asserts value;
    function equal<T>(actual: unknown, expected: T, message?: string | Error): asserts actual is T;
    function notEqual(actual: unknown, expected: unknown, message?: string | Error): void;
    function strictEqual<T>(actual: unknown, expected: T, message?: string | Error): asserts actual is T;
    function notStrictEqual(actual: unknown, expected: unknown, message?: string | Error): void;
    function deepEqual<T>(actual: unknown, expected: T, message?: string | Error): asserts actual is T;
    function deepStrictEqual<T>(actual: unknown, expected: T, message?: string | Error): asserts actual is T;
    function notDeepEqual(actual: unknown, expected: unknown, message?: string | Error): void;
    function notDeepStrictEqual(actual: unknown, expected: unknown, message?: string | Error): void;
    function match(string: string, regexp: RegExp, message?: string | Error): void;
    function doesNotMatch(string: string, regexp: RegExp, message?: string | Error): void;
    function throws(block: () => unknown, error?: RegExp | Function | Object | Error, message?: string | Error): void;
    function doesNotThrow(block: () => unknown, message?: string | Error): void;
    function rejects(block: (() => Promise<unknown>) | Promise<unknown>, error?: RegExp | Function | Object | Error, message?: string | Error): Promise<void>;
    function doesNotReject(block: (() => Promise<unknown>) | Promise<unknown>, message?: string | Error): Promise<void>;
    function fail(message?: string | Error): never;
  }
  export = assert;
}
declare module 'node:assert' {
  import strict = require('node:assert/strict');
  export = strict;
}
declare module 'node:fs' {
  export function readFileSync(path: string | URL, options: string | { encoding: string; flag?: string }): string;
  export function readFileSync(path: string | URL, options?: { encoding?: null; flag?: string } | null): any;
  export function writeFileSync(file: string | URL, data: string | Uint8Array, options?: any): void;
  export function existsSync(path: string | URL): boolean;
  export function mkdirSync(path: string | URL, options?: any): string | undefined;
  export function rmSync(path: string | URL, options?: any): void;
  export function readdirSync(path: string | URL, options?: any): any[];
  export function statSync(path: string | URL, options?: any): any;
  export function lstatSync(path: string | URL, options?: any): any;
  export function realpathSync(path: string | URL, options?: any): string;
  export function mkdtempSync(prefix: string, options?: any): string;
  const fsDefault: Record<string, any>;
  export default fsDefault;
}
declare module 'node:fs/promises' {
  export function readFile(path: string | URL, options?: any): Promise<any>;
  export function writeFile(file: string | URL, data: any, options?: any): Promise<void>;
  export function mkdir(path: string | URL, options?: any): Promise<string | undefined>;
  export function rm(path: string | URL, options?: any): Promise<void>;
  export function readdir(path: string | URL, options?: any): Promise<any[]>;
  export function stat(path: string | URL, options?: any): Promise<any>;
}
declare module 'node:path' {
  export const sep: string;
  export const delimiter: string;
  export const posix: Record<string, (...args: any[]) => any>;
  export const win32: Record<string, (...args: any[]) => any>;
  export function join(...paths: string[]): string;
  export function resolve(...paths: string[]): string;
  export function dirname(p: string): string;
  export function basename(p: string, suffix?: string): string;
  export function extname(p: string): string;
  export function relative(from: string, to: string): string;
  export function normalize(p: string): string;
  export function isAbsolute(p: string): boolean;
  const pathDefault: Record<string, any>;
  export default pathDefault;
}
declare module 'node:url' {
  export function fileURLToPath(url: string | URL): string;
  export function pathToFileURL(path: string): URL;
}
declare module 'node:os' {
  export function tmpdir(): string;
  export function homedir(): string;
  export function platform(): string;
  export function cpus(): any[];
  const osDefault: Record<string, any>;
  export default osDefault;
}
declare module 'node:crypto' {
  export function randomUUID(): string;
  export function randomBytes(size: number): any;
  export function createHash(algorithm: string): any;
  const cryptoDefault: Record<string, any>;
  export default cryptoDefault;
}
declare module 'node:child_process' {
  export function spawn(command: string, args?: readonly string[], options?: any): any;
  export function spawnSync(command: string, args?: readonly string[], options?: any): any;
  export function execFileSync(file: string, args?: readonly string[], options?: any): any;
}
declare const process: {
  env: Record<string, string | undefined>;
  argv: string[];
  cwd(): string;
  pid: number;
  platform: string;
  execPath: string;
  versions: Record<string, string>;
  exit(code?: number): never;
  stdout: { write(chunk: string | Uint8Array): boolean; isTTY?: boolean };
  stderr: { write(chunk: string | Uint8Array): boolean; isTTY?: boolean };
};
`.trimStart();

  const TEST_GLOBALS_AMBIENT_DTS = `
declare function describe(name: string | number | Function, fn: () => void | Promise<void>): void;
declare namespace describe {
  var skip: typeof describe;
  var only: typeof describe;
  var todo: (name: string) => void;
  var each: (...args: any[]) => any;
}
declare function test(name: string, fn?: (ctx?: any) => void | Promise<void>, timeout?: number): void;
declare namespace test {
  var skip: typeof test;
  var only: typeof test;
  var todo: (name: string) => void;
  var each: (...args: any[]) => any;
  var fails: typeof test;
}
declare var it: typeof test;
declare function expect(actual: any, message?: string): any;
declare namespace expect {
  function extend(matchers: Record<string, any>): void;
  function any(ctor: any): any;
  function anything(): any;
  function arrayContaining(arr: any[]): any;
  function objectContaining(obj: Record<string, any>): any;
  function stringContaining(str: string): any;
  function stringMatching(re: string | RegExp): any;
  function assertions(n: number): void;
  function hasAssertions(): void;
}
declare function beforeAll(fn: () => any, timeout?: number): void;
declare function afterAll(fn: () => any, timeout?: number): void;
declare function beforeEach(fn: () => any, timeout?: number): void;
declare function afterEach(fn: () => any, timeout?: number): void;
declare const vi: Record<string, any>;
declare const jest: Record<string, any>;
`.trimStart();

  function repoUsesAmbientTestGlobals(repoRoot) {
    for (const cfg of ['vitest.config.ts', 'vitest.config.mts', 'vitest.config.js', 'vitest.config.mjs', 'vite.config.ts', 'vite.config.js', 'vite.config.mjs']) {
      const p = path.join(repoRoot, cfg);
      if (fs.existsSync(p)) {
        try {
          if (/\bglobals\s*:\s*true\b/.test(fs.readFileSync(p, 'utf8'))) return true;
        } catch {}
      }
    }
    for (const jcfg of ['jest.config.ts', 'jest.config.js', 'jest.config.mjs', 'jest.config.cjs', 'jest.config.json']) {
      if (fs.existsSync(path.join(repoRoot, jcfg))) return true;
    }
    return false;
  }

  function hasTypesNode(repoRoot) {
    let cur = repoRoot;
    for (let i = 0; i < 6; i++) {
      if (fs.existsSync(path.join(cur, 'node_modules', '@types', 'node', 'package.json'))) return true;
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    return false;
  }

  const GLOBAL_AUGMENT_RE = /\bdeclare\s+(?:global|module|namespace)\b/;
  const CONFIG_JSON_REL_RE = /(?:^|\/)(?:tsconfig|jsconfig)[^/]*\.json$/i;
  const AMBIENT_DTS_REL_RE = /\.d\.[cm]?ts$/i;
  const MODULE_SYNTAX_GUARD_RE =
    /(?:^|\n)\s*(?:import\b|export\b)|(?:\bmodule\.exports\b|\bexports\.[A-Za-z_$])/;

  function computeRepoDiskSignature(realRepo, fileNames, extraTrackedAbs = null) {
    const hash = crypto.createHash('sha1');
    hash.update(hasTypesNode(realRepo) ? 'tn:1\n' : 'tn:0\n');
    const cfgNames = [
      'tsconfig.json',
      'jsconfig.json',
      'package.json',
      'vite.config.ts',
      'vite.config.mts',
      'vite.config.js',
      'vite.config.mjs',
    ];
    for (const cfg of cfgNames) {
      const p = path.join(realRepo, cfg);
      try {
        const st = fs.statSync(p);
        hash.update(`cfg:${cfg}:${st.mtimeMs}:${st.ctimeMs}:${st.size}:${st.ino}\n`);
      } catch {
        hash.update(`cfg:${cfg}:0\n`);
      }
    }
    const unionSet = new Set();
    for (const f of fileNames) unionSet.add(path.resolve(f));
    if (Array.isArray(extraTrackedAbs)) {
      for (const ef of extraTrackedAbs) unionSet.add(path.resolve(ef));
    }
    const sortedFiles = Array.from(unionSet).sort();
    hash.update(`count:${sortedFiles.length}\n`);
    for (const absF of sortedFiles) {
      try {
        const st = fs.statSync(absF);
        hash.update(`${absF}:${st.mtimeMs}:${st.ctimeMs}:${st.size}:${st.ino}\n`);
      } catch {
        hash.update(`${absF}:missing\n`);
      }
    }
    return hash.digest('hex');
  }

  function isGlobalAffectingOverlay(realRepo, normalizedOverlay, program, prevProgram) {
    const perRepoDiskSf = repoDiskSfCache.get(realRepo);
    for (const [rel, content] of Object.entries(normalizedOverlay)) {
      if (AMBIENT_DTS_REL_RE.test(rel) || CONFIG_JSON_REL_RE.test(rel) || /(?:^|\/)package\.json$/i.test(rel)) {
        return true;
      }
      if (typeof content === 'string' && GLOBAL_AUGMENT_RE.test(content)) {
        return true;
      }
      const abs = path.resolve(realRepo, rel);
      const curSf = program.getSourceFile(abs);
      if (curSf) {
        if (
          (Array.isArray(curSf.ambientModuleNames) && curSf.ambientModuleNames.length > 0) ||
          (Array.isArray(curSf.moduleAugmentations) && curSf.moduleAugmentations.length > 0)
        ) {
          return true;
        }
        if (CODE_EXT_RE.test(rel) && !curSf.externalModuleIndicator) {
          return true;
        }
      }
      const oldSf = (prevProgram && prevProgram.getSourceFile(abs)) || perRepoDiskSf?.get(abs)?.sf || null;
      if (oldSf) {
        if (GLOBAL_AUGMENT_RE.test(oldSf.text)) return true;
        if (
          (Array.isArray(oldSf.ambientModuleNames) && oldSf.ambientModuleNames.length > 0) ||
          (Array.isArray(oldSf.moduleAugmentations) && oldSf.moduleAugmentations.length > 0)
        ) {
          return true;
        }
        if (CODE_EXT_RE.test(rel) && !oldSf.externalModuleIndicator) {
          return true;
        }
      } else if (content === null && CODE_EXT_RE.test(rel)) {
        try {
          if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
            const rawOld = fs.readFileSync(abs, 'utf8');
            if (GLOBAL_AUGMENT_RE.test(rawOld) || !MODULE_SYNTAX_GUARD_RE.test(rawOld)) {
              return true;
            }
          }
        } catch {}
      }
    }
    return false;
  }

  function checkOverlay(repoArg, overlayObj, { adapter = null } = {}) {
    const t0 = performance.now();
    const repoRoot = path.resolve(repoArg);
    const realRepo = fs.existsSync(repoRoot) ? fs.realpathSync(repoRoot) : repoRoot;
    const stack = detectProjectStack(realRepo, { adapter });
    if (stack.adapter === 'python') return checkPythonOverlay(realRepo, overlayObj);

    const val = normalizeAndValidateOverlay(realRepo, overlayObj);
    if (!val.ok) {
      return {
        ...val,
        elapsed_ms: Math.round((performance.now() - t0) * 10) / 10,
        overlay_errors: [],
        downstream_errors: [],
      };
    }

    const userOverlayKeys = Object.keys(val.normalized);
    const userOverlayCount = userOverlayKeys.length;
    const isBaselineCheck = userOverlayCount === 0;

    const overlayMap = new Map();
    const overlayAbsSet = new Set();
    const deletedAbsSet = new Set();
    for (const [rel, content] of Object.entries(val.normalized)) {
      const abs = path.resolve(realRepo, rel);
      if (content === null) {
        deletedAbsSet.add(abs);
      } else {
        overlayMap.set(abs, String(content));
        overlayAbsSet.add(abs);
      }
    }

    const { options, fileNames, configErrors, synthesizedJsMode } = parseRepoConfig(
      realRepo,
      Array.from(overlayAbsSet),
      deletedAbsSet
    );

    if (isBaselineCheck) {
      const prevBaseline = repoBaselineDiagCache.get(realRepo);
      if (prevBaseline) {
        const curSig = computeRepoDiskSignature(realRepo, fileNames, prevBaseline.trackedRepoFiles);
        if (prevBaseline.sig === curSig) {
          const ovErrs = prevBaseline.overlay_errors.map((e) => ({ ...e }));
          const dsErrs = prevBaseline.downstream_errors.map((e) => ({ ...e }));
          const cachedOk = ovErrs.length === 0 && dsErrs.length === 0;
          return {
            ok: cachedOk,
            error_code: cachedOk ? null : SWARM_ERROR_CODES.TYPECHECK_FAILED,
            synthesized_js_mode: prevBaseline.synthesized_js_mode,
            elapsed_ms: Math.round((performance.now() - t0) * 10) / 10,
            overlay_errors: ovErrs,
            downstream_errors: dsErrs,
          };
        }
      }
    }

    const checkOpts = { ...options, noEmit: true, skipLibCheck: true };
    const effectiveFileNames = [...fileNames];
    if (!synthesizedJsMode && !hasTypesNode(realRepo)) {
      const ambientAbs = path.join(realRepo, '__swarm_node_test_ambient__.d.ts');
      overlayMap.set(ambientAbs, NODE_TEST_AMBIENT_DTS);
      effectiveFileNames.push(ambientAbs);
    }
    const overlayHasTestFile = Array.from(overlayAbsSet).some((p) =>
      /(?:^|[/\\])(?:tests?|__tests__|spec)[/\\]|\.(?:test|spec)\.(?:tsx|jsx|mts|cts|mjs|ts|js)$/i.test(p)
    );
    if (!synthesizedJsMode && overlayHasTestFile) {
      const activeTypes = Array.isArray(checkOpts.types) ? checkOpts.types : null;
      const hasVitestOrJestTypes =
        activeTypes &&
        activeTypes.some((t) => t === 'vitest/globals' || t === 'jest' || t === '@types/jest') &&
        (fs.existsSync(path.join(realRepo, 'node_modules/vitest/globals.d.ts')) ||
          fs.existsSync(path.join(realRepo, 'node_modules/@types/jest/index.d.ts')));
      if (!hasVitestOrJestTypes && (repoUsesAmbientTestGlobals(realRepo) || (activeTypes && activeTypes.includes('vitest/globals')))) {
        const testGlobalsAbs = path.join(realRepo, '__swarm_test_globals_ambient__.d.ts');
        overlayMap.set(testGlobalsAbs, TEST_GLOBALS_AMBIENT_DTS);
        effectiveFileNames.push(testGlobalsAbs);
        if (activeTypes && activeTypes.includes('vitest/globals') && !fs.existsSync(path.join(realRepo, 'node_modules/vitest/globals.d.ts'))) {
          checkOpts.types = activeTypes.filter((t) => t !== 'vitest/globals');
        }
      }
    }
    const prevProgram = repoCheckProgramCache.get(realRepo) || repoDtsProgramCache.get(realRepo);
    const host = makeHost(realRepo, checkOpts, overlayMap, prevProgram, deletedAbsSet);
    const program = ts.createProgram(effectiveFileNames, checkOpts, host, prevProgram);
    if (isBaselineCheck || !repoCheckProgramCache.has(realRepo)) {
      repoCheckProgramCache.set(realRepo, program);
    }

    const overlayErrors = [];
    const downstreamErrors = [];
    const errorFileAbsSet = new Set();
    const pushDiag = (absFile, line, msg) => {
      errorFileAbsSet.add(absFile);
      const rel = toPosix(path.relative(realRepo, absFile));
      const item = { file: rel, line, msg };
      if (overlayAbsSet.has(absFile)) overlayErrors.push(item);
      else downstreamErrors.push(item);
    };

    if (!synthesizedJsMode) {
      let allDiags;
      const runFullDiagnostics =
        isBaselineCheck || isGlobalAffectingOverlay(realRepo, val.normalized, program, prevProgram);

      if (runFullDiagnostics) {
        allDiags = [...configErrors, ...ts.getPreEmitDiagnostics(program)];
      } else {
        // Scoped transitive reverse-importer semantic diagnostics for non-empty encapsulated module overlays
        const pathsKey = JSON.stringify({
          baseUrl: checkOpts.baseUrl ?? null,
          paths: checkOpts.paths ?? null,
        });
        let edgesState = repoImportEdgesCache.get(realRepo);
        if (!edgesState || edgesState.pathsKey !== pathsKey) {
          edgesState = { pathsKey, entries: new Map() };
          repoImportEdgesCache.set(realRepo, edgesState);
        }

        const perRepoDiskSf = repoDiskSfCache.get(realRepo);
        const newOverlayStems = new Set();
        for (const ovAbs of overlayAbsSet) {
          if (!perRepoDiskSf?.has(ovAbs) && !fs.existsSync(ovAbs)) {
            const baseName = path.basename(ovAbs);
            const stem = baseName.replace(/(?:\.d)?\.[^.]+$/, '');
            if (stem) newOverlayStems.add(stem);
            if (baseName) newOverlayStems.add(baseName);
            if (stem === 'index') {
              const parentName = path.basename(path.dirname(ovAbs));
              if (parentName) newOverlayStems.add(parentName);
            }
          }
        }

        const diskPlusOverlayHost =
          deletedAbsSet.size > 0
            ? {
                ...host,
                fileExists: (f) => {
                  const r = path.resolve(realRepo, f);
                  if (overlayMap.has(r)) return true;
                  return ts.sys.fileExists(r) || ts.sys.fileExists(f);
                },
              }
            : host;

        const reverseGraph = new Map();
        const hasGetResolvedModule = typeof program.getResolvedModule === 'function';

        for (const sf of program.getSourceFiles()) {
          const abs = path.resolve(sf.fileName);
          if (!abs.startsWith(realRepo + path.sep)) continue;
          if (abs.includes(`${path.sep}node_modules${path.sep}`)) continue;
          if (AMBIENT_SHIM_NAMES.has(path.basename(abs))) continue;

          let edgeEntry = edgesState.entries.get(abs);
          const mustRecompute =
            !edgeEntry ||
            edgeEntry.text !== sf.text ||
            (overlayAbsSet.size > 0 && edgeEntry.hasUnresolvedLocal) ||
            (newOverlayStems.size > 0 && edgeEntry.specs.some((sp) => specMatchesAnyStem(sp, newOverlayStems)));

          if (mustRecompute) {
            const specs = [];
            const depsSet = new Set();
            let hasUnresolvedLocal = false;

            if (hasGetResolvedModule && Array.isArray(sf.imports)) {
              for (const imp of sf.imports) {
                const spec = imp?.text;
                if (!spec) continue;
                specs.push(spec);
                const mode =
                  typeof ts.getModeForUsageLocation === 'function'
                    ? ts.getModeForUsageLocation(sf, imp, checkOpts)
                    : undefined;
                const res = program.getResolvedModule(sf, spec, mode);
                const rfn = res?.resolvedModule?.resolvedFileName;
                if (rfn) {
                  const rAbs = path.resolve(rfn);
                  if (
                    rAbs.startsWith(realRepo + path.sep) &&
                    !rAbs.includes(`${path.sep}node_modules${path.sep}`)
                  ) {
                    depsSet.add(rAbs);
                  }
                } else {
                  let matchedDeleted = false;
                  if (deletedAbsSet.size > 0 && Array.isArray(res?.failedLookupLocations)) {
                    for (const loc of res.failedLookupLocations) {
                      const locAbs = path.resolve(loc);
                      if (deletedAbsSet.has(locAbs)) {
                        depsSet.add(locAbs);
                        matchedDeleted = true;
                      }
                    }
                  }
                  const looksLocal =
                    spec.startsWith('.') ||
                    spec.startsWith('/') ||
                    spec.startsWith('#') ||
                    matchesPathAlias(spec, checkOpts.paths);
                  if (!matchedDeleted && deletedAbsSet.size > 0 && (looksLocal || checkOpts.baseUrl)) {
                    const delCand = resolveLocalModuleInRepo(spec, abs, realRepo, checkOpts, diskPlusOverlayHost);
                    if (delCand && deletedAbsSet.has(path.resolve(delCand))) {
                      depsSet.add(path.resolve(delCand));
                      matchedDeleted = true;
                    }
                  }
                  if (!matchedDeleted && (looksLocal || checkOpts.baseUrl)) {
                    hasUnresolvedLocal = true;
                  }
                }
              }
            } else {
              const scanSpec = (spec) => {
                if (!spec) return;
                specs.push(spec);
                const looksLocal =
                  spec.startsWith('.') ||
                  spec.startsWith('/') ||
                  spec.startsWith('#') ||
                  matchesPathAlias(spec, checkOpts.paths);
                if (!looksLocal && !checkOpts.baseUrl) return;
                const rAbs = resolveLocalModuleInRepo(spec, abs, realRepo, checkOpts, diskPlusOverlayHost);
                if (rAbs) depsSet.add(path.resolve(rAbs));
                else hasUnresolvedLocal = true;
              };
              for (const stmt of sf.statements) {
                if (
                  (ts.isImportDeclaration(stmt) || ts.isExportDeclaration(stmt)) &&
                  stmt.moduleSpecifier &&
                  ts.isStringLiteral(stmt.moduleSpecifier)
                ) {
                  scanSpec(stmt.moduleSpecifier.text);
                } else if (
                  ts.isImportEqualsDeclaration(stmt) &&
                  stmt.moduleReference &&
                  ts.isExternalModuleReference(stmt.moduleReference) &&
                  stmt.moduleReference.expression &&
                  ts.isStringLiteral(stmt.moduleReference.expression)
                ) {
                  scanSpec(stmt.moduleReference.expression.text);
                }
              }
              if (sf.text.includes('require(') || sf.text.includes('import(')) {
                const dynRe = /\b(?:require|import)\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
                let dm;
                while ((dm = dynRe.exec(sf.text)) !== null) {
                  scanSpec(dm[1]);
                }
              }
            }

            if (Array.isArray(sf.referencedFiles)) {
              for (const rf of sf.referencedFiles) {
                if (rf?.fileName) {
                  depsSet.add(path.resolve(path.dirname(abs), rf.fileName));
                }
              }
            }

            edgeEntry = {
              text: sf.text,
              specs,
              deps: Array.from(depsSet),
              hasUnresolvedLocal,
            };
            edgesState.entries.set(abs, edgeEntry);
          }

          for (const depAbs of edgeEntry.deps) {
            let set = reverseGraph.get(depAbs);
            if (!set) {
              set = new Set();
              reverseGraph.set(depAbs, set);
            }
            set.add(abs);
          }
        }

        const affectedAbsSet = new Set();
        const queue = [];
        const visited = new Set();
        for (const ovAbs of overlayAbsSet) {
          affectedAbsSet.add(ovAbs);
          if (!visited.has(ovAbs)) {
            visited.add(ovAbs);
            queue.push(ovAbs);
          }
        }
        for (const delAbs of deletedAbsSet) {
          if (!visited.has(delAbs)) {
            visited.add(delAbs);
            queue.push(delAbs);
          }
        }
        while (queue.length > 0) {
          const cur = queue.shift();
          const callers = reverseGraph.get(cur);
          if (!callers) continue;
          for (const callerAbs of callers) {
            if (!visited.has(callerAbs)) {
              visited.add(callerAbs);
              if (!deletedAbsSet.has(callerAbs)) {
                affectedAbsSet.add(callerAbs);
              }
              queue.push(callerAbs);
            }
          }
        }

        const baselineCached = repoBaselineDiagCache.get(realRepo);
        if (baselineCached && baselineCached.errorFileAbsSet) {
          for (const errAbs of baselineCached.errorFileAbsSet) {
            if (!deletedAbsSet.has(errAbs) && program.getSourceFile(errAbs)) {
              affectedAbsSet.add(errAbs);
            }
          }
        }

        const rawDiags = [
          ...configErrors,
          ...program.getOptionsDiagnostics(),
          ...program.getGlobalDiagnostics(),
        ];
        const wantDeclDiags = Boolean(
          (checkOpts.isolatedDeclarations || checkOpts.declaration || checkOpts.composite) &&
            typeof program.getDeclarationDiagnostics === 'function'
        );
        for (const abs of affectedAbsSet) {
          const sf = program.getSourceFile(abs);
          if (!sf) continue;
          rawDiags.push(...program.getSyntacticDiagnostics(sf));
          rawDiags.push(...program.getSemanticDiagnostics(sf));
          if (wantDeclDiags && !sf.isDeclarationFile) {
            rawDiags.push(...program.getDeclarationDiagnostics(sf));
          }
        }
        allDiags =
          typeof ts.sortAndDeduplicateDiagnostics === 'function'
            ? ts.sortAndDeduplicateDiagnostics(rawDiags)
            : rawDiags;
      }

      for (const d of allDiags) {
        if (d.category !== ts.DiagnosticCategory.Error) continue;
        const msg = `TS${d.code}: ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`;
        if (d.file) {
          const df = path.resolve(d.file.fileName);
          const line = d.file.getLineAndCharacterOfPosition(d.start || 0).line + 1;
          pushDiag(df, line, msg);
        } else {
          overlayErrors.push({ file: '<global>', line: 1, msg });
        }
      }
    } else {
      // Zero-tsconfig Vite / Vanilla ESM / JS+JSX mode:
      // 1. Run 100% of AST + JSX syntax diagnostics across all `.js`, `.jsx`, `.mjs`, `.ts`, `.tsx` files
      // 2. Run in-memory module resolution & named-export linkage verification across all repo files!
      const exportSymbolCache = new Map();
      const getExportsForAbs = (targetAbs) => {
        if (exportSymbolCache.has(targetAbs)) return exportSymbolCache.get(targetAbs);
        const targetSf = program.getSourceFile(targetAbs);
        const res = targetSf ? collectExportedSymbols(targetSf) : null;
        exportSymbolCache.set(targetAbs, res);
        return res;
      };

      const aliasRules = Object.keys(checkOpts.paths || {});
      const isAliasedSpec = (spec) =>
        aliasRules.some((pat) => {
          const star = pat.indexOf('*');
          return star >= 0 ? spec.startsWith(pat.slice(0, star)) : spec === pat;
        });

      for (const sf of program.getSourceFiles()) {
        const abs = path.resolve(sf.fileName);
        if (!abs.startsWith(realRepo + path.sep)) continue;
        if (abs.includes(`${path.sep}node_modules${path.sep}`)) continue;

        for (const d of program.getSyntacticDiagnostics(sf)) {
          if (d.category !== ts.DiagnosticCategory.Error) continue;
          const line = sf.getLineAndCharacterOfPosition(d.start || 0).line + 1;
          pushDiag(abs, line, `TS${d.code}: ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`);
        }

        for (const stmt of sf.statements) {
          if (
            (ts.isImportDeclaration(stmt) || ts.isExportDeclaration(stmt)) &&
            stmt.moduleSpecifier &&
            ts.isStringLiteral(stmt.moduleSpecifier)
          ) {
            const spec = stmt.moduleSpecifier.text;
            if (!spec.startsWith('.') && !isAliasedSpec(spec)) continue;
            if (NON_CODE_ASSET_RE.test(spec)) {
              const cleanAsset = spec.replace(/\?.*$/, '');
              if (cleanAsset.startsWith('.')) {
                const assetAbs = path.resolve(path.dirname(abs), cleanAsset);
                if (!host.fileExists(assetAbs)) {
                  const line = sf.getLineAndCharacterOfPosition(stmt.moduleSpecifier.getStart(sf)).line + 1;
                  pushDiag(abs, line, `TS2307: Cannot find asset/style module '${spec}'.`);
                }
              }
              continue;
            }

            const targetAbs = resolveLocalModuleInRepo(spec, abs, realRepo, checkOpts, host);
            if (!targetAbs) {
              const line = sf.getLineAndCharacterOfPosition(stmt.moduleSpecifier.getStart(sf)).line + 1;
              pushDiag(abs, line, `TS2307: Cannot find module '${spec}'.`);
              continue;
            }

            // Verify imported named/default bindings exist on target module (enables `discoverBlastRadius` on `.js`/`.mjs`/`.jsx`!)
            const expInfo = getExportsForAbs(targetAbs);
            if (!expInfo || expInfo.isCommonJs || expInfo.hasWildcard) continue;

            if (ts.isImportDeclaration(stmt) && stmt.importClause && !stmt.importClause.isTypeOnly) {
              const clause = stmt.importClause;
              if (clause.name && !expInfo.names.has('default')) {
                const line = sf.getLineAndCharacterOfPosition(clause.name.getStart(sf)).line + 1;
                pushDiag(
                  abs,
                  line,
                  `TS2613: Module '${spec}' has no default export (imported '${clause.name.text}').`
                );
              }
              if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
                for (const el of clause.namedBindings.elements) {
                  if (el.isTypeOnly) continue;
                  const importedSym = (el.propertyName || el.name).text;
                  if (!expInfo.names.has(importedSym)) {
                    const line = sf.getLineAndCharacterOfPosition(el.getStart(sf)).line + 1;
                    pushDiag(
                      abs,
                      line,
                      `TS2305: Module '${spec}' has no exported member '${importedSym}'.`
                    );
                  }
                }
              }
            }
          }
        }

        if (Array.isArray(sf.imports)) {
          for (const imp of sf.imports) {
            const isReqCall = Boolean(
              imp?.parent &&
                ts.isCallExpression(imp.parent) &&
                ts.isIdentifier(imp.parent.expression) &&
                imp.parent.expression.text === 'require'
            );
            if (!isReqCall) continue;
            const spec = imp.text;
            if (!spec || (!spec.startsWith('.') && !isAliasedSpec(spec))) continue;
            if (NON_CODE_ASSET_RE.test(spec)) continue;
            const line = sf.getLineAndCharacterOfPosition(imp.getStart(sf)).line + 1;
            const targetAbs = resolveLocalModuleInRepo(spec, abs, realRepo, checkOpts, host);
            if (!targetAbs) {
              pushDiag(abs, line, `TS2307: Cannot find module '${spec}'.`);
              continue;
            }
            const expInfo = getExportsForAbs(targetAbs);
            if (expInfo && !expInfo.isCommonJs && !expInfo.hasWildcard && !expInfo.names.has('default')) {
              pushDiag(
                abs,
                line,
                `TS2613: Module '${spec}' has no CommonJS or default export for require('${spec}').`
              );
            }
          }
        } else if (sf.text.includes('require(')) {
          const reqRe = /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
          let rm;
          while ((rm = reqRe.exec(sf.text)) !== null) {
            const spec = rm[1];
            if (!spec.startsWith('.') && !isAliasedSpec(spec)) continue;
            if (NON_CODE_ASSET_RE.test(spec)) continue;
            const line = sf.getLineAndCharacterOfPosition(rm.index).line + 1;
            const targetAbs = resolveLocalModuleInRepo(spec, abs, realRepo, checkOpts, host);
            if (!targetAbs) {
              pushDiag(abs, line, `TS2307: Cannot find module '${spec}'.`);
              continue;
            }
            const expInfo = getExportsForAbs(targetAbs);
            if (expInfo && !expInfo.isCommonJs && !expInfo.hasWildcard && !expInfo.names.has('default')) {
              pushDiag(
                abs,
                line,
                `TS2613: Module '${spec}' has no CommonJS or default export for require('${spec}').`
              );
            }
          }
        }
      }
    }

    if (isBaselineCheck) {
      const trackedSet = new Set(fileNames.map((f) => path.resolve(f)));
      for (const sf of program.getSourceFiles()) {
        const abs = path.resolve(sf.fileName);
        if (
          abs.startsWith(realRepo + path.sep) &&
          !abs.includes(`${path.sep}node_modules${path.sep}`) &&
          !AMBIENT_SHIM_NAMES.has(path.basename(abs))
        ) {
          trackedSet.add(abs);
        }
      }
      const trackedRepoFiles = Array.from(trackedSet).sort();
      const finalSig = computeRepoDiskSignature(realRepo, fileNames, trackedRepoFiles);
      repoBaselineDiagCache.set(realRepo, {
        sig: finalSig,
        overlay_errors: overlayErrors.map((e) => ({ ...e })),
        downstream_errors: downstreamErrors.map((e) => ({ ...e })),
        synthesized_js_mode: synthesizedJsMode,
        errorFileAbsSet,
        trackedRepoFiles,
      });
    }

    const ok = overlayErrors.length === 0 && downstreamErrors.length === 0;
    return {
      ok,
      error_code: ok ? null : SWARM_ERROR_CODES.TYPECHECK_FAILED,
      synthesized_js_mode: synthesizedJsMode,
      elapsed_ms: Math.round((performance.now() - t0) * 10) / 10,
      overlay_errors: overlayErrors,
      downstream_errors: downstreamErrors,
    };
  }

  function computeStaleDiskConflicts(repoRoot, entry) {
    const stale = [];
    if (!entry) return stale;
    for (const [rel, meta] of entry.files.entries()) {
      const abs = path.resolve(repoRoot, rel);
      const curHash = fs.existsSync(abs) && fs.statSync(abs).isFile() ? fnv1aHex(fs.readFileSync(abs, 'utf8')) : null;
      if (curHash !== meta.baseHash) {
        stale.push({ file: rel, expected_base: meta.baseHash, actual_disk: curHash });
      }
    }
    return stale;
  }

  function hasCrossTxFileConflict(entry, otherEntry, rel) {
    if (!entry || !otherEntry || !(entry.files instanceof Map) || !entry.files.has(rel)) return false;
    const entrySharded = entry.shards instanceof Map && entry.shards.has(rel);
    const otherHasFile = otherEntry.files instanceof Map && otherEntry.files.has(rel);
    const otherSharded = otherEntry.shards instanceof Map && otherEntry.shards.has(rel);
    const otherWholeClaim = otherEntry.claimedFiles instanceof Set && otherEntry.claimedFiles.has(rel);
    const otherClaimedShardSet =
      otherEntry.claimedShards instanceof Map ? otherEntry.claimedShards.get(rel) : null;
    const otherHasClaimedShards = Boolean(otherClaimedShardSet && otherClaimedShardSet.size > 0);

    if (!otherHasFile && !otherWholeClaim && !otherHasClaimedShards && !otherSharded) {
      return false;
    }

    if (entrySharded) {
      if (otherWholeClaim || (otherHasFile && !otherSharded)) {
        return true;
      }
      const b1 = entry.shards.get(rel);
      const e1 = b1?.entries || {};
      const e2 = otherSharded ? otherEntry.shards.get(rel)?.entries || {} : {};
      for (const [k, v1] of Object.entries(e1)) {
        if (v1 === undefined) continue;
        if (otherClaimedShardSet && otherClaimedShardSet.has(k)) {
          return true;
        }
        if (Object.prototype.hasOwnProperty.call(e2, k) && e2[k] !== undefined) {
          if (JSON.stringify(v1) !== JSON.stringify(e2[k])) {
            return true;
          }
        }
      }
      return false;
    }

    if (otherWholeClaim || otherHasClaimedShards || otherSharded) {
      return true;
    }
    if (otherHasFile) {
      const meta = entry.files.get(rel);
      const om = otherEntry.files.get(rel);
      return om.content !== meta.content || Boolean(om.deleted) !== Boolean(meta.deleted);
    }
    return false;
  }

  function computeCrossTxConflicts(txs, txId, entry) {
    const conflicts = [];
    const now = Date.now();
    for (const [otherId, otherEntry] of txs.entries()) {
      if (otherId === txId || !isTxLeaseActive(otherEntry, now)) continue;
      for (const rel of entry.files.keys()) {
        if (hasCrossTxFileConflict(entry, otherEntry, rel)) {
          conflicts.push({
            other_tx_id: otherId,
            tx_id: otherId,
            other_owner: otherEntry.owner || null,
            other_intent: otherEntry.intent || null,
            file: rel,
          });
        }
      }
    }
    return conflicts;
  }

  function txClaim(
    repoArg,
    txId,
    { files = [], shards = {}, owner = null, ownerPid = null, intent = null, allowSharedTx = false, leaseTtlMs = null } = {}
  ) {
    const t0 = performance.now();
    if (typeof txId !== 'string' || txId.trim().length === 0) {
      return {
        ok: false,
        error_code: SWARM_ERROR_CODES.OUTPUT_PARSE,
        stage: 'contract_validation',
        tx_id: txId ?? null,
        error: 'txClaim requires a non-empty string txId.',
        elapsed_ms: Math.round((performance.now() - t0) * 10) / 10,
      };
    }

    const rawRepo = path.resolve(repoArg);
    const repoRoot = fs.existsSync(rawRepo) ? fs.realpathSync(rawRepo) : rawRepo;

    const rawFilesList = Array.isArray(files)
      ? files
      : typeof files === 'string' && files.trim().length > 0
        ? files.split(',').map((s) => s.trim())
        : [];
    if (shards !== null && shards !== undefined && (typeof shards !== 'object' || Array.isArray(shards))) {
      return {
        ok: false,
        error_code: SWARM_ERROR_CODES.OUTPUT_PARSE,
        stage: 'contract_validation',
        tx_id: txId,
        error: 'txClaim shards must be an object mapping relative target paths to shard key arrays.',
        elapsed_ms: Math.round((performance.now() - t0) * 10) / 10,
      };
    }
    const rawShardsObj = shards && typeof shards === 'object' ? shards : {};

    const dummyFilesOverlay = {};
    for (const f of rawFilesList) {
      dummyFilesOverlay[typeof f === 'string' ? f : String(f ?? '')] = '';
    }
    const filesVal = normalizeAndValidateOverlay(repoRoot, dummyFilesOverlay);
    if (!filesVal.ok) {
      return { ...filesVal, tx_id: txId, elapsed_ms: Math.round((performance.now() - t0) * 10) / 10 };
    }

    const dummyShardsOverlay = {};
    for (const rawTarget of Object.keys(rawShardsObj)) {
      dummyShardsOverlay[rawTarget] = '';
    }
    const shardsVal = normalizeAndValidateOverlay(repoRoot, dummyShardsOverlay);
    if (!shardsVal.ok) {
      return { ...shardsVal, tx_id: txId, elapsed_ms: Math.round((performance.now() - t0) * 10) / 10 };
    }

    const normShardSets = new Map();
    for (const [rawTarget, rawKeys] of Object.entries(rawShardsObj)) {
      const targetVal = normalizeAndValidateOverlay(repoRoot, { [rawTarget]: '' });
      const normRel = Object.keys(targetVal.normalized)[0];
      if (!normRel) continue;
      const parsedKeys = Array.isArray(rawKeys)
        ? rawKeys.map((x) => String(x ?? '').trim()).filter(Boolean)
        : typeof rawKeys === 'string'
          ? rawKeys
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          : [];
      if (parsedKeys.length === 0) continue;
      if (!normShardSets.has(normRel)) normShardSets.set(normRel, new Set());
      const dst = normShardSets.get(normRel);
      for (const k of parsedKeys) dst.add(k);
    }

    const normShards = {};
    for (const rel of Array.from(normShardSets.keys()).sort()) {
      const arr = Array.from(normShardSets.get(rel)).sort();
      if (arr.length > 0) normShards[rel] = arr;
    }

    const normFiles = Object.keys(filesVal.normalized)
      .filter((rel) => !Object.prototype.hasOwnProperty.call(normShards, rel))
      .sort();

    const txs = getRepoTxs(repoRoot);
    let entry = txs.get(txId);
    const mismatch = checkOwnerLease(repoRoot, txId, entry, { owner, allowSharedTx, t0 });
    if (mismatch) return mismatch;

    const now = Date.now();
    const conflicts = [];
    for (const [otherId, otherEntry] of txs.entries()) {
      if (otherId === txId || !isTxLeaseActive(otherEntry, now)) continue;
      const age_s = Math.max(0, Math.round((now - Number(otherEntry.updatedAtMs || now)) / 1000));
      const otherWholeFiles = new Set(otherEntry.claimedFiles || []);
      for (const [oRel] of otherEntry.files.entries()) {
        if (!(otherEntry.shards instanceof Map && otherEntry.shards.has(oRel))) {
          otherWholeFiles.add(oRel);
        }
      }
      const otherShardMap = new Map();
      if (otherEntry.claimedShards instanceof Map) {
        for (const [oRel, kSet] of otherEntry.claimedShards.entries()) {
          if (!kSet || kSet.size === 0) continue;
          if (!otherShardMap.has(oRel)) otherShardMap.set(oRel, new Set());
          for (const k of kSet) otherShardMap.get(oRel).add(k);
        }
      }
      if (otherEntry.shards instanceof Map) {
        for (const [oRel, b] of otherEntry.shards.entries()) {
          const bKeys = Object.keys(b?.entries || {}).filter((k) => b.entries[k] !== undefined);
          if (bKeys.length === 0) continue;
          if (!otherShardMap.has(oRel)) otherShardMap.set(oRel, new Set());
          for (const k of bKeys) otherShardMap.get(oRel).add(k);
        }
      }

      for (const rel of normFiles) {
        const otherShardSet = otherShardMap.get(rel);
        if (otherWholeFiles.has(rel) || (otherShardSet && otherShardSet.size > 0)) {
          conflicts.push({
            file: rel,
            kind: 'whole_file',
            other_tx_id: otherId,
            other_owner: otherEntry.owner || null,
            other_intent: otherEntry.intent || null,
            conflicting_shard_keys: Array.from(otherShardSet || []).sort(),
            age_s,
          });
        }
      }

      for (const [rel, reqKeys] of Object.entries(normShards)) {
        if (otherWholeFiles.has(rel)) {
          conflicts.push({
            file: rel,
            kind: 'whole_file_vs_shard',
            other_tx_id: otherId,
            other_owner: otherEntry.owner || null,
            other_intent: otherEntry.intent || null,
            conflicting_shard_keys: reqKeys,
            age_s,
          });
        } else if (otherShardMap.has(rel)) {
          const overlap = reqKeys.filter((k) => otherShardMap.get(rel).has(k));
          if (overlap.length > 0) {
            conflicts.push({
              file: rel,
              kind: 'shard_key_overlap',
              other_tx_id: otherId,
              other_owner: otherEntry.owner || null,
              other_intent: otherEntry.intent || null,
              conflicting_shard_keys: overlap,
              age_s,
            });
          }
        }
      }
    }

    if (conflicts.length > 0) {
      const airTraffic = getAirTrafficSnapshot(repoRoot, { excludeTxId: txId, viewerOwner: owner });
      const elapsedMs = Math.round((performance.now() - t0) * 10) / 10;
      recordRepoEvent(repoRoot, 'tx.claim_conflict', {
        ok: false,
        error_code: SWARM_ERROR_CODES.CLAIM_CONFLICT,
        tx_id: txId,
        owner: owner || null,
        conflicts: conflicts.length,
        elapsed_ms: elapsedMs,
      });
      const summary = conflicts
        .slice(0, 5)
        .map((c) => {
          const who = c.other_owner ? `${c.other_tx_id} (owner: ${c.other_owner})` : c.other_tx_id;
          const keysTxt = c.conflicting_shard_keys.length > 0 ? ` [keys: ${c.conflicting_shard_keys.join(', ')}]` : '';
          return `${c.file}${keysTxt} held by '${who}' (${c.kind})`;
        })
        .join('; ');
      return {
        ok: false,
        error_code: SWARM_ERROR_CODES.CLAIM_CONFLICT,
        stage: 'air_traffic_claim',
        tx_id: txId,
        conflicts,
        active_peers: airTraffic.active_peers,
        air_traffic: airTraffic,
        error: `Air-Traffic Control claim conflict on tx '${txId}': ${summary}. Choose disjoint files or disjoint shard keys, or coordinate with the active peer transaction.`,
        elapsed_ms: elapsedMs,
      };
    }

    const wasLeaseActive = entry ? isTxLeaseActive(entry, now) : false;
    if (!entry) {
      entry = createEmptyTxEntry(now);
      txs.set(txId, entry);
    } else {
      ensureTxEntryCollections(entry);
    }
    pushTxHistorySnapshot(entry);

    for (const rel of normFiles) {
      entry.claimedFiles.add(rel);
    }
    for (const [rel, keys] of Object.entries(normShards)) {
      if (!entry.claimedShards.has(rel)) entry.claimedShards.set(rel, new Set());
      const dst = entry.claimedShards.get(rel);
      for (const k of keys) dst.add(k);
    }

    applyEntryLeaseMetadata(entry, { owner, ownerPid, intent, leaseTtlMs }, wasLeaseActive);
    entry.version += 1;
    entry.updatedAtMs = now;
    persistRepoTxs(repoRoot, txs);

    const claimedShardsOut = serializeClaimedShards(entry.claimedShards);
    const airTraffic = getAirTrafficSnapshot(repoRoot, {
      excludeTxId: txId,
      viewerOwner: owner || entry.owner || null,
    });
    const elapsedMs = Math.round((performance.now() - t0) * 10) / 10;

    recordRepoEvent(repoRoot, 'tx.claim', {
      ok: true,
      tx_id: txId,
      version: entry.version,
      owner: entry.owner,
      claimed_files: entry.claimedFiles.size,
      claimed_shard_files: Object.keys(claimedShardsOut).length,
      active_peers: airTraffic.active_peer_count,
      elapsed_ms: elapsedMs,
    });

    return {
      ok: true,
      tx_id: txId,
      version: entry.version,
      state: entry.state,
      owner: entry.owner,
      intent: entry.intent,
      claimed_files: Array.from(entry.claimedFiles).sort(),
      claimed_shards: claimedShardsOut,
      history_versions: entry.history.map((h) => h.version),
      active_peers: airTraffic.active_peers,
      air_traffic: airTraffic,
      elapsed_ms: elapsedMs,
    };
  }

  function txPut(
    repoArg,
    txId,
    overlayObj,
    check = true,
    {
      expectedVersion = null,
      owner = null,
      ownerPid = null,
      intent = null,
      allowSharedTx = false,
      leaseTtlMs = null,
      adapter = null,
    } = {}
  ) {
    const t0 = performance.now();
    const rawRepo = path.resolve(repoArg);
    const repoRoot = fs.existsSync(rawRepo) ? fs.realpathSync(rawRepo) : rawRepo;
    const val = normalizeAndValidateOverlay(repoRoot, overlayObj);
    if (!val.ok) {
      return { ...val, tx_id: txId, elapsed_ms: Math.round((performance.now() - t0) * 10) / 10 };
    }

    const txs = getRepoTxs(repoRoot);
    let entry = txs.get(txId);
    const mismatch = checkOwnerLease(repoRoot, txId, entry, { owner, allowSharedTx, t0 });
    if (mismatch) return mismatch;

    const curVer = entry ? entry.version : 0;

    if (expectedVersion !== null && expectedVersion !== undefined && curVer !== Number(expectedVersion)) {
      recordRepoEvent(repoRoot, 'tx.cas_rejected', {
        ok: false,
        error_code: SWARM_ERROR_CODES.TX_CAS_MISMATCH,
        tx_id: txId,
        expected_version: Number(expectedVersion),
        actual_version: curVer,
      });
      return {
        ok: false,
        error_code: SWARM_ERROR_CODES.TX_CAS_MISMATCH,
        stage: 'tx_cas',
        tx_id: txId,
        expected_version: Number(expectedVersion),
        actual_version: curVer,
        error: `Compare-and-swap conflict on tx '${txId}': expected version ${expectedVersion}, actual version is ${curVer}. Re-read tx state before retrying.`,
        elapsed_ms: Math.round((performance.now() - t0) * 10) / 10,
      };
    }

    const now = Date.now();
    const wasLeaseActive = entry ? isTxLeaseActive(entry, now) : false;
    if (!entry) {
      entry = createEmptyTxEntry(now);
      txs.set(txId, entry);
    } else {
      ensureTxEntryCollections(entry);
    }
    pushTxHistorySnapshot(entry);
    applyEntryLeaseMetadata(entry, { owner, ownerPid, intent, leaseTtlMs }, wasLeaseActive);
    entry.version += 1;
    entry.updatedAtMs = now;

    for (const [rel, normContent] of Object.entries(val.normalized)) {
      const abs = path.resolve(repoRoot, rel);
      const diskExists = fs.existsSync(abs) && fs.statSync(abs).isFile();
      const prevMeta = entry.files.get(rel);
      const baseHash = prevMeta ? prevMeta.baseHash : diskExists ? fnv1aHex(fs.readFileSync(abs, 'utf8')) : null;
      entry.shards.delete(rel);
      entry.claimedShards.delete(rel);

      if (normContent === null) {
        // Tombstone deletion: if file exists on disk, retain explicit tombstone so RAM host masks it as deleted!
        if (diskExists || prevMeta?.baseHash !== null) {
          entry.files.set(rel, { content: null, deleted: true, baseHash });
        } else {
          entry.files.delete(rel);
        }
      } else {
        entry.files.set(rel, { content: String(normContent), deleted: false, baseHash });
      }
    }

    const crossTxConflicts = computeCrossTxConflicts(txs, txId, entry);
    const staleDiskConflicts = computeStaleDiskConflicts(repoRoot, entry);

    const mergedOverlay = {};
    for (const [rel, meta] of entry.files.entries()) {
      mergedOverlay[rel] = meta.deleted ? null : meta.content;
    }

    let checkRes = { ok: true, overlay_errors: [], downstream_errors: [], elapsed_ms: 0 };
    if (check) {
      checkRes = checkOverlay(repoRoot, mergedOverlay, { adapter });
    }

    entry.state = checkRes.ok ? 'VERIFIED' : 'OPEN';
    persistRepoTxs(repoRoot, txs);

    const ok = checkRes.ok && crossTxConflicts.length === 0;
    const errorCode = ok ? null : !checkRes.ok ? checkRes.error_code : SWARM_ERROR_CODES.CLAIM_CONFLICT;
    const elapsedMs = Math.round((performance.now() - t0) * 10) / 10;
    recordRepoEvent(repoRoot, 'tx.put', {
      ok,
      tx_id: txId,
      version: entry.version,
      state: entry.state,
      owner: entry.owner,
      files: entry.files.size,
      cross_tx_conflicts: crossTxConflicts.length,
      stale_disk_conflicts: staleDiskConflicts.length,
      elapsed_ms: elapsedMs,
      error_code: errorCode,
    });

    return {
      ok,
      error_code: errorCode,
      tx_id: txId,
      version: entry.version,
      state: entry.state,
      owner: entry.owner,
      intent: entry.intent,
      tx_file_count: entry.files.size,
      tx_files: Array.from(entry.files.keys()).sort(),
      history_versions: entry.history.map((h) => h.version),
      typecheck_ok: checkRes.ok,
      overlay_errors: checkRes.overlay_errors,
      downstream_errors: checkRes.downstream_errors,
      cross_tx_conflicts: crossTxConflicts,
      stale_disk_conflicts: staleDiskConflicts,
      elapsed_ms: elapsedMs,
    };
  }

  function txShard(
    repoArg,
    txId,
    {
      target,
      shardKey,
      value,
      options = {},
      check = true,
      expectedVersion = null,
      owner = null,
      ownerPid = null,
      intent = null,
      allowSharedTx = false,
      leaseTtlMs = null,
      adapter = null,
    } = {}
  ) {
    const t0 = performance.now();
    const rawRepo = path.resolve(repoArg);
    const repoRoot = fs.existsSync(rawRepo) ? fs.realpathSync(rawRepo) : rawRepo;
    const rawTarget = typeof target === 'string' ? target : String(target ?? '');
    const val = normalizeAndValidateOverlay(repoRoot, { [rawTarget]: '' });
    if (!val.ok) {
      return { ...val, tx_id: txId, elapsed_ms: Math.round((performance.now() - t0) * 10) / 10 };
    }
    const rel = Object.keys(val.normalized)[0];

    if (typeof shardKey !== 'string' || shardKey.trim().length === 0) {
      return {
        ok: false,
        error_code: SWARM_ERROR_CODES.OUTPUT_PARSE,
        stage: 'contract_validation',
        tx_id: txId,
        target: rel,
        error: 'txShard requires a non-empty string shardKey.',
        elapsed_ms: Math.round((performance.now() - t0) * 10) / 10,
      };
    }

    const txs = getRepoTxs(repoRoot);
    let entry = txs.get(txId);
    const mismatch = checkOwnerLease(repoRoot, txId, entry, { owner, allowSharedTx, t0 });
    if (mismatch) return mismatch;

    const curVer = entry ? entry.version : 0;

    if (expectedVersion !== null && expectedVersion !== undefined && curVer !== Number(expectedVersion)) {
      recordRepoEvent(repoRoot, 'tx.cas_rejected', {
        ok: false,
        error_code: SWARM_ERROR_CODES.TX_CAS_MISMATCH,
        tx_id: txId,
        expected_version: Number(expectedVersion),
        actual_version: curVer,
      });
      return {
        ok: false,
        error_code: SWARM_ERROR_CODES.TX_CAS_MISMATCH,
        stage: 'tx_cas',
        tx_id: txId,
        expected_version: Number(expectedVersion),
        actual_version: curVer,
        error: `Compare-and-swap conflict on tx '${txId}': expected version ${expectedVersion}, actual version is ${curVer}. Re-read tx state before retrying.`,
        elapsed_ms: Math.round((performance.now() - t0) * 10) / 10,
      };
    }

    const rebasedShards = entry ? tryRebaseShardedEntry(repoRoot, txs, entry) : [];

    const abs = path.resolve(repoRoot, rel);
    const diskExists = fs.existsSync(abs) && fs.statSync(abs).isFile();
    const diskContent = diskExists ? fs.readFileSync(abs, 'utf8') : null;
    const prevMeta = entry ? entry.files.get(rel) : null;
    const baseHash = prevMeta ? prevMeta.baseHash : diskContent !== null ? fnv1aHex(diskContent) : null;

    const existingBucket = entry && entry.shards instanceof Map ? entry.shards.get(rel) : null;
    const initialBaseContent = existingBucket
      ? existingBucket.baseContent
      : prevMeta && !prevMeta.sharded
        ? prevMeta.deleted
          ? null
          : prevMeta.content ?? null
        : diskContent;

    const nextOptions = { ...(existingBucket?.options || {}), ...(options || {}) };
    const nextEntries = { ...(existingBucket?.entries || {}), [String(shardKey)]: value === undefined ? null : value };
    const assembled = String(
      assembleShardedContent({
        targetPath: rel,
        baseContent: initialBaseContent,
        shards: nextEntries,
        options: nextOptions,
      }) ?? ''
    );
    const assembledBytes = Buffer.byteLength(assembled, 'utf8');
    if (assembledBytes > MAX_OVERLAY_FILE_BYTES) {
      return {
        ok: false,
        error_code: SWARM_ERROR_CODES.PAYLOAD_TOO_LARGE,
        stage: 'contract_validation',
        tx_id: txId,
        target: rel,
        error: `Assembled shard target '${rel}' (${assembledBytes} bytes) exceeds per-file limit (${MAX_OVERLAY_FILE_BYTES} bytes).`,
        offending_file: rel,
        bytes: assembledBytes,
        limit_bytes: MAX_OVERLAY_FILE_BYTES,
        elapsed_ms: Math.round((performance.now() - t0) * 10) / 10,
      };
    }

    const now = Date.now();
    const wasLeaseActive = entry ? isTxLeaseActive(entry, now) : false;
    if (!entry) {
      entry = createEmptyTxEntry(now);
      txs.set(txId, entry);
    } else {
      ensureTxEntryCollections(entry);
    }
    pushTxHistorySnapshot(entry);
    applyEntryLeaseMetadata(entry, { owner, ownerPid, intent, leaseTtlMs }, wasLeaseActive);

    entry.claimedFiles.delete(rel);
    if (entry.claimedShards.has(rel)) {
      entry.claimedShards.get(rel).add(String(shardKey));
    }

    const shardBucket = {
      baseContent: initialBaseContent,
      options: nextOptions,
      entries: nextEntries,
    };
    entry.shards.set(rel, shardBucket);
    entry.files.set(rel, { content: assembled, deleted: false, baseHash, sharded: true });
    entry.version += 1;
    entry.updatedAtMs = now;

    const crossTxConflicts = computeCrossTxConflicts(txs, txId, entry);
    const staleDiskConflicts = computeStaleDiskConflicts(repoRoot, entry);

    const mergedOverlay = {};
    for (const [fRel, meta] of entry.files.entries()) {
      mergedOverlay[fRel] = meta.deleted ? null : meta.content;
    }

    let checkRes = { ok: true, overlay_errors: [], downstream_errors: [], elapsed_ms: 0 };
    if (check !== false) {
      checkRes = checkOverlay(repoRoot, mergedOverlay, { adapter });
    }

    entry.state = checkRes.ok ? 'VERIFIED' : 'OPEN';
    persistRepoTxs(repoRoot, txs);

    const shardCount = Object.keys(shardBucket.entries).filter((k) => shardBucket.entries[k] !== null).length;
    const ok = checkRes.ok && crossTxConflicts.length === 0;
    const errorCode = ok ? null : !checkRes.ok ? checkRes.error_code : SWARM_ERROR_CODES.CLAIM_CONFLICT;
    const elapsedMs = Math.round((performance.now() - t0) * 10) / 10;
    recordRepoEvent(repoRoot, 'tx.shard', {
      ok,
      tx_id: txId,
      version: entry.version,
      state: entry.state,
      owner: entry.owner,
      target: rel,
      shard_key: String(shardKey),
      shard_count: shardCount,
      files: entry.files.size,
      cross_tx_conflicts: crossTxConflicts.length,
      stale_disk_conflicts: staleDiskConflicts.length,
      rebased_shards: rebasedShards.length,
      elapsed_ms: elapsedMs,
      error_code: errorCode,
    });

    return {
      ok,
      error_code: errorCode,
      tx_id: txId,
      version: entry.version,
      state: entry.state,
      owner: entry.owner,
      intent: entry.intent,
      target: rel,
      shard_key: String(shardKey),
      shard_count: shardCount,
      assembled_content: assembled,
      rebased_shards: rebasedShards,
      tx_file_count: entry.files.size,
      tx_files: Array.from(entry.files.keys()).sort(),
      history_versions: entry.history.map((h) => h.version),
      typecheck_ok: checkRes.ok,
      overlay_errors: checkRes.overlay_errors,
      downstream_errors: checkRes.downstream_errors,
      cross_tx_conflicts: crossTxConflicts,
      stale_disk_conflicts: staleDiskConflicts,
      elapsed_ms: elapsedMs,
    };
  }

  function txRollback(
    repoArg,
    txId,
    {
      toVersion = null,
      steps = 1,
      dropFiles = [],
      dropShards = {},
      check = true,
      expectedVersion = null,
      owner = null,
      ownerPid = null,
      allowSharedTx = false,
      adapter = null,
    } = {}
  ) {
    const t0 = performance.now();
    const rawRepo = path.resolve(repoArg);
    const repoRoot = fs.existsSync(rawRepo) ? fs.realpathSync(rawRepo) : rawRepo;
    const txs = getRepoTxs(repoRoot);
    const entry = typeof txId === 'string' && txId.trim().length > 0 ? txs.get(txId) : undefined;
    if (!entry) {
      return {
        ok: false,
        error_code: SWARM_ERROR_CODES.TX_NOT_FOUND,
        stage: 'tx_lookup',
        tx_id: txId ?? null,
        error: "Transaction '" + txId + "' does not exist or was already cleared.",
        elapsed_ms: Math.round((performance.now() - t0) * 10) / 10,
      };
    }

    const mismatch = checkOwnerLease(repoRoot, txId, entry, { owner, allowSharedTx, t0 });
    if (mismatch) return mismatch;

    if (expectedVersion !== null && expectedVersion !== undefined && entry.version !== Number(expectedVersion)) {
      recordRepoEvent(repoRoot, 'tx.cas_rejected', {
        ok: false,
        error_code: SWARM_ERROR_CODES.TX_CAS_MISMATCH,
        tx_id: txId,
        expected_version: Number(expectedVersion),
        actual_version: entry.version,
      });
      return {
        ok: false,
        error_code: SWARM_ERROR_CODES.TX_CAS_MISMATCH,
        stage: 'tx_cas',
        tx_id: txId,
        expected_version: Number(expectedVersion),
        actual_version: entry.version,
        error: `Compare-and-swap conflict on tx '${txId}': expected version ${expectedVersion}, actual version is ${entry.version}. Re-read tx state before retrying.`,
        elapsed_ms: Math.round((performance.now() - t0) * 10) / 10,
      };
    }

    ensureTxEntryCollections(entry);

    const rawDropFilesList = Array.isArray(dropFiles)
      ? dropFiles
      : typeof dropFiles === 'string' && dropFiles.trim().length > 0
        ? dropFiles.split(',').map((s) => s.trim())
        : [];
    if (
      dropShards !== null &&
      dropShards !== undefined &&
      (typeof dropShards !== 'object' || Array.isArray(dropShards))
    ) {
      return {
        ok: false,
        error_code: SWARM_ERROR_CODES.OUTPUT_PARSE,
        stage: 'contract_validation',
        tx_id: txId,
        error: 'txRollback dropShards must be an object mapping relative target paths to shard key arrays.',
        elapsed_ms: Math.round((performance.now() - t0) * 10) / 10,
      };
    }

    const nonEmptyDropFiles = rawDropFilesList
      .map((f) => (typeof f === 'string' ? f.trim() : String(f ?? '').trim()))
      .filter((f) => f.length > 0);
    const dummyDropFilesOverlay = {};
    for (const f of nonEmptyDropFiles) {
      dummyDropFilesOverlay[f] = '';
    }
    const dropFilesVal = normalizeAndValidateOverlay(repoRoot, dummyDropFilesOverlay, { allowEnvFiles: true });
    if (!dropFilesVal.ok) {
      return { ...dropFilesVal, tx_id: txId, elapsed_ms: Math.round((performance.now() - t0) * 10) / 10 };
    }
    const normDropFiles = Object.keys(dropFilesVal.normalized).sort();

    const rawDropShardsObj = dropShards && typeof dropShards === 'object' ? dropShards : {};
    const dummyDropShardsOverlay = {};
    for (const rawTarget of Object.keys(rawDropShardsObj)) {
      if (typeof rawTarget === 'string' && rawTarget.trim().length > 0) {
        dummyDropShardsOverlay[rawTarget.trim()] = '';
      } else {
        dummyDropShardsOverlay[String(rawTarget ?? '')] = '';
      }
    }
    const dropShardsVal = normalizeAndValidateOverlay(repoRoot, dummyDropShardsOverlay, { allowEnvFiles: true });
    if (!dropShardsVal.ok) {
      return { ...dropShardsVal, tx_id: txId, elapsed_ms: Math.round((performance.now() - t0) * 10) / 10 };
    }

    const normDropShardSets = new Map();
    for (const [rawTarget, rawKeys] of Object.entries(rawDropShardsObj)) {
      const targetVal = normalizeAndValidateOverlay(repoRoot, { [rawTarget]: '' }, { allowEnvFiles: true });
      const normRel = Object.keys(targetVal.normalized)[0];
      if (!normRel) continue;
      const parsedKeys = Array.isArray(rawKeys)
        ? rawKeys.map((x) => String(x ?? '').trim()).filter(Boolean)
        : typeof rawKeys === 'string'
          ? rawKeys
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          : [];
      if (parsedKeys.length === 0) continue;
      if (!normDropShardSets.has(normRel)) normDropShardSets.set(normRel, new Set());
      const dst = normDropShardSets.get(normRel);
      for (const k of parsedKeys) dst.add(k);
    }
    const normDropShards = {};
    for (const rel of Array.from(normDropShardSets.keys()).sort()) {
      const arr = Array.from(normDropShardSets.get(rel));
      if (arr.length > 0) normDropShards[rel] = arr;
    }

    const prevVer = entry.version;
    const evictedFiles = [];
    const evictedShards = {};
    let restoredFromVersion = null;
    const now = Date.now();
    const wasLeaseActive = isTxLeaseActive(entry, now);

    if (normDropFiles.length > 0 || Object.keys(normDropShards).length > 0) {
      pushTxHistorySnapshot(entry);
      for (const rel of normDropFiles) {
        if (
          entry.files.has(rel) ||
          entry.shards.has(rel) ||
          entry.claimedFiles.has(rel) ||
          entry.claimedShards.has(rel)
        ) {
          evictedFiles.push(rel);
        }
        entry.files.delete(rel);
        entry.shards.delete(rel);
        entry.claimedFiles.delete(rel);
        entry.claimedShards.delete(rel);
      }

      for (const [rel, keys] of Object.entries(normDropShards)) {
        const removedSet = new Set();
        if (entry.claimedShards.has(rel)) {
          const cSet = entry.claimedShards.get(rel);
          for (const k of keys) {
            if (cSet.delete(k)) removedSet.add(k);
          }
          if (cSet.size === 0) entry.claimedShards.delete(rel);
        }
        if (entry.shards.has(rel)) {
          const bucket = entry.shards.get(rel);
          const nextEntries = { ...(bucket.entries || {}) };
          for (const k of keys) {
            if (Object.prototype.hasOwnProperty.call(nextEntries, k)) {
              delete nextEntries[k];
              removedSet.add(k);
            }
          }
          const remKeys = Object.keys(nextEntries).filter((k) => nextEntries[k] !== undefined);
          if (remKeys.length === 0) {
            entry.shards.delete(rel);
            entry.files.delete(rel);
          } else {
            const assembled = String(
              assembleShardedContent({
                targetPath: rel,
                baseContent: bucket.baseContent,
                shards: nextEntries,
                options: bucket.options || {},
              }) ?? ''
            );
            bucket.entries = nextEntries;
            entry.files.set(rel, {
              ...(entry.files.get(rel) || {}),
              content: assembled,
              deleted: false,
              sharded: true,
            });
          }
        }
        if (removedSet.size > 0) {
          evictedShards[rel] = Array.from(removedSet);
        }
      }

      applyEntryLeaseMetadata(entry, { owner, ownerPid }, wasLeaseActive);
      entry.version += 1;
      entry.updatedAtMs = now;
      restoredFromVersion = null;
    } else {
      const hist = Array.isArray(entry.history) ? entry.history : [];
      if (toVersion !== null && toVersion !== undefined) {
        const targetV = Number(toVersion);
        if (targetV === entry.version) {
          restoredFromVersion = targetV;
        } else if (targetV === 0) {
          entry.files = new Map();
          entry.shards = new Map();
          entry.claimedFiles = new Set();
          entry.claimedShards = new Map();
          entry.history = [];
          restoredFromVersion = 0;
          applyEntryLeaseMetadata(entry, { owner, ownerPid }, wasLeaseActive);
          entry.version += 1;
          entry.updatedAtMs = now;
        } else {
          let idx = -1;
          for (let i = hist.length - 1; i >= 0; i--) {
            if (hist[i].version === targetV) {
              idx = i;
              break;
            }
          }
          if (idx < 0) {
            const avail = [0, ...hist.map((h) => h.version)];
            return {
              ok: false,
              error_code: SWARM_ERROR_CODES.UNDO_NOT_FOUND,
              stage: 'tx_rollback',
              tx_id: txId,
              requested_version: targetV,
              current_version: entry.version,
              available_versions: avail,
              error:
                'Checkpoint version ' +
                targetV +
                " is not in tx '" +
                txId +
                "' history (available: " +
                avail.join(', ') +
                ').',
              elapsed_ms: Math.round((performance.now() - t0) * 10) / 10,
            };
          }
          const snap = hist[idx];
          restoreTxEntryFromSnapshot(entry, snap);
          entry.history = hist.slice(0, idx);
          restoredFromVersion = snap.version;
          applyEntryLeaseMetadata(entry, { owner, ownerPid }, wasLeaseActive);
          entry.version += 1;
          entry.updatedAtMs = now;
        }
      } else {
        const nSteps = Math.max(1, Number(steps) || 1);
        const hasCurrentCartState =
          entry.files.size > 0 ||
          entry.shards.size > 0 ||
          entry.claimedFiles.size > 0 ||
          entry.claimedShards.size > 0;
        const canReachInitialEmpty = hist.length > 0 || (entry.version > 0 && hasCurrentCartState);
        if (hist.length >= nSteps) {
          const idx = hist.length - nSteps;
          const snap = hist[idx];
          restoreTxEntryFromSnapshot(entry, snap);
          entry.history = hist.slice(0, idx);
          restoredFromVersion = snap.version;
          applyEntryLeaseMetadata(entry, { owner, ownerPid }, wasLeaseActive);
          entry.version += 1;
          entry.updatedAtMs = now;
        } else if (entry.version > 0 && canReachInitialEmpty && nSteps === hist.length + 1) {
          entry.files = new Map();
          entry.shards = new Map();
          entry.claimedFiles = new Set();
          entry.claimedShards = new Map();
          entry.history = [];
          restoredFromVersion = 0;
          applyEntryLeaseMetadata(entry, { owner, ownerPid }, wasLeaseActive);
          entry.version += 1;
          entry.updatedAtMs = now;
        } else {
          const avail = [0, ...hist.map((h) => h.version)];
          const availSteps = hist.length + (canReachInitialEmpty ? 1 : 0);
          return {
            ok: false,
            error_code: SWARM_ERROR_CODES.UNDO_NOT_FOUND,
            stage: 'tx_rollback',
            tx_id: txId,
            current_version: entry.version,
            available_versions: avail,
            error:
              'Cannot roll back ' +
              nSteps +
              " step(s) on tx '" +
              txId +
              "' (only " +
              availSteps +
              ' step(s) available).',
            elapsed_ms: Math.round((performance.now() - t0) * 10) / 10,
          };
        }
      }
    }

    const crossTxConflicts = computeCrossTxConflicts(txs, txId, entry);
    const staleDiskConflicts = computeStaleDiskConflicts(repoRoot, entry);

    const mergedOverlay = {};
    for (const [rel, meta] of entry.files.entries()) {
      mergedOverlay[rel] = meta.deleted ? null : meta.content;
    }

    let checkRes = { ok: true, overlay_errors: [], downstream_errors: [], elapsed_ms: 0 };
    if (check !== false && entry.files.size > 0) {
      checkRes = checkOverlay(repoRoot, mergedOverlay, { adapter });
    }

    entry.state = entry.files.size === 0 ? 'OPEN' : checkRes.ok ? 'VERIFIED' : 'OPEN';
    persistRepoTxs(repoRoot, txs);

    const ok = checkRes.ok && crossTxConflicts.length === 0;
    const errorCode = ok
      ? null
      : !checkRes.ok
        ? checkRes.error_code || SWARM_ERROR_CODES.TYPECHECK_FAILED
        : SWARM_ERROR_CODES.CLAIM_CONFLICT;
    const elapsedMs = Math.round((performance.now() - t0) * 10) / 10;
    recordRepoEvent(repoRoot, 'tx.rollback', {
      ok,
      tx_id: txId,
      previous_version: prevVer,
      version: entry.version,
      restored_from_version: restoredFromVersion,
      state: entry.state,
      owner: entry.owner,
      dropped_files: evictedFiles.length,
      dropped_shard_files: Object.keys(evictedShards).length,
      files: entry.files.size,
      cross_tx_conflicts: crossTxConflicts.length,
      stale_disk_conflicts: staleDiskConflicts.length,
      elapsed_ms: elapsedMs,
      error_code: errorCode,
    });

    return {
      ok,
      error_code: errorCode,
      mode: 'ram_tx_rollback',
      tx_id: txId,
      previous_version: prevVer,
      version: entry.version,
      restored_from_version: restoredFromVersion,
      state: entry.state,
      owner: entry.owner,
      intent: entry.intent,
      dropped_files: evictedFiles,
      dropped_shards: evictedShards,
      tx_file_count: entry.files.size,
      tx_files: Array.from(entry.files.keys()).sort(),
      history_versions: entry.history.map((h) => h.version),
      typecheck_ok: checkRes.ok,
      overlay_errors: checkRes.overlay_errors,
      downstream_errors: checkRes.downstream_errors,
      cross_tx_conflicts: crossTxConflicts,
      stale_disk_conflicts: staleDiskConflicts,
      elapsed_ms: elapsedMs,
    };
  }

  function txGet(repoArg, txId) {
    const rawRepo = path.resolve(repoArg);
    const repoRoot = fs.existsSync(rawRepo) ? fs.realpathSync(rawRepo) : rawRepo;
    const txs = getRepoTxs(repoRoot);
    const entry = txs.get(txId);
    const rebasedShards = entry ? tryRebaseShardedEntry(repoRoot, txs, entry) : [];
    const overlay = {};
    const shards = {};
    if (entry) {
      for (const [rel, meta] of entry.files.entries()) {
        overlay[rel] = meta.deleted ? null : meta.content;
      }
      if (entry.shards instanceof Map) {
        for (const [rel, bucket] of entry.shards.entries()) {
          shards[rel] = {
            options: bucket.options || {},
            shard_keys: Object.keys(bucket.entries || {})
              .filter((k) => bucket.entries[k] !== null)
              .sort(),
            entries: bucket.entries || {},
          };
        }
      }
    }
    return {
      ok: true,
      tx_id: txId,
      exists: Boolean(entry),
      version: entry ? entry.version : 0,
      state: entry ? entry.state : null,
      owner: entry ? entry.owner || null : null,
      owner_pid: entry ? entry.ownerPid || null : null,
      intent: entry ? entry.intent || null : null,
      lease_active: entry ? isTxLeaseActive(entry) : false,
      claimed_files: entry ? Array.from(entry.claimedFiles || []).sort() : [],
      claimed_shards: entry ? serializeClaimedShards(entry.claimedShards) : {},
      history_versions: entry && Array.isArray(entry.history) ? entry.history.map((h) => h.version) : [],
      rebased_shards: rebasedShards,
      overlay,
      shards,
      stale_disk_conflicts: computeStaleDiskConflicts(repoRoot, entry),
    };
  }

  function txList(repoArg, { viewerOwner = null } = {}) {
    const rawRepo = path.resolve(repoArg);
    const repoRoot = fs.existsSync(rawRepo) ? fs.realpathSync(rawRepo) : rawRepo;
    const now = Date.now();
    const out = [];
    for (const [id, entry] of getRepoTxs(repoRoot).entries()) {
      out.push(summarizeTxEntry(id, entry, now));
    }
    return {
      ok: true,
      transactions: out,
      air_traffic: getAirTrafficSnapshot(repoRoot, { viewerOwner }),
    };
  }

  function txClear(repoArg, txId = null, { owner = null, forceAll = false, respectActiveOwners = false } = {}) {
    const t0 = performance.now();
    const rawRepo = path.resolve(repoArg);
    const repoRoot = fs.existsSync(rawRepo) ? fs.realpathSync(rawRepo) : rawRepo;
    const txs = getRepoTxs(repoRoot);
    if (txId) {
      const existing = txs.get(txId);
      if (!forceAll) {
        const mismatch = checkOwnerLease(repoRoot, txId, existing, { owner, allowSharedTx: false, t0 });
        if (mismatch) return mismatch;
      }
      const existed = txs.delete(txId);
      persistRepoTxs(repoRoot, txs);
      const preserved = Array.from(txs.keys()).sort();
      recordRepoEvent(repoRoot, 'tx.clear', {
        ok: true,
        cleared: txId,
        cleared_count: existed ? 1 : 0,
        preserved_peers: preserved.length,
        remaining: txs.size,
      });
      return {
        ok: true,
        cleared: txId,
        cleared_tx_ids: existed ? [txId] : [],
        preserved_peer_tx_ids: preserved,
        remaining: txs.size,
      };
    }

    const clearedIds = [];
    const preservedIds = [];
    let clearedLabel = 'all';
    const now = Date.now();

    if (forceAll || (!owner && !respectActiveOwners)) {
      for (const k of txs.keys()) clearedIds.push(k);
      txs.clear();
      clearedLabel = 'all';
    } else if (owner) {
      for (const [id, entry] of Array.from(txs.entries())) {
        if (entry.owner === owner || !isTxLeaseActive(entry, now)) {
          txs.delete(id);
          clearedIds.push(id);
        } else {
          preservedIds.push(id);
        }
      }
      clearedLabel = 'owner';
    } else {
      for (const [id, entry] of Array.from(txs.entries())) {
        if (!entry.owner || !isTxLeaseActive(entry, now)) {
          txs.delete(id);
          clearedIds.push(id);
        } else {
          preservedIds.push(id);
        }
      }
      clearedLabel = 'unowned';
    }

    persistRepoTxs(repoRoot, txs);
    recordRepoEvent(repoRoot, 'tx.clear', {
      ok: true,
      cleared: clearedLabel,
      cleared_count: clearedIds.length,
      preserved_peers: preservedIds.length,
      remaining: txs.size,
    });
    return {
      ok: true,
      cleared: clearedLabel,
      cleared_tx_ids: clearedIds.sort(),
      preserved_peer_tx_ids: preservedIds.sort(),
      remaining: txs.size,
    };
  }

  function txCompose(repoArg, txIds = null, { adapter = null } = {}) {
    void adapter;
    const t0 = performance.now();
    const rawRepo = path.resolve(repoArg);
    const repoRoot = fs.existsSync(rawRepo) ? fs.realpathSync(rawRepo) : rawRepo;
    const txs = getRepoTxs(repoRoot);
    const ids = Array.isArray(txIds) && txIds.length > 0 ? Array.from(new Set(txIds)) : Array.from(txs.keys());

    const byFile = new Map();
    const fileSources = {};
    const shardSources = {};
    const subTxs = {};
    for (const id of ids) {
      const entry = txs.get(id);
      if (!entry) continue;
      subTxs[id] = {
        exclusive_files: [],
        shared_identical_files: [],
        shards: {},
      };
      tryRebaseShardedEntry(repoRoot, txs, entry);
      for (const [rel, meta] of entry.files.entries()) {
        if (!byFile.has(rel)) byFile.set(rel, []);
        byFile.get(rel).push({
          tx_id: id,
          content: meta.deleted ? null : meta.content,
          deleted: Boolean(meta.deleted),
          baseHash: meta.baseHash,
        });
      }
    }

    const disjointOverlay = {};
    const overlappingFiles = [];
    for (const [rel, list] of Array.from(byFile.entries()).sort((a, b) => a[0].localeCompare(b[0]))) {
      const allSharded = list.every((item) => !item.deleted && txs.get(item.tx_id)?.shards?.has(rel));
      if (allSharded) {
        const seenShardVals = new Map();
        const mergedEntries = {};
        const byTxShards = {};
        let mergedOptions = {};
        let resolvedBase = null;
        let hasShardKeyConflict = false;

        for (const item of list) {
          const bucket = txs.get(item.tx_id).shards.get(rel);
          if (resolvedBase === null && bucket.baseContent !== null && bucket.baseContent !== undefined) {
            resolvedBase = bucket.baseContent;
          }
          const bOpts = bucket.options && typeof bucket.options === 'object' ? clonePlainObject(bucket.options) : {};
          const bEntries = bucket.entries && typeof bucket.entries === 'object' ? clonePlainObject(bucket.entries) : {};
          mergedOptions = { ...mergedOptions, ...bOpts };
          byTxShards[item.tx_id] = bEntries;
          for (const [sKey, sVal] of Object.entries(bEntries)) {
            const serialized = JSON.stringify(sVal);
            if (seenShardVals.has(sKey) && seenShardVals.get(sKey) !== serialized) {
              hasShardKeyConflict = true;
              break;
            }
            seenShardVals.set(sKey, serialized);
            mergedEntries[sKey] = sVal;
          }
          if (hasShardKeyConflict) break;
        }

        if (!hasShardKeyConflict) {
          disjointOverlay[rel] =
            list.length === 1
              ? list[0].content
              : String(
                  assembleShardedContent({
                    targetPath: rel,
                    baseContent: resolvedBase,
                    shards: mergedEntries,
                    options: mergedOptions,
                  }) ?? ''
                );
          const contribIds = list.map((x) => x.tx_id);
          fileSources[rel] = contribIds;
          shardSources[rel] = {
            options: mergedOptions,
            entries: mergedEntries,
            by_tx: byTxShards,
          };
          for (const item of list) {
            const bucket = txs.get(item.tx_id).shards.get(rel);
            if (subTxs[item.tx_id]) {
              subTxs[item.tx_id].shards[rel] = {
                options: bucket.options && typeof bucket.options === 'object' ? clonePlainObject(bucket.options) : {},
                entries: bucket.entries && typeof bucket.entries === 'object' ? clonePlainObject(bucket.entries) : {},
              };
            }
          }
          continue;
        }
      }

      const distinctPayloads = new Set(list.map((x) => (x.deleted ? '__TOMBSTONE__' : x.content)));
      if (list.length === 1 || distinctPayloads.size === 1) {
        disjointOverlay[rel] = list[0].deleted ? null : list[0].content;
        const contribIds = list.map((x) => x.tx_id);
        fileSources[rel] = contribIds;
        if (contribIds.length === 1) {
          if (subTxs[contribIds[0]]) subTxs[contribIds[0]].exclusive_files.push(rel);
        } else {
          for (const id of contribIds) {
            if (subTxs[id]) subTxs[id].shared_identical_files.push(rel);
          }
        }
        continue;
      }

      const abs = path.resolve(repoRoot, rel);
      const baseContent = fs.existsSync(abs) && fs.statSync(abs).isFile() ? fs.readFileSync(abs, 'utf8') : null;
      const variants = {};
      for (const item of list) variants[item.tx_id] = item.deleted ? null : item.content;
      overlappingFiles.push({
        path: rel,
        tx_ids: list.map((x) => x.tx_id),
        base_content: baseContent,
        variants,
      });
    }

    const elapsedMs = Math.round((performance.now() - t0) * 10) / 10;
    recordRepoEvent(repoRoot, 'tx.compose', {
      ok: true,
      tx_count: ids.length,
      disjoint_files: Object.keys(disjointOverlay).length,
      overlapping_files: overlappingFiles.length,
      elapsed_ms: elapsedMs,
    });

    return {
      ok: true,
      tx_ids: ids,
      disjoint_overlay: disjointOverlay,
      overlapping_files: overlappingFiles,
      can_auto_merge_all: overlappingFiles.length === 0,
      provenance: {
        tx_ids: ids,
        file_sources: fileSources,
        shard_sources: shardSources,
        sub_txs: subTxs,
      },
      elapsed_ms: elapsedMs,
    };
  }

  return { indexRepo, checkOverlay, txClaim, txPut, txShard, txRollback, txGet, txList, txClear, txCompose };
}

function isDaemonPidAlive(sockPath) {
  try {
    const pidFile = daemonMetaPathFor(sockPath, '.pid');
    if (!isWindowsNamedPipe(sockPath) && !fs.existsSync(sockPath)) return false;
    if (!fs.existsSync(pidFile)) return false;
    const raw = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
    const pid = Number(raw?.pid);
    if (!Number.isInteger(pid) || pid <= 0) return false;
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function startDaemonServer(realTsLib, sockPath) {
  if (isDaemonPidAlive(sockPath)) {
    return null;
  }
  const engine = createRepoDaemonEngine(realTsLib);
  if (!isWindowsNamedPipe(sockPath)) {
    try {
      fs.unlinkSync(sockPath);
    } catch {}
  }

  let idleTimer = null;
  let inFlightCount = 0;
  const server = net.createServer((conn) => {
    resetIdle();
    let buf = '';
    const safeWrite = (text) => {
      if (!conn.destroyed && conn.writable) {
        try {
          conn.write(text);
        } catch {}
      }
    };
    conn.on('error', () => {});
    conn.setEncoding('utf8');
    conn.on('data', (chunk) => {
      buf += chunk;
      if (Buffer.byteLength(buf, 'utf8') > MAX_RPC_FRAME_BYTES) {
        buf = '';
        safeWrite(
          JSON.stringify({
            ok: false,
            error_code: SWARM_ERROR_CODES.PAYLOAD_TOO_LARGE,
            error: `Daemon RPC frame exceeds ${MAX_RPC_FRAME_BYTES} byte limit.`,
          }) + '\n'
        );
        return;
      }
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        inFlightCount += 1;
        resetIdle();
        let resp;
        try {
          const req = JSON.parse(line);
          if (req.op === 'ping') resp = { ok: true, pong: true, pid: process.pid };
          else if (req.op === 'index') resp = engine.indexRepo(req.repo, { adapter: req.adapter || null });
          else if (req.op === 'check_overlay')
            resp = engine.checkOverlay(req.repo, req.overlay || {}, { adapter: req.adapter || null });
          else if (req.op === 'tx_claim')
            resp = engine.txClaim(req.repo, req.tx_id, {
              files: req.files || [],
              shards: req.shards || {},
              owner: req.owner ?? null,
              ownerPid: req.owner_pid ?? req.ownerPid ?? null,
              intent: req.intent ?? null,
              allowSharedTx: Boolean(req.allow_shared_tx ?? req.allowSharedTx ?? false),
              leaseTtlMs: req.lease_ttl_ms ?? req.leaseTtlMs ?? null,
            });
          else if (req.op === 'tx_put')
            resp = engine.txPut(req.repo, req.tx_id, req.overlay || {}, req.check !== false, {
              expectedVersion: req.expected_version ?? req.expectedVersion ?? null,
              owner: req.owner ?? null,
              ownerPid: req.owner_pid ?? req.ownerPid ?? null,
              intent: req.intent ?? null,
              allowSharedTx: Boolean(req.allow_shared_tx ?? req.allowSharedTx ?? false),
              leaseTtlMs: req.lease_ttl_ms ?? req.leaseTtlMs ?? null,
              adapter: req.adapter || null,
            });
          else if (req.op === 'tx_shard')
            resp = engine.txShard(req.repo, req.tx_id, {
              target: req.target,
              shardKey: req.shard_key ?? req.shardKey,
              value: req.value,
              options: req.options || {},
              check: req.check !== false,
              expectedVersion: req.expected_version ?? req.expectedVersion ?? null,
              owner: req.owner ?? null,
              ownerPid: req.owner_pid ?? req.ownerPid ?? null,
              intent: req.intent ?? null,
              allowSharedTx: Boolean(req.allow_shared_tx ?? req.allowSharedTx ?? false),
              leaseTtlMs: req.lease_ttl_ms ?? req.leaseTtlMs ?? null,
              adapter: req.adapter || null,
            });
          else if (req.op === 'tx_rollback')
            resp = engine.txRollback(req.repo, req.tx_id, {
              toVersion: req.to_version ?? req.toVersion ?? null,
              steps: req.steps ?? 1,
              dropFiles: req.drop_files ?? req.dropFiles ?? [],
              dropShards: req.drop_shards ?? req.dropShards ?? {},
              check: req.check !== false,
              expectedVersion: req.expected_version ?? req.expectedVersion ?? null,
              owner: req.owner ?? null,
              ownerPid: req.owner_pid ?? req.ownerPid ?? null,
              allowSharedTx: Boolean(req.allow_shared_tx ?? req.allowSharedTx ?? false),
              adapter: req.adapter || null,
            });
          else if (req.op === 'tx_get') resp = engine.txGet(req.repo, req.tx_id);
          else if (req.op === 'tx_list')
            resp = engine.txList(req.repo, {
              viewerOwner: req.viewer_owner ?? req.viewerOwner ?? req.owner ?? null,
            });
          else if (req.op === 'tx_clear')
            resp = engine.txClear(req.repo, req.tx_id || null, {
              owner: req.owner ?? null,
              forceAll: Boolean(req.force_all ?? req.forceAll ?? false),
              respectActiveOwners: Boolean(req.respect_active_owners ?? req.respectActiveOwners ?? false),
            });
          else if (req.op === 'tx_compose')
            resp = engine.txCompose(req.repo, req.tx_ids || null, { adapter: req.adapter || null });
          else resp = { ok: false, error: `unknown op: ${req.op}` };
        } catch (err) {
          resp = { ok: false, error: String(err && err.message ? err.message : err) };
        } finally {
          inFlightCount = Math.max(0, inFlightCount - 1);
          resetIdle();
        }
        safeWrite(JSON.stringify(resp) + '\n');
      }
    });
  });

  function shutdown(force = false) {
    if (!force && inFlightCount > 0) {
      resetIdle();
      return;
    }
    if (idleTimer) clearTimeout(idleTimer);
    try {
      const pidFile = daemonMetaPathFor(sockPath, '.pid');
      if (fs.existsSync(pidFile)) {
        const raw = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
        if (Number(raw?.pid) === process.pid) {
          fs.unlinkSync(pidFile);
          if (!isWindowsNamedPipe(sockPath)) fs.unlinkSync(sockPath);
        }
      } else if (!isWindowsNamedPipe(sockPath)) {
        fs.unlinkSync(sockPath);
      }
    } catch {}
    try {
      server.close();
    } catch {}
    process.exit(0);
  }

  process.once('SIGTERM', () => shutdown(true));
  process.once('SIGINT', () => shutdown(true));

  function resetIdle() {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => shutdown(false), IDLE_MS);
    if (idleTimer.unref) idleTimer.unref();
  }

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(sockPath, resolve);
  });
  try {
    fs.writeFileSync(
      daemonMetaPathFor(sockPath, '.pid'),
      JSON.stringify({ pid: process.pid, started_at: Date.now() }),
      'utf8'
    );
  } catch {}
  resetIdle();
  return server;
}

function sendRpcOnce(sockPath, payload, timeoutMs = 180_000) {
  return new Promise((resolve, reject) => {
    const client = net.createConnection(sockPath);
    let buf = '';
    let settled = false;
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(val);
    };
    const timer = setTimeout(() => {
      client.destroy();
      const err = new Error('swarm-repo daemon RPC timeout');
      err.code = 'ETIMEDOUT';
      finish(reject, err);
    }, timeoutMs);

    client.setEncoding('utf8');
    client.on('connect', () => {
      client.write(JSON.stringify(payload) + '\n');
    });
    client.on('data', (chunk) => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl !== -1) {
        const line = buf.slice(0, nl);
        client.end();
        try {
          finish(resolve, JSON.parse(line));
        } catch (e) {
          finish(reject, e);
        }
      }
    });
    client.on('error', (err) => {
      finish(reject, err);
    });
    client.on('close', () => {
      if (!settled) {
        const err = new Error('swarm-repo daemon closed socket before sending response');
        err.code = 'ECONNRESET';
        finish(reject, err);
      }
    });
  });
}

export async function ensureDaemonRunning(repoRoot) {
  const realTsLib = resolveTsLib(repoRoot);
  const sockPath = socketPathFor(realTsLib);
  if (isDaemonPidAlive(sockPath)) return sockPath;
  try {
    const pong = await sendRpcOnce(sockPath, { op: 'ping' }, 1200);
    if (pong && pong.ok) return sockPath;
  } catch {}

  // Serialize cold daemon spawns across 20+ simultaneous MCP/CLI processes via atomic PID lockfile
  return withFileLock(
    daemonMetaPathFor(sockPath, '.spawn.lock'),
    async () => {
      if (isDaemonPidAlive(sockPath)) return sockPath;
      try {
        const pong = await sendRpcOnce(sockPath, { op: 'ping' }, 1200);
        if (pong && pong.ok) return sockPath;
      } catch {}

      const child = spawn(process.execPath, [SELF_PATH, '--daemon', realTsLib, sockPath], {
        detached: true,
        stdio: 'ignore',
      });
      child.unref();

      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 40));
        if (isDaemonPidAlive(sockPath)) return sockPath;
        try {
          const pong = await sendRpcOnce(sockPath, { op: 'ping' }, 800);
          if (pong && pong.ok) return sockPath;
        } catch {}
      }
      throw new Error(`Failed to start swarm-repo daemon at ${sockPath}`);
    },
    { timeoutMs: 25_000, staleMs: 45_000, label: 'daemon-spawn' }
  );
}

const TRANSIENT_RPC_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'ENOENT', 'EPIPE']);

export async function rpcDaemon(repoRoot, payload) {
  const absRepo = path.resolve(repoRoot);
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const sockPath = await ensureDaemonRunning(absRepo);
      return await sendRpcOnce(sockPath, { ...payload, repo: absRepo });
    } catch (err) {
      lastErr = err;
      if (!err || !TRANSIENT_RPC_CODES.has(err.code) || attempt === 2) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 20 * (attempt + 1)));
    }
  }
  throw lastErr;
}

async function cliMain() {
  const argv = process.argv.slice(2);
  if (argv[0] === '--daemon') {
    await startDaemonServer(argv[1], argv[2]);
    return;
  }
  if (argv.length >= 2) {
    const op = argv[0];
    const repo = path.resolve(argv[1]);
    if (op === 'index') {
      process.stdout.write(JSON.stringify(await rpcDaemon(repo, { op: 'index' })) + '\n');
    } else if (op === 'check') {
      const ov = argv[2] ? JSON.parse(fs.readFileSync(argv[2], 'utf8')) : {};
      process.stdout.write(JSON.stringify(await rpcDaemon(repo, { op: 'check_overlay', overlay: ov })) + '\n');
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF_PATH) {
  cliMain().catch((err) => {
    process.stderr.write(String(err && err.stack ? err.stack : err) + '\n');
    process.exit(1);
  });
}
