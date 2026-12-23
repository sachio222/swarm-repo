// Zero-dependency Node module loader for `swarm-repo` v1.4 staging verification (Node >= 20.10.0).
// Uses synchronous `module.registerHooks` on Node >= 22.15 / 24+ (zero worker thread, zero DEP0205 warning)
// with automatic `module.register` + `ts.transpileModule` fallback on Node 20.10 - 22.14.
// Supports:
//   1. `.tsx` JSX components, including Next.js `"jsx": "preserve"` & `"jsx": "react-jsx"` (`react/jsx-runtime` or zero-React fallback)
//   2. TypeScript syntax in `.ts` / `.mts` files (via native type-stripping on Node 22.6+, or `ts.transpileModule` on Node 20.10 - 22.5 and for non-erasable syntax like `enum`, `namespace`, constructor parameter properties)
//   3. `tsconfig.json` `paths` (`@/*`, `~/*`) including JSONC comments and `"extends"` chains
//   4. Extensionless relative & aliased imports (`./Card` -> `./Card.tsx` / `./Card.ts` / `./Card/index.tsx`)
//   5. CSS Modules (`*.module.css` -> identity class-name Proxy), `.css`/`.scss`, and static asset (`.svg`/`.png`) stubs
import fs from 'node:fs';
import * as nodeModule from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isMainThread } from 'node:worker_threads';
import { extractViteConfigPaths } from './adapters.mjs';

const createRequire = nodeModule.createRequire;
const STYLE_MODULE_RE = /\.module\.(css|scss|sass|less)(\?.*)?$/i;
const STYLE_PLAIN_RE = /\.(css|scss|sass|less)(\?.*)?$/i;
const ASSET_EXT_RE = /\.(svg|png|jpe?g|webp|gif|avif|ico|bmp|woff2?|ttf|eot|mp4|webm|mp3|wav)(\?.*)?$/i;
const NON_ERASABLE_TS_RE =
  /\b(?:const\s+)?enum\s+[A-Za-z_$]|\bnamespace\s+[A-Za-z_$]|\bconstructor\s*\([^)]*\b(?:public|private|protected|readonly)\s+[A-Za-z_$]/;
const hasNativeTsStrip = Boolean(process.features?.typescript) && process.env.SWARM_NO_NATIVE_TS !== '1';

let stageRoot = process.env.SWARM_STAGE_ROOT || process.cwd();
let tsLibPath = process.env.SWARM_TS_LIB_PATH || '';
let tsInstance = null;
let parsedConfigCache = null;

function getTs() {
  if (tsInstance) return tsInstance;
  const req = createRequire(import.meta.url);
  if (tsLibPath && fs.existsSync(tsLibPath)) {
    tsInstance = req(tsLibPath);
    return tsInstance;
  }
  const localCand = path.join(stageRoot, 'node_modules/typescript/lib/typescript.js');
  if (fs.existsSync(localCand)) {
    tsInstance = req(localCand);
    return tsInstance;
  }
  tsInstance = req('typescript');
  return tsInstance;
}

function hasReactJsxRuntime() {
  try {
    const req = createRequire(path.join(stageRoot, 'package.json'));
    req.resolve('react/jsx-runtime');
    return true;
  } catch {
    return false;
  }
}

function getRepoConfig() {
  if (parsedConfigCache) return parsedConfigCache;
  const cfgPath = fs.existsSync(path.join(stageRoot, 'tsconfig.json'))
    ? path.join(stageRoot, 'tsconfig.json')
    : fs.existsSync(path.join(stageRoot, 'jsconfig.json'))
      ? path.join(stageRoot, 'jsconfig.json')
      : null;
  let compilerOptions = {};
  if (cfgPath) {
    try {
      const ts = getTs();
      const readRes = ts.readConfigFile(cfgPath, ts.sys.readFile);
      if (!readRes.error) {
        const parsed = ts.parseJsonConfigFileContent(readRes.config, ts.sys, stageRoot, undefined, cfgPath);
        compilerOptions = parsed.options || {};
        // Follow Vite `tsconfig.app.json` references when root `tsconfig.json` has `"files": []`
        if (parsed.fileNames.length === 0 && Array.isArray(readRes.config?.references)) {
          for (const ref of readRes.config.references) {
            if (!ref?.path) continue;
            let refPath = path.resolve(stageRoot, ref.path);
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
                if (Object.keys(rParsed.options?.paths || {}).length > 0 || ref.path.includes('app')) {
                  compilerOptions = { ...compilerOptions, ...rParsed.options };
                }
              }
            }
          }
        }
      }
    } catch {}
  }
  const viteAliases = extractViteConfigPaths(stageRoot).paths;
  const mergedPaths = { ...viteAliases, ...(compilerOptions.paths || {}) };
  const baseUrl = compilerOptions.baseUrl
    ? path.resolve(stageRoot, compilerOptions.baseUrl)
    : compilerOptions.pathsBasePath
      ? path.resolve(compilerOptions.pathsBasePath)
      : stageRoot;
  const pathRules = [];
  for (const [pattern, targets] of Object.entries(mergedPaths)) {
    if (!Array.isArray(targets) || targets.length === 0) continue;
    const starIdx = pattern.indexOf('*');
    if (starIdx >= 0) {
      pathRules.push({
        prefix: pattern.slice(0, starIdx),
        suffix: pattern.slice(starIdx + 1),
        targets,
        wildcard: true,
      });
    } else {
      pathRules.push({ prefix: pattern, suffix: '', targets, wildcard: false });
    }
  }
  parsedConfigCache = { compilerOptions, baseUrl, pathRules, reactRuntime: hasReactJsxRuntime() };
  return parsedConfigCache;
}

function isStyleOrAsset(spec) {
  return STYLE_MODULE_RE.test(spec) || STYLE_PLAIN_RE.test(spec) || ASSET_EXT_RE.test(spec);
}

function probeCandidateFile(candBase) {
  const cleanBase = candBase.replace(/\?.*$/, '');
  const exts = ['', '.ts', '.tsx', '.jsx', '.mts', '.cts', '.js', '.mjs', '/index.ts', '/index.tsx', '/index.jsx', '/index.js'];
  for (const ext of exts) {
    const full = cleanBase + ext;
    try {
      if (fs.existsSync(full) && fs.statSync(full).isFile()) return full;
    } catch {}
  }
  if (/\.(js|jsx|mjs)$/.test(cleanBase)) {
    const stem = cleanBase.replace(/\.(js|jsx|mjs)$/, '');
    for (const ext of ['.ts', '.tsx', '.mts']) {
      try {
        if (fs.existsSync(stem + ext) && fs.statSync(stem + ext).isFile()) return stem + ext;
      } catch {}
    }
  }
  if (isStyleOrAsset(cleanBase)) {
    return cleanBase;
  }
  return null;
}

function resolveHookSync(specifier, context, nextResolve) {
  if (
    specifier.startsWith('node:') ||
    specifier.startsWith('data:') ||
    specifier.startsWith('http:') ||
    specifier.startsWith('https:')
  ) {
    return nextResolve(specifier, context);
  }

  // Handle virtual fallback JSX runtime when a repo uses `"jsx": "preserve"` without `react` installed
  if (specifier === 'swarm-virtual:jsx-runtime') {
    return { url: 'swarm-virtual:jsx-runtime', shortCircuit: true };
  }

  const { baseUrl, pathRules } = getRepoConfig();

  // 1. Check tsconfig.json `paths` aliases (e.g. `@/components/Button`, `~/styles/card.module.css`)
  for (const rule of pathRules) {
    if (rule.wildcard) {
      if (specifier.startsWith(rule.prefix) && specifier.endsWith(rule.suffix)) {
        const matched = specifier.slice(rule.prefix.length, specifier.length - rule.suffix.length);
        for (const t of rule.targets) {
          const cand = path.resolve(baseUrl, t.replace('*', matched));
          const hit = probeCandidateFile(cand);
          if (hit) return { url: pathToFileURL(hit).href, shortCircuit: true };
        }
      }
    } else if (specifier === rule.prefix) {
      for (const t of rule.targets) {
        const cand = path.resolve(baseUrl, t);
        const hit = probeCandidateFile(cand);
        if (hit) return { url: pathToFileURL(hit).href, shortCircuit: true };
      }
    }
  }

  // 2. Relative extensionless, `.tsx`, or style/asset imports
  if (specifier.startsWith('.') && context.parentURL?.startsWith('file:')) {
    const parentDir = path.dirname(fileURLToPath(context.parentURL));
    const hit = probeCandidateFile(path.resolve(parentDir, specifier));
    if (hit) return { url: pathToFileURL(hit).href, shortCircuit: true };
  }

  // 3. Bare style/asset imports (e.g. `import 'modern-normalize/modern-normalize.css'`)
  if (isStyleOrAsset(specifier)) {
    const fakePath = path.resolve(stageRoot, '__swarm_asset__', specifier.replace(/^\/+/, ''));
    return { url: pathToFileURL(fakePath).href, shortCircuit: true };
  }

  return nextResolve(specifier, context);
}

function chooseJsxEmit(ts, compilerOptions, reactRuntime) {
  // If explicit classic factory is configured (`jsxFactory: "h"`), use classic `JsxEmit.React`
  if (compilerOptions.jsxFactory) {
    return { jsx: ts.JsxEmit.React };
  }
  const cur = compilerOptions.jsx;
  if (cur === ts.JsxEmit.React || cur === ts.JsxEmit.ReactJSX || cur === ts.JsxEmit.ReactJSXDev) {
    if ((cur === ts.JsxEmit.ReactJSX || cur === ts.JsxEmit.ReactJSXDev) && !reactRuntime && !compilerOptions.jsxImportSource) {
      return { jsx: ts.JsxEmit.ReactJSX, jsxImportSource: 'swarm-virtual' };
    }
    return { jsx: cur };
  }
  // Next.js `"jsx": "preserve"` (1) or unset -> transpile via ReactJSX (or virtual lightweight runtime if react is absent)
  if (reactRuntime || compilerOptions.jsxImportSource) {
    return { jsx: ts.JsxEmit.ReactJSX };
  }
  return { jsx: ts.JsxEmit.ReactJSX, jsxImportSource: 'swarm-virtual' };
}

const VIRTUAL_JSX_RUNTIME_SRC = `
function renderAttr(k, v) {
  if (k === 'children' || v === undefined || v === null || v === false || typeof v === 'function') return '';
  const attrName = k === 'className' ? 'class' : k === 'htmlFor' ? 'for' : k;
  if (v === true) return ' ' + attrName;
  if (k === 'style' && typeof v === 'object') {
    const css = Object.entries(v).map(([sk, sv]) => sk.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase()) + ':' + String(sv)).join(';');
    return ' style="' + css + '"';
  }
  return ' ' + attrName + '="' + String(v).replace(/"/g, '&quot;') + '"';
}
function flattenChildren(ch) {
  if (ch === undefined || ch === null || ch === false || ch === true) return '';
  if (Array.isArray(ch)) return ch.map(flattenChildren).join('');
  return String(ch);
}
export function jsx(tag, props) {
  const p = props || {};
  if (typeof tag === 'function') return tag(p);
  const inner = flattenChildren(p.children);
  if (!tag) return inner;
  const attrs = Object.entries(p).map(([k, v]) => renderAttr(k, v)).join('');
  return '<' + String(tag) + attrs + '>' + inner + '</' + String(tag) + '>';
}
export const jsxs = jsx;
export const jsxDEV = jsx;
export function Fragment(props) { return flattenChildren(props && props.children); }
`;

function loadHookSync(url, context, nextLoad) {
  if (url === 'swarm-virtual:jsx-runtime' || url === 'swarm-virtual:jsx-dev-runtime') {
    return { format: 'module', shortCircuit: true, source: VIRTUAL_JSX_RUNTIME_SRC };
  }

  if (url.startsWith('file:')) {
    const cleanUrl = url.replace(/\?.*$/, '');

    if (STYLE_MODULE_RE.test(cleanUrl)) {
      return {
        format: 'module',
        shortCircuit: true,
        source:
          "const styles = new Proxy({}, { get: (_t, p) => (typeof p === 'string' ? p : '') });\nexport default styles;\n",
      };
    }
    if (STYLE_PLAIN_RE.test(cleanUrl)) {
      return { format: 'module', shortCircuit: true, source: 'export default {};\n' };
    }
    if (ASSET_EXT_RE.test(cleanUrl)) {
      const base = path.basename(fileURLToPath(cleanUrl));
      return {
        format: 'module',
        shortCircuit: true,
        source: `export default ${JSON.stringify('/_mock_asset/' + base)};\nexport const src = ${JSON.stringify('/_mock_asset/' + base)};\n`,
      };
    }

    const isJsxLike = cleanUrl.endsWith('.tsx') || cleanUrl.endsWith('.jsx');
    const isTs = !cleanUrl.endsWith('.d.ts') && (cleanUrl.endsWith('.ts') || cleanUrl.endsWith('.mts'));
    if ((isJsxLike || isTs) && !cleanUrl.includes('/node_modules/')) {
      const filePath = fileURLToPath(cleanUrl);
      const source = fs.readFileSync(filePath, 'utf8');
      if (isJsxLike || !hasNativeTsStrip || NON_ERASABLE_TS_RE.test(source)) {
        const ts = getTs();
        const { compilerOptions, reactRuntime } = getRepoConfig();
        const jsxOverrides = isJsxLike ? chooseJsxEmit(ts, compilerOptions, reactRuntime) : {};
        const out = ts.transpileModule(source, {
          fileName: filePath,
          compilerOptions: {
            ...compilerOptions,
            ...jsxOverrides,
            module: ts.ModuleKind.ESNext,
            target: ts.ScriptTarget.ES2023,
            noEmit: false,
            allowImportingTsExtensions: false,
            verbatimModuleSyntax: false,
            erasableSyntaxOnly: false,
            sourceMap: false,
          },
        });
        return {
          format: 'module',
          shortCircuit: true,
          source: out.outputText,
        };
      }
    }
  }

  return nextLoad(url, context);
}

// Asynchronous wrappers for fallback `module.register` on Node 20.10 - 22.14
export async function initialize(data) {
  if (data?.stageRoot) stageRoot = data.stageRoot;
  if (data?.tsLibPath) tsLibPath = data.tsLibPath;
  parsedConfigCache = null;
}

export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'swarm-virtual/jsx-runtime' || specifier === 'swarm-virtual/jsx-dev-runtime') {
    return { url: 'swarm-virtual:jsx-runtime', shortCircuit: true };
  }
  return resolveHookSync(specifier, context, nextResolve);
}

export async function load(url, context, nextLoad) {
  return loadHookSync(url, context, nextLoad);
}

function resolveWithVirtualJsxSync(specifier, context, nextResolve) {
  if (specifier === 'swarm-virtual/jsx-runtime' || specifier === 'swarm-virtual/jsx-dev-runtime') {
    return { url: 'swarm-virtual:jsx-runtime', shortCircuit: true };
  }
  return resolveHookSync(specifier, context, nextResolve);
}

if (isMainThread && import.meta.url) {
  if (typeof nodeModule.registerHooks === 'function' && process.env.SWARM_FORCE_ASYNC_REGISTER !== '1') {
    nodeModule.registerHooks({
      resolve: resolveWithVirtualJsxSync,
      load: loadHookSync,
    });
  } else if (typeof nodeModule.register === 'function') {
    nodeModule.register(import.meta.url, {
      parentURL: import.meta.url,
      data: {
        stageRoot: process.env.SWARM_STAGE_ROOT || process.cwd(),
        tsLibPath: process.env.SWARM_TS_LIB_PATH || '',
      },
    });
  }
}
