import assert from 'node:assert/strict';
import { test } from 'node:test';
import { selectModel, type ModelCatalog, type RoutingSnapshot } from './model-routing-ca5852d.ts';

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
