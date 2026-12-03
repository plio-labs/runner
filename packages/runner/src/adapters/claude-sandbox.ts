// Claude Code's own sandbox (Seatbelt on macOS, bubblewrap on Linux). It's switched on through
// settings, not a flag, and it quietly switches itself off when something it needs is missing: on a
// Mac without ripgrep on PATH, commands run with the user's full permissions and nothing says so.
// So the runner checks before it offers sandboxed runs, supplies ripgrep when it can, and reports
// Claude Code as sandbox-capable only when the sandbox will really start.

import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { plioHome } from '../config.js';
import { childEnv, exec } from '../exec.js';
import { locateExecutable } from '../locate.js';

/** Passed with --settings. Commands can't ask to leave the sandbox, and inside it they need no approval. */
export const SANDBOX_SETTINGS = JSON.stringify({
  sandbox: { enabled: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false },
});

export interface ClaudeSandbox {
  ready: boolean;
  /** Put first on the agent's PATH: it holds the ripgrep shim when the machine has no ripgrep of its own. */
  pathDir?: string;
  /** Why not, when it isn't ready. */
  reason?: string;
}

let checked: ClaudeSandbox | null = null;

/** The last check's result, checking now if nothing has yet. */
export const claudeSandbox = async (): Promise<ClaudeSandbox> => checked ?? checkClaudeSandbox();

const isRipgrep = async (command: string, env: NodeJS.ProcessEnv): Promise<boolean> => {
  const result = await exec(command, ['--version'], { env, timeoutMs: 10_000 });
  return result.code === 0 && result.stdout.startsWith('ripgrep');
};

async function hasCommand(name: string): Promise<boolean> {
  return (await exec('/bin/sh', ['-c', `command -v ${name}`], { env: childEnv(), timeoutMs: 5_000 })).code === 0;
}

/** What the OS itself needs, before ripgrep. */
async function platformProblem(): Promise<string | null> {
  if (process.platform === 'darwin') return existsSync('/usr/bin/sandbox-exec') ? null : 'sandbox-exec is missing on this Mac.';
  if (process.platform === 'linux') {
    const missing = [];
    for (const tool of ['bwrap', 'socat']) if (!(await hasCommand(tool))) missing.push(tool);
    return missing.length ? `Claude Code's sandbox needs ${missing.join(' and ')} on this machine.` : null;
  }
  return `Claude Code has no sandbox on ${process.platform}.`;
}

/**
 * Claude Code's native build carries ripgrep inside it and acts as ripgrep when started under that
 * name, which is how its own shell sessions provide `rg`. The shim does the same for the agent.
 */
async function ripgrepShim(): Promise<string | null> {
  const claude = await locateExecutable({ names: ['claude'], envVar: 'PLIO_CLAUDE_BIN' });
  if (!claude) return null;
  // The path as found, not its target: the installer's link keeps working when Claude Code updates
  // itself and removes the old version.
  const dir = join(plioHome(), 'bin');
  mkdirSync(dir, { recursive: true });
  const shim = join(dir, 'rg');
  writeFileSync(shim, `#!/usr/bin/env bash\nexec -a rg ${JSON.stringify(claude.path)} "$@"\n`, { mode: 0o755 });
  chmodSync(shim, 0o755);
  return (await isRipgrep(shim, childEnv())) ? dir : null;
}

export async function checkClaudeSandbox(): Promise<ClaudeSandbox> {
  const result = await check().catch((error: unknown): ClaudeSandbox => ({ ready: false, reason: `Couldn't check Claude Code's sandbox: ${error instanceof Error ? error.message : String(error)}` }));
  checked = result;
  return result;
}

async function check(): Promise<ClaudeSandbox> {
  const problem = await platformProblem();
  if (problem) return { ready: false, reason: problem };
  if (await isRipgrep('rg', childEnv())) return { ready: true };
  const pathDir = await ripgrepShim();
  return pathDir
    ? { ready: true, pathDir }
    : { ready: false, reason: "Claude Code's sandbox needs ripgrep (rg) on PATH. Install it (for example `brew install ripgrep`) and restart the runner." };
}

/** The agent's PATH with the shim folder first, when there is one. */
export function sandboxEnv(sandbox: ClaudeSandbox): NodeJS.ProcessEnv {
  if (!sandbox.pathDir) return {};
  const sep = process.platform === 'win32' ? ';' : ':';
  return { PATH: [sandbox.pathDir, process.env.PATH ?? ''].filter(Boolean).join(sep) };
}
