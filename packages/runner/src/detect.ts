import { readFileSync } from 'node:fs';
import { arch, hostname, platform, userInfo } from 'node:os';
import type { MachineInfo, RunnerKind, RunnerRuntime } from '@plio/protocol';
import { adapters } from './adapters/index.js';
import { publicTarget } from './adapters/mcp.js';
import { VERSION } from './config.js';
import { exec } from './exec.js';
import { hasFolderPicker } from './folders.js';

async function osLabel(): Promise<string> {
  const cpu = arch();
  if (platform() === 'darwin') {
    const { stdout } = await exec('sw_vers', ['-productVersion'], { timeoutMs: 5_000 });
    return `macOS ${stdout.trim() || 'unknown'} · ${cpu}`;
  }
  if (platform() === 'linux') {
    try {
      const pretty = /^PRETTY_NAME="?([^"\n]+)"?/m.exec(readFileSync('/etc/os-release', 'utf8'))?.[1];
      if (pretty) return `${pretty} · ${cpu}`;
    } catch {
      // Fall through to the generic label.
    }
    return `Linux · ${cpu}`;
  }
  return `${platform()} · ${cpu}`;
}

function kind(): RunnerKind {
  if (process.env.CI) return 'CI';
  return platform() === 'linux' ? 'Server' : 'Laptop';
}

/** Only runtimes the runner has an adapter for are reported, so the web never offers work it can't do. */
export async function detectRuntimes(): Promise<RunnerRuntime[]> {
  const found = await Promise.all(adapters.map(async (adapter): Promise<RunnerRuntime | null> => {
    const runtime = await adapter.detect();
    if (!runtime) return null;
    // An adapter that checks its sandbox on this machine reports what it found; the rest report what they support.
    // MCP targets are masked here, the one place machine info is built, so no key in one leaves the machine.
    const mcpServers = runtime.mcpServers?.map((server) => ({ ...server, target: publicTarget(server.target) }));
    return { ...runtime, ...(mcpServers && { mcpServers }), sandbox: runtime.sandbox ?? adapter.sandbox, ...(adapter.steer ? { steer: true } : {}) };
  }));
  return found.filter((runtime): runtime is RunnerRuntime => runtime !== null);
}

export async function detectMachine(): Promise<MachineInfo> {
  const [os, runtimes, folderPicker] = await Promise.all([osLabel(), detectRuntimes(), hasFolderPicker()]);
  return {
    hostname: hostname().replace(/\.local$/, ''),
    os,
    kind: kind(),
    localUser: userInfo().username,
    version: VERSION,
    runtimes,
    folderPicker,
    recheck: true,
    goalFiles: true,
  };
}
