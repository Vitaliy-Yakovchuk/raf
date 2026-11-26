import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openBugStore, type ServerBugDetail } from '../src/bug-store.ts';

test('bug list excludes missing new bugs before pagination and preserves show', () => {
  const store = openBugStore(':memory:');
  try {
    store.upsertSection({ sectionId: 'etchly', project: 'etchly', env: 'dev', stand: 'dev',
      canonicalProject: 'projects/etchly', origin: 'https://example.invalid', actor: 'tester', claimsFingerprint: 'test' });
    const details: ServerBugDetail[] = ['missing-first', 'present-first', 'missing-middle', 'present-last', 'missing-last'].map(rawId => ({
      key: { project: 'etchly', env: 'dev', source: 'bug', owner: 'tester', rawId },
      problemId: rawId, revision: 1, status: 'new', state: 'open', createdAt: '2026-11-26T00:00:00Z',
      claimedBy: null, payload: {}, comments: [], attachments: [], complete: true, errorCode: null,
    }));
    store.applyPullBatch({ sectionId: 'etchly', details, deleted: [], missing: [], position: {}, at: '2026-11-26T00:00:00Z' });
    store.applyPullBatch({ sectionId: 'etchly', details: [], deleted: [],
      missing: details.filter(detail => detail.key.rawId.startsWith('missing')).map(detail => detail.key),
      position: {}, at: '2026-11-26T01:00:00Z' });
    const expected = ['projects/etchly/bug#present-first', 'projects/etchly/bug#present-last'];
    for (const filter of [{}, { status: 'new' }, { canonicalProject: 'projects/etchly', status: 'new' }]) {
      assert.deepEqual(store.listBugs({ ...filter, limit: 10 }).bugs.map(bug => bug.key), expected);
      const first = store.listBugs({ ...filter, limit: 1 });
      assert.deepEqual(first.bugs.map(bug => bug.key), expected.slice(0, 1));
      assert.ok(first.nextCursor);
      const last = store.listBugs({ ...filter, limit: 1, cursor: first.nextCursor });
      assert.deepEqual(last.bugs.map(bug => bug.key), expected.slice(1));
      assert.equal(last.nextCursor, null);
    }
    assert.equal(store.findBug('projects/etchly/bug#missing-first').presence, 'missing');
    assert.deepEqual(store.listBugs({ status: 'fixed', limit: 10 }).bugs, []);
    assert.deepEqual(store.listBugs({ canonicalProject: 'projects/other', limit: 10 }).bugs, []);
  } finally {
    store.database.close();
  }
});
