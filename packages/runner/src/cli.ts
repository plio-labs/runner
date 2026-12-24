// The CLI only looks after this machine: connect it, run it, check it, disconnect it.
// Everything else (assigning work, repos, approvals, runs) happens on the web.

import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { platform } from 'node:os';
import { Command } from 'commander';
import pc from 'picocolors';
import { z } from 'zod';
import { DeviceCodeResponse, DeviceTokenResponse, RunnerCredentials, type MachineInfo } from '@plio/protocol';
import { ApiError, call } from './api.js';
import { AS_SERVICE, COMMAND, deleteConfig, loadConfig, PACKAGE, plioHome, recheckPath, resolveApi, saveConfig, SELF, VERSION, VIA_NPX, type SavedConfig } from './config.js';
import { runDaemon } from './daemon.js';
import { detectMachine } from './detect.js';
import { diagnoseAgents } from './doctor.js';
import { adapters } from './adapters/index.js';
import { checkAgents, readyAgents, renderChecks, verdict } from './checkup.js';
import { childEnv, resolveCommand } from './exec.js';
import { currentPlan, installService, serviceState, uninstallService, type ServiceState } from './service.js';
import { duration, spinner } from './ui.js';
import { newerVersion, updateNotice } from './update.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const interactive = (): boolean => Boolean(stdin.isTTY && stdout.isTTY);

async function choose(title: string, options: string[]): Promise<number> {
  const terminal = createInterface({ input: stdin, output: stdout });
  try {
    console.log(`\n${pc.bold(title)}`);
    options.forEach((option, index) => console.log(`  ${pc.cyan(String(index + 1))}) ${option}`));
    const answer = await terminal.question(`Choose 1–${options.length}: `);
    const selected = Number(answer.trim());
    return Number.isInteger(selected) && selected >= 1 && selected <= options.length ? selected - 1 : -1;
  } finally {
    terminal.close();
  }
}

/** A yes/no question where Enter means `fallback`. */
async function confirm(question: string, fallback: boolean): Promise<boolean> {
  const terminal = createInterface({ input: stdin, output: stdout });
  try {
    const answer = (await terminal.question(`${question} ${pc.dim(fallback ? '[Y/n]' : '[y/N]')} `)).trim().toLowerCase();
    return answer ? answer.startsWith('y') : fallback;
  } finally {
    terminal.close();
  }
}

/** Tells a runner that's already going, in a terminal or as a service, to look for agents again. */
function pokeRunner(): void {
  try {
    mkdirSync(plioHome(), { recursive: true, mode: 0o700 });
    writeFileSync(recheckPath(), `${Date.now()}\n`);
  } catch {
    // It looks again on its own every few minutes anyway.
  }
}

async function launchLogin(runtimeName: string): Promise<void> {
  const wanted = runtimeName.toLowerCase();
  const adapter = adapters.find(({ name, cli }) => [name.toLowerCase(), name.split(' ')[0]!.toLowerCase(), cli].includes(wanted));
  if (!adapter) throw new Error(`Unsupported agent “${runtimeName}”. Available agents: ${adapters.map(({ cli }) => cli).join(', ')}.`);
  const login = await adapter.loginCommand();
  if (!login) throw new Error(`${adapter.name} isn't installed on this machine (looked for \`${adapter.cli}\`). Run \`${SELF} agents\` for how to install it.`);
  const resolved = resolveCommand(login.bin, login.args);
  console.log(pc.dim(`Starting ${adapter.name} sign-in. Finish it in this terminal, then come back here.\n`));
  const code = await new Promise<number>((resolve, reject) => {
    const child = spawn(resolved.command, resolved.args, {
      env: childEnv(), stdio: 'inherit',
      windowsVerbatimArguments: process.platform === 'win32' && resolved.windowsVerbatimArguments,
    });
    child.once('error', reject);
    child.once('close', (exitCode) => resolve(exitCode ?? 1));
  });
  if (code !== 0) throw new Error(`${adapter.name} sign-in exited with code ${code}.`);

  const runtime = (await detectMachine()).runtimes.find(({ name }) => name === adapter.name);
  pokeRunner();
  if (runtime && runtime.auth !== 'missing') {
    console.log(`\n${pc.green('✓')} ${adapter.name} is signed in.${loadConfig() ? ' A running runner picks this up within a few seconds.' : ''}`);
  } else {
    console.log(pc.yellow(`\n${adapter.name} still doesn't look signed in. Run \`${SELF} doctor\` to see what it reports.`));
  }
}

function openBrowser(url: string): void {
  if (process.env.PLIO_NO_BROWSER || !process.stdout.isTTY) return;
  const [cmd, ...args] = platform() === 'darwin' ? ['open', url] : platform() === 'win32' ? ['cmd', '/c', 'start', '', url] : ['xdg-open', url];
  try {
    spawn(cmd!, args, { stdio: 'ignore', detached: true }).unref();
  } catch {
    // The URL is printed anyway.
  }
}

function printChecks(machine: MachineInfo, options: { installHints?: boolean } = {}): void {
  const checks = checkAgents(machine.runtimes);
  for (const line of renderChecks(checks, options)) console.log(`  ${line}`);
  console.log(`\n  ${verdict(checks)}`);
}

async function deviceFlow(api: string): Promise<RunnerCredentials> {
  const machine = await detectMachine();
  console.log(pc.bold('\nCoding agents on this machine'));
  printChecks(machine);
  if (readyAgents(checkAgents(machine.runtimes)).length === 0) {
    console.log(pc.dim('  You can connect now and sign in afterwards: the runner notices.'));
  }

  const code = await call(api, '/runner/device/code', DeviceCodeResponse, { body: machine });
  console.log(`\n  Your code: ${pc.bold(pc.cyan(code.userCode))}\n`);
  console.log(`  Open ${pc.underline(code.verificationUrl)} to approve this machine.`);
  console.log(pc.dim('  Check the code on that page matches the one above.\n'));
  openBrowser(code.verificationUrl);

  const deadline = Date.now() + code.expiresIn * 1000;
  const done = spinner(() => `Waiting for approval in the browser… ${pc.dim(`code expires in ${duration(deadline - Date.now())}`)}`);
  try {
    while (Date.now() < deadline) {
      await sleep(code.interval * 1000);
      const result = await call(api, '/runner/device/token', DeviceTokenResponse, { body: { deviceCode: code.deviceCode } });
      if (result.status === 'approved') return result.credentials;
      if (result.status === 'denied') throw new Error('Someone denied this machine on the web.');
      if (result.status === 'expired') break;
    }
  } finally {
    done();
  }
  throw new Error(`The code expired before anyone approved it. Run \`${SELF} connect\` again for a new one.`);
}

async function joinWithToken(api: string, joinToken: string): Promise<RunnerCredentials> {
  return call(api, '/runner/join', RunnerCredentials, { body: { joinToken, machine: await detectMachine() } });
}

/**
 * Whether plio still accepts a saved token. Only a 401 counts as no: when plio can't be
 * reached, the token is kept and the daemon keeps retrying.
 */
async function tokenStillValid(config: SavedConfig): Promise<boolean> {
  try {
    await call(config.api, '/runner/me', z.unknown(), { token: config.token });
    return true;
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) return false;
    return true;
  }
}

/** Installs the background service and says where things are. False when it couldn't. */
async function startService(): Promise<boolean> {
  try {
    const { plan, notes } = await installService();
    console.log(`${pc.green('✓')} The runner now works in the background and starts when you sign in to this computer.`);
    console.log(pc.dim(`  Log: ${plan.log}`));
    console.log(pc.dim(`  Stop it with \`${SELF} service uninstall\`.`));
    for (const note of notes) console.log(pc.yellow(`  ${note}`));
    return true;
  } catch (error) {
    console.log(pc.yellow(error instanceof Error ? error.message : String(error)));
    return false;
  }
}

async function connectMachine(options: { api?: string; token?: string; start?: boolean; service?: boolean }): Promise<void> {
  const api = resolveApi(options.api);
  let existing = loadConfig();
  if (existing && existing.api === api && !(await tokenStillValid(existing))) {
    console.log(pc.yellow(`plio no longer recognises ${existing.name} (it was removed on the web, or plio's data was reset). Connecting it again.`));
    deleteConfig();
    existing = null;
  }
  if (existing && existing.api === api) {
    console.log(pc.dim(`Already connected as ${existing.name}. Run \`${SELF} disconnect\` first to connect again.`));
  } else {
    const credentials = options.token ? await joinWithToken(api, options.token) : await deviceFlow(api);
    saveConfig({ api, ...credentials });
    // Approved is not yet online: the socket only opens once the runner starts below.
    console.log(`${pc.green('✓')} Approved as ${pc.bold(credentials.name)}. It takes work once the runner starts.\n`);
  }
  if (options.start === false) return;

  // The service and a foreground runner would fight over the one connection.
  const state = await serviceState();
  if (state === 'running') {
    console.log(`The background service is already running this connection. ${pc.dim(`\`${SELF} status\` shows how it's doing.`)}`);
    return;
  }
  if (options.service || (state === 'none' && !VIA_NPX && !options.token && interactive() && (await confirm('Keep it running in the background, even after you close this terminal?', true)))) {
    if (await startService()) return;
    console.log(pc.dim('Running it in this terminal instead.\n'));
  } else if (VIA_NPX && state === 'none') {
    console.log(pc.dim(`To keep it running after you close this terminal: npm install --global ${PACKAGE}, then \`${COMMAND} service install\`.`));
  }
  console.log(pc.dim('Keep this terminal open while the runner works. Press Ctrl+C to stop.\n'));
  await runDaemon(loadConfig()!);
}

async function startForeground(): Promise<void> {
  const config = loadConfig();
  if (!config) {
    if (AS_SERVICE) {
      // Disconnected while the service was installed: stop quietly instead of restarting forever.
      console.error(`Not connected any more. Run \`${SELF} connect\`, or \`${SELF} service uninstall\` to remove the background service.`);
      process.exit(0);
    }
    throw new Error(`This machine is not connected yet. Run \`${SELF} connect\`.`);
  }
  if (!AS_SERVICE && (await serviceState()) === 'running') {
    throw new Error(`The background service is already running ${config.name}. \`${SELF} status\` shows it; \`${SELF} service uninstall\` stops it.`);
  }
  await runDaemon(config);
}

const SERVICE_LABEL: Record<ServiceState, string> = {
  none: 'not installed',
  stopped: 'installed, not running',
  running: 'running',
};

async function showStatus(): Promise<void> {
  const config = loadConfig();
  const [machine, service, latest] = await Promise.all([detectMachine(), serviceState(), newerVersion()]);
  console.log(`${pc.bold(machine.hostname)} ${pc.dim(`· ${machine.os} · runner v${VERSION}`)}\n`);

  if (!config) console.log(`  ${pc.dim('●')} Not connected. Run ${pc.bold(`${SELF} connect`)}.`);
  else {
    const Me = z.object({
      name: z.string(),
      status: z.string(),
      activeJobs: z.number(),
      // Older servers don't send it.
      workspace: z.object({ name: z.string(), account: z.string().nullable() }).optional(),
    });
    const me = await call(config.api, '/runner/me', Me, { token: config.token }).catch(
      (error: unknown) => (error instanceof ApiError && error.status === 401 ? null : error instanceof ApiError ? undefined : Promise.reject(error)),
    );
    if (me === null) console.log(`  ${pc.red('●')} plio no longer accepts this runner's token. Run ${pc.bold(`${SELF} connect`)} again.`);
    else if (me === undefined) console.log(`  ${pc.yellow('●')} Connected as ${pc.bold(config.name)}, but ${config.api} can't be reached right now.`);
    else {
      const live = me.status === 'offline' ? pc.dim('offline') : me.status === 'paused' ? pc.yellow('paused') : pc.green(me.status);
      console.log(`  ${pc.green('●')} Connected to ${config.api} as ${pc.bold(me.name)} · ${live} · ${me.activeJobs} run(s) now`);
      if (me.workspace) {
        console.log(`    Workspace: ${pc.bold(me.workspace.name)}${me.workspace.account ? pc.dim(` · ${me.workspace.account}`) : ''}`);
      }
      if (me.status === 'offline' && service !== 'running') console.log(pc.dim(`    Nothing is running it. Start it with \`${SELF} start\` or \`${SELF} service install\`.`));
    }
  }
  console.log(`  ${service === 'running' ? pc.green('●') : pc.dim('●')} Background service: ${SERVICE_LABEL[service]}${service !== 'none' ? pc.dim(` · log ${currentPlan().log}`) : ''}`);

  console.log(pc.bold('\nCoding agents'));
  printChecks(machine);
  if (latest) console.log(`\n${pc.yellow(updateNotice(latest))}`);
}

/** The menu `npx @plio/runner` opens. What it offers depends on where this machine stands. */
async function interactiveStart(): Promise<void> {
  console.log(`\n${pc.bold(pc.white('plio runner'))} ${pc.dim(`v${VERSION}`)}\n${pc.dim('Connect this machine and put its installed coding agents to work.')}`);
  void newerVersion().then((latest) => latest && console.log(pc.yellow(`\n${updateNotice(latest)}`)));

  for (;;) {
    const config = loadConfig();
    const service = await serviceState();
    if (config) console.log(pc.dim(`\nConnected as ${config.name}${service === 'running' ? ' · running in the background' : ''}.`));

    type Item = [string, () => Promise<'stay' | 'leave'>];
    const items: Item[] = [];
    if (!config) items.push(['Connect this machine', async () => (await connectMachine({}), 'leave')]);
    else if (service === 'running') items.push(['Show status', async () => (await showStatus(), 'stay')]);
    else {
      items.push(['Start taking work in this terminal', async () => (await startForeground(), 'leave')]);
      if (!VIA_NPX) items.push(['Run in the background', async () => (await startService(), 'stay')]);
    }
    items.push(
      ['Check coding agents', async () => {
        console.log('');
        printChecks(await detectMachine(), { installHints: true });
        return 'stay';
      }],
      ['Sign in to a coding agent', async () => {
        const machine = await detectMachine();
        if (!machine.runtimes.length) {
          console.log(pc.yellow(`\nNo supported coding agent is installed. Choose “Check coding agents” to see how to install one.`));
          return 'stay';
        }
        const agent = await choose('Choose an agent to sign in to', machine.runtimes.map(({ name, version, auth }) => `${name} ${pc.dim(version)}${auth === 'missing' ? pc.yellow(' · not signed in') : pc.dim(' · signed in')}`));
        if (agent >= 0) await launchLogin(machine.runtimes[agent]!.name);
        return 'stay';
      }],
    );
    if (config && service !== 'none') items.push(['Stop running in the background', async () => (await uninstallService(), console.log(`${pc.green('✓')} Stopped.`), 'stay')]);
    if (config) items.push(['Disconnect this machine', async () => (await disconnect(), 'stay')]);
    items.push(['Exit', async () => 'leave']);

    const selected = await choose('What would you like to do?', items.map(([label]) => label));
    if (selected < 0) continue;
    try {
      if ((await items[selected]![1]()) === 'leave') return;
    } catch (error) {
      console.error(pc.red(error instanceof Error ? error.message : String(error)));
    }
  }
}

async function disconnect(): Promise<void> {
  const config: SavedConfig | null = loadConfig();
  // The service would otherwise keep trying to start a runner that has no token.
  const removed = await uninstallService().catch(() => false);
  if (!config) {
    console.log(removed ? `${pc.green('✓')} Removed the background service. This machine wasn't connected.` : 'This machine is not connected.');
    return;
  }
  await call(config.api, '/runner/disconnect', z.unknown(), { token: config.token, body: {} }).catch(() => {
    console.log(pc.yellow("Couldn't reach plio; revoke the runner on the web as well."));
  });
  deleteConfig();
  console.log(`${pc.green('✓')} Disconnected ${config.name}${removed ? ' and removed the background service' : ''}.`);
}

const program = new Command()
  .name('plio')
  .description('Run plio AI employees on this machine with the coding agents already installed here.')
  .version(VERSION);

program
  .command('connect')
  .description('Connect this machine to your plio workspace, then start taking work')
  .option('--api <url>', 'plio API URL (or PLIO_API_URL)')
  .option('--token <token>', 'one-time join token from the web, for servers and CI')
  .option('--service', 'keep it running in the background without asking')
  .option('--no-start', 'connect only; run `plio start` later')
  .action(connectMachine);

program
  .command('start')
  .description('Start taking work in this terminal with the saved connection')
  .action(startForeground);

program
  .command('status')
  .description('Show the connection, the background service and which coding agents are ready')
  .action(showStatus);

program
  .command('agents')
  .description('List supported coding agents, whether each is ready here, and how to set it up')
  .action(async () => {
    console.log(pc.bold('Coding agents'));
    printChecks(await detectMachine(), { installHints: true });
  });

program
  .command('doctor')
  .description('Check coding agents in depth: shell, launchers and what each one reports')
  .action(async () => {
    console.log(pc.bold('Coding agents'));
    printChecks(await detectMachine(), { installHints: true });
    console.log(pc.bold('\nDetails'));
    for (const line of await diagnoseAgents()) console.log(`  ${pc.dim(line)}`);
  });

program
  .command('login <agent>')
  .description('Sign in to an installed coding agent (claude, codex, gemini, or opencode)')
  .action(async (agent: string) => launchLogin(agent));

const service = program.command('service').description('Run the runner in the background, starting when you sign in to this computer');
service
  .command('install')
  .description('Install and start the background service (run it again after updating)')
  .action(async () => {
    if (!loadConfig()) throw new Error(`Connect this machine first with \`${SELF} connect --no-start\`.`);
    if (!(await startService())) process.exit(1);
  });
service
  .command('uninstall')
  .description('Stop the background service and remove it. The machine stays connected')
  .action(async () => {
    console.log((await uninstallService()) ? `${pc.green('✓')} Stopped and removed the background service.` : 'The background service is not installed.');
  });
service
  .command('status')
  .description('Show whether the background service is running')
  .action(async () => {
    const state = await serviceState();
    console.log(`Background service: ${SERVICE_LABEL[state]}`);
    if (state !== 'none') console.log(pc.dim(`Log: ${currentPlan().log}`));
  });

program
  .command('disconnect')
  .description('Revoke this runner, remove its token and stop the background service')
  .action(disconnect);

const fail = (error: unknown) => {
  console.error(pc.red(error instanceof Error ? error.message : String(error)));
  process.exit(1);
};

if (process.argv.length <= 2 && interactive()) interactiveStart().catch(fail);
else program.parseAsync().catch(fail);
