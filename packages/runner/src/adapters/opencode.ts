// OpenCode (opencode.ai). Found however it was installed (curl script, npm/pnpm/bun/yarn, Homebrew,
// Scoop/Chocolatey/WinGet, mise/asdf/Nix, AUR, or the CLI bundled with the desktop app), as long as
// the binary speaks `opencode run --format json`.
//
// Each run gets its own throwaway session database, no plugins of the owner's, and an inline config
// (OPENCODE_CONFIG_CONTENT, which outranks the owner's and the repository's config) that sets what
// the run may do: shell commands only when the run allows them, no leaving the worktree, no web,
// only the MCP servers it was given, and only workspace or repository skills.

import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { McpServer, RunnerRuntime } from '@plio/protocol';
import { childEnv, exec } from '../exec.js';
import { locateExecutable, pathWith, type Located } from '../locate.js';
import { OpencodeStreamParser } from './opencode-stream.js';
import { runAgentProcess } from './process.js';
import { worktreeFiles } from './codex.js';
import { LimitReached, type AdapterContext, type FinishedDraft, type RuntimeAdapter } from './types.js';

/** The binary the last detect settled on. */
let located: Located | null = null;
/** The machine's MCP servers, as of the last detect. */
let knownServers: string[] = [];

/** Where the desktop app keeps the CLI it bundles. It is only used if it can run headless jobs. */
function desktopCliPaths(home: string): string[] {
  const exe = process.platform === 'win32' ? 'opencode-cli.exe' : 'opencode-cli';
  const apps = ['OpenCode', 'OpenCode Beta', 'ai.opencode.desktop', 'ai.opencode.desktop.beta'];
  if (process.platform === 'darwin') {
    return [
      ...['/Applications', join(home, 'Applications')].flatMap((dir) => ['OpenCode', 'OpenCode Beta'].map((app) => join(dir, `${app}.app`, 'Contents', 'Resources', exe))),
      ...apps.map((app) => join(home, 'Library', 'Application Support', app, 'cli', '*', exe)),
    ];
  }
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA ?? join(home, 'AppData', 'Local');
    const roaming = process.env.APPDATA ?? join(home, 'AppData', 'Roaming');
    return [
      ...['OpenCode', 'OpenCode Beta'].map((app) => join(local, 'Programs', app, 'resources', exe)),
      ...apps.map((app) => join(roaming, app, 'cli', '*', exe)),
    ];
  }
  const config = process.env.XDG_CONFIG_HOME ?? join(home, '.config');
  return [
    ...['OpenCode', 'OpenCode Beta', 'opencode'].map((app) => join('/opt', app, 'resources', exe)),
    ...apps.map((app) => join(config, app, 'cli', '*', exe)),
  ];
}

interface Probe {
  key: string;
  version: string | null;
}
/** What each binary turned out to be, keyed by its real path and mtime, so re-detecting is cheap. */
const probes = new Map<string, Probe>();

const probeKey = (path: string): string => {
  try {
    return `${realpathSync(path)}:${statSync(path).mtimeMs}`;
  } catch {
    return path;
  }
};

/** The version a binary reports, or null if it can't drive the headless mode this adapter uses. */
export async function probeOpencode(path: string): Promise<string | null> {
  const key = probeKey(path);
  const cached = probes.get(path);
  if (cached?.key === key) return cached.version;
  const env = childEnv({ PATH: pathWith(path) });
  const out = await exec(path, ['--version'], { env, timeoutMs: 15_000 });
  const text = out.code === 0 ? (out.stdout.trim().split(/\r?\n/).pop() ?? '') : '';
  let version: string | null = text ? (/\d+\.\d+\.\d+(?:-[\w.-]+)?/.exec(text)?.[0] ?? text) : null;
  // Every OpenCode 1 release has `run --format json`. OpenCode 2 and the desktop app's CLI may not:
  // check rather than assume.
  if (version && !/^1\.\d+\.\d+$/.test(version)) {
    const help = await exec(path, ['run', '--help'], { env, timeoutMs: 20_000 });
    if (help.code !== 0 || !/--format/.test(help.stdout + help.stderr)) version = null;
  }
  probes.set(path, { key, version });
  return version;
}

export function locateOpencode(): Promise<Located | null> {
  return locateExecutable({
    names: ['opencode'],
    envVar: 'PLIO_OPENCODE_BIN',
    installDirs: (home) => [
      // The curl installer, including the folders older versions of it honoured.
      ...(process.env.OPENCODE_INSTALL_DIR ? [process.env.OPENCODE_INSTALL_DIR] : []),
      ...(process.env.XDG_BIN_DIR ? [process.env.XDG_BIN_DIR] : []),
      join(home, '.opencode', 'bin'),
    ],
    packageManagers: true,
    bundledPaths: desktopCliPaths,
    accept: async (path) => (await probeOpencode(path)) !== null,
  });
}

interface OpencodeConfig {
  model?: string;
  mcp?: Record<string, { type?: string; url?: string; command?: string[] | string; enabled?: boolean }>;
}

/** The config opencode would use in `cwd`: the owner's, any OPENCODE_CONFIG, and the folder's own. */
async function resolvedConfig(bin: string, cwd: string, env: NodeJS.ProcessEnv): Promise<OpencodeConfig> {
  const result = await exec(bin, ['debug', 'config', '--pure'], { cwd, env: { ...env, PWD: cwd }, timeoutMs: 30_000 });
  if (result.code !== 0) return {};
  try {
    return JSON.parse(result.stdout.slice(result.stdout.indexOf('{'))) as OpencodeConfig;
  } catch {
    return {};
  }
}

const mcpServers = (config: OpencodeConfig): McpServer[] =>
  Object.entries(config.mcp ?? {})
    .filter(([, server]) => server.enabled !== false)
    .map(([name, server]) => ({
      name,
      target: (server.url ?? (Array.isArray(server.command) ? server.command.join(' ') : (server.command ?? ''))).slice(0, 400),
      status: 'unknown' as const,
    }));

/** Skills the repository brings itself, in the folders opencode reads for this run. */
function repoSkills(cwd: string): string[] {
  try {
    return readdirSync(join(cwd, '.opencode', 'skills'), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && existsSync(join(cwd, '.opencode', 'skills', entry.name, 'SKILL.md')))
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

type Rule = 'allow' | 'deny';

/** The run's rules, laid over every config opencode loads. Object keys deep-merge; ours win. */
export function opencodeConfig(
  job: AdapterContext['job'],
  { servers = [], skills = [], instructions }: { servers?: string[]; skills?: string[]; instructions?: string } = {},
): Record<string, unknown> {
  const allowedMcp = new Set(job.mcpServers ?? []);
  const shell: Rule = job.allowCommands ? 'allow' : 'deny';
  const skillNames = [...new Set([...(job.skills ?? []).map((skill) => skill.name), ...skills])];
  const guard = {
    bash: shell,
    external_directory: 'deny',
    webfetch: 'deny',
    websearch: 'deny',
    // The owner's own agents bring their own prompts and permissions; only the built-in helpers run.
    task: { '*': 'deny', general: 'allow', explore: 'allow' },
    skill: skillNames.length ? { '*': 'deny', ...Object.fromEntries(skillNames.map((name) => [name, 'allow'])) } : 'deny',
  };
  return {
    $schema: 'https://opencode.ai/config.json',
    autoupdate: false,
    share: 'disabled',
    // opencode otherwise keeps a git snapshot of every worktree under the owner's data folder.
    snapshot: false,
    permission: { ...guard, edit: 'allow', question: 'deny', doom_loop: 'deny' },
    // Agent rules outrank global ones, so the same guard goes on every agent a run can use.
    agent: Object.fromEntries(['build', 'general', 'explore'].map((name) => [name, { permission: guard }])),
    mcp: Object.fromEntries(servers.filter((name) => !allowedMcp.has(name)).map((name) => [name, { enabled: false }])),
    ...(instructions ? { instructions: [instructions] } : {}),
  };
}

export function opencodeArgs(job: AdapterContext['job'], cwd: string): string[] {
  return [
    'run',
    '--format', 'json',
    // opencode otherwise takes its folder from PWD, which can still name the runner's own folder.
    '--dir', cwd,
    // No plugins of the owner's: they can run hooks on every tool call.
    '--pure',
    '--agent', 'build',
    // Provider errors and retries only reach the logs; they're picked out of stderr.
    '--print-logs', '--log-level', 'ERROR',
    ...(job.model?.includes('/') ? ['--model', job.model] : []),
  ];
}

/** opencode retries provider errors quietly; this surfaces each distinct one once. */
export function stderrReporter(): (line: string) => import('@plio/protocol').RunEventDraft[] {
  const seen = new Set<string>();
  return (line) => {
    if (!/level=ERROR/.test(line) || !/message="stream error"/.test(line)) return [];
    const error = /error\.error="((?:[^"\\]|\\.)*)"/.exec(line)?.[1]?.replace(/\\"/g, '"') ?? '';
    const text = error.replace(/^AI_\w+: /, '').replace(/^Failed after \d+ attempts\. Last error: /, '').slice(0, 500);
    if (!text || seen.has(text)) return [];
    seen.add(text);
    return [{ type: 'log', level: 'warn', text: `OpenCode's provider returned an error, and it may keep retrying: ${text}` }];
  };
}

const formatTokens = (tokens: number): string =>
  tokens >= 1_000_000 ? `${+(tokens / 1_000_000).toFixed(1)}M` : `${Math.round(tokens / 1_000)}K`;

export const opencode: RuntimeAdapter = {
  name: 'OpenCode',
  sandbox: 'unsupported',
  // Every step reports its tokens and price as it ends.
  limits: { spend: true, tokens: true },
  steer: false,
  cli: 'opencode',
  async loginCommand() {
    const found = located ?? (located = await locateOpencode());
    return found ? { bin: found.path, args: ['auth', 'login'] } : null;
  },
  shellOffNote: 'Shell commands are off for this run. OpenCode can read and edit files only.',
  skillsDir: '.opencode/skills',

  async detect(): Promise<RunnerRuntime | null> {
    located = await locateOpencode();
    if (!located) return null;
    const env = childEnv({ PATH: pathWith(located.path) });
    // From a neutral folder, so one project's servers aren't mistaken for the machine's.
    const [version, config] = await Promise.all([probeOpencode(located.path), resolvedConfig(located.path, tmpdir(), env)]);
    if (!version) return null;
    const servers = mcpServers(config);
    knownServers = servers.map((server) => server.name);
    // opencode ships free models that need no sign-in, so it can always take a run. Runs on a
    // provider that isn't signed in fail with a message saying how to fix it.
    return { name: this.name, version, auth: 'local-login', mcpServers: servers };
  },

  async run({ job, cwd, cwdLabel, emit, signal }: AdapterContext): Promise<FinishedDraft> {
    const bin = (located ??= await locateOpencode())?.path;
    if (!bin) return { type: 'run.finished', status: 'failed', summary: "OpenCode isn't installed on this runner any more." };

    const scratch = mkdtempSync(join(tmpdir(), 'plio-opencode-'));
    const cleanup = () => rmSync(scratch, { recursive: true, force: true });
    try {
      let instructions: string | undefined;
      if (job.agent.instructions) {
        instructions = join(scratch, 'plio-instructions.md');
        writeFileSync(instructions, `# plio agent instructions\n\n${job.agent.instructions.trim()}\n`);
      }
      const env: NodeJS.ProcessEnv = {
        PATH: pathWith(bin),
        // A session database of the run's own, so runs stay out of the owner's history.
        OPENCODE_DB: join(scratch, 'opencode.db'),
        OPENCODE_DISABLE_AUTOUPDATE: '1',
        OPENCODE_DISABLE_TERMINAL_TITLE: '1',
        // The owner's Claude Code memory and Claude/agents skills belong to other tools.
        OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: '1',
        OPENCODE_DISABLE_EXTERNAL_SKILLS: '1',
      };
      const config = await resolvedConfig(bin, cwd, childEnv(env));
      const servers = [...new Set([...knownServers, ...Object.keys(config.mcp ?? {})])];
      env.OPENCODE_CONFIG_CONTENT = JSON.stringify(opencodeConfig(job, { servers, skills: repoSkills(cwd), instructions }));

      if (job.model && !job.model.includes('/')) {
        emit({ type: 'log', level: 'warn', text: `OpenCode names models as provider/model, so "${job.model}" was ignored and its default model was used.` });
      }
      const model = job.model?.includes('/') ? job.model : (config.model ?? 'opencode default');
      const parser = new OpencodeStreamParser(cwd, cwdLabel, worktreeFiles(cwd), model);

      return await runAgentProcess({
        name: this.name,
        bin,
        args: opencodeArgs(job, cwd),
        cwd,
        env,
        input: job.prompt,
        emit,
        signal,
        onLine: (line) => parser.push(line),
        onStderrLine: stderrReporter(),
        overLimit: () => {
          if (job.maxTokens && parser.tokensUsed >= job.maxTokens) return new LimitReached(`Stopped at ${formatTokens(job.maxTokens)} tokens, this run's token limit.`);
          if (job.maxBudgetUsd && parser.costUsd >= job.maxBudgetUsd) return new LimitReached(`Stopped at $${job.maxBudgetUsd}, this run's spend limit.`);
          return null;
        },
        finished: (code) => (code === undefined ? null : parser.finish(code)),
      });
    } finally {
      cleanup();
    }
  },
};

/** Providers signed in through `opencode auth login`. Env-var keys work too and aren't listed here. */
export function opencodeCredentials(): string[] {
  try {
    const file = join(process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'), 'opencode', 'auth.json');
    return Object.keys(JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>);
  } catch {
    return [];
  }
}
