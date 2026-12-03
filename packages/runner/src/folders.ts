// Opens the OS's own folder dialog (Finder, File Explorer…) so the person at this machine can choose a
// repo for runs, the way a file chooser works. The runner never lists folders to the web: the only path
// that leaves the machine is the one the person chose.

import { existsSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { isAbsolute, resolve } from 'node:path';
import { exec } from './exec.js';

/** How long a dialog may stay open. The web gives up a little sooner. */
const PICK_TIMEOUT_MS = 5 * 60_000;
const PROMPT = 'Choose a git repo for plio runs';

export class FolderError extends Error {}

const LINUX_PICKERS = ['zenity', 'kdialog'] as const;
let linuxPicker: (typeof LINUX_PICKERS)[number] | null | undefined;

async function findLinuxPicker(): Promise<(typeof LINUX_PICKERS)[number] | null> {
  if (linuxPicker !== undefined) return linuxPicker;
  linuxPicker = null;
  if (process.env.DISPLAY || process.env.WAYLAND_DISPLAY) {
    for (const tool of LINUX_PICKERS) {
      if ((await exec('which', [tool], { timeoutMs: 3_000 })).code === 0) {
        linuxPicker = tool;
        break;
      }
    }
  }
  return linuxPicker;
}

/** Whether this machine has a folder dialog someone could be sitting in front of. */
export async function hasFolderPicker(): Promise<boolean> {
  if (process.env.CI) return false;
  const os = platform();
  if (os === 'darwin' || os === 'win32') return true;
  if (os === 'linux') return (await findLinuxPicker()) !== null;
  return false;
}

const appleString = (value: string): string => `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

/**
 * Opens the folder dialog on this machine and waits for the person at it. Resolves with null when
 * they close it without choosing.
 */
export async function pickFolder(from: string | undefined, signal: AbortSignal): Promise<string | null> {
  const start = from && isAbsolute(from) && existsSync(from) ? from : undefined;
  const os = platform();

  if (os === 'darwin') {
    const location = start ? ` default location (POSIX file ${appleString(start)})` : '';
    // `activate` brings the dialog in front of the browser the person is using.
    const result = await exec('osascript', ['-e', 'activate', '-e', `POSIX path of (choose folder with prompt ${appleString(PROMPT)}${location})`], { timeoutMs: PICK_TIMEOUT_MS, signal });
    if (signal.aborted) return null;
    if (result.code === 0) return trimSlash(result.stdout.trim());
    if (/-128\b/.test(result.stderr)) return null; // "User canceled."
    throw new FolderError(`Finder couldn't open here: ${lastLine(result.stderr)}`);
  }

  if (os === 'win32') {
    const script = [
      'Add-Type -AssemblyName System.Windows.Forms',
      '$owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true; ShowInTaskbar = $false }',
      '$dialog = New-Object System.Windows.Forms.FolderBrowserDialog',
      `$dialog.Description = '${PROMPT}'`,
      '$dialog.ShowNewFolderButton = $false',
      'if ($env:PLIO_PICK_FROM) { $dialog.SelectedPath = $env:PLIO_PICK_FROM }',
      'if ($dialog.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($dialog.SelectedPath) }',
    ].join('; ');
    const result = await exec('powershell.exe', ['-NoProfile', '-STA', '-Command', script], {
      timeoutMs: PICK_TIMEOUT_MS,
      signal,
      env: { ...process.env, PLIO_PICK_FROM: start ?? '' },
    });
    if (signal.aborted) return null;
    if (result.code !== 0) throw new FolderError(`File Explorer couldn't open here: ${lastLine(result.stderr)}`);
    return result.stdout.trim() ? trimSlash(result.stdout.trim()) : null;
  }

  const tool = os === 'linux' ? await findLinuxPicker() : null;
  if (!tool) throw new FolderError('This machine has no folder dialog to open. Paste the path instead.');
  const base = start ?? homedir();
  const args = tool === 'zenity'
    ? ['--file-selection', '--directory', `--title=${PROMPT}`, `--filename=${base.endsWith('/') ? base : `${base}/`}`]
    : ['--getexistingdirectory', base, '--title', PROMPT];
  const result = await exec(tool, args, { timeoutMs: PICK_TIMEOUT_MS, signal });
  if (signal.aborted) return null;
  if (result.code === 1) return null;
  if (result.code !== 0) throw new FolderError(`The folder dialog couldn't open here: ${lastLine(result.stderr)}`);
  return trimSlash(result.stdout.trim()) || null;
}

/** The top of the git repo path is in, or null when it isn't in one. */
export async function repoRoot(path: string): Promise<string | null> {
  const result = await exec('git', ['-C', path, 'rev-parse', '--show-toplevel'], { timeoutMs: 10_000 });
  return result.code === 0 && result.stdout.trim() ? resolve(result.stdout.trim()) : null;
}

const trimSlash = (path: string): string => (path.length > 1 && !/^[A-Za-z]:[\\/]$/.test(path) ? path.replace(/[\\/]+$/, '') : path);
const lastLine = (text: string): string => text.trim().split('\n').pop()?.slice(0, 200) || 'no details';
