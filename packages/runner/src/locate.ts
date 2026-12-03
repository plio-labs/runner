// Finds a coding agent's executable however it was installed. The runner is often started where
// PATH is thinner than the owner's terminal (a background service, an IDE task, a CI step, a shell
// whose rc file never ran), so "not on PATH" can't mean "not installed".
//
// Candidates are tried in the order a person would expect: an explicit override, the runner's own
// PATH, the owner's login-shell PATH, then the places each installer and package manager writes
// to, then the global bin folders the installed package managers report. The first candidate the
// caller accepts wins; a binary that can't do what the adapter needs is skipped, not chosen.

import { accessSync, constants, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { exec } from './exec.js';

export interface ExecutableSpec {
  /** File names to look for, e.g. ['opencode']. Windows extensions are added automatically. */
  names: string[];
  /** An env var that names the executable outright and skips the search, e.g. PLIO_OPENCODE_BIN. */
  envVar?: string;
  /** Folders this tool's own installers write to, tried after PATH. May contain `*` segments. */
  installDirs?: (home: string) => string[];
  /** Whole paths to try last, e.g. a CLI bundled inside a desktop app. May contain `*` segments. */
  bundledPaths?: (home: string) => string[];
  /** Ask installed package managers (npm, pnpm, bun, yarn, brew) where their global binaries live. */
  packageManagers?: boolean;
  /** Decides whether a found file is usable. Defaults to accepting any executable file. */
  accept?: (path: string) => Promise<boolean>;
}

export interface Located {
  path: string;
  /** How it was found, for `doctor` and logs. */
  via: 'env' | 'path' | 'login-shell' | 'install-dir' | 'package-manager' | 'bundled';
}

const isWindows = () => process.platform === 'win32';

function executableNames(names: string[]): string[] {
  if (!isWindows()) return names;
  const exts = ['.exe', '.cmd', '.bat', '.ps1', ''];
  return names.flatMap((name) => (/\.\w+$/.test(name) ? [name] : exts.map((ext) => name + ext)));
}

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    if (!isWindows()) accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Expands `*` path segments, e.g. ~/.nvm/versions/node/* /bin. Newest-looking names first. */
export function expandGlob(pattern: string): string[] {
  const parts = pattern.split(/[\\/]/);
  let paths = [parts[0] === '' ? '/' : parts[0]!];
  for (const part of parts.slice(1)) {
    if (!part) continue;
    if (part !== '*') {
      paths = paths.map((path) => join(path, part));
      continue;
    }
    paths = paths.flatMap((path) => {
      try {
        return readdirSync(path)
          .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
          .map((entry) => join(path, entry));
      } catch {
        return [];
      }
    });
  }
  return paths;
}

const pathDirs = (value: string | undefined): string[] => (value ?? '').split(delimiter).filter(Boolean);

/** Folders every common installer and version manager puts global binaries in, per platform. */
export function commonBinDirs(home: string, env: NodeJS.ProcessEnv = process.env): string[] {
  if (isWindows()) {
    const appData = env.APPDATA ?? join(home, 'AppData', 'Roaming');
    const local = env.LOCALAPPDATA ?? join(home, 'AppData', 'Local');
    return [
      join(appData, 'npm'),
      ...(env.PNPM_HOME ? [env.PNPM_HOME] : []),
      join(local, 'pnpm'),
      join(env.BUN_INSTALL ?? join(home, '.bun'), 'bin'),
      join(local, 'Yarn', 'bin'),
      join(env.SCOOP ?? join(home, 'scoop'), 'shims'),
      join(env.ProgramData ?? 'C:\\ProgramData', 'chocolatey', 'bin'),
      join(local, 'Microsoft', 'WinGet', 'Links'),
      join(local, 'Volta', 'bin'),
      join(local, 'mise', 'shims'),
      join(home, '.local', 'bin'),
    ];
  }
  return [
    // Homebrew (Apple silicon, Intel, Linuxbrew), system and user folders.
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/home/linuxbrew/.linuxbrew/bin',
    join(home, '.linuxbrew', 'bin'),
    '/usr/bin',
    '/snap/bin',
    join(home, '.local', 'bin'),
    join(home, 'bin'),
    // npm with a custom prefix, and node version managers.
    ...(env.npm_config_prefix ? [join(env.npm_config_prefix, 'bin')] : []),
    ...(env.NPM_CONFIG_PREFIX ? [join(env.NPM_CONFIG_PREFIX, 'bin')] : []),
    join(home, '.npm-global', 'bin'),
    join(home, '.npm-packages', 'bin'),
    join(env.NVM_DIR ?? join(home, '.nvm'), 'versions', 'node', '*', 'bin'),
    join(home, '.local', 'share', 'fnm', 'node-versions', '*', 'installation', 'bin'),
    join(home, 'Library', 'Application Support', 'fnm', 'node-versions', '*', 'installation', 'bin'),
    join(env.VOLTA_HOME ?? join(home, '.volta'), 'bin'),
    join(env.ASDF_DATA_DIR ?? join(home, '.asdf'), 'shims'),
    join(home, '.local', 'share', 'mise', 'shims'),
    join(home, '.local', 'share', 'mise', 'installs', 'node', '*', 'bin'),
    join(home, '.n', 'bin'),
    // bun, pnpm, yarn.
    join(env.BUN_INSTALL ?? join(home, '.bun'), 'bin'),
    ...(env.PNPM_HOME ? [env.PNPM_HOME] : []),
    join(home, 'Library', 'pnpm'),
    join(home, '.local', 'share', 'pnpm'),
    join(home, '.yarn', 'bin'),
    join(home, '.config', 'yarn', 'global', 'node_modules', '.bin'),
    // Nix.
    join(home, '.nix-profile', 'bin'),
    `/etc/profiles/per-user/${env.USER ?? ''}/bin`,
    '/run/current-system/sw/bin',
    '/nix/var/nix/profiles/default/bin',
  ];
}

/** PATH as the owner's login shell sets it up, for runners started outside a terminal. */
let loginShellPath: Promise<string[]> | null = null;
export function loginShellDirs(): Promise<string[]> {
  if (isWindows()) return Promise.resolve([]);
  loginShellPath ??= (async () => {
    const shell = process.env.SHELL || '/bin/sh';
    const marker = '__PLIO_PATH__';
    // -i so rc files that only run interactively (most .zshrc/.bashrc PATH lines) are read too.
    const interactive = /\/(zsh|bash|fish)$/.test(shell) ? ['-i'] : [];
    const result = await exec(shell, [...interactive, '-l', '-c', `printf '${marker}%s${marker}' "$PATH"`], { timeoutMs: 8_000 });
    const match = new RegExp(`${marker}(.*?)${marker}`, 's').exec(result.stdout);
    return match ? pathDirs(match[1]) : [];
  })();
  return loginShellPath;
}

/** Global bin folders reported by whichever package managers are installed. */
async function packageManagerDirs(): Promise<string[]> {
  const asks: Array<[string, string[], (out: string) => string | null]> = [
    ['npm', ['prefix', '-g'], (out) => (isWindows() ? out : join(out, 'bin'))],
    ['pnpm', ['bin', '-g'], (out) => out],
    ['bun', ['pm', 'bin', '-g'], (out) => out],
    ['yarn', ['global', 'bin'], (out) => out],
    ['brew', ['--prefix'], (out) => join(out, 'bin')],
  ];
  const found = await Promise.all(
    asks.map(async ([cmd, args, toDir]) => {
      const result = await exec(cmd, args, { timeoutMs: 8_000 });
      const out = result.stdout.trim().split(/\r?\n/).pop()?.trim() ?? '';
      return result.code === 0 && out && isAbsolute(out) ? toDir(out) : null;
    }),
  );
  return found.filter((dir): dir is string => Boolean(dir));
}

/**
 * Finds the first executable the spec accepts. Each distinct file is checked once, so a binary
 * reachable from several folders (a Homebrew symlink and its Cellar target) costs one probe.
 */
export async function locateExecutable(spec: ExecutableSpec): Promise<Located | null> {
  const home = homedir();
  const names = executableNames(spec.names);
  const accept = spec.accept ?? (async () => true);
  const tried = new Set<string>();

  const tryPath = async (path: string): Promise<boolean> => {
    if (!isExecutableFile(path)) return false;
    let real = path;
    try {
      real = realpathSync(path);
    } catch {
      // Keep the path as given.
    }
    if (tried.has(real)) return false;
    tried.add(real);
    return accept(path);
  };

  const inDirs = async (dirs: string[], via: Located['via']): Promise<Located | null> => {
    for (const dir of dirs.flatMap((dir) => (dir.includes('*') ? expandGlob(dir) : [dir]))) {
      for (const name of names) {
        const path = join(dir, name);
        if (await tryPath(path)) return { path, via };
      }
    }
    return null;
  };

  const override = spec.envVar ? process.env[spec.envVar] : undefined;
  if (override) {
    if (isAbsolute(override) || /[\\/]/.test(override)) return (await tryPath(override)) ? { path: override, via: 'env' } : null;
    // A bare name: look it up like any other.
    return locateExecutable({ ...spec, envVar: undefined, names: [override] });
  }

  return (
    (await inDirs(pathDirs(process.env.PATH), 'path')) ??
    (await inDirs(await loginShellDirs(), 'login-shell')) ??
    (await inDirs([...(spec.installDirs?.(home) ?? []), ...commonBinDirs(home)], 'install-dir')) ??
    (spec.packageManagers ? await inDirs(await packageManagerDirs(), 'package-manager') : null) ??
    (await (async () => {
      for (const path of (spec.bundledPaths?.(home) ?? []).flatMap((path) => (path.includes('*') ? expandGlob(path) : [path]))) {
        if (await tryPath(path)) return { path, via: 'bundled' as const };
      }
      return null;
    })())
  );
}

/** PATH for a child agent: its own folder first, so npm/bun shims find their siblings, then node's. */
export function pathWith(executable: string, path = process.env.PATH ?? ''): string {
  const dirs = [dirname(executable), dirname(process.execPath)];
  return [...dirs.filter((dir) => !pathDirs(path).includes(dir)), path].filter(Boolean).join(delimiter);
}
