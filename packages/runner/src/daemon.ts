// Keeps one outbound socket to plio and runs the work it assigns. No port is opened here.

import { watchFile } from 'node:fs';
import WebSocket from 'ws';
import pc from 'picocolors';
import { CLOSE_CODES, PROTOCOL_VERSION, ServerMessage, type MachineInfo, type RunEvent, type RunnerMessage, type RunnerSettings } from '@plio/protocol';
import { adapterFor } from './adapters/index.js';
import { AS_SERVICE, deleteConfig, recheckPath, SELF, type SavedConfig } from './config.js';
import { detectMachine } from './detect.js';
import { pickFolder, repoRoot } from './folders.js';
import { Job } from './job.js';
import { log } from './log.js';
import { recordPid, trimLog } from './service.js';
import { duration } from './ui.js';
import { newerVersion, updateNotice } from './update.js';

const HEARTBEAT_MS = 15_000;
const BACKOFF_MAX_MS = 30_000;
/** Agents get signed in and out while the runner is up; it looks again this often on its own. */
const RECHECK_MS = 15 * 60_000;
/** A second Ctrl+C within this long stops the runs that are going. */
const CONFIRM_STOP_MS = 5_000;

export const socketUrl = (api: string): string => `${api.replace(/^http/, 'ws')}/runner/ws`;

/** What the web shows of a machine's agents, to tell whether a fresh look found anything new. */
const agentsKey = (machine: MachineInfo): string => JSON.stringify(machine.runtimes.map(({ name, version, auth, sandbox }) => [name, version, auth, sandbox]));

/**
 * Stops for good. Under the background service an exit of 0 keeps it from restarting into the same
 * wall (a revoked token, say) every few seconds; it comes back at the next sign-in instead.
 */
function quit(code: number): never {
  process.exit(AS_SERVICE ? 0 : code);
}

export async function runDaemon(config: SavedConfig): Promise<never> {
  if (AS_SERVICE) {
    trimLog();
    recordPid();
  }
  const jobs = new Map<string, Job>();
  let settings: RunnerSettings = { name: config.name, concurrency: 1, paused: false };
  let webUrl: string | null = null;
  let socket: WebSocket | null = null;
  let heartbeat: NodeJS.Timeout | null = null;
  let attempt = 0;
  let stopping = false;
  let machine: MachineInfo | null = null;

  const send = (message: RunnerMessage): boolean => {
    if (socket?.readyState !== WebSocket.OPEN) return false;
    socket.send(JSON.stringify(message));
    return true;
  };

  const sendEvents = (runId: string, events: RunEvent[]) => send({ type: 'run.events', runId, events });
  const running = () => [...jobs.values()].filter((job) => !job.finished);
  const activeRunIds = () => running().map((job) => job.runId);
  const runLink = (runId: string) => (webUrl ? pc.dim(`${webUrl}/runs/${runId}`) : '');

  /** Open folder dialogs, by request. Only one at a time: a new one closes the last. */
  const picks = new Map<string, AbortController>();

  const failed = (requestId: string, error: unknown) =>
    send({ type: 'folders.failed', requestId, error: (error instanceof Error ? error.message : String(error)).slice(0, 500) });

  const pick = async (requestId: string, from: string | undefined) => {
    for (const open of picks.values()) open.abort();
    picks.clear();
    const controller = new AbortController();
    picks.set(requestId, controller);
    log.info('Opening a folder dialog for the web…');
    try {
      const path = await pickFolder(from, controller.signal);
      if (controller.signal.aborted) return;
      send({ type: 'folders.picked', requestId, path, root: path ? await repoRoot(path) : null });
    } catch (error) {
      if (!controller.signal.aborted) failed(requestId, error);
    } finally {
      picks.delete(requestId);
    }
  };

  /**
   * Looks for coding agents again and tells plio when something changed, or always when plio
   * asked. Checks that overlap share one look.
   */
  let looking: Promise<void> | null = null;
  const recheck = (requestId?: string): Promise<void> => {
    const look = (looking ??= (async () => {
      const before = machine;
      const now = await detectMachine();
      machine = now;
      if (before && agentsKey(before) !== agentsKey(now)) {
        for (const runtime of now.runtimes) {
          const was = before.runtimes.find((item) => item.name === runtime.name);
          if (!was) log.good(`Found ${runtime.name} ${runtime.version}.`);
          else if (was.auth === 'missing' && runtime.auth !== 'missing') log.good(`${runtime.name} is signed in now.`);
          else if (was.auth !== 'missing' && runtime.auth === 'missing') log.warn(`${runtime.name} is signed out.`);
        }
        for (const runtime of before.runtimes) if (!now.runtimes.some((item) => item.name === runtime.name)) log.warn(`${runtime.name} is gone from this machine.`);
        send({ type: 'machine', machine: now });
      }
    })().finally(() => {
      looking = null;
    }));
    return look.then(() => {
      if (requestId && machine) send({ type: 'machine', machine, requestId });
    });
  };

  const forgetSettled = () => {
    for (const [runId, job] of jobs) if (job.settled) jobs.delete(runId);
  };

  const assign = (message: Extract<ServerMessage, { type: 'run.assign' }>) => {
    const { job } = message;
    const reject = (reason: string) => {
      log.warn(`Turned down ${job.runId}: ${reason}`);
      send({ type: 'run.rejected', runId: job.runId, reason });
    };
    if (jobs.has(job.runId)) return; // Re-sent after a reconnect; already running here.
    if (settings.paused) return reject('This runner is paused.');
    if (running().length >= settings.concurrency) return reject('This runner is at its limit of runs at once.');
    if (!adapterFor(job.runtime)) return reject(`${job.runtime} isn't installed on this runner.`);

    const handle = new Job(job, settings.name, sendEvents);
    jobs.set(job.runId, handle);
    const startedAt = Date.now();
    log.info(`${pc.cyan('▸')} ${pc.bold(job.agent.name)} started “${job.title}” ${pc.dim(`· ${job.runtime}${job.repo ? ` · ${job.repo}` : ''}`)}`);
    if (webUrl) log.info(`  ${runLink(job.runId)}`);
    void handle.start().then(({ status, summary }) => {
      const took = duration(Date.now() - startedAt);
      if (status === 'done') log.good(`${pc.bold(job.agent.name)} finished “${job.title}” in ${took}`);
      else if (status === 'cancelled') log.warn(`“${job.title}” was stopped after ${took}`);
      else {
        log.error(`“${job.title}” failed after ${took}`);
        const why = summary.split('\n')[0]?.trim();
        if (why) log.info(`  ${pc.dim(why.length > 160 ? `${why.slice(0, 159)}…` : why)}`);
      }
      if (webUrl && status !== 'done') log.info(`  ${runLink(job.runId)}`);
    });
  };

  const onMessage = (raw: WebSocket.RawData) => {
    let message: ServerMessage;
    try {
      message = ServerMessage.parse(JSON.parse(raw.toString()));
    } catch {
      log.warn(`Ignored a message this version of the runner does not understand. Updating ${SELF} may fix this.`);
      return;
    }
    switch (message.type) {
      case 'welcome': {
        settings = message.settings;
        webUrl = message.webUrl?.replace(/\/+$/, '') ?? null;
        attempt = 0;
        // Name the workspace and its account: a runner keeps its token whoever is signed in on the web,
        // so "connected" here and an empty Runners page there usually means two different accounts.
        const where = message.workspace
          ? ` to ${pc.bold(message.workspace.name)}${message.workspace.account ? ` (${message.workspace.account})` : ''}`
          : '';
        log.good(`Connected as ${pc.bold(settings.name)}${where}${settings.paused ? pc.yellow(' (paused)') : ''}. Waiting for work.`);
        if (webUrl) log.info(pc.dim(`  ${webUrl}/runners/${message.runnerId}`));
        if (message.workspace?.account) {
          log.info(pc.dim(`  Not on your Runners page? Sign in there as ${message.workspace.account}, or run \`${SELF} disconnect\` then \`${SELF} connect\` to move this machine.`));
        }
        const ready = machine?.runtimes.filter((runtime) => runtime.auth !== 'missing') ?? [];
        if (machine && ready.length === 0) {
          log.warn(machine.runtimes.length
            ? `No coding agent here is signed in, so it can't take work yet. Run \`${SELF} login <agent>\` in another terminal; this runner notices.`
            : `No supported coding agent is installed, so it can't take work yet. Run \`${SELF} agents\` to see what to install.`);
        }
        for (const job of jobs.values()) job.resend();
        break;
      }
      case 'settings':
        if (message.settings.paused !== settings.paused) log.info(message.settings.paused ? 'Paused from the web. Running work finishes; new work waits.' : 'Resumed from the web.');
        if (message.settings.name !== settings.name) log.info(`Renamed to ${pc.bold(message.settings.name)} on the web.`);
        settings = message.settings;
        break;
      case 'run.assign':
        assign(message);
        break;
      case 'run.cancel':
        jobs.get(message.runId)?.cancel();
        break;
      case 'run.input':
        jobs.get(message.runId)?.input({ inputId: message.inputId, text: message.text, by: message.by });
        break;
      case 'folders.pick':
        void pick(message.requestId, message.from);
        break;
      case 'folders.cancel':
        picks.get(message.requestId)?.abort();
        break;
      case 'machine.refresh':
        log.info('Looking for coding agents again, as asked from the web…');
        void recheck(message.requestId).catch((error: unknown) => log.warn(`Couldn't check the coding agents: ${error instanceof Error ? error.message : String(error)}`));
        break;
      case 'events.ack':
        jobs.get(message.runId)?.ack(message.seq);
        forgetSettled();
        break;
      case 'revoked':
        log.error('This runner was revoked on the web. Removing its token from this machine.');
        for (const job of jobs.values()) job.cancel();
        deleteConfig();
        // Give process-tree cancellation time to escalate and report the run outcome.
        setTimeout(() => quit(1), 6_000);
    }
  };

  const connect = async () => {
    machine = await detectMachine();
    const ws = new WebSocket(socketUrl(config.api), { headers: { Authorization: `Bearer ${config.token}` } });
    socket = ws;

    ws.on('open', () => {
      send({ type: 'hello', protocol: PROTOCOL_VERSION, machine: machine!, activeRunIds: activeRunIds() });
      heartbeat = setInterval(() => send({ type: 'heartbeat', activeRunIds: activeRunIds() }), HEARTBEAT_MS);
    });
    ws.on('message', onMessage);
    ws.on('error', () => {
      // 'close' follows with the details.
    });
    ws.on('close', (code) => {
      if (heartbeat) clearInterval(heartbeat);
      heartbeat = null;
      socket = null;
      if (stopping) return;
      if (code === CLOSE_CODES.unauthorized) {
        log.error(`plio rejected this runner's token. Run \`${SELF} connect\` to connect it again.`);
        quit(1);
      }
      if (code === CLOSE_CODES.replaced) {
        log.error(`Another ${SELF} process connected with this token, so this one is stopping. Is the background service running? \`${SELF} status\` shows it.`);
        quit(1);
      }
      const delay = Math.min(BACKOFF_MAX_MS, 1_000 * 2 ** attempt++) * (0.75 + Math.random() * 0.5);
      log.warn(`Lost the connection to plio. Retrying in ${Math.round(delay / 1000)}s…`);
      setTimeout(() => void connect(), delay);
    });
  };

  const stop = (signal: string) => {
    stopping = true;
    const open = running();
    log.info(open.length ? `${signal}: stopping ${open.length} run(s)…` : `${signal}: stopping.`);
    for (const job of open) job.cancel();
    // Give process-tree cancellation time to escalate and report the run outcome.
    setTimeout(() => {
      socket?.close(1000);
      process.exit(0);
    }, open.length ? 6_000 : 200);
  };

  // Ctrl+C with work going asks first: a stray keypress shouldn't throw away a run.
  let confirmUntil = 0;
  process.on('SIGINT', () => {
    if (stopping) process.exit(1);
    const open = running();
    if (open.length === 0 || Date.now() < confirmUntil) return stop('Ctrl+C');
    confirmUntil = Date.now() + CONFIRM_STOP_MS;
    const titles = open.map((job) => `“${job.job.title}”`).join(', ');
    log.warn(`${open.length === 1 ? 'A run is' : `${open.length} runs are`} still going: ${titles}. Press Ctrl+C again within ${CONFIRM_STOP_MS / 1000}s to stop ${open.length === 1 ? 'it' : 'them'}.`);
  });
  process.on('SIGTERM', () => (stopping ? process.exit(1) : stop('SIGTERM')));

  // `plio login` touches this file once an agent is signed in, wherever it was run from.
  watchFile(recheckPath(), { interval: 2_000 }, (current, previous) => {
    if (current.mtimeMs > previous.mtimeMs) void recheck().catch(() => undefined);
  });
  setInterval(() => void recheck().catch(() => undefined), RECHECK_MS).unref();

  log.info(`Connecting to ${config.api}…`);
  void newerVersion().then((latest) => latest && log.warn(updateNotice(latest)));
  await connect();
  return new Promise<never>(() => {});
}
