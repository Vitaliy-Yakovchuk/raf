import { execFileSync } from 'node:child_process';

export function commitInitialRegistry(root: string) {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  git('init', '-q');
  git('add', '--', 'conf/test-runs.json');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'registry', '--only', '--', 'conf/test-runs.json');
  return git;
}
