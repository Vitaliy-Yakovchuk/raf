import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as flush } from 'node:timers/promises';
import { openStateStore } from '../src/state-store.ts';
import { runtimeHealthSummary, scheduleWorkerHealthSummary } from '../src/health-summary-runtime.ts';

for (const overdue of [false, true]) {
  test(`worker records hourly summaries while delivery is pending (overdue=${overdue})`, async t => {
    const epoch = Date.UTC(2026, 10, 15);
    const hour = 3600000;
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: epoch });
    const root = mkdtempSync(join(tmpdir(), 'raf-hourly-summary-'));
    mkdirSync(join(root, 'conf'));
    const settings = JSON.parse(readFileSync(new URL('../../conf/raf.json', import.meta.url), 'utf8'));
    settings.health.summaryIntervalMs = hour;
    writeFileSync(join(root, 'conf/raf.json'), JSON.stringify(settings));
    const store = openStateStore(join(root, 'state.sqlite'));
    store.healthSummary.readState();
    if (overdue) t.mock.timers.tick(hour * 4);
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    let deliveries = 0;
    const stop = scheduleWorkerHealthSummary(store, root, () => runtimeHealthSummary(store, root, async () => {
      deliveries++;
      await pending;
    }).settle());
    t.after(async () => { release(); await stop(); store.close(); rmSync(root, { recursive: true, force: true }); });
    await flush();
    if (overdue) {
      assert.equal(store.healthSummary.readState().boundary, new Date(epoch + hour * 4).toISOString());
    }
    for (let index = 1; index <= 3; index++) {
      t.mock.timers.tick(hour);
      await flush();
      const state = store.healthSummary.readState();
      assert.equal(state.boundary, new Date(epoch + hour * (index + (overdue ? 4 : 0))).toISOString());
      assert.equal(state.lastSummary?.event.delayed, false);
    }
    assert.equal(deliveries, 1, 'a pending delivery is not started again');
    release();
    await flush();
    t.mock.timers.tick(hour);
    await flush();
    assert.equal(deliveries, 2, 'completed delivery allows the next settlement');
    await stop();
    const boundary = store.healthSummary.readState().boundary;
    t.mock.timers.tick(hour);
    await flush();
    assert.equal(store.healthSummary.readState().boundary, boundary, 'shutdown cancels the next summary');
  });
}
