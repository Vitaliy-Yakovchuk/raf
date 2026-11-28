import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadEventCatalog } from '../src/event-catalog.ts';
import { settleCommandState } from '../src/reminder-cli.ts';
import { openStateStore } from '../src/state-store.ts';

test('command settlement reads health delivery configuration without an unavailable warning', async t => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const store = openStateStore(':memory:');
  t.after(() => store.close());
  const warnings: string[] = [];
  t.mock.method(process, 'emitWarning', (warning: string | Error) => {
    warnings.push(String(warning));
  });

  const report = await settleCommandState({
    orchestratorRoot: root,
    store,
    catalog: loadEventCatalog(root),
    now: Date.now,
    nextReminderId: () => 'unused',
    deliver: async () => { throw new Error('No pending delivery expected'); },
  });

  assert.deepEqual(report.delivered, []);
  assert.deepEqual(warnings, []);
});
