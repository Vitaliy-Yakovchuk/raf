import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { RunnerEvent } from '../src/test-runs.ts';

test('node reporter uses the same identity for discovery and completion of imported subtests', () => {
  const cwd = fileURLToPath(new URL('../', import.meta.url));
  const file = 'test/fixtures/test-run-nested-identity/entry.mjs';
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const child = spawnSync(process.execPath, ['scripts/test-run-node.ts', file], { cwd, env, encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);

  const events: RunnerEvent[] = child.stdout.trim().split('\n').map(line => JSON.parse(line));
  const discovered = events.filter(event => event.kind === 'discovered');
  const passed = events.filter(event => event.kind === 'passed');
  assert.deepEqual(discovered.map(event => event.test), passed.map(event => event.test).reverse());

  const root = { file, name: 'root' };
  const branch = { file, name: 'root branch' };
  const leaf = { file, name: 'root branch leaf' };
  assert.deepEqual(discovered, [
    { kind: 'discovered', test: root },
    { kind: 'discovered', test: branch, parent: root },
    { kind: 'discovered', test: leaf, parent: branch },
  ]);
});
