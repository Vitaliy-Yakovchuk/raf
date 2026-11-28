import { lstat, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';

export async function cleanupStaleStashIndexes(root: string, now: number): Promise<void> {
  const directory = join(root, '.git');
  let names: string[];
  try { names = await readdir(directory); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  for (const name of names) {
    const match = /^index\.stash\.([1-9][0-9]*)$/.exec(name);
    if (!match) continue;
    const pid = Number(match[1]);
    if (!Number.isSafeInteger(pid) || pid > 2147483647) continue;
    const path = join(directory, name);
    try {
      const entry = await lstat(path);
      if (!entry.isFile() || now - entry.mtimeMs <= 3_600_000) continue;
      try { process.kill(pid, 0); continue; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') continue;
      }
      await unlink(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}
