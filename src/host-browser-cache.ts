import { userInfo } from 'node:os';
import { join } from 'node:path';

export function hostBrowserCache(environment: Readonly<Record<string, string | undefined>>, hostHome = userInfo().homedir): string {
  if (environment.PLAYWRIGHT_BROWSERS_PATH !== undefined) return environment.PLAYWRIGHT_BROWSERS_PATH;
  if (process.platform === 'darwin') return join(hostHome, 'Library', 'Caches', 'ms-playwright');
  if (process.platform === 'win32') return join(environment.LOCALAPPDATA || join(hostHome, 'AppData', 'Local'), 'ms-playwright');
  return join(environment.XDG_CACHE_HOME || join(hostHome, '.cache'), 'ms-playwright');
}
