// Pure-Node zero-worktree TypeScript, JavaScript/JSX (Vite, Next.js & Vanilla ESM), and Python repository engine (`swarm-repo` v1.7.4).
// Provides 1-hop AST `.d.ts` / Python signature neighborhood slicing, compiler blast-radius discovery,
// Vitest / Jest / `node:test` / custom `scripts.test` / `pytest` / `unittest` auto-detected FICLONE copy-on-write staging
// (with `fs.cpSync` build-output copy-seeding, framework generated tsconfig/.d.ts seeding, and pre-test stage builds),
// `tx_id` RAM sessions + Air-Traffic Control Tower claims + lock-free sub-file keyed shards (`txShard`) + RAM checkpoint rollback (`txRollback`),
// opt-in URL liveness verification, single-pass failure attribution, serializable promotion, surgical `undo`, and `doctor` preflight diagnostics.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { detectProjectStack, extractViteConfigPaths, normalizeAdapterOverride } from './adapters.mjs';
import { SWARM_ERROR_CODES, isDeleteTombstone, normalizeAndValidateOverlay, withFileLock } from './contracts.mjs';
import { resolveTsLib, rpcDaemon } from './daemon.mjs';
import {
  commitOverlayWithWal,
  getRepoRuntimeDir,
  listWalReceipts,
  readRepoEvents,
  reapOrphanStagingDirs,
  recordRepoEvent,
  undoWalCommit,
} from './observability.mjs';
import {
  detectPythonTestRunner,
  discoverPythonTestFiles,
  extractFailedPythonTestFiles,
  extractPythonImports,
  findPythonExecutable,
  isPythonTestPath,
  runPythonTestsInStage,
} from './python_adapter.mjs';
import { assembleShardedContent, verifyOverlayUrls } from './shards.mjs';

const SELF_DIR = path.dirname(fileURLToPath(import.meta.url));
const TS_LOADER_PATH = path.join(SELF_DIR, 'ts_loader.mjs');
const TS_LOADER_URL = pathToFileURL(TS_LOADER_PATH).href;
const EXPORT_SYM_RE = /\bexport\s+(?:declare\s+)?(?:async\s+)?(?:function|interface|type|const|class|let|enum)\s+([A-Za-z_]\w*)/g;
const PY_EXPORT_SYM_RE = /^(?:async\s+def|def|class)\s+([A-Za-z_]\w*)|^([A-Za-z_][A-Za-z0-9_]*)\s*(?::|=)/gm;
const TEST_FILE_RE = /\.(test|spec)\.(tsx|jsx|mts|cts|mjs|cjs|ts|js)$/i;
const CONTRACT_PATH_RE = /(?:contract|\/types\/|types\.|schema|model|const|config|interface|shared|\/index\.|\/__init__\.py$)/i;

export const STAGE_SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'out',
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
  '.venv',
  'venv',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.tox',
  'htmlcov',
]);

const TEST_DISCOVERY_SKIP_DIRS = new Set([
  ...STAGE_SKIP_DIRS,
  'scripts',
  'benchmarks',
  'bench',
  'examples',
  'docs',
  'e2e',
  'playwright',
  'cypress',
  'fixtures',
]);

const TEST_HELPER_FILENAME_RE = /^(?:__init__|conftest|utils?|helpers?|setup|fixtures?|mocks?|config|constants?|types?)\.[^/]+$/i;

export function isTestPath(rel) {
  const posixRel = toPosix(String(rel || ''));
  if (isPythonTestPath(posixRel)) return true;
  const base = path.posix.basename(posixRel);
  if (TEST_FILE_RE.test(base)) return true;
  if (posixRel.startsWith('__tests__/') || posixRel.includes('/__tests__/')) {
    return !TEST_HELPER_FILENAME_RE.test(base);
  }
  if (posixRel.startsWith('tests/') || posixRel.startsWith('test/')) {
    return !TEST_HELPER_FILENAME_RE.test(base);
  }
  return false;
}

export function isAmbientShim(rel) {
  return rel.endsWith('.d.ts');
}

function toPosix(p) {
  return p.split(path.sep).join('/');
}

function stripAnsi(s) {
  return String(s || '').replace(/\x1B\[[0-9;]*[A-Za-z]/g, '');
}

function linkOrCopyFile(src, dst) {
  try {
    fs.copyFileSync(src, dst, fs.constants.COPYFILE_FICLONE);
  } catch {
    fs.copyFileSync(src, dst);
  }
}

const FRAMEWORK_GENERATED_SINGLE_FILES = [
  '.svelte-kit/tsconfig.json',
  '.svelte-kit/ambient.d.ts',
  '.svelte-kit/non-ambient.d.ts',
  '.nuxt/tsconfig.json',
  '.nuxt/tsconfig.server.json',
  '.nuxt/tsconfig.shared.json',
  '.nuxt/tsconfig.app.json',
  '.nuxt/nuxt.d.ts',
  '.astro/tsconfig.json',
  '.astro/types.d.ts',
  '.astro/env.d.ts',
  '.astro/content.d.ts',
];

const FRAMEWORK_GENERATED_TYPE_DIRS = ['.svelte-kit/types', '.nuxt/types', '.next/types'];
const MAX_FRAMEWORK_TYPE_FILES = 250;
const MAX_FRAMEWORK_TYPE_DEPTH = 5;
const MAX_FRAMEWORK_TYPE_FILE_BYTES = 256 * 1024;

export function seedFrameworkGeneratedConfigs(repoRoot, stageDir) {
  if (!repoRoot || !stageDir) return 0;
  let totalCopied = 0;

  for (const rel of FRAMEWORK_GENERATED_SINGLE_FILES) {
    const src = path.join(repoRoot, rel);
    try {
      if (!fs.existsSync(src)) continue;
      const st = fs.lstatSync(src);
      if (!st.isFile()) continue;
      const dst = path.join(stageDir, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      linkOrCopyFile(src, dst);
      totalCopied += 1;
    } catch {}
  }

  let typeFilesCopied = 0;
  const walkTypeDir = (srcDir, dstDir, depth) => {
    if (depth > MAX_FRAMEWORK_TYPE_DEPTH || typeFilesCopied >= MAX_FRAMEWORK_TYPE_FILES) return;
    let entries;
    try {
      entries = fs.readdirSync(srcDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (typeFilesCopied >= MAX_FRAMEWORK_TYPE_FILES) break;
      const s = path.join(srcDir, entry.name);
      const d = path.join(dstDir, entry.name);
      if (entry.isDirectory()) {
        if (depth < MAX_FRAMEWORK_TYPE_DEPTH) {
          walkTypeDir(s, d, depth + 1);
        }
      } else if (
        entry.isFile() &&
        (entry.name.endsWith('.d.ts') || entry.name.endsWith('.ts') || entry.name.endsWith('.json'))
      ) {
        try {
          const st = fs.statSync(s);
          if (st.size < MAX_FRAMEWORK_TYPE_FILE_BYTES) {
            fs.mkdirSync(dstDir, { recursive: true });
            linkOrCopyFile(s, d);
            typeFilesCopied += 1;
            totalCopied += 1;
          }
        } catch {}
      }
    }
  };

  for (const relDir of FRAMEWORK_GENERATED_TYPE_DIRS) {
    if (typeFilesCopied >= MAX_FRAMEWORK_TYPE_FILES) break;
    const srcDir = path.join(repoRoot, relDir);
    try {
      if (fs.existsSync(srcDir) && fs.lstatSync(srcDir).isDirectory()) {
        walkTypeDir(srcDir, path.join(stageDir, relDir), 0);
      }
    } catch {}
  }

  return totalCopied;
}

function copyTreeHardlink(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (STAGE_SKIP_DIRS.has(entry.name) || entry.name.startsWith('.swarm-repo-stage-')) continue;
    const s = path.join(srcDir, entry.name);
    const d = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyTreeHardlink(s, d);
    } else if (entry.isSymbolicLink()) {
      fs.symlinkSync(fs.readlinkSync(s), d);
    } else if (entry.isFile()) {
      linkOrCopyFile(s, d);
    }
  }
}

const MAX_RUNNER_BUFFER_BYTES = 64 * 1024 * 1024; // 64 MiB stdout/stderr buffer for large multi-project Vitest runs
const DEFAULT_VITEST_JEST_TIMEOUT_MS = 300_000; // 5 minutes default for multi-project + browser Vitest/Jest suites
const DEFAULT_NODE_TEST_TIMEOUT_MS = 180_000; // 3 minutes default for node:test and Python pytest/unittest suites

function realpathSafe(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

export function parseDurationMs(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? Math.round(raw) : null;
  }
  const s = String(raw).trim().toLowerCase();
  if (!s) return null;
  const m = s.match(/^(\d+(?:\.\d+)?)\s*(ms|s|sec|secs|m|min|mins)?$/);
  if (!m) return null;
  const val = Number(m[1]);
  if (!Number.isFinite(val) || val <= 0) return null;
  const unit = m[2] || 'ms';
  if (unit === 'm' || unit === 'min' || unit === 'mins') return Math.round(val * 60_000);
  if (unit === 's' || unit === 'sec' || unit === 'secs') return Math.round(val * 1_000);
  return Math.round(val);
}

export function normalizeProjectList(raw) {
  if (!raw) return null;
  const items = Array.isArray(raw) ? raw : String(raw).split(',');
  const out = [];
  for (const item of items) {
    for (const part of String(item || '').split(',')) {
      const trimmed = part.trim();
      if (trimmed && !out.includes(trimmed)) out.push(trimmed);
    }
  }
  return out.length > 0 ? out : null;
}

export function loadRepoSwarmConfig(repoRoot) {
  const merged = {};
  const pkgPath = path.join(repoRoot, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      const block = pkg?.naniteSwarm || pkg?.swarmRepo;
      if (block && typeof block === 'object' && !Array.isArray(block)) {
        Object.assign(merged, block);
      }
    } catch {}
  }
  for (const fname of ['.swarm-repo.json', '.nanite-swarm.json']) {
    const cfgFile = path.join(repoRoot, fname);
    if (fs.existsSync(cfgFile)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          Object.assign(merged, parsed);
        }
      } catch {}
    }
  }
  return merged;
}

function tokenizeShellArgs(cmdStr) {
  const matches = String(cmdStr || '').match(/(?:"[^"]*"|'[^']*'|[^\s"']+)+/g) || [];
  return matches.map((t) => t.replace(/^(['"])(.*)\1$/, '$2'));
}

function isBinaryOnPath(binName, envPath = null) {
  const rawPath = envPath !== null ? envPath : process.env.PATH || process.env.Path || '';
  if (!rawPath) return false;
  const exts = process.platform === 'win32' ? ['.cmd', '.exe', '.bat', ''] : [''];
  for (const dir of String(rawPath).split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const cand = path.join(dir, binName + ext);
      try {
        if (!fs.existsSync(cand) || !fs.statSync(cand).isFile()) continue;
        if (process.platform !== 'win32') {
          fs.accessSync(cand, fs.constants.X_OK);
        }
        return true;
      } catch {}
    }
  }
  return false;
}

export function detectPackageManager(repoRoot, enclosingRoot = null) {
  const roots = [];
  if (repoRoot) {
    const absRepo = path.resolve(repoRoot);
    roots.push(absRepo);
    const enc = enclosingRoot ? path.resolve(enclosingRoot) : findEnclosingWorkspaceRoot(absRepo);
    if (enc && enc !== absRepo) {
      if (absRepo.startsWith(enc + path.sep)) {
        let cur = path.dirname(absRepo);
        while (cur && cur.length >= enc.length) {
          if (!roots.includes(cur)) roots.push(cur);
          if (cur === enc) break;
          const parent = path.dirname(cur);
          if (parent === cur) break;
          cur = parent;
        }
      } else if (!roots.includes(enc)) {
        roots.push(enc);
      }
    }
  } else if (enclosingRoot) {
    roots.push(path.resolve(enclosingRoot));
  }

  for (const dir of roots) {
    if (fs.existsSync(path.join(dir, 'pnpm-lock.yaml')) && isBinaryOnPath('pnpm')) return 'pnpm';
    if (
      (fs.existsSync(path.join(dir, 'bun.lock')) || fs.existsSync(path.join(dir, 'bun.lockb'))) &&
      isBinaryOnPath('bun')
    ) {
      return 'bun';
    }
    if (fs.existsSync(path.join(dir, 'yarn.lock')) && isBinaryOnPath('yarn')) return 'yarn';
    if (fs.existsSync(path.join(dir, 'package-lock.json'))) return 'npm';
  }
  return 'npm';
}

function stripCodeComments(code) {
  return String(code || '').replace(
    /("(?:\\[\s\S]|[^"\\\r\n])*"|'(?:\\[\s\S]|[^'\\\r\n])*'|`(?:\\[\s\S]|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g,
    (match, strLit) => (strLit ? strLit : match.includes('\n') ? '\n' : ' ')
  );
}

const DIST_REF_RE = /(?:['"`])(?:\.\.?\/)*dist(?:\/|['"`])|\b(?:join|resolve)\s*\([^)\n]*['"`]dist['"`]/;
const BUILD_REF_RE = /(?:['"`])(?:\.\.?\/)+build(?:\/|['"`])|\bpath\.(?:join|resolve)\s*\([^)\n]*['"`]build['"`]/;
const OUT_REF_RE = /(?:['"`])(?:\.\.?\/)+out(?:\/|['"`])|\bpath\.(?:join|resolve)\s*\([^)\n]*['"`]out['"`]/;

const TEST_HELPER_DIR_RE =
  /(?:^|\/)(?:tests?|__tests__|__mocks__|specs?|e2e|harness|fixtures?|helpers?|support|testing|test[-_]?utils?)\//i;
const TEST_HELPER_BASE_RE =
  /(?:helper|fixture|mock|harness|support|conftest|test[-_]?util|test[-_]?setup|setup[-_]?test)/i;

function isLocalTestHelperPath(relPath) {
  const posix = toPosix(String(relPath || '')).replace(/^\.\//, '');
  if (!posix || posix.startsWith('..') || posix.startsWith('/')) return false;
  if (posix === 'node_modules' || posix.startsWith('node_modules/') || posix.includes('/node_modules/')) {
    return false;
  }
  if (isTestPath(posix)) return true;
  if (TEST_HELPER_DIR_RE.test(posix)) return true;
  const base = path.posix.basename(posix);
  return TEST_HELPER_BASE_RE.test(base);
}

export function detectReferencedBuildDirs(stageDir, testRelPaths = [], extractImportsFn = null) {
  if (!stageDir || !Array.isArray(testRelPaths) || testRelPaths.length === 0) return [];
  const matched = new Set();
  const inspected = new Set();

  const inspectUncommented = (uncommented) => {
    if (DIST_REF_RE.test(uncommented)) matched.add('dist');
    if (BUILD_REF_RE.test(uncommented)) matched.add('build');
    if (OUT_REF_RE.test(uncommented)) matched.add('out');
  };

  const readStageRel = (relPath) => {
    const cleanRel = toPosix(String(relPath || '')).replace(/^\.\//, '');
    if (!cleanRel || cleanRel.startsWith('..') || path.isAbsolute(cleanRel)) return null;
    const abs = path.join(stageDir, cleanRel);
    try {
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return null;
      return fs.readFileSync(abs, 'utf8');
    } catch {
      return null;
    }
  };

  const helperQueue = [];
  for (const rawRel of testRelPaths) {
    const cleanRel = toPosix(String(rawRel || '')).replace(/^\.\//, '');
    if (!cleanRel || inspected.has(cleanRel)) continue;
    inspected.add(cleanRel);
    const src = readStageRel(cleanRel);
    if (src === null) continue;
    const uncommented = stripCodeComments(src);
    inspectUncommented(uncommented);
    if (typeof extractImportsFn === 'function') {
      let imps = [];
      try {
        imps = extractImportsFn(cleanRel, uncommented) || [];
      } catch {}
      for (const dep of imps) {
        const cleanDep = toPosix(String(dep || '')).replace(/^\.\//, '');
        if (cleanDep && !inspected.has(cleanDep) && isLocalTestHelperPath(cleanDep)) {
          helperQueue.push(cleanDep);
        }
      }
    }
  }

  for (const helperRel of helperQueue) {
    if (inspected.has(helperRel)) continue;
    inspected.add(helperRel);
    const src = readStageRel(helperRel);
    if (src === null) continue;
    inspectUncommented(stripCodeComments(src));
  }

  return Array.from(matched).sort();
}

export function normalizeBuildDirList(includeDist, repoRoot = null) {
  if (!includeDist) return [];
  if (
    includeDist === true ||
    (typeof includeDist === 'string' && includeDist.trim().toLowerCase() === 'true')
  ) {
    const existing = repoRoot
      ? ['dist', 'build', 'out'].filter((d) => fs.existsSync(path.join(repoRoot, d)))
      : [];
    return existing.length > 0 ? existing : ['dist'];
  }
  if (
    typeof includeDist === 'string' &&
    ['false', '0', 'no', 'off'].includes(includeDist.trim().toLowerCase())
  ) {
    return [];
  }
  const items = Array.isArray(includeDist) ? includeDist : [includeDist];
  const out = [];
  for (const item of items) {
    if (item === null || item === undefined || typeof item === 'boolean') continue;
    for (const part of String(item).split(',')) {
      const trimmed = toPosix(part.trim());
      if (!trimmed || trimmed.startsWith('/') || /^[A-Za-z]:/.test(trimmed)) continue;
      const d = trimmed.replace(/^\.\//, '').replace(/\/+$/, '');
      if (
        !d ||
        d === '.' ||
        d.startsWith('/') ||
        d.includes('..') ||
        d.includes('\0') ||
        d === '.git' ||
        d.startsWith('.git/') ||
        d === 'node_modules' ||
        d.startsWith('node_modules/')
      ) {
        continue;
      }
      if (!out.includes(d)) out.push(d);
    }
  }
  return out;
}

function normalizeStageBuildOption(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'boolean') return raw;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower === 'false' || lower === '0' || lower === 'no' || lower === 'off') return false;
  if (lower === 'true' || lower === '1') return true;
  if (lower === 'auto') return null;
  return trimmed;
}

export function extractVitestScriptConfig(pkg) {
  const scripts = pkg && typeof pkg.scripts === 'object' && pkg.scripts ? pkg.scripts : {};
  const expandScriptSegments = (scriptName, depth = 0) => {
    const body = String(scripts[scriptName] || '').trim();
    if (!body || depth > 1) return [];
    const parts = body
      .split(/&&|\|\||;/)
      .map((s) => s.trim())
      .filter(Boolean);
    const expanded = [];
    for (const seg of parts) {
      const subMatch = seg.match(/^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?([A-Za-z0-9_:-]+)(?:\s+(?:--\s+)?(.*))?$/);
      if (subMatch && subMatch[1] !== scriptName && scripts[subMatch[1]]) {
        const subSegs = expandScriptSegments(subMatch[1], depth + 1);
        const trailing = (subMatch[2] || '').trim();
        if (trailing && subSegs.length > 0) {
          subSegs[subSegs.length - 1] = `${subSegs[subSegs.length - 1]} ${trailing}`;
        }
        expanded.push(...subSegs);
      } else {
        expanded.push(seg);
      }
    }
    return expanded;
  };

  let segments = expandScriptSegments('test', 0);
  if (!segments.some((s) => /\bvitest\b/.test(s)) && scripts['test:unit']) {
    segments = expandScriptSegments('test:unit', 0);
  }

  const projects = [];
  const otherArgs = [];
  const seenOtherKeys = new Set();
  const VALUE_FLAGS = new Set([
    '--config',
    '-c',
    '--environment',
    '--pool',
    '--dir',
    '--mode',
    '--maxWorkers',
    '--minWorkers',
    '--testTimeout',
    '--hookTimeout',
    '--bail',
  ]);
  const PATH_FLAGS = new Set(['--config', '-c', '--dir']);
  const BOOL_FLAGS = new Set(['--globals', '--no-isolate', '--isolate=false', '--sequence.concurrent', '--passWithNoTests']);

  for (const seg of segments) {
    const toks = tokenizeShellArgs(seg);
    const vIdx = toks.findIndex((t) => t === 'vitest' || t.endsWith('/vitest') || t.endsWith('\\vitest.cmd'));
    if (vIdx < 0) continue;
    for (let i = vIdx + 1; i < toks.length; i++) {
      const tok = toks[i];
      if (!tok || ['run', 'watch', 'dev', 'bench'].includes(tok)) continue;
      if (tok === '--project') {
        const val = toks[i + 1];
        if (val && !val.startsWith('-')) {
          if (!projects.includes(val)) projects.push(val);
          i += 1;
        }
        continue;
      }
      if (tok.startsWith('--project=')) {
        const val = tok.slice('--project='.length).trim();
        if (val && !projects.includes(val)) projects.push(val);
        continue;
      }
      if (VALUE_FLAGS.has(tok)) {
        const val = toks[i + 1];
        if (val && !val.startsWith('-')) {
          if (PATH_FLAGS.has(tok) && path.isAbsolute(val)) {
            i += 1;
            continue;
          }
          const key = `${tok}=${val}`;
          if (!seenOtherKeys.has(key)) {
            seenOtherKeys.add(key);
            otherArgs.push(tok, val);
          }
          i += 1;
        }
        continue;
      }
      const eqIdx = tok.indexOf('=');
      if (eqIdx > 0) {
        const flagName = tok.slice(0, eqIdx);
        const val = tok.slice(eqIdx + 1);
        if (VALUE_FLAGS.has(flagName) && val) {
          if (PATH_FLAGS.has(flagName) && path.isAbsolute(val)) continue;
          if (!seenOtherKeys.has(tok)) {
            seenOtherKeys.add(tok);
            otherArgs.push(tok);
          }
          continue;
        }
      }
      if (BOOL_FLAGS.has(tok) && !seenOtherKeys.has(tok)) {
        seenOtherKeys.add(tok);
        otherArgs.push(tok);
      }
    }
  }

  return { projects, otherArgs };
}

export function findEnclosingWorkspaceRoot(repoRoot, { maxLevelsUp = 4 } = {}) {
  const realRepo = realpathSafe(repoRoot);
  const stopDirs = new Set(['/']);
  for (const rawStop of [os.homedir(), os.tmpdir(), '/tmp', '/var/tmp', '/Users', '/home']) {
    if (!rawStop) continue;
    stopDirs.add(path.resolve(rawStop));
    if (fs.existsSync(rawStop)) stopDirs.add(realpathSafe(rawStop));
  }

  const isRepoOrWorkspaceRoot = (dir) => {
    for (const marker of ['.git', 'pnpm-workspace.yaml', 'turbo.json', 'nx.json', 'lerna.json']) {
      if (fs.existsSync(path.join(dir, marker))) return true;
    }
    const pkgP = path.join(dir, 'package.json');
    if (fs.existsSync(pkgP)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgP, 'utf8'));
        if (pkg && pkg.workspaces) return true;
      } catch {}
    }
    return false;
  };

  if (isRepoOrWorkspaceRoot(realRepo)) {
    return realRepo;
  }

  let softFallback = null;
  let cur = path.dirname(realRepo);
  let prev = realRepo;
  for (let depth = 1; depth <= maxLevelsUp; depth++) {
    if (!cur || cur === prev || stopDirs.has(cur) || /^[A-Za-z]:\\?$/.test(cur)) break;
    if (isRepoOrWorkspaceRoot(cur)) {
      return cur;
    }
    if (!softFallback && fs.existsSync(path.join(cur, 'supabase'))) {
      softFallback = cur;
    }
    prev = cur;
    cur = path.dirname(cur);
  }
  return softFallback || realRepo;
}

function resolveSameDeviceStageParent(repoRoot, enclosingRoot = null) {
  let repoDev = null;
  try {
    repoDev = fs.statSync(repoRoot).dev;
  } catch {}
  const outerParent = path.dirname(enclosingRoot || findEnclosingWorkspaceRoot(repoRoot));
  const candidates = [os.tmpdir(), '/tmp', outerParent, path.dirname(repoRoot)];
  for (const cand of candidates) {
    try {
      if (!cand || !fs.existsSync(cand)) continue;
      fs.accessSync(cand, fs.constants.W_OK);
      if (repoDev === null || fs.statSync(cand).dev === repoDev) return realpathSafe(cand);
    } catch {}
  }
  return realpathSafe(os.tmpdir());
}

function symlinkWorkspaceSibling(srcEntry, dstEntry, realLevelDir, entry) {
  if (fs.existsSync(dstEntry)) return;
  let targetPath = srcEntry;
  if (entry.isSymbolicLink()) {
    try {
      targetPath = path.resolve(realLevelDir, fs.readlinkSync(srcEntry));
    } catch {
      return;
    }
  }
  let isDir = entry.isDirectory();
  if (entry.isSymbolicLink()) {
    try {
      isDir = fs.statSync(targetPath).isDirectory();
    } catch {
      return;
    }
  }
  try {
    fs.symlinkSync(targetPath, dstEntry, isDir ? (process.platform === 'win32' ? 'junction' : 'dir') : 'file');
  } catch {
    if (!isDir) {
      try {
        linkOrCopyFile(targetPath, dstEntry);
      } catch {}
    }
  }
}

function createVirtualWorkspaceStage(repoRoot, stageParent, enclosingRoot) {
  const realRepo = realpathSafe(repoRoot);
  const stageContainer = path.join(stageParent, `.swarm-repo-stage-${crypto.randomUUID().slice(0, 10)}`);
  fs.mkdirSync(stageContainer, { recursive: true });
  fs.writeFileSync(
    path.join(stageContainer, '.swarm_stage_owner.json'),
    JSON.stringify({ pid: process.pid, ts: Date.now() }),
    'utf8'
  );
  // Empty `.git` marker at the virtual workspace root ensures Vite `searchForWorkspaceRoot(stageDir)`
  // allows `@vitest/browser` to serve sibling `../../fixtures/...` files without 403 Restricted errors.
  fs.mkdirSync(path.join(stageContainer, '.git'), { recursive: true });

  let stageDir;
  let mirroredSiblings = 0;
  if (enclosingRoot && enclosingRoot !== realRepo && realRepo.startsWith(enclosingRoot + path.sep)) {
    const relSegments = toPosix(path.relative(enclosingRoot, realRepo)).split('/').filter(Boolean);
    for (let i = 0; i < relSegments.length; i++) {
      const realLevelDir = i === 0 ? enclosingRoot : path.join(enclosingRoot, ...relSegments.slice(0, i));
      const stageLevelDir = i === 0 ? stageContainer : path.join(stageContainer, ...relSegments.slice(0, i));
      const activeChild = relSegments[i];
      fs.mkdirSync(path.join(stageLevelDir, activeChild), { recursive: true });
      let entries = [];
      try {
        entries = fs.readdirSync(realLevelDir, { withFileTypes: true });
      } catch {}
      for (const entry of entries) {
        if (
          entry.name === activeChild ||
          entry.name === '.git' ||
          entry.name === '.swarm-repo' ||
          entry.name === '.swarm_stage_owner.json' ||
          entry.name.startsWith('.swarm-repo-stage-')
        ) {
          continue;
        }
        symlinkWorkspaceSibling(
          path.join(realLevelDir, entry.name),
          path.join(stageLevelDir, entry.name),
          realLevelDir,
          entry
        );
        mirroredSiblings += 1;
      }
    }
    stageDir = path.join(stageContainer, ...relSegments);
  } else {
    const repoBase = path.basename(realRepo) || 'repo';
    stageDir = path.join(stageContainer, repoBase);
    fs.mkdirSync(stageDir, { recursive: true });
  }

  return { stageContainer, stageDir, mirroredSiblings };
}

function countLeadingSpaces(line) {
  let n = 0;
  const s = String(line || '');
  while (n < s.length && s.charCodeAt(n) === 32) n += 1;
  return n;
}

function cleanDiagnosticFileLocation(rawCand) {
  if (!rawCand) return { file: '', line: null };
  let str = String(rawCand).trim().replace(/^['"]|['"]$/g, '');
  let line = null;
  const mLoc = str.match(/^(.*?):(\d+)(?::\d+)?$/);
  if (mLoc && mLoc[1] && !/^[A-Za-z]$/.test(mLoc[1]) && !/^file$/i.test(mLoc[1])) {
    str = mLoc[1];
    line = Number(mLoc[2]);
  }
  if (str.startsWith('file://')) {
    try {
      str = fileURLToPath(str);
    } catch {
      const stripped = str.replace(/^file:\/\/\/([A-Za-z]:\/)/, '$1').replace(/^file:\/\//, '');
      try {
        str = decodeURIComponent(stripped);
      } catch {
        str = stripped;
      }
    }
  }
  const posix = toPosix(str).replace(/\\/g, '/').replace(/^\.\//, '');
  return { file: posix, line: Number.isFinite(line) ? line : null };
}

function resolveStructuredTestFile(rawFile, normChosen, chosenSet) {
  const { file: normRaw } = cleanDiagnosticFileLocation(rawFile);
  if (!normRaw) return null;
  if (chosenSet.has(normRaw)) return normRaw;
  for (const ct of normChosen) {
    if (normRaw === ct || normRaw.endsWith('/' + ct)) return ct;
  }
  if (normChosen.length > 0) {
    const base = path.posix.basename(normRaw);
    const baseMatches = normChosen.filter((ct) => path.posix.basename(ct) === base);
    if (baseMatches.length === 1) return baseMatches[0];
  }
  const mStage = normRaw.match(/\/\.swarm-repo-stage-[^/]+\/[^/]+\/(.+)$/);
  if (mStage && mStage[1]) return mStage[1];
  if (normRaw.startsWith('/') || /^[A-Za-z]:\//.test(normRaw)) {
    const mRelDir = normRaw.match(/\/((?:tests?|__tests__|specs?|src)\/.+)$/i);
    if (mRelDir && mRelDir[1]) return mRelDir[1];
    return path.posix.basename(normRaw);
  }
  return normRaw;
}

function compactFailureMessage(rawMsg, maxLen = 420) {
  const txt = String(rawMsg || '')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!txt) return '';
  return txt.length > maxLen ? `${txt.slice(0, maxLen - 3)}...` : txt;
}

function unquoteYamlScalar(rhs) {
  const s = String(rhs || '').trim();
  if (!s) return '';
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1);
    }
  }
  return s;
}

function middleTruncateText(text, headLen, tailLen, maxCeiling = null) {
  const src = String(text || '');
  if (!src) return '';
  let h = Math.max(0, headLen);
  let t = Math.max(0, tailLen);
  if (src.length <= h + t) return src;
  let omitted = src.length - h - t;
  let marker = `\n...[truncated ${omitted} chars]...\n`;
  if (src.length <= h + t + marker.length && (maxCeiling === null || src.length <= maxCeiling)) {
    return src;
  }
  if (maxCeiling !== null && h + t + marker.length > maxCeiling) {
    const budget = Math.max(0, maxCeiling - marker.length - 4);
    h = Math.min(h, Math.floor(budget * 0.75));
    t = Math.min(t, Math.max(0, budget - h));
    omitted = Math.max(1, src.length - h - t);
    marker = `\n...[truncated ${omitted} chars]...\n`;
    if (h + t + marker.length > maxCeiling) {
      t = Math.max(0, maxCeiling - h - marker.length);
    }
  }
  return `${src.slice(0, h)}${marker}${src.slice(src.length - t)}`;
}

const TAP_LOC_OR_FILE_TEST_RE =
  /\b(?:location|file):\s*['"]?((?:file:\/\/\/?)?(?:[A-Za-z]:)?[^'"\n]+?\.(?:test|spec)\.(?:tsx|jsx|mts|cts|mjs|cjs|ts|js))(?::(\d+)(?::\d+)?)?['"]?/i;
const STACK_TEST_FRAME_RE =
  /(?:[( ]|^)((?:file:\/\/\/?)?(?:[A-Za-z]:)?[^\s():'"]+\.(?:test|spec)\.(?:tsx|jsx|mts|cts|mjs|cjs|ts|js))(?::(\d+)(?::\d+)?)?/i;
const YAML_LOC_OR_FILE_ANY_RE = /^\s*(?:location|file):\s*['"]?([^'"\n]+?)(?::(\d+)(?::\d+)?)?['"]?\s*$/i;

export function extractFailedTestFiles(rawOutput, chosenTests = []) {
  const clean = stripAnsi(rawOutput);
  const normChosen = (Array.isArray(chosenTests) ? chosenTests : [])
    .map((t) => toPosix(String(t || '')).replace(/^\.\//, ''))
    .filter(Boolean);
  const chosenSet = new Set(normChosen);
  const found = [];
  const addIfChosen = (cand) => {
    if (!cand) return;
    const { file: norm } = cleanDiagnosticFileLocation(cand);
    if (!norm) return;
    if (normChosen.length === 0) {
      if (isTestPath(norm) && !found.includes(norm)) found.push(norm);
      return;
    }
    if (chosenSet.has(norm) && !found.includes(norm)) {
      found.push(norm);
      return;
    }
    for (const ct of normChosen) {
      if ((norm.endsWith('/' + ct) || norm === ct) && !found.includes(ct)) {
        found.push(ct);
      }
    }
  };

  // 1. Vitest / Jest summary & header lines (`FAIL  src/foo.test.tsx`, `FAIL  |web| src/foo.test.tsx`, `× src/foo.test.ts`, `✕ src/foo.test.ts`, `● src/foo.test.ts`)
  for (const line of clean.split('\n')) {
    const mFail = line.match(
      /^\s*(?:FAIL|❯|×|✕|✖|●)\s+(?:(?:\|[^|]+\||\[[^\]]+\]|[A-Za-z0-9_:-]+)\s+)?([^\s:()[\]]+\.(?:test|spec)\.(?:tsx|jsx|mts|cts|mjs|cjs|ts|js))\b/i
    );
    if (mFail) {
      addIfChosen(mFail[1]);
      continue;
    }
    const mFailAny = line.match(
      /^\s*(?:FAIL|❯|×|✕|✖|●)\b.*?([^\s:()[\]'"]+\.(?:test|spec)\.(?:tsx|jsx|mts|cts|mjs|cjs|ts|js))\b/i
    );
    if (mFailAny) addIfChosen(mFailAny[1]);
  }

  // 2. Node 20-26 TAP `not ok` blocks & `location:` / `file:` / `stack:` YAML diagnostics / Subtest headers
  const lines = clean.split('\n');
  const subtestFileByIndent = new Map();
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    const mSub = ln.match(/^(\s*)# Subtest:\s+(.+?)\s*$/);
    if (mSub) {
      const subIndent = mSub[1].length;
      const subTitle = mSub[2].trim();
      if (
        /\.(?:test|spec)\.(?:tsx|jsx|mts|cts|mjs|cjs|ts|js)$/i.test(subTitle) ||
        normChosen.some((ct) => subTitle === ct || subTitle.endsWith('/' + ct))
      ) {
        subtestFileByIndent.set(subIndent, subTitle);
      } else {
        subtestFileByIndent.delete(subIndent);
      }
      continue;
    }
    const mOk = ln.match(/^(\s*)ok \d+\b/);
    if (mOk) {
      subtestFileByIndent.delete(mOk[1].length);
      continue;
    }
    const mNotOk = ln.match(/^(\s*)not ok \d+\b/);
    if (mNotOk && !/\s#\s*(?:TODO|SKIP)\b/i.test(ln)) {
      const notOkIndent = mNotOk[1].length;
      const mInline = ln.match(/not ok \d+\s+-\s+(.+?\.(?:test|spec)\.(?:tsx|jsx|mts|cts|mjs|cjs|ts|js))\b/i);
      if (mInline) {
        addIfChosen(mInline[1].trim());
      } else if (subtestFileByIndent.has(notOkIndent)) {
        addIfChosen(subtestFileByIndent.get(notOkIndent));
      } else {
        for (const [kIndent, kFile] of subtestFileByIndent.entries()) {
          if (kIndent < notOkIndent) addIfChosen(kFile);
        }
      }
      subtestFileByIndent.delete(notOkIndent);

      // Scan ahead in the YAML block (`---` ... `...`) up to i + 500 for `location:`, `file:`, and stack frames
      let inYaml = false;
      let yamlIndent = notOkIndent + 2;
      if (i + 1 < lines.length && /^\s*---\s*$/.test(lines[i + 1])) {
        const yStartLead = countLeadingSpaces(lines[i + 1]);
        if (yStartLead >= notOkIndent) {
          inYaml = true;
          yamlIndent = yStartLead;
        }
      }

      for (let j = i + 1; j < Math.min(lines.length, i + 500); j++) {
        const yln = lines[j];
        const yTrim = yln.trim();
        const yLead = countLeadingSpaces(yln);
        if (inYaml) {
          if (j > i + 1 && yTrim === '...' && yLead <= yamlIndent) break;
          if (j > i + 1 && yLead <= notOkIndent && /^(?:ok|not ok) \d+\b/.test(yTrim)) break;
        } else if (/^(?:ok|not ok) \d+\b/.test(yTrim) || /^# Subtest:(?:\s|$)/.test(yTrim) || /^1\.\.\d+$/.test(yTrim)) {
          break;
        }

        const mLocFile = yln.match(TAP_LOC_OR_FILE_TEST_RE);
        if (mLocFile) addIfChosen(mLocFile[1]);
        const mStack = yln.match(STACK_TEST_FRAME_RE);
        if (mStack) addIfChosen(mStack[1]);
        if (normChosen.length > 0) {
          const mAnyLoc = yln.match(YAML_LOC_OR_FILE_ANY_RE);
          if (mAnyLoc) addIfChosen(mAnyLoc[1]);
          for (const ct of normChosen) {
            if (yln.includes(ct)) addIfChosen(ct);
          }
        }
      }
    }
  }

  return found;
}

export function extractStructuredTestFailures(rawOutput, chosenTests = []) {
  const clean = stripAnsi(rawOutput).replace(/\r\n/g, '\n');
  if (!clean.trim()) return [];
  const normChosen = (Array.isArray(chosenTests) ? chosenTests : [])
    .map((t) => toPosix(String(t || '')).replace(/^\.\//, ''))
    .filter(Boolean);
  const chosenSet = new Set(normChosen);
  const lines = clean.split('\n');

  const results = [];
  const exactKeys = new Set();
  const nullLineIndexByFileAndName = new Map();
  const nonNullKeysByFileAndName = new Set();

  const recordFailure = (entry) => {
    const test_file = entry.test_file || null;
    const test_name = String(entry.test_name || 'unnamed test').trim() || 'unnamed test';
    const line = Number.isInteger(entry.line) && entry.line > 0 ? entry.line : null;
    const message = compactFailureMessage(entry.message || '', 420);
    const pairKey = `${test_file}::${test_name}`;
    const fullKey = `${test_file}::${test_name}::${line}`;

    if (exactKeys.has(fullKey)) {
      if (message) {
        const existing = results.find(
          (r) => r.test_file === test_file && r.test_name === test_name && r.line === line
        );
        if (existing && (!existing.message || message.length > existing.message.length)) {
          existing.message = message;
        }
      }
      return;
    }

    if (line === null && nonNullKeysByFileAndName.has(pairKey)) {
      return;
    }

    if (line !== null && nullLineIndexByFileAndName.has(pairKey)) {
      const prevIdx = nullLineIndexByFileAndName.get(pairKey);
      const prev = results[prevIdx];
      if (prev) {
        exactKeys.delete(`${test_file}::${test_name}::null`);
        nullLineIndexByFileAndName.delete(pairKey);
        prev.line = line;
        if (message && (!prev.message || message.length >= prev.message.length)) {
          prev.message = message;
        }
        exactKeys.add(fullKey);
        nonNullKeysByFileAndName.add(pairKey);
        return;
      }
    }

    exactKeys.add(fullKey);
    if (line === null) {
      nullLineIndexByFileAndName.set(pairKey, results.length);
    } else {
      nonNullKeysByFileAndName.add(pairKey);
    }
    results.push({ test_file, test_name, line, message });
  };

  // 1. Node TAP (`not ok <num> - <title>`)
  const tapConsumedLines = new Set();
  const leafTapFailures = [];
  const wrapperTapFailures = [];
  const tapSubtestTitleByIndent = new Map();
  const tapSubtestFileByIndent = new Map();

  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    const mSub = ln.match(/^(\s*)# Subtest:\s+(.+?)\s*$/);
    if (mSub) {
      const subIndent = mSub[1].length;
      const subTitle = mSub[2].trim();
      tapSubtestTitleByIndent.set(subIndent, subTitle);
      if (
        /\.(?:test|spec)\.(?:tsx|jsx|mts|cts|mjs|cjs|ts|js)$/i.test(subTitle) ||
        normChosen.some((ct) => subTitle === ct || subTitle.endsWith('/' + ct))
      ) {
        tapSubtestFileByIndent.set(subIndent, subTitle);
      } else {
        tapSubtestFileByIndent.delete(subIndent);
      }
      continue;
    }

    const mOk = ln.match(/^(\s*)ok \d+\b/);
    if (mOk) {
      tapSubtestTitleByIndent.delete(mOk[1].length);
      tapSubtestFileByIndent.delete(mOk[1].length);
      continue;
    }

    const mNotOk = ln.match(/^(\s*)not ok (\d+)(?:\s+-\s+(.*?))?\s*$/);
    if (!mNotOk || /\s#\s*(?:TODO|SKIP)\b/i.test(ln)) continue;

    tapConsumedLines.add(i);
    const indent = mNotOk[1].length;
    let title = (mNotOk[3] || '').trim() || tapSubtestTitleByIndent.get(indent) || `test #${mNotOk[2]}`;
    tapSubtestTitleByIndent.delete(indent);

    let failureType = null;
    let rawFile = null;
    let lineNum = null;
    let stackFile = null;
    let stackLine = null;
    let errorMsg = '';

    if (i + 1 < lines.length && /^\s*---\s*$/.test(lines[i + 1])) {
      const yamlIndent = countLeadingSpaces(lines[i + 1]);
      if (yamlIndent >= indent) {
        tapConsumedLines.add(i + 1);
        const yamlLines = [];
        for (let j = i + 2; j < Math.min(lines.length, i + 500); j++) {
          const yln = lines[j];
          const yTrim = yln.trim();
          const yLead = countLeadingSpaces(yln);
          if (yTrim === '...' && yLead <= yamlIndent) {
            tapConsumedLines.add(j);
            break;
          }
          if (yLead <= indent && /^(?:ok|not ok) \d+\b/.test(yTrim)) {
            break;
          }
          tapConsumedLines.add(j);
          yamlLines.push(yln);
        }

        for (let k = 0; k < yamlLines.length; k++) {
          const yln = yamlLines[k];
          const yLead = countLeadingSpaces(yln);
          const yTrim = yln.trim();

          if (yLead === yamlIndent) {
            const mFt = yTrim.match(/^failureType:\s*['"]?([A-Za-z0-9_]+)['"]?/i);
            if (mFt) {
              failureType = mFt[1];
              continue;
            }
            const mLoc = yln.match(YAML_LOC_OR_FILE_ANY_RE);
            if (mLoc && !rawFile) {
              const parsedLoc = cleanDiagnosticFileLocation(
                mLoc[2] ? `${mLoc[1]}:${mLoc[2]}` : mLoc[1]
              );
              rawFile = parsedLoc.file;
              if (parsedLoc.line !== null) lineNum = parsedLoc.line;
              continue;
            }
            const mErr = yTrim.match(/^error:\s*(.*)$/);
            if (mErr) {
              const rhs = mErr[1].trim();
              if (/^[|>][-+]?$/.test(rhs)) {
                const blockLines = [];
                let m = k + 1;
                while (m < yamlLines.length) {
                  const bLn = yamlLines[m];
                  const bTrim = bLn.trim();
                  const bLead = countLeadingSpaces(bLn);
                  if (bTrim.length > 0 && bLead <= yamlIndent) break;
                  blockLines.push(bLn);
                  m += 1;
                }
                const nonEmptyLeads = blockLines
                  .filter((b) => b.trim().length > 0)
                  .map((b) => countLeadingSpaces(b));
                const stripCols = nonEmptyLeads.length > 0 ? Math.min(...nonEmptyLeads) : yamlIndent + 2;
                errorMsg = blockLines.map((b) => (b.length >= stripCols ? b.slice(stripCols) : b.trim())).join('\n');
                k = m - 1;
                continue;
              }
              if (!rhs) {
                const contLines = [];
                let m = k + 1;
                while (m < yamlLines.length) {
                  const bLn = yamlLines[m];
                  const bTrim = bLn.trim();
                  const bLead = countLeadingSpaces(bLn);
                  if (bTrim.length > 0 && bLead <= yamlIndent) break;
                  contLines.push(bTrim);
                  m += 1;
                }
                errorMsg = contLines.join(' ');
                k = m - 1;
                continue;
              }
              errorMsg = unquoteYamlScalar(rhs);
              continue;
            }
          }

          if (!stackFile) {
            const mFrame = yln.match(STACK_TEST_FRAME_RE);
            if (mFrame) {
              stackFile = mFrame[1];
              stackLine = mFrame[2] ? Number(mFrame[2]) : null;
            } else if (normChosen.length > 0) {
              for (const ct of normChosen) {
                const idxCt = yln.indexOf(ct);
                if (idxCt >= 0) {
                  stackFile = ct;
                  const after = yln.slice(idxCt + ct.length);
                  const mAfterLine = after.match(/^:(\d+)/);
                  if (mAfterLine) stackLine = Number(mAfterLine[1]);
                  break;
                }
              }
            }
          }
        }
      }
    }

    if (!rawFile && stackFile) {
      rawFile = stackFile;
      if (lineNum === null && stackLine !== null) lineNum = stackLine;
    } else if (rawFile && lineNum === null && stackLine !== null) {
      lineNum = stackLine;
    }

    if (!rawFile) {
      if (
        /\.(?:test|spec)\.(?:tsx|jsx|mts|cts|mjs|cjs|ts|js)$/i.test(title) ||
        normChosen.some((ct) => title === ct || title.endsWith('/' + ct))
      ) {
        rawFile = title;
      } else if (tapSubtestFileByIndent.has(indent)) {
        rawFile = tapSubtestFileByIndent.get(indent);
      } else {
        for (const [kIndent, kFile] of tapSubtestFileByIndent.entries()) {
          if (kIndent < indent) rawFile = kFile;
        }
      }
    }
    tapSubtestFileByIndent.delete(indent);

    // Enrich generic child-process exit error (`test failed`) with preceding `# Error ...` comment line if present
    if (!errorMsg || errorMsg.trim() === 'test failed') {
      for (let p = i - 1; p >= Math.max(0, i - 25); p--) {
        const prevTrim = lines[p].trim();
        if (/^(?:ok|not ok) \d+\b/.test(prevTrim)) break;
        const mCommentErr = prevTrim.match(
          /^#\s+((?:[A-Za-z0-9_.]*Error|ERR_[A-Za-z0-9_]+|AssertionError|SyntaxError|TypeError|ReferenceError)\b.*)$/
        );
        if (mCommentErr) {
          errorMsg = mCommentErr[1].trim();
          break;
        }
      }
    }

    const resolvedFile = rawFile ? resolveStructuredTestFile(rawFile, normChosen, chosenSet) : null;
    if (resolvedFile && (title.includes('/.swarm-repo-stage-') || title === rawFile)) {
      title = resolvedFile;
    }

    const item = {
      test_file: resolvedFile,
      test_name: title,
      line: lineNum,
      message: errorMsg,
    };
    if (failureType === 'subtestsFailed') {
      wrapperTapFailures.push(item);
    } else {
      leafTapFailures.push(item);
    }
  }

  if (leafTapFailures.length > 0) {
    const leafFiles = new Set(leafTapFailures.map((f) => f.test_file).filter(Boolean));
    for (const f of leafTapFailures) recordFailure(f);
    for (const w of wrapperTapFailures) {
      if (w.test_file && !leafFiles.has(w.test_file)) {
        recordFailure(w);
      }
    }
  } else if (wrapperTapFailures.length > 0) {
    for (const w of wrapperTapFailures) recordFailure(w);
  }

  // 2. Vitest / Jest failure blocks & verbose lines
  let currentSuiteFile = null;
  const fileLevelFallbacks = new Map();
  const leafFilesRecorded = new Set();

  const scanJsFailureDetailsBelow = (startIdx, targetFile, maxLookahead = 22) => {
    let msg = '';
    let foundLine = null;
    const msgLines = [];
    for (let j = startIdx; j < Math.min(lines.length, startIdx + maxLookahead); j++) {
      if (tapConsumedLines.has(j)) continue;
      const dLn = lines[j];
      const dTrim = dLn.trim();
      if (!dTrim) continue;
      if (
        j > startIdx &&
        (/^(?:FAIL|PASS)\s+/.test(dTrim) ||
          /^●\s+/.test(dTrim) ||
          /^(?:×|✕|✖)\s+/.test(dTrim) ||
          /^[⎯─]{4,}/.test(dTrim) ||
          /^Test Suites?:\s/i.test(dTrim))
      ) {
        break;
      }

      if (!msg) {
        const mArrow = dTrim.match(/^→\s+(.+)$/);
        if (mArrow) {
          msg = mArrow[1].trim();
        } else if (
          /^(?:[A-Za-z0-9_.]*Error|AssertionError|expect\(.+?\)\.[A-Za-z0-9_]+)\b/.test(dTrim)
        ) {
          msgLines.push(dTrim);
          for (let k = j + 1; k < Math.min(lines.length, j + 6); k++) {
            const cTrim = lines[k].trim();
            if (/^(?:Expected|Received|\+\s|-\s)/.test(cTrim)) {
              msgLines.push(cTrim);
            } else if (cTrim.startsWith('at ') || cTrim.startsWith('❯ ')) {
              break;
            }
          }
          msg = msgLines.join('\n');
        }
      }

      if (foundLine === null) {
        const mFrame = dLn.match(STACK_TEST_FRAME_RE);
        if (mFrame && mFrame[2]) {
          const frameResolved = resolveStructuredTestFile(mFrame[1], normChosen, chosenSet);
          if (!targetFile || frameResolved === targetFile) {
            foundLine = Number(mFrame[2]);
          }
        }
      }
    }
    return { message: msg, line: foundLine };
  };

  for (let i = 0; i < lines.length; i++) {
    if (tapConsumedLines.has(i)) continue;
    const ln = lines[i];
    const trimmed = ln.trim();
    if (!trimmed) continue;

    // 2a. Vitest `FAIL [|proj|] path/to/foo.test.ts > Suite > test name`
    const mVitestFailLeaf = ln.match(
      /^\s*FAIL\s+(?:(?:\|[^|]+\||\[[^\]]+\]|[A-Za-z0-9_:-]+)\s+)?([^\s>]+\.(?:test|spec)\.(?:tsx|jsx|mts|cts|mjs|cjs|ts|js))\s*>\s*(.+?)\s*$/i
    );
    if (mVitestFailLeaf) {
      const tf = resolveStructuredTestFile(mVitestFailLeaf[1], normChosen, chosenSet);
      currentSuiteFile = tf;
      const tName = mVitestFailLeaf[2].replace(/\s+\[[^\]]+\]\s*$/, '').trim();
      const details = scanJsFailureDetailsBelow(i + 1, tf, 24);
      if (tf) leafFilesRecorded.add(tf);
      recordFailure({
        test_file: tf,
        test_name: tName,
        line: details.line,
        message: details.message,
      });
      continue;
    }

    // 2b. Vitest / Jest suite file header without `>` (e.g. `FAIL src/foo.test.tsx`, `❯ tests/foo.test.ts (2 tests | 1 failed) 9ms`)
    const mSuiteHeader = ln.match(
      /^\s*(?:FAIL|❯)\s+(?:(?:\|[^|]+\||\[[^\]]+\]|[A-Za-z0-9_:-]+)\s+)?([^\s>()[\]]+\.(?:test|spec)\.(?:tsx|jsx|mts|cts|mjs|cjs|ts|js))(?:\s+\[[^\]]+\]|\s+\(\d+[^)]*\))?(?:\s+\d+(?:\.\d+)?\s*m?s)?\s*$/i
    );
    if (mSuiteHeader) {
      const tf = resolveStructuredTestFile(mSuiteHeader[1], normChosen, chosenSet);
      currentSuiteFile = tf;
      if (tf && /^\s*FAIL\b/.test(ln) && !fileLevelFallbacks.has(tf)) {
        const details = scanJsFailureDetailsBelow(i + 1, tf, 18);
        fileLevelFallbacks.set(tf, {
          test_file: tf,
          test_name: '(suite)',
          line: details.line,
          message: details.message,
        });
      }
      continue;
    }

    // 2c. Jest `● Suite › test name`
    const mJestBullet = ln.match(/^\s*●\s+(.+?)\s*$/);
    if (mJestBullet) {
      const rawTitle = mJestBullet[1].trim();
      if (rawTitle === 'Console') continue;
      let tf = currentSuiteFile;
      let tName = rawTitle;
      const mFilePrefix = rawTitle.match(
        /^([^\s>›]+\.(?:test|spec)\.(?:tsx|jsx|mts|cts|mjs|cjs|ts|js))\s*(?:>|›|:)\s*(.+)$/i
      );
      if (mFilePrefix) {
        tf = resolveStructuredTestFile(mFilePrefix[1], normChosen, chosenSet);
        tName = mFilePrefix[2].trim();
      }
      const details = scanJsFailureDetailsBelow(i + 1, tf, 26);
      if (tf) leafFilesRecorded.add(tf);
      recordFailure({
        test_file: tf,
        test_name: tName,
        line: details.line,
        message: details.message,
      });
      continue;
    }

    // 2d. Vitest verbose leaf `× Suite > test name` / `✕ test name` / `❯ tests/foo.test.ts > Suite > test name`
    const mVerboseLeaf = ln.match(/^\s*(?:×|✕|✖|❯)\s+(.+?)\s*$/);
    if (mVerboseLeaf) {
      const body = mVerboseLeaf[1].trim();
      // Skip stack location lines like `❯ tests/foo.test.ts:24:18`
      if (/^[^\s>]+\.(?:test|spec)\.(?:tsx|jsx|mts|cts|mjs|cjs|ts|js):\d+/i.test(body)) {
        continue;
      }
      if (ln.trimStart().startsWith('❯') && !body.includes('>')) {
        continue;
      }
      let tf = currentSuiteFile;
      let tName = body.replace(/\s+\d+(?:\.\d+)?\s*m?s$/, '').trim();
      const mInlineFile = tName.match(
        /^(?:(?:\|[^|]+\||\[[^\]]+\])\s+)?([^\s>]+\.(?:test|spec)\.(?:tsx|jsx|mts|cts|mjs|cjs|ts|js))(?:\s*>\s*(.+))?$/i
      );
      if (mInlineFile) {
        tf = resolveStructuredTestFile(mInlineFile[1], normChosen, chosenSet);
        if (!mInlineFile[2]) {
          currentSuiteFile = tf;
          const details = scanJsFailureDetailsBelow(i + 1, tf, 16);
          if (tf && !fileLevelFallbacks.has(tf)) {
            fileLevelFallbacks.set(tf, {
              test_file: tf,
              test_name: '(suite)',
              line: details.line,
              message: details.message,
            });
          }
          continue;
        }
        tName = mInlineFile[2].trim();
      }
      const details = scanJsFailureDetailsBelow(i + 1, tf, 12);
      if (tf) leafFilesRecorded.add(tf);
      recordFailure({
        test_file: tf,
        test_name: tName,
        line: details.line,
        message: details.message,
      });
    }
  }

  for (const [tf, fb] of fileLevelFallbacks.entries()) {
    if (!leafFilesRecorded.has(tf) && fb.message) {
      recordFailure(fb);
    }
  }

  // 3. Python `pytest` and `unittest`
  const pytestTraceMeta = new Map();
  let curPySectionFunc = null;
  let curPyErrLines = [];
  const flushPySection = (locFile, locLine) => {
    if (!locFile) return;
    const resolved = resolveStructuredTestFile(locFile, normChosen, chosenSet);
    if (!resolved) return;
    const key = curPySectionFunc ? `${resolved}::${curPySectionFunc}` : resolved;
    if (!pytestTraceMeta.has(key)) {
      pytestTraceMeta.set(key, {
        line: locLine,
        message: curPyErrLines.join('\n'),
      });
    }
  };

  for (let i = 0; i < lines.length; i++) {
    if (tapConsumedLines.has(i)) continue;
    const ln = lines[i];
    const mSec = ln.match(/^_{4,}\s+(.+?)\s+_{4,}\s*$/);
    if (mSec) {
      curPySectionFunc = mSec[1].trim().replace(/\./g, '::');
      curPyErrLines = [];
      continue;
    }
    const mELine = ln.match(/^E\s{2,}(.+)$/);
    if (mELine && curPyErrLines.length < 4) {
      curPyErrLines.push(mELine[1].trim());
      continue;
    }
    const mPyLoc = ln.match(/^([^\s:]+\.py):(\d+):\s*(.*)$/);
    if (mPyLoc) {
      flushPySection(mPyLoc[1], Number(mPyLoc[2]));
    }
  }

  let matchedPytestSummary = false;
  for (let i = 0; i < lines.length; i++) {
    if (tapConsumedLines.has(i)) continue;
    const ln = lines[i];
    const mPyFail = ln.match(/^\s*FAILED\s+([^\s:]+)::([^\s]+)(?:\s+-\s+(.*))?$/);
    if (mPyFail) {
      matchedPytestSummary = true;
      const tf = resolveStructuredTestFile(mPyFail[1], normChosen, chosenSet);
      const tName = mPyFail[2].trim();
      const meta =
        pytestTraceMeta.get(`${tf}::${tName}`) ||
        pytestTraceMeta.get(`${tf}::${tName.split('::').pop()}`) ||
        null;
      recordFailure({
        test_file: tf,
        test_name: tName,
        line: meta ? meta.line : null,
        message: (mPyFail[3] || meta?.message || '').trim(),
      });
      continue;
    }

    const mUnittest = ln.match(/^\s*(?:FAIL|ERROR):\s+(test_[A-Za-z0-9_]+|[A-Za-z_][A-Za-z0-9_]*)\s+\(([^)]+)\)\s*$/);
    if (mUnittest) {
      const tName = mUnittest[1].trim();
      const rawScope = mUnittest[2].trim();
      let foundPyFile = null;
      let foundPyLine = null;
      let errLine = '';

      for (let j = i + 1; j < Math.min(lines.length, i + 45); j++) {
        const uLn = lines[j];
        const uTrim = uLn.trim();
        if (j > i + 2 && (/^={10,}$/.test(uTrim) || /^Ran \d+ tests?\b/i.test(uTrim))) break;
        const mTbFile = uLn.match(/\bFile\s+"([^"]+\.py)"\s*,\s*line\s+(\d+)/);
        if (mTbFile) {
          const candResolved = resolveStructuredTestFile(mTbFile[1], normChosen, chosenSet);
          if (
            candResolved &&
            (chosenSet.has(candResolved) || isPythonTestPath(candResolved) || !foundPyFile)
          ) {
            foundPyFile = candResolved;
            foundPyLine = Number(mTbFile[2]);
          }
        } else if (
          /^(?:[A-Za-z0-9_.]*(?:Error|Exception|Failure)|AssertionError)\b/.test(uTrim)
        ) {
          errLine = uTrim;
        }
      }

      if (!foundPyFile) {
        const dotted = rawScope.replace(/^unittest\.loader\._FailedTest\./, '');
        const segs = dotted.split('.');
        for (let len = segs.length; len >= 1; len--) {
          const candPy = segs.slice(0, len).join('/') + '.py';
          if (chosenSet.has(candPy)) {
            foundPyFile = candPy;
            break;
          }
          const hit = normChosen.find((ct) => ct === candPy || ct.endsWith('/' + candPy));
          if (hit) {
            foundPyFile = hit;
            break;
          }
          if (normChosen.length === 0 && isPythonTestPath(candPy)) {
            foundPyFile = candPy;
            break;
          }
        }
      }

      recordFailure({
        test_file: foundPyFile,
        test_name: tName,
        line: foundPyLine,
        message: errLine,
      });
    }
  }

  if (!matchedPytestSummary) {
    for (let i = 0; i < lines.length; i++) {
      if (tapConsumedLines.has(i)) continue;
      const mInlinePy = lines[i].match(/^\s*([^\s:]+\.py)::([^\s]+)\s+FAILED\b/);
      if (mInlinePy) {
        const tf = resolveStructuredTestFile(mInlinePy[1], normChosen, chosenSet);
        const tName = mInlinePy[2].trim();
        const meta =
          pytestTraceMeta.get(`${tf}::${tName}`) ||
          pytestTraceMeta.get(`${tf}::${tName.split('::').pop()}`) ||
          null;
        recordFailure({
          test_file: tf,
          test_name: tName,
          line: meta ? meta.line : null,
          message: meta?.message || '',
        });
      }
    }
  }

  return results;
}

export function buildFailureFocusedSnippet(rawOutput, maxChars = 8000) {
  const clean = stripAnsi(rawOutput).replace(/\r\n/g, '\n').trim();
  if (!clean || clean.length <= maxChars) return clean;

  const isTap = /^TAP version \d+/m.test(clean) || /^\s*not ok \d+(?:\s|$)/m.test(clean);
  if (isTap) {
    const lines = clean.split('\n');
    const keptLines = [];
    const truncLine = (ln) => (ln.length > 3200 ? middleTruncateText(ln, 2000, 700) : ln);

    const skipYamlAfter = (idx, parentIndent) => {
      if (idx >= lines.length || !/^\s*---\s*$/.test(lines[idx])) return idx;
      const yamlIndent = countLeadingSpaces(lines[idx]);
      if (yamlIndent < parentIndent) return idx;
      let cur = idx + 1;
      while (cur < lines.length) {
        const t = lines[cur].trim();
        const lead = countLeadingSpaces(lines[cur]);
        if (t === '...' && lead <= yamlIndent) return cur + 1;
        if (lead <= parentIndent && /^(?:ok|not ok) \d+\b/.test(t)) return cur;
        cur += 1;
      }
      return cur;
    };

    const emitFailureYaml = (idx, parentIndent) => {
      if (idx >= lines.length || !/^\s*---\s*$/.test(lines[idx])) return idx;
      const yamlIndent = countLeadingSpaces(lines[idx]);
      if (yamlIndent < parentIndent) return idx;
      keptLines.push(lines[idx]);
      let cur = idx + 1;
      while (cur < lines.length) {
        const rawLn = lines[cur];
        const trimmed = rawLn.trim();
        const lead = countLeadingSpaces(rawLn);
        if (trimmed === '...' && lead <= yamlIndent) {
          keptLines.push(rawLn);
          return cur + 1;
        }
        if (lead <= parentIndent && /^(?:ok|not ok) \d+\b/.test(trimmed)) {
          return cur;
        }
        if (
          lead === yamlIndent &&
          /^(?:error|expected|actual|message|diff):\s*(?:[|>][-+]?)?\s*$/.test(trimmed)
        ) {
          keptLines.push(rawLn);
          cur += 1;
          const blockLines = [];
          while (cur < lines.length) {
            const bLn = lines[cur];
            const bTrim = bLn.trim();
            const bLead = countLeadingSpaces(bLn);
            if (bTrim.length > 0 && bLead <= yamlIndent) break;
            blockLines.push(bLn);
            cur += 1;
          }
          const blockBody = blockLines.join('\n');
          if (blockBody.length > 3200) {
            const pad = ' '.repeat(yamlIndent + 2);
            const omitted = blockBody.length - 2000 - 700;
            keptLines.push(
              `${blockBody.slice(0, 2000)}\n${pad}...[truncated ${omitted} chars]...\n${blockBody.slice(blockBody.length - 700)}`
            );
          } else {
            for (const bLn of blockLines) keptLines.push(truncLine(bLn));
          }
          continue;
        }
        keptLines.push(truncLine(rawLn));
        cur += 1;
      }
      return cur;
    };

    let i = 0;
    while (i < lines.length) {
      const ln = lines[i];
      const trimmed = ln.trim();
      const lead = countLeadingSpaces(ln);

      if (/^# Subtest:(?:\s|$)/.test(trimmed) && i + 1 < lines.length) {
        const nextTrim = lines[i + 1].trim();
        const nextLead = countLeadingSpaces(lines[i + 1]);
        if (nextLead === lead && /^ok \d+\b/.test(nextTrim)) {
          i = skipYamlAfter(i + 2, nextLead);
          continue;
        }
      }

      if (/^ok \d+\b/.test(trimmed)) {
        i = skipYamlAfter(i + 1, lead);
        while (keptLines.length > 0) {
          const last = keptLines[keptLines.length - 1];
          const lastTrim = last.trim();
          const lastLead = countLeadingSpaces(last);
          if (/^1\.\.\d+$/.test(lastTrim) && lastLead > lead) {
            keptLines.pop();
            continue;
          }
          if (/^# Subtest:(?:\s|$)/.test(lastTrim) && lastLead === lead) {
            keptLines.pop();
          }
          break;
        }
        continue;
      }

      if (/^not ok \d+\b/.test(trimmed)) {
        keptLines.push(truncLine(ln));
        i = emitFailureYaml(i + 1, lead);
        continue;
      }

      keptLines.push(truncLine(ln));
      i += 1;
    }

    const focused = keptLines.join('\n').trim();
    if (focused.length <= maxChars) return focused;
    const headLen = Math.floor(maxChars * 0.72);
    const tailLen = Math.floor(maxChars * 0.24);
    return middleTruncateText(focused, headLen, tailLen, maxChars);
  }

  // Non-TAP smart compaction (Vitest / Jest / pytest / unittest / custom script)
  const mFail = clean.match(
    /^\s*(?:FAIL\b|FAILED\b|ERROR:\s|●\s|×\s|✕\s|✖\s|===+\s*(?:FAILURES|ERRORS)|AssertionError\b|[A-Za-z0-9_]*Error:|Traceback \(most recent call last\))/m
  );
  const startIdx = mFail && typeof mFail.index === 'number' ? Math.max(0, mFail.index - 200) : 0;
  const focused = startIdx > 0 ? clean.slice(startIdx).trimStart() : clean;
  if (focused.length <= maxChars) return focused;
  const headLen = Math.floor(maxChars * 0.72);
  const tailLen = Math.floor(maxChars * 0.24);
  return middleTruncateText(focused, headLen, tailLen, maxChars);
}

function formatBrokenUrlsSummary(brokenUrls = []) {
  return brokenUrls
    .slice(0, 5)
    .map((item) => {
      if (typeof item === 'string') return item;
      if (!item || typeof item !== 'object') return String(item);
      const u = item.url || 'unknown-url';
      const where = item.file ? ` (${item.file}${item.line ? ':' + item.line : ''})` : '';
      const why = item.status ? ` [HTTP ${item.status}]` : item.reason || item.error ? ` [${item.reason || item.error}]` : '';
      return `${u}${where}${why}`;
    })
    .join(', ');
}

export function formatAirTrafficBanner(airTraffic, cmt = '//') {
  if (!airTraffic || !Array.isArray(airTraffic.active_peers) || airTraffic.active_peers.length === 0) {
    return '';
  }
  const peers = airTraffic.active_peers;
  const lines = [
    `${cmt} === AIR-TRAFFIC CONTROL TOWER: ${peers.length} ACTIVE CONCURRENT SESSION(S) ON THIS CHECKOUT ===`,
  ];
  for (const p of peers.slice(0, 8)) {
    const who = p.owner ? `owner: ${p.owner}` : 'owner: cli';
    const age = typeof p.age_s === 'number' ? `; age: ${p.age_s}s` : '';
    const why = p.intent ? `; intent: "${p.intent}"` : '';
    const touched = Array.from(new Set([...(p.claimed_files || []), ...(p.staged_files || []), ...(p.files || [])]));
    const shardEntries = Object.entries(p.sharded_targets || {}).map(
      ([f, keys]) => `${f}[${(Array.isArray(keys) ? keys : []).slice(0, 6).join(',')}]`
    );
    const scopeSummary =
      touched.length > 0 || shardEntries.length > 0
        ? [...touched.slice(0, 10), ...shardEntries.slice(0, 6)].join(', ')
        : '(no files claimed yet)';
    lines.push(`${cmt} - tx '${p.tx_id}' (${who}${age}${why}) -> ${scopeSummary}`);
  }
  lines.push(
    `${cmt} Register planned targets first via swarm_claim (or swarm_tx_shard for disjoint keys in shared maps) so parallel windows never collide.`
  );
  return lines.join('\n');
}

function isCleanWalHeadOnDisk(repoRoot, relFile) {
  try {
    const absFile = path.join(repoRoot, relFile);
    if (!fs.existsSync(absFile) || !fs.statSync(absFile).isFile()) return false;
    const walDir = path.join(getRepoRuntimeDir(repoRoot), 'wal');
    if (!fs.existsSync(walDir)) return false;
    const walFiles = fs
      .readdirSync(walDir)
      .filter((f) => f.startsWith('wal-') && f.endsWith('.json'))
      .sort()
      .reverse();
    for (const wf of walFiles) {
      const doc = JSON.parse(fs.readFileSync(path.join(walDir, wf), 'utf8'));
      if (doc?.state !== 'COMMITTED') continue;
      const entry = (doc.entries || []).find((e) => e && e.rel === relFile);
      if (!entry) continue;
      if (entry.action !== 'write' || !entry.next_sha256) return false;
      const curSha = crypto.createHash('sha256').update(fs.readFileSync(absFile)).digest('hex');
      return curSha === entry.next_sha256;
    }
  } catch {}
  return false;
}

export class RepoEngine {
  constructor(repoRoot, opts = {}) {
    this.repo = path.resolve(repoRoot);
    const explicitAdapter = normalizeAdapterOverride(opts?.adapter);
    this.adapter = explicitAdapter || normalizeAdapterOverride(loadRepoSwarmConfig(this.repo)?.adapter) || null;
  }

  _detectStack(targetDir = this.repo) {
    return detectProjectStack(targetDir, this.adapter ? { adapter: this.adapter } : {});
  }

  _rpc(payload) {
    return rpcDaemon(this.repo, this.adapter ? { ...payload, adapter: this.adapter } : payload);
  }

  static assembleShards(args) {
    return assembleShardedContent(args);
  }

  async index() {
    return this._rpc({ op: 'index' });
  }

  async checkOverlay(overlay = {}) {
    return this._rpc({ op: 'check_overlay', overlay });
  }

  async txClaim(
    txId,
    { files = [], shards = {}, owner = null, ownerPid = null, intent = null, allowSharedTx = false, leaseTtlMs = null } = {}
  ) {
    return rpcDaemon(this.repo, {
      op: 'tx_claim',
      tx_id: txId,
      files,
      shards,
      owner,
      owner_pid: ownerPid,
      intent,
      allow_shared_tx: Boolean(allowSharedTx),
      lease_ttl_ms: leaseTtlMs,
    });
  }

  async txPut(
    txId,
    overlay = {},
    check = true,
    { expectedVersion = null, owner = null, ownerPid = null, intent = null, allowSharedTx = false, leaseTtlMs = null } = {}
  ) {
    return this._rpc({
      op: 'tx_put',
      tx_id: txId,
      overlay,
      check,
      expected_version: expectedVersion,
      owner,
      owner_pid: ownerPid,
      intent,
      allow_shared_tx: Boolean(allowSharedTx),
      lease_ttl_ms: leaseTtlMs,
    });
  }

  async txGet(txId) {
    return rpcDaemon(this.repo, { op: 'tx_get', tx_id: txId });
  }

  async txClear(txId = null, { owner = null, forceAll = false, respectActiveOwners = false } = {}) {
    return rpcDaemon(this.repo, {
      op: 'tx_clear',
      tx_id: txId,
      owner,
      force_all: Boolean(forceAll),
      respect_active_owners: Boolean(respectActiveOwners),
    });
  }

  async txList({ viewerOwner = null } = {}) {
    return rpcDaemon(this.repo, { op: 'tx_list', viewer_owner: viewerOwner });
  }

  async txShard(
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
    } = {}
  ) {
    return this._rpc({
      op: 'tx_shard',
      tx_id: txId,
      target,
      shard_key: shardKey,
      value,
      options,
      check,
      expected_version: expectedVersion,
      owner,
      owner_pid: ownerPid,
      intent,
      allow_shared_tx: Boolean(allowSharedTx),
      lease_ttl_ms: leaseTtlMs,
    });
  }

  async txCompose(txIds = null) {
    return this._rpc({ op: 'tx_compose', tx_ids: txIds });
  }

  async txRollback(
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
    } = {}
  ) {
    return this._rpc({
      op: 'tx_rollback',
      tx_id: txId,
      to_version: toVersion,
      steps,
      drop_files: dropFiles,
      drop_shards: dropShards,
      check: check !== false,
      expected_version: expectedVersion,
      owner,
      owner_pid: ownerPid,
      allow_shared_tx: Boolean(allowSharedTx),
    });
  }

  async _buildComposedWalProvenance(comp, composeTxIds, isOverriddenInOverlay) {
    const walShardMeta = {};
    const walSubTxs = {};
    const rebased = Array.isArray(comp?.rebased_shards) ? [...comp.rebased_shards] : [];
    const disjoint =
      comp && comp.disjoint_overlay && typeof comp.disjoint_overlay === 'object' ? comp.disjoint_overlay : {};

    const prov =
      comp && comp.provenance && typeof comp.provenance === 'object' && !Array.isArray(comp.provenance)
        ? comp.provenance
        : null;
    const candidateSubMap = prov ? prov.sub_txs || prov.subTxs || prov.txs || prov.by_tx || null : null;
    let rawSubMap =
      candidateSubMap && typeof candidateSubMap === 'object' && !Array.isArray(candidateSubMap)
        ? candidateSubMap
        : null;
    if (
      !rawSubMap &&
      prov &&
      composeTxIds.some(
        (cid) =>
          prov[cid] &&
          typeof prov[cid] === 'object' &&
          (Array.isArray(prov[cid].exclusive_files) || (prov[cid].shards && typeof prov[cid].shards === 'object'))
      )
    ) {
      rawSubMap = prov;
    }

    const hasValidSubTxs = (subMap) => {
      if (!subMap || typeof subMap !== 'object' || Array.isArray(subMap)) return false;
      let sawAny = false;
      for (const cid of composeTxIds) {
        if (!Object.prototype.hasOwnProperty.call(subMap, cid)) continue;
        const item = subMap[cid];
        if (!item || typeof item !== 'object' || !Array.isArray(item.exclusive_files)) return false;
        sawAny = true;
        if (item.shards && typeof item.shards === 'object') {
          if (Array.isArray(item.shards)) return false;
          for (const sVal of Object.values(item.shards)) {
            if (!sVal || typeof sVal !== 'object' || Array.isArray(sVal) || !('entries' in sVal)) {
              return false;
            }
          }
        }
      }
      return sawAny;
    };

    if (rawSubMap && hasValidSubTxs(rawSubMap)) {
      const rawShardMap =
        prov.shards || prov.shard_meta || prov.shardMeta || prov.shard_sources || comp.shard_meta || null;
      if (rawShardMap && typeof rawShardMap === 'object' && !Array.isArray(rawShardMap)) {
        for (const [rel, sInfo] of Object.entries(rawShardMap)) {
          if (isOverriddenInOverlay(rel) || !Object.prototype.hasOwnProperty.call(disjoint, rel)) continue;
          if (
            sInfo &&
            typeof sInfo === 'object' &&
            !Array.isArray(sInfo) &&
            sInfo.entries &&
            typeof sInfo.entries === 'object'
          ) {
            walShardMeta[rel] = {
              options: sInfo.options && typeof sInfo.options === 'object' ? { ...sInfo.options } : {},
              entries: { ...sInfo.entries },
            };
          }
        }
      }
      const preseededShardRels = new Set(Object.keys(walShardMeta));

      for (const cid of composeTxIds) {
        if (!Object.prototype.hasOwnProperty.call(rawSubMap, cid)) continue;
        const sub = rawSubMap[cid] && typeof rawSubMap[cid] === 'object' ? rawSubMap[cid] : {};
        const subShards = {};
        if (sub.shards && typeof sub.shards === 'object' && !Array.isArray(sub.shards)) {
          for (const [rel, sInfo] of Object.entries(sub.shards)) {
            if (isOverriddenInOverlay(rel) || !Object.prototype.hasOwnProperty.call(disjoint, rel)) continue;
            if (!sInfo || typeof sInfo !== 'object') continue;
            const opts = sInfo.options && typeof sInfo.options === 'object' ? { ...sInfo.options } : {};
            const ents = sInfo.entries && typeof sInfo.entries === 'object' ? { ...sInfo.entries } : {};
            subShards[rel] = { options: opts, entries: ents };
            if (!preseededShardRels.has(rel)) {
              if (!walShardMeta[rel]) {
                walShardMeta[rel] = { options: { ...opts }, entries: { ...ents } };
              } else {
                walShardMeta[rel] = {
                  options: { ...walShardMeta[rel].options, ...opts },
                  entries: { ...walShardMeta[rel].entries, ...ents },
                };
              }
            }
          }
        }
        const excl = Array.isArray(sub.exclusive_files)
          ? sub.exclusive_files
              .filter(
                (rel) =>
                  typeof rel === 'string' &&
                  !isOverriddenInOverlay(rel) &&
                  !Object.prototype.hasOwnProperty.call(subShards, rel)
              )
              .sort()
          : [];
        walSubTxs[cid] = {
          state: 'COMMITTED',
          exclusive_files: excl,
          shards: subShards,
        };
      }

      return { walShardMeta, walSubTxs, rebasedShards: rebased };
    }

    // Defensive fallback when comp.provenance is absent: inspect txGet(cid) for each cid in composeTxIds
    const txRecords = new Map();
    const fileTouchers = new Map();
    for (const cid of composeTxIds) {
      const t = await this.txGet(cid);
      if (!t || !t.exists) continue;
      txRecords.set(cid, t);
      if (Array.isArray(t.rebased_shards)) {
        rebased.push(...t.rebased_shards);
      }
      for (const rel of Object.keys(t.overlay || {})) {
        if (!fileTouchers.has(rel)) fileTouchers.set(rel, []);
        fileTouchers.get(rel).push(cid);
      }
    }

    const exclByCid = new Map();
    const shardsByCid = new Map();
    for (const cid of txRecords.keys()) {
      exclByCid.set(cid, []);
      shardsByCid.set(cid, {});
    }

    for (const rel of Object.keys(disjoint).sort()) {
      if (isOverriddenInOverlay(rel)) continue;
      const touchers = fileTouchers.get(rel) || [];
      if (touchers.length === 0) continue;
      const allSharded = touchers.every((cid) => {
        const t = txRecords.get(cid);
        return Boolean(
          t && t.overlay && t.overlay[rel] !== null && t.shards && Object.prototype.hasOwnProperty.call(t.shards, rel)
        );
      });
      if (allSharded) {
        let mergedOpts = {};
        const mergedEnts = {};
        for (const cid of touchers) {
          const sInfo = txRecords.get(cid).shards[rel];
          const opts = sInfo?.options && typeof sInfo.options === 'object' ? { ...sInfo.options } : {};
          const ents = sInfo?.entries && typeof sInfo.entries === 'object' ? { ...sInfo.entries } : {};
          mergedOpts = { ...mergedOpts, ...opts };
          Object.assign(mergedEnts, ents);
          shardsByCid.get(cid)[rel] = { options: opts, entries: ents };
        }
        walShardMeta[rel] = { options: mergedOpts, entries: mergedEnts };
      } else if (touchers.length === 1) {
        exclByCid.get(touchers[0]).push(rel);
      }
    }

    for (const cid of composeTxIds) {
      if (!txRecords.has(cid)) continue;
      walSubTxs[cid] = {
        state: 'COMMITTED',
        exclusive_files: (exclByCid.get(cid) || []).sort(),
        shards: shardsByCid.get(cid) || {},
      };
    }

    return { walShardMeta, walSubTxs, rebasedShards: rebased };
  }

  async _getAirTrafficSafe({ viewerOwner = null, excludeTxId = null } = {}) {
    try {
      const txRes = await this.txList({ viewerOwner });
      let activeSessions = [];
      let activePeers = [];
      let rawAirTraffic = null;

      if (txRes && txRes.air_traffic && typeof txRes.air_traffic === 'object') {
        rawAirTraffic = txRes.air_traffic;
        activeSessions = Array.isArray(rawAirTraffic.active_sessions) ? [...rawAirTraffic.active_sessions] : [];
        activePeers = Array.isArray(rawAirTraffic.active_peers) ? [...rawAirTraffic.active_peers] : [];
      } else if (Array.isArray(txRes?.transactions)) {
        const now = Date.now();
        activeSessions = txRes.transactions
          .filter((t) => t && t.lease_active !== false)
          .map((t) => {
            const files = Array.isArray(t.files) ? t.files : [];
            return {
              ...t,
              owner: t.owner ?? null,
              intent: t.intent ?? null,
              age_s:
                typeof t.age_s === 'number'
                  ? t.age_s
                  : typeof t.updated_at_ms === 'number'
                    ? Math.max(0, Math.round((now - t.updated_at_ms) / 1000))
                    : 0,
              claimed_files: Array.isArray(t.claimed_files) ? t.claimed_files : [],
              staged_files: Array.isArray(t.staged_files) ? t.staged_files : files,
              files,
              sharded_targets: t.sharded_targets && typeof t.sharded_targets === 'object' ? t.sharded_targets : {},
            };
          });
        activePeers = activeSessions.filter((s) => !(viewerOwner && s.owner && s.owner === viewerOwner));
      }

      if (excludeTxId) {
        activePeers = activePeers.filter((s) => s && s.tx_id !== excludeTxId);
      }

      return {
        ...(rawAirTraffic || {}),
        active_session_count:
          rawAirTraffic && typeof rawAirTraffic.active_session_count === 'number'
            ? rawAirTraffic.active_session_count
            : activeSessions.length,
        active_peer_count: activePeers.length,
        active_sessions: activeSessions,
        active_peers: activePeers,
      };
    } catch {
      return {
        active_session_count: 0,
        active_peer_count: 0,
        active_sessions: [],
        active_peers: [],
      };
    }
  }

  async _getBaselineErrorSet() {
    if (this._baselineErrSet) return this._baselineErrSet;
    const base = await this.checkOverlay({});
    const set = new Set();
    for (const e of [...(base.overlay_errors || []), ...(base.downstream_errors || [])]) {
      if (e?.file && e?.msg) set.add(`${e.file}::${e.msg}`);
    }
    this._baselineErrSet = set;
    return set;
  }

  async discoverBlastRadius(stubOverlay = {}) {
    const baseErrs = await this._getBaselineErrorSet();
    const chk = await this.checkOverlay(stubOverlay);
    const brokenSrcMap = new Map();
    const brokenTests = new Set();
    let ignoredPreexisting = 0;
    for (const err of chk.downstream_errors || []) {
      if (!err?.file) continue;
      if (!(err.file in (stubOverlay || {})) && baseErrs.has(`${err.file}::${err.msg}`)) {
        ignoredPreexisting += 1;
        continue;
      }
      if (isTestPath(err.file)) {
        brokenTests.add(err.file);
      } else if (!isAmbientShim(err.file)) {
        if (!brokenSrcMap.has(err.file)) brokenSrcMap.set(err.file, []);
        brokenSrcMap.get(err.file).push(`L${err.line}: ${err.msg}`);
      }
    }
    const overlayOk = (chk.overlay_errors || []).length === 0;
    return {
      overlay_ok: overlayOk,
      all_ok: overlayOk && brokenSrcMap.size === 0 && brokenTests.size === 0,
      elapsed_ms: chk.elapsed_ms,
      preexisting_errors_ignored: ignoredPreexisting,
      overlay_errors: chk.overlay_errors || [],
      broken_src_callers: Array.from(brokenSrcMap.entries())
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([file, errors]) => ({ file, errors: errors.slice(0, 8) })),
      broken_test_callers: Array.from(brokenTests).sort(),
    };
  }

  _loadRepoTsConfig() {
    if (this._tsConfigCache) return this._tsConfigCache;
    const rules = [];
    let baseDir = '';
    let compilerOptions = {};
    let configOk = false;
    let configError = null;
    let synthesizedJs = false;
    const stack = this._detectStack();
    const viteAliases = extractViteConfigPaths(this.repo).paths;
    const tsCfgPath = path.join(this.repo, 'tsconfig.json');
    const jsCfgPath = path.join(this.repo, 'jsconfig.json');
    const cfgPath = fs.existsSync(tsCfgPath) ? tsCfgPath : fs.existsSync(jsCfgPath) ? jsCfgPath : null;

    if (cfgPath) {
      try {
        const req = createRequire(import.meta.url);
        const ts = req(resolveTsLib(this.repo));
        const readRes = ts.readConfigFile(cfgPath, ts.sys.readFile);
        if (readRes.error) {
          configError = ts.flattenDiagnosticMessageText(readRes.error.messageText, ' ');
        } else {
          const parsed = ts.parseJsonConfigFileContent(readRes.config, ts.sys, this.repo, undefined, cfgPath);
          compilerOptions = { ...(parsed.options || {}) };
          // Follow Vite `tsconfig.app.json` references when root `tsconfig.json` has `"files": []`
          if (parsed.fileNames.length === 0 && Array.isArray(readRes.config?.references)) {
            for (const ref of readRes.config.references) {
              if (!ref?.path) continue;
              let refPath = path.resolve(this.repo, ref.path);
              if (fs.existsSync(refPath) && fs.statSync(refPath).isDirectory()) {
                refPath = path.join(refPath, 'tsconfig.json');
              }
              if (fs.existsSync(refPath)) {
                const rRead = ts.readConfigFile(refPath, ts.sys.readFile);
                if (!rRead.error) {
                  const rParsed = ts.parseJsonConfigFileContent(
                    rRead.config,
                    ts.sys,
                    path.dirname(refPath),
                    undefined,
                    refPath
                  );
                  if (ref.path.includes('app') || Object.keys(compilerOptions.paths || {}).length === 0) {
                    compilerOptions = { ...compilerOptions, ...rParsed.options };
                  }
                }
              }
            }
          }
          configOk = true;
        }
      } catch (err) {
        configError = String(err && err.message ? err.message : err);
      }
    } else if (stack.supported) {
      // Zero-tsconfig Vite / React / Vanilla ESM / Node `.js`, `.mjs` & `.jsx` repository (or Python)
      configOk = true;
      synthesizedJs = stack.adapter !== 'python';
    }

    const mergedPaths = { ...viteAliases, ...(compilerOptions.paths || {}) };
    const baseAbs = compilerOptions.baseUrl
      ? path.resolve(this.repo, compilerOptions.baseUrl)
      : compilerOptions.pathsBasePath
        ? path.resolve(compilerOptions.pathsBasePath)
        : this.repo;
    const relBase = toPosix(path.relative(this.repo, baseAbs));
    baseDir = relBase === '.' ? '' : relBase.replace(/^\.\/?/, '');
    for (const [pat, targets] of Object.entries(mergedPaths)) {
      if (!Array.isArray(targets) || targets.length === 0) continue;
      const star = pat.indexOf('*');
      if (star >= 0) {
        rules.push({ prefix: pat.slice(0, star), suffix: pat.slice(star + 1), targets, wildcard: true });
      } else {
        rules.push({ prefix: pat, suffix: '', targets, wildcard: false });
      }
    }

    this._tsConfigCache = { baseDir, rules, compilerOptions, configOk, configError, synthesizedJs, stack };
    return this._tsConfigCache;
  }

  _loadPathRules() {
    const { baseDir, rules } = this._loadRepoTsConfig();
    return { baseDir, rules };
  }

  resolveTestTimeoutMs(runnerKind = 'vitest', explicitTimeoutMs = null) {
    const direct = parseDurationMs(explicitTimeoutMs);
    if (direct !== null) return direct;
    const envVal = parseDurationMs(
      process.env.SWARM_REPO_TEST_TIMEOUT_MS || process.env.SWARM_TEST_TIMEOUT_MS || null
    );
    if (envVal !== null) return envVal;
    const repoCfg = loadRepoSwarmConfig(this.repo);
    const cfgVal = parseDurationMs(repoCfg.testTimeoutMs ?? repoCfg.timeoutMs ?? null);
    if (cfgVal !== null) return cfgVal;
    return ['node', 'pytest', 'unittest'].includes(runnerKind)
      ? DEFAULT_NODE_TEST_TIMEOUT_MS
      : DEFAULT_VITEST_JEST_TIMEOUT_MS;
  }

  detectTestRunner(targetRoot = this.repo, { projects = null } = {}) {
    if (this._detectStack().adapter === 'python') {
      return detectPythonTestRunner(this.repo, targetRoot);
    }

    const repoCfg = loadRepoSwarmConfig(this.repo);
    const envOverride = process.env.SWARM_REPO_TEST_RUNNER;
    let explicit = envOverride ? envOverride.trim().toLowerCase() : null;
    if (!explicit && repoCfg.testRunner) {
      explicit = String(repoCfg.testRunner).trim().toLowerCase();
    }

    let pkg = {};
    const targetPkgPath = targetRoot ? path.join(targetRoot, 'package.json') : null;
    const pkgPath = targetPkgPath && fs.existsSync(targetPkgPath) ? targetPkgPath : path.join(this.repo, 'package.json');
    if (fs.existsSync(pkgPath)) {
      try {
        pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      } catch {}
    }

    const explicitProjects =
      normalizeProjectList(projects) ||
      normalizeProjectList(process.env.SWARM_VITEST_PROJECTS || process.env.SWARM_REPO_VITEST_PROJECTS) ||
      normalizeProjectList(repoCfg.projects || repoCfg.vitestProjects);
    const cfgExtraArgs = Array.isArray(repoCfg.testArgs)
      ? repoCfg.testArgs.map((a) => String(a)).filter(Boolean)
      : [];

    const buildVitestRunner = (bin) => {
      const scriptCfg = extractVitestScriptConfig(pkg);
      const activeProjects = explicitProjects || scriptCfg.projects;
      const projectArgs = [];
      for (const p of activeProjects) projectArgs.push('--project', p);
      return {
        kind: 'vitest',
        bin,
        projects: activeProjects,
        extraArgs: [...projectArgs, ...scriptCfg.otherArgs, ...cfgExtraArgs],
      };
    };

    const findBin = (binName) => {
      const searchRoots = [
        targetRoot,
        this.repo,
        path.resolve(this.repo, '..'),
        path.resolve(this.repo, '../..'),
      ];
      for (const base of searchRoots) {
        if (!base) continue;
        const p = path.join(base, 'node_modules', '.bin', process.platform === 'win32' ? `${binName}.cmd` : binName);
        if (fs.existsSync(p)) return p;
      }
      return null;
    };

    const vitestBin = findBin('vitest');
    const jestBin = findBin('jest');
    const testScript = String(pkg?.scripts?.test || '').trim();

    if (explicit === 'vitest' && vitestBin) return buildVitestRunner(vitestBin);
    if (explicit === 'jest' && jestBin) return { kind: 'jest', bin: jestBin, projects: [], extraArgs: cfgExtraArgs };
    if (explicit === 'node') return { kind: 'node', bin: process.execPath, projects: [], extraArgs: cfgExtraArgs };
    if (explicit === 'script') {
      return {
        kind: 'script',
        bin: detectPackageManager(this.repo, findEnclosingWorkspaceRoot(this.repo)),
        script: testScript,
        projects: [],
        extraArgs: cfgExtraArgs,
      };
    }

    const allDeps = { ...(pkg?.dependencies || {}), ...(pkg?.devDependencies || {}) };
    const hasVitestCfg = ['vitest.config.ts', 'vitest.config.mts', 'vitest.config.js', 'vitest.config.mjs'].some((f) =>
      fs.existsSync(path.join(this.repo, f))
    );
    const hasJestCfg = ['jest.config.ts', 'jest.config.js', 'jest.config.mjs', 'jest.config.cjs', 'jest.config.json'].some(
      (f) => fs.existsSync(path.join(this.repo, f))
    );

    if (vitestBin && (hasVitestCfg || /\bvitest\b/.test(testScript) || ('vitest' in allDeps && !/\bnode\s+--test\b/.test(testScript)))) {
      return buildVitestRunner(vitestBin);
    }
    if (jestBin && (hasJestCfg || /\bjest\b/.test(testScript) || ('jest' in allDeps && !/\bnode\s+--test\b/.test(testScript)))) {
      return { kind: 'jest', bin: jestBin, projects: [], extraArgs: cfgExtraArgs };
    }
    if (
      testScript &&
      !/no test specified/i.test(testScript) &&
      !/\bvitest\b|\bjest\b|\bnode\b[^\n&|;]*\s--test\b/.test(testScript)
    ) {
      return {
        kind: 'script',
        bin: detectPackageManager(this.repo, findEnclosingWorkspaceRoot(this.repo)),
        script: testScript,
        projects: [],
        extraArgs: cfgExtraArgs,
      };
    }
    return { kind: 'node', bin: process.execPath, projects: [], extraArgs: cfgExtraArgs };
  }

  resolveImportCandidate(relFile, spec, knownMap = null) {
    const cleanSpec = String(spec || '').replace(/\?.*$/, '');
    if (!cleanSpec) return null;
    let rawRel = null;
    if (cleanSpec.startsWith('.')) {
      const baseDir = path.posix.dirname(toPosix(relFile));
      rawRel = path.posix.normalize(path.posix.join(baseDir, cleanSpec));
    } else {
      const { baseDir, rules } = this._loadPathRules();
      for (const r of rules) {
        if (r.wildcard && cleanSpec.startsWith(r.prefix) && cleanSpec.endsWith(r.suffix)) {
          const mid = cleanSpec.slice(r.prefix.length, cleanSpec.length - r.suffix.length);
          const t0 = r.targets[0].replace('*', mid).replace(/^\.\//, '');
          rawRel = path.posix.normalize(baseDir ? path.posix.join(baseDir, t0) : t0);
          break;
        } else if (!r.wildcard && cleanSpec === r.prefix) {
          const t0 = r.targets[0].replace(/^\.\//, '');
          rawRel = path.posix.normalize(baseDir ? path.posix.join(baseDir, t0) : t0);
          break;
        }
      }
    }
    if (!rawRel || rawRel.startsWith('..')) return null;

    const bases = [rawRel];
    const jsStem = rawRel.match(/^(.*)\.(js|jsx|mjs|cjs)$/i);
    if (jsStem) bases.push(jsStem[1]);

    const exts = ['', '.ts', '.tsx', '.mts', '.cts', '.jsx', '.js', '.mjs', '.cjs', '/index.ts', '/index.tsx', '/index.jsx', '/index.js', '/index.mjs'];
    for (const base of bases) {
      for (const ext of exts) {
        const cand = base + ext;
        if (knownMap && cand in knownMap) return cand;
        const diskP = path.join(this.repo, cand);
        if (fs.existsSync(diskP) && fs.statSync(diskP).isFile()) return cand;
      }
    }
    return null;
  }

  extractRepoImports(relFile, code, knownMap = null, opts = {}) {
    if (String(relFile || '').endsWith('.py')) {
      return extractPythonImports(relFile, code, knownMap);
    }
    const { runtimeOnly = false } = opts || {};
    const out = [];
    const text = String(code || '');
    const addSpec = (spec) => {
      const resolved = this.resolveImportCandidate(relFile, spec, knownMap);
      if (resolved && !out.includes(resolved)) out.push(resolved);
    };

    const esmRe = /\b(import|export)\b([^'"]*?)\bfrom\s+['"]([^'"]+)['"]/g;
    let m;
    while ((m = esmRe.exec(text)) !== null) {
      const clause = m[2] || '';
      if (runtimeOnly && /^\s+type\b/.test(clause)) continue;
      addSpec(m[3]);
    }
    const sideRe = /\bimport\s+['"]([^'"]+)['"]/g;
    while ((m = sideRe.exec(text)) !== null) {
      addSpec(m[1]);
    }
    const dynRe = /\b(?:require|import)\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
    while ((m = dynRe.exec(text)) !== null) {
      addSpec(m[1]);
    }
    return out;
  }

  formatDtsBlock(rel, info, maxImportersShown = 6) {
    const isPy = String(rel || '').endsWith('.py');
    const cmt = isPy ? '#' : '//';
    const allImps = [...(info.local_imports || []), ...(info.external_imports || [])];
    const imps = allImps.length > 0 ? allImps.join(', ') : 'none';
    const srcImporters = (info.importers || []).filter((x) => !isTestPath(x));
    let callersNote;
    if (srcImporters.length === 0) {
      callersNote = '0 src callers';
    } else if (srcImporters.length <= maxImportersShown) {
      callersNote = `imported by: ${srcImporters.join(', ')}`;
    } else {
      callersNote = `imported by ${srcImporters.length} src modules (checked in RAM)`;
    }
    const dts = info.exports_dts || `${cmt} (no exports)`;
    return `${cmt} FILE: ${rel} (${info.lines} lines; imports: ${imps}; ${callersNote})\n${dts}`;
  }

  async compactRepoMap(idx = null, includeTests = false) {
    const indexObj = idx || (await this.index());
    const files = indexObj.files || {};
    const blocks = [];
    for (const rel of Object.keys(files).sort()) {
      if (isAmbientShim(rel)) continue;
      if (!includeTests && isTestPath(rel)) continue;
      blocks.push(this.formatDtsBlock(rel, files[rel]));
    }
    return blocks.join('\n\n');
  }

  static extractLocalImports(relFile, code) {
    if (String(relFile || '').endsWith('.py')) {
      return extractPythonImports(relFile, code, null);
    }
    const out = [];
    const baseDir = path.posix.dirname(toPosix(relFile));
    const re = /(?:import|export)\b[^'"]*?from\s+['"](\.[^'"]+)['"]/g;
    let m;
    while ((m = re.exec(code)) !== null) {
      let norm = path.posix.normalize(path.posix.join(baseDir, m[1]));
      if (!/\.(ts|tsx|mts|cts)$/.test(norm)) norm += '.ts';
      if (!out.includes(norm)) out.push(norm);
    }
    return out;
  }

  async sliceForTicket(
    ticketText,
    idx = null,
    { maxSeedFiles = 18, maxReverseFanout = 8, viewerOwner = null, excludeTxId = null } = {}
  ) {
    const indexObj = idx || (await this.index());
    const files = indexObj.files || {};
    const srcFiles = {};
    for (const [rel, info] of Object.entries(files)) {
      if (!isTestPath(rel) && !isAmbientShim(rel)) srcFiles[rel] = info;
    }
    const fullMap = await this.compactRepoMap(indexObj, false);
    const allSrcKeys = Object.keys(srcFiles).sort();
    const airTraffic = await this._getAirTrafficSafe({ viewerOwner, excludeTxId });
    const sliceCmt = allSrcKeys.length > 0 && allSrcKeys.every((k) => k.endsWith('.py')) ? '#' : '//';
    const banner = formatAirTrafficBanner(airTraffic, sliceCmt);
    if (allSrcKeys.length <= 16) {
      const finalText = banner ? `${banner}\n\n${fullMap}` : fullMap;
      return {
        text: finalText,
        selected_files: allSrcKeys,
        total_src_files: allSrcKeys.length,
        full_chars: fullMap.length,
        sliced_chars: finalText.length,
        air_traffic: airTraffic,
      };
    }

    const ticketStr = String(ticketText || '');
    const ticketLower = ticketStr.toLowerCase();
    const explicitFileMentions = new Set();
    for (const fm of ticketStr.matchAll(/[A-Za-z0-9_./-]+\.(?:tsx?|jsx?|mts|cts|mjs|cjs|py|pyi)\b/gi)) {
      const normMention = fm[0].replace(/^[./]+/, '').toLowerCase();
      if (normMention) {
        explicitFileMentions.add(normMention);
        const mentionBase = path.posix.basename(normMention);
        if (mentionBase) explicitFileMentions.add(mentionBase);
      }
    }

    const GENERIC_BASENAMES = new Set([
      'index.ts',
      'index.tsx',
      'index.js',
      'index.jsx',
      'index.mjs',
      'page.tsx',
      'page.jsx',
      'page.ts',
      'layout.tsx',
      'layout.jsx',
      'route.ts',
      'route.js',
      'loading.tsx',
      'error.tsx',
      'default.tsx',
      'template.tsx',
      'types.ts',
      'utils.ts',
      'helpers.ts',
      'constants.ts',
      'config.ts',
      'service.ts',
      'handlers.ts',
      '__init__.py',
      'conftest.py',
      'main.py',
      'app.py',
      'models.py',
      'utils.py',
    ]);

    const rawWords = ticketStr.match(/[A-Za-z_][A-Za-z0-9_]{3,}/g) || [];
    const wordsExact = new Set(rawWords);
    const wordsLower = new Set(rawWords.map((w) => w.toLowerCase()));
    const compoundStems = new Set();
    for (const cm of ticketStr.matchAll(/[A-Za-z0-9]+(?:[-_][A-Za-z0-9]+)+/g)) {
      const norm = cm[0].toLowerCase().replace(/[^a-z0-9]/g, '');
      if (norm.length >= 5) compoundStems.add(norm);
    }
    for (const cm of ticketStr.matchAll(/[A-Za-z]+(?:[A-Z][a-z0-9]+)+/g)) {
      const norm = cm[0].toLowerCase().replace(/[^a-z0-9]/g, '');
      if (norm.length >= 5) compoundStems.add(norm);
    }

    const basenameCounts = new Map();
    const stemCounts = new Map();
    for (const rel of allSrcKeys) {
      const bLower = path.posix.basename(rel).toLowerCase();
      basenameCounts.set(bLower, (basenameCounts.get(bLower) || 0) + 1);
      const sNorm = bLower.replace(/\.[a-z0-9]+$/i, '').replace(/[^a-z0-9]/g, '');
      if (sNorm) stemCounts.set(sNorm, (stemCounts.get(sNorm) || 0) + 1);
    }

    const scored = [];
    const rawScores = new Map();

    for (const [rel, info] of Object.entries(srcFiles)) {
      let score = 0;
      let explicitHit = false;
      const relLower = rel.toLowerCase();
      const parts = rel.split('/');
      const base = parts[parts.length - 1];
      const baseLower = base.toLowerCase();
      const rawStemLower = baseLower.replace(/\.[a-z0-9]+$/i, '');
      const stemNorm = rawStemLower.replace(/[^a-z0-9]/g, '');
      const isSpecificBasename = !GENERIC_BASENAMES.has(baseLower) && (basenameCounts.get(baseLower) || 0) <= 3;
      const isSpecificStem = !GENERIC_BASENAMES.has(baseLower) && (stemCounts.get(stemNorm) || 0) <= 3;

      if (ticketLower.includes(relLower)) {
        score += 240;
        explicitHit = true;
      } else if (parts.length >= 2 && ticketLower.includes(parts.slice(-2).join('/').toLowerCase())) {
        score += 190;
        explicitHit = true;
      } else if (explicitFileMentions.has(baseLower) && isSpecificBasename) {
        score += 175;
        explicitHit = true;
      } else if (isSpecificStem && stemNorm.length >= 5 && compoundStems.has(stemNorm)) {
        score += 115;
      } else if (isSpecificStem && rawStemLower.length >= 5 && wordsLower.has(rawStemLower)) {
        score += 70;
      }

      const dts = info.exports_dts || '';
      const exportedSyms = [];
      if (rel.endsWith('.py')) {
        for (const sm of dts.matchAll(PY_EXPORT_SYM_RE)) {
          const sym = sm[1] || sm[2];
          if (sym) exportedSyms.push(sym);
        }
      } else {
        for (const sm of dts.matchAll(EXPORT_SYM_RE)) {
          if (sm[1]) exportedSyms.push(sm[1]);
        }
      }

      let symBoost = 0;
      for (const sym of exportedSyms) {
        const symNorm = sym.toLowerCase().replace(/[^a-z0-9]/g, '');
        if (sym.length >= 4 && wordsExact.has(sym)) {
          symBoost += 55;
        } else if (symNorm.length >= 5 && compoundStems.has(symNorm)) {
          symBoost += 85;
        } else if (sym.length >= 5 && wordsLower.has(sym.toLowerCase())) {
          symBoost += 35;
        }
      }
      score += Math.min(120, symBoost);

      if (score > 0) rawScores.set(rel, score);
      if (explicitHit || score >= 45) scored.push([score, rel, explicitHit]);
    }

    scored.sort((a, b) => (b[2] ? 1 : 0) - (a[2] ? 1 : 0) || b[0] - a[0] || a[1].localeCompare(b[1]));
    let seeds = scored.slice(0, maxSeedFiles).map((x) => x[1]);
    if (seeds.length === 0) {
      seeds = allSrcKeys
        .filter((rel) =>
          [
            'contract',
            'types.ts',
            'cli.ts',
            'gateway.ts',
            'router.ts',
            'index.ts',
            'index.js',
            'index.mjs',
            'main.py',
            'app.py',
            'models.py',
            'schemas.py',
            '__init__.py',
          ].some((k) => rel.includes(k))
        )
        .slice(0, maxSeedFiles);
    }

    const selected = new Set(seeds);
    for (const s of seeds) {
      const info = srcFiles[s] || {};
      const locImps = (info.local_imports || []).filter((dep) => dep in srcFiles);
      if (locImps.length <= 6) {
        for (const dep of locImps) selected.add(dep);
      } else {
        for (const dep of locImps) {
          if (
            dep.includes('contract') ||
            dep.endsWith('types.ts') ||
            dep.endsWith('models.py') ||
            dep.endsWith('schemas.py') ||
            (rawScores.get(dep) || 0) > 0
          ) {
            selected.add(dep);
          }
        }
      }
      const srcCallers = (info.importers || []).filter((c) => c in srcFiles);
      if (srcCallers.length <= maxReverseFanout) {
        for (const c of srcCallers) selected.add(c);
      }
    }

    for (const s of Array.from(selected)) {
      for (const dep of srcFiles[s]?.local_imports || []) {
        if (dep in srcFiles && CONTRACT_PATH_RE.test(dep)) {
          selected.add(dep);
        }
      }
    }

    const ordered = Array.from(selected).sort();
    const blocks = ordered.map((rel) => this.formatDtsBlock(rel, srcFiles[rel]));
    const omitted = allSrcKeys.filter((rel) => !selected.has(rel));
    if (omitted.length > 0) {
      const byDir = new Map();
      for (const rel of omitted) {
        const parts = rel.split('/');
        const dkey = parts.length > 3 ? parts.slice(0, 3).join('/') : path.posix.dirname(rel) || '.';
        byDir.set(dkey, (byDir.get(dkey) || 0) + 1);
      }
      const dirSummary = Array.from(byDir.entries())
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([d, c]) => `${d} (${c} files)`)
        .join(', ');
      const cmt = allSrcKeys.length > 0 && allSrcKeys.every((k) => k.endsWith('.py')) ? '#' : '//';
      blocks.push(
        `${cmt} UNTOUCHED REPO DIRECTORIES (${omitted.length} of ${allSrcKeys.length} src files omitted from prompt; still typechecked in RAM by check_overlay):\n${cmt}   ${dirSummary}`
      );
    }

    const slicedText = blocks.join('\n\n');
    const finalText = banner ? `${banner}\n\n${slicedText}` : slicedText;
    return {
      text: finalText,
      selected_files: ordered,
      total_src_files: allSrcKeys.length,
      full_chars: fullMap.length,
      sliced_chars: finalText.length,
      air_traffic: airTraffic,
    };
  }

  async sliceForTargets(
    targetPaths,
    stubs = {},
    idx = null,
    { includeImporters = true, maxImporters = 4, viewerOwner = null, excludeTxId = null } = {}
  ) {
    const indexObj = idx || (await this.index());
    const files = indexObj.files || {};
    const safeStubs = stubs || {};
    const knownMap = { ...files, ...safeStubs };
    const rawTargets = (targetPaths || []).map((p) => toPosix(String(p || '')).replace(/^\.\//, ''));
    const indexedNonShimKeys = Object.keys(files).filter((k) => !isAmbientShim(k));
    const ambiguousMatches = {};
    const targets = rawTargets.map((t) => {
      if (!t || t in files || t in safeStubs || fs.existsSync(path.join(this.repo, t))) {
        return t;
      }
      const exactSuffixMatches = indexedNonShimKeys.filter((k) => k === t || k.endsWith('/' + t));
      if (exactSuffixMatches.length === 1) {
        return exactSuffixMatches[0];
      }
      const ciSuffixMatches =
        exactSuffixMatches.length > 1
          ? exactSuffixMatches
          : indexedNonShimKeys.filter(
              (k) => k.toLowerCase() === t.toLowerCase() || k.toLowerCase().endsWith('/' + t.toLowerCase())
            );
      if (ciSuffixMatches.length === 1) {
        return ciSuffixMatches[0];
      }
      if (ciSuffixMatches.length > 1) {
        ambiguousMatches[t] = ciSuffixMatches.sort().slice(0, 10);
      }
      return t;
    });
    const directDeps = new Set();
    const siblingTestHints = [];

    for (const t of targets) {
      if (t in stubs) {
        for (const dep of this.extractRepoImports(t, stubs[t], knownMap)) directDeps.add(dep);
      }
      if (t in files) {
        for (const dep of files[t].local_imports || []) directDeps.add(dep);
        if (includeImporters) {
          const srcImporters = (files[t].importers || []).filter((x) => !isTestPath(x));
          if (srcImporters.length <= maxImporters) {
            for (const imp of srcImporters) directDeps.add(imp);
          }
        }
      } else if (!(t in stubs)) {
        const diskAbs = path.join(this.repo, t);
        if (fs.existsSync(diskAbs) && fs.statSync(diskAbs).isFile()) {
          try {
            const diskCode = fs.readFileSync(diskAbs, 'utf8');
            for (const dep of this.extractRepoImports(t, diskCode, knownMap)) directDeps.add(dep);
          } catch {}
        }
      }

      // When slicing for an unindexed or brand-new test target (e.g. `tests/array/windowed.test.ts` or `tests/test_billing.py`),
      // infer its matching `src/...` subject module(s) by stem and surface 1 sibling test import header.
      if (isTestPath(t)) {
        const noExt = t
          .replace(/\.(?:test|spec)\.(?:tsx|jsx|mts|cts|mjs|ts|js)$/i, '')
          .replace(/\.(?:tsx|jsx|mts|cts|mjs|ts|js|py)$/i, '');
        const relStem = noExt
          .replace(/^(?:tests?|__tests__|spec)\//i, '')
          .replace(/\/__tests__\//i, '/')
          .replace(/(?:^|\/)test_([A-Za-z0-9_]+)$/i, (m, s) => (m.startsWith('/') ? `/${s}` : s))
          .replace(/_test$/i, '');
        const baseStem = path.posix.basename(relStem);
        const exactMatches = [];
        const baseMatches = [];
        for (const cand of Object.keys(knownMap)) {
          if (isTestPath(cand) || isAmbientShim(cand) || knownMap[cand] === null) continue;
          const candNoExt = cand.replace(/\.(?:tsx|jsx|mts|cts|mjs|ts|js|py)$/i, '');
          if (candNoExt === relStem || candNoExt === `src/${relStem}` || candNoExt.endsWith(`/${relStem}`)) {
            exactMatches.push(cand);
          } else if (path.posix.basename(candNoExt) === baseStem) {
            baseMatches.push(cand);
          }
        }
        const chosenMatches = exactMatches.length > 0 ? exactMatches : baseMatches.length <= 3 ? baseMatches : [];
        for (const m of chosenMatches) directDeps.add(m);

        const diskAbs = path.join(this.repo, t);
        if (!(t in stubs) && !fs.existsSync(diskAbs)) {
          const sibSearchDirs = [path.posix.dirname(t), 'tests', 'test'];
          let foundSib = null;
          for (const sdir of sibSearchDirs) {
            if (!sdir || sdir === '.') continue;
            const absDir = path.join(this.repo, sdir);
            if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) continue;
            try {
              const sibName = fs
                .readdirSync(absDir)
                .sort()
                .find((f) => {
                  const relCand = toPosix(path.join(sdir, f));
                  return !f.endsWith('.d.ts') && (TEST_FILE_RE.test(f) || isPythonTestPath(relCand));
                });
              if (sibName) {
                foundSib = toPosix(path.join(sdir, sibName));
                break;
              }
            } catch {}
          }
          if (foundSib) {
            try {
              const sibLines = fs.readFileSync(path.join(this.repo, foundSib), 'utf8').split('\n');
              const headerLines = [];
              for (const ln of sibLines.slice(0, 14)) {
                headerLines.push(ln);
                if (/^\s*(?:describe|test|it)\s*\(/.test(ln) || /^\s*(?:def\s+test_|class\s+Test)/.test(ln)) break;
              }
              const preview = headerLines.join('\n').trim();
              if (preview) {
                const cmt = foundSib.endsWith('.py') ? '#' : '//';
                siblingTestHints.push(`${cmt} --- SIBLING TEST IMPORT CONVENTION (${foundSib}) ---\n${preview}`);
              }
            } catch {}
          }
        }
      }
    }

    const hop2Contracts = new Set();
    for (const d of directDeps) {
      if (d in stubs) {
        for (const dep2 of this.extractRepoImports(d, stubs[d], knownMap)) {
          if (CONTRACT_PATH_RE.test(dep2)) hop2Contracts.add(dep2);
        }
      } else if (d in files) {
        for (const dep2 of files[d].local_imports || []) {
          if (CONTRACT_PATH_RE.test(dep2)) hop2Contracts.add(dep2);
        }
      }
    }

    const allRelevant = Array.from(new Set([...targets, ...directDeps, ...hop2Contracts])).sort();
    const stubBlocks = [];
    const repoDtsBlocks = [];
    for (const rel of allRelevant) {
      if (rel in stubs) {
        const cmt = rel.endsWith('.py') ? '#' : '//';
        const roleTag = targets.includes(rel) ? 'TARGET STUB' : '1-HOP NEIGHBOR STUB';
        stubBlocks.push(`${cmt} === LOCKED ${roleTag}: ${rel} ===\n${String(stubs[rel]).trimEnd()}`);
      } else if (rel in files && !isTestPath(rel) && !isAmbientShim(rel)) {
        repoDtsBlocks.push(this.formatDtsBlock(rel, files[rel]));
      }
    }

    const airTraffic = await this._getAirTrafficSafe({ viewerOwner, excludeTxId });
    const stack = this._detectStack();
    const unmatchedTargets = targets.filter((t) => !(t in files) && !(t in safeStubs));
    const wrongAdapterTarget =
      unmatchedTargets.find(
        (t) =>
          (stack.adapter === 'ts-js-vite' && /\.pyi?$/i.test(t)) ||
          (stack.adapter === 'python' && /\.(?:tsx?|jsx?|mjs|cjs)$/i.test(t))
      ) || null;
    const hasAnyIndexedOrStubbedTarget = targets.some((t) => t in files || t in safeStubs);
    const nothingSliced =
      repoDtsBlocks.length === 0 &&
      stubBlocks.length === 0 &&
      siblingTestHints.length === 0 &&
      !hasAnyIndexedOrStubbedTarget;

    if (wrongAdapterTarget || (targets.length > 0 && nothingSliced)) {
      return {
        ok: false,
        error_code: SWARM_ERROR_CODES.TARGET_NOT_INDEXED || 'SWARM_E_TARGET_NOT_INDEXED',
        adapter: stack.adapter,
        subprojects: stack.subprojects || [],
        unmatched_targets: unmatchedTargets,
        ...(Object.keys(ambiguousMatches).length > 0 ? { candidate_matches: ambiguousMatches } : {}),
        error: wrongAdapterTarget
          ? `Target '${wrongAdapterTarget}' is not indexed by active adapter '${stack.adapter}' (${Object.keys(files).length} indexed files).${
              stack.adapter === 'ts-js-vite'
                ? ' Pass --adapter python for Python targets.'
                : stack.subprojects?.length
                  ? ` Target JS/TS subproject '${stack.subprojects[0]}' or pass --adapter ts-js-vite.`
                  : ' Pass --adapter ts-js-vite for JS/TS targets.'
            }`
          : `Target(s) ${unmatchedTargets.map((u) => `'${u}'`).join(', ')} matched 0 indexed files in '${stack.adapter}' graph (${Object.keys(files).length} indexed files).${
              Object.keys(ambiguousMatches).length > 0 ? ` Ambiguous matches: ${JSON.stringify(ambiguousMatches)}.` : ''
            }`,
        text: '',
        targets,
        included_files: [],
        chars: 0,
        air_traffic: airTraffic,
      };
    }

    const allPy = targets.length > 0 && targets.every((t) => t.endsWith('.py'));
    const secCmt = allPy ? '#' : '//';
    const sections = [];
    const peerWarnings = [];
    for (const t of targets) {
      const overlappingPeers = [];
      for (const p of airTraffic.active_peers || []) {
        const peerFiles = new Set([
          ...(p.claimed_files || []),
          ...(p.staged_files || []),
          ...(p.files || []),
          ...Object.keys(p.sharded_targets || {}),
        ]);
        if (peerFiles.has(t)) {
          const ownerNote = p.owner ? ` (owner: ${p.owner})` : '';
          overlappingPeers.push(`'${p.tx_id}'${ownerNote}`);
        }
      }
      if (overlappingPeers.length > 0) {
        peerWarnings.push(
          `${secCmt} WARNING [AIR-TRAFFIC]: Target '${t}' is actively claimed/staged by peer session ${overlappingPeers.join(', ')}. Use swarm_tx_shard for disjoint keys or coordinate targets before writing.`
        );
      }
    }
    if (peerWarnings.length > 0) {
      sections.push(peerWarnings.join('\n'));
    }
    if (siblingTestHints.length > 0) {
      sections.push(Array.from(new Set(siblingTestHints)).join('\n\n'));
    }
    if (repoDtsBlocks.length > 0) {
      sections.push(`${secCmt} --- 1-HOP EXISTING REPO \`.d.ts\` NEIGHBORHOOD ---\n` + repoDtsBlocks.join('\n\n'));
    }
    if (stubBlocks.length > 0) {
      sections.push(stubBlocks.join('\n\n'));
    }
    const text = sections.join('\n\n');
    return {
      ok: true,
      text,
      targets,
      included_files: allRelevant,
      chars: text.length,
      air_traffic: airTraffic,
    };
  }

  static discoverTestFiles(rootDir, { adapter = null } = {}) {
    const normAdapter = normalizeAdapterOverride(adapter);
    if (detectProjectStack(rootDir, normAdapter ? { adapter: normAdapter } : {}).adapter === 'python') {
      return discoverPythonTestFiles(rootDir);
    }
    const out = [];
    function walk(dir) {
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (TEST_DISCOVERY_SKIP_DIRS.has(entry.name) || entry.name.startsWith('.swarm-repo-stage-')) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile() && !entry.name.endsWith('.d.ts') && TEST_FILE_RE.test(entry.name)) {
          out.push(toPosix(path.relative(rootDir, full)));
        }
      }
    }
    walk(rootDir);
    if (out.length === 0) {
      // Fallback for conventional Node/CJS repositories placing plain `.js`/`.ts` test files inside `test/` or `tests/`
      for (const topDir of ['tests', 'test', '__tests__']) {
        const absTop = path.join(rootDir, topDir);
        if (!fs.existsSync(absTop) || !fs.statSync(absTop).isDirectory()) continue;
        let entries = [];
        try {
          entries = fs.readdirSync(absTop, { withFileTypes: true });
        } catch {}
        for (const e of entries) {
          if (!e.isFile() || e.name.endsWith('.d.ts')) continue;
          if (!/\.(js|mjs|cjs|ts|mts|cts|jsx|tsx)$/i.test(e.name)) continue;
          if (TEST_HELPER_FILENAME_RE.test(e.name)) continue;
          out.push(toPosix(path.relative(rootDir, path.join(absTop, e.name))));
        }
      }
    }
    return out.sort();
  }

  async affectedTests(overlay = {}, idx = null) {
    const indexObj = idx || (await this.index());
    const files = indexObj.files || {};
    const knownMap = { ...files, ...(overlay || {}) };
    const importMap = new Map();
    for (const [k, v] of Object.entries(files)) {
      importMap.set(k, [...(v.local_imports || [])]);
    }
    for (const [rel, content] of Object.entries(overlay || {})) {
      if (isDeleteTombstone(content)) {
        importMap.delete(rel);
      } else {
        importMap.set(rel, this.extractRepoImports(rel, String(content), knownMap));
      }
    }

    const deletedSet = new Set(
      Object.entries(overlay || {})
        .filter(([, v]) => isDeleteTombstone(v))
        .map(([k]) => k)
    );
    const diskTests = RepoEngine.discoverTestFiles(this.repo, { adapter: this.adapter }).filter((t) => !deletedSet.has(t));
    const diskTestSet = new Set(diskTests);
    const isTestExt = (r) => !r.endsWith('.d.ts') && (TEST_FILE_RE.test(r) || isPythonTestPath(r) || diskTestSet.has(r));

    // Populate on-disk imports for unindexed test files & helpers (e.g. repos where tsconfig `"include": ["src"]` omits `test/`/`tests/`)
    const loadDiskImportsRecursive = (rel, depth = 0) => {
      if (!rel || depth > 4 || importMap.has(rel) || deletedSet.has(rel)) return;
      const absP = path.join(this.repo, rel);
      if (!fs.existsSync(absP)) return;
      try {
        if (!fs.statSync(absP).isFile()) return;
        const txt = fs.readFileSync(absP, 'utf8');
        const imps = this.extractRepoImports(rel, txt, knownMap);
        importMap.set(rel, imps);
        for (const dep of imps) {
          if (!importMap.has(dep)) loadDiskImportsRecursive(dep, depth + 1);
        }
      } catch {}
    };
    for (const tf of diskTests) loadDiskImportsRecursive(tf, 0);

    const revMap = new Map();
    for (const [caller, deps] of importMap.entries()) {
      for (const dep of deps) {
        if (!revMap.has(dep)) revMap.set(dep, []);
        revMap.get(dep).push(caller);
      }
    }

    const changedSrc = Object.keys(overlay || {}).filter((rel) => !isTestExt(rel)).sort();
    const visited = new Set(changedSrc);
    const queue = [...changedSrc];
    while (queue.length > 0) {
      const cur = queue.shift();
      for (const caller of revMap.get(cur) || []) {
        if (!visited.has(caller)) {
          visited.add(caller);
          queue.push(caller);
        }
      }
    }

    const allExistingTests = Array.from(
      new Set([...Object.keys(files).filter((f) => isTestExt(f) && !deletedSet.has(f)), ...diskTests])
    ).sort();
    const overlayTests = Object.entries(overlay || {})
      .filter(([k, v]) => !isDeleteTombstone(v) && (TEST_FILE_RE.test(k) || isTestPath(k)))
      .map(([k]) => k)
      .sort();
    const selectedSet = new Set(overlayTests);
    for (const tf of allExistingTests) {
      if (visited.has(tf)) selectedSet.add(tf);
    }
    const totalTestsSet = new Set([...allExistingTests, ...overlayTests]);

    return {
      changed_src: changedSrc,
      affected_src: Array.from(visited).filter((rel) => !isTestExt(rel)).sort(),
      selected_tests: Array.from(selectedSet).sort(),
      total_repo_tests: totalTestsSet.size,
    };
  }

  _formatRunnerErrorSuffix(runnerKind, r, timeoutMs) {
    if (!r || !r.error) return { timedOut: false, suffix: '' };
    const code = r.error.code || '';
    const msg = String(r.error.message || r.error);
    const timedOut = code === 'ETIMEDOUT' || /ETIMEDOUT/i.test(msg);
    if (timedOut) {
      return {
        timedOut: true,
        suffix: `\n[swarm-repo] Test runner '${runnerKind}' timed out after ${(timeoutMs / 1000).toFixed(1)}s. Increase via --test-timeout <seconds> (MCP timeout_ms, env SWARM_REPO_TEST_TIMEOUT_MS, or .swarm-repo.json "testTimeoutMs") or pass --selective to run only AST-impacted tests.\n`,
      };
    }
    return {
      timedOut: false,
      suffix: `\n[swarm-repo] Test runner '${runnerKind}' process error (${code || 'ERR'}): ${msg}\n`,
    };
  }

  _execRunnerOnFiles(runner, stageDir, childEnv, loaderArgs, testFiles, timeoutMs, { runFullSuite = false } = {}) {
    if (runner.kind === 'pytest' || runner.kind === 'unittest') {
      return runPythonTestsInStage(stageDir, {
        repoRoot: this.repo,
        runner,
        testFiles,
        runFullSuite,
        timeoutMs,
        env: childEnv,
      });
    }

    const extraArgs = Array.isArray(runner.extraArgs) ? runner.extraArgs : [];
    const needsWinCmdShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(String(runner.bin || ''));

    if (runner.kind === 'vitest') {
      const vitestArgs = ['run', '--reporter=verbose', ...extraArgs];
      if (!runFullSuite && Array.isArray(testFiles) && testFiles.length > 0) {
        if (!vitestArgs.includes('--passWithNoTests')) {
          vitestArgs.push('--passWithNoTests');
        }
        vitestArgs.push(...testFiles);
      }
      // `vitest run` already runs once without watch mode; preserve caller CI env instead of forcing CI=1
      // (forcing CI=1 throttles configs that cap local workers via `...(CI ? { maxWorkers: 2 } : {})`).
      const vitestEnv = { ...childEnv, NO_COLOR: '1' };
      const r = spawnSync(runner.bin, vitestArgs, {
        cwd: stageDir,
        env: vitestEnv,
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: MAX_RUNNER_BUFFER_BYTES,
        ...(needsWinCmdShell ? { shell: true } : {}),
      });
      const { timedOut, suffix } = this._formatRunnerErrorSuffix(runner.kind, r, timeoutMs);
      const out = stripAnsi(`${r.stdout || ''}\n${r.stderr || ''}${suffix}`);
      const mPass = out.match(/^\s*Tests\s+[^\n]*?\b(\d+)\s+passed\b/im) || out.match(/Tests\s+(?:\d+\s+failed\s*\|\s*)?(\d+)\s+passed/i);
      const mFail = out.match(/^\s*Tests\s+[^\n]*?\b(\d+)\s+failed\b/im) || out.match(/Tests\s+(\d+)\s+failed/i);
      const status = timedOut ? (r.status || 124) : (r.error ? (r.status || 1) : r.status);
      const failedCount = mFail ? Number(mFail[1]) : (status !== 0 ? 1 : 0);
      return {
        status,
        out,
        passed: mPass ? Number(mPass[1]) : 0,
        failed: timedOut ? Math.max(1, failedCount) : failedCount,
        timedOut,
      };
    }

    if (runner.kind === 'jest') {
      const jestArgs = ['--ci', '--no-colors', ...extraArgs];
      if (!runFullSuite && Array.isArray(testFiles) && testFiles.length > 0) {
        if (!jestArgs.includes('--passWithNoTests')) jestArgs.push('--passWithNoTests');
        jestArgs.push('--runTestsByPath', ...testFiles);
      }
      const r = spawnSync(runner.bin, jestArgs, {
        cwd: stageDir,
        env: { ...childEnv, CI: '1', NO_COLOR: '1' },
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: MAX_RUNNER_BUFFER_BYTES,
        ...(needsWinCmdShell ? { shell: true } : {}),
      });
      const { timedOut, suffix } = this._formatRunnerErrorSuffix(runner.kind, r, timeoutMs);
      const out = stripAnsi(`${r.stdout || ''}\n${r.stderr || ''}${suffix}`);
      const mPass = out.match(/Tests:\s+(?:.*?\b)?(\d+)\s+passed/i);
      const mFail = out.match(/Tests:\s+(\d+)\s+failed/i);
      const status = timedOut ? (r.status || 124) : (r.error ? (r.status || 1) : r.status);
      const failedCount = mFail ? Number(mFail[1]) : (status !== 0 ? 1 : 0);
      return {
        status,
        out,
        passed: mPass ? Number(mPass[1]) : 0,
        failed: timedOut ? Math.max(1, failedCount) : failedCount,
        timedOut,
      };
    }

    if (runner.kind === 'script') {
      const trimmedScript = String(runner.script || '').trim();
      const binDir = path.join(stageDir, 'node_modules', '.bin');
      const curPath = childEnv.PATH || childEnv.Path || '';
      const envWithBin = {
        ...childEnv,
        NO_COLOR: '1',
        PATH: curPath ? `${binDir}${path.delimiter}${curPath}` : binDir,
      };

      let r;
      if (!/[&|;><$`\r\n]/.test(trimmedScript) && /^node\s+([^\s&|;><$`]+)(.*)$/.test(trimmedScript)) {
        const scriptTokens = tokenizeShellArgs(trimmedScript);
        r = spawnSync(
          process.execPath,
          [...(loaderArgs || []), ...scriptTokens.slice(1), ...extraArgs],
          {
            cwd: stageDir,
            env: childEnv,
            encoding: 'utf8',
            timeout: timeoutMs,
            maxBuffer: MAX_RUNNER_BUFFER_BYTES,
          }
        );
      } else {
        const pm = runner.bin || detectPackageManager(this.repo, findEnclosingWorkspaceRoot(this.repo));
        const pmArgs = ['run', ...(pm === 'npm' ? ['--silent'] : []), 'test'];
        if (extraArgs.length > 0) {
          pmArgs.push('--', ...extraArgs);
        }
        r = spawnSync(pm, pmArgs, {
          cwd: stageDir,
          env: envWithBin,
          encoding: 'utf8',
          timeout: timeoutMs,
          maxBuffer: MAX_RUNNER_BUFFER_BYTES,
          ...(process.platform === 'win32' ? { shell: true } : {}),
        });
      }

      const { timedOut, suffix } = this._formatRunnerErrorSuffix(runner.kind, r, timeoutMs);
      const out = stripAnsi(`${r.stdout || ''}\n${r.stderr || ''}${suffix}`);
      const status = timedOut ? (r.status || 124) : (r.error ? (r.status || 1) : r.status);
      const mPass =
        out.match(/^# pass (\d+)/m) ||
        out.match(/\b(\d+)\s+passing\b/i) ||
        out.match(/\b(\d+)\s+passed\b/i);
      const mFail =
        out.match(/^# fail (\d+)/m) ||
        out.match(/\b(\d+)\s+failing\b/i) ||
        out.match(/\b(\d+)\s+failed\b/i);
      const parsedPass = mPass ? Number(mPass[1]) : status === 0 ? 1 : 0;
      const parsedFail = mFail ? Number(mFail[1]) : status !== 0 ? 1 : 0;
      return {
        status,
        out,
        passed: status === 0 ? Math.max(1, parsedPass) : parsedPass,
        failed: timedOut || status !== 0 ? Math.max(1, parsedFail) : 0,
        timedOut,
      };
    }

    const perTestTimeout = Math.min(Math.max(30_000, Math.floor(timeoutMs / 2)), 120_000);
    const r = spawnSync(
      process.execPath,
      [
        ...loaderArgs,
        '--test',
        `--test-timeout=${perTestTimeout}`,
        '--test-concurrency=8',
        '--test-reporter=tap',
        ...extraArgs,
        ...testFiles,
      ],
      {
        cwd: stageDir,
        env: childEnv,
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: MAX_RUNNER_BUFFER_BYTES,
      }
    );
    const { timedOut, suffix } = this._formatRunnerErrorSuffix(runner.kind, r, timeoutMs);
    const out = `${r.stdout || ''}\n${r.stderr || ''}${suffix}`;
    const mPass = out.match(/^# pass (\d+)/m);
    const mFail = out.match(/^# fail (\d+)/m);
    const status = timedOut ? (r.status || 124) : (r.error ? (r.status || 1) : r.status);
    const failedCount = mFail ? Number(mFail[1]) : (status !== 0 ? 1 : 0);
    return {
      status,
      out,
      passed: mPass ? Number(mPass[1]) : 0,
      failed: timedOut ? Math.max(1, failedCount) : failedCount,
      timedOut,
    };
  }

  _runStageScript(scriptBody, scriptLabel, stageDir, childEnv, loaderArgs, timeoutMs) {
    const tScript0 = performance.now();
    const trimmed = String(scriptBody || '').trim();
    const binDir = path.join(stageDir, 'node_modules', '.bin');
    const curPath = childEnv.PATH || childEnv.Path || '';
    const envCopy = {
      ...childEnv,
      PATH: curPath ? `${binDir}${path.delimiter}${curPath}` : binDir,
    };

    let r;
    if (!/[&|;><$`\r\n]/.test(trimmed) && /^node\s+([^\s&|;><$`]+)(.*)$/.test(trimmed)) {
      const toks = tokenizeShellArgs(trimmed);
      const scriptArgs = toks.slice(1);
      r = spawnSync(process.execPath, [...(loaderArgs || []), ...scriptArgs], {
        cwd: stageDir,
        env: childEnv,
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: MAX_RUNNER_BUFFER_BYTES,
      });
    } else {
      const pm = detectPackageManager(this.repo, findEnclosingWorkspaceRoot(this.repo));
      const pmArgs = ['run', ...(pm === 'npm' ? ['--silent'] : []), scriptLabel];
      r = spawnSync(pm, pmArgs, {
        cwd: stageDir,
        env: envCopy,
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: MAX_RUNNER_BUFFER_BYTES,
        ...(process.platform === 'win32' ? { shell: true } : {}),
      });
    }

    const timedOut = Boolean(
      r.error && (r.error.code === 'ETIMEDOUT' || /ETIMEDOUT/i.test(String(r.error.message || '')))
    );
    const errNote = r.error && !r.stdout && !r.stderr ? String(r.error.message || r.error) : '';
    return {
      script: scriptLabel,
      ok: !r.error && r.status === 0,
      status: r.status ?? 1,
      timedOut,
      out: stripAnsi(`${r.stdout || ''}\n${r.stderr || ''}${errNote ? '\n' + errNote : ''}`).trim(),
      elapsed_ms: Math.round(performance.now() - tScript0),
    };
  }

  async verifyInStaging(
    overlay = {},
    {
      testFiles = null,
      selective = false,
      skipTypecheck = false,
      timeoutMs = null,
      projects = null,
      verifyUrls = false,
      urlTimeoutMs = 8_000,
      allowEnvFiles = false,
      stageBuild = null,
      includeDist = null,
    } = {}
  ) {
    const t0 = performance.now();
    const val = normalizeAndValidateOverlay(this.repo, overlay, { allowEnvFiles });
    if (!val.ok) {
      recordRepoEvent(this.repo, 'staging.blocked', {
        ok: false,
        error_code: val.error_code,
        stage: val.stage,
      });
      return {
        ...val,
        elapsed_s: Math.round(performance.now() - t0) / 1000,
        overlay_errors: [],
        downstream_errors: [],
        test_passed: 0,
        test_failed: 0,
        attributed_failures: [],
      };
    }
    const cleanOverlay = val.normalized;

    if (!skipTypecheck) {
      const baseErrs = Object.keys(cleanOverlay).length > 0 ? await this._getBaselineErrorSet() : new Set();
      const tc = await this.checkOverlay(cleanOverlay);
      if (!tc.ok && tc.error_code && tc.error_code !== SWARM_ERROR_CODES.TYPECHECK_FAILED) {
        return {
          ...tc,
          elapsed_s: Math.round(performance.now() - t0) / 1000,
          test_passed: 0,
          test_failed: 0,
          attributed_failures: [],
        };
      }
      const overlayErrs = tc.overlay_errors || [];
      const newDownstreamErrs = (tc.downstream_errors || []).filter(
        (e) => (e?.file && e.file in cleanOverlay) || !baseErrs.has(`${e.file}::${e.msg}`)
      );
      if (overlayErrs.length > 0 || newDownstreamErrs.length > 0) {
        const elapsedS = Math.round(performance.now() - t0) / 1000;
        recordRepoEvent(this.repo, 'staging.verified', {
          ok: false,
          error_code: SWARM_ERROR_CODES.TYPECHECK_FAILED,
          stage: 'typecheck',
          overlay_errors: overlayErrs.length,
          downstream_errors: newDownstreamErrs.length,
          elapsed_s: elapsedS,
        });
        return {
          ok: false,
          error_code: SWARM_ERROR_CODES.TYPECHECK_FAILED,
          stage: 'typecheck',
          elapsed_s: elapsedS,
          overlay_errors: overlayErrs,
          downstream_errors: newDownstreamErrs,
          test_passed: 0,
          test_failed: 0,
          attributed_failures: [],
        };
      }
    }

    let urlCheck = null;
    if (verifyUrls === true) {
      urlCheck = await verifyOverlayUrls(cleanOverlay, { timeoutMs: urlTimeoutMs });
      if (!urlCheck.ok) {
        const brokenUrls = Array.isArray(urlCheck.broken_urls) ? urlCheck.broken_urls : [];
        const elapsedS = Math.round(performance.now() - t0) / 1000;
        recordRepoEvent(this.repo, 'staging.verified', {
          ok: false,
          error_code: SWARM_ERROR_CODES.TESTS_FAILED,
          stage: 'url_verification',
          broken_urls: brokenUrls.length,
          url_checked_count: urlCheck.checked_count ?? 0,
          elapsed_s: elapsedS,
        });
        return {
          ok: false,
          error_code: SWARM_ERROR_CODES.TESTS_FAILED,
          stage: 'url_verification',
          broken_urls: brokenUrls,
          url_checked_count: urlCheck.checked_count ?? 0,
          url_verification: urlCheck,
          error: `${brokenUrls.length} unreachable URL(s) in overlay: ${formatBrokenUrlsSummary(brokenUrls)}`,
          elapsed_s: elapsedS,
          overlay_errors: [],
          downstream_errors: [],
          test_passed: 0,
          test_failed: 0,
          attributed_failures: [],
        };
      }
    }

    const stack = this._detectStack();
    const enclosingRoot = findEnclosingWorkspaceRoot(this.repo);
    const stageParent = resolveSameDeviceStageParent(this.repo, enclosingRoot);
    reapOrphanStagingDirs(stageParent);
    const { stageContainer, stageDir } = createVirtualWorkspaceStage(this.repo, stageParent, enclosingRoot);
    try {
      for (const item of fs.readdirSync(this.repo)) {
        if (STAGE_SKIP_DIRS.has(item) || item.startsWith('.swarm-repo-stage-')) continue;
        const srcP = path.join(this.repo, item);
        const dstP = path.join(stageDir, item);
        const st = fs.lstatSync(srcP);
        if (st.isDirectory()) copyTreeHardlink(srcP, dstP);
        else if (st.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(srcP), dstP);
        else if (st.isFile()) linkOrCopyFile(srcP, dstP);
      }
      seedFrameworkGeneratedConfigs(this.repo, stageDir);

      if (stack.adapter === 'python') {
        for (const venvDir of ['.venv', 'venv']) {
          const srcVenv = path.join(this.repo, venvDir);
          const dstVenv = path.join(stageDir, venvDir);
          if (fs.existsSync(srcVenv) && !fs.existsSync(dstVenv)) {
            try {
              fs.symlinkSync(
                fs.realpathSync(srcVenv),
                dstVenv,
                process.platform === 'win32' ? 'junction' : 'dir'
              );
            } catch {}
          }
        }
      } else {
        let nmSrc = null;
        for (const candBase of [this.repo, path.resolve(this.repo, '..'), path.resolve(this.repo, '../..')]) {
          const candNm = path.join(candBase, 'node_modules');
          if (fs.existsSync(candNm)) {
            nmSrc = candNm;
            break;
          }
        }
        if (!nmSrc) {
          try {
            const tsLib = resolveTsLib(this.repo);
            nmSrc = path.resolve(path.dirname(tsLib), '../..');
          } catch {
            nmSrc = path.resolve(SELF_DIR, '../../../nano/selfhost/node_modules');
          }
        }
        if (nmSrc && fs.existsSync(nmSrc)) {
          fs.symlinkSync(
            fs.realpathSync(nmSrc),
            path.join(stageDir, 'node_modules'),
            process.platform === 'win32' ? 'junction' : 'dir'
          );
        }
      }

      // On fresh clones or CI checkouts lacking an untracked `.env`, seed disposable `stageDir/.env` from `.env.example`
      // so Zod / T3-Env / Vite `import.meta.env` test suites run cleanly with 0 writes to the real working tree.
      if (
        !fs.existsSync(path.join(stageDir, '.env')) &&
        !fs.existsSync(path.join(stageDir, '.env.test')) &&
        !fs.existsSync(path.join(stageDir, '.env.local')) &&
        fs.existsSync(path.join(stageDir, '.env.example'))
      ) {
        try {
          fs.copyFileSync(path.join(stageDir, '.env.example'), path.join(stageDir, '.env'));
        } catch {}
      }

      // Unlink overlay targets before writing (and remove deletion tombstones) so working-tree hardlink inodes stay immutable!
      for (const [rel, content] of Object.entries(cleanOverlay)) {
        const target = path.join(stageDir, rel);
        try {
          fs.lstatSync(target);
          fs.unlinkSync(target);
        } catch {}
        if (content !== null) {
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, String(content), 'utf8');
        }
      }

      const allStageTests = RepoEngine.discoverTestFiles(stageDir, { adapter: this.adapter });
      let chosenTests = testFiles;
      if (!chosenTests) {
        if (selective && Object.keys(cleanOverlay).length > 0) {
          const imp = await this.affectedTests(cleanOverlay);
          const sel = imp.selected_tests.filter((t) => allStageTests.includes(t));
          chosenTests = sel.length > 0 ? sel : allStageTests;
        } else {
          chosenTests = allStageTests;
        }
      }

      const runner = this.detectTestRunner(stageDir, { projects });
      const effectiveTimeoutMs = this.resolveTestTimeoutMs(runner.kind, timeoutMs);

      if (chosenTests.length === 0 && runner.kind === 'script') {
        chosenTests = ['(package.json:scripts.test)'];
      }

      if (chosenTests.length === 0) {
        return {
          ok: true,
          stage: 'done',
          test_runner: runner.kind,
          test_projects: runner.projects || [],
          timeout_ms: effectiveTimeoutMs,
          elapsed_s: Math.round(performance.now() - t0) / 1000,
          overlay_errors: [],
          downstream_errors: [],
          test_passed: 0,
          test_failed: 0,
          tests_selected: 0,
          tests_total_files: allStageTests.length,
          verified_test_files: [],
          failed_tests: [],
          attributed_failures: [],
          ...(verifyUrls === true && urlCheck ? { url_verification: urlCheck } : {}),
        };
      }

      const childEnv = { ...process.env };
      delete childEnv.NODE_TEST_CONTEXT;
      childEnv.SWARM_STAGE_ROOT = stageDir;
      childEnv.SWARM_REPO_STAGING = '1';
      try {
        childEnv.SWARM_TS_LIB_PATH = resolveTsLib(this.repo);
      } catch {}

      const isPythonRunner = runner.kind === 'pytest' || runner.kind === 'unittest';
      let loaderArgs = [];
      let dirsToSeed = [];
      let seededDirs = [];
      let stageBuildMeta = null;
      if (!isPythonRunner) {
        const tsCfg = this._loadRepoTsConfig();
        const scriptBodyForLoader = runner.kind === 'script' ? String(runner.script || '') : '';
        const needsNativeTsFallback =
          (!Boolean(process.features?.typescript) || childEnv.SWARM_NO_NATIVE_TS === '1') &&
          (chosenTests.some((f) => /\.(ts|mts|cts)$/.test(f)) ||
            /\.(ts|mts|cts)\b/.test(scriptBodyForLoader) ||
            Object.keys(overlay || {}).some((f) => /\.(ts|mts|cts)$/.test(f)) ||
            !tsCfg.synthesizedJs);
        const useTsLoader =
          (runner.kind === 'node' || runner.kind === 'script') &&
          (chosenTests.some((f) => /\.(ts|tsx|mts|cts|jsx)$/.test(f)) ||
            /\.(ts|tsx|mts|cts|jsx)\b/.test(scriptBodyForLoader) ||
            Object.keys(overlay || {}).some((f) => /\.(ts|tsx|mts|cts|jsx)$/.test(f)) ||
            tsCfg.synthesizedJs ||
            tsCfg.rules.length > 0 ||
            tsCfg.compilerOptions.jsx !== undefined ||
            needsNativeTsFallback);
        const useAsyncRegister =
          useTsLoader &&
          (typeof (await import('node:module')).registerHooks !== 'function' ||
            childEnv.SWARM_FORCE_ASYNC_REGISTER === '1');
        loaderArgs = useTsLoader
          ? [...(useAsyncRegister ? ['--no-warnings'] : []), '--import', TS_LOADER_URL]
          : [];

        const repoCfg = loadRepoSwarmConfig(this.repo);
        let pkg = {};
        const stagePkgPath = path.join(stageDir, 'package.json');
        if (fs.existsSync(stagePkgPath)) {
          try {
            pkg = JSON.parse(fs.readFileSync(stagePkgPath, 'utf8'));
          } catch {}
        }

        const scriptEntryPaths = [];
        if (runner.kind === 'script' && runner.script) {
          for (const tok of tokenizeShellArgs(runner.script)) {
            const cleanTok = toPosix(String(tok || '')).replace(/^\.\//, '');
            if (
              cleanTok &&
              !cleanTok.startsWith('-') &&
              !cleanTok.startsWith('..') &&
              !path.isAbsolute(cleanTok) &&
              /\.(?:m?js|cjs|m?ts|cts|tsx|jsx)$/i.test(cleanTok) &&
              fs.existsSync(path.join(stageDir, cleanTok))
            ) {
              scriptEntryPaths.push(cleanTok);
            }
          }
        }
        const detectTargets = scriptEntryPaths.length > 0 ? [...chosenTests, ...scriptEntryPaths] : chosenTests;
        const autoBuildDirs = detectReferencedBuildDirs(stageDir, detectTargets, (rel, txt) =>
          this.extractRepoImports(rel, txt, cleanOverlay)
        );
        const cfgIncludeDist =
          includeDist !== null && includeDist !== undefined
            ? includeDist
            : process.env.SWARM_REPO_INCLUDE_DIST ?? repoCfg.includeDist ?? null;
        const explicitDirs = normalizeBuildDirList(cfgIncludeDist, this.repo);
        dirsToSeed = Array.from(new Set([...autoBuildDirs, ...explicitDirs]));

        // Always copy-seed build output folders via fs.cpSync (0 shared hardlink inodes!) so in-place O_TRUNC writes
        // inside stageDir can never mutate the real working tree's dist/, build/, or out/ artifacts.
        for (const d of dirsToSeed) {
          const srcOut = path.join(this.repo, d);
          const dstOut = path.join(stageDir, d);
          if (!fs.existsSync(srcOut)) continue;
          if (fs.existsSync(dstOut)) {
            fs.rmSync(dstOut, { recursive: true, force: true });
          }
          fs.cpSync(srcOut, dstOut, { recursive: true });
          seededDirs.push(d);
          const dPrefix = `${d}/`;
          for (const [ovRel, ovContent] of Object.entries(cleanOverlay)) {
            if (ovRel === d || ovRel.startsWith(dPrefix)) {
              const ovTarget = path.join(stageDir, ovRel);
              if (ovContent === null) {
                fs.rmSync(ovTarget, { recursive: true, force: true });
              } else {
                fs.mkdirSync(path.dirname(ovTarget), { recursive: true });
                fs.writeFileSync(ovTarget, String(ovContent), 'utf8');
              }
            }
          }
        }

        const rawStageBuild =
          stageBuild !== null && stageBuild !== undefined
            ? stageBuild
            : process.env.SWARM_REPO_STAGE_BUILD ?? repoCfg.stageBuild ?? null;
        const effectiveStageBuild = normalizeStageBuildOption(rawStageBuild);
        const hasNonTestOverlayChanges = Object.keys(cleanOverlay).some((f) => !isTestPath(f));
        const missingReferencedOutDir = dirsToSeed.some((d) => !fs.existsSync(path.join(stageDir, d)));
        const pretestBody = typeof pkg?.scripts?.pretest === 'string' ? pkg.scripts.pretest.trim() : '';
        const buildBody = typeof pkg?.scripts?.build === 'string' ? pkg.scripts.build.trim() : '';
        const buildTimeoutMs =
          timeoutMs !== null && timeoutMs !== undefined
            ? effectiveTimeoutMs
            : parseDurationMs(repoCfg.stageBuildTimeoutMs) || effectiveTimeoutMs;

        if (effectiveStageBuild !== false) {
          const stageScriptsToRun = [];
          if (typeof effectiveStageBuild === 'string' && effectiveStageBuild.trim()) {
            const customCmd = effectiveStageBuild.trim();
            if (typeof pkg?.scripts?.[customCmd] === 'string' && pkg.scripts[customCmd].trim()) {
              stageScriptsToRun.push({
                kind: 'pkg_script',
                label: customCmd,
                body: pkg.scripts[customCmd].trim(),
              });
            } else {
              stageScriptsToRun.push({
                kind: 'shell_cmd',
                label: customCmd,
                body: customCmd,
              });
            }
          } else {
            if (pretestBody) {
              stageScriptsToRun.push({ kind: 'pkg_script', label: 'pretest', body: pretestBody });
            }
            const pretestInvokesBuild =
              Boolean(pretestBody) &&
              (pretestBody === buildBody ||
                /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?build(?:\s|$|&&|;|\|)/.test(pretestBody));
            if (
              buildBody &&
              !pretestInvokesBuild &&
              (effectiveStageBuild === true ||
                (dirsToSeed.length > 0 && (hasNonTestOverlayChanges || missingReferencedOutDir)))
            ) {
              stageScriptsToRun.push({ kind: 'pkg_script', label: 'build', body: buildBody });
            }
          }

          if (stageScriptsToRun.length > 0) {
            const binDir = path.join(stageDir, 'node_modules', '.bin');
            const curPath = childEnv.PATH || childEnv.Path || '';
            const envWithBin = {
              ...childEnv,
              PATH: curPath ? `${binDir}${path.delimiter}${curPath}` : binDir,
            };
            const ranScriptNames = [];
            const ranSteps = [];
            let totalBuildElapsedMs = 0;

            for (const step of stageScriptsToRun) {
              let bRes;
              if (step.kind === 'pkg_script') {
                bRes = this._runStageScript(
                  step.body,
                  step.label,
                  stageDir,
                  childEnv,
                  loaderArgs,
                  buildTimeoutMs
                );
              } else {
                const tCmd0 = performance.now();
                const r = spawnSync(step.body, {
                  cwd: stageDir,
                  env: envWithBin,
                  shell: true,
                  encoding: 'utf8',
                  timeout: buildTimeoutMs,
                  maxBuffer: MAX_RUNNER_BUFFER_BYTES,
                });
                const timedOut = Boolean(
                  r.error && (r.error.code === 'ETIMEDOUT' || /ETIMEDOUT/i.test(String(r.error.message || '')))
                );
                const errNote = r.error && !r.stdout && !r.stderr ? String(r.error.message || r.error) : '';
                bRes = {
                  script: step.label,
                  ok: !r.error && r.status === 0,
                  status: r.status ?? 1,
                  timedOut,
                  out: stripAnsi(`${r.stdout || ''}\n${r.stderr || ''}${errNote ? '\n' + errNote : ''}`).trim(),
                  elapsed_ms: Math.round(performance.now() - tCmd0),
                };
              }

              ranScriptNames.push(bRes.script);
              totalBuildElapsedMs += bRes.elapsed_ms;
              ranSteps.push({
                script: bRes.script,
                ok: bRes.ok,
                status: bRes.status,
                timed_out: bRes.timedOut,
                elapsed_ms: bRes.elapsed_ms,
              });
              stageBuildMeta = {
                ok: bRes.ok,
                ran: true,
                script: bRes.script,
                scripts: [...ranScriptNames],
                steps: [...ranSteps],
                seeded_dirs: seededDirs,
                referenced_dirs: dirsToSeed,
                elapsed_ms: totalBuildElapsedMs,
                ...(bRes.ok
                  ? {}
                  : { failed_script: bRes.script, status: bRes.status, timed_out: bRes.timedOut }),
              };

              if (!bRes.ok) {
                const elapsedS = Math.round(performance.now() - t0) / 1000;
                recordRepoEvent(this.repo, 'staging.verified', {
                  ok: false,
                  error_code: SWARM_ERROR_CODES.TESTS_FAILED,
                  stage: 'stage_build',
                  script: bRes.script,
                  runner: runner.kind,
                  projects: runner.projects || [],
                  timed_out: bRes.timedOut,
                  timeout_ms: effectiveTimeoutMs,
                  elapsed_s: elapsedS,
                });
                return {
                  ok: false,
                  error_code: SWARM_ERROR_CODES.TESTS_FAILED,
                  stage: 'stage_build',
                  test_runner: runner.kind,
                  test_projects: runner.projects || [],
                  timed_out: bRes.timedOut,
                  timeout_ms: effectiveTimeoutMs,
                  elapsed_s: elapsedS,
                  overlay_errors: [],
                  downstream_errors: [],
                  test_passed: 0,
                  test_failed: 1,
                  tests_selected: chosenTests.length,
                  tests_total_files: allStageTests.length,
                  verified_test_files: [],
                  stage_build: stageBuildMeta,
                  error: `Stage build ('${bRes.script}') failed before tests could run: ${buildFailureFocusedSnippet(bRes.out, 2000)}`,
                  failed_tests: [],
                  attributed_failures: [
                    {
                      test_file: `(stage-build:${bRes.script})`,
                      timed_out: bRes.timedOut,
                      is_new_test: false,
                      is_modified_test: false,
                      suspect_src_files: Object.keys(cleanOverlay).filter(
                        (f) => cleanOverlay[f] !== null && !isTestPath(f)
                      ),
                      direct_imports: [],
                      failed_tests: [],
                      error: buildFailureFocusedSnippet(bRes.out, 8000),
                    },
                  ],
                };
              }
            }
          }
        }
      }

      let runFullSuite = !testFiles && !selective;
      let runRes = this._execRunnerOnFiles(runner, stageDir, childEnv, loaderArgs, chosenTests, effectiveTimeoutMs, {
        runFullSuite,
      });
      // If a selective filter matched 0 runnable tests under active Vitest `--project` globs while tests exist,
      // fall back to full-suite execution so verification is never vacuous.
      if (
        !runFullSuite &&
        !testFiles &&
        selective &&
        runRes.status === 0 &&
        runRes.passed === 0 &&
        runRes.failed === 0 &&
        allStageTests.length > 0
      ) {
        chosenTests = allStageTests;
        runFullSuite = true;
        runRes = this._execRunnerOnFiles(runner, stageDir, childEnv, loaderArgs, chosenTests, effectiveTimeoutMs, {
          runFullSuite: true,
        });
      }

      const attributed = [];
      let structuredFailures = [];
      let parsedFails = [];
      if (runRes.status !== 0 || runRes.failed > 0) {
        parsedFails = isPythonRunner
          ? extractFailedPythonTestFiles(runRes.out, chosenTests)
          : extractFailedTestFiles(runRes.out, chosenTests);
        structuredFailures = extractStructuredTestFailures(runRes.out, chosenTests);
        for (const sf of structuredFailures) {
          if (sf.test_file && chosenTests.includes(sf.test_file) && !parsedFails.includes(sf.test_file)) {
            parsedFails.push(sf.test_file);
          }
        }
        if (runRes.timedOut) {
          const timeoutTarget = parsedFails[0] || '(suite-timeout)';
          attributed.push({
            test_file: timeoutTarget,
            timed_out: true,
            timeout_ms: effectiveTimeoutMs,
            is_new_test: false,
            is_modified_test: false,
            suspect_src_files: Object.keys(cleanOverlay).filter((f) => cleanOverlay[f] !== null),
            direct_imports: [],
            failed_tests: structuredFailures.filter((f) => !f.test_file || f.test_file === timeoutTarget),
            error: buildFailureFocusedSnippet(runRes.out, 8000),
          });
        } else {
          const idxFiles = (await this.index()).files || {};
          const knownMap = { ...idxFiles, ...(overlay || {}) };
          const importMap = new Map();
          for (const [k, v] of Object.entries(idxFiles)) importMap.set(k, [...(v.local_imports || [])]);
          for (const [rel, content] of Object.entries(cleanOverlay)) {
            if (content === null) importMap.delete(rel);
            else importMap.set(rel, this.extractRepoImports(rel, String(content), knownMap));
          }

          const stageTestSet = new Set(allStageTests);
          const getImportsLazy = (rel) => {
            if (importMap.has(rel)) return importMap.get(rel) || [];
            if (cleanOverlay[rel] === null) return [];
            const diskP = path.join(this.repo, rel);
            if (fs.existsSync(diskP)) {
              try {
                if (fs.statSync(diskP).isFile()) {
                  const imps = this.extractRepoImports(rel, fs.readFileSync(diskP, 'utf8'), knownMap);
                  importMap.set(rel, imps);
                  return imps;
                }
              } catch {}
            }
            importMap.set(rel, []);
            return [];
          };

          // Fast single-pass attribution: inspect ONLY the failed test files extracted from the parallel run output!
          const candidates =
            parsedFails.length > 0
              ? parsedFails.slice(0, 12)
              : runner.kind === 'script'
                ? ['(package.json:scripts.test)']
                : chosenTests.slice(0, 6);
          const singleFileTimeoutMs = Math.min(effectiveTimeoutMs, 60_000);
          const nonTestOverlaySuspects = Object.keys(cleanOverlay).filter(
            (f) => cleanOverlay[f] !== null && !isTestPath(f)
          );

          for (const tf of candidates) {
            let errSnip = '';
            let trOutUsed = false;
            let rawSourceForTf = runRes.out;
            if (
              runner.kind === 'script' ||
              chosenTests.length === 1 ||
              (parsedFails.length === 1 && runFullSuite)
            ) {
              errSnip = buildFailureFocusedSnippet(runRes.out, 8000);
            } else {
              const tr = this._execRunnerOnFiles(
                runner,
                stageDir,
                childEnv,
                loaderArgs,
                [tf],
                singleFileTimeoutMs,
                { runFullSuite: false }
              );
              if (tr.status === 0 && tr.failed === 0) continue;
              trOutUsed = true;
              rawSourceForTf = tr.out;
              errSnip = buildFailureFocusedSnippet(tr.out, 8000);
            }

            let fileStructured = trOutUsed
              ? extractStructuredTestFailures(rawSourceForTf, [tf])
              : structuredFailures.filter((f) => !f.test_file || f.test_file === tf);
            if (trOutUsed && fileStructured.length === 0) {
              fileStructured = structuredFailures.filter((f) => f.test_file === tf);
            } else if (trOutUsed && fileStructured.length > 0) {
              const seenTopKeys = new Set(
                structuredFailures.map((f) => `${f.test_file}::${f.test_name}::${f.line}`)
              );
              for (const fsItem of fileStructured) {
                const k = `${fsItem.test_file}::${fsItem.test_name}::${fsItem.line}`;
                if (!seenTopKeys.has(k)) {
                  seenTopKeys.add(k);
                  structuredFailures.push(fsItem);
                }
              }
            }

            const isActualTestSpec = (f) =>
              f === tf || stageTestSet.has(f) || TEST_FILE_RE.test(f) || isPythonTestPath(f);
            const direct = getImportsLazy(tf).filter((imp) => !isActualTestSpec(imp));
            const closure = [];
            const seen = new Set([tf]);
            const queue = [...direct];
            while (queue.length > 0) {
              const cur = queue.shift();
              if (!cur || isActualTestSpec(cur) || seen.has(cur)) continue;
              seen.add(cur);
              closure.push(cur);
              for (const next of getImportsLazy(cur)) {
                if (!isActualTestSpec(next) && !seen.has(next)) queue.push(next);
              }
            }
            const touchedSuspects = closure.filter((f) => f in cleanOverlay);
            const existedOnDisk = fs.existsSync(path.join(this.repo, tf));
            attributed.push({
              test_file: tf,
              is_new_test: (tf in cleanOverlay) && !existedOnDisk,
              is_modified_test: (tf in cleanOverlay) && existedOnDisk,
              suspect_src_files:
                touchedSuspects.length > 0
                  ? touchedSuspects
                  : closure.length > 0
                    ? closure.slice(0, 12)
                    : nonTestOverlaySuspects,
              direct_imports: direct,
              failed_tests: fileStructured,
              error: errSnip,
            });
          }
        }
      }

      const ok = runRes.status === 0 && runRes.failed === 0;
      let failureSummaryError = null;
      if (!ok) {
        if (structuredFailures.length > 0) {
          const preview = structuredFailures
            .slice(0, 5)
            .map(
              (f) =>
                `${f.test_file || 'test'}${f.line ? ':' + f.line : ''} ("${f.test_name}")${f.message ? ': ' + f.message.slice(0, 180).replace(/\s+/g, ' ') : ''}`
            )
            .join(' | ');
          failureSummaryError = `${structuredFailures.length} test(s) failed -> ${preview}${structuredFailures.length > 5 ? ` (+${structuredFailures.length - 5} more)` : ''}`;
        } else if (parsedFails.length > 0) {
          failureSummaryError = `Test suite failed in ${parsedFails.join(', ')}: ${buildFailureFocusedSnippet(runRes.out, 600).replace(/\s+/g, ' ')}`;
        } else {
          failureSummaryError = `Test suite failed: ${buildFailureFocusedSnippet(runRes.out, 600).replace(/\s+/g, ' ')}`;
        }
      }

      const elapsedS = Math.round(performance.now() - t0) / 1000;
      recordRepoEvent(this.repo, 'staging.verified', {
        ok,
        error_code: ok ? null : SWARM_ERROR_CODES.TESTS_FAILED,
        stage: 'tests',
        runner: runner.kind,
        projects: runner.projects || [],
        timed_out: Boolean(runRes.timedOut),
        timeout_ms: effectiveTimeoutMs,
        test_passed: runRes.passed,
        test_failed: runRes.failed,
        tests_selected: chosenTests.length,
        elapsed_s: elapsedS,
      });
      return {
        ok,
        error_code: ok ? null : SWARM_ERROR_CODES.TESTS_FAILED,
        stage: 'tests',
        test_runner: runner.kind,
        test_projects: runner.projects || [],
        timed_out: Boolean(runRes.timedOut),
        timeout_ms: effectiveTimeoutMs,
        elapsed_s: elapsedS,
        overlay_errors: [],
        downstream_errors: [],
        test_passed: runRes.passed,
        test_failed: runRes.failed,
        tests_selected: chosenTests.length,
        tests_total_files: allStageTests.length,
        verified_test_files: ok ? chosenTests : [],
        failed_tests: ok ? [] : structuredFailures,
        ...(ok ? {} : { error: failureSummaryError }),
        attributed_failures: attributed,
        ...(stageBuildMeta || dirsToSeed.length > 0
          ? { stage_build: stageBuildMeta || { ok: true, ran: false, seeded_dirs: seededDirs } }
          : {}),
        ...(ok && verifyUrls === true && urlCheck ? { url_verification: urlCheck } : {}),
      };
    } finally {
      fs.rmSync(stageContainer, { recursive: true, force: true });
    }
  }

  findDirtyOverlayTargets(overlay = {}) {
    const existingTargets = Object.keys(overlay || {})
      .map((rel) => toPosix(rel))
      .filter((rel) => fs.existsSync(path.join(this.repo, rel)));
    if (existingTargets.length === 0) return [];

    const gitChk = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd: this.repo,
      encoding: 'utf8',
      timeout: 5_000,
    });
    if (gitChk.status !== 0 || String(gitChk.stdout || '').trim() !== 'true') {
      return [];
    }

    const prefixRes = spawnSync('git', ['rev-parse', '--show-prefix'], {
      cwd: this.repo,
      encoding: 'utf8',
      timeout: 5_000,
    });
    const gitPrefix = prefixRes.status === 0 ? toPosix(String(prefixRes.stdout || '').trim()) : '';

    const st = spawnSync('git', ['status', '--porcelain', '--', ...existingTargets], {
      cwd: this.repo,
      encoding: 'utf8',
      timeout: 5_000,
    });
    if (st.status !== 0) return [];

    const dirty = new Set();
    for (const rawLine of String(st.stdout || '').split('\n')) {
      if (rawLine.length < 4) continue;
      let p = rawLine.slice(3).trim();
      if (p.includes(' -> ')) p = p.split(' -> ').pop().trim();
      p = p.replace(/^"(.*)"$/, '$1');
      p = toPosix(p);
      if (gitPrefix && p.startsWith(gitPrefix)) {
        p = p.slice(gitPrefix.length);
      }
      if (p) dirty.add(p);
    }
    return existingTargets.filter((t) => dirty.has(t) || Array.from(dirty).some((d) => t.startsWith(d.replace(/\/+$/, '') + '/')));
  }

  promoteOverlay(overlay = {}) {
    for (const [rel, content] of Object.entries(overlay || {})) {
      const target = path.join(this.repo, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const tmpP = `${target}.tmp-${crypto.randomUUID().slice(0, 8)}`;
      fs.writeFileSync(tmpP, String(content), 'utf8');
      fs.renameSync(tmpP, target);
    }
    return Object.keys(overlay || {}).sort();
  }

  async applyVerified(
    overlay = {},
    {
      testFiles = null,
      selective = false,
      timeoutMs = null,
      projects = null,
      priorVerification = null,
      verifyUrls = false,
      urlTimeoutMs = 8_000,
      allowDirty = false,
      allowStale = false,
      allowEnvFiles = false,
      stageBuild = null,
      includeDist = null,
      txId = null,
      composeTxIds = null,
      expectedVersion = null,
      owner = null,
      ownerPid = null,
      allowSharedTx = false,
      correlationId = null,
      _testFailAtWriteIndex = -1,
    } = {}
  ) {
    const promoteLockPath = path.join(getRepoRuntimeDir(this.repo), 'promote.lock');
    const lockBudgetMs = Math.max(360_000, (parseDurationMs(timeoutMs) || DEFAULT_VITEST_JEST_TIMEOUT_MS) + 60_000);
    return withFileLock(
      promoteLockPath,
      async () => {
        const directOverlayObj =
          overlay && typeof overlay === 'object' && !Array.isArray(overlay) ? overlay : {};
        const hasDirectOverlay = Boolean(
          overlay && typeof overlay === 'object' && !Array.isArray(overlay) && Object.keys(overlay).length > 0
        );
        const directOverlayNorm = hasDirectOverlay
          ? normalizeAndValidateOverlay(this.repo, directOverlayObj, { allowEnvFiles })
          : null;
        const directOverlayRelSet = new Set([
          ...Object.keys(directOverlayObj),
          ...(directOverlayNorm && directOverlayNorm.ok ? Object.keys(directOverlayNorm.normalized) : []),
        ]);
        const isOverriddenInOverlay = (rel) =>
          Boolean(
            hasDirectOverlay &&
              (Object.prototype.hasOwnProperty.call(directOverlayObj, rel) || directOverlayRelSet.has(rel))
          );

        const cleanComposeTxIds =
          Array.isArray(composeTxIds) && composeTxIds.length > 0
            ? Array.from(new Set(composeTxIds.map((id) => String(id || '').trim()).filter(Boolean)))
            : null;
        const hasComposeTxs = Boolean(cleanComposeTxIds && cleanComposeTxIds.length > 0);

        let effectiveOverlay = overlay || {};
        let rebasedShards = [];
        let walShardMeta = {};
        let walSubTxs = null;
        let tx = null;
        let autoCreatedTx = false;

        // 1. Transaction confirmation (or auto-staging when a direct overlay accompanies a fresh txId),
        //    owner lease guard, CAS version guard, and stale-base disk-drift check
        if (txId) {
          tx = await this.txGet(txId);
          if (!tx.exists) {
            if (!hasDirectOverlay && !hasComposeTxs) {
              recordRepoEvent(this.repo, 'apply.blocked', {
                ok: false,
                error_code: SWARM_ERROR_CODES.TX_NOT_FOUND,
                tx_id: txId,
              });
              return {
                ok: false,
                error_code: SWARM_ERROR_CODES.TX_NOT_FOUND,
                stage: 'tx_lookup',
                tx_id: txId,
                error: `Transaction '${txId}' does not exist or was already cleared. Refusing to apply an empty overlay.`,
                overlay_errors: [],
                downstream_errors: [],
                test_passed: 0,
                test_failed: 0,
                attributed_failures: [],
              };
            }
            if (hasDirectOverlay && !hasComposeTxs) {
              const putRes = await this.txPut(txId, overlay, false, {
                expectedVersion,
                owner,
                ownerPid,
                allowSharedTx,
              });
              if (
                !putRes.ok &&
                putRes.error_code &&
                putRes.error_code !== SWARM_ERROR_CODES.CLAIM_CONFLICT &&
                !(allowEnvFiles && putRes.error_code === SWARM_ERROR_CODES.PATH_SANDBOX)
              ) {
                recordRepoEvent(this.repo, 'apply.blocked', {
                  ok: false,
                  error_code: putRes.error_code,
                  tx_id: txId,
                });
                return {
                  ...putRes,
                  overlay_errors: putRes.overlay_errors || [],
                  downstream_errors: putRes.downstream_errors || [],
                  test_passed: 0,
                  test_failed: 0,
                  attributed_failures: [],
                };
              }
              autoCreatedTx = Boolean(putRes.tx_id);
              tx = await this.txGet(txId);
            }
          }
          if (tx && tx.exists) {
            if (!allowSharedTx && tx.owner && owner && tx.owner !== owner && tx.lease_active !== false) {
              const ownerMismatchCode = SWARM_ERROR_CODES.TX_OWNER_MISMATCH || 'SWARM_E_TX_OWNER_MISMATCH';
              recordRepoEvent(this.repo, 'apply.blocked', {
                ok: false,
                error_code: ownerMismatchCode,
                tx_id: txId,
                active_owner: tx.owner,
                requested_owner: owner,
              });
              return {
                ok: false,
                error_code: ownerMismatchCode,
                stage: 'tx_owner_guard',
                tx_id: txId,
                active_owner: tx.owner,
                requested_owner: owner,
                error: `Refusing to apply tx '${txId}' owned by active session '${tx.owner}' from caller '${owner}'. Use a distinct tx_id per agent window or pass allowSharedTx: true (--shared-tx) for coordinated shared transactions.`,
                overlay_errors: [],
                downstream_errors: [],
                test_passed: 0,
                test_failed: 0,
                attributed_failures: [],
              };
            }
            if (
              !autoCreatedTx &&
              expectedVersion !== null &&
              expectedVersion !== undefined &&
              tx.version !== Number(expectedVersion)
            ) {
              recordRepoEvent(this.repo, 'apply.blocked', {
                ok: false,
                error_code: SWARM_ERROR_CODES.TX_CAS_MISMATCH,
                tx_id: txId,
                expected_version: Number(expectedVersion),
                actual_version: tx.version,
              });
              return {
                ok: false,
                error_code: SWARM_ERROR_CODES.TX_CAS_MISMATCH,
                stage: 'tx_cas',
                tx_id: txId,
                expected_version: Number(expectedVersion),
                actual_version: tx.version,
                error: `Transaction '${txId}' version changed (expected ${expectedVersion}, actual ${tx.version}). Re-read state before applying.`,
                overlay_errors: [],
                downstream_errors: [],
                test_passed: 0,
                test_failed: 0,
                attributed_failures: [],
              };
            }
            if (!allowStale && (tx.stale_disk_conflicts || []).length > 0) {
              recordRepoEvent(this.repo, 'apply.blocked', {
                ok: false,
                error_code: SWARM_ERROR_CODES.STALE_BASE,
                tx_id: txId,
                stale_files: tx.stale_disk_conflicts.map((s) => s.file),
              });
              return {
                ok: false,
                error_code: SWARM_ERROR_CODES.STALE_BASE,
                stage: 'stale_base_guard',
                tx_id: txId,
                stale_disk_conflicts: tx.stale_disk_conflicts,
                error: `Refusing to apply tx '${txId}' because ${tx.stale_disk_conflicts.length} base file(s) changed on disk after the transaction opened (${tx.stale_disk_conflicts.map((s) => s.file).join(', ')}). Pass --allow-stale (allow_stale: true) to override.`,
                overlay_errors: [],
                downstream_errors: [],
                test_passed: 0,
                test_failed: 0,
                attributed_failures: [],
              };
            }
            rebasedShards = Array.isArray(tx.rebased_shards) ? [...tx.rebased_shards] : [];
            effectiveOverlay = { ...(tx.overlay || {}), ...(overlay || {}) };
            if (!hasComposeTxs && tx.shards && typeof tx.shards === 'object') {
              for (const [rel, sInfo] of Object.entries(tx.shards)) {
                if (!isOverriddenInOverlay(rel) && sInfo && typeof sInfo === 'object') {
                  walShardMeta[rel] = {
                    options: sInfo.options || {},
                    entries: sInfo.entries || {},
                  };
                }
              }
            }
          }
        }

        // 1b. Composed multi-txId promotion and per-tx WAL provenance extraction
        if (hasComposeTxs) {
          const comp = await this.txCompose(cleanComposeTxIds);
          if (!comp || comp.ok === false) {
            return {
              ...(comp || {
                ok: false,
                error_code: SWARM_ERROR_CODES.TX_NOT_FOUND,
                stage: 'tx_compose',
                error: 'Failed to compose transactions.',
              }),
              overlay_errors: comp?.overlay_errors || [],
              downstream_errors: comp?.downstream_errors || [],
              test_passed: 0,
              test_failed: 0,
              attributed_failures: [],
            };
          }
          const unresolved = (comp.overlapping_files || []).filter(
            (ovItem) => ovItem && !isOverriddenInOverlay(ovItem.path)
          );
          if (unresolved.length > 0) {
            recordRepoEvent(this.repo, 'apply.blocked', {
              ok: false,
              error_code: SWARM_ERROR_CODES.CLAIM_CONFLICT,
              stage: 'tx_compose',
              compose_tx_ids: cleanComposeTxIds,
              overlapping_files: unresolved.length,
            });
            return {
              ok: false,
              error_code: SWARM_ERROR_CODES.CLAIM_CONFLICT,
              stage: 'tx_compose',
              compose_tx_ids: cleanComposeTxIds,
              overlapping_files: comp.overlapping_files,
              error:
                'Cannot auto-apply composed transactions (' +
                cleanComposeTxIds.join(', ') +
                ') because ' +
                unresolved.length +
                ' overlapping whole-file edit(s) need arbitration (' +
                unresolved.map((u) => u.path).join(', ') +
                '). Pass resolved file contents in overlay or use swarm_tx_shard.',
              overlay_errors: [],
              downstream_errors: [],
              test_passed: 0,
              test_failed: 0,
              attributed_failures: [],
            };
          }
          effectiveOverlay = {
            ...(tx && tx.exists ? tx.overlay || {} : {}),
            ...(comp.disjoint_overlay || {}),
            ...(overlay || {}),
          };
          const compProv = await this._buildComposedWalProvenance(comp, cleanComposeTxIds, isOverriddenInOverlay);
          walShardMeta = compProv.walShardMeta;
          walSubTxs = Object.keys(compProv.walSubTxs).length > 0 ? compProv.walSubTxs : null;
          if (compProv.rebasedShards.length > 0) {
            rebasedShards = Array.from(new Set([...rebasedShards, ...compProv.rebasedShards]));
          }
          if (!hasDirectOverlay && Object.keys(effectiveOverlay).length === 0 && !walSubTxs) {
            recordRepoEvent(this.repo, 'apply.blocked', {
              ok: false,
              error_code: SWARM_ERROR_CODES.TX_NOT_FOUND,
              compose_tx_ids: cleanComposeTxIds,
            });
            return {
              ok: false,
              error_code: SWARM_ERROR_CODES.TX_NOT_FOUND,
              stage: 'tx_lookup',
              compose_tx_ids: cleanComposeTxIds,
              error: `Composed transactions (${cleanComposeTxIds.join(', ')}) do not exist or were already cleared. Refusing to apply an empty overlay.`,
              overlay_errors: [],
              downstream_errors: [],
              test_passed: 0,
              test_failed: 0,
              attributed_failures: [],
            };
          }
        }

        const rebasedShardFiles = new Set(
          rebasedShards
            .map((r) => (typeof r === 'string' ? r : r?.file || r?.target || r?.path || null))
            .filter(Boolean)
        );

        // 2. Sandbox & payload validation
        const val = normalizeAndValidateOverlay(this.repo, effectiveOverlay, { allowEnvFiles });
        if (!val.ok) {
          if (autoCreatedTx && txId) {
            await this.txClear(txId, { owner, forceAll: Boolean(allowSharedTx) });
          }
          recordRepoEvent(this.repo, 'apply.blocked', {
            ok: false,
            error_code: val.error_code,
            tx_id: txId || (hasComposeTxs ? cleanComposeTxIds.join('+') : null),
          });
          return {
            ...val,
            overlay_errors: [],
            downstream_errors: [],
            test_passed: 0,
            test_failed: 0,
            attributed_failures: [],
          };
        }
        const cleanOverlay = val.normalized;

        // 2b. Peer-window Air-Traffic Control conflict guard
        const composedSet = hasComposeTxs ? new Set(cleanComposeTxIds) : null;
        if (owner && !allowSharedTx && Object.keys(cleanOverlay).length > 0) {
          const airTraffic = await this._getAirTrafficSafe({ viewerOwner: owner, excludeTxId: txId });
          const candidatePeers = (airTraffic.active_peers || []).filter(
            (p) => !(composedSet && p && composedSet.has(p.tx_id))
          );
          const peerConflicts = [];
          const cleanKeys = Object.keys(cleanOverlay).sort();
          for (const peer of candidatePeers) {
            if (!peer || !peer.owner || peer.owner === owner || peer.lease_active === false) continue;
            for (const rel of cleanKeys) {
              const myShardMetaForRel =
                walShardMeta && Object.prototype.hasOwnProperty.call(walShardMeta, rel)
                  ? walShardMeta[rel]
                  : null;
              const isMyShardedTarget = Boolean(myShardMetaForRel && !isOverriddenInOverlay(rel));
              const peerHasShardsOnRel = Boolean(
                peer.sharded_targets &&
                  Object.prototype.hasOwnProperty.call(peer.sharded_targets, rel) &&
                  !(Array.isArray(peer.claimed_files) && peer.claimed_files.includes(rel))
              );

              if (isMyShardedTarget && peerHasShardsOnRel) {
                const peerShardSet = new Set(
                  Array.isArray(peer.sharded_targets[rel]) ? peer.sharded_targets[rel] : []
                );
                const myShardKeys = Array.from(
                  new Set([
                    ...(Array.isArray(tx?.shards?.[rel]?.shard_keys) ? tx.shards[rel].shard_keys : []),
                    ...Object.keys(myShardMetaForRel.entries || {}).filter(
                      (k) => myShardMetaForRel.entries[k] !== undefined
                    ),
                  ])
                );
                const overlappingKeys = myShardKeys.filter((k) => peerShardSet.has(k));
                if (overlappingKeys.length > 0) {
                  peerConflicts.push({
                    file: rel,
                    kind: 'shard_key_overlap',
                    conflicting_shard_keys: overlappingKeys,
                    other_tx_id: peer.tx_id,
                    other_owner: peer.owner,
                    other_intent: peer.intent || null,
                    age_s: peer.age_s ?? 0,
                  });
                }
              } else if (
                (Array.isArray(peer.claimed_files) && peer.claimed_files.includes(rel)) ||
                (Array.isArray(peer.staged_files) && peer.staged_files.includes(rel)) ||
                (peer.sharded_targets && Object.prototype.hasOwnProperty.call(peer.sharded_targets, rel))
              ) {
                peerConflicts.push({
                  file: rel,
                  other_tx_id: peer.tx_id,
                  other_owner: peer.owner,
                  other_intent: peer.intent || null,
                  age_s: peer.age_s ?? 0,
                });
              }
            }
          }

          if (peerConflicts.length > 0) {
            if (autoCreatedTx && txId) {
              await this.txClear(txId, { owner, forceAll: Boolean(allowSharedTx) });
            }
            recordRepoEvent(this.repo, 'apply.blocked', {
              ok: false,
              error_code: SWARM_ERROR_CODES.CLAIM_CONFLICT,
              stage: 'air_traffic_claim',
              tx_id: txId || (hasComposeTxs ? cleanComposeTxIds.join('+') : null),
              conflicts: peerConflicts.length,
            });
            return {
              ok: false,
              error_code: SWARM_ERROR_CODES.CLAIM_CONFLICT,
              stage: 'air_traffic_claim',
              tx_id: txId || (hasComposeTxs ? cleanComposeTxIds.join('+') : null),
              conflicts: peerConflicts,
              active_peers: candidatePeers,
              error: `Refusing to apply ${peerConflicts.length} file(s) actively claimed or staged by another agent window (${peerConflicts.map((c) => `${c.file} -> ${c.other_owner}${c.other_intent ? ' ("' + c.other_intent + '")' : ''}`).join(', ')}). Coordinate disjoint targets or wait for the peer session to promote first.`,
              overlay_errors: [],
              downstream_errors: [],
              test_passed: 0,
              test_failed: 0,
              attributed_failures: [],
            };
          }
        }

        // 3. Git dirty-file overwrite guard (exempting files auto-rebased onto a clean WAL commit from a concurrent window)
        if (!allowDirty) {
          const rawDirtyFiles = this.findDirtyOverlayTargets(cleanOverlay);
          const hasShardedWalCandidates = rebasedShardFiles.size > 0 || (hasComposeTxs && Object.keys(walShardMeta).length > 0);
          const dirtyFiles = hasShardedWalCandidates
            ? rawDirtyFiles.filter(
                (f) =>
                  !(
                    (rebasedShardFiles.has(f) || (hasComposeTxs && Object.prototype.hasOwnProperty.call(walShardMeta, f))) &&
                    isCleanWalHeadOnDisk(this.repo, f)
                  )
              )
            : rawDirtyFiles;
          if (dirtyFiles.length > 0) {
            recordRepoEvent(this.repo, 'apply.blocked', {
              ok: false,
              error_code: SWARM_ERROR_CODES.DIRTY_WORKTREE,
              tx_id: txId || (hasComposeTxs ? cleanComposeTxIds.join('+') : null),
              dirty_files: dirtyFiles,
            });
            return {
              ok: false,
              error_code: SWARM_ERROR_CODES.DIRTY_WORKTREE,
              stage: 'dirty_worktree_guard',
              dirty_files: dirtyFiles,
              error: `Refusing to overwrite ${dirtyFiles.length} uncommitted file(s) in working tree (${dirtyFiles.join(', ')}). Commit or stash your edits first, or pass --allow-dirty (allow_dirty: true) to override.`,
              overlay_errors: [],
              downstream_errors: [],
              test_passed: 0,
              test_failed: 0,
              attributed_failures: [],
            };
          }
        }

        // 4. Incremental or full copy-on-write staging verification
        let baseResult = null;
        let extraFlags = {};
        if (priorVerification && priorVerification.ok && !testFiles && rebasedShards.length === 0) {
          const alreadySet = new Set(priorVerification.verified_test_files || []);
          const deletedSet = new Set(val.deletions);
          const overlayTests = Object.keys(val.writes).filter(
            (f) => !f.endsWith('.d.ts') && (TEST_FILE_RE.test(f) || isPythonTestPath(f))
          );
          const allExpected = Array.from(
            new Set([
              ...RepoEngine.discoverTestFiles(this.repo, { adapter: this.adapter }).filter((f) => !deletedSet.has(f)),
              ...overlayTests,
            ])
          ).sort();
          const remaining = allExpected.filter((f) => !alreadySet.has(f));

          if (remaining.length === 0) {
            let lateUrlPatch = {};
            if (verifyUrls === true && !priorVerification.url_verification) {
              const tUrl0 = performance.now();
              const urlCheck = await verifyOverlayUrls(cleanOverlay, { timeoutMs: urlTimeoutMs });
              if (!urlCheck.ok) {
                const brokenUrls = Array.isArray(urlCheck.broken_urls) ? urlCheck.broken_urls : [];
                const elapsedS = Math.round(performance.now() - tUrl0) / 1000;
                recordRepoEvent(this.repo, 'staging.verified', {
                  ok: false,
                  error_code: SWARM_ERROR_CODES.TESTS_FAILED,
                  stage: 'url_verification',
                  broken_urls: brokenUrls.length,
                  url_checked_count: urlCheck.checked_count ?? 0,
                  elapsed_s: elapsedS,
                });
                return {
                  ok: false,
                  error_code: SWARM_ERROR_CODES.TESTS_FAILED,
                  stage: 'url_verification',
                  broken_urls: brokenUrls,
                  url_checked_count: urlCheck.checked_count ?? 0,
                  url_verification: urlCheck,
                  error: `${brokenUrls.length} unreachable URL(s) in overlay: ${formatBrokenUrlsSummary(brokenUrls)}`,
                  elapsed_s: elapsedS,
                  overlay_errors: [],
                  downstream_errors: [],
                  test_passed: 0,
                  test_failed: 0,
                  attributed_failures: [],
                };
              }
              lateUrlPatch = { url_verification: urlCheck };
            }
            baseResult = { ...priorVerification, ...lateUrlPatch };
            extraFlags = { double_stage_skipped: true };
          } else {
            const restVer = await this.verifyInStaging(cleanOverlay, {
              testFiles: remaining,
              skipTypecheck: true,
              timeoutMs,
              projects,
              verifyUrls: Boolean(verifyUrls) && !priorVerification.url_verification,
              urlTimeoutMs,
              allowEnvFiles,
              stageBuild,
              includeDist,
            });
            if (!restVer.ok) return restVer;
            baseResult = {
              ...restVer,
              ...(priorVerification.stage_build && !restVer.stage_build
                ? { stage_build: priorVerification.stage_build }
                : {}),
              ...(priorVerification.url_verification ? { url_verification: priorVerification.url_verification } : {}),
              test_passed: (priorVerification.test_passed || 0) + (restVer.test_passed || 0),
              tests_selected: allExpected.length,
              tests_total_files: allExpected.length,
            };
            extraFlags = { incremental_remaining_suites_only: remaining.length };
          }
        } else {
          const ver = await this.verifyInStaging(cleanOverlay, {
            testFiles,
            selective: Boolean(selective),
            timeoutMs,
            projects,
            verifyUrls: Boolean(verifyUrls),
            urlTimeoutMs,
            allowEnvFiles,
            stageBuild,
            includeDist,
          });
          if (!ver.ok) return ver;
          baseResult = ver;
        }

        // 5. Crash-atomic Two-Phase WAL Commit (with automatic rollback on mid-batch fault)
        const walTxId = txId || (hasComposeTxs ? cleanComposeTxIds.join('+') : null);
        const walRes = await commitOverlayWithWal(this.repo, cleanOverlay, {
          correlationId,
          txId: walTxId,
          owner,
          shardMeta: Object.keys(walShardMeta).length > 0 ? walShardMeta : null,
          subTxs: walSubTxs,
          failAtWriteIndex: _testFailAtWriteIndex,
        });
        if (!walRes.ok) {
          return {
            ...walRes,
            overlay_errors: [],
            downstream_errors: [],
            test_passed: baseResult.test_passed || 0,
            test_failed: 0,
            attributed_failures: [],
          };
        }

        this._baselineErrSet = null;

        if (txId && (!hasComposeTxs || !cleanComposeTxIds.includes(txId))) {
          await this.txClear(txId, { owner, forceAll: Boolean(allowSharedTx) });
        }
        if (hasComposeTxs) {
          for (const cid of cleanComposeTxIds) {
            await this.txClear(cid, { owner, forceAll: true });
          }
        }

        return {
          ...baseResult,
          ...extraFlags,
          ok: true,
          applied_files: walRes.applied_files,
          deleted_files: walRes.deleted_files,
          journal_id: walRes.commit_receipt?.journal_id || null,
          commit_receipt: walRes.commit_receipt,
          ...(hasComposeTxs ? { composed_tx_ids: cleanComposeTxIds } : {}),
          ...(rebasedShards.length > 0 ? { rebased_shards: rebasedShards } : {}),
          ...(baseResult?.stage_build?.ran === true
            ? {
                post_apply_build_recommended: true,
                post_apply_hint:
                  'Stage build verified cleanly inside isolated staging; run your build command in the working tree if this repository commits or deploys prebuilt dist/ artifacts.',
              }
            : {}),
        };
      },
      { timeoutMs: lockBudgetMs, staleMs: lockBudgetMs, label: 'repo-promote' }
    );
  }

  async undo({
    journalId = null,
    txId = null,
    toVersion = null,
    steps = 1,
    dropFiles = [],
    dropShards = {},
    force = false,
    owner = null,
    ownerPid = null,
    allowSharedTx = false,
  } = {}) {
    const promoteLockPath = path.join(getRepoRuntimeDir(this.repo), 'promote.lock');
    return withFileLock(
      promoteLockPath,
      async () => {
        const hasRamArgs =
          (toVersion !== null && toVersion !== undefined) ||
          (Array.isArray(dropFiles) && dropFiles.length > 0) ||
          Boolean(dropShards && typeof dropShards === 'object' && Object.keys(dropShards).length > 0);
        if (hasRamArgs) {
          if (!txId) {
            return {
              ok: false,
              error_code: SWARM_ERROR_CODES.TX_NOT_FOUND,
              stage: 'tx_rollback',
              error: 'RAM rollback options (to_version, drop_files, drop_shards) require a tx_id (--tx).',
            };
          }
          return await this.txRollback(txId, {
            toVersion,
            steps,
            dropFiles,
            dropShards,
            owner,
            ownerPid,
            allowSharedTx,
          });
        }
        if (txId && !journalId) {
          const walUndo = await undoWalCommit(this.repo, { txId, force });
          if (walUndo.ok || walUndo.error_code !== SWARM_ERROR_CODES.UNDO_NOT_FOUND) {
            return walUndo;
          }
          const liveTx = await this.txGet(txId);
          if (liveTx && liveTx.exists) {
            return await this.txRollback(txId, {
              steps,
              owner,
              ownerPid,
              allowSharedTx,
            });
          }
          return walUndo;
        }
        return await undoWalCommit(this.repo, { journalId, txId, force });
      },
      { timeoutMs: 60_000, staleMs: 120_000, label: 'repo-undo' }
    );
  }

  async status({ eventLimit = 25, viewerOwner = null } = {}) {
    const txList = await this.txList({ viewerOwner });
    return {
      ok: true,
      repo: this.repo,
      active_transactions: txList.transactions || [],
      air_traffic: txList.air_traffic || null,
      recent_commits: listWalReceipts(this.repo, { limit: 10 }),
      recent_events: readRepoEvents(this.repo, { limit: eventLimit }),
    };
  }

  async doctor({
    smoke = false,
    timeoutMs = null,
    projects = null,
    viewerOwner = null,
    stageBuild = null,
    includeDist = null,
  } = {}) {
    const t0 = performance.now();
    const checks = [];
    const nodeVer = process.versions.node;
    const [maj, min] = nodeVer.split('.').map(Number);
    const hasRegHooks = typeof (await import('node:module')).registerHooks === 'function';
    const nodeOk = maj > 20 || (maj === 20 && min >= 10);
    checks.push({
      check: 'node_runtime',
      ok: nodeOk,
      detail: `Node v${nodeVer} (${hasRegHooks ? 'synchronous module.registerHooks active' : 'async module.register fallback'})`,
      advice: nodeOk
        ? hasRegHooks
          ? 'Synchronous module.registerHooks and native TypeScript stripping active.'
          : 'Async module.register loader active; .ts, .tsx, and .jsx transpile in memory via TypeScript on Node 20+.'
        : 'Upgrade to Node >= 20.10.0 (Node 22 LTS or 24 LTS recommended).',
    });

    const stack = this._detectStack();
    let idx = null;
    let baseChk = null;
    let canRunSmoke = false;

    if (stack.adapter === 'python') {
      const pyInfo = findPythonExecutable(this.repo);
      const pyBin = pyInfo?.bin || pyInfo?.path || null;
      const pyVer = pyInfo?.version || 'unknown';
      const pyOk = Boolean(pyInfo?.ok && pyBin);

      checks.push({
        check: 'python_runtime',
        ok: pyOk,
        detail: pyOk
          ? `Python v${pyVer} (${pyBin})`
          : `Python 3 interpreter not found${pyInfo?.error ? ': ' + pyInfo.error : ''}`,
        advice: pyOk
          ? 'Zero-pip Python stdlib ast indexer and RAM overlay link/syntax checker use this interpreter.'
          : 'Install Python >= 3.9 (or create .venv/bin/python) before running Python waves.',
      });

      const hasMixedSubprojects = Array.isArray(stack.subprojects) && stack.subprojects.length > 0;
      checks.push({
        check: 'project_stack',
        ok: Boolean(stack.supported),
        detail: `Adapter '${stack.adapter}' (${stack.framework} · ${stack.language}${stack.config_file ? ' · ' + stack.config_file : ''})`,
        advice: hasMixedSubprojects
          ? `Mixed full-stack repo: Python waves run at '.' and JS/TS frontend waves can also target ${stack.subprojects.map((s) => './' + s).join(', ')}.`
          : 'Zero-pip Python stdlib ast 1-hop slicing, RAM import/symbol checking, and copy-on-write pytest/unittest staging are active.',
      });

      if (pyOk && stack.supported) {
        idx = await this.index();
        baseChk = await this.checkOverlay({});
        checks.push({
          check: 'ram_daemon_index',
          ok: Boolean(idx?.ok),
          detail: `${idx?.file_count ?? 0} source/test files indexed in ${idx?.elapsed_ms ?? 0} ms`,
          advice: '1-hop Python AST signature slicing keeps nanobot prompts ~3-4 KB regardless of total repository file count.',
        });
        const baseDiagnostics = [...(baseChk?.overlay_errors || []), ...(baseChk?.downstream_errors || [])];
        checks.push({
          check: 'baseline_typecheck',
          ok: Boolean(baseChk?.ok),
          detail: baseChk?.ok
            ? `0 baseline Python AST or module-link errors (${baseChk.elapsed_ms} ms)`
            : `${new Set(baseDiagnostics.map((e) => e.file)).size} pre-existing file(s) with errors (${baseDiagnostics.length} diagnostic(s))`,
          advice: baseChk?.ok
            ? 'Clean baseline ensures any downstream error during a wave reflects the new change.'
            : 'Pre-existing errors in untouched files are baseline-filtered during waves so unrelated tasks still ship cleanly.',
        });
        canRunSmoke = true;
      }
    } else {
      let tsPath = null;
      let tsVer = null;
      try {
        tsPath = resolveTsLib(this.repo);
        const req = createRequire(import.meta.url);
        tsVer = req(tsPath).version;
      } catch {}

      checks.push({
        check: 'typescript_compiler',
        ok: Boolean(tsPath),
        detail: tsPath ? `TypeScript v${tsVer} (${tsPath})` : 'typescript not found in repo node_modules',
        advice: tsPath
          ? 'Resident Unix-socket daemon reuses this compiler in RAM for ~20-35 ms whole-repo typechecks.'
          : 'Run `npm install -D typescript` (or `pnpm add -D typescript`) in the target repo before running waves.',
      });

      const hasSubprojects = !stack.supported && stack.subprojects && stack.subprojects.length > 0;
      checks.push({
        check: 'project_stack',
        ok: stack.supported,
        detail: stack.supported
          ? `Adapter '${stack.adapter}' (${stack.framework} · ${stack.language} · ${stack.config_file})`
          : hasSubprojects
            ? `Unsupported root (${stack.language}), found JS/TS subproject(s): ${stack.subprojects.map((s) => './' + s).join(', ')}`
            : `Unsupported repository layout (${stack.language})`,
        advice: stack.supported
          ? stack.framework === 'vanilla-esm'
            ? 'Zero-config browser ES modules (.js/.mjs) check syntax, imports, and named exports in memory with 0 config files on disk.'
            : stack.framework === 'vite'
              ? 'Vite .js/.jsx zero-tsconfig apps, tsconfig.app.json references, and vite.config aliases run natively in RAM.'
              : 'Full AST 1-hop slicing, RAM overlay checking, and copy-on-write test staging are active.'
          : hasSubprojects
            ? `Run 'npx swarm-repo doctor ./${stack.subprojects[0]}' and 'npx swarm-repo init ./${stack.subprojects[0]} --portable'.`
            : 'swarm-repo targets TypeScript, JavaScript, Vite, Next.js, Vanilla ESM, and Python packages; run single or native subagents directly on Go, Rust, or pure static HTML sites.',
      });

      const tsCfg = this._loadRepoTsConfig();
      checks.push({
        check: 'tsconfig',
        ok: tsCfg.configOk,
        detail: !tsCfg.configOk
          ? `Invalid or unsupported config in ${this.repo}${tsCfg.configError ? ': ' + tsCfg.configError : ''}`
          : tsCfg.synthesizedJs
            ? `Synthesized in-memory allowJs/JSX config (${tsCfg.rules.length} vite/path alias rule(s); 0 files written to disk)`
            : `Parsed ${stack.config_file} (${tsCfg.rules.length} path alias rule(s), jsx=${tsCfg.compilerOptions.jsx ?? 'none'})`,
        advice:
          stack.framework === 'vanilla-esm'
            ? 'Zero-config browser ES modules (.js/.mjs) check syntax, imports, and named exports in memory with 0 config files on disk.'
            : tsCfg.synthesizedJs
              ? 'RAM daemon checks JS/JSX syntax plus broken relative/alias imports and missing named exports across all modules.'
              : 'JSONC comments, tsconfig.app.json references, path aliases (@/*), and Next.js jsx:preserve work automatically.',
      });

      if (tsPath && tsCfg.configOk) {
        idx = await this.index();
        baseChk = await this.checkOverlay({});
        checks.push({
          check: 'ram_daemon_index',
          ok: Boolean(idx?.ok),
          detail: `${idx.file_count} source/test files indexed in ${idx.elapsed_ms} ms`,
          advice: '1-hop AST slicing keeps nanobot prompts ~3-4 KB regardless of total repository file count.',
        });
        checks.push({
          check: 'baseline_typecheck',
          ok: Boolean(baseChk?.ok),
          detail: baseChk?.ok
            ? `0 baseline ${tsCfg.synthesizedJs ? 'syntax or module-link' : 'TypeScript'} errors (${baseChk.elapsed_ms} ms)`
            : `${new Set((baseChk?.downstream_errors || []).map((e) => e.file)).size} pre-existing file(s) with errors (${(baseChk?.downstream_errors || []).length} diagnostic(s))`,
          advice: baseChk?.ok
            ? 'Clean baseline ensures any downstream error during a wave reflects the new change.'
            : 'Pre-existing errors in untouched files are baseline-filtered during waves so unrelated tasks still ship cleanly.',
        });
        canRunSmoke = true;
      }
    }

    const runner = this.detectTestRunner(this.repo, { projects });
    const effectiveTimeoutMs = this.resolveTestTimeoutMs(runner.kind, timeoutMs);
    const testFiles = RepoEngine.discoverTestFiles(this.repo, { adapter: this.adapter });
    const extraDetail =
      runner.extraArgs && runner.extraArgs.length > 0 ? ` [${runner.extraArgs.join(' ')}]` : '';
    checks.push({
      check: 'test_runner',
      ok: true,
      detail: `Detected runner '${runner.kind}'${extraDetail} (timeout ${Math.round(effectiveTimeoutMs / 1000)}s · ${testFiles.length} test/spec file(s) discovered)`,
      advice:
        testFiles.length > 0
          ? `Wave 3 staging runs '${runner.kind}'${extraDetail} automatically and isolates failures in one pass.`
          : stack.adapter === 'python'
            ? 'No existing test_*.py/*_test.py suites found; Wave 2 nanobots will still generate and verify new Python tests.'
            : 'No existing *.test.ts/*.spec.tsx suites found; Wave 2 nanobots will still generate and verify new spec tests.',
    });

    if (smoke && (testFiles.length > 0 || runner.kind === 'script') && canRunSmoke) {
      const smokeTarget =
        testFiles.length === 0
          ? '(package.json:scripts.test)'
          : stack.adapter === 'python'
            ? testFiles[0]
            : testFiles.find(
                (f) => !/(?:^|\/)(?:harness|e2e|storybook)\//i.test(f) && /\.(ts|js|mts|mjs|cjs)$/i.test(f)
              ) ||
              testFiles.find((f) => /\.(ts|js|mts|mjs|cjs)$/i.test(f)) ||
              testFiles[0];
      const smokeVer = await this.verifyInStaging(
        {},
        {
          testFiles: testFiles.length > 0 ? [smokeTarget] : null,
          skipTypecheck: true,
          timeoutMs: timeoutMs ?? 60_000,
          projects,
          stageBuild,
          includeDist,
        }
      );
      const errSnip = smokeVer.attributed_failures?.[0]?.error || smokeVer.error || '';
      const needsPlaywright = /ms-playwright|npx playwright install/i.test(errSnip);
      checks.push({
        check: 'runner_smoke',
        ok: Boolean(smokeVer.ok),
        detail: smokeVer.ok
          ? `Executed '${smokeTarget}' cleanly via '${runner.kind}' (${smokeVer.elapsed_s} s)`
          : needsPlaywright
            ? `Browser test '${smokeTarget}' requires Playwright browsers (run 'npx playwright install')`
            : `Smoke test '${smokeTarget}' failed in '${runner.kind}': ${buildFailureFocusedSnippet(errSnip, 220).replace(/\s+/g, ' ')}`,
        advice: smokeVer.ok
          ? 'Copy-on-write staging verified end-to-end test execution with 0 working-tree writes.'
          : needsPlaywright
            ? 'Install Playwright browsers once with `npx playwright install` so browser-backed Vitest suites can run in staging.'
            : 'Check custom runner flags or pass --project / .swarm-repo.json if your repo uses custom test projects.',
      });
    }

    const enclosingRoot = findEnclosingWorkspaceRoot(this.repo);
    const realRepo = realpathSafe(this.repo);
    const stageParent = resolveSameDeviceStageParent(this.repo, enclosingRoot);
    let sameDev = false;
    try {
      sameDev = fs.statSync(stageParent).dev === fs.statSync(this.repo).dev;
    } catch {}
    const workspaceNote =
      enclosingRoot !== realRepo ? ` · virtual workspace root ${enclosingRoot}` : '';
    checks.push({
      check: 'hardlink_staging',
      ok: sameDev,
      detail: `Staging parent ${stageParent} (${sameDev ? 'same filesystem -> O(1) copy-on-write FICLONE clones' : 'cross-device copy fallback'}${workspaceNote})`,
      advice:
        enclosingRoot !== realRepo
          ? 'Parent workspace siblings (e.g. ../supabase, ../fixtures, ../scripts) are symlink-mirrored automatically in staging.'
          : 'Build caches (.next, .turbo, dist, coverage, .venv, __pycache__) are skipped automatically so staging stays sub-50 ms.',
    });

    let airTraffic = null;
    if (canRunSmoke) {
      airTraffic = await this._getAirTrafficSafe({ viewerOwner });
      checks.push({
        check: 'air_traffic_control',
        ok: true,
        detail:
          airTraffic.active_peer_count > 0
            ? `${airTraffic.active_peer_count} concurrent peer session(s) active (${airTraffic.active_peers.map((p) => p.tx_id).join(', ')})`
            : '0 concurrent peer sessions active on this checkout (shared tower idle)',
        advice:
          'Register planned files with swarm_claim (or nanite-swarm claim) before editing so concurrent agent windows detect file overlaps in <5 ms and auto-rebase disjoint shards on apply.',
      });
    }

    const hasApiKey = Boolean(
      process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || process.env.OPENAI_API_KEY
    );
    checks.push({
      check: 'execution_modes',
      ok: true,
      detail: hasApiKey
        ? 'API key detected: both `swarm-repo run` (direct JSON, 4-5x fewer input tokens) and `swarm-repo mcp` ready'
        : 'Zero-key mode ready via `swarm-repo mcp` (set GEMINI_API_KEY or OPENAI_API_KEY to unlock direct `swarm-repo run`)',
      advice: 'Use `swarm-repo init` to register the stdio MCP server in .mcp.json with portable team-safe commands.',
    });

    const requiredChecks =
      stack.adapter === 'python'
        ? ['node_runtime', 'python_runtime', 'project_stack']
        : ['node_runtime', 'typescript_compiler', 'project_stack', 'tsconfig'];
    if (smoke && checks.some((c) => c.check === 'runner_smoke')) {
      requiredChecks.push('runner_smoke');
    }
    const hardOk = checks
      .filter((c) => requiredChecks.includes(c.check))
      .every((c) => c.ok);

    return {
      ok: hardOk,
      baseline_clean: Boolean(baseChk?.ok),
      repo: this.repo,
      stack,
      elapsed_ms: Math.round((performance.now() - t0) * 10) / 10,
      air_traffic: airTraffic,
      checks,
    };
  }
}
