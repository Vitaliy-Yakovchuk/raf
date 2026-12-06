import { promises as fs } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { json, withWriterLock } from './hotfix-host.ts';
import type { HotfixHost } from './hotfix-worktree.ts';

const stateFiles = ['main-symlink-published.json', 'main-store.json', 'registry.json', 'main-symlink-intent.json'];

export async function withHotfixEvidenceLock<T>(host: HotfixHost, control: string, operation: () => Promise<T>): Promise<T> {
  const directory = join(control, '.verification-retention');
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  return withWriterLock(host, directory, operation);
}

function collectPaths(value: unknown, paths: Set<string>): void {
  if (typeof value === 'string') {
    if (isAbsolute(value)) paths.add(value);
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [key, entry] of Object.entries(value)) {
    if (isAbsolute(key)) paths.add(key);
    collectPaths(entry, paths);
  }
}

export async function pruneHotfixEvidence(control: string): Promise<void> {
  const paths = new Set<string>();
  for (const file of stateFiles) {
    try { collectPaths(await json(join(control, file)), paths); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  for (const name of ['verification', 'snapshots']) {
    const root = join(control, name);
    const directory = await fs.lstat(root).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!directory?.isDirectory()) continue;

    const retained = new Set<string>();
    for (const path of paths) {
      const location = relative(root, path);
      if (location && location !== '..' && !location.startsWith('..' + sep) && !isAbsolute(location)) {
        retained.add(location.split(sep)[0]);
      }
    }
    for (const entry of await fs.readdir(root, { withFileTypes: true })) {
      if (entry.isDirectory() && !retained.has(entry.name)) {
        await fs.rm(join(root, entry.name), { recursive: true, force: true });
      }
    }
  }
}
