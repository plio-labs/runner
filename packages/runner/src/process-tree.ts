import { spawn, type ChildProcess } from 'node:child_process';

/** Start a detached process group on POSIX so cancellation can reach the whole subtree. */
export const processGroupOptions = (): { detached?: boolean } =>
  process.platform === 'win32' ? {} : { detached: true };

/** Best-effort tree termination. Call again with force=true after a grace period. */
export function killProcessTree(child: ChildProcess, force = false): void {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    const args = ['/pid', String(child.pid), '/t', ...(force ? ['/f'] : [])];
    const killer = spawn('taskkill.exe', args, { windowsHide: true, stdio: 'ignore' });
    killer.on('error', () => child.kill(force ? 'SIGKILL' : 'SIGTERM'));
    return;
  }

  try {
    process.kill(-child.pid, force ? 'SIGKILL' : 'SIGTERM');
  } catch {
    // The group may already have exited, or the process may not have joined it.
    child.kill(force ? 'SIGKILL' : 'SIGTERM');
  }
}
