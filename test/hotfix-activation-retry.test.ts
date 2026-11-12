import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { activateHotfix, verifyHotfixCandidate } from '../src/hotfix-activation.ts';
import { command, fixture, timeoutMs } from './hotfix-fixture.ts';

for (const mode of ['once', 'always', 'assertion'] as const) {
  test(`[hotfix-retry] ${mode}: configuration churn requires fresh gates, with at most three attempts`, { timeout: timeoutMs }, async t => {
    const f = await fixture(t, true);
    await f.startMain();
    const { workspace } = await f.candidate();
    const before = f.liveIdentity();
    const counter = join(f.root, 'regression-attempts');
    const configuration = join(f.root, 'conf', 'raf.json');
    const originalConfiguration = readFileSync(configuration, 'utf8');
    function assertUnpublished() {
      const writes = mode === 'always' ? 3 : mode === 'once' ? 1 : 0;
      const expectedDigest = createHash('sha256').update(originalConfiguration + '\n'.repeat(writes)).digest('hex');
      assert.deepEqual(f.liveIdentity(), { ...before, config: { ...before.config, 'raf.json': expectedDigest } });
    }
    const script = `
      const fs = require('node:fs');
      const counter = ${JSON.stringify(counter)};
      const attempt = fs.existsSync(counter) ? Number(fs.readFileSync(counter, 'utf8')) + 1 : 1;
      fs.writeFileSync(counter, String(attempt));
      if (${JSON.stringify(mode)} === 'always' || (${JSON.stringify(mode)} === 'once' && attempt === 1)) fs.appendFileSync(${JSON.stringify(configuration)}, '\\n');
      if (${JSON.stringify(mode)} === 'assertion') process.exitCode = 17;
    `;
    const verification = verifyHotfixCandidate(f.host, {
      workspace,
      regression: { executable: process.execPath, args: ['-e', script] },
      mainAddress: 'main',
      message: `retry-${mode}`,
    });
    if (mode === 'once') {
      const verified = await verification;
      assert.equal(readFileSync(counter, 'utf8'), '2');
      assert.ok(verified.gates.every(gate => gate.status === 'passed' && gate.fingerprint === verified.fingerprint));
      assertUnpublished();
      assert.equal((await activateHotfix(f.host, verified)).status, 'activated');
    } else {
      await assert.rejects(verification, mode === 'always' ? /Hotfix snapshot fingerprint changed/ : /regression failed/);
      assert.equal(readFileSync(counter, 'utf8'), mode === 'always' ? '3' : '1');
      assertUnpublished();
    }
  });
}

for (const mode of ['third-attempt-succeeds', 'budget-exhausted'] as const) {
  test(`[hotfix-retry] activation script repeats verify after a stale proof: ${mode}`, { timeout: timeoutMs }, async t => {
    const f = await fixture(t, true);
    await f.startMain();
    const { workspace } = await f.candidate();
    const counter = join(f.root, 'activation-attempts');
    const churn = join(f.root, 'continue-churn');
    const configuration = join(f.root, 'conf', 'raf.json');
    const script = `
      const fs = require('node:fs');
      const counter = ${JSON.stringify(counter)};
      const attempt = fs.existsSync(counter) ? Number(fs.readFileSync(counter, 'utf8')) + 1 : 1;
      fs.writeFileSync(counter, String(attempt));
      if ((${JSON.stringify(mode)} === 'third-attempt-succeeds' && attempt === 1) || fs.existsSync(${JSON.stringify(churn)})) fs.appendFileSync(${JSON.stringify(configuration)}, '\\n');
    `;
    const verified = await verifyHotfixCandidate(f.host, {
      workspace, regression: { executable: process.execPath, args: ['-e', script] },
      mainAddress: 'main', message: `activate-retry-${mode}`,
    });
    const before = f.liveIdentity();
    appendFileSync(configuration, '\n');
    if (mode === 'budget-exhausted') writeFileSync(churn, '1');
    const result = command(process.execPath, ['scripts/activate-hotfix.ts', f.root, f.home, verified.evidencePath], workspace.cwd, f.environment);
    assert.equal(readFileSync(counter, 'utf8'), '3', 'gates and publication share the three-attempt budget');
    if (mode === 'third-attempt-succeeds') {
      assert.equal(result.code, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).status, 'activated');
    } else {
      assert.equal(result.code, 1);
      assert.match(result.stderr, /Hotfix snapshot fingerprint changed/);
      const { config, ...live } = f.liveIdentity();
      const { config: previousConfig, ...previousLive } = before;
      assert.deepEqual(live, previousLive);
    }
  });
}
