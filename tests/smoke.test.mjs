import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RepoEngine, extractVitestScriptConfig, findEnclosingWorkspaceRoot } from '../src/engine.mjs';
import { initRepository } from '../src/init.mjs';

test('swarm-repo v1.6.8 cross-OS daemon, enclosing ../supabase workspace staging, Vitest --project extraction, WAL apply, and undo', async (t) => {
  const parsed = extractVitestScriptConfig({
    scripts: { test: 'vitest run --project node --project browser' },
  });
  assert.deepEqual(parsed.projects, ['node', 'browser']);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-repo-ci-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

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
  fs.writeFileSync(
    path.join(web, 'tests/math.test.ts'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport fs from 'node:fs';\nimport { fileURLToPath } from 'node:url';\nimport { add } from '../src/math.ts';\ntest('adds and reads sibling ../../supabase in virtual workspace staging', () => {\n  assert.equal(add(2, 3), 5);\n  const billing = fs.readFileSync(fileURLToPath(new URL('../../supabase/functions/billing/index.ts', import.meta.url)), 'utf8');\n  assert.match(billing, /30-day full refund/);\n});\n"
  );

  spawnSync('git', ['init'], { cwd: tmp });
  spawnSync('git', ['config', 'user.email', 'ci@example.com'], { cwd: tmp });
  spawnSync('git', ['config', 'user.name', 'CI'], { cwd: tmp });
  spawnSync('git', ['add', '.'], { cwd: tmp });
  spawnSync('git', ['commit', '-m', 'init'], { cwd: tmp });

  const eng = new RepoEngine(web);
  assert.equal(findEnclosingWorkspaceRoot(web), fs.realpathSync(tmp));
  assert.equal(eng.resolveTestTimeoutMs('vitest'), 300_000);

  const doc = await eng.doctor({ smoke: true });
  assert.equal(doc.ok, true, JSON.stringify(doc, null, 2));
  assert.equal(doc.checks.find((c) => c.check === 'runner_smoke')?.ok, true);

  const initRes = await initRepository(web, { portable: true });
  assert.equal(initRes.ok, true);
  assert.ok(fs.existsSync(path.join(web, '.agents/skills/swarm-repo/SKILL.md')));

  const applied = await eng.applyVerified(
    {
      'src/math.ts':
        'export function add(a: number, b: number): number { return a + b; }\nexport function mul(a: number, b: number): number { return a * b; }\n',
    },
    { allowDirty: true }
  );
  assert.equal(applied.ok, true, JSON.stringify(applied, null, 2));
  assert.ok(fs.readFileSync(path.join(web, 'src/math.ts'), 'utf8').includes('mul'));

  const undone = await eng.undo();
  assert.equal(undone.ok, true);
  assert.equal(fs.readFileSync(path.join(web, 'src/math.ts'), 'utf8').includes('mul'), false);
});
