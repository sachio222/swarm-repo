// v1.7.0 Sub-file keyed shard map-reduce assembler & opt-in HTTP URL liveness verifier
import path from 'node:path';

const VALID_SHARD_MODES = new Set(['json', 'object', 'python-dict', 'barrel', 'lines']);

const BARREL_EXPORT_STMT_RE =
  /^export\s+(?:type\s+)?(?:\*(?:\s+as\s+[A-Za-z_$][\w$]*)?|\{[\s\S]*?\})\s+from\s+['"][^'"]+['"]\s*;?$/;

const PY_KEYWORDS = new Set([
  'False',
  'None',
  'True',
  'and',
  'as',
  'assert',
  'async',
  'await',
  'break',
  'class',
  'continue',
  'def',
  'del',
  'elif',
  'else',
  'except',
  'finally',
  'for',
  'from',
  'global',
  'if',
  'import',
  'in',
  'is',
  'lambda',
  'nonlocal',
  'not',
  'or',
  'pass',
  'raise',
  'return',
  'try',
  'while',
  'with',
  'yield',
]);

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '0.0.0.0', '[::1]', '::1']);

const PLACEHOLDER_HOSTS = new Set([
  'example.com',
  'example.org',
  'example.net',
  'www.w3.org',
  'schema.org',
]);

const HEAD_FALLBACK_STATUSES = new Set([403, 405, 501]);

function cmpStr(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isShardTombstone(val) {
  return val === null || Boolean(val && typeof val === 'object' && !Array.isArray(val) && val.__deleted === true);
}

function normalizeShardEntry(rawVal, options = {}) {
  if (isShardTombstone(rawVal)) {
    return { deleted: true, value: null };
  }
  if (options && options.rawExpr === true) {
    return { deleted: false, value: String(rawVal) };
  }
  if (typeof rawVal === 'string') {
    if (options && options.valueFormat === 'json') {
      try {
        const parsed = JSON.parse(rawVal);
        if (isShardTombstone(parsed)) return { deleted: true, value: null };
        return { deleted: false, value: parsed };
      } catch {
        return { deleted: false, value: rawVal };
      }
    }
    if ((!options || options.parseJsonValues !== false) && /^\s*(?:\{|\[)/.test(rawVal)) {
      try {
        const parsed = JSON.parse(rawVal);
        if (isShardTombstone(parsed)) return { deleted: true, value: null };
        return { deleted: false, value: parsed };
      } catch {
        return { deleted: false, value: rawVal };
      }
    }
    return { deleted: false, value: rawVal };
  }
  return { deleted: false, value: rawVal };
}

function isBarrelBaseContent(baseText) {
  if (!baseText || typeof baseText !== 'string') return false;
  if (/(?:\/\/|#)\s*@swarm-shards(?:-start|-end)?\b/.test(baseText)) return true;

  const withoutBlocks = baseText.replace(/\/\*[\s\S]*?\*\//g, '');
  const codeLines = [];
  for (const rawLine of withoutBlocks.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('#')) continue;
    codeLines.push(trimmed);
  }
  if (codeLines.length === 0) return false;

  const statements = [];
  let acc = '';
  let braceDepth = 0;
  for (const ln of codeLines) {
    acc = acc ? `${acc} ${ln}` : ln;
    for (let i = 0; i < ln.length; i++) {
      if (ln[i] === '{') braceDepth += 1;
      else if (ln[i] === '}') braceDepth = Math.max(0, braceDepth - 1);
    }
    if (braceDepth === 0) {
      statements.push(acc.trim());
      acc = '';
    }
  }
  if (acc.trim()) statements.push(acc.trim());

  return statements.length > 0 && statements.every((stmt) => BARREL_EXPORT_STMT_RE.test(stmt));
}

export function inferShardMode(targetPath, baseContent = null, options = {}) {
  if (options && typeof options.mode === 'string') {
    const explicit = options.mode.trim();
    if (VALID_SHARD_MODES.has(explicit)) return explicit;
  }
  const normPath = String(targetPath || '').trim().toLowerCase();
  if (normPath.endsWith('.json')) return 'json';
  if (typeof baseContent === 'string' && /(?:\/\/|#)\s*@swarm-shards(?:-start|-end)?\b/.test(baseContent)) {
    return 'barrel';
  }
  if (normPath.endsWith('.py')) return 'python-dict';
  if (isBarrelBaseContent(baseContent)) return 'barrel';
  return 'object';
}

export function inferExportIdentifier(targetPath, options = {}) {
  if (options && options.exportName !== undefined && options.exportName !== null) {
    const explicit = String(options.exportName).trim();
    if (explicit) return explicit;
  }
  const posixPath = String(targetPath || '').replace(/\\/g, '/').trim();
  const base = path.posix.basename(posixPath);
  const ext = path.posix.extname(base);
  const stem = ext ? base.slice(0, -ext.length) : base;

  const snake = stem
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase();

  if (!snake) return 'SHARD_MAP';
  if (/^[0-9]/.test(snake)) return `S_${snake}`;
  return snake;
}

// ---------------- JSON MODE ----------------

function assembleJsonMode(targetPath, baseContent, shards, options) {
  let baseObj = {};
  if (baseContent !== null && baseContent !== undefined && String(baseContent).trim() !== '') {
    const clean = String(baseContent).replace(/^\uFEFF/, '');
    const parsed = JSON.parse(clean);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`JSON shard target '${targetPath}' must contain a top-level JSON object.`);
    }
    baseObj = { ...parsed };
  }

  const existingOrder = Object.keys(baseObj);
  const existingSet = new Set(existingOrder);
  const nextValues = new Map();
  for (const [k, v] of Object.entries(baseObj)) {
    nextValues.set(k, v);
  }

  const addedKeys = [];
  for (const shardKey of Object.keys(shards || {}).sort(cmpStr)) {
    const rawVal = shards[shardKey];
    if (rawVal === undefined) continue;
    const norm = normalizeShardEntry(rawVal, options);
    if (norm.deleted) {
      nextValues.delete(shardKey);
    } else {
      nextValues.set(shardKey, norm.value);
      if (!existingSet.has(shardKey)) {
        addedKeys.push(shardKey);
      }
    }
  }

  addedKeys.sort(cmpStr);
  const orderedKeys =
    options && options.sortKeys === true
      ? Array.from(nextValues.keys()).sort(cmpStr)
      : [
          ...existingOrder.filter((k) => nextValues.has(k)),
          ...addedKeys.filter((k) => nextValues.has(k)),
        ];

  const out = {};
  for (const k of orderedKeys) {
    out[k] = nextValues.get(k);
  }
  return JSON.stringify(out, null, 2) + '\n';
}

// ---------------- JS / TS OBJECT MODE ----------------

function skipJsString(src, startIdx) {
  const quote = src[startIdx];
  let i = startIdx + 1;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === quote) return i + 1;
    i += 1;
  }
  return src.length;
}

function skipJsComment(src, startIdx) {
  if (src[startIdx] === '/' && src[startIdx + 1] === '/') {
    const nl = src.indexOf('\n', startIdx + 2);
    return nl === -1 ? src.length : nl;
  }
  if (src[startIdx] === '/' && src[startIdx + 1] === '*') {
    const end = src.indexOf('*/', startIdx + 2);
    return end === -1 ? src.length : end + 2;
  }
  return startIdx;
}

function skipJsTemplate(src, startIdx) {
  let i = startIdx + 1;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '`') return i + 1;
    if (ch === '$' && src[i + 1] === '{') {
      const closeIdx = findJsMatchingBrace(src, i + 1);
      i = closeIdx >= 0 ? closeIdx + 1 : src.length;
      continue;
    }
    i += 1;
  }
  return src.length;
}

function findJsMatchingBrace(src, openBraceIdx) {
  let depth = 0;
  let i = openBraceIdx;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '/' && (src[i + 1] === '/' || src[i + 1] === '*')) {
      i = skipJsComment(src, i);
      continue;
    }
    if (ch === "'" || ch === '"') {
      i = skipJsString(src, i);
      continue;
    }
    if (ch === '`') {
      i = skipJsTemplate(src, i);
      continue;
    }
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

function skipJsWsAndComments(src, startIdx) {
  let i = startIdx;
  while (i < src.length) {
    const ch = src[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i += 1;
      continue;
    }
    if (ch === '/' && (src[i + 1] === '/' || src[i + 1] === '*')) {
      i = skipJsComment(src, i);
      continue;
    }
    break;
  }
  return i;
}

function decodeStringEscapes(inner) {
  let out = '';
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === '\\' && i + 1 < inner.length) {
      const nxt = inner[++i];
      if (nxt === 'n') out += '\n';
      else if (nxt === 'r') out += '\r';
      else if (nxt === 't') out += '\t';
      else if (nxt === 'b') out += '\b';
      else if (nxt === 'f') out += '\f';
      else if (nxt === 'v') out += '\v';
      else if (nxt === '0') out += '\0';
      else if (nxt === '\n') continue;
      else if (nxt === '\r') {
        if (inner[i + 1] === '\n') i += 1;
        continue;
      } else if (nxt === 'x' && /^[0-9a-fA-F]{2}/.test(inner.slice(i + 1, i + 3))) {
        out += String.fromCharCode(parseInt(inner.slice(i + 1, i + 3), 16));
        i += 2;
      } else if (nxt === 'u') {
        if (inner[i + 1] === '{') {
          const close = inner.indexOf('}', i + 2);
          if (close > i + 2 && /^[0-9a-fA-F]+$/.test(inner.slice(i + 2, close))) {
            out += String.fromCodePoint(parseInt(inner.slice(i + 2, close), 16));
            i = close;
            continue;
          }
        } else if (/^[0-9a-fA-F]{4}/.test(inner.slice(i + 1, i + 5))) {
          out += String.fromCharCode(parseInt(inner.slice(i + 1, i + 5), 16));
          i += 4;
          continue;
        }
        out += nxt;
      } else {
        out += nxt;
      }
    } else {
      out += inner[i];
    }
  }
  return out;
}

function decodeJsStringToken(token) {
  if (token.startsWith('"') && token.endsWith('"')) {
    try {
      return JSON.parse(token);
    } catch {}
  }
  return decodeStringEscapes(token.slice(1, -1));
}

function readJsWord(src, idx) {
  const m = src.slice(idx).match(/^[A-Za-z_$][A-Za-z0-9_$]*/);
  return m ? m[0] : '';
}

function findJsExportObjects(src) {
  const candidates = [];
  let braceDepth = 0;
  let bracketDepth = 0;
  let parenDepth = 0;
  let i = 0;

  while (i < src.length) {
    const ch = src[i];
    if (ch === '/' && (src[i + 1] === '/' || src[i + 1] === '*')) {
      i = skipJsComment(src, i);
      continue;
    }
    if (ch === "'" || ch === '"') {
      i = skipJsString(src, i);
      continue;
    }
    if (ch === '`') {
      i = skipJsTemplate(src, i);
      continue;
    }
    if (ch === '{') {
      braceDepth += 1;
      i += 1;
      continue;
    }
    if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      i += 1;
      continue;
    }
    if (ch === '[') {
      bracketDepth += 1;
      i += 1;
      continue;
    }
    if (ch === ']') {
      bracketDepth = Math.max(0, bracketDepth - 1);
      i += 1;
      continue;
    }
    if (ch === '(') {
      parenDepth += 1;
      i += 1;
      continue;
    }
    if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      i += 1;
      continue;
    }

    if (
      braceDepth === 0 &&
      bracketDepth === 0 &&
      parenDepth === 0 &&
      /[A-Za-z_$]/.test(ch) &&
      (i === 0 || !/[A-Za-z0-9_$]/.test(src[i - 1]))
    ) {
      const word = readJsWord(src, i);
      if (word === 'export') {
        const j = skipJsWsAndComments(src, i + word.length);
        const kw = readJsWord(src, j);
        if (kw === 'default') {
          const k = skipJsWsAndComments(src, j + kw.length);
          if (src[k] === '{') {
            const closeIdx = findJsMatchingBrace(src, k);
            if (closeIdx > k) {
              candidates.push({
                kind: 'default',
                name: 'default',
                openBraceIdx: k,
                closeBraceIdx: closeIdx,
              });
              i = closeIdx + 1;
              continue;
            }
          }
        } else if (kw === 'const' || kw === 'let' || kw === 'var') {
          const k = skipJsWsAndComments(src, j + kw.length);
          const declName = readJsWord(src, k);
          if (declName) {
            let m = k + declName.length;
            let tBrace = 0;
            let tBracket = 0;
            let tParen = 0;
            let matched = false;
            while (m < src.length) {
              const tc = src[m];
              if (tc === '/' && (src[m + 1] === '/' || src[m + 1] === '*')) {
                m = skipJsComment(src, m);
                continue;
              }
              if (tc === "'" || tc === '"') {
                m = skipJsString(src, m);
                continue;
              }
              if (tc === '`') {
                m = skipJsTemplate(src, m);
                continue;
              }
              if (tc === '{') tBrace += 1;
              else if (tc === '}') tBrace = Math.max(0, tBrace - 1);
              else if (tc === '[') tBracket += 1;
              else if (tc === ']') tBracket = Math.max(0, tBracket - 1);
              else if (tc === '(') tParen += 1;
              else if (tc === ')') tParen = Math.max(0, tParen - 1);
              else if (tBrace === 0 && tBracket === 0 && tParen === 0) {
                if (tc === ';') break;
                if (tc === '=' && src[m + 1] !== '>' && src[m + 1] !== '=' && src[m - 1] !== '!') {
                  const bIdx = skipJsWsAndComments(src, m + 1);
                  if (src[bIdx] === '{') {
                    const closeIdx = findJsMatchingBrace(src, bIdx);
                    if (closeIdx > bIdx) {
                      candidates.push({
                        kind: 'named',
                        name: declName,
                        openBraceIdx: bIdx,
                        closeBraceIdx: closeIdx,
                      });
                      i = closeIdx + 1;
                      matched = true;
                    }
                  }
                  break;
                }
              }
              m += 1;
            }
            if (matched) continue;
          }
        }
      }
      i += word.length;
      continue;
    }

    i += 1;
  }

  return candidates;
}

function trimTrailingJsCommentsAndWs(seg, valStart) {
  let i = valStart;
  let lastCodeEnd = valStart;
  while (i < seg.length) {
    const ch = seg[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i += 1;
      continue;
    }
    if (ch === '/' && (seg[i + 1] === '/' || seg[i + 1] === '*')) {
      i = skipJsComment(seg, i);
      continue;
    }
    if (ch === "'" || ch === '"') {
      i = skipJsString(seg, i);
      lastCodeEnd = i;
      continue;
    }
    if (ch === '`') {
      i = skipJsTemplate(seg, i);
      lastCodeEnd = i;
      continue;
    }
    i += 1;
    lastCodeEnd = i;
  }
  return seg.slice(valStart, lastCodeEnd);
}

function splitTopLevelJsCommas(body) {
  const chunks = [];
  let start = 0;
  let braceDepth = 0;
  let bracketDepth = 0;
  let parenDepth = 0;
  let i = 0;

  while (i < body.length) {
    const ch = body[i];
    if (ch === '/' && (body[i + 1] === '/' || body[i + 1] === '*')) {
      i = skipJsComment(body, i);
      continue;
    }
    if (ch === "'" || ch === '"') {
      i = skipJsString(body, i);
      continue;
    }
    if (ch === '`') {
      i = skipJsTemplate(body, i);
      continue;
    }
    if (ch === '{') braceDepth += 1;
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
    else if (ch === '[') bracketDepth += 1;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === '(') parenDepth += 1;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === ',' && braceDepth === 0 && bracketDepth === 0 && parenDepth === 0) {
      chunks.push(body.slice(start, i));
      start = i + 1;
    }
    i += 1;
  }
  chunks.push(body.slice(start));
  return chunks;
}

function parseJsObjectEntries(body) {
  const entries = [];
  for (const seg of splitTopLevelJsCommas(body)) {
    let p = skipJsWsAndComments(seg, 0);
    if (p >= seg.length) continue;

    let key = null;
    if (seg[p] === '"' || seg[p] === "'") {
      const endStr = skipJsString(seg, p);
      key = decodeJsStringToken(seg.slice(p, endStr));
      p = endStr;
    } else if (seg[p] === '[') {
      const innerIdx = skipJsWsAndComments(seg, p + 1);
      if (seg[innerIdx] === '"' || seg[innerIdx] === "'") {
        const endStr = skipJsString(seg, innerIdx);
        const closeBr = skipJsWsAndComments(seg, endStr);
        if (seg[closeBr] === ']') {
          key = decodeJsStringToken(seg.slice(innerIdx, endStr));
          p = closeBr + 1;
        }
      }
    } else {
      const m = seg.slice(p).match(/^(?:[A-Za-z_$][A-Za-z0-9_$]*|[0-9]+)/);
      if (m) {
        key = m[0];
        p += key.length;
      }
    }

    if (key === null) continue;
    p = skipJsWsAndComments(seg, p);
    if (seg[p] === ':') {
      p += 1;
      while (p < seg.length && (seg[p] === ' ' || seg[p] === '\t' || seg[p] === '\r' || seg[p] === '\n')) {
        p += 1;
      }
      const rawExpr = trimTrailingJsCommentsAndWs(seg, p);
      if (rawExpr) {
        entries.push({ key, rawExpr });
      }
    } else if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) && skipJsWsAndComments(seg, p) >= seg.length) {
      entries.push({ key, rawExpr: key });
    }
  }
  return entries;
}

function formatJsKey(key, options = {}) {
  if (!options?.quoteKeys && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)) {
    return key;
  }
  return JSON.stringify(key);
}

function indentMultilineByTwo(expr) {
  const lines = String(expr).split('\n');
  if (lines.length <= 1) return lines[0];
  return [lines[0], ...lines.slice(1).map((ln) => (ln.length > 0 ? `  ${ln}` : ln))].join('\n');
}

function assembleObjectMode(targetPath, baseContent, shards, options) {
  const hasExplicitExportName = Boolean(
    options && options.exportName !== undefined && options.exportName !== null && String(options.exportName).trim()
  );
  const targetExportName = inferExportIdentifier(targetPath, options);
  const src = baseContent !== null && baseContent !== undefined ? String(baseContent).replace(/\r\n/g, '\n') : '';

  let matchedObj = null;
  if (src.trim()) {
    const candidates = findJsExportObjects(src);
    if (targetExportName === 'default') {
      matchedObj = candidates.find((c) => c.kind === 'default') || null;
    } else if (hasExplicitExportName) {
      matchedObj = candidates.find((c) => c.name === targetExportName) || null;
    } else {
      matchedObj =
        candidates.find((c) => c.name === targetExportName) ||
        candidates.find((c) => c.kind === 'default') ||
        candidates[0] ||
        null;
    }
  }

  const existingOrder = [];
  const existingSet = new Set();
  const finalExprMap = new Map();

  if (matchedObj) {
    const body = src.slice(matchedObj.openBraceIdx + 1, matchedObj.closeBraceIdx);
    for (const item of parseJsObjectEntries(body)) {
      if (!existingSet.has(item.key)) {
        existingOrder.push(item.key);
        existingSet.add(item.key);
      }
      finalExprMap.set(item.key, item.rawExpr);
    }
  }

  const addedKeys = [];
  for (const shardKey of Object.keys(shards || {}).sort(cmpStr)) {
    const rawVal = shards[shardKey];
    if (rawVal === undefined) continue;
    const norm = normalizeShardEntry(rawVal, options);
    if (norm.deleted) {
      finalExprMap.delete(shardKey);
    } else {
      const formatted = options?.rawExpr
        ? indentMultilineByTwo(String(norm.value).trim())
        : indentMultilineByTwo(JSON.stringify(norm.value, null, 2));
      finalExprMap.set(shardKey, formatted);
      if (!existingSet.has(shardKey)) {
        addedKeys.push(shardKey);
      }
    }
  }

  addedKeys.sort(cmpStr);
  const orderedKeys =
    options && options.sortKeys === true
      ? Array.from(finalExprMap.keys()).sort(cmpStr)
      : [
          ...existingOrder.filter((k) => finalExprMap.has(k)),
          ...addedKeys.filter((k) => finalExprMap.has(k)),
        ];

  const objectLiteral =
    orderedKeys.length === 0
      ? '{}'
      : `{\n${orderedKeys.map((k) => `  ${formatJsKey(k, options)}: ${finalExprMap.get(k)},`).join('\n')}\n}`;

  if (matchedObj) {
    const prefix = src.slice(0, matchedObj.openBraceIdx);
    let suffix = src.slice(matchedObj.closeBraceIdx + 1);
    if (options?.asConst === true && !/^\s*as\s+const\b/.test(suffix)) {
      suffix = ` as const${suffix}`;
    }
    if (!suffix.trim()) {
      suffix = ';';
    }
    const combined = `${prefix}${objectLiteral}${suffix}`;
    return combined.endsWith('\n') ? combined : `${combined}\n`;
  }

  const asConstSuffix = options?.asConst === true ? ' as const' : '';
  const decl =
    targetExportName === 'default'
      ? `export default ${objectLiteral}${asConstSuffix};\n`
      : `export const ${targetExportName} = ${objectLiteral}${asConstSuffix};\n`;
  const header = src.trim() ? `${src.trimEnd()}\n\n` : '';
  return `${header}${decl}`;
}

// ---------------- PYTHON DICT MODE ----------------

function matchPyStringPrefixLen(src, idx) {
  const ch = src[idx];
  if (ch === '"' || ch === "'") return 0;
  if ((idx === 0 || !/[A-Za-z0-9_]/.test(src[idx - 1])) && /[rRbBuUfF]/.test(ch)) {
    if (src[idx + 1] === '"' || src[idx + 1] === "'") return 1;
    if (/[rRbBuUfF]/.test(src[idx + 1] || '') && (src[idx + 2] === '"' || src[idx + 2] === "'")) return 2;
  }
  return -1;
}

function skipPyString(src, startIdx) {
  const prefLen = matchPyStringPrefixLen(src, startIdx);
  if (prefLen < 0) return startIdx + 1;
  const qIdx = startIdx + prefLen;
  const q = src[qIdx];
  const isTriple = src[qIdx + 1] === q && src[qIdx + 2] === q;
  if (isTriple) {
    let i = qIdx + 3;
    while (i < src.length) {
      if (src[i] === '\\') {
        i += 2;
        continue;
      }
      if (src[i] === q && src[i + 1] === q && src[i + 2] === q) return i + 3;
      i += 1;
    }
    return src.length;
  }
  let i = qIdx + 1;
  while (i < src.length) {
    if (src[i] === '\\') {
      i += 2;
      continue;
    }
    if (src[i] === q || src[i] === '\n') return i + 1;
    i += 1;
  }
  return src.length;
}

function skipPyComment(src, startIdx) {
  if (src[startIdx] === '#') {
    const nl = src.indexOf('\n', startIdx + 1);
    return nl === -1 ? src.length : nl;
  }
  return startIdx;
}

function skipPyWsAndComments(src, startIdx) {
  let i = startIdx;
  while (i < src.length) {
    const ch = src[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i += 1;
      continue;
    }
    if (ch === '\\' && (src[i + 1] === '\n' || (src[i + 1] === '\r' && src[i + 2] === '\n'))) {
      i += src[i + 1] === '\r' ? 3 : 2;
      continue;
    }
    if (ch === '#') {
      i = skipPyComment(src, i);
      continue;
    }
    break;
  }
  return i;
}

function findPyMatchingBrace(src, openBraceIdx) {
  let depth = 0;
  let i = openBraceIdx;
  while (i < src.length) {
    if (src[i] === '#') {
      i = skipPyComment(src, i);
      continue;
    }
    if (matchPyStringPrefixLen(src, i) >= 0) {
      i = skipPyString(src, i);
      continue;
    }
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

function decodePyStringToken(token) {
  const qStart = token.search(/['"]/);
  if (qStart < 0) return token;
  const prefix = token.slice(0, qStart).toLowerCase();
  const strPart = token.slice(qStart);
  const q = strPart[0];
  const isTriple = strPart.startsWith(q + q + q) && strPart.endsWith(q + q + q) && strPart.length >= 6;
  const inner = isTriple ? strPart.slice(3, -3) : strPart.slice(1, -1);
  if (prefix.includes('r')) return inner;
  if (!isTriple && q === '"' && prefix === '') {
    try {
      return JSON.parse(strPart);
    } catch {}
  }
  return decodeStringEscapes(inner);
}

function findPyDictAssignments(src) {
  const candidates = [];
  let braceDepth = 0;
  let bracketDepth = 0;
  let parenDepth = 0;
  let i = 0;

  while (i < src.length) {
    if (src[i] === '#') {
      i = skipPyComment(src, i);
      continue;
    }
    if (matchPyStringPrefixLen(src, i) >= 0) {
      i = skipPyString(src, i);
      continue;
    }
    const ch = src[i];
    if (ch === '{') {
      braceDepth += 1;
      i += 1;
      continue;
    }
    if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      i += 1;
      continue;
    }
    if (ch === '[') {
      bracketDepth += 1;
      i += 1;
      continue;
    }
    if (ch === ']') {
      bracketDepth = Math.max(0, bracketDepth - 1);
      i += 1;
      continue;
    }
    if (ch === '(') {
      parenDepth += 1;
      i += 1;
      continue;
    }
    if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      i += 1;
      continue;
    }

    const atLineStart = i === 0 || src[i - 1] === '\n';
    if (braceDepth === 0 && bracketDepth === 0 && parenDepth === 0 && atLineStart && /[A-Za-z_]/.test(ch)) {
      const mIdent = src.slice(i).match(/^[A-Za-z_][A-Za-z0-9_]*/);
      if (mIdent) {
        const ident = mIdent[0];
        if (!PY_KEYWORDS.has(ident)) {
          let m = i + ident.length;
          let tBrace = 0;
          let tBracket = 0;
          let tParen = 0;
          let matched = false;
          while (m < src.length) {
            if (src[m] === '#') {
              m = skipPyComment(src, m);
              continue;
            }
            if (matchPyStringPrefixLen(src, m) >= 0) {
              m = skipPyString(src, m);
              continue;
            }
            const tc = src[m];
            if (tc === '{') tBrace += 1;
            else if (tc === '}') tBrace = Math.max(0, tBrace - 1);
            else if (tc === '[') tBracket += 1;
            else if (tc === ']') tBracket = Math.max(0, tBracket - 1);
            else if (tc === '(') tParen += 1;
            else if (tc === ')') tParen = Math.max(0, tParen - 1);
            else if (tBrace === 0 && tBracket === 0 && tParen === 0) {
              if (tc === '\n' || tc === ';') break;
              if (
                tc === '=' &&
                src[m + 1] !== '=' &&
                !['!', '<', '>', '+', '-', '*', '/', '%', '&', '|', '^', ':'].includes(src[m - 1])
              ) {
                const bIdx = skipPyWsAndComments(src, m + 1);
                if (src[bIdx] === '{') {
                  const closeIdx = findPyMatchingBrace(src, bIdx);
                  if (closeIdx > bIdx) {
                    candidates.push({
                      name: ident,
                      openBraceIdx: bIdx,
                      closeBraceIdx: closeIdx,
                    });
                    i = closeIdx + 1;
                    matched = true;
                  }
                }
                break;
              }
            }
            m += 1;
          }
          if (matched) continue;
        }
        i += ident.length;
        continue;
      }
    }

    i += 1;
  }

  return candidates;
}

function splitTopLevelPyCommas(body) {
  const chunks = [];
  let start = 0;
  let braceDepth = 0;
  let bracketDepth = 0;
  let parenDepth = 0;
  let i = 0;

  while (i < body.length) {
    if (body[i] === '#') {
      i = skipPyComment(body, i);
      continue;
    }
    if (matchPyStringPrefixLen(body, i) >= 0) {
      i = skipPyString(body, i);
      continue;
    }
    const ch = body[i];
    if (ch === '{') braceDepth += 1;
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
    else if (ch === '[') bracketDepth += 1;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === '(') parenDepth += 1;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === ',' && braceDepth === 0 && bracketDepth === 0 && parenDepth === 0) {
      chunks.push(body.slice(start, i));
      start = i + 1;
    }
    i += 1;
  }
  chunks.push(body.slice(start));
  return chunks;
}

function trimTrailingPyCommentsAndWs(seg, valStart) {
  let i = valStart;
  let lastCodeEnd = valStart;
  while (i < seg.length) {
    const ch = seg[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i += 1;
      continue;
    }
    if (ch === '#') {
      i = skipPyComment(seg, i);
      continue;
    }
    if (matchPyStringPrefixLen(seg, i) >= 0) {
      i = skipPyString(seg, i);
      lastCodeEnd = i;
      continue;
    }
    i += 1;
    lastCodeEnd = i;
  }
  return seg.slice(valStart, lastCodeEnd);
}

function parsePyDictEntries(body) {
  const entries = [];
  for (const seg of splitTopLevelPyCommas(body)) {
    let p = skipPyWsAndComments(seg, 0);
    if (p >= seg.length) continue;

    let key = null;
    if (matchPyStringPrefixLen(seg, p) >= 0) {
      const endStr = skipPyString(seg, p);
      key = decodePyStringToken(seg.slice(p, endStr));
      p = endStr;
    } else {
      const mNum = seg.slice(p).match(/^-?[0-9]+/);
      if (mNum) {
        key = mNum[0];
        p += key.length;
      }
    }

    if (key === null) continue;
    p = skipPyWsAndComments(seg, p);
    if (seg[p] !== ':') continue;
    p += 1;
    while (p < seg.length && (seg[p] === ' ' || seg[p] === '\t' || seg[p] === '\r' || seg[p] === '\n')) {
      p += 1;
    }
    const rawExpr = trimTrailingPyCommentsAndWs(seg, p);
    if (rawExpr) {
      entries.push({ key, rawExpr });
    }
  }
  return entries;
}

function formatPythonString(str) {
  return JSON.stringify(String(str))
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function formatPythonValue(val, depth = 0) {
  if (val === null || val === undefined) return 'None';
  if (val === true) return 'True';
  if (val === false) return 'False';
  if (typeof val === 'number') {
    if (Number.isNaN(val)) return "float('nan')";
    if (val === Infinity) return "float('inf')";
    if (val === -Infinity) return "float('-inf')";
    return Object.is(val, -0) ? '0' : String(val);
  }
  if (typeof val === 'string') {
    return formatPythonString(val);
  }
  const padInner = '  '.repeat(depth + 1);
  const padClose = '  '.repeat(depth);
  if (Array.isArray(val)) {
    if (val.length === 0) return '[]';
    const items = val.map((item) => `${padInner}${formatPythonValue(item, depth + 1)}`);
    return `[\n${items.join(',\n')}\n${padClose}]`;
  }
  if (typeof val === 'object') {
    const keys = Object.keys(val);
    if (keys.length === 0) return '{}';
    const entries = keys.map(
      (k) => `${padInner}${formatPythonString(k)}: ${formatPythonValue(val[k], depth + 1)}`
    );
    return `{\n${entries.join(',\n')}\n${padClose}}`;
  }
  return formatPythonString(String(val));
}

function assemblePythonDictMode(targetPath, baseContent, shards, options) {
  const hasExplicitExportName = Boolean(
    options && options.exportName !== undefined && options.exportName !== null && String(options.exportName).trim()
  );
  const rawExportName = inferExportIdentifier(targetPath, options);
  const targetExportName = rawExportName === 'default' ? 'SHARD_MAP' : rawExportName;
  const src = baseContent !== null && baseContent !== undefined ? String(baseContent).replace(/\r\n/g, '\n') : '';

  let matchedDict = null;
  if (src.trim()) {
    const candidates = findPyDictAssignments(src);
    if (hasExplicitExportName) {
      matchedDict = candidates.find((c) => c.name === targetExportName) || null;
    } else {
      matchedDict = candidates.find((c) => c.name === targetExportName) || candidates[0] || null;
    }
  }

  const existingOrder = [];
  const existingSet = new Set();
  const finalExprMap = new Map();

  if (matchedDict) {
    const body = src.slice(matchedDict.openBraceIdx + 1, matchedDict.closeBraceIdx);
    for (const item of parsePyDictEntries(body)) {
      if (!existingSet.has(item.key)) {
        existingOrder.push(item.key);
        existingSet.add(item.key);
      }
      finalExprMap.set(item.key, item.rawExpr);
    }
  }

  const addedKeys = [];
  for (const shardKey of Object.keys(shards || {}).sort(cmpStr)) {
    const rawVal = shards[shardKey];
    if (rawVal === undefined) continue;
    const norm = normalizeShardEntry(rawVal, options);
    if (norm.deleted) {
      finalExprMap.delete(shardKey);
    } else {
      const formatted = options?.rawExpr
        ? indentMultilineByTwo(String(norm.value).trim())
        : formatPythonValue(norm.value, 1);
      finalExprMap.set(shardKey, formatted);
      if (!existingSet.has(shardKey)) {
        addedKeys.push(shardKey);
      }
    }
  }

  addedKeys.sort(cmpStr);
  const orderedKeys =
    options && options.sortKeys === true
      ? Array.from(finalExprMap.keys()).sort(cmpStr)
      : [
          ...existingOrder.filter((k) => finalExprMap.has(k)),
          ...addedKeys.filter((k) => finalExprMap.has(k)),
        ];

  const dictLiteral =
    orderedKeys.length === 0
      ? '{}'
      : `{\n${orderedKeys.map((k) => `  ${formatPythonString(k)}: ${finalExprMap.get(k)}`).join(',\n')}\n}`;

  if (matchedDict) {
    const prefix = src.slice(0, matchedDict.openBraceIdx);
    const suffix = src.slice(matchedDict.closeBraceIdx + 1);
    const combined = `${prefix}${dictLiteral}${suffix}`;
    return combined.endsWith('\n') ? combined : `${combined}\n`;
  }

  const header = src.trim() ? `${src.trimEnd()}\n\n` : '';
  return `${header}${targetExportName} = ${dictLiteral}\n`;
}

// ---------------- BARREL & LINES MODE ----------------

function inferLineCandidateKeys(line) {
  const keys = new Set();
  const trimmed = line.trim();
  if (!trimmed) return keys;
  keys.add(trimmed);

  const tagMatch = trimmed.match(/(?:\/\/|#)\s*@shard:([^\s]+)/);
  if (tagMatch) keys.add(tagMatch[1].trim());

  const esmMatch = trimmed.match(/\bfrom\s+['"]([^'"]+)['"]/);
  if (esmMatch) {
    const spec = esmMatch[1].trim();
    keys.add(spec);
    const noDot = spec.replace(/^\.\//, '');
    keys.add(noDot);
    const base = path.posix.basename(spec);
    keys.add(base);
    const ext = path.posix.extname(base);
    if (ext) {
      keys.add(base.slice(0, -ext.length));
      keys.add(noDot.slice(0, -ext.length));
    }
  }

  const pyFromMatch = trimmed.match(/^from\s+\.+([A-Za-z_][A-Za-z0-9_.]*)\s+import\b/);
  if (pyFromMatch) {
    const mod = pyFromMatch[1];
    keys.add(mod);
    keys.add(mod.split('.').pop());
  }

  return keys;
}

function mergeLinesRegion(existingLines, shards, options = {}) {
  const deletedKeys = new Set();
  const activeShards = [];

  for (const shardKey of Object.keys(shards || {}).sort(cmpStr)) {
    const rawVal = shards[shardKey];
    if (rawVal === undefined) continue;
    if (isShardTombstone(rawVal)) {
      deletedKeys.add(shardKey);
      continue;
    }
    const block = String(rawVal).replace(/\r\n/g, '\n').trim();
    if (!block) continue;
    activeShards.push({ key: shardKey, block });
  }

  const touchedKeys = new Set([...deletedKeys, ...activeShards.map((s) => s.key)]);
  const shardBlocksSet = new Set(activeShards.map((s) => s.block));

  const keptExisting = [];
  const seenBlocks = new Set();

  for (const rawLine of existingLines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const candKeys = inferLineCandidateKeys(trimmed);
    let overriddenOrDeleted = false;
    for (const ck of candKeys) {
      if (touchedKeys.has(ck)) {
        overriddenOrDeleted = true;
        break;
      }
    }
    if (overriddenOrDeleted) continue;
    if (shardBlocksSet.has(trimmed)) continue;
    if (!seenBlocks.has(trimmed)) {
      seenBlocks.add(trimmed);
      keptExisting.push(rawLine.trimEnd());
    }
  }

  const sortedShardBlocks = [];
  for (const item of activeShards) {
    if (!seenBlocks.has(item.block)) {
      seenBlocks.add(item.block);
      sortedShardBlocks.push(item.block);
    }
  }

  if (options && options.sortKeys === true) {
    return [...keptExisting, ...sortedShardBlocks].sort(cmpStr);
  }
  return [...keptExisting, ...sortedShardBlocks];
}

function assembleBarrelOrLinesMode(baseContent, shards, options) {
  const src = baseContent !== null && baseContent !== undefined ? String(baseContent).replace(/\r\n/g, '\n') : '';
  if (!src.trim()) {
    const merged = mergeLinesRegion([], shards, options);
    return merged.length === 0 ? '' : `${merged.join('\n')}\n`;
  }

  const lines = src.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();

  const startRe = /^[ \t]*(?:\/\/|#)[ \t]*@swarm-shards-start\b/;
  const endRe = /^[ \t]*(?:\/\/|#)[ \t]*@swarm-shards-end\b/;
  const singleMarkerRe = /^[ \t]*(?:\/\/|#)[ \t]*@swarm-shards\b(?!-(?:start|end)\b)/;

  const startIdx = lines.findIndex((ln) => startRe.test(ln));
  const endIdx = startIdx >= 0 ? lines.findIndex((ln, idx) => idx > startIdx && endRe.test(ln)) : -1;

  if (startIdx >= 0 && endIdx > startIdx) {
    const before = lines.slice(0, startIdx + 1);
    const region = lines.slice(startIdx + 1, endIdx);
    const after = lines.slice(endIdx);
    const merged = mergeLinesRegion(region, shards, options);
    return `${[...before, ...merged, ...after].join('\n')}\n`;
  }

  const markerIdx = lines.findIndex((ln) => singleMarkerRe.test(ln));
  if (markerIdx >= 0) {
    const before = lines.slice(0, markerIdx + 1);
    const region = lines.slice(markerIdx + 1);
    const merged = mergeLinesRegion(region, shards, options);
    return `${[...before, ...merged].join('\n')}\n`;
  }

  let headerEnd = 0;
  while (headerEnd < lines.length) {
    const t = lines[headerEnd].trim();
    if (!t || t.startsWith('//') || t.startsWith('#')) {
      headerEnd += 1;
    } else {
      break;
    }
  }

  const header = lines.slice(0, headerEnd);
  const region = lines.slice(headerEnd);
  const merged = mergeLinesRegion(region, shards, options);
  const combined = [...header, ...merged];
  return combined.length === 0 ? '' : `${combined.join('\n')}\n`;
}

export function assembleShardedContent({ targetPath, baseContent = null, shards = {}, options = {} } = {}) {
  const mode = inferShardMode(targetPath, baseContent, options);
  if (mode === 'json') {
    return assembleJsonMode(targetPath, baseContent, shards, options);
  }
  if (mode === 'python-dict') {
    return assemblePythonDictMode(targetPath, baseContent, shards, options);
  }
  if (mode === 'barrel' || mode === 'lines') {
    return assembleBarrelOrLinesMode(baseContent, shards, options);
  }
  return assembleObjectMode(targetPath, baseContent, shards, options);
}

// ---------------- URL EXTRACTION & LIVENESS VERIFIER ----------------

const URL_SCAN_RE = /https?:\/\/(?:\[[0-9a-fA-F:]+\][^\s'"`<>)\]}\\]*|[^\s'"`<>)\]}\\]+)/g;

function shouldIgnoreUrlHost(hostname, { includeLocal = false } = {}) {
  const host = String(hostname || '').toLowerCase();
  if (!host) return true;
  if (!includeLocal && (LOCAL_HOSTS.has(host) || host.endsWith('.localhost'))) {
    return true;
  }
  if (PLACEHOLDER_HOSTS.has(host)) return true;
  if (
    host.endsWith('.example.com') ||
    host.endsWith('.example.org') ||
    host.endsWith('.example.net')
  ) {
    return true;
  }
  return false;
}

export function extractHttpUrlsFromOverlay(overlay = {}, options = {}) {
  if (!overlay || typeof overlay !== 'object') return [];
  const includeLocal = Boolean(options && (options.includeLocal || options.allowLocal));
  const urlToFiles = new Map();

  for (const [relPath, content] of Object.entries(overlay)) {
    if (content === null || content === undefined || isShardTombstone(content)) continue;
    const text = String(content);
    URL_SCAN_RE.lastIndex = 0;
    let m;
    while ((m = URL_SCAN_RE.exec(text)) !== null) {
      const cleaned = m[0].replace(/[,.;:]+$/, '');
      if (!cleaned || cleaned.includes('${') || cleaned.includes('{')) continue;
      let parsed;
      try {
        parsed = new URL(cleaned);
      } catch {
        continue;
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
      if (shouldIgnoreUrlHost(parsed.hostname, { includeLocal })) continue;

      let fileSet = urlToFiles.get(cleaned);
      if (!fileSet) {
        fileSet = new Set();
        urlToFiles.set(cleaned, fileSet);
      }
      fileSet.add(relPath);
    }
  }

  return Array.from(urlToFiles.entries())
    .sort((a, b) => cmpStr(a[0], b[0]))
    .map(([url, fileSet]) => ({
      url,
      files: Array.from(fileSet).sort(cmpStr),
    }));
}

async function releaseResponseBody(res) {
  try {
    if (res?.body && typeof res.body.cancel === 'function') {
      await res.body.cancel();
    } else if (res && typeof res.arrayBuffer === 'function') {
      await res.arrayBuffer();
    }
  } catch {}
}

async function probeUrlOnce(url, method, extraHeaders, timeoutMs, fetchImpl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`URL check timed out after ${timeoutMs}ms`)), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method,
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        'User-Agent': 'nanite-swarm-url-check/1.7',
        ...extraHeaders,
      },
    });
    await releaseResponseBody(res);
    return { res, error: null, timedOut: false };
  } catch (err) {
    const msg = String(err?.cause?.message || err?.message || err || 'Network error');
    const timedOut =
      controller.signal.aborted || err?.name === 'AbortError' || /timed?\s*out|aborted/i.test(msg);
    return {
      res: null,
      error: timedOut ? `Request timed out after ${timeoutMs}ms` : msg,
      timedOut,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function verifyOverlayUrls(
  overlay = {},
  { timeoutMs = 8_000, concurrency = 12, fetchImpl = globalThis.fetch, includeLocal = false } = {}
) {
  const t0 = performance.now();
  const extracted = extractHttpUrlsFromOverlay(overlay, { includeLocal });
  if (extracted.length === 0) {
    return {
      ok: true,
      checked_count: 0,
      broken_urls: [],
      elapsed_ms: 0,
    };
  }

  if (typeof fetchImpl !== 'function') {
    throw new Error('verifyOverlayUrls requires a fetch implementation (globalThis.fetch or options.fetchImpl).');
  }

  const failuresByIndex = new Array(extracted.length).fill(null);
  let cursor = 0;

  async function worker() {
    while (true) {
      const idx = cursor++;
      if (idx >= extracted.length) return;
      const item = extracted[idx];

      let attempt = await probeUrlOnce(item.url, 'HEAD', {}, timeoutMs, fetchImpl);
      if (attempt.res && HEAD_FALLBACK_STATUSES.has(attempt.res.status)) {
        attempt = await probeUrlOnce(
          item.url,
          'GET',
          { Range: 'bytes=0-1023' },
          timeoutMs,
          fetchImpl
        );
      }

      if (!attempt.res) {
        failuresByIndex[idx] = {
          url: item.url,
          files: item.files,
          status: null,
          error: attempt.error || 'Network error',
        };
        continue;
      }

      const status = Number(attempt.res.status);
      if (!(status >= 200 && status < 400)) {
        const statusText = attempt.res.statusText ? ` ${String(attempt.res.statusText).trim()}` : '';
        failuresByIndex[idx] = {
          url: item.url,
          files: item.files,
          status: Number.isFinite(status) && status > 0 ? status : null,
          error: `HTTP ${status}${statusText}`,
        };
      }
    }
  }

  const poolSize = Math.max(1, Math.min(Number(concurrency) || 12, extracted.length));
  await Promise.all(Array.from({ length: poolSize }, () => worker()));

  const broken_urls = failuresByIndex.filter(Boolean);
  const elapsed_ms = Math.round((performance.now() - t0) * 10) / 10;

  return {
    ok: broken_urls.length === 0,
    checked_count: extracted.length,
    broken_urls,
    elapsed_ms,
  };
}
