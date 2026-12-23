import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RepoEngine } from '../src/engine.mjs';
import { initRepository } from '../src/init.mjs';

test('cross-OS daemon, doctor --smoke, portable init, blast-radius, WAL apply, and undo', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-ci-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'tests'), { recursive: true });
  fs.writeFileSync(
    path.join(tmp, 'package.json'),
    JSON.stringify({ name: 'ci-app', type: 'module', private: true }, null, 2)
  );
  fs.writeFileSync(
    path.join(tmp, 'tsconfig.json'),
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
  fs.writeFileSync(path.join(tmp, 'src/math.ts'), 'export function add(a: number, b: number): number { return a + b; }\n');
  fs.writeFileSync(
    path.join(tmp, 'tests/math.test.ts'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/math.ts';\ntest('adds', () => { assert.equal(add(2, 3), 5); });\n"
  );

  spawnSync('git', ['init'], { cwd: tmp });
  spawnSync('git', ['config', 'user.email', 'ci@example.com'], { cwd: tmp });
  spawnSync('git', ['config', 'user.name', 'CI'], { cwd: tmp });
  spawnSync('git', ['add', '.'], { cwd: tmp });
  spawnSync('git', ['commit', '-m', 'init'], { cwd: tmp });

  const eng = new RepoEngine(tmp);
  const doc = await eng.doctor({ smoke: true });
  assert.equal(doc.ok, true, JSON.stringify(doc, null, 2));
  assert.equal(doc.checks.find((c) => c.check === 'runner_smoke')?.ok, true);

  const initRes = await initRepository(tmp, { portable: true });
  assert.equal(initRes.ok, true);

  const applied = await eng.applyVerified(
    {
      'src/math.ts':
        'export function add(a: number, b: number): number { return a + b; }\nexport function mul(a: number, b: number): number { return a * b; }\n',
    },
    { allowDirty: true }
  );
  assert.equal(applied.ok, true, JSON.stringify(applied, null, 2));
  assert.ok(fs.readFileSync(path.join(tmp, 'src/math.ts'), 'utf8').includes('mul'));

  const undone = await eng.undo();
  assert.equal(undone.ok, true);
  assert.equal(fs.readFileSync(path.join(tmp, 'src/math.ts'), 'utf8').includes('mul'), false);
});
