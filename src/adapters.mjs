// Language & Bundler Adapter registry seam for `swarm-repo` v1.7.0.
// Active adapters:
//   - `ts-js-vite`: TypeScript, Next.js, Vite `.ts`/`.tsx` (`tsconfig.app.json` references),
//     Vite `.js`/`.jsx` SPAs with zero `tsconfig.json`, Node ESM/CJS, and zero-config `vanilla-esm` module graphs.
//   - `python`: Zero-pip native Python stdlib `ast` `.pyi` 1-hop slicer, RAM overlay checker, and `pytest`/`unittest` COW staging.
import fs from 'node:fs';
import path from 'node:path';
import { scanPythonModuleGraph } from './python_adapter.mjs';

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

const PYTHON_CONFIG_FILES = [
  'pyproject.toml',
  'requirements.txt',
  'setup.py',
  'Pipfile',
  'setup.cfg',
];

const PYTEST_HINT_FILES = [
  'pyproject.toml',
  'requirements.txt',
  'requirements-dev.txt',
  'requirements-test.txt',
  'Pipfile',
  'setup.cfg',
  'setup.py',
  'tox.ini',
];

const SKIP_SUBPROJECT_DIRS = new Set([
  '.git',
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  'dist',
  'build',
  'out',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.astro',
  '.turbo',
  'coverage',
  'vendor',
  '.staging',
  '.swarm-repo',
  'playwright-report',
  'test-results',
]);

const WORKSPACE_CONTAINER_DIRS = new Set(['apps', 'packages']);

const PRIORITY_APP_DIRS = ['web', 'frontend', 'client', 'app', 'ui', 'hub', 'site'];

const JS_TS_MARKERS = [
  'tsconfig.json',
  'jsconfig.json',
  'package.json',
  ...VITE_CONFIG_FILES,
  ...NEXT_CONFIG_FILES,
];

const SUBPROJECT_BOUNDARY_FILES = [...JS_TS_MARKERS, ...PYTHON_CONFIG_FILES, 'index.html'];

const NON_SUBPROJECT_SOURCE_DIRS = new Set([
  'src',
  'lib',
  'utils',
  'helpers',
  'components',
  'modules',
  'pages',
  'shared',
  'api',
  'js',
  'assets',
  'public',
  'styles',
  'css',
  'scripts',
  'test',
  'tests',
  '__tests__',
  'spec',
  'e2e',
  'fixtures',
  'examples',
  'docs',
  'benchmarks',
  'bench',
]);

const VANILLA_CODE_EXT_RE = /\.(?:js|mjs|jsx|ts|tsx)$/i;
const VANILLA_JS_EXT_RE = /\.(?:js|mjs|jsx)$/i;
const VANILLA_IGNORED_FILE_RE = /(?:\.d\.m?ts|\.d\.cts|\.(?:min|bundle)\.m?js)$/i;

const ESM_SYNTAX_RE =
  /^\s*(?:import(?:\s+[\w$*]|\s*[{'"`]|\s*\(\s*['"`])|export(?:\s+(?:default|const|let|var|function|async|class|interface|type|enum)\b|\s*[{\*]))/m;

const CJS_SYNTAX_RE =
  /(?:\bmodule\.exports\b|\bexports\.[A-Za-z_$][\w$]*\s*=|\brequire\s*\(\s*['"][^'"]+['"]\s*\))/;

function toPosix(p) {
  return p.split(path.sep).join('/');
}

function stripLeadingCommentsForModuleScan(code) {
  return String(code || '')
    .replace(/^\s*\/\*[\s\S]*?\*\//gm, '')
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/(?<!:)\/\/.*$/gm, '');
}

function hasSubprojectBoundary(dirPath) {
  return SUBPROJECT_BOUNDARY_FILES.some((marker) => fs.existsSync(path.join(dirPath, marker)));
}

/**
 * Scans `dirPath` up to `maxDepth` (bounded by `maxFiles`) for a zero-config vanilla ES/CJS module graph.
 * Does not cross into child subdirectories that carry their own subproject boundary (`package.json`, `tsconfig.json`,
 * `pyproject.toml`, `index.html`, etc.) so a Python root with `./web/index.html` + `./web/app.js` stays Python at root
 * while `./web` itself resolves as `vanilla-esm`.
 */
export function scanVanillaJsModuleGraph(dirPath, { maxDepth = 2, maxFiles = 40 } = {}) {
  const absDir = path.resolve(dirPath);
  let rootStat;
  try {
    rootStat = fs.statSync(absDir);
  } catch {
    return { hasEsm: false, fileCount: 0, sampleFile: null };
  }
  if (!rootStat.isDirectory()) {
    return { hasEsm: false, fileCount: 0, sampleFile: null };
  }

  let htmlHasModuleScript = false;
  const indexHtmlPath = path.join(absDir, 'index.html');
  if (fs.existsSync(indexHtmlPath)) {
    try {
      const cleanHtml = fs.readFileSync(indexHtmlPath, 'utf8').replace(/<!--[\s\S]*?-->/g, '');
      htmlHasModuleScript = /<script\b[^>]*\btype\s*=\s*["']module["'][^>]*>/i.test(cleanHtml);
    } catch {}
  }

  let fileCount = 0;
  let jsFileCount = 0;
  let hasModuleSyntax = false;
  let firstFile = null;
  let firstModuleFile = null;

  function walk(curDir, depth) {
    if (fileCount >= maxFiles) return;
    let entries;
    try {
      entries = fs
        .readdirSync(curDir, { withFileTypes: true })
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    } catch {
      return;
    }

    const subdirs = [];
    for (const entry of entries) {
      if (fileCount >= maxFiles) return;
      if (entry.name.startsWith('.') || SKIP_SUBPROJECT_DIRS.has(entry.name)) continue;
      const fullPath = path.join(curDir, entry.name);

      if (entry.isDirectory()) {
        if (depth < maxDepth && !hasSubprojectBoundary(fullPath)) {
          subdirs.push(fullPath);
        }
        continue;
      }

      if (!entry.isFile()) continue;
      if (VANILLA_IGNORED_FILE_RE.test(entry.name) || !VANILLA_CODE_EXT_RE.test(entry.name)) continue;

      const rel = toPosix(path.relative(absDir, fullPath));
      fileCount += 1;
      if (!firstFile) firstFile = rel;
      if (VANILLA_JS_EXT_RE.test(entry.name)) {
        jsFileCount += 1;
      }

      try {
        const raw = fs.readFileSync(fullPath, 'utf8');
        const cleaned = stripLeadingCommentsForModuleScan(raw);
        if (ESM_SYNTAX_RE.test(cleaned) || CJS_SYNTAX_RE.test(cleaned)) {
          hasModuleSyntax = true;
          if (!firstModuleFile) firstModuleFile = rel;
        }
      } catch {}
    }

    for (const sub of subdirs) {
      if (fileCount >= maxFiles) return;
      walk(sub, depth + 1);
    }
  }

  walk(absDir, 0);

  const hasEsm = Boolean(
    hasModuleSyntax || (htmlHasModuleScript && jsFileCount >= 1) || jsFileCount >= 2
  );

  return {
    hasEsm,
    fileCount,
    sampleFile: firstModuleFile || firstFile || null,
  };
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

function hasExplicitJsTsMarker(dirPath) {
  return JS_TS_MARKERS.some((marker) => fs.existsSync(path.join(dirPath, marker)));
}

function hasJsTsMarker(dirPath, dirName = path.basename(dirPath)) {
  if (hasExplicitJsTsMarker(dirPath)) return true;
  if (WORKSPACE_CONTAINER_DIRS.has(dirName)) return false;
  if (fs.existsSync(path.join(dirPath, 'index.html'))) {
    return scanVanillaJsModuleGraph(dirPath).hasEsm;
  }
  if (NON_SUBPROJECT_SOURCE_DIRS.has(dirName)) return false;
  return scanVanillaJsModuleGraph(dirPath).hasEsm;
}

/**
 * Discovers JS/TS (and zero-config vanilla ESM) subprojects one level deep under `repoRoot`
 * (and one level inside `apps/` or `packages/`).
 * Returns POSIX relative paths ordered with common app folders first.
 */
export function findJsTsSubprojects(repoRoot) {
  const absRoot = path.resolve(repoRoot);
  const found = new Set();

  for (const dirName of listSubdirs(absRoot)) {
    const fullDir = path.join(absRoot, dirName);
    if (hasJsTsMarker(fullDir, dirName)) {
      found.add(dirName);
    }
    if (WORKSPACE_CONTAINER_DIRS.has(dirName)) {
      for (const nestedName of listSubdirs(fullDir)) {
        const nestedFull = path.join(fullDir, nestedName);
        if (hasJsTsMarker(nestedFull, nestedName)) {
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

function detectPythonFramework(absRoot) {
  if (
    fs.existsSync(path.join(absRoot, 'pytest.ini')) ||
    fs.existsSync(path.join(absRoot, '.pytest.ini')) ||
    fs.existsSync(path.join(absRoot, 'conftest.py')) ||
    fs.existsSync(path.join(absRoot, 'tests', 'conftest.py'))
  ) {
    return 'pytest';
  }
  for (const fname of PYTEST_HINT_FILES) {
    const fp = path.join(absRoot, fname);
    if (!fs.existsSync(fp)) continue;
    try {
      if (/\bpytest\b/i.test(fs.readFileSync(fp, 'utf8'))) {
        return 'pytest';
      }
    } catch {}
  }
  return 'python';
}

export function normalizeAdapterOverride(raw) {
  if (typeof raw !== 'string') return null;
  const norm = raw.trim().toLowerCase();
  if (!norm || norm === 'auto') return null;
  if (norm === 'python' || norm === 'py' || norm === 'pytest') {
    return 'python';
  }
  if (
    norm === 'ts-js-vite' ||
    norm === 'ts' ||
    norm === 'js' ||
    norm === 'typescript' ||
    norm === 'javascript' ||
    norm === 'vite' ||
    norm === 'nextjs' ||
    norm === 'next' ||
    norm === 'node'
  ) {
    return 'ts-js-vite';
  }
  return null;
}

export function readRepoAdapterConfig(absRoot) {
  if (!absRoot) return null;
  const root = path.resolve(absRoot);
  for (const fname of ['.nanite-swarm.json', '.swarm-repo.json']) {
    const fp = path.join(root, fname);
    if (!fs.existsSync(fp)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
      if (parsed && typeof parsed === 'object' && typeof parsed.adapter === 'string' && parsed.adapter.trim()) {
        return normalizeAdapterOverride(parsed.adapter);
      }
    } catch {}
  }
  return null;
}

function isJsWorkspaceContainer(absRoot) {
  if (
    ['pnpm-workspace.yaml', 'pnpm-workspace.yml', 'turbo.json', 'nx.json', 'lerna.json'].some((f) =>
      fs.existsSync(path.join(absRoot, f))
    )
  ) {
    return true;
  }
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(absRoot, 'package.json'), 'utf8'));
    if (Array.isArray(pkg?.workspaces) && pkg.workspaces.length > 0) return true;
    if (pkg?.workspaces && typeof pkg.workspaces === 'object' && Object.keys(pkg.workspaces).length > 0) {
      return true;
    }
  } catch {}
  return false;
}

function dirHasJsTsSources(dirPath, maxDepth = 2) {
  let st;
  try {
    st = fs.statSync(dirPath);
  } catch {
    return false;
  }
  if (!st.isDirectory()) return false;

  const JS_TS_SRC_RE = /\.(?:js|mjs|cjs|jsx|ts|mts|cts|tsx)$/i;
  function walk(cur, depth) {
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || SKIP_SUBPROJECT_DIRS.has(entry.name)) continue;
      const full = path.join(cur, entry.name);
      if (entry.isFile() && JS_TS_SRC_RE.test(entry.name) && !VANILLA_IGNORED_FILE_RE.test(entry.name)) {
        return true;
      }
      if (entry.isDirectory() && depth < maxDepth && !hasSubprojectBoundary(full)) {
        if (walk(full, depth + 1)) return true;
      }
    }
    return false;
  }
  return walk(dirPath, 0);
}

export function detectProjectStack(repoRoot, options = {}) {
  const absRoot = path.resolve(repoRoot);
  const hasTsConfig = fs.existsSync(path.join(absRoot, 'tsconfig.json'));
  const hasJsConfig = fs.existsSync(path.join(absRoot, 'jsconfig.json'));
  const viteCfg = VITE_CONFIG_FILES.find((f) => fs.existsSync(path.join(absRoot, f))) || null;
  const nextCfg = NEXT_CONFIG_FILES.find((f) => fs.existsSync(path.join(absRoot, f))) || null;
  const hasPkgJson = fs.existsSync(path.join(absRoot, 'package.json'));
  const pyCfg = PYTHON_CONFIG_FILES.find((f) => fs.existsSync(path.join(absRoot, f))) || null;
  const hasPyProject = Boolean(pyCfg);

  let framework = 'node';
  if (viteCfg) framework = 'vite';
  else if (nextCfg) framework = 'nextjs';

  const explicitOverride =
    normalizeAdapterOverride(options?.adapter) ||
    normalizeAdapterOverride(process.env.SWARM_ADAPTER || process.env.SWARM_REPO_ADAPTER) ||
    readRepoAdapterConfig(absRoot);

  if (explicitOverride === 'python') {
    const subprojects = findJsTsSubprojects(absRoot);
    const pyGraph = scanPythonModuleGraph(absRoot) || { hasPython: false, fileCount: 0 };
    return {
      supported: true,
      adapter: 'python',
      language: 'python',
      framework: detectPythonFramework(absRoot),
      config_file:
        pyCfg ||
        (fs.existsSync(path.join(absRoot, 'conftest.py'))
          ? 'conftest.py'
          : pyGraph.sampleFile
            ? `${pyGraph.sampleFile} (stdlib ast)`
            : 'python (override)'),
      vite_config: null,
      subprojects,
      adapter_override: 'python',
    };
  }

  if (explicitOverride === 'ts-js-vite') {
    return {
      supported: true,
      adapter: 'ts-js-vite',
      language: hasTsConfig ? 'typescript' : 'javascript-jsx',
      framework,
      config_file: hasTsConfig
        ? 'tsconfig.json'
        : hasJsConfig
          ? 'jsconfig.json'
          : viteCfg ||
            nextCfg ||
            (hasPkgJson ? 'package.json (synthesized allowJs)' : 'synthesized allowJs (override)'),
      vite_config: viteCfg,
      subprojects: [],
      adapter_override: 'ts-js-vite',
    };
  }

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

  if (hasJsConfig || viteCfg || nextCfg) {
    return {
      supported: true,
      adapter: 'ts-js-vite',
      language: 'javascript-jsx',
      framework,
      config_file: hasJsConfig ? 'jsconfig.json' : viteCfg || nextCfg,
      vite_config: viteCfg,
      subprojects: [],
    };
  }

  if (hasPkgJson) {
    const hasConftest = fs.existsSync(path.join(absRoot, 'conftest.py'));
    const hasPytestIni = fs.existsSync(path.join(absRoot, 'pytest.ini'));
    const hasDotPytestIni = fs.existsSync(path.join(absRoot, '.pytest.ini'));
    const hasPyMarker = Boolean(pyCfg || hasConftest || hasPytestIni || hasDotPytestIni);
    if (hasPyMarker) {
      const pyGraph = scanPythonModuleGraph(absRoot) || { hasPython: false, fileCount: 0 };
      if (pyGraph.hasPython) {
        const isWorkspaceContainer = isJsWorkspaceContainer(absRoot);
        const hasRootJsSrc = dirHasJsTsSources(path.join(absRoot, 'src'));
        const vanillaCount = scanVanillaJsModuleGraph(absRoot).fileCount;
        if (isWorkspaceContainer || (!hasRootJsSrc && pyGraph.fileCount > vanillaCount)) {
          return {
            supported: true,
            adapter: 'python',
            language: 'python',
            framework: detectPythonFramework(absRoot),
            config_file:
              pyCfg || (hasConftest ? 'conftest.py' : hasPytestIni ? 'pytest.ini' : '.pytest.ini'),
            vite_config: null,
            subprojects: findJsTsSubprojects(absRoot),
          };
        }
      }
    }

    return {
      supported: true,
      adapter: 'ts-js-vite',
      language: 'javascript-jsx',
      framework,
      config_file: 'package.json (synthesized allowJs)',
      vite_config: viteCfg,
      subprojects: [],
    };
  }

  const subprojects = findJsTsSubprojects(absRoot);
  const hasStaticHtml = fs.existsSync(path.join(absRoot, 'index.html'));
  const pyGraph = scanPythonModuleGraph(absRoot) || { hasPython: false, fileCount: 0 };
  const hasPythonSources = Boolean(pyGraph.hasPython);

  if (hasPyProject && hasPythonSources) {
    return {
      supported: true,
      adapter: 'python',
      language: 'python',
      framework: detectPythonFramework(absRoot),
      config_file: pyCfg,
      vite_config: null,
      subprojects,
    };
  }

  const vanillaGraph = scanVanillaJsModuleGraph(absRoot);
  if (vanillaGraph.hasEsm) {
    return {
      supported: true,
      adapter: 'ts-js-vite',
      language: 'javascript-jsx',
      framework: 'vanilla-esm',
      config_file: hasStaticHtml
        ? 'index.html (synthesized allowJs)'
        : `${vanillaGraph.sampleFile || 'esm'} (synthesized allowJs)`,
      vite_config: null,
      subprojects: [],
    };
  }

  if (hasPythonSources) {
    return {
      supported: true,
      adapter: 'python',
      language: 'python',
      framework: detectPythonFramework(absRoot),
      config_file: pyCfg || (pyGraph.sampleFile ? `${pyGraph.sampleFile} (stdlib ast)` : 'python (stdlib ast)'),
      vite_config: null,
      subprojects,
    };
  }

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
      config_file: pyCfg,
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
