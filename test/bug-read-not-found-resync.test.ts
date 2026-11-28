import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BugWriteError } from '../src/bug-sync.ts';
import { canonical, createBugHarness, ETCHLY, RAMUS } from './bug-sync-fixture.ts';

for (const operation of ['status', 'comment'] as const) {
  test(`a ${operation} read refusal schedules a durable resync even without a deletion event`, async (t) => {
    const h = createBugHarness(t, { sections: [ETCHLY, RAMUS] });
    const gone = h.server.seedBug(ETCHLY, { rawId: 'gone', source: 'automatic' });
    h.server.seedBug(ETCHLY, { rawId: 'survivor' });
    h.server.seedBug(RAMUS, { rawId: 'other-section' });
    await h.syncer.pullSection(ETCHLY.sectionId);
    await h.syncer.pullSection(RAMUS.sectionId);
    const otherState = h.repo.syncState(RAMUS.sectionId);
    const key = canonical(ETCHLY, 'gone');
    const before = h.repo.findBug(key);
    h.server.eraseBug(gone);

    const write = operation === 'status'
      ? h.writer.setStatus({ bugKey: key, status: 'in_progress' })
      : h.writer.addComment({ bugKey: key, text: 'перевірено' });
    await assert.rejects(write, (error: unknown) => {
      assert.ok(error instanceof BugWriteError);
      assert.equal(error.code, 'BUG_WRITE_REJECTED');
      assert.equal(error.serverCode, 'not-found');
      assert.equal(error.status, 404);
      return true;
    });
    assert.deepEqual(h.server.mcpCalls.map(call => call.tool), ['read_bug']);
    assert.deepEqual(h.repo.findBug(key), before, 'a rejected write does not change bug content');
    assert.deepEqual(h.repo.syncState(RAMUS.sectionId), otherState);

    h.reopen();
    const outcome = await h.syncer.pullSection(ETCHLY.sectionId);

    assert.equal(outcome.errorCode, null);
    assert.equal(outcome.snapshotComplete, true);
    assert.equal(h.repo.findBug(key).presence, 'missing');
    assert.equal(h.repo.findBug(canonical(ETCHLY, 'survivor')).presence, 'present');
    assert.equal(h.repo.findBug(canonical(RAMUS, 'other-section')).presence, 'present');
    assert.deepEqual(h.notifier.calls, []);
  });
}
