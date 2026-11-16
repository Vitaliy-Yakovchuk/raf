import test from 'node:test';
import { recurringLiveScenario } from './recurring-reminder-live-fixture.ts';

test('recurring live: native refusal preserves deadline and removal survives restart', async t => {
  await recurringLiveScenario(t, 'refusal');
});
