import { spawn } from 'node:child_process';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const label = process.argv[2] ?? 'final';
const qaHome = mkdtempSync(join(tmpdir(), 'raf-selection-profile-'));
const childSource = `
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { execFileSync } from 'node:child_process';
import { runtimeEvidenceSelection } from './src/test-run-quality-files.ts';
const originalRead = fs.readFileSync;
fs.readFileSync = function(path, ...args) {
  if (typeof path === 'string') console.log(JSON.stringify({ path, size: fs.statSync(path).size }));
  return originalRead(path, ...args);
};
syncBuiltinESMExports();
const workspace = '/srv/dev/work/orchestrator/etchly-develop';
const paths = execFileSync('git', ['-C', workspace, 'ls-files', '-z'], { maxBuffer: 100 * 1024 * 1024 })
  .toString().split('\\0').filter(Boolean);
const start = performance.now();
const selected = runtimeEvidenceSelection(workspace, paths,
  ['app/src/library-boot-contract-agent-tests/prepare-library.test.ts', 'app/src/prepare-library.ts'], 'app');
console.log(JSON.stringify({ stage: 'selection', durationMs: performance.now() - start, cpu: process.cpuUsage() }));
const count = paths.filter(selected).length;
console.log(JSON.stringify({ completed: true, inventoryCount: paths.length, count,
  durationMs: performance.now() - start, cpu: process.cpuUsage() }));
// Keep the inspector available until the parent has saved the CPU profile.
setInterval(() => {}, 1000);
`;
const child = spawn(process.execPath, ['--inspect-brk=0', '--input-type=module', '-e', childSource], {
  env: { ...process.env, HOME: qaHome, RAF_QA_HOME: qaHome }, stdio: ['ignore', 'pipe', 'pipe'],
});
const readsPath = `evidence/hotfix-1.1.24/selection-${label}-reads.jsonl`;
writeFileSync(readsPath, '');
child.stdout.on('data', data => appendFileSync(readsPath, data));
child.stderr.on('data', data => appendFileSync(`evidence/hotfix-1.1.24/selection-${label}.stderr.txt`, data));
let socket;
try {
  const url = await new Promise((resolve, reject) => {
    child.stderr.on('data', data => {
      const match = String(data).match(/ws:\/\/[^\s]+/);
      if (match) resolve(match[0]);
    });
    child.once('error', reject);
    child.once('exit', code => reject(new Error(`Inspector child exited: ${code}`)));
  });
  socket = new WebSocket(url);
  await new Promise(resolve => socket.addEventListener('open', resolve, { once: true }));
  let id = 0;
  const pending = new Map();
  socket.addEventListener('message', event => {
    const response = JSON.parse(event.data);
    if (!response.id) return;
    const callbacks = pending.get(response.id);
    pending.delete(response.id);
    if (response.error) callbacks?.reject(new Error(JSON.stringify(response.error)));
    else callbacks?.resolve(response.result);
  });
  socket.addEventListener('close', () => {
    for (const callbacks of pending.values()) callbacks.reject(new Error('Inspector connection closed'));
    pending.clear();
  });
  const post = method => new Promise((resolve, reject) => {
    if (socket.readyState !== WebSocket.OPEN) { reject(new Error('Inspector is unavailable')); return; }
    pending.set(++id, { resolve, reject });
    socket.send(JSON.stringify({ id, method }));
  });
  await post('Profiler.enable');
  await post('Profiler.start');
  await post('Runtime.runIfWaitingForDebugger');
  await new Promise(resolve => setTimeout(resolve, 45000));
  const { profile } = await post('Profiler.stop');
  writeFileSync(`evidence/hotfix-1.1.24/selection-${label}.cpuprofile`, JSON.stringify(profile));
} finally {
  socket?.close();
  child.kill('SIGKILL');
  rmSync(qaHome, { recursive: true, force: true });
}
