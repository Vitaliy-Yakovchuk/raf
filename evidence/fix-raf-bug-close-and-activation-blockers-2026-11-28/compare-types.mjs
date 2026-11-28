import ts from '/srv/dev/work/orchestrator/raf-hotfix/node_modules/typescript/lib/typescript.js';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
const root = '/srv/dev/work/orchestrator/raf-hotfix';
const base = '0badf1e971bcaadfeb61e63881e30b8bc73920c9';
const files = ['src/bug-sync.ts', 'test/bug-sync-fixture.ts', 'test/bug-status-expired-own-lease.test.ts'];
const argumentsList = ['--noEmit', '--module', 'nodenext', '--target', 'esnext', '--allowImportingTsExtensions', '--skipLibCheck', '--types', 'node', '--typeRoots', '/usr/share/nodejs/@types', ...files];
const parsed = ts.parseCommandLine(argumentsList);
function check(parent) {
  const host = ts.createCompilerHost(parsed.options);
  const originalRead = host.readFile.bind(host);
  const previous = new Map(files.slice(0, 2).map(file => [path.join(root, file), execFileSync('git', ['show', base + ':' + file], {cwd:root, encoding:'utf8'})]));
  if (parent) host.readFile = file => previous.get(path.resolve(file)) ?? originalRead(file);
  const program = ts.createProgram(parsed.fileNames, parsed.options, host);
  return ts.getPreEmitDiagnostics(program).map(diagnostic => ({file: diagnostic.file ? path.relative(root, diagnostic.file.fileName) : null, code: diagnostic.code, message: ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')}));
}
const baseline = check(true);
const current = check(false);
const baselineCounts = new Map();
for (const diagnostic of baseline) {
  const key = JSON.stringify(diagnostic);
  baselineCounts.set(key, (baselineCounts.get(key) ?? 0) + 1);
}
const added = current.filter(diagnostic => {
  const key = JSON.stringify(diagnostic);
  const count = baselineCounts.get(key) ?? 0;
  if (!count) return true;
  baselineCounts.set(key, count - 1);
  return false;
});
const result = {base, arguments:argumentsList, method:'TypeScript compiler host substitutes only changed existing sources with their base Git bytes; new regression test is present in both checks. Compare file/code/message multisets, ignoring shifted line numbers.',baseline,current,added};
fs.writeFileSync(path.join(root, 'evidence/fix-raf-bug-close-and-activation-blockers-2026-11-28/typecheck-comparison.json'), JSON.stringify(result,null,2)+'\n');
console.log(JSON.stringify({baselineErrors:baseline.length,currentErrors:current.length,addedErrors:added.length,added}));
