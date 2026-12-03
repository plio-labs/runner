// One answer to "can this machine take work?", shared by status, agents, doctor and connect.
// It reads the same detection the web is sent, so the terminal and the runner's page agree.

import { platform } from 'node:os';
import pc from 'picocolors';
import type { RunnerRuntime } from '@plio/protocol';
import { adapters } from './adapters/index.js';
import { SELF } from './config.js';

export interface AgentCheck {
  name: string;
  cli: string;
  state: 'ready' | 'sign-in' | 'missing';
  version?: string;
  /** How its work is paid for, when it's ready. */
  auth?: string;
  /** The one command that moves it forward. */
  fix?: string;
}

const npm = (): string => (platform() === 'win32' ? 'npm.cmd' : 'npm');

const INSTALL: Record<string, () => string> = {
  claude: () => `${npm()} install --global @anthropic-ai/claude-code`,
  codex: () => `${npm()} install --global @openai/codex`,
  gemini: () => `${npm()} install --global @google/gemini-cli`,
  opencode: () => (platform() === 'win32' ? 'npm.cmd install --global opencode-ai' : 'curl -fsSL https://opencode.ai/install | bash'),
};

/** Every agent the runner supports, with where each one stands on this machine. */
export function checkAgents(runtimes: RunnerRuntime[]): AgentCheck[] {
  return adapters.map(({ name, cli }): AgentCheck => {
    const runtime = runtimes.find((item) => item.name === name);
    if (!runtime) return { name, cli, state: 'missing', fix: INSTALL[cli]?.() };
    if (runtime.auth === 'missing') return { name, cli, state: 'sign-in', version: runtime.version, fix: `${SELF} login ${cli}` };
    return { name, cli, state: 'ready', version: runtime.version, auth: runtime.auth === 'workspace-key' ? 'workspace key' : 'signed in' };
  });
}

export const readyAgents = (checks: AgentCheck[]): AgentCheck[] => checks.filter((check) => check.state === 'ready');

/**
 * The checklist, one agent per line with its next step under it. An agent that isn't installed is
 * only a problem when nothing else is ready, so its install command shows then, or when asked for.
 */
export function renderChecks(checks: AgentCheck[], options: { installHints?: boolean } = {}): string[] {
  const noneReady = readyAgents(checks).length === 0;
  const width = Math.max(...checks.map((check) => check.name.length));
  const lines: string[] = [];
  for (const check of checks) {
    const name = check.name.padEnd(width);
    if (check.state === 'ready') lines.push(`${pc.green('✓')} ${name}  ${pc.dim(`${check.version} · ${check.auth}`)}`);
    else if (check.state === 'sign-in') {
      lines.push(`${pc.yellow('!')} ${name}  ${pc.dim(`${check.version} ·`)} ${pc.yellow('not signed in')}`);
      lines.push(`  ${' '.repeat(width)}  ${pc.dim('Sign in:')} ${check.fix}`);
    } else {
      lines.push(`${pc.dim('–')} ${pc.dim(name)}  ${pc.dim('not installed')}`);
      if (check.fix && (noneReady || options.installHints)) lines.push(`  ${' '.repeat(width)}  ${pc.dim('Install:')} ${check.fix}`);
    }
  }
  return lines;
}

/** What it all adds up to, in one line. */
export function verdict(checks: AgentCheck[]): string {
  const ready = readyAgents(checks);
  if (ready.length) return `${pc.green('Ready')} to take work with ${ready.map((check) => check.name).join(', ')}.`;
  return checks.some((check) => check.state === 'sign-in')
    ? pc.yellow("Can't take work yet: sign in to an agent above.")
    : pc.yellow("Can't take work yet: install one of the agents above and sign in to it.");
}
