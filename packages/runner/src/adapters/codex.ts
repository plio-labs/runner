import { spawnSync } from 'node:child_process';
import { relative, sep } from 'node:path';
import type { RunnerRuntime } from '@plio/protocol';
import { childEnv, exec } from '../exec.js';
import { insideFolder, readInside } from '../paths.js';
import { CodexStreamParser, type FileSource } from './codex-stream.js';
import { runAgentProcess } from './process.js';
import { parseCodexMcpList } from './mcp.js';
import type { AdapterContext, FinishedDraft, RuntimeAdapter } from './types.js';

const BIN = process.env.PLIO_CODEX_BIN ?? 'codex';

/** The machine's MCP servers, as of the last detect. */
let knownServers: string[] = [];

/** Codex config keys can only be set with -c when they're plain words. */
const plainKey = (name: string) => /^[\w-]+$/.test(name);

export function codexArgs({ job }: Pick<AdapterContext, 'job'>, cwd: string, known: string[] = knownServers): string[] {
  const allowed = job.mcpServers ?? [];
  return [
    'exec',
    '--json',
    '--ephemeral',
    '--color', 'never',
    // Runs without a repository start in an empty folder.
    '--skip-git-repo-check',
    // The owner's own config (MCP servers, profiles, preferred model) stays out, unless the run was
    // given some of its MCP servers: then it loads, with every server it wasn't given switched off.
    ...(job.executionMode !== 'host'
      ? ['--ignore-user-config']
      : allowed.length
      ? known.filter((name) => !allowed.includes(name) && plainKey(name)).flatMap((name) => ['-c', `mcp_servers.${name}.enabled=false`])
      : ['--ignore-user-config']),
    '-C', cwd,
    '-c', 'approval_policy="never"',
    // Keep Codex in its workspace sandbox even when shell commands are enabled. Host access is
    // only used when the requester explicitly selected host mode.
    '--sandbox', job.executionMode === 'host' ? 'danger-full-access' : 'workspace-write',
    ...(job.executionMode !== 'host' ? ['-c', 'sandbox_workspace_write.network_access=false'] : []),
    ...(job.model ? ['--model', job.model] : []),
    // A TOML string; JSON's escapes are valid TOML.
    ...(job.agent.instructions ? ['-c', `developer_instructions=${JSON.stringify(job.agent.instructions)}`] : []),
    '-',
  ];
}

/**
 * Reads the worktree for diffs. The original is what git has at the commit the run started from.
 * A path outside the worktree, or a link that leads out of it, reads as empty: it is never opened.
 */
export const worktreeFiles = (cwd: string): FileSource => ({
  original(path) {
    const full = insideFolder(cwd, path);
    if (!full) return '';
    const rel = relative(cwd, full).split(sep).join('/');
    const shown = spawnSync('git', ['-C', cwd, 'show', `HEAD:${rel}`], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
    return shown.status === 0 ? shown.stdout : '';
  },
  current: (path) => readInside(cwd, path),
});

export const codex: RuntimeAdapter = {
  name: 'Codex',
  sandbox: 'native',
  // `codex exec --json` reports usage only once the turn is over, and never a price.
  limits: { spend: false, tokens: false },
  steer: false,
  cli: 'codex',
  loginCommand: async () => ({ bin: BIN, args: ['login'] }),
  shellOffNote: "Codex uses its workspace-write sandbox. Commands can change the run workspace; access outside it and network are restricted by Codex.",
  skillsDir: '.codex/skills',

  async detect(): Promise<RunnerRuntime | null> {
    const env = childEnv();
    const version = await exec(BIN, ['--version'], { env, timeoutMs: 10_000 });
    if (version.code !== 0) return null;
    const semver = /\d+\.\d+\.\d+/.exec(version.stdout)?.[0] ?? version.stdout.trim();
    const [status, mcp] = await Promise.all([exec(BIN, ['login', 'status'], { env, timeoutMs: 10_000 }), exec(BIN, ['mcp', 'list', '--json'], { env, timeoutMs: 20_000 })]);
    // Servers whose names can't be switched off one by one aren't offered, so none can slip into a run.
    const mcpServers = mcp.code === 0 ? parseCodexMcpList(mcp.stdout).filter((server) => plainKey(server.name)) : [];
    knownServers = mcpServers.map((server) => server.name);
    const text = status.stdout + status.stderr;
    const signedIn = Boolean(process.env.CODEX_API_KEY) || (/logged in/i.test(text) && !/not logged in/i.test(text));
    return { name: this.name, version: semver, auth: signedIn ? 'local-login' : 'missing', mcpServers };
  },

  run({ job, cwd, cwdLabel, emit, signal }: AdapterContext): Promise<FinishedDraft> {
    const parser = new CodexStreamParser(cwd, cwdLabel, worktreeFiles(cwd), job.model ?? 'codex default');
    return runAgentProcess({
      name: this.name,
      bin: BIN,
      args: codexArgs({ job }, cwd),
      cwd,
      input: job.prompt,
      emit,
      signal,
      onLine: (line) => parser.push(line),
      finished: () => parser.finished,
    });
  },
};
