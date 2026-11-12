import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export interface TestRunDiskScope {
  roots: { path: string; device: number; inode: number }[];
  volumes: Record<string, string>;
  baseline: Record<string, number>;
}

function allocatedFiles(scope: TestRunDiskScope): Map<string, { volume: string; bytes: number }> {
  const files = new Map<string, { volume: string; bytes: number }>();
  const visit = (path: string) => {
    const info = lstatSync(path);
    if (info.isSymbolicLink()) return;
    if (info.isDirectory()) {
      for (const name of readdirSync(path)) visit(join(path, name));
      return;
    }
    const volume = scope.volumes[String(info.dev)];
    if (!volume || !info.isFile() || info.nlink !== 1) return;
    files.set(`${info.dev}:${info.ino}`, { volume, bytes: info.blocks * 512 });
  };
  for (const root of scope.roots) {
    const info = lstatSync(root.path);
    if (!info.isDirectory() || info.isSymbolicLink() || info.dev !== root.device || info.ino !== root.inode) {
      throw new Error('Test output directory identity changed');
    }
    visit(root.path);
  }
  return files;
}

export function captureTestRunDiskScope(paths: string[], volumes: { id: string; paths: string[] }[]): TestRunDiskScope {
  const scope: TestRunDiskScope = {
    roots: paths.map(path => { const info = lstatSync(path); return { path, device: info.dev, inode: info.ino }; }),
    volumes: Object.fromEntries(volumes.flatMap(volume => volume.paths.map(path => [String(lstatSync(path).dev), volume.id]))),
    baseline: {},
  };
  scope.baseline = Object.fromEntries([...allocatedFiles(scope)].map(([key, file]) => [key, file.bytes]));
  return scope;
}

export function observeTestRunDisk(scope?: TestRunDiskScope): Record<string, number> {
  if (!scope) return {};
  try {
    const consumed: Record<string, number> = {};
    for (const [key, file] of allocatedFiles(scope)) {
      const growth = Math.max(0, file.bytes - (scope.baseline[key] ?? 0));
      consumed[file.volume] = (consumed[file.volume] ?? 0) + growth;
    }
    return consumed;
  } catch {
    return {};
  }
}
