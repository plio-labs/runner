// Keeps the runner going without a terminal: it starts when its user signs in and comes back after
// a crash. Each OS gets its own per-user mechanism, so nothing here needs admin rights:
// a LaunchAgent on macOS, a systemd user unit on Linux, a hidden Startup script on Windows.

import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { homedir, platform, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { COMMAND, logPath, PACKAGE, plioHome, VIA_NPX } from './config.js';
import { exec } from './exec.js';

export type ServiceKind = 'launchd' | 'systemd' | 'windows-startup';
export type ServiceState = 'none' | 'stopped' | 'running';

export class ServiceError extends Error {}

export interface ServiceInput {
  platform: NodeJS.Platform;
  home: string;
  /** The runner's folder. One that isn't the default gets its own service, so two runners can coexist. */
  plioHome: string;
  node: string;
  cli: string;
  env: NodeJS.ProcessEnv;
  /** Windows only: the roaming AppData folder, which holds the Startup folder. */
  appData?: string;
}

export interface ServicePlan {
  kind: ServiceKind;
  /** launchd's label, the systemd unit's name, or the Startup script's file name. */
  name: string;
  file: string;
  content: string;
  log: string;
}

const LOG_MAX_BYTES = 5 * 1024 * 1024;

/**
 * What the service's process gets. A service starts with almost no environment, so PATH comes along
 * (the coding agents are found on it) with the runner's own settings. Keys and tokens from the shell
 * are left out: they would sit in a plain file.
 */
export function serviceEnv(input: Pick<ServiceInput, 'env' | 'platform'>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(input.env)) {
    if (value === undefined || key === 'PLIO_SERVICE') continue;
    // Windows gives a signed-in user's processes their saved PATH already.
    const wanted = key.startsWith('PLIO_') || (input.platform !== 'win32' && (key === 'PATH' || key === 'LANG'));
    if (wanted) env[key] = value;
  }
  return { ...env, PLIO_SERVICE: '1' };
}

const suffix = (input: Pick<ServiceInput, 'home' | 'plioHome'>): string =>
  input.plioHome === join(input.home, '.plio') ? '' : createHash('sha256').update(input.plioHome).digest('hex').slice(0, 8);

const xml = (value: string): string => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
/** A value inside double quotes in a systemd unit. `%` and `$` would otherwise be expanded. */
const unitQuoted = (value: string): string => `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%')}"`;
/** The same in ExecStart, where a lone dollar sign starts a variable too. */
const execQuoted = (value: string): string => unitQuoted(value).replace(/\$/g, () => '$$');
const vbs = (value: string): string => `"${value.replace(/"/g, '""')}"`;

/** The file that makes the runner a background service on this OS. Nothing is written or started here. */
export function servicePlan(input: ServiceInput): ServicePlan {
  const env = serviceEnv(input);
  const tag = suffix(input);
  const log = join(input.plioHome, 'logs', 'runner.log');

  if (input.platform === 'darwin') {
    const name = tag ? `si.plio.runner.${tag}` : 'si.plio.runner';
    const dict = Object.entries(env).map(([key, value]) => `    <key>${xml(key)}</key>\n    <string>${xml(value)}</string>`).join('\n');
    const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xml(name)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(input.node)}</string>
    <string>${xml(input.cli)}</string>
    <string>start</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${dict}
  </dict>
  <key>WorkingDirectory</key>
  <string>${xml(input.home)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>StandardOutPath</key>
  <string>${xml(log)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(log)}</string>
</dict>
</plist>
`;
    return { kind: 'launchd', name, file: join(input.home, 'Library', 'LaunchAgents', `${name}.plist`), content, log };
  }

  if (input.platform === 'win32') {
    const name = tag ? `plio-runner-${tag}.vbs` : 'plio-runner.vbs';
    const appData = input.appData ?? join(input.home, 'AppData', 'Roaming');
    // cmd strips the outer pair of quotes after /s, leaving each path quoted.
    const command = `cmd /d /s /c ""${input.node}" "${input.cli}" start >> "${log}" 2>&1"`;
    const content = [
      `' Runs the plio runner in the background when you sign in to Windows.`,
      `' Made by "${COMMAND} service install". Remove it with "${COMMAND} service uninstall".`,
      'Set shell = CreateObject("WScript.Shell")',
      'Set files = CreateObject("Scripting.FileSystemObject")',
      'Set env = shell.Environment("PROCESS")',
      ...Object.entries(env).map(([key, value]) => `env(${vbs(key)}) = ${vbs(value)}`),
      'Do',
      `  code = shell.Run(${vbs(command)}, 0, True)`,
      "  ' It stops for good when the runner says so (exit 0) or this file has been removed.",
      '  If code = 0 Or Not files.FileExists(WScript.ScriptFullName) Then Exit Do',
      '  WScript.Sleep 5000',
      'Loop',
      '',
    ].join('\r\n');
    return { kind: 'windows-startup', name, file: join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', name), content, log };
  }

  const name = tag ? `plio-runner-${tag}.service` : 'plio-runner.service';
  const content = `[Unit]
Description=plio runner

[Service]
ExecStart=${execQuoted(input.node)} ${execQuoted(input.cli)} start
WorkingDirectory=${input.home}
${Object.entries(env).map(([key, value]) => `Environment=${unitQuoted(`${key}=${value}`)}`).join('\n')}
Restart=on-failure
RestartSec=5
StandardOutput=append:${log}
StandardError=append:${log}

[Install]
WantedBy=default.target
`;
  return { kind: 'systemd', name, file: join(input.home, '.config', 'systemd', 'user', name), content, log };
}

/** The plan for this machine, whether or not it's installed. */
export function currentPlan(cli = process.argv[1] ?? ''): ServicePlan {
  let resolved = cli;
  try {
    resolved = realpathSync(cli);
  } catch {
    // Kept as given; install checks it before using it.
  }
  return servicePlan({
    platform: platform(),
    home: homedir(),
    plioHome: plioHome(),
    node: process.execPath,
    cli: resolved,
    env: process.env,
    appData: process.env.APPDATA,
  });
}

const pidPath = (): string => join(plioHome(), 'runner.pid');

/** The service's own process records itself, which is the only way to find it on Windows. */
export function recordPid(): void {
  try {
    writeFileSync(pidPath(), `${process.pid}\n`);
    process.once('exit', () => rmSync(pidPath(), { force: true }));
  } catch {
    // Only `service uninstall` on Windows reads it.
  }
}

function recordedPid(): number | null {
  try {
    const pid = Number(readFileSync(pidPath(), 'utf8').trim());
    if (!Number.isInteger(pid) || pid <= 0) return null;
    process.kill(pid, 0);
    return pid;
  } catch {
    return null;
  }
}

/** Nothing rotates the log, so a long-lived service starts each time by cutting an overgrown one. */
export function trimLog(): void {
  try {
    if (statSync(logPath()).size > LOG_MAX_BYTES) truncateSync(logPath(), 0);
  } catch {
    // No log yet, or it can't be cut while open; either way the runner starts.
  }
}

const launchTarget = (name: string): string => `gui/${userInfo().uid}/${name}`;

export async function serviceState(plan: ServicePlan = currentPlan()): Promise<ServiceState> {
  if (!existsSync(plan.file)) return 'none';
  if (plan.kind === 'launchd') {
    const { code, stdout } = await exec('launchctl', ['print', launchTarget(plan.name)], { timeoutMs: 10_000 });
    return code === 0 && /^\s*state = running/m.test(stdout) ? 'running' : 'stopped';
  }
  if (plan.kind === 'systemd') {
    const { stdout } = await exec('systemctl', ['--user', 'is-active', plan.name], { timeoutMs: 10_000 });
    return stdout.trim() === 'active' ? 'running' : 'stopped';
  }
  return recordedPid() ? 'running' : 'stopped';
}

const said = (result: { stdout: string; stderr: string }): string => (result.stderr || result.stdout).trim().split(/\r?\n/).slice(-2).join(' ');

/**
 * Writes the service and starts it. Installing again replaces what was there, which is also how a
 * moved Node or an updated runner gets picked up. Returns notes worth showing the person.
 */
export async function installService(): Promise<{ plan: ServicePlan; notes: string[] }> {
  const cli = process.argv[1] ?? '';
  if (VIA_NPX) {
    throw new ServiceError(`npx runs ${PACKAGE} from a cache that gets cleared, so the background service would stop finding it. Install it first with \`npm install --global ${PACKAGE}\`, then run \`${COMMAND} service install\`.`);
  }
  if (!/\.(c|m)?js$/.test(cli)) throw new ServiceError(`The background service needs the built CLI, and this is running from ${cli || 'an unknown file'}. Build it, then run its dist/cli.js.`);

  const plan = currentPlan(cli);
  const notes: string[] = [];
  mkdirSync(dirname(plan.log), { recursive: true });
  mkdirSync(dirname(plan.file), { recursive: true });

  if (plan.kind === 'launchd') {
    await exec('launchctl', ['bootout', launchTarget(plan.name)], { timeoutMs: 15_000 });
    writeFileSync(plan.file, plan.content);
    const loaded = await exec('launchctl', ['bootstrap', `gui/${userInfo().uid}`, plan.file], { timeoutMs: 15_000 });
    if (loaded.code !== 0) throw new ServiceError(`macOS wouldn't start the service: ${said(loaded) || `launchctl exited ${loaded.code}`}`);
    notes.push('macOS may ask once whether the runner can reach folders such as Documents or Desktop when a run first uses them.');
  } else if (plan.kind === 'systemd') {
    const reachable = await exec('systemctl', ['--user', 'show-environment'], { timeoutMs: 10_000 });
    if (reachable.code !== 0) throw new ServiceError(`This machine has no systemd user session to run it under (${said(reachable) || 'systemctl --user failed'}). Run \`${COMMAND} start\` under your own supervisor instead.`);
    writeFileSync(plan.file, plan.content);
    await exec('systemctl', ['--user', 'daemon-reload'], { timeoutMs: 15_000 });
    const enabled = await exec('systemctl', ['--user', 'enable', plan.name], { timeoutMs: 15_000 });
    if (enabled.code !== 0) throw new ServiceError(`systemd wouldn't enable the service: ${said(enabled)}`);
    const started = await exec('systemctl', ['--user', 'restart', plan.name], { timeoutMs: 15_000 });
    if (started.code !== 0) throw new ServiceError(`systemd wouldn't start the service: ${said(started)}`);
    // Without lingering, a user's services stop when their last session ends.
    const linger = await exec('loginctl', ['enable-linger', userInfo().username], { timeoutMs: 10_000 });
    if (linger.code !== 0) notes.push(`It stops when you log out of this machine. To keep it going, run: sudo loginctl enable-linger ${userInfo().username}`);
  } else {
    await stopWindows(plan);
    writeFileSync(plan.file, plan.content);
    spawn('wscript.exe', [plan.file], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  }
  return { plan, notes };
}

async function stopWindows(plan: ServicePlan): Promise<void> {
  // The script goes first: its loop restarts the runner for as long as the file exists.
  rmSync(plan.file, { force: true });
  const pid = recordedPid();
  if (pid) await exec('taskkill', ['/PID', String(pid), '/T', '/F'], { timeoutMs: 15_000 });
  rmSync(pidPath(), { force: true });
}

/** Stops the service and removes its file. False when there was none. The connection itself stays. */
export async function uninstallService(): Promise<boolean> {
  const plan = currentPlan();
  if (!existsSync(plan.file)) return false;
  if (plan.kind === 'launchd') {
    await exec('launchctl', ['bootout', launchTarget(plan.name)], { timeoutMs: 15_000 });
    rmSync(plan.file, { force: true });
  } else if (plan.kind === 'systemd') {
    await exec('systemctl', ['--user', 'disable', '--now', plan.name], { timeoutMs: 15_000 });
    rmSync(plan.file, { force: true });
    await exec('systemctl', ['--user', 'daemon-reload'], { timeoutMs: 15_000 });
  } else {
    await stopWindows(plan);
  }
  return true;
}
