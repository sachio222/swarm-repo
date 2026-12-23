// Language & Bundler Adapter registry seam for `swarm-repo` v1.6.2.
// Active adapter: `ts-js-vite` (covers TypeScript, Next.js, Vite `.ts`/`.tsx` with `tsconfig.app.json` references,
// Vite `.js`/`.jsx` SPAs with zero `tsconfig.json`, and Node ESM/CJS repositories).
// Designed so a future `python` adapter (`ast` `.pyi` 1-hop slicer + `ty`/`pyright` + `pytest` COW staging) plugs into
// the exact same `detectProjectStack` / `RepoEngine` contract without changing `mcp.mjs` or `txCompose`.
import fs from 'node:fs';
import path from 'node:path';

export const VITE_CONFIG_FILES = [
  'vite.config.ts',
  'vite.config.mts',
  'vite.config.js',
  'vite.config.mjs',
];

const NEXT_CONFIG_FILES = [
  'next.config.ts',
  'next.config.mjs',
  'next.config.js',
  'next.config.cjs',
];

const SKIP_SUBPROJECT_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.next',
  '.turbo',
  'coverage',
]);

const WORKSPACE_CONTAINER_DIRS = new Set(['apps', 'packages']);

const PRIORITY_APP_DIRS = ['web', 'frontend', 'client', 'app', 'ui', 'hub', 'site'];

const JS_TS_MARKERS = ['tsconfig.json', 'jsconfig.json', 'package.json', ...VITE_CONFIG_FILES];

function toPosix(p) {
  return p.split(path.sep).join('/');
}

function listSubdirs(dirPath) {
  try {
    return fs
      .readdirSync(dirPath, { withFileTypes: true })
      .filter((entry) => {
        if (!entry.isDirectory()) return false;
        if (entry.name.startsWith('.')) return false;
        if (SKIP_SUBPROJECT_DIRS.has(entry.name)) return false;
        return true;
      })
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

function hasJsTsMarker(dirPath) {
  return JS_TS_MARKERS.some((marker) => fs.existsSync(path.join(dirPath, marker)));
}

/**
 * Discovers JS/TS subprojects one level deep under `repoRoot` (and one level inside `apps/` or `packages/`).
 * Returns POSIX relative paths ordered with common app folders first.
 */
export function findJsTsSubprojects(repoRoot) {
  const absRoot = path.resolve(repoRoot);
  const found = new Set();

  for (const dirName of listSubdirs(absRoot)) {
    const fullDir = path.join(absRoot, dirName);
    if (hasJsTsMarker(fullDir)) {
      found.add(dirName);
    }
    if (WORKSPACE_CONTAINER_DIRS.has(dirName)) {
      for (const nestedName of listSubdirs(fullDir)) {
        const nestedFull = path.join(fullDir, nestedName);
        if (hasJsTsMarker(nestedFull)) {
          found.add(`${dirName}/${nestedName}`);
        }
      }
    }
  }

  return [...found].sort((a, b) => {
    const baseA = a.split('/').pop();
    const baseB = b.split('/').pop();
    const prioA = PRIORITY_APP_DIRS.indexOf(baseA);
    const prioB = PRIORITY_APP_DIRS.indexOf(baseB);
    const rankA = prioA === -1 ? PRIORITY_APP_DIRS.length : prioA;
    const rankB = prioB === -1 ? PRIORITY_APP_DIRS.length : prioB;
    if (rankA !== rankB) return rankA - rankB;

    const depthA = a.split('/').length;
    const depthB = b.split('/').length;
    if (depthA !== depthB) return depthA - depthB;

    return a < b ? -1 : a > b ? 1 : 0;
  });
}

/**
 * Statically extracts `resolve.alias` mappings from `vite.config.{ts,mts,js,mjs}` without executing arbitrary user code.
 * Supports both object syntax (`alias: { '@': path.resolve(__dirname, './src') }`)
 * and array syntax (`alias: [{ find: '@', replacement: fileURLToPath(new URL('./src', import.meta.url)) }]`).
 * Returns TypeScript-compatible `paths` object, e.g. `{ "@/*": ["./src/*"] }`.
 */
export function extractViteConfigPaths(repoRoot) {
  const absRoot = path.resolve(repoRoot);
  const cfgName = VITE_CONFIG_FILES.find((f) => fs.existsSync(path.join(absRoot, f)));
  if (!cfgName) return { viteConfigFile: null, paths: {} };

  let text = '';
  try {
    text = fs.readFileSync(path.join(absRoot, cfgName), 'utf8');
  } catch {
    return { viteConfigFile: cfgName, paths: {} };
  }

  // Strip single-line and block comments so commented-out aliases are ignored
  const clean = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const rawPairs = [];

  // 1. Array form: `{ find: '@', replacement: ... './src' ... }`
  const arrRe = /find\s*:\s*['"]([^'"]+)['"]\s*,\s*replacement\s*:\s*([^\n}]+)/g;
  let m;
  while ((m = arrRe.exec(clean)) !== null) {
    const key = m[1].trim();
    const rhs = m[2];
    const strLiterals = [...rhs.matchAll(/['"]([^'"]+)['"]/g)].map((x) => x[1]);
    if (strLiterals.length > 0) {
      rawPairs.push([key, strLiterals[strLiterals.length - 1]]);
    }
  }

  // 2. Object form inside `alias: { ... }`
  const aliasBlockMatch = clean.match(/\balias\s*:\s*\{([\s\S]*?)\}/);
  if (aliasBlockMatch) {
    const body = aliasBlockMatch[1];
    const propRe = /['"]?(@[A-Za-z0-9_/-]*|~[A-Za-z0-9_/-]*|[A-Za-z0-9_]+)['"]?\s*:\s*([^\n}]+)/g;
    let pm;
    while ((pm = propRe.exec(body)) !== null) {
      const key = pm[1].trim();
      const rhs = pm[2];
      const strLiterals = [...rhs.matchAll(/['"]([^'"]+)['"]/g)].map((x) => x[1]);
      if (strLiterals.length > 0) {
        rawPairs.push([key, strLiterals[strLiterals.length - 1]]);
      }
    }
  }

  const pathsOut = {};
  for (const [rawKey, rawTarget] of rawPairs) {
    if (!rawKey || !rawTarget) continue;
    const cleanKey = rawKey.replace(/\/+$/, '');
    let relTarget = rawTarget.trim().replace(/^\/+/, '').replace(/^\.\//, '').replace(/\/+$/, '');
    if (!relTarget) relTarget = '.';
    const diskDir = path.join(absRoot, relTarget);
    const isDir = !path.extname(relTarget) || (fs.existsSync(diskDir) && fs.statSync(diskDir).isDirectory());
    if (isDir) {
      const pat = cleanKey.endsWith('/*') ? cleanKey : `${cleanKey}/*`;
      const tgt = relTarget === '.' ? './*' : `./${toPosix(relTarget)}/*`;
      pathsOut[pat] = [tgt];
    } else {
      pathsOut[cleanKey] = [`./${toPosix(relTarget)}`];
    }
  }

  return { viteConfigFile: cfgName, paths: pathsOut };
}

export function detectProjectStack(repoRoot) {
  const absRoot = path.resolve(repoRoot);
  const hasTsConfig = fs.existsSync(path.join(absRoot, 'tsconfig.json'));
  const hasJsConfig = fs.existsSync(path.join(absRoot, 'jsconfig.json'));
  const viteCfg = VITE_CONFIG_FILES.find((f) => fs.existsSync(path.join(absRoot, f))) || null;
  const nextCfg = NEXT_CONFIG_FILES.find((f) => fs.existsSync(path.join(absRoot, f))) || null;
  const hasPkgJson = fs.existsSync(path.join(absRoot, 'package.json'));
  const hasPyProject =
    fs.existsSync(path.join(absRoot, 'pyproject.toml')) || fs.existsSync(path.join(absRoot, 'requirements.txt'));

  let framework = 'node';
  if (viteCfg) framework = 'vite';
  else if (nextCfg) framework = 'nextjs';

  if (hasTsConfig) {
    return {
      supported: true,
      adapter: 'ts-js-vite',
      language: 'typescript',
      framework,
      config_file: 'tsconfig.json',
      vite_config: viteCfg,
      subprojects: [],
    };
  }

  if (hasJsConfig || viteCfg || hasPkgJson) {
    return {
      supported: true,
      adapter: 'ts-js-vite',
      language: 'javascript-jsx',
      framework,
      config_file: hasJsConfig ? 'jsconfig.json' : viteCfg || 'package.json (synthesized allowJs)',
      vite_config: viteCfg,
      subprojects: [],
    };
  }

  const subprojects = findJsTsSubprojects(absRoot);
  const hasStaticHtml = fs.existsSync(path.join(absRoot, 'index.html'));

  if (hasPyProject && hasStaticHtml) {
    return {
      supported: false,
      adapter: 'static-or-python',
      language: 'python+static-html',
      framework: 'static-html',
      config_file: 'index.html',
      vite_config: null,
      subprojects,
    };
  }

  if (hasPyProject) {
    return {
      supported: false,
      adapter: 'python-planned',
      language: 'python',
      framework: 'python',
      config_file: 'pyproject.toml',
      vite_config: null,
      subprojects,
    };
  }

  if (hasStaticHtml) {
    return {
      supported: false,
      adapter: 'static-html',
      language: 'static-html',
      framework: 'static-html',
      config_file: 'index.html',
      vite_config: null,
      subprojects,
    };
  }

  return {
    supported: false,
    adapter: 'unknown',
    language: 'unknown',
    framework: 'unknown',
    config_file: null,
    vite_config: null,
    subprojects,
  };
}
