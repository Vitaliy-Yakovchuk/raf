import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/register-test-runs.py', import.meta.url));

function python(source: string, env = process.env): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('python3', ['-c', source, script], { env });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    child.on('error', reject);
    child.on('close', code => resolve({ code, output }));
  });
}

const fixture = `
import fcntl,json,pathlib,subprocess,sys,tempfile
script=sys.argv[1]
temporary=tempfile.TemporaryDirectory()
root=pathlib.Path(temporary.name)
config=root/'test-runs.json'
initial={'projects':{'raf':{'profiles':{'node':{'unitFiles':['old.ts'],'argv':['runner']}},'groups':{'old/group':{'files':['old.ts'],'profileId':'node'}}}},'unrelated':{'keep':True}}
config.write_text(json.dumps(initial))
def start(name, additions):
    entries=root/(name+'.json')
    entries.write_text(json.dumps(additions))
    return subprocess.Popen([sys.executable,script,'--config',str(config),'--project','raf','--entries',str(entries)],stdout=subprocess.PIPE,stderr=subprocess.PIPE)
def finish(child):
    stdout,stderr=child.communicate()
    assert child.returncode==0,stderr.decode()
`;

test('registration works when the hotfix gate environment omits TMPDIR', async () => {
  const env = { ...process.env, TEMP: process.env.TMPDIR };
  delete env.TMPDIR;
  const result = await python(fixture + `
finish(start('gate',{'groups':{'change/gate':{'files':['gate.ts'],'profileId':'node'}}}))
assert json.loads(config.read_text())['projects']['raf']['groups']['change/gate']['files']==['gate.ts']
`, env);
  assert.equal(result.code, 0, result.output);
});

test('registration waits for the writer lock and preserves both concurrent registrations', async () => {
  const result = await python(fixture + `
with pathlib.Path(str(config)+'.lock').open('a') as holder:
    fcntl.flock(holder,fcntl.LOCK_EX)
    first=start('first',{'groups':{'change/first':{'files':['first.ts'],'profileId':'node'}},'profiles':{'node':{'unitFiles':['first.ts']}}})
    second=start('second',{'groups':{'change/second':{'files':['second.ts'],'profileId':'node'}},'profiles':{'node':{'unitFiles':['second.ts']}}})
    completed=[]
    try:
        for child in (first,second):
            try:
                child.wait(timeout=0.3)
                completed.append(child.returncode)
            except subprocess.TimeoutExpired:
                pass
        latest=json.loads(config.read_text())
        latest['projects']['raf']['groups']['change/holder']={'files':['holder.ts'],'profileId':'node'}
        replacement=root/'replacement.json'
        replacement.write_text(json.dumps(latest))
        replacement.replace(config)
    finally:
        fcntl.flock(holder,fcntl.LOCK_UN)
finish(first)
finish(second)
assert not completed, 'registration wrote while another writer held the lock: '+str(completed)
actual=json.loads(config.read_text())
project=actual['projects']['raf']
assert set(project['groups'])=={'old/group','change/holder','change/first','change/second'},project['groups']
assert set(project['profiles']['node']['unitFiles'])=={'old.ts','first.ts','second.ts'}
assert project['profiles']['node']['argv']==['runner']
assert actual['unrelated']=={'keep':True}
`);
  assert.equal(result.code, 0, result.output);
});

test('parallel integration additions preserve shared profile inventory and group files without duplicates', async () => {
  const result = await python(fixture + `
children=[]
for index in range(12):
    file=str(index)+'.ts'
    children.append(start(str(index),{'profiles':{'issued-session':{'testKind':'integration','integrationFiles':['common.ts',file],'argv':['driver']}},'groups':{'change/fresh':{'profileId':'issued-session','files':['common.ts',file]}}}))
for child in children:
    finish(child)
expected={'common.ts'}|{str(index)+'.ts' for index in range(12)}
project=json.loads(config.read_text())['projects']['raf']
assert set(project['profiles']['issued-session']['integrationFiles'])==expected,project
assert len(project['profiles']['issued-session']['integrationFiles'])==13
assert set(project['groups']['change/fresh']['files'])==expected
assert project['profiles']['issued-session']['argv']==['driver']
assert project['profiles']['node']==initial['projects']['raf']['profiles']['node']
`);
  assert.equal(result.code, 0, result.output);
});

test('registration routes profile files by the effective test kind', async () => {
  const result = await python(fixture + `
finish(start('new-profile', {'profiles': {
    'integration': {'testKind': 'integration', 'unitFiles': ['first.ts']},
}}))
finish(start('existing-profiles', {'profiles': {
    'integration': {'unitFiles': ['second.ts', 'first.ts'], 'integrationFiles': ['first.ts']},
    'node': {'integrationFiles': ['new.ts', 'old.ts']},
}}))
profiles = json.loads(config.read_text())['projects']['raf']['profiles']
assert 'unitFiles' not in profiles['integration'], profiles['integration']
assert profiles['integration']['integrationFiles'] == ['first.ts', 'second.ts'], profiles['integration']
assert 'integrationFiles' not in profiles['node'], profiles['node']
assert profiles['node']['unitFiles'] == ['old.ts', 'new.ts'], profiles['node']
`);
  assert.equal(result.code, 0, result.output);
});
