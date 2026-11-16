import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.argv[2];
try {
  if (!root || !isAbsolute(root) || root !== process.env.RAF_MAIN_PATH) throw new Error('Activation service requires the pinned main slot');
  const { runServiceEntry } = await import(pathToFileURL(join(root, 'src/service-entry.ts')).href);
  const host = await runServiceEntry({ prepareLayout: false });
  await host.closed;
} catch (error) {
  process.stderr.write((error instanceof Error ? error.message : String(error)) + '\n');
  process.exitCode = 1;
}
