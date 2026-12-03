// Spawns a coding agent CLI for one run and turns its exit into the run's last event. Shared by
// every adapter, so stopping, limits and crash reporting behave the same whichever runtime runs.

import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { Writable } from 'node:stream';
import type { RunEventDraft } from '@plio/protocol';
import { childEnv, resolveCommand } from '../exec.js';
import { killProcessTree, processGroupOptions } from '../process-tree.js';
import { clip, LimitReached, type FinishedDraft } from './types.js';

export interface AgentProcess {
  /** How errors name the runtime, e.g. "Codex". */
  name: string;
  bin: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** Sent over stdin, so its length and content never meet argv parsing. */
  input: string;
  /**
   * Keeps stdin open after `input` and hands it over, so more messages can follow while the agent
   * works. The adapter then ends it when the conversation is over. Without this, stdin closes at once.
   */
  keepStdin?: (stdin: Writable) => void;
  emit: (event: RunEventDraft) => void;
  signal: AbortSignal;
  /** One line of stdout, already split. Returns the events it maps to. */
  onLine: (line: string) => RunEventDraft[];
  /** Checked after every line; returning a reason stops the run there. */
  overLimit?: () => LimitReached | null;
  /** One line of stderr. Returns events worth showing, e.g. a provider error the CLI only logs there. */
  onStderrLine?: (line: string) => RunEventDraft[];
  /** The finished event the output reported, if it got that far. Gets the exit code once it has exited. */
  finished: (code?: number | null) => FinishedDraft | null;
}

export function runAgentProcess(agent: AgentProcess): Promise<FinishedDraft> {
  const { signal, emit } = agent;

  return new Promise((resolve) => {
    const resolved = resolveCommand(agent.bin, agent.args);
    const child = spawn(resolved.command, resolved.args, {
      cwd: agent.cwd,
      // PWD follows cwd: some CLIs (opencode among them) take their folder from PWD, which would
      // otherwise still name wherever the runner itself was started.
      env: childEnv({ ...agent.env, PWD: agent.cwd }),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsVerbatimArguments: process.platform === 'win32' && resolved.windowsVerbatimArguments,
      ...processGroupOptions(),
    });
    let stderr = '';
    let stopping = false;
    let limit: LimitReached | null = null;
    let forceKill: NodeJS.Timeout | null = null;

    const stop = () => {
      if (stopping) return;
      stopping = true;
      killProcessTree(child);
      forceKill = setTimeout(() => killProcessTree(child, true), 5_000);
      forceKill.unref();
    };
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });

    child.stdin.on('error', () => {}); // The CLI may exit before reading its input; close() reports why.
    if (agent.keepStdin) {
      child.stdin.write(agent.input);
      agent.keepStdin(child.stdin);
    } else {
      child.stdin.end(agent.input);
    }
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-8_000);
    });
    const errLines = agent.onStderrLine ? createInterface({ input: child.stderr }) : null;
    errLines?.on('line', (line) => {
      for (const event of agent.onStderrLine!(line)) emit(event);
    });

    const lines = createInterface({ input: child.stdout });
    lines.on('line', (line) => {
      for (const event of agent.onLine(line)) emit(event);
      if (stopping) return;
      limit = agent.overLimit?.() ?? null;
      if (limit) stop();
    });

    child.on('error', (error) => {
      signal.removeEventListener('abort', stop);
      if (forceKill) clearTimeout(forceKill);
      resolve({ type: 'run.finished', status: 'failed', summary: `Couldn't start ${agent.name}: ${error.message}` });
    });

    child.on('close', (code) => {
      signal.removeEventListener('abort', stop);
      if (forceKill) clearTimeout(forceKill);
      lines.close();
      errLines?.close();
      const reason = limit ?? (signal.reason instanceof LimitReached ? signal.reason : null);
      if (reason) {
        resolve({ type: 'run.finished', status: 'failed', summary: reason.message, usage: agent.finished(code)?.usage });
        return;
      }
      if (stopping) {
        resolve({ type: 'run.finished', status: 'cancelled', summary: 'Stopped before it finished.' });
        return;
      }
      const finished = agent.finished(code);
      if (finished) {
        resolve(finished);
        return;
      }
      const tail = stderr.trim().split('\n').slice(-6).join('\n');
      if (tail) emit({ type: 'log', level: 'error', text: clip(tail, 4_000).text });
      resolve({ type: 'run.finished', status: 'failed', summary: `${agent.name} exited with code ${code ?? 'unknown'} before finishing.` });
    });
  });
}
