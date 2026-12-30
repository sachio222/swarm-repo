import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RepoEngine, buildFailureFocusedSnippet, extractStructuredTestFailures, extractVitestScriptConfig, findEnclosingWorkspaceRoot } from '../src/engine.mjs';
import { initRepository } from '../src/init.mjs';

test('swarm-repo v1.7.5 cross-OS Air-Traffic Control Tower, RAM txRollback, surgical shard-replaying WAL undo, direct-overlay tx auto-open, leaf failure attribution, COW stage-build, sub-file keyed sharding, zero-config browser ES modules, Python 3 AST waves, WAL apply, and undo', async (t) => {
  const parsed = extractVitestScriptConfig({
    scripts: { test: 'vitest run --project node --project browser' },
  });
  assert.deepEqual(parsed.projects, ['node', 'browser']);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-repo-ci-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1. Subproject TS + enclosing ../supabase workspace + sub-file keyed shard auto-merge
  const v2 = path.join(tmp, 'v2');
  const web = path.join(v2, 'web');
  fs.mkdirSync(path.join(v2, 'supabase/functions/billing'), { recursive: true });
  fs.mkdirSync(path.join(web, 'src'), { recursive: true });
  fs.mkdirSync(path.join(web, 'tests'), { recursive: true });

  fs.writeFileSync(
    path.join(v2, 'supabase/functions/billing/index.ts'),
    "export const GUARANTEE = '30-day full refund';\n"
  );
  fs.writeFileSync(
    path.join(web, 'package.json'),
    JSON.stringify({ name: 'ci-app', type: 'module', private: true }, null, 2)
  );
  fs.writeFileSync(
    path.join(web, 'tsconfig.json'),
    JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'Bundler',
          strict: true,
          noEmit: true,
        },
      },
      null,
      2
    )
  );
  fs.writeFileSync(path.join(web, 'src/math.ts'), 'export function add(a: number, b: number): number { return a + b; }\n');
  fs.writeFileSync(path.join(web, 'src/urls.ts'), 'export const AREA_URLS: Record<string, string> = { FL: "https://myfwc.com" };\n');
  fs.writeFileSync(
    path.join(web, 'tests/math.test.ts'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport fs from 'node:fs';\nimport { fileURLToPath } from 'node:url';\nimport { add } from '../src/math.ts';\nimport { AREA_URLS } from '../src/urls.ts';\ntest('adds, merges shards, and reads sibling ../../supabase', () => {\n  assert.equal(add(2, 3), 5);\n  assert.equal(AREA_URLS.GA, 'https://georgiawildlife.com');\n  assert.equal(AREA_URLS.SC, 'https://dnr.sc.gov');\n  const billing = fs.readFileSync(fileURLToPath(new URL('../../supabase/functions/billing/index.ts', import.meta.url)), 'utf8');\n  assert.match(billing, /30-day full refund/);\n});\n"
  );

  spawnSync('git', ['init'], { cwd: tmp });
  spawnSync('git', ['config', 'user.email', 'ci@example.com'], { cwd: tmp });
  spawnSync('git', ['config', 'user.name', 'CI'], { cwd: tmp });
  spawnSync('git', ['add', '.'], { cwd: tmp });
  spawnSync('git', ['commit', '-m', 'init'], { cwd: tmp });

  const eng = new RepoEngine(web);
  assert.equal(findEnclosingWorkspaceRoot(web), fs.realpathSync(tmp));

  await eng.txShard('tx-a', { target: 'src/urls.ts', shardKey: 'GA', value: 'https://georgiawildlife.com', check: false });
  await eng.txShard('tx-b', { target: 'src/urls.ts', shardKey: 'SC', value: 'https://dnr.sc.gov', check: false });
  const comp = await eng.txCompose(['tx-a', 'tx-b']);
  assert.equal(comp.can_auto_merge_all, true);

  const initRes = await initRepository(web, { portable: true });
  assert.equal(initRes.ok, true);
  assert.ok(fs.existsSync(path.join(web, '.agents/skills/swarm-repo/SKILL.md')));

  const applied = await eng.applyVerified(
    {
      ...comp.disjoint_overlay,
      'src/math.ts':
        'export function add(a: number, b: number): number { return a + b; }\nexport function mul(a: number, b: number): number { return a * b; }\n',
    },
    { allowDirty: true }
  );
  assert.equal(applied.ok, true, JSON.stringify(applied, null, 2));
  assert.ok(fs.readFileSync(path.join(web, 'src/math.ts'), 'utf8').includes('mul'));
  assert.ok(fs.readFileSync(path.join(web, 'src/urls.ts'), 'utf8').includes('georgiawildlife.com'));

  const undone = await eng.undo();
  assert.equal(undone.ok, true);
  assert.equal(fs.readFileSync(path.join(web, 'src/math.ts'), 'utf8').includes('mul'), false);

  // 2. Zero-config browser ES module folder (no package.json / jsconfig.json)
  const vanillaDir = path.join(tmp, 'vanilla-web');
  fs.mkdirSync(vanillaDir, { recursive: true });
  fs.writeFileSync(path.join(vanillaDir, 'index.html'), '<script type="module" src="./app.js"></script>\n');
  fs.writeFileSync(path.join(vanillaDir, 'api.js'), 'export const ping = () => "ok";\n');
  fs.writeFileSync(path.join(vanillaDir, 'app.js'), 'import { ping } from "./api.js";\nexport const run = () => ping();\n');
  const vEng = new RepoEngine(vanillaDir);
  const vDoc = await vEng.doctor();
  assert.equal(vDoc.ok, true);
  assert.equal(vDoc.stack.framework, 'vanilla-esm');

  // 3. Air-Traffic Control Tower multi-window claim & owner lease guard (v1.7.1)
  const claimA = await eng.txClaim('win-a', {
    files: ['src/math.ts'],
    owner: 'antigravity-1001-a1b2',
    intent: 'Refactor math module',
  });
  assert.equal(claimA.ok, true);
  const claimConflict = await eng.txClaim('win-b', {
    files: ['src/math.ts'],
    owner: 'claude-code-2002-c3d4',
    intent: 'Overlapping math edit',
  });
  assert.equal(claimConflict.ok, false);
  assert.equal(claimConflict.error_code, 'SWARM_E_CLAIM_CONFLICT');
  const ownerHijack = await eng.txPut(
    'win-a',
    { 'src/math.ts': 'export const x = 1;\n' },
    true,
    { owner: 'claude-code-2002-c3d4' }
  );
  assert.equal(ownerHijack.ok, false);
  assert.equal(ownerHijack.error_code, 'SWARM_E_TX_OWNER_MISMATCH');
  await eng.txClear(null, { forceAll: true });

  // 4. v1.7.3: Direct applyVerified on unopened txId + peer-window claim block + leaf TAP failure parser
  const claimA2 = await eng.txClaim('win-a2', {
    files: ['src/math.ts'],
    owner: 'antigravity-1001-a1b2',
    intent: 'Hold math.ts in Window A',
  });
  assert.equal(claimA2.ok, true);
  const blockedDirect = await eng.applyVerified(
    { 'src/math.ts': 'export const OVERWRITE = 1;\n' },
    { txId: 'unclaimed-win-b', owner: 'claude-code-2002-c3d4', selective: true, allowDirty: true }
  );
  assert.equal(blockedDirect.ok, false);
  assert.equal(blockedDirect.error_code, 'SWARM_E_CLAIM_CONFLICT');

  const directPromote = await eng.applyVerified(
    {
      ...comp.disjoint_overlay,
      'src/direct_v173.ts': 'export const DIRECT_V173 = 173;\n',
    },
    { txId: 'unopened-ci-tx', owner: 'claude-code-2002-c3d4', selective: true, allowDirty: true }
  );
  assert.equal(directPromote.ok, true, JSON.stringify(directPromote));
  assert.equal(fs.existsSync(path.join(web, 'src/direct_v173.ts')), true);

  const sampleTap = [
    'TAP version 13',
    '# Subtest: harvest deadline 15-day badge',
    'not ok 1 - harvest deadline 15-day badge',
    '  ---',
    '  duration_ms: 4.1',
    "  location: '/repo/tests/edition.test.mjs:17:1'",
    "  failureType: 'testCodeFailure'",
    "  error: |-",
    '    Expected HTML (' + 'x'.repeat(3600) + ') to match /Within 15 days/',
    '  ...',
    ...Array.from({ length: 10 }, (_, idx) => `# Subtest: ok check #${idx + 2}\nok ${idx + 2} - ok check #${idx + 2}`),
    '1..11',
  ].join('\n');
  const parsedFailures = extractStructuredTestFailures(sampleTap, ['tests/edition.test.mjs']);
  assert.equal(parsedFailures.length, 1);
  assert.equal(parsedFailures[0].test_name, 'harvest deadline 15-day badge');
  assert.equal(parsedFailures[0].test_file, 'tests/edition.test.mjs');
  assert.equal(parsedFailures[0].line, 17);
  const focused = buildFailureFocusedSnippet(sampleTap, 8000);
  assert.match(focused, /not ok 1 - harvest deadline 15-day badge/);
  await eng.txClear(null, { forceAll: true });

  // 5. v1.7.4: Mid-flight RAM checkpoint rollback + out-of-order surgical WAL undo --tx
  await eng.txPut('ram-wave', { 'src/good_step.ts': 'export const GOOD = 1;\n' }, true);
  const badStep = await eng.txPut('ram-wave', { 'src/bad_step.ts': 'export const BAD: number = "oops";\n' }, true);
  assert.equal(badStep.overlay_errors.length, 1);
  const rbRes = await eng.txRollback('ram-wave', { steps: 1 });
  assert.equal(rbRes.restored_from_version, 1, JSON.stringify(rbRes));
  assert.deepEqual(rbRes.overlay_errors, []);
  assert.equal(rbRes.tx_files.includes('src/bad_step.ts'), false);
  assert.equal(rbRes.tx_files.includes('src/good_step.ts'), true);
  await eng.txClear('ram-wave', { forceAll: true });

  await eng.txShard('agent-1', { target: 'src/urls.ts', shardKey: 'NC', value: 'https://ncwildlife.org', check: false });
  await eng.txShard('agent-2', { target: 'src/urls.ts', shardKey: 'TN', value: 'https://tn.gov/twra', check: false });
  const app1 = await eng.applyVerified({}, { txId: 'agent-1', selective: true, allowDirty: true });
  assert.equal(app1.ok, true, JSON.stringify(app1));
  const app2 = await eng.applyVerified({}, { txId: 'agent-2', selective: true, allowDirty: true });
  assert.equal(app2.ok, true, JSON.stringify(app2));

  const surgicalUndo1 = await eng.undo({ txId: 'agent-1' });
  assert.equal(surgicalUndo1.ok, true, JSON.stringify(surgicalUndo1));
  const urlsAfterUndo1 = fs.readFileSync(path.join(web, 'src/urls.ts'), 'utf8');
  assert.equal(urlsAfterUndo1.includes('ncwildlife.org'), false);
  assert.equal(urlsAfterUndo1.includes('tn.gov/twra'), true);

  // 6. v1.7.5: --version, mixed Python+pnpm root, nested .git stop, ticket-slice bare filenames, and SWARM_E_TARGET_NOT_INDEXED
  const cliPath = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '../bin/swarm-repo.mjs');
  const verCli = spawnSync(process.execPath, [cliPath, '--version'], { encoding: 'utf8' });
  assert.equal(verCli.status, 0);
  assert.equal(verCli.stdout.trim(), '1.7.5');

  const mixedRoot = path.join(tmp, 'nexa-mixed');
  fs.mkdirSync(path.join(mixedRoot, '.git'), { recursive: true });
  fs.mkdirSync(path.join(mixedRoot, 'lib'), { recursive: true });
  fs.mkdirSync(path.join(mixedRoot, 'v2'), { recursive: true });
  fs.writeFileSync(path.join(mixedRoot, 'pnpm-workspace.yaml'), 'packages:\n  - "v2"\n');
  fs.writeFileSync(path.join(mixedRoot, 'package.json'), JSON.stringify({ name: 'nexa-mixed', private: true }, null, 2));
  fs.writeFileSync(path.join(mixedRoot, 'requirements.txt'), 'pytest>=8.0.0\n');
  fs.writeFileSync(path.join(mixedRoot, 'lib/cohorts.py'), 'def active_ids() -> list[str]:\n    return ["vip"]\n');
  fs.writeFileSync(path.join(mixedRoot, 'v2/package.json'), JSON.stringify({ name: 'v2', private: true }, null, 2));
  assert.equal(findEnclosingWorkspaceRoot(mixedRoot), fs.realpathSync(mixedRoot));
  assert.equal(findEnclosingWorkspaceRoot(path.join(mixedRoot, 'v2')), fs.realpathSync(mixedRoot));
  const mixedEng = new RepoEngine(mixedRoot);
  const mixedDoc = await mixedEng.doctor();
  assert.equal(mixedDoc.stack.adapter, 'python');

  const bareSlice = await eng.sliceForTicket('Update add in math.ts and urls.ts');
  assert.ok(bareSlice.selected_files.includes('src/math.ts'));
  assert.ok(bareSlice.selected_files.includes('src/urls.ts'));

  const unindexedSlice = await eng.sliceForTargets(['lib/nonexistent.py']);
  assert.equal(unindexedSlice.ok, false);
  assert.equal(unindexedSlice.error_code, 'SWARM_E_TARGET_NOT_INDEXED');
});
