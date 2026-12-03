import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compileCatalog } from '../src/catalog.ts';
import { execute } from '../src/cli.ts';
import { productionBindings } from '../src/production-bindings.ts';
import { readFileSync } from 'node:fs';
import { selectModel, listModelAvailability } from '../src/model-routing.ts';
import { parseQuotaScreen, validateQuotaProtocol, routingQuotaEntries } from '../src/quota-screens.ts';
import * as collection from '../src/quota-collection.ts';

const config = (name: string) => JSON.parse(readFileSync(new URL('../../conf/' + name, import.meta.url), 'utf8'));
const catalog = config('models.json');
const fable = 'claude-fable';
const enabled = { ...catalog, models: catalog.models.map((model: any) => ({ ...model, enabled: true })) };
const snapshot = { runnerEnabled: { claude: true, codex: true }, cliAvailable: { claude: true, codex: true }, quotas: [] };
const request = { complexity: 'decision', model: fable };
const protocol = validateQuotaProtocol(config('raf.json').runnerProtocols.find((row: any) => row.runner === 'claude'));
const now = '2026-12-03T10:00:00.000Z';
const usage = '$ /usage\nCurrent week (all models)\n0% used\nCurrent week (Fable)\n0% used\nResets Dec 10, 3pm (UTC)';
const source = { runner: 'claude', command: '/usage' };
const observe = (text: string) => parseQuotaScreen(protocol, { text, observedAt: now, version: protocol.version, truncated: false });

test('explicit model keeps catalog effort and overrides priority', () => {
  const result = selectModel(enabled, snapshot, request);
  assert.equal(result.model, fable);
  assert.equal(result.runner, 'claude');
  assert.equal(result.effort, enabled.models.find((m: any) => m.id === fable).effort);
  assert.notEqual(selectModel(enabled, snapshot, { complexity: 'decision' }).model, fable);
});

test('missing, disabled, exhausted or insufficient explicit model lists suitable alternatives', () => {
  for (const [policy, state, model] of [
    [enabled, snapshot, 'absent'],
    [enabled, { ...snapshot, runnerEnabled: { ...snapshot.runnerEnabled, claude: false } }, fable],
    [enabled, { ...snapshot, quotas: [{ runner: 'claude', pool: fable, status: 'exhausted' }] }, fable],
    [{ ...enabled, models: enabled.models.map((m: any) => m.id === fable ? { ...m, complexity: 'mechanical' } : m) }, snapshot, fable],
  ]) {
    const result = selectModel(policy, state, { ...request, model });
    assert.equal(result.status, 'waiting');
    assert.ok(result.availableModels.length);
    assert.ok(!result.availableModels.includes(model));
  }
});

test('weekly rollover and use-by are independent from the manual reset inventory', () => {
  for (const [line, count, replenishesAt] of [
    ['', 'unknown', 'unknown'],
    ['2 Fable resets left · use by Dec 5', 2, 'unknown'],
    ['0 Fable resets left\nNext Fable reset available Dec 8, 3pm (UTC)', 0, '2026-12-08T15:00:00.000Z'],
  ]) {
    const observed = observe(usage + '\n' + line);
    const resets = { available: count, replenishesAt, source };
    assert.deepEqual(observed.modelResets[fable], resets);
    for (const current of [true, false]) {
      const quotas = routingQuotaEntries([protocol], [{ runner: 'claude', snapshot: observed, current, reason: current ? 'fresh' : 'stale' }], enabled.models, now);
      const row = listModelAvailability(enabled, { ...snapshot, quotas }).find(m => m.model === fable);
      assert.deepEqual(row.resets, current ? resets : { ...resets, available: 'unknown', replenishesAt: 'unknown' });
    }
  }
});

function dialog(response: string, confirmation?: string) {
  let screen = protocol.markers.ready[0];
  const sent: string[] = [];
  let elapsed = Date.parse(now);
  let closed = false;
  const dependencies = {
    now: () => new Date(elapsed).toISOString(),
    wait: async (ms: number) => { elapsed += ms; },
    transport: {
      openOwned: async () => ({ ownershipToken: 'test' }),
      captureOwned: async () => ({ text: screen, exited: false, observedAt: now, truncated: false, version: protocol.version }),
      sendTextOwned: async (_handle: unknown, text: string) => { sent.push(text); screen = '$ ' + text; },
      sendKeysOwned: async (_handle: unknown, keys: string[]) => { sent.push(keys.join(' ')); screen = sent.length === 2 ? response : confirmation ?? ''; },
      cleanupOwned: async () => { closed = true; },
    },
  };
  return { apply: () => collection.applyModelReset(protocol, fable, dependencies), sent, closed: () => closed };
}

test('reset confirms the requested kind once and requires the CLI acknowledgement', async () => {
  const prompt = 'Use a Fable reset?\n2 Fable resets left · use by Dec 5\n❯ 1. Yes, use my Fable reset\n  2. No, keep it';
  const ok = dialog(prompt, 'Fable reset used · what Fable used is back in your weekly limit · 1 Fable reset left');
  assert.equal((await ok.apply()).resets.available, 1);
  assert.deepEqual(ok.sent, ['/limit-reset fable', 'Enter', 'Enter']);
  assert.ok(ok.closed());
  const ambiguous = dialog(prompt, "Couldn’t confirm the reset");
  await assert.rejects(ambiguous.apply());
  assert.equal(ambiguous.sent.length, 3);
  assert.ok(ambiguous.closed());
  for (const reply of ["A 5-hour limit reset isn't available right now.", 'Use a 5-hour reset?\n❯ Yes, use my 5-hour reset', 'Use a Fable reset?\n❯ Yes, use my full reset', 'Fable reset used']) {
    const refused = dialog(reply);
    await assert.rejects(refused.apply());
    assert.deepEqual(refused.sent, ['/limit-reset fable', 'Enter']);
    assert.ok(refused.closed());
  }
});

test('public catalog dispatches explicit and absent model IDs to selection and requires a reset model', async () => {
  const commands = compileCatalog(config('raf-constants.json'), catalog, productionBindings().map(row => row.path.join(' ')), config('projects.json'));
  const handlers = { 'agent run': (params: Record<string, unknown>) => params, 'runner reset': (params: Record<string, unknown>) => params };
  const args = ['agent', 'run', '--id', 'test-model', '--type', 'implement', '--project', 'raf', '--phase', 'implement', '--complexity', 'decision', '--tasks', 'change:1'];
  for (const id of [fable, 'absent']) {
    const run = await execute([...args, '--model', id], commands, handlers);
    assert.equal(run.exitCode, 0, run.stderr);
    assert.equal(JSON.parse(run.stdout).model, id);
  }
  assert.equal((await execute(['runner', 'reset', '--model', fable], commands, handlers)).exitCode, 0);
  assert.notEqual((await execute(['runner', 'reset'], commands, handlers)).exitCode, 0);
});
