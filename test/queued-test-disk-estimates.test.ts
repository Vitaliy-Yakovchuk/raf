import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { evaluateResourceAdmission } from '../src/resource-admission.ts';
import { resolveTestProfileResourceEstimate } from '../src/resource-estimates.ts';

const GiB = 1024 ** 3;
const registry = JSON.parse(readFileSync(new URL('../../conf/test-runs.json', import.meta.url), 'utf8'));
const measurement = { machineId: 'live-snapshot', loadAverage1m: 0, availableCores: 8,
  totalRamBytes: 48 * GiB, availableRamBytes: 40 * GiB, memoryPressure: 'normal' as const,
  fileSystems: [{ id: 'data-dev', totalBytes: 185687328 * 1024, availableBytes: 36049292 * 1024 }] };

for (const project of ['etchly', 'dash']) {
  for (const profileId of ['vitest-worker', 'vitest-endpoint-row-budgets-native']) {
    test(`${project}/${profileId} admits ordinary tests beside the active clone test at observed disk availability`, () => {
      const estimate = resolveTestProfileResourceEstimate({ testRuns: registry, project, profileId, fileSystemIds: ['data-dev'] });
      assert.equal(estimate.status, 'KNOWN');
      if (estimate.status !== 'KNOWN') return;
      const activeClone = { ramBytes: 2 * GiB, diskBytes: { 'data-dev': 10 * GiB } };
      const unusedReservations = [activeClone];
      for (let queued = 0; queued < 3; queued++) {
        const admission = evaluateResourceAdmission({ measurement, requested: estimate.reservation,
          requiredFileSystemIds: ['data-dev'], unusedReservations });
        assert.equal(admission.allowed.normal, true, `queued test ${queued + 1}: ${admission.reasons.join('; ')}`);
        assert.ok(admission.remaining!.diskBytes['data-dev'] >= measurement.fileSystems[0].totalBytes * 0.1);
        unusedReservations.push(estimate.reservation);
      }
      const exhausted = evaluateResourceAdmission({ measurement, requested: { ramBytes: 0, diskBytes: { 'data-dev': 30 * GiB } },
        requiredFileSystemIds: ['data-dev'], unusedReservations: [] });
      assert.equal(exhausted.allowed.normal, false, 'the existing disk floor still applies');
    });
  }
}

test('library boot clone keeps its larger disk estimate', () => {
  const project = registry.projects.etchly;
  const profile = project.profiles[project.groups['adopt-ub-mode-quality-gates/library-boot-contract'].profileId];
  assert.ok(profile.resourceEstimate.diskBytesPerFileSystem >= 10 * GiB);
});
