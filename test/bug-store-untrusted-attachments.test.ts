import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openBugStore, type ServerBugDetail } from '../src/bug-store.ts';

test('dash-bugs-api-v2 payload attachments are synchronized with legacy attachments without duplicates', () => {
  const store = openBugStore(':memory:');
  try {
    store.upsertSection({ sectionId: 'dash', project: 'etchly', env: 'dev1', stand: 'dev1', canonicalProject: 'projects/etchly', origin: 'https://example.test', actor: 'agent', claimsFingerprint: 'claims' });
    const png = { id: 'png', kind: 'png', mime: 'image/png', bytes: 42, sha256: 'a'.repeat(64) };
    const dom = { ...png, id: 'dom', kind: 'dom', mime: 'text/html' };
    const legacy = { ...png, id: 'legacy', commentId: null };
    let detail: ServerBugDetail = {
      key: { project: 'etchly', env: 'dev1', source: 'dash', owner: 'owner', rawId: 'bug-1' },
      problemId: 'bug-1', revision: 1, status: 'open', state: 'open', createdAt: '2026-11-26T00:00:00Z', claimedBy: null,
      payload: { adapter: 'dash-bugs-api-v2', untrusted_content: { attachments: [png, dom, png] } },
      comments: [], attachments: [legacy, { ...png, commentId: null }], complete: true, errorCode: null,
    };
    const sync = () => store.applyPullBatch({ sectionId: 'dash', details: [detail], deleted: [], missing: [], position: {}, at: '2026-11-26T00:00:00Z' });
    sync();
    const attachments = () => store.findBug('projects/etchly/bug#bug-1').attachments;
    assert.deepEqual(attachments().map(a => a.serverId).sort(), ['dom', 'legacy', 'png']);
    assert.equal(attachments().find(a => a.serverId === 'dom')?.mime, 'text/html');
    detail = { ...detail, attachments: [] };
    sync();
    assert.deepEqual(attachments().map(a => a.serverId).sort(), ['dom', 'png']);
    assert.equal(attachments().find(a => a.serverId === 'png')?.sha256, png.sha256);
    detail = { ...detail, payload: { untrusted_content: { attachments: [] } } };
    sync();
    assert.deepEqual(attachments(), []);
  } finally {
    store.close();
  }
});
