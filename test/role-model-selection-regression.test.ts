import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readConfiguration } from '../src/production-entry.ts';
import { compileCatalog } from '../src/catalog.ts';
import { selectModel, type ModelCatalog, type RoutingSnapshot } from '../src/model-routing.ts';

for (const role of ['implement', 'spec', 'test-scaffold']) {
  for (const capacity of ['available', 'disabled', 'exhausted'] as const) {
    test(`${role}: enabled Claude cannot replace ${capacity} role-bound capacity with its default model`, () => {
      const catalog: ModelCatalog = {
        version: 1,
        runners: [{ id: 'claude', initialEnabled: true }, { id: 'codex', initialEnabled: true }],
        models: [
          { id: 'claude-fable', runner: 'claude', enabled: false, version: '1', effort: 'high', complexity: 'decision' },
          { id: 'claude-opus', runner: 'claude', enabled: true, version: '1', effort: 'high', complexity: 'decision' },
          { id: 'allowed-model', runner: 'codex', enabled: capacity !== 'disabled', version: '1', effort: 'medium', complexity: 'decision' },
        ],
        routing: {
          complexityOrder: ['decision'], taskClassification: {},
          runnerPreferences: [{ complexity: 'decision', runners: ['claude', 'codex'] }],
          modelTransitions: [], roleModelBindings: { [role]: ['allowed-model'] },
        },
      };
      const snapshot: RoutingSnapshot = {
        runnerEnabled: { claude: true, codex: true }, cliAvailable: { claude: true, codex: true },
        quotas: [{ runner: 'codex', pool: 'allowed-model', status: capacity === 'exhausted' ? 'exhausted' : 'available' }],
      };
      const result = selectModel(catalog, snapshot, { role, complexity: 'decision' });
      if (capacity === 'available') {
        assert.equal(result.status, 'selected');
        if (result.status !== 'selected') return;
        assert.equal(result.runner, 'codex');
        assert.equal(result.model, 'allowed-model');
        assert.equal(result.effort, 'medium');
      } else {
        assert.equal(result.status, 'waiting');
        if (result.status !== 'waiting') return;
        assert.equal(result.code, 'NO_SUITABLE_CAPACITY');
        assert.match(result.reason, /No suitable capacity/);
      }
      catalog.routing.roleModelBindings[role] = ['claude-fable'];
      assert.equal(selectModel(catalog, snapshot, { role, complexity: 'decision' }).status, 'waiting');
    });
  }
}

test('production selection rereads disabled models and role bindings instead of a stale compiled catalog', t => {
  const root = mkdtempSync(join(tmpdir(), 'raf-model-refresh-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'conf'));
  const read = (name: string) => JSON.parse(readFileSync(new URL(`../../conf/${name}`, import.meta.url), 'utf8'));
  const current: ModelCatalog = read('models.json');
  const stale = structuredClone(current);
  stale.models.find(model => model.id === 'claude-fable')!.enabled = true;
  stale.routing.roleModelBindings = {};
  const constants = read('raf-constants.json');
  const compiled = compileCatalog(constants, stale, constants.commands.map((command: { path: string[] }) => command.path.join(' ')), read('projects.json'));
  writeFileSync(join(root, 'conf/raf.json'), JSON.stringify(read('raf.json')));
  writeFileSync(join(root, 'conf/models.json'), JSON.stringify(stale));
  const snapshot: RoutingSnapshot = {
    runnerEnabled: Object.fromEntries(current.runners.map(runner => [runner.id, true])),
    cliAvailable: Object.fromEntries(current.runners.map(runner => [runner.id, true])), quotas: [],
  };
  const request = { role: 'implement', complexity: 'decision' };
  const before = selectModel(readConfiguration(root, compiled).models, snapshot, request);
  assert.equal(before.status, 'selected');
  if (before.status === 'selected') assert.equal(before.model, 'claude-fable');
  writeFileSync(join(root, 'conf/models.json'), JSON.stringify(current));
  const loaded = readConfiguration(root, compiled).models;
  for (const role of ['implement', 'spec', 'test-scaffold']) {
    const selected = selectModel(loaded, snapshot, { role, complexity: 'decision' });
    assert.equal(selected.status, 'selected');
    if (selected.status !== 'selected') continue;
    assert.ok(current.routing.roleModelBindings[role].includes(selected.model));
    assert.equal(selected.runner, 'codex');
  }
  assert.deepEqual(loaded, current);
});
