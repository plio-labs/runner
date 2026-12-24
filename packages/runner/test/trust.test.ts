// Tests behind the claims in docs/what-the-runner-does.md. When one of these fails, the code no longer
// does what that document promises: fix the code, or change the document in the same pull request.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MachineInfo, RunEvent, RunnerMessage, ServerMessage, type RunJob } from '@plio/protocol';
import { claudeArgs } from '../src/adapters/claude-code.js';
import { codexArgs, worktreeFiles } from '../src/adapters/codex.js';
import { geminiArgs, GeminiStreamParser } from '../src/adapters/gemini-cli.js';
import { publicTarget } from '../src/adapters/mcp.js';
import { opencodeArgs } from '../src/adapters/opencode.js';
import { VERSION } from '../src/config.js';
import { Job } from '../src/job.js';
import { readInside } from '../src/paths.js';

process.env.PLIO_HOME = mkdtempSync(join(tmpdir(), 'plio-trust-'));

const SRC = join(__dirname, '../src');
const DOCS = join(__dirname, '../../../docs');

/** Every source file, relative to src/, with its text. */
const sources = (dir = SRC): { file: string; text: string }[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return entry.name.endsWith('.ts') ? [{ file: relative(SRC, path).split('\\').join('/'), text: readFileSync(path, 'utf8') }] : [];
  });

const filesMatching = (pattern: RegExp): string[] => sources().filter(({ text }) => pattern.test(text)).map(({ file }) => file).sort();

const job = (extra: Partial<RunJob> = {}): RunJob => ({ runId: `run_${Math.random().toString(36).slice(2)}`, title: 't', prompt: 'p', agent: { slug: 'a', name: 'A' }, runtime: 'Claude Code', allowCommands: false, ...extra });

const typesOf = (union: { options: readonly { shape: { type: { value: unknown } } }[] }): string[] => union.options.map((option) => String(option.shape.type.value));

describe('outbound only', () => {
  it('opens no port: nothing in src creates a server or listens', () => {
    expect(filesMatching(/createServer|\.listen\(|WebSocketServer|from 'node:(net|http|https|dgram|http2)'/)).toEqual([]);
  });
});

describe('folders stay on the machine', () => {
  it('reads directories only to find agent binaries and a run folder’s own skills, never to answer the web', () => {
    // A new entry here needs a reason in docs/what-the-runner-does.md: nothing it reads may reach the socket.
    expect(filesMatching(/\breaddir(Sync)?\(|\bopendir(Sync)?\(|\bglob(Sync)?\(/)).toEqual(['adapters/opencode.ts', 'locate.ts']);
  });

  it('answers a folder request with one path or none, never a list', () => {
    const picked = RunnerMessage.options.find((option) => option.shape.type.value === 'folders.picked')!;
    expect(Object.keys(picked.shape).sort()).toEqual(['path', 'requestId', 'root', 'type']);
    expect(RunnerMessage.safeParse({ type: 'folders.picked', requestId: 'r', path: ['/a', '/b'], root: null }).success).toBe(false);
  });
});

describe('what goes up is pinned', () => {
  // Changing any of these lists changes what leaves the machine. Update docs/what-the-runner-does.md
  // and docs/PROTOCOL.md in the same change.
  it('the runner sends these messages and no others', () => {
    expect(typesOf(RunnerMessage)).toEqual(['hello', 'heartbeat', 'run.events', 'run.rejected', 'folders.picked', 'folders.failed', 'machine']);
  });

  it('machine info has these fields and no others', () => {
    expect(Object.keys(MachineInfo.shape)).toEqual(['hostname', 'os', 'kind', 'localUser', 'version', 'runtimes', 'folderPicker', 'recheck', 'goalFiles']);
  });

  it('run events are these types', () => {
    expect(typesOf(RunEvent)).toEqual(['run.started', 'message', 'tool.call', 'tool.result', 'command', 'file.change', 'pr.proposed', 'changes.collected', 'approval.requested', 'approval.decided', 'log', 'turn.ended', 'run.finished']);
  });

  it('the protocol doc covers every message in both directions and every event', () => {
    const doc = readFileSync(join(DOCS, 'PROTOCOL.md'), 'utf8');
    for (const type of [...typesOf(RunnerMessage), ...typesOf(ServerMessage), ...typesOf(RunEvent)]) expect(doc, type).toContain(`\`${type}\``);
  });

  it('the trust doc covers every message the runner sends', () => {
    const doc = readFileSync(join(DOCS, 'what-the-runner-does.md'), 'utf8');
    for (const type of typesOf(RunnerMessage)) expect(doc, type).toContain(`\`${type}\``);
  });
});

describe('MCP server targets', () => {
  it('keeps the address and drops credentials from URLs', () => {
    expect(publicTarget('https://user:pw@mcp.example.com/v1/sse?api_key=abc123#x')).toBe('https://mcp.example.com/v1/sse');
    expect(publicTarget('https://mcp.notion.com/mcp')).toBe('https://mcp.notion.com/mcp');
    expect(publicTarget('https://hooks.example.com/k/9f8e7d6c5b4a39281706f5e4')).toBe('https://hooks.example.com/k/••••');
  });

  it('masks credentials in commands: flags, assignments, headers and known key shapes', () => {
    expect(publicTarget('npx -y @acme/mcp --api-key abc123 --verbose')).toBe('npx -y @acme/mcp --api-key •••• --verbose');
    expect(publicTarget('npx @acme/mcp --token=abc123')).toBe('npx @acme/mcp --token=••••');
    expect(publicTarget('env GITHUB_TOKEN=abc123 npx server-github')).toBe('env GITHUB_TOKEN=•••• npx server-github');
    expect(publicTarget('mcp-remote https://x.dev --header Authorization: Bearer abc.def')).not.toContain('abc.def');
    expect(publicTarget('node server.js ghp_abcdefghijklmnopqrstuvwxyz0123')).toBe('node server.js ••••');
  });

  it('leaves an ordinary command alone', () => {
    expect(publicTarget('npx -y @modelcontextprotocol/server-filesystem ./docs')).toBe('npx -y @modelcontextprotocol/server-filesystem ./docs');
  });
});

describe('files outside the run folder', () => {
  const repo = () => {
    const root = mkdtempSync(join(tmpdir(), 'plio-paths-'));
    const run = join(root, 'run');
    mkdirSync(run);
    writeFileSync(join(root, 'secret.txt'), 'outside\n');
    writeFileSync(join(run, 'a.txt'), 'inside\n');
    symlinkSync(join(root, 'secret.txt'), join(run, 'link.txt'));
    execFileSync('git', ['init', '-q', run]);
    execFileSync('git', ['-C', run, '-c', 'user.name=t', '-c', 'user.email=t@t', 'add', 'a.txt']);
    execFileSync('git', ['-C', run, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base']);
    return { root, run };
  };

  it('reads a file inside, by absolute or relative path', () => {
    const { run } = repo();
    expect(readInside(run, join(run, 'a.txt'))).toBe('inside\n');
    expect(readInside(run, 'a.txt')).toBe('inside\n');
  });

  it('never reads outside: not with .., not by absolute path, not through a link the agent made', () => {
    const { root, run } = repo();
    expect(readInside(run, '../secret.txt')).toBe('');
    expect(readInside(run, join(root, 'secret.txt'))).toBe('');
    expect(readInside(run, 'link.txt')).toBe('');
  });

  it('builds Codex and OpenCode diffs from inside the worktree only', () => {
    const { root, run } = repo();
    const files = worktreeFiles(run);
    expect(files.original(join(run, 'a.txt'))).toBe('inside\n');
    expect(files.current(join(run, 'a.txt'))).toBe('inside\n');
    expect(files.current(join(root, 'secret.txt'))).toBe('');
    expect(files.current(join(run, 'link.txt'))).toBe('');
    expect(files.original(join(root, 'secret.txt'))).toBe('');
  });

  it('gives a Gemini write outside the run folder no diff of that file', () => {
    const { root, run } = repo();
    const parser = new GeminiStreamParser(run, 'run');
    const outside = join(root, 'secret.txt');
    parser.push(JSON.stringify({ type: 'tool_use', tool_name: 'write_file', tool_id: 't1', parameters: { file_path: outside, content: 'x' } }));
    const events = parser.push(JSON.stringify({ type: 'tool_result', tool_id: 't1', status: 'success', output: 'ok' }));
    expect(JSON.stringify(events)).not.toContain('outside');
    expect(events.some((event) => event.type === 'file.change')).toBe(false);
  });
});

describe('the GitHub token', () => {
  const token = 'ghs_runnerOnlyToken0123456789abcdef';

  it('is never handed to an agent on its command line', () => {
    const withToken = job({ repo: 'acme/web', githubToken: token, allowCommands: true, mcpServers: ['x'] });
    for (const args of [claudeArgs({ job: withToken }, ['x']), codexArgs({ job: withToken }, '/w', ['x']), geminiArgs(withToken), opencodeArgs(withToken, '/w')]) {
      expect(args.join(' ')).not.toContain(token);
    }
  });

  it('is read only by the runner’s own clone and fetch', () => {
    expect(filesMatching(/githubToken/)).toEqual(['workspace.ts']);
    const workspace = readFileSync(join(SRC, 'workspace.ts'), 'utf8');
    // Only the clone and the fetch pass it; the agent's worktree commands never do.
    expect(workspace.match(/job\.githubToken/g)).toHaveLength(2);
    expect(workspace).toContain("GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null'");
  });

  it('is never used to push: the runner has no git push, so a person opens every pull request on plio', () => {
    expect(filesMatching(/['"]push['"]|git push/)).toEqual([]);
  });
});

describe('sandbox by default', () => {
  it('fails a run that asks for a sandbox on a runtime without one, before any folder is made', async () => {
    const events: RunEvent[] = [];
    const handle = new Job(job({ runtime: 'OpenCode' }), 'laptop', (_, batch) => (events.push(...batch), true));
    const finished = await handle.start();
    expect(finished).toMatchObject({ status: 'failed' });
    expect(finished.summary).toContain('does not have a supported native sandbox');
    expect(events.some((event) => event.type === 'run.started')).toBe(false);
    expect(existsSync(join(process.env.PLIO_HOME!, 'work', handle.runId))).toBe(false);
  });

  it('turns on Gemini CLI’s sandbox unless host access is chosen, and keeps shell off unless allowed', () => {
    expect(geminiArgs(job())).toContain('--sandbox');
    expect(geminiArgs(job({ executionMode: 'host' }))).not.toContain('--sandbox');
    expect(geminiArgs(job())).toEqual(expect.arrayContaining(['--approval-mode', 'auto_edit', '--extensions', 'none']));
    expect(geminiArgs(job({ allowCommands: true }))).toEqual(expect.arrayContaining(['--approval-mode', 'yolo']));
  });
});

describe('release', () => {
  it('reports the version it was published as', () => {
    const pkg = JSON.parse(readFileSync(join(__dirname, '../package.json'), 'utf8')) as { version: string };
    expect(VERSION).toBe(pkg.version);
  });
});
