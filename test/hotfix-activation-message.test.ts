import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { command, fixture, timeoutMs } from './hotfix-fixture.ts';

test('candidate message smoke delivers with a busy live main composer', { timeout: timeoutMs }, async t => {
  const f = await fixture(t);
  const pane = join(f.root, 'main-pane.mjs');
  writeFileSync(pane, readFileSync(pane, 'utf8').replace("+readyMarker+'\\n$ '", "+readyMarker+'\\n$ owner draft'"));
  await f.startMain();
  const screen = command('tmux', ['-S', f.socket, 'capture-pane', '-p'], f.root, f.environment);
  assert.match(screen.stdout, /owner draft/, 'fixture must expose the busy composer');
  const before = f.liveIdentity();
  const verified = await f.verified();
  const gate = verified.gates.find(gate => gate.name === 'agent-message')!;
  assert.equal(gate.status, 'passed');
  const result = JSON.parse(readFileSync(gate.logPath, 'utf8'));
  const receipt = JSON.parse(result.stdout);
  assert.equal(receipt.accepted, true);
  assert.ok(receipt.receiptId);
  assert.deepEqual(f.liveIdentity(), before);
});
