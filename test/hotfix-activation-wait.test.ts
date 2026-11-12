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

for (const scenario of ['busy', 'ready', 'main-changed'] as const) {
  test(`activation ${scenario} admits launch readers during preparation and locks the switch`, t => {
    const root = mkdtempSync('/tmp/raf-activation-lock-');
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const source = `
import assert from 'node:assert/strict';
let locked = false;
let prepared = false;
const state = {active:'a',head:'old',slots:{a:{root:'/a',fingerprint:'old'},b:{root:'/b',fingerprint:'new'}},handoverComplete:true,readers:{a:[],b:[]}};
export async function withReleaseWriter(host,workspace,source,use) {
  assert.equal(locked,false,'waiting for the candidate writer must admit launch readers');
  return use();
}
export function createProductionMainSymlinkStorage() {return {
  logicalPath:'/main',
  async withPreparationLock(use) {return use();},
  async withPublicationLock(use) {locked=true;try{return await use();}finally{locked=false;}},
  async withSwitchLock(use) {locked=true;try{return await use();}finally{locked=false;}},
  async readIntent(){return null;},
  async inspect(){return {...state,active:prepared && ${JSON.stringify(scenario)}==='main-changed'?'b':'a'};},
  async prepareVerified(candidate){
    assert.equal(locked,false,'busy slot checks and preparation must admit launch readers');
    if (${JSON.stringify(scenario)}==='busy') throw Object.assign(new Error('Retained reader'),{code:'MAIN_SLOT_BUSY'});
    prepared=true;return candidate;
  },
  async assertSnapshot(){assert.equal(locked,true,'snapshot must be rechecked under switch lock');}
};}
export async function run(activate) {
  const candidate={commit:'new',fingerprint:'new',workspace:{cwd:'/b'}};
  const publish=async(host,value,options)=>{
    assert.equal(locked,true,'atomic publication must exclude launch readers');
    await options.publication.assertSnapshot();
    return {status:'activated'};
  };
  const operation=activate({},candidate,{switchProvider:{}},async()=>{},publish);
  if (${JSON.stringify(scenario)}==='busy') await assert.rejects(operation,{code:'MAIN_SLOT_BUSY'});
  else if (${JSON.stringify(scenario)}==='main-changed') await assert.rejects(operation,/Main changed while preparing inactive slot/);
  else assert.deepEqual(await operation,{status:'activated'});
  assert.equal(locked,false,'publication lock must be released');
}`;
    const fixture = join(root, 'fixture.mjs');
    writeFileSync(fixture, source);
    const hook = join(root, 'hook.mjs');
    writeFileSync(hook, `import {registerHooks} from 'node:module';
registerHooks({resolve(specifier,context,next){if(specifier.endsWith('/main-symlink-storage.ts') || specifier.endsWith('/hotfix-host.ts'))return {url:${JSON.stringify(pathToFileURL(fixture).href)},shortCircuit:true};return next(specifier,context);}});`);
    const activation = new URL('../src/main-symlink-activation.ts', import.meta.url).href;
    const result = spawnSync(process.execPath, ['--import', pathToFileURL(hook).href, '--input-type=module', '-e',
      `import {activateMainSymlinkHotfix} from ${JSON.stringify(activation)}; import {run} from ${JSON.stringify(pathToFileURL(fixture).href)}; await run(activateMainSymlinkHotfix);`],
    { encoding: 'utf8', env: { ...process.env, HOME: root, RAF_QA_HOME: root } });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stderr);
  });
}
