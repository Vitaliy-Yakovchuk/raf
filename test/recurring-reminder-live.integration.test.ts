import test from 'node:test';
import { recurringLiveScenario } from './recurring-reminder-live-fixture.ts';

test('recurring live: service delivers without commands after author exit, refuses unavailable UI, restarts and supports CRUD', async t => {
  await t.test('schedule and restart', async scenario => {
    await recurringLiveScenario(scenario, 'schedule');
  });
  await t.test('refusal and remove', async scenario => {
    await recurringLiveScenario(scenario, 'refusal');
  });
});
