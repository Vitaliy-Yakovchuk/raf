import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { runtimeEvidenceSelection } from '../src/test-run-quality-files.ts';

test('runtime evidence discovery does not repeat path work for repeated JSON values', t => {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'quality-selection-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'evidence'));
  fs.writeFileSync(path.join(root, 'test.ts'), 'readFileSync("evidence/read.json")');
  fs.writeFileSync(path.join(root, 'evidence/read.json'), JSON.stringify(Array.from({ length: 1000 }, () => ({ label: 'repeated-value', input: 'evidence/nested.json' }))));
  fs.writeFileSync(path.join(root, 'evidence/nested.json'), '{}');
  const inventory = ['test.ts', 'evidence/read.json', 'evidence/nested.json', 'evidence/unread.json'];
  const original = path.resolve;
  let repeatedValueResolutions = 0;
  path.resolve = (...parts) => {
    if (parts.at(-1) === 'repeated-value') repeatedValueResolutions++;
    return original(...parts);
  };
  syncBuiltinESMExports();
  try {
    const selected = runtimeEvidenceSelection(root, inventory, ['test.ts'], '.');
    assert.equal(selected('evidence/read.json'), true);
    assert.equal(selected('evidence/nested.json'), true);
    assert.equal(selected('evidence/unread.json'), false);
    assert.ok(repeatedValueResolutions <= 3, `Repeated JSON value resolved ${repeatedValueResolutions} times`);
  } finally { path.resolve = original; syncBuiltinESMExports(); }
});

test('evidence membership checks grow with path depth rather than the evidence cross product', t => {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'quality-membership-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const references = Array.from({ length: 200 }, (_, index) => `evidence/read-${index}/input.json`);
  fs.writeFileSync(path.join(root, 'test.ts'), references.map(reference => `readFileSync(${JSON.stringify(reference)});`).join('\n'));
  const selected = runtimeEvidenceSelection(root, ['test.ts'], ['test.ts'], '.');
  const original = String.prototype.startsWith;
  let comparisons = 0;
  String.prototype.startsWith = function(search, position) {
    comparisons++;
    return original.call(this, search, position);
  };
  try {
    for (const reference of references) {
      assert.equal(selected(reference), true);
      assert.equal(selected(path.dirname(reference)), true);
    }
    for (let index = 0; index < 200; index++) assert.equal(selected(`evidence/unread-${index}.json`), false);
    assert.ok(comparisons < 20 * references.length, `Evidence membership performed ${comparisons} prefix comparisons`);
  } finally { String.prototype.startsWith = original; }
});
