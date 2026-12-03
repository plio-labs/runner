import { mkdirSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';

export const VERSION = '0.1.1';
/** The npm package this is published as. */
export const PACKAGE = '@plio/runner';
/** The command a global install puts on PATH (package.json "bin"). */
export const COMMAND = 'plio';
export const DEFAULT_API = 'https://api.plio.si';

/** Started by npx, from its cache, as opposed to a global install. */
export const VIA_NPX = /[\\/]_npx[\\/]/.test(process.argv[1] ?? '');
/** How to call this CLI again the way it was called now, for the commands it tells people to run. */
export const SELF = VIA_NPX ? `npx ${PACKAGE}` : COMMAND;
/** Started by the background service (see service.ts), with no terminal and nobody watching. */
export const AS_SERVICE = process.env.PLIO_SERVICE === '1';

/** Everything the runner keeps on disk lives here. PLIO_HOME moves it, which tests and second runners use. */
export const plioHome = (): string => process.env.PLIO_HOME ?? join(homedir(), '.plio');
export const workDir = (runId: string): string => join(plioHome(), 'work', runId);
export const repoCacheDir = (repo: string): string => join(plioHome(), 'repos', ...repo.split('/'));

/** The background service's output. A runner in a terminal prints there instead. */
export const logPath = (): string => join(plioHome(), 'logs', 'runner.log');
/** Touched by `login` so a running runner looks for coding agents again. */
export const recheckPath = (): string => join(plioHome(), 'recheck');

const configPath = (): string => join(plioHome(), 'runner.json');

const SavedConfig = z.object({
  api: z.string(),
  token: z.string(),
  runnerId: z.string(),
  name: z.string(),
});
export type SavedConfig = z.infer<typeof SavedConfig>;

export function loadConfig(): SavedConfig | null {
  try {
    return SavedConfig.parse(JSON.parse(readFileSync(configPath(), 'utf8')));
  } catch {
    return null;
  }
}

/** The token is a credential, so the file is readable by this user only. */
export function saveConfig(config: SavedConfig): void {
  mkdirSync(plioHome(), { recursive: true, mode: 0o700 });
  writeFileSync(configPath(), JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  chmodSync(configPath(), 0o600);
}

export function deleteConfig(): void {
  rmSync(configPath(), { force: true });
}

export const resolveApi = (flag?: string): string =>
  (flag ?? process.env.PLIO_API_URL ?? loadConfig()?.api ?? DEFAULT_API).replace(/\/+$/, '');
