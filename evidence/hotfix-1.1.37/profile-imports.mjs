import { spawnSync } from 'node:child_process';

const entry = new URL('../../src/production-runtime.ts', import.meta.url).href;
const samples = [];
for (const baseline of [true, false]) {
  for (let sample = 0; sample < 5; sample++) {
    const source = `
      import { registerHooks } from 'node:module';
      const modules = [];
      registerHooks({ load(url, context, next) {
        const result = next(url, context);
        modules.push(url.split('/').pop());
        if (${baseline} && url.endsWith('/main-switch-agent-launcher.ts')) {
          result.source = String(result.source)
            .replace("  const { parseSandboxCommand } = await import('./sandbox-test-run.ts');", '')
            + "\\nimport { parseSandboxCommand } from './sandbox-test-run.ts';\\n";
        }
        return result;
      } });
      const started = performance.now();
      await import(${JSON.stringify(entry)});
      console.log(JSON.stringify({ durationMs: performance.now() - started, modules }));
    `;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], { encoding: 'utf8' });
    if (result.status !== 0) throw new Error(result.stderr);
    samples.push({ baseline, ...JSON.parse(result.stdout) });
  }
}
console.log(JSON.stringify(samples, null, 2));
