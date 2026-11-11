import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

for (const [entry, deferred] of [
  ['app-runtime.ts', ['task-context.ts']],
  ['production-runtime.ts', ['codex-sandbox.ts', 'codex-raf-command-access.ts', 'sandbox-test-run.ts', 'test-run-cli.ts', 'test-run-quality.ts']],
] as const) {
  test(`${entry} defers modules belonging to later launch stages`, () => {
    const script = `
      import { registerHooks } from 'node:module';
      const loaded = [];
      registerHooks({ load(url, context, next) {
        loaded.push(url.split('/').pop());
        return next(url, context);
      } });
      await import(${JSON.stringify(new URL(`../src/${entry}`, import.meta.url).href)});
      console.log(JSON.stringify(loaded));
    `;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const loaded: string[] = JSON.parse(result.stdout);
    for (const module of deferred) assert.ok(!loaded.includes(module), `${module} was eagerly loaded by ${entry}`);
  });
}
