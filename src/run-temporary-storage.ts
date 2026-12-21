import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export function runTemporaryEnvironment(directory: string): Record<string, string> {
  return { TMPDIR: directory, TMP: directory, npm_config_cache: join(directory, 'npm-cache') };
}

export async function temporaryQuotaDiagnostic(root = '/tmp'): Promise<string | null> {
  const probe = join(root, `.raf-tmp-probe-${randomUUID()}`);
  try {
    await writeFile(probe, '1', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'EDQUOT' && code !== 'ENOSPC') return null;
    const allocatedBytes = async (path: string): Promise<number> => {
      try {
        const info = await lstat(path);
        if (info.isSymbolicLink() || info.uid !== process.getuid?.()) return 0;
        let bytes = info.blocks * 512;
        if (info.isDirectory()) for (const name of await readdir(path)) bytes += await allocatedBytes(join(path, name));
        return bytes;
      } catch { return 0; }
    };
    const owners: { path: string; bytes: number }[] = [];
    try {
      for (const name of await readdir(root)) {
        const path = join(root, name);
        const bytes = await allocatedBytes(path);
        if (bytes) owners.push({ path, bytes });
      }
    } catch {}
    owners.sort((left, right) => right.bytes - left.bytes);
    return `${root}: ${code}; temporary storage quota/capacity exhausted; largest owned paths: ${owners.slice(0, 5).map(owner => `${owner.path} (${owner.bytes} bytes)`).join(', ') || 'unavailable'}`;
  } finally {
    await rm(probe, { force: true }).catch(() => {});
  }
  return null;
}

function agentTemporaryPath(orchestratorRoot: string, runDirectory: string): string {
  const key = createHash('sha256').update(runDirectory).digest('hex').slice(0, 8);
  return join(dirname(orchestratorRoot), `a-${key}`);
}

async function inspectAgentTemporary(directory: string, runDirectory: string) {
  const identity = await lstat(directory);
  if (!identity.isDirectory() || identity.isSymbolicLink() || identity.uid !== process.getuid?.() || (identity.mode & 0o777) !== 0o700 || await realpath(directory) !== directory || await readFile(join(directory, '.raf-agent-run'), 'utf8') !== runDirectory) {
    throw new Error(`Agent temporary directory ownership mismatch: ${directory}`);
  }
  return identity;
}

export async function prepareAgentTemporaryDirectory(orchestratorRoot: string, runDirectory: string): Promise<string> {
  const directory = agentTemporaryPath(orchestratorRoot, runDirectory);
  let created = false;
  try {
    await mkdir(directory, { mode: 0o700 });
    created = true;
    await writeFile(join(directory, '.raf-agent-run'), runDirectory, { flag: 'wx', mode: 0o600 });
    // macOS Spotlight indexes agent build output and competes with measured runs.
    if (process.platform === 'darwin') await writeFile(join(directory, '.metadata_never_index'), '', { mode: 0o600 });
  } catch (error) {
    if (created) await rm(directory, { recursive: true, force: true });
    if (created || (error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  await inspectAgentTemporary(directory, runDirectory);
  return directory;
}

export async function cleanupAgentTemporaryDirectory(orchestratorRoot: string, runDirectory: string): Promise<void> {
  const directory = agentTemporaryPath(orchestratorRoot, runDirectory);
  try {
    const identity = await inspectAgentTemporary(directory, runDirectory);
    const current = await lstat(directory);
    if (current.dev !== identity.dev || current.ino !== identity.ino) throw new Error('Agent temporary directory identity changed');
    await rm(directory, { recursive: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}
