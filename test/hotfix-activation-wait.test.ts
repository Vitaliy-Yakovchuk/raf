import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

for (const scenario of ['busy-then-free', 'busy-then-stale', 'validation-failure'] as const) {
  test(`activation script ${scenario} preserves readers and revalidates on retry`, t => {
    const root = mkdtempSync('/tmp/raf-activation-wait-');
    t.after(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, 'conf'));
    writeFileSync(join(root, 'conf/raf.json'), JSON.stringify({ service: { hostTickIntervalMs: 1 } }));
    const attempts = join(root, 'attempts');
    const candidate = join(root, 'candidate.json');
    writeFileSync(candidate, '{}');
    const source = `import {appendFileSync,readFileSync} from 'node:fs';
export async function activateHotfix() {
  appendFileSync(${JSON.stringify(attempts)}, 'validate\\n');
  const count = readFileSync(${JSON.stringify(attempts)}, 'utf8').trim().split('\\n').length;
  if (${JSON.stringify(scenario)} === 'validation-failure' || (${JSON.stringify(scenario)} === 'busy-then-stale' && count > 1)) throw new Error('Candidate fingerprint changed');
  if (count < 3) throw Object.assign(new Error('Retained runner reader'), {code:'MAIN_SLOT_BUSY'});
  return {status:'activated'};
}
export async function recoverHotfixActivation() { throw new Error('Unexpected recovery'); }`;
    const hook = join(root, 'hook.mjs');
    writeFileSync(hook, `import {registerHooks} from 'node:module';
registerHooks({resolve(specifier,context,next){if(specifier.endsWith('/hotfix-activation.ts'))return {url:'fixture:activation',shortCircuit:true};return next(specifier,context);},load(url,context,next){if(url==='fixture:activation')return {format:'module',shortCircuit:true,source:${JSON.stringify(source)}};return next(url,context);}});`);
    const result = spawnSync(process.execPath, ['--import', pathToFileURL(hook).href,
      new URL('../scripts/activate-hotfix.ts', import.meta.url).pathname, root, root, candidate],
    { encoding: 'utf8', env: { ...process.env, HOME: root, RAF_QA_HOME: root } });
    assert.equal(result.error, undefined);
    const count = readFileSync(attempts, 'utf8').trim().split('\n').length;
    if (scenario === 'busy-then-free') {
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), { status: 'activated' });
      assert.equal(count, 3);
    } else {
      assert.equal(result.status, 1);
      assert.match(result.stderr, /Candidate fingerprint changed/);
      assert.equal(count, scenario === 'busy-then-stale' ? 2 : 1);
    }
  });
}
