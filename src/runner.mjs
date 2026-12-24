// Pure-Node 3-Wave Zero-Worktree Nanobot Runner & Sharded Map-Reduce Engine (`swarm-repo` v1.7.0).
// Wave 1: 1-hop AST `.d.ts` / `.pyi` slice -> RAM-verified interface skeleton lock
// Wave 2: Promise.all single-file builders + independent behavioral spec-test nanobots (1-hop sliced, 0 tool schemas)
// Wave 3: Selective AST-impact COW staging (+ opt-in HTTP URL liveness) -> scoped seam observers -> full-repo atomic apply
// Map-Reduce: N parallel workers pouring keyed sub-file shards into 1 shared module in RAM via `txShard`
import fs from 'node:fs';
import path from 'node:path';
import { detectProjectStack } from './adapters.mjs';
import { RepoEngine, isAmbientShim, isTestPath } from './engine.mjs';
import { callStructuredModel, resolveProviderConfig } from './providers.mjs';
import { detectPythonTestRunner, discoverPythonTestFiles, isPythonTestPath } from './python_adapter.mjs';

const PLAN_SCHEMA = {
  type: 'object',
  properties: {
    modified_appends: {
      type: 'array',
      items: {
        type: 'object',
        properties: { path: { type: 'string' }, append_ts: { type: 'string' } },
        required: ['path', 'append_ts'],
      },
    },
    modified_replacements: {
      type: 'array',
      items: {
        type: 'object',
        properties: { path: { type: 'string' }, full_stub_ts: { type: 'string' } },
        required: ['path', 'full_stub_ts'],
      },
    },
    created_stubs: {
      type: 'array',
      items: {
        type: 'object',
        properties: { path: { type: 'string' }, stub_ts: { type: 'string' } },
        required: ['path', 'stub_ts'],
      },
    },
  },
  required: ['modified_appends', 'modified_replacements', 'created_stubs'],
};

const FILES_SCHEMA = {
  type: 'object',
  properties: {
    files: {
      type: 'array',
      items: {
        type: 'object',
        properties: { path: { type: 'string' }, content: { type: 'string' } },
        required: ['path', 'content'],
      },
    },
  },
  required: ['files'],
};

const TEST_SCHEMA = {
  type: 'object',
  properties: { test_code: { type: 'string' } },
  required: ['test_code'],
};

const OBSERVER_SCHEMA = {
  type: 'object',
  properties: {
    replacements: {
      type: 'array',
      items: {
        type: 'object',
        properties: { path: { type: 'string' }, content: { type: 'string' } },
        required: ['path', 'content'],
      },
    },
    cause: { type: 'string' },
  },
  required: ['replacements', 'cause'],
};

const SHARD_MAP_SCHEMA = {
  type: 'object',
  properties: {
    key: { type: 'string' },
    value_json: { type: 'string' },
  },
  required: ['key', 'value_json'],
};

async function mapPool(items, concurrency, fn) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const results = new Array(items.length);
  let cursor = 0;
  async function worker() {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) return;
      results[idx] = await fn(items[idx], idx);
    }
  }
  const n = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(Array.from({ length: n }, () => worker()));
  return results;
}

function toPosix(p) {
  return String(p || '').split(path.sep).join('/');
}

function parseShardValueJson(rawVal) {
  if (rawVal === null || rawVal === undefined) return null;
  if (typeof rawVal !== 'string') return rawVal;
  const trimmed = rawVal.trim();
  if (!trimmed || trimmed === 'null') return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return trimmed;
  }
}

export async function runNanobotWaves({
  repoRoot,
  ticketText,
  provider = null,
  model = null,
  search = false,
  verifyUrls = false,
  concurrency = 16,
  maxFilesPerBuilder = 1,
  dryRun = false,
  allowDirty = false,
  testTimeoutMs = null,
  projects = null,
  onLog = () => {},
}) {
  const absRepo = path.resolve(repoRoot);
  const cfg = resolveProviderConfig({ provider, model, repoRoot: absRepo });
  if (!cfg.ok) {
    return { ok: false, stage: 'config', error: cfg.error };
  }

  const eng = new RepoEngine(absRepo);
  const idx0 = await eng.index();
  const baseErrSet = await eng._getBaselineErrorSet();
  const hasNewDownstreamErrs = (chk) =>
    (chk.downstream_errors || []).some((e) => !baseErrSet.has(`${e.file}::${e.msg}`));

  const projectStack = detectProjectStack(absRepo);
  const isPythonRepo = projectStack.language === 'python';
  const isJsOnlyRepo =
    !isPythonRepo &&
    (projectStack.language === 'javascript-jsx' ||
      projectStack.language === 'javascript-esm' ||
      projectStack.language === 'javascript');

  const existingSrc = {};
  const existingTests = new Set();
  const isRepoTestPath = (rel) => isTestPath(rel) || (isPythonRepo && isPythonTestPath(rel));
  for (const rel of Object.keys(idx0.files || {}).sort()) {
    if (isRepoTestPath(rel)) existingTests.add(rel);
    else if (!isAmbientShim(rel) && !rel.endsWith('.pyi')) {
      const absFile = path.join(absRepo, rel);
      if (fs.existsSync(absFile) && fs.statSync(absFile).isFile()) {
        existingSrc[rel] = fs.readFileSync(absFile, 'utf8');
      }
    }
  }
  for (const diskTest of RepoEngine.discoverTestFiles(absRepo)) {
    existingTests.add(diskTest);
  }
  if (isPythonRepo) {
    for (const pyTest of discoverPythonTestFiles(absRepo)) {
      existingTests.add(pyTest);
    }
  }

  const rawRunner = eng.detectTestRunner(absRepo, { projects });
  const detectedRunner =
    isPythonRepo && !['pytest', 'unittest'].includes(rawRunner.kind)
      ? detectPythonTestRunner(absRepo)
      : rawRunner;
  const hasPathAliases = !isPythonRepo && eng._loadPathRules().rules.length > 0;

  const telemetry = {
    provider: cfg.provider,
    model: cfg.model,
    agents: 0,
    calls: 0,
    uncached_input_tokens: 0,
    cache_read_tokens: 0,
    output_tokens: 0,
    per_agent: [],
  };
  const collectedSources = [];
  const seenSources = new Set();
  let toolTimeS = 0;
  let discardedTurns = 0;

  function recordCall(id, phase, res) {
    telemetry.calls += 1;
    telemetry.uncached_input_tokens += res.usage.uncached_input_tokens;
    telemetry.cache_read_tokens += res.usage.cache_read_tokens;
    telemetry.output_tokens += res.usage.output_tokens;
    telemetry.per_agent.push({
      id,
      phase,
      elapsed_s: res.elapsed_s,
      ...res.usage,
      raw_total_tokens:
        res.usage.uncached_input_tokens + res.usage.cache_read_tokens + res.usage.output_tokens,
    });
    if (Array.isArray(res.sources)) {
      for (const s of res.sources) {
        if (!s) continue;
        const entry = typeof s === 'string' ? { role: `${phase}:${id}`, url: s } : { role: `${phase}:${id}`, ...s };
        const key = `${phase}:${id}::${entry.url || JSON.stringify(entry)}`;
        if (!seenSources.has(key)) {
          seenSources.add(key);
          collectedSources.push(entry);
        }
      }
    }
  }

  const t0 = performance.now();

  // ---------------- WAVE 1: 1-HOP SLICED RAM STUB LOCK ----------------
  const tSl0 = performance.now();
  const ticketSlice = await eng.sliceForTicket(ticketText, idx0);
  toolTimeS += (performance.now() - tSl0) / 1000;
  onLog(
    `[wave 1] Locking ${isPythonRepo ? 'Python AST' : '.d.ts'} stubs against ${ticketSlice.selected_files.length}/${ticketSlice.total_src_files} sliced src files...`
  );

  telemetry.agents += 1;
  let stubOverlay = {};
  let modPaths = [];
  let newPaths = [];
  let brokenDownstreamCallers = [];
  const commentPrefix = isPythonRepo ? '#' : '//';
  const langLabel = isPythonRepo
    ? 'Python 3'
    : isJsOnlyRepo
      ? 'JavaScript / JSX (pure ESM, zero TypeScript syntax)'
      : 'TypeScript / TSX';
  const extHint = isPythonRepo ? '`.py`' : isJsOnlyRepo ? '`.js`, `.mjs`, or `.jsx`' : '`.ts` or `.tsx`';
  const langPurityRule = isPythonRepo
    ? "\n4. PURE PYTHON 3 ONLY: Emit valid Python 3 (`.py`) syntax with type hints and `raise NotImplementedError('stub')` stub bodies (zero TypeScript or JavaScript syntax)."
    : isJsOnlyRepo
      ? '\n4. PURE JAVASCRIPT ONLY: This repository has no `tsconfig.json`. Do NOT emit TypeScript type annotations, `interface`, `type`, or `.ts`/`.tsx` extensions; use `.js`/`.mjs`/`.jsx` only.'
      : '';
  const stubExample = isPythonRepo
    ? "def ...:\n    raise NotImplementedError('stub')"
    : "export function ... { throw new Error('stub'); }";
  const newPathScope = isPythonRepo ? 'module' : '`src/...`';

  let pPrompt = `Lock the exact cross-file ${langLabel} contract stubs for the feature request below so parallel single-file nanobots and independent spec-test writers can implement every file simultaneously with zero merge conflicts.
Return JSON matching \`{ "modified_appends": [...], "modified_replacements": [...], "created_stubs": [...] }\` (compact stubs, zero doc comments).

RULES:
1. \`modified_appends\`: When ONLY adding new exports to an existing file, include ONLY new top-level \`import\` lines and new exported function/class/declaration stubs to append.
2. \`modified_replacements\`: When intentionally changing/refactoring an existing exported function or module contract in an existing file, provide the complete updated stub file in \`full_stub_ts\` (the compiler will automatically detect and recruit parallel nanobots for any broken downstream callers!). Do NOT break pre-existing test suites unless requested.
3. \`created_stubs\`: For each NEW ${newPathScope} (${extHint}) file, provide \`<= 25\` lines with exact imports and \`${stubExample}\`.${langPurityRule}

=== 1-HOP REPOSITORY NEIGHBORHOOD (${ticketSlice.selected_files.length} of ${ticketSlice.total_src_files} src files) ===
${ticketSlice.text}

=== FEATURE REQUEST ===
${ticketText}`;

  for (let attempt = 1; attempt <= 3; attempt++) {
    const res = await callStructuredModel(cfg, {
      role: 'plan:p-contract',
      prompt: pPrompt,
      schema: PLAN_SCHEMA,
      search: Boolean(search),
    });
    recordCall('p-contract', 'plan', res);
    const tChk0 = performance.now();
    const cand = {};
    const modAppendMap = new Map();
    const modReplaceMap = new Map();
    const newMap = new Map();
    for (const x of res.data?.modified_appends || []) {
      if (x?.path) modAppendMap.set(String(x.path).trim(), String(x.append_ts || ''));
    }
    for (const x of res.data?.modified_replacements || []) {
      if (x?.path) modReplaceMap.set(String(x.path).trim(), String(x.full_stub_ts || ''));
    }
    for (const x of res.data?.created_stubs || []) {
      if (x?.path) newMap.set(String(x.path).trim(), String(x.stub_ts || ''));
    }
    modPaths = Array.from(new Set([...modAppendMap.keys(), ...modReplaceMap.keys()])).sort();
    newPaths = Array.from(newMap.keys()).sort();
    for (const [mp, appTxt] of modAppendMap.entries()) {
      const base = existingSrc[mp] || '';
      const appendSep =
        isPythonRepo || mp.endsWith('.py') ? '# --- wave-added exports ---' : '// --- wave-added exports ---';
      cand[mp] = `${base.trimEnd()}\n\n${appendSep}\n${appTxt.trim()}\n`;
    }
    for (const [mp, fullTxt] of modReplaceMap.entries()) {
      cand[mp] = `${fullTxt.trim()}\n`;
    }
    for (const np of newPaths) {
      cand[np] = `${newMap.get(np).trim()}\n`;
    }
    const blast = await eng.discoverBlastRadius(cand);
    toolTimeS += (performance.now() - tChk0) / 1000;
    if (blast.overlay_ok && blast.broken_test_callers.length === 0) {
      stubOverlay = cand;
      brokenDownstreamCallers = blast.broken_src_callers;
      break;
    }
    discardedTurns += 1;
    const errs = [
      ...(blast.overlay_errors || []),
      ...blast.broken_test_callers.map((tf) => ({
        file: tf,
        msg: 'Broke pre-existing regression test suite signature',
      })),
    ].slice(0, 14);
    pPrompt += `\n\nPREVIOUS ATTEMPT FAILED RAM CONTRACT CHECK:\n${JSON.stringify(errs, null, 2)}\nReturn corrected complete modified_appends, modified_replacements, and created_stubs.`;
    stubOverlay = cand;
    brokenDownstreamCallers = blast.broken_src_callers;
  }

  const implTargets = [];
  for (const p of [...modPaths, ...newPaths]) {
    if (
      !isPythonRepo &&
      (p.endsWith('/types.ts') || p.includes('/types/')) &&
      !String(stubOverlay[p] || '').includes('throw new Error')
    ) {
      continue;
    }
    if (isPythonRepo && p.endsWith('.pyi')) continue;
    implTargets.push(p);
  }
  const isRouterFile = (p) =>
    p.endsWith('/cli.ts') ||
    p.endsWith('/gateway.ts') ||
    p.endsWith('/router.ts') ||
    p.endsWith('/cli.py') ||
    p.endsWith('/router.py') ||
    p.endsWith('/app.py') ||
    p.endsWith('/main.py');
  const regular = implTargets.filter((p) => !isRouterFile(p));
  const routers = implTargets.filter(isRouterFile);
  const batches = [];
  for (let i = 0; i < regular.length; i += maxFilesPerBuilder) {
    batches.push({ paths: regular.slice(i, i + maxFilesPerBuilder), migrateErrors: null });
  }
  // Automatically recruit 1 parallel migration nanobot per compiler-discovered broken downstream caller!
  for (const bc of brokenDownstreamCallers) {
    if (!implTargets.includes(bc.file)) {
      batches.push({ paths: [bc.file], migrateErrors: bc.errors });
    }
  }
  for (const r of routers) batches.push({ paths: [r], migrateErrors: null });

  const allStubKeys = Object.keys(stubOverlay).sort();
  const nonTypeTargets = allStubKeys.filter(
    (p) =>
      !p.endsWith('/types.ts') &&
      !p.endsWith('.pyi') &&
      (allStubKeys.length === 1 || path.posix.basename(p) !== '__init__.py')
  );
  const testShards = nonTypeTargets.map((t) => [t]);

  // ---------------- WAVE 2: PARALLEL 1-HOP SLICED NANOBOTS ----------------
  onLog(`[wave 2] Fanning out ${batches.length} builders + ${testShards.length} spec-test nanobots in parallel...`);
  const builderSliceSizes = [];
  const wave2Jobs = [
    ...batches.map((b, i) => ({ kind: 'slot', idx: i + 1, paths: b.paths, migrateErrors: b.migrateErrors })),
    ...testShards.map((t, i) => ({ kind: 'test', idx: i + 1, paths: t })),
  ];
  telemetry.agents += wave2Jobs.length;

  const w2Outs = await mapPool(wave2Jobs, concurrency, async (job) => {
    if (job.kind === 'slot') {
      const id = `b${job.idx}`;
      const tS0 = performance.now();
      const bSlice = await eng.sliceForTargets(job.paths, stubOverlay, idx0, { includeImporters: true });
      let localTool = (performance.now() - tS0) / 1000;
      builderSliceSizes.push(bSlice.chars);

      const existingBlocks = job.paths
        .filter((p) => p in existingSrc)
        .map((p) => `${commentPrefix} === ORIGINAL EXISTING FILE: ${p} ===\n${existingSrc[p]}`)
        .join('\n\n');

      const migrateNote = job.migrateErrors
        ? `\nCOMPILER-DISCOVERED DOWNSTREAM CALLER ERRORS TO MIGRATE IN ${job.paths.join(', ')}:\n${job.migrateErrors.join('\n')}\n`
        : '';

      const purityHint = isPythonRepo
        ? ' Write valid Python 3 (`.py`) only.'
        : isJsOnlyRepo
          ? ' Write pure ESM JavaScript/JSX with zero TypeScript syntax.'
          : '';

      let bPrompt = `Implement complete ${langLabel} source for ONLY: ${job.paths.join(', ')}.
Return JSON \`{ "files": [{ "path": "...", "content": "..." }] }\`.

RULES:
1. Match the EXACT exported names and signatures from the locked stubs below.${purityHint}
2. For modified or migrated existing files, update callers to satisfy the new contract while preserving existing behavior.${migrateNote}

=== 1-HOP AST NEIGHBORHOOD & LOCKED STUBS (${bSlice.included_files.length} files) ===
${bSlice.text}

${existingBlocks}

=== FEATURE REQUEST ===
${ticketText}`;

      let accepted = {};
      for (let att = 1; att <= 3; att++) {
        const res = await callStructuredModel(cfg, {
          role: `slot:${id}`,
          prompt: bPrompt,
          schema: FILES_SCHEMA,
          search: Boolean(search),
        });
        recordCall(id, 'slot', res);
        const got = {};
        for (const x of res.data?.files || []) {
          const p = String(x?.path || '').trim();
          if (job.paths.includes(p)) got[p] = String(x.content || '');
        }
        const missing = job.paths.filter((p) => !(p in got));
        if (missing.length > 0) {
          discardedTurns += 1;
          bPrompt += `\n\nMissing required file(s): ${missing.join(', ')}. Return complete files for ${job.paths.join(', ')}.`;
          continue;
        }
        const tC0 = performance.now();
        const chk = await eng.checkOverlay({ ...stubOverlay, ...got });
        localTool += (performance.now() - tC0) / 1000;
        accepted = got;
        // During breaking refactors, other downstream files not yet migrated may still be in downstream_errors;
        // accept this builder as soon as its own files have 0 overlay_errors and it didn't break new downstream callers!
        const ownErrs = (chk.overlay_errors || []).filter((e) => job.paths.includes(e.file));
        if (ownErrs.length === 0 && (brokenDownstreamCallers.length > 0 || !hasNewDownstreamErrs(chk))) break;
        discardedTurns += 1;
        const errs = (
          ownErrs.length > 0 ? ownErrs : [...(chk.overlay_errors || []), ...(chk.downstream_errors || [])]
        ).slice(0, 10);
        bPrompt += `\n\nRAM TYPECHECK ERRORS:\n${JSON.stringify(errs, null, 2)}\nFix while preserving exact locked export signatures.`;
      }
      return { dt: localTool, files: accepted };
    }

    const id = `t${job.idx}`;
    const tS0 = performance.now();
    const tSlice = await eng.sliceForTargets(job.paths, stubOverlay, idx0, { includeImporters: false });
    let localTool = (performance.now() - tS0) / 1000;

    let testPath;
    let tPrompt;
    if (isPythonRepo) {
      testPath = `tests/test_wave_${job.idx}.py`;
      const pyRunnerRule =
        detectedRunner.kind === 'pytest'
          ? '1. Write a Python 3 `pytest` module (`def test_...():` functions with plain `assert` statements, plus `import pytest` when using `pytest.raises`), importing the target symbols matching the locked stubs.'
          : `1. Write a Python 3 \`unittest\` module (\`import unittest\` and \`class TestWave${job.idx}(unittest.TestCase):\` with \`self.assertEqual\` / \`self.assertTrue\` / \`self.assertRaises\`), importing the target symbols matching the locked stubs.`;

      tPrompt = `Write a concise Python 3 test file \`${testPath}\` (\`<= 45\` lines, 2 to 4 test cases) testing ONLY the new/extended functions or classes of \`${job.paths.join(', ')}\`.
Return JSON \`{ "test_code": "..." }\`.

RULES:
${pyRunnerRule}
2. Test strictly what the Feature Request explicitly specifies for \`${job.paths.join(', ')}\` (never invent unstated rules).
3. For hash/digest outputs, assert format (8-char lowercase hex), determinism, and order-invariance rather than hand-computing hex vectors.

=== 1-HOP LOCKED STUB NEIGHBORHOOD (${tSlice.included_files.length} files) ===
${tSlice.text}

=== FEATURE REQUEST ===
${ticketText}`;
    } else {
      const isJsxTarget = job.paths.some((p) => p.endsWith('.tsx') || p.endsWith('.jsx'));
      const isMjsTarget = isJsOnlyRepo && job.paths.every((p) => p.endsWith('.mjs'));
      const testExt = isJsOnlyRepo ? (isJsxTarget ? 'jsx' : isMjsTarget ? 'mjs' : 'js') : isJsxTarget ? 'tsx' : 'ts';
      testPath = `tests/w-wave-${job.idx}.test.${testExt}`;

      const relExtNote = isJsOnlyRepo
        ? 'explicit `.js`/`.jsx` relative import paths (`../src/...`)'
        : 'explicit `.ts`/`.tsx` relative import paths (`../src/...`)';
      const typeImportNote = isJsOnlyRepo ? 'pure ESM JavaScript/JSX (zero TypeScript syntax)' : '`import type` for types';
      const runnerImportRule =
        detectedRunner.kind === 'vitest'
          ? `1. \`import { describe, it, expect } from 'vitest';\` (matching the repository's Vitest runner)${hasPathAliases ? '' : ` with ${relExtNote}`}, ${typeImportNote}.`
          : detectedRunner.kind === 'jest'
            ? `1. Use Jest \`describe/test/expect\` assertions matching existing tests, ${typeImportNote}.`
            : `1. \`import test from 'node:test'; import assert from 'node:assert/strict';\`${hasPathAliases ? ' using `@/...` or extensionless imports matching the locked stubs' : ` with ${relExtNote}`}, ${typeImportNote}.`;

      tPrompt = `Write a concise ${isJsOnlyRepo ? 'JavaScript/JSX' : 'TypeScript'} test file \`${testPath}\` (\`<= 45\` lines, 2 to 4 test cases) testing ONLY the new/extended exports of \`${job.paths.join(', ')}\`.
Return JSON \`{ "test_code": "..." }\`.

RULES:
${runnerImportRule}
2. Test strictly what the Feature Request explicitly specifies for \`${job.paths.join(', ')}\` (never invent unstated rules).
3. For hash/digest outputs, assert format (\`/^[0-9a-f]{8}$/\`), determinism, and order-invariance rather than hand-computing 32-bit hex vectors.
4. When asserting substring absence on rendered HTML, JSX, or SVG markup, strip HTML tags first (\`html.replace(/<[^>]+>/g, ' ')\`) so coordinates or attributes inside \`<svg>\` or \`<path d="...">\` tags never trigger false substring matches.

=== 1-HOP LOCKED STUB NEIGHBORHOOD (${tSlice.included_files.length} files) ===
${tSlice.text}

=== FEATURE REQUEST ===
${ticketText}`;
    }

    let finalCode = '';
    for (let att = 1; att <= 2; att++) {
      const res = await callStructuredModel(cfg, {
        role: `test:${id}`,
        prompt: tPrompt,
        schema: TEST_SCHEMA,
        search: Boolean(search),
      });
      recordCall(id, 'test', res);
      finalCode = String(res.data?.test_code || '');
      const tC0 = performance.now();
      const chk = await eng.checkOverlay({ ...stubOverlay, [testPath]: finalCode });
      localTool += (performance.now() - tC0) / 1000;
      if ((chk.overlay_errors || []).length === 0 && !hasNewDownstreamErrs(chk)) break;
      discardedTurns += 1;
      tPrompt += `\n\nTYPECHECK ERRORS IN ${testPath}:\n${JSON.stringify((chk.overlay_errors || []).slice(0, 8), null, 2)}\nReturn fixed test_code.`;
    }
    return { dt: localTool, files: { [testPath]: finalCode } };
  });

  const liveOverlay = { ...stubOverlay };
  for (const wo of w2Outs) {
    toolTimeS += wo.dt;
    Object.assign(liveOverlay, wo.files);
  }

  // ---------------- WAVE 3: SELECTIVE COW STAGING -> SEAM OBSERVERS -> ATOMIC APPLY ----------------
  onLog('[wave 3] Running hardlink COW staging verification...');
  const tV0 = performance.now();
  let ver = await eng.verifyInStaging(liveOverlay, {
    selective: true,
    verifyUrls: Boolean(verifyUrls),
    timeoutMs: testTimeoutMs,
    projects,
  });
  toolTimeS += (performance.now() - tV0) / 1000;

  let observersSpawned = 0;
  for (let round = 1; round <= 3 && !ver.ok; round++) {
    let obsJobs;
    if (ver.stage === 'typecheck') {
      const byFile = new Map();
      for (const e of [...(ver.overlay_errors || []), ...(ver.downstream_errors || [])]) {
        if (e?.file && e.file in liveOverlay) {
          if (!byFile.has(e.file)) byFile.set(e.file, []);
          byFile.get(e.file).push(e);
        }
      }
      obsJobs = Array.from(byFile.entries())
        .slice(0, 8)
        .map(([f, errs]) => ({
          files: [f],
          error: JSON.stringify(errs.slice(0, 10), null, 2),
        }));
    } else if (
      Array.isArray(ver.broken_urls) &&
      ver.broken_urls.length > 0 &&
      (!ver.attributed_failures || ver.attributed_failures.length === 0)
    ) {
      const byFile = new Map();
      for (const b of ver.broken_urls) {
        const bUrl = typeof b === 'string' ? b : b?.url;
        const explicitFile = typeof b === 'object' && b?.file && b.file in liveOverlay ? b.file : null;
        if (explicitFile) {
          if (!byFile.has(explicitFile)) byFile.set(explicitFile, []);
          byFile.get(explicitFile).push(b);
        } else if (bUrl) {
          for (const [ovFile, ovTxt] of Object.entries(liveOverlay)) {
            if (typeof ovTxt === 'string' && ovTxt.includes(bUrl)) {
              if (!byFile.has(ovFile)) byFile.set(ovFile, []);
              byFile.get(ovFile).push(b);
            }
          }
        }
      }
      obsJobs = Array.from(byFile.entries())
        .slice(0, 6)
        .map(([f, broken]) => ({
          files: [f],
          error: `Broken URL(s) failed HTTP liveness check:\n${JSON.stringify(broken, null, 2)}`,
        }));
    } else {
      obsJobs = (ver.attributed_failures || []).slice(0, 6).map((af) => ({
        files: af.is_new_test ? [...af.suspect_src_files, af.test_file] : [...af.suspect_src_files],
        test_file: af.test_file,
        error: af.error,
      }));
    }
    if (obsJobs.length === 0) break;

    onLog(`[wave 3b] Spawning ${obsJobs.length} scoped seam observer(s) (round ${round})...`);
    telemetry.agents += obsJobs.length;
    const obsOuts = await mapPool(obsJobs, concurrency, async (job) => {
      observersSpawned += 1;
      const oid = `obs${observersSpawned}`;
      const viewPaths = Array.from(new Set([...job.files, ...(job.test_file ? [job.test_file] : [])]));
      const joined = viewPaths
        .map((vp) => {
          const txt =
            vp in liveOverlay
              ? liveOverlay[vp]
              : fs.existsSync(path.join(absRepo, vp))
                ? fs.readFileSync(path.join(absRepo, vp), 'utf8')
                : '';
          const roTag = existingTests.has(vp) ? ' (PRE-EXISTING REGRESSION TEST - READ-ONLY, DO NOT MODIFY)' : '';
          return `${commentPrefix} === FILE: ${vp}${roTag} ===\n${txt}`;
        })
        .join('\n\n');

      const waveTestPattern = isPythonRepo ? 'tests/test_wave_*.py' : 'tests/w-wave-*.test.*';
      const oPrompt = `You are behavioral seam observer \`${oid}\`. Inspect the failing evidence and touching modules against the Feature Request.
- Fix implementation modules if the code violated the Feature Request.
- Fix a newly generated \`${waveTestPattern}\` assertion ONLY if the test contradicts the Feature Request (NEVER edit pre-existing regression tests).
Return JSON \`{ "replacements": [{ "path": "...", "content": "..." }], "cause": "..." }\`.

=== FAILURE EVIDENCE ===
${job.error}

=== TOUCHING FILES ===
${joined}

=== FEATURE REQUEST ===
${ticketText}`;

      const res = await callStructuredModel(cfg, {
        role: `repair:${oid}`,
        prompt: oPrompt,
        schema: OBSERVER_SCHEMA,
        search: Boolean(search),
      });
      recordCall(oid, 'repair', res);
      return res.data?.replacements || [];
    });

    for (const reps of obsOuts) {
      for (const r of reps) {
        const rp = String(r?.path || '').trim();
        if (!rp || existingTests.has(rp)) continue;
        const tC0 = performance.now();
        const chk = await eng.checkOverlay({ ...liveOverlay, [rp]: String(r.content || '') });
        toolTimeS += (performance.now() - tC0) / 1000;
        if ((chk.overlay_errors || []).length === 0 && !hasNewDownstreamErrs(chk)) liveOverlay[rp] = String(r.content || '');
        else discardedTurns += 1;
      }
    }

    const tVr = performance.now();
    ver = await eng.verifyInStaging(liveOverlay, {
      selective: true,
      verifyUrls: Boolean(verifyUrls),
      timeoutMs: testTimeoutMs,
      projects,
    });
    toolTimeS += (performance.now() - tVr) / 1000;
  }

  if (ver.ok) {
    const tAp = performance.now();
    if (dryRun) {
      if ((ver.tests_selected || 0) < (ver.tests_total_files || 0)) {
        ver = await eng.verifyInStaging(liveOverlay, {
          selective: false,
          skipTypecheck: true,
          verifyUrls: Boolean(verifyUrls),
          timeoutMs: testTimeoutMs,
          projects,
        });
      }
    } else {
      ver = await eng.applyVerified(liveOverlay, {
        priorVerification: ver,
        verifyUrls: Boolean(verifyUrls),
        allowDirty,
        timeoutMs: testTimeoutMs,
        projects,
      });
    }
    toolTimeS += (performance.now() - tAp) / 1000;
  }

  const wallS = Math.round(performance.now() - t0) / 1000;
  const meanBuilderChars = Math.round(
    builderSliceSizes.reduce((a, b) => a + b, 0) / Math.max(1, builderSliceSizes.length)
  );
  const rawTotal =
    telemetry.uncached_input_tokens + telemetry.cache_read_tokens + telemetry.output_tokens;
  const weightedEst =
    Math.round(
      (telemetry.uncached_input_tokens * 1.0 +
        telemetry.cache_read_tokens * 0.1 +
        telemetry.output_tokens * 5.0) *
        10
    ) / 10;

  return {
    ok: ver.ok,
    dry_run: dryRun,
    repo: absRepo,
    wall_s: wallS,
    engine_tool_s: Math.round(toolTimeS * 1000) / 1000,
    tests_passed: ver.test_passed,
    tests_failed: ver.test_failed,
    applied_files: dryRun ? [] : ver.applied_files || [],
    overlay_files: Object.keys(liveOverlay).sort(),
    overlay: dryRun ? liveOverlay : undefined,
    observers_spawned: observersSpawned,
    compiler_recruited_callers: brokenDownstreamCallers.map((x) => x.file),
    discarded_turns: discardedTurns,
    ...(verifyUrls ? { broken_urls: ver.broken_urls || [] } : {}),
    ...(search || collectedSources.length > 0 ? { sources: collectedSources } : {}),
    context_slicing: {
      repo_total_src_files: ticketSlice.total_src_files,
      wave1_selected_src_files: ticketSlice.selected_files.length,
      full_repo_dts_chars: ticketSlice.full_chars,
      wave1_sliced_chars: ticketSlice.sliced_chars,
      mean_builder_slice_chars: meanBuilderChars,
      builder_vs_full_dts_reduction_pct:
        Math.round((1 - meanBuilderChars / Math.max(1, ticketSlice.full_chars)) * 1000) / 10,
    },
    telemetry: {
      ...telemetry,
      raw_total_tokens: rawTotal,
      price_weighted_tokens_estimate: weightedEst,
    },
  };
}

export async function runShardedMap({
  repoRoot,
  promptText,
  items = [],
  targetPath,
  exportName = null,
  mode = null,
  provider = null,
  model = null,
  search = false,
  verifyUrls = false,
  concurrency = 12,
  txId = null,
  apply = false,
  allowDirty = false,
  onLog = () => {},
} = {}) {
  const absRepo = path.resolve(repoRoot || process.cwd());
  if (!targetPath || !String(targetPath).trim()) {
    return { ok: false, stage: 'config', error: 'runShardedMap requires a non-empty targetPath.' };
  }

  const normalizedItems = [];
  for (const rawItem of items || []) {
    if (typeof rawItem === 'string') {
      const k = rawItem.trim();
      if (k) normalizedItems.push({ key: k, label: k, detail: null });
    } else if (rawItem && typeof rawItem === 'object') {
      const k = String(rawItem.key ?? rawItem.shard_key ?? rawItem.id ?? '').trim();
      if (!k) continue;
      const lbl = String(rawItem.label ?? rawItem.name ?? k).trim();
      normalizedItems.push({
        key: k,
        label: lbl || k,
        detail: rawItem.context ?? rawItem.detail ?? null,
      });
    }
  }
  if (normalizedItems.length === 0) {
    return { ok: false, stage: 'config', error: 'runShardedMap requires at least one shard item in items.' };
  }

  const cfg = resolveProviderConfig({ provider, model, repoRoot: absRepo });
  if (!cfg.ok) {
    return { ok: false, stage: 'config', error: cfg.error };
  }

  const normTarget = toPosix(String(targetPath).trim()).replace(/^\.\//, '');
  const effectiveTxId = txId ? String(txId) : `map-${Date.now().toString(36)}`;
  const eng = new RepoEngine(absRepo);

  let existingPreview = '';
  const absTarget = path.resolve(absRepo, normTarget);
  if (fs.existsSync(absTarget) && fs.statSync(absTarget).isFile()) {
    try {
      const previewTxt = fs.readFileSync(absTarget, 'utf8').split('\n').slice(0, 60).join('\n');
      existingPreview = `\n=== EXISTING TARGET PREVIEW (${normTarget}) ===\n${previewTxt}\n`;
    } catch {}
  }

  const telemetry = {
    provider: cfg.provider,
    model: cfg.model,
    agents: normalizedItems.length,
    calls: 0,
    uncached_input_tokens: 0,
    cache_read_tokens: 0,
    output_tokens: 0,
    per_agent: [],
  };
  const sources = [];
  const seenSources = new Set();
  let toolTimeS = 0;
  const t0 = performance.now();

  onLog(
    `[map] Fanning out ${normalizedItems.length} parallel shard worker(s) into ${normTarget} (tx=${effectiveTxId})...`
  );

  const workerOuts = await mapPool(normalizedItems, concurrency, async (item) => {
    const detailLine = item.detail ? `\nItem context: ${String(item.detail)}` : '';
    const exportHint = exportName ? ` (export identifier: \`${exportName}\`)` : '';
    const modeHint = mode ? ` (assembly mode: \`${mode}\`)` : '';
    const prompt = `Produce the single keyed shard entry for key \`${item.key}\` (${item.label}) in target file \`${normTarget}\`${exportHint}${modeHint}.${detailLine}
Return JSON matching \`{ "key": "${item.key}", "value_json": "<JSON-encoded value>" }\`.

RULES:
1. \`key\` MUST equal \`"${item.key}"\`.
2. \`value_json\` MUST be a valid JSON-encoded string representing ONLY the value assigned to \`${item.key}\` (for example \`"\\"https://example.gov\\""\` for a string URL, \`"{\\"name\\":\\"...\\",\\"url\\":\\"...\\"}"\` for an object, \`"[...]"\` for an array, or \`"null"\` to omit/delete).${existingPreview}
=== TASK ===
${promptText}`;

    const res = await callStructuredModel(cfg, {
      role: `map:${item.key}`,
      prompt,
      schema: SHARD_MAP_SCHEMA,
      search: Boolean(search),
    });

    telemetry.calls += 1;
    telemetry.uncached_input_tokens += res.usage.uncached_input_tokens;
    telemetry.cache_read_tokens += res.usage.cache_read_tokens;
    telemetry.output_tokens += res.usage.output_tokens;
    telemetry.per_agent.push({
      id: `map:${item.key}`,
      phase: 'map',
      elapsed_s: res.elapsed_s,
      ...res.usage,
      raw_total_tokens:
        res.usage.uncached_input_tokens + res.usage.cache_read_tokens + res.usage.output_tokens,
    });

    if (Array.isArray(res.sources)) {
      for (const s of res.sources) {
        if (!s) continue;
        const entry = typeof s === 'string' ? { shard_key: item.key, url: s } : { shard_key: item.key, ...s };
        const dedup = `${item.key}::${entry.url || JSON.stringify(entry)}`;
        if (!seenSources.has(dedup)) {
          seenSources.add(dedup);
          sources.push(entry);
        }
      }
    }

    const parsedVal = parseShardValueJson(res.data?.value_json);
    const shardOptions = {};
    if (exportName) shardOptions.exportName = exportName;
    if (mode) shardOptions.mode = mode;

    const tSh0 = performance.now();
    await eng.txShard(effectiveTxId, {
      target: normTarget,
      shardKey: item.key,
      value: parsedVal,
      options: shardOptions,
      check: false,
    });
    const dt = (performance.now() - tSh0) / 1000;
    return { key: item.key, value: parsedVal, dt };
  });

  const shards = {};
  for (const out of workerOuts) {
    toolTimeS += out.dt;
    shards[out.key] = out.value;
  }

  const tChk0 = performance.now();
  const checkRes = await eng.txPut(effectiveTxId, {}, true);
  const txSnap = await eng.txGet(effectiveTxId);
  toolTimeS += (performance.now() - tChk0) / 1000;

  const assembledContent =
    txSnap?.overlay?.[normTarget] ?? txSnap?.overlay?.[targetPath] ?? null;

  let finalRes = checkRes;
  if (checkRes.ok) {
    const tFin0 = performance.now();
    if (apply) {
      onLog(`[map] Promoting verified sharded target ${normTarget} to working tree...`);
      finalRes = await eng.applyVerified(
        {},
        {
          txId: effectiveTxId,
          verifyUrls: Boolean(verifyUrls),
          allowDirty: Boolean(allowDirty),
        }
      );
    } else if (verifyUrls) {
      onLog(`[map] Verifying staging & HTTP URL liveness for ${normTarget}...`);
      finalRes = await eng.verifyInStaging(txSnap.overlay || {}, {
        verifyUrls: true,
      });
    }
    toolTimeS += (performance.now() - tFin0) / 1000;
  }

  const wallS = Math.round(performance.now() - t0) / 1000;
  const rawTotal =
    telemetry.uncached_input_tokens + telemetry.cache_read_tokens + telemetry.output_tokens;
  const weightedEst =
    Math.round(
      (telemetry.uncached_input_tokens * 1.0 +
        telemetry.cache_read_tokens * 0.1 +
        telemetry.output_tokens * 5.0) *
        10
    ) / 10;

  return {
    ok: Boolean(finalRes.ok),
    repo: absRepo,
    tx_id: effectiveTxId,
    target: normTarget,
    shard_count: normalizedItems.length,
    shards,
    applied: Boolean(apply && finalRes.ok),
    applied_files: apply && finalRes.ok ? finalRes.applied_files || [normTarget] : [],
    assembled_content: assembledContent,
    overlay_errors: finalRes.overlay_errors || checkRes.overlay_errors || [],
    downstream_errors: finalRes.downstream_errors || checkRes.downstream_errors || [],
    broken_urls: finalRes.broken_urls || [],
    ...(finalRes.error_code ? { error_code: finalRes.error_code } : {}),
    ...(finalRes.error ? { error: finalRes.error } : {}),
    sources,
    wall_s: wallS,
    engine_tool_s: Math.round(toolTimeS * 1000) / 1000,
    telemetry: {
      ...telemetry,
      raw_total_tokens: rawTotal,
      price_weighted_tokens_estimate: weightedEst,
    },
  };
}
