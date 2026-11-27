import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { canonical, createBugHarness, detailOf, ETCHLY, RAMUS, START } from './bug-sync-fixture.ts';

function seedMissingBugs(t: TestContext) {
  const { repo } = createBugHarness(t, { sections: [ETCHLY, RAMUS] });
  const details = ['missing-first', 'present-first', 'missing-middle', 'present-last', 'missing-last']
    .map(id => detailOf(ETCHLY, id, { status: 'new' }));
  repo.applyPullBatch({ deleted: [], missing: [], position: {}, sectionId: ETCHLY.sectionId, details, at: START });
  repo.applyPullBatch({ deleted: [], position: {},
    sectionId: ETCHLY.sectionId,
    details: [],
    missing: [details[0].key, details[2].key, details[4].key],
    at: START,
  });
  return repo;
}

test('bug list with status new excludes missing bugs and preserves project and status filters', t => {
  const repo = seedMissingBugs(t);
  repo.applyPullBatch({ deleted: [], missing: [], position: {}, sectionId: ETCHLY.sectionId, details: [detailOf(ETCHLY, 'closed', { status: 'closed' })], at: START });
  repo.applyPullBatch({ deleted: [], missing: [], position: {}, sectionId: RAMUS.sectionId, details: [detailOf(RAMUS, 'other-project', { status: 'new' })], at: START });

  const page = repo.listBugs({ canonicalProject: ETCHLY.canonicalProject, status: 'new', limit: 10 });

  assert.deepEqual(page.bugs.map(bug => bug.key), [canonical(ETCHLY, 'present-first'), canonical(ETCHLY, 'present-last')]);
  assert.ok(page.bugs.every(bug => bug.presence === 'present'));
  assert.equal(page.nextCursor, null);
});

for (const status of [undefined, 'new']) {
  test(`bug list pagination skips missing rows with status ${status ?? 'unfiltered'}`, t => {
    const repo = seedMissingBugs(t);
    const filter = { canonicalProject: ETCHLY.canonicalProject, status, limit: 1 };

    const first = repo.listBugs(filter);
    assert.deepEqual(first.bugs.map(bug => bug.key), [canonical(ETCHLY, 'present-first')]);
    assert.ok(first.nextCursor);

    const last = repo.listBugs({ ...filter, cursor: first.nextCursor });
    assert.deepEqual(last.bugs.map(bug => bug.key), [canonical(ETCHLY, 'present-last')]);
    assert.equal(last.nextCursor, null);
  });
}

test('missing bugs remain available by key while a missing-only list has no next cursor', t => {
  const repo = seedMissingBugs(t);
  repo.applyPullBatch({ deleted: [], position: {},
    sectionId: ETCHLY.sectionId,
    details: [],
    missing: ['present-first', 'present-last'].map(id => detailOf(ETCHLY, id).key),
    at: START,
  });

  const bug = repo.findBug(canonical(ETCHLY, 'missing-first'));
  assert.equal(bug.presence, 'missing');
  assert.equal(bug.status, 'new');
  const page = repo.listBugs({ status: 'new', limit: 1 });
  assert.deepEqual(page.bugs, []);
  assert.equal(page.nextCursor, null);
});
