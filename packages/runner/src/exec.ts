import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { killProcessTree, processGroupOptions } from './process-tree.js';

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export function resolveCommand(cmd: string, args: string[]): { command: string; args: string[]; windowsVerbatimArguments?: boolean } {
  if (process.platform !== 'win32') return { command: cmd, args };

  const normalized = cmd.trim();
  if (!normalized) return { command: cmd, args };

  if (/\.ps1$/i.test(normalized)) {
    const npmScript = npmScriptFromShim(normalized);
    if (npmScript) return { command: process.execPath, args: [npmScript, ...args] };
    return { command: 'powershell.exe', args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', normalized, ...args] };
  }

  if (/\.(cmd|bat)$/i.test(normalized)) {
    const npmScript = npmScriptFromShim(normalized);
    if (npmScript) return { command: process.execPath, args: [npmScript, ...args] };
    return {
      command: 'cmd.exe',
      args: ['/d', '/s', '/c', `""${normalized}" ${args.map(quoteCmdArg).join(' ')}"`],
      windowsVerbatimArguments: true,
    };
  }

  // Prefer npm's .cmd shims to unrelated .exe binaries with the same name (for example,
  // the Codex binary bundled with an editor). cmd.exe can launch .cmd shims regardless
  // of PowerShell's execution policy for .ps1 shims.
  const configuredExts = (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD;.PS1').split(';').filter(Boolean);
  // Prefer npm shims to unrelated same-named executables, but invoke recognized npm JS
  // shims through Node directly. This preserves argv exactly and avoids cmd.exe's 8K limit
  // as well as PowerShell's interpretation of flags such as Codex's `-c`.
  const pathExts = ['.CMD', '.BAT', '.PS1', ...configuredExts.filter((ext) => !/^\.(ps1|cmd|bat)$/i.test(ext))];
  const pathEntries = (process.env.PATH ?? '').split(';').filter(Boolean);

  for (const dir of pathEntries) {
    for (const ext of pathExts) {
      const candidate = `${dir}\\${normalized}${ext}`;
      try {
        if (existsSync(candidate)) {
          if (/\.ps1$/i.test(candidate)) {
            const npmScript = npmScriptFromShim(candidate);
            if (npmScript) return { command: process.execPath, args: [npmScript, ...args] };
            return { command: 'powershell.exe', args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', candidate, ...args] };
          }
          if (/\.(cmd|bat)$/i.test(candidate)) {
            const npmScript = npmScriptFromShim(candidate);
            if (npmScript) return { command: process.execPath, args: [npmScript, ...args] };
            const powershellShim = candidate.replace(/\.(cmd|bat)$/i, '.ps1');
            if (existsSync(powershellShim)) {
              return { command: 'powershell.exe', args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', powershellShim, ...args] };
            }
            return {
              command: 'cmd.exe',
              args: ['/d', '/s', '/c', `""${candidate}" ${args.map(quoteCmdArg).join(' ')}"`],
              windowsVerbatimArguments: true,
            };
          }
          return { command: candidate, args };
        }
      } catch {
        // Fall through to the original command.
      }
    }
  }

  // npm's global Windows prefix is sometimes missing from PATH even though `npm i -g`
  // succeeded. Check its standard shim directory before declaring the agent unavailable.
  if (process.env.APPDATA) {
    const candidate = `${process.env.APPDATA}\\npm\\${normalized}.CMD`;
    if (existsSync(candidate)) {
      const npmScript = npmScriptFromShim(candidate);
      if (npmScript) return { command: process.execPath, args: [npmScript, ...args] };
      const powershellShim = candidate.replace(/\.CMD$/i, '.ps1');
      if (existsSync(powershellShim)) {
        return { command: 'powershell.exe', args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', powershellShim, ...args] };
      }
      return {
        command: 'cmd.exe',
        args: ['/d', '/s', '/c', `""${candidate}" ${args.map(quoteCmdArg).join(' ')}"`],
        windowsVerbatimArguments: true,
      };
    }
  }

  return { command: normalized, args };
}

/** Resolve npm's standard Windows .cmd/.ps1 shim directly to its JavaScript entry point. */
function npmScriptFromShim(shimPath: string): string | null {
  try {
    const contents = readFileSync(shimPath, 'utf8');
    const cmdMatch = /"%_prog%"\s+"%dp0%\\([^"\r\n]+\.js)"\s+%\*/i.exec(contents);
    const psMatch = /&\s+"?\$basedir[\\/]node(?:\.exe)?"?\s+"?\$basedir[\\/]node_modules[\\/]([^"\s]+\.js)"?/i.exec(contents);
    const relativeScript = cmdMatch?.[1] ?? psMatch?.[1];
    if (!relativeScript) return null;
    const script = `${shimPath.slice(0, shimPath.lastIndexOf('\\'))}\\${relativeScript.replaceAll('/', '\\')}`;
    return existsSync(script) ? script : null;
  } catch {
    return null;
  }
}

function quoteCmdArg(arg: string): string {
  // Quote arguments with spaces and escape cmd.exe metacharacters inside quotes.
  if (!/[\s&|<>^()%!]/.test(arg)) return arg;
  return `"${arg.replaceAll('"', '""')}"`;
}

/** Runs a short command to completion. A missing binary resolves with code 127 instead of throwing. */
export function exec(cmd: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<ExecResult> {
  return new Promise((resolve) => {
    const resolved = resolveCommand(cmd, args);
    const child = spawn(resolved.command, resolved.args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsVerbatimArguments: process.platform === 'win32' && resolved.windowsVerbatimArguments,
      ...processGroupOptions(),
    });
    let stdout = '';
    let stderr = '';
    let forceKill: NodeJS.Timeout | null = null;
    let stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      killProcessTree(child);
      forceKill = setTimeout(() => killProcessTree(child, true), 5_000);
      forceKill.unref();
    };
    const timer = setTimeout(stop, options.timeoutMs ?? 60_000);
    if (options.signal?.aborted) stop();
    else options.signal?.addEventListener('abort', stop, { once: true });
    const cleanup = () => {
      clearTimeout(timer);
      if (forceKill) clearTimeout(forceKill);
      options.signal?.removeEventListener('abort', stop);
    };
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    child.on('error', (error) => {
      cleanup();
      resolve({ code: 127, stdout, stderr: stderr || error.message });
    });
    child.on('close', (code) => {
      cleanup();
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

/**
 * Environment for a coding agent. Claude Code refuses to start inside another Claude Code session,
 * and the runner is often started from one, so the session markers are dropped. Provider settings stay.
 */
export function childEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const keep = new Set(['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_OAUTH_TOKEN']);
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    const sessionMarker = key === 'CLAUDECODE' || key === 'CLAUDE_PID' || key.startsWith('CLAUDE_CODE_') || key.startsWith('CLAUDE_AGENT_SDK');
    if (sessionMarker && !keep.has(key)) continue;
    env[key] = value;
  }
  // Git Bash commonly exports HOME as /c/Users/..., which native Windows CLIs may not
  // understand. Keep native Windows paths for child agents while preserving custom HOME
  // values that are already Windows paths.
  if (env.USERPROFILE && (!env.HOME || /^\/[a-zA-Z]\//.test(env.HOME))) env.HOME = env.USERPROFILE;
  return { ...env, ...extra };
}
