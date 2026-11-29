import assert from 'node:assert/strict';
import test from 'node:test';
import { ACTOR, ETCHLY, START, canonical, createBugHarness, serverKey } from './bug-sync-fixture.ts';

for (const status of ['awaiting_verification', 'fixed', 'rejected']) {
  test(`expired own lease is reacquired before status ${status}`, async (t) => {
    const harness = createBugHarness(t);
    const key = canonical(ETCHLY, 'expired-own');
    harness.server.seedBug(ETCHLY, {
      rawId: 'expired-own', status: 'in_progress', claimedBy: ACTOR,
      claimToken: 'expired-own-token', claimExpiresAt: new Date(Date.parse(START) - 1000).toISOString(),
    });
    assert.equal((await harness.syncer.pullSection(ETCHLY.sectionId)).errorCode, null);
    const revision = harness.repo.findBug(key).revision;

    const result = await harness.writer.setStatus({ bugKey: key, status, reason: 'archived fix verified' });

    const writes = harness.server.mcpCallsOf('set_problem_status');
    assert.equal(writes.length, 2);
    assert.equal(writes[0]!.args.status, 'in_progress');
    assert.equal(writes[0]!.args.expected_revision, revision);
    assert.equal(writes[0]!.args.claimToken, undefined);
    assert.equal(writes[1]!.args.status, status);
    assert.equal(writes[1]!.args.expected_revision, revision + 1);
    assert.equal(writes[1]!.args.reason, 'archived fix verified');
    const token = writes[1]!.args.claimToken;
    assert.equal(typeof token, 'string');
    assert.notEqual(token, 'expired-own-token');
    assert.equal(result.status, status);
    assert.equal(result.revision, revision + 2);
    assert.equal(harness.repo.findBug(key).status, status);
    assert.equal(harness.server.state(serverKey(ETCHLY, 'expired-own')).claimedBy, null);
    assert.equal(JSON.stringify(result).includes(String(token)), false);
    assert.equal(JSON.stringify(harness.repo.findBug(key)).includes(String(token)), false);
  });
}
