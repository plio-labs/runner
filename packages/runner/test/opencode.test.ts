import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { RunJob } from '@plio/protocol';
import { OpencodeStreamParser, friendlyOpencodeError } from '../src/adapters/opencode-stream.js';
import { opencodeArgs, opencodeConfig, stderrReporter } from '../src/adapters/opencode.js';
import type { FileSource } from '../src/adapters/codex-stream.js';
import { expandGlob, locateExecutable } from '../src/locate.js';

const CWD = '/work/run_test';
const files = (original: Record<string, string>, current: Record<string, string>): FileSource => ({
  original: (path) => original[path] ?? '',
  current: (path) => current[path] ?? '',
});
const line = (type: string, data: object) => JSON.stringify({ type, timestamp: 1, sessionID: 'ses_1', ...data });
const tool = (name: string, state: object, callID = `call_${name}`) => line('tool_use', { part: { type: 'tool', tool: name, callID, state } });
const step = (tokens: object, cost: number) => line('step_finish', { part: { type: 'step-finish', reason: 'tool-calls', cost, tokens } });

const job = (overrides: Partial<RunJob> = {}): RunJob => ({ runId: 'r', title: 't', prompt: 'p', agent: { slug: 'a', name: 'A' }, runtime: 'OpenCode', allowCommands: false, ...overrides });

describe('OpencodeStreamParser', () => {
  it('shows text as the agent speaking, and finds a PR link', () => {
    const parser = new OpencodeStreamParser(CWD, 'acme/web @ main', files({}, {}), 'anthropic/claude-sonnet-4-5');
    expect(parser.push(line('text', { part: { type: 'text', text: ' Opened https://github.com/acme/web/pull/12 \n' } }))).toEqual([
      { type: 'message', role: 'agent', text: 'Opened https://github.com/acme/web/pull/12' },
    ]);
    expect(parser.finish(0)).toMatchObject({ status: 'done', prUrl: 'https://github.com/acme/web/pull/12' });
  });

  it('reports a shell command with its exit code and output, without the metadata note', () => {
    const parser = new OpencodeStreamParser(CWD, 'acme/web @ main', files({}, {}), 'm');
    const events = parser.push(tool('bash', { status: 'completed', input: { command: 'npm test' }, output: '1 failing\n\n<shell_metadata>\nexit 1\n</shell_metadata>', metadata: { exit: 1 }, time: { start: 100, end: 350 } }));
    expect(events).toEqual([{ type: 'command', cmd: 'npm test', cwd: 'acme/web @ main', exitCode: 1, durationMs: 250, output: '1 failing' }]);
  });

  it('says a blocked command was blocked', () => {
    const parser = new OpencodeStreamParser(CWD, 'x', files({}, {}), 'm');
    const events = parser.push(tool('bash', { status: 'error', input: { command: 'rm -rf /' }, error: 'The user has specified a rule which prevents you from using this specific tool call.', time: { start: 0, end: 1 } }));
    expect(events).toEqual([{ type: 'log', level: 'warn', text: 'Blocked `rm -rf /`: shell commands are off for this run.' }]);
  });

  it('diffs edits and writes against git, then each against the last', () => {
    const path = `${CWD}/src/a.ts`;
    const current: Record<string, string> = { [path]: 'one\nTWO\n' };
    const parser = new OpencodeStreamParser(CWD, 'x', files({ [path]: 'one\ntwo\n' }, current), 'm');
    expect(parser.push(tool('edit', { status: 'completed', input: { filePath: path, oldString: 'two', newString: 'TWO' }, output: 'ok', metadata: {} }, 'e1'))).toEqual([
      { type: 'file.change', path: 'src/a.ts', added: 1, removed: 1, diff: '@@ -1,2 +1,2 @@\n one\n-two\n+TWO' },
    ]);
    current[path] = 'one\nTWO\nthree\n';
    expect(parser.push(tool('write', { status: 'completed', input: { filePath: path, content: '' }, output: 'ok', metadata: {} }, 'w1'))).toEqual([
      { type: 'file.change', path: 'src/a.ts', added: 1, removed: 0, diff: '@@ -1,2 +1,3 @@\n one\n TWO\n+three' },
    ]);
  });

  it('turns apply_patch into one change per file, including moves and deletes', () => {
    const moved = `${CWD}/b.ts`;
    const parser = new OpencodeStreamParser(CWD, 'x', files({ [`${CWD}/a.ts`]: 'x\n', [`${CWD}/gone.ts`]: 'bye\n' }, { [moved]: 'x\n' }), 'm');
    const events = parser.push(tool('apply_patch', { status: 'completed', input: { patchText: '...' }, output: 'ok', metadata: { files: [{ filePath: `${CWD}/a.ts`, movePath: moved, type: 'move' }, { filePath: `${CWD}/gone.ts`, type: 'delete' }] } }));
    expect(events.map((event) => event.type === 'file.change' && [event.path, event.added, event.removed])).toEqual([['a.ts', 0, 1], ['b.ts', 1, 0], ['gone.ts', 0, 1]]);
  });

  it('shows other tools as a call and its result, and keeps its own bookkeeping out', () => {
    const parser = new OpencodeStreamParser(CWD, 'x', files({}, {}), 'm');
    expect(parser.push(tool('todowrite', { status: 'completed', input: {}, output: '[]', metadata: {} }))).toEqual([]);
    expect(parser.push(tool('github_create_issue', { status: 'completed', input: { title: 'Bug' }, output: '#4', metadata: {} }, 'c1'))).toEqual([
      { type: 'tool.call', id: 'c1', tool: 'github_create_issue', input: '{\n  "title": "Bug"\n}' },
      { type: 'tool.result', id: 'c1', ok: true, output: '#4', truncated: false },
    ]);
  });

  it('adds up tokens and cost across steps, cached context included', () => {
    const parser = new OpencodeStreamParser(CWD, 'x', files({}, {}), 'openai/gpt-5');
    parser.push(step({ input: 1000, output: 100, reasoning: 50, cache: { read: 4000, write: 0 } }, 0.01));
    parser.push(step({ input: 200, output: 20, reasoning: 0, cache: { read: 5000, write: 10 } }, 0.002));
    expect(parser.tokensUsed).toBe(10_380);
    expect(parser.finish(0).usage).toEqual({ model: 'openai/gpt-5', tokensIn: 10_210, tokensOut: 170, costUsd: 0.012 });
  });

  it('fails with a fix when the provider key is rejected', () => {
    const parser = new OpencodeStreamParser(CWD, 'x', files({}, {}), 'm');
    parser.push(line('error', { error: { name: 'APIError', data: { message: 'Incorrect API key provided: sk-…', statusCode: 401 } } }));
    const finished = parser.finish(1);
    expect(finished.status).toBe('failed');
    expect(finished.summary).toMatch(/opencode auth login/);
  });

  it('fails when the process exits badly without saying why', () => {
    const parser = new OpencodeStreamParser(CWD, 'x', files({}, {}), 'm');
    expect(parser.finish(2)).toMatchObject({ status: 'failed', summary: 'OpenCode exited with code 2 before finishing.' });
  });

  it('explains the free models running out', () => {
    expect(friendlyOpencodeError({ data: { message: 'Free usage limit reached. Free models work in OpenCode' } })).toMatch(/free models have hit their usage limit/);
  });
});

describe('opencode run setup', () => {
  it('runs headless in the run folder, without plugins, with the model only when it names a provider', () => {
    expect(opencodeArgs(job({ model: 'anthropic/claude-sonnet-4-5' }), CWD)).toEqual([
      'run', '--format', 'json', '--dir', CWD, '--pure', '--agent', 'build', '--print-logs', '--log-level', 'ERROR', '--model', 'anthropic/claude-sonnet-4-5',
    ]);
    expect(opencodeArgs(job({ model: 'sonnet' }), CWD)).not.toContain('--model');
  });

  it('denies the shell unless the run allows it, and never lets the run leave its folder or use the web', () => {
    const off = opencodeConfig(job()) as { permission: Record<string, unknown>; agent: Record<string, { permission: Record<string, unknown> }> };
    expect(off.permission).toMatchObject({ bash: 'deny', edit: 'allow', external_directory: 'deny', webfetch: 'deny', websearch: 'deny', skill: 'deny', question: 'deny' });
    // Agent rules outrank global ones, so the owner's agent settings can't loosen a run.
    expect(off.agent.build!.permission).toMatchObject({ bash: 'deny', external_directory: 'deny' });
    expect((opencodeConfig(job({ allowCommands: true })) as typeof off).permission.bash).toBe('allow');
  });

  it("switches off every MCP server the run wasn't given, and allows only its own skills", () => {
    const config = opencodeConfig(job({ mcpServers: ['github'], skills: [{ name: 'house-style', description: 'd', body: 'b' }] }), {
      servers: ['github', 'notion', 'linear'],
      skills: ['repo-skill'],
      instructions: '/tmp/x/plio-instructions.md',
    }) as { mcp: object; permission: { skill: object }; instructions: string[] };
    expect(config.mcp).toEqual({ notion: { enabled: false }, linear: { enabled: false } });
    expect(config.permission.skill).toEqual({ '*': 'deny', 'house-style': 'allow', 'repo-skill': 'allow' });
    expect(config.instructions).toEqual(['/tmp/x/plio-instructions.md']);
  });

  it('surfaces each provider error opencode only logs, once', () => {
    const report = stderrReporter();
    const log = 'timestamp=2026-11-05T15:42:29.360Z level=ERROR run=fd1 message="stream error" providerID=opencode error.error="AI_APICallError: Free usage limit reached." extra=1';
    expect(report(log)).toEqual([{ type: 'log', level: 'warn', text: "OpenCode's provider returned an error, and it may keep retrying: Free usage limit reached." }]);
    expect(report(log)).toEqual([]);
    expect(report('level=WARN message="duplicate skill name"')).toEqual([]);
  });
});

describe('locateExecutable', () => {
  const dirs: string[] = [];
  const scratch = () => {
    const dir = mkdtempSync(join(tmpdir(), 'plio-locate-'));
    dirs.push(dir);
    return dir;
  };
  const fakeBin = (dir: string, name = 'tool') => {
    mkdirSync(dir, { recursive: true });
    const path = join(dir, name);
    writeFileSync(path, '#!/bin/sh\necho 1.0.0\n');
    chmodSync(path, 0o755);
    return path;
  };
  afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

  it('expands * folders, newest version first', () => {
    const root = scratch();
    fakeBin(join(root, 'node', 'v20.1.0', 'bin'));
    fakeBin(join(root, 'node', 'v22.3.0', 'bin'));
    expect(expandGlob(join(root, 'node', '*', 'bin'))).toEqual([join(root, 'node', 'v22.3.0', 'bin'), join(root, 'node', 'v20.1.0', 'bin')]);
  });

  it.skipIf(process.platform === 'win32')('finds a tool in its installer folder when PATH lacks it, and skips one the caller rejects', async () => {
    const root = scratch();
    const bad = fakeBin(join(root, 'a'), 'plio-test-tool');
    const good = fakeBin(join(root, 'b'), 'plio-test-tool');
    const found = await locateExecutable({ names: ['plio-test-tool'], installDirs: () => [join(root, 'a'), join(root, 'b')], accept: async (path) => path !== bad });
    expect(found).toEqual({ path: good, via: 'install-dir' });
  });

  it.skipIf(process.platform === 'win32')('checks a file once however many folders link to it', async () => {
    const root = scratch();
    const real = fakeBin(join(root, 'real'), 'plio-test-tool');
    mkdirSync(join(root, 'link'));
    symlinkSync(real, join(root, 'link', 'plio-test-tool'));
    let probes = 0;
    await locateExecutable({ names: ['plio-test-tool'], installDirs: () => [join(root, 'link'), join(root, 'real')], accept: async () => (probes++, false) });
    expect(probes).toBe(1);
  });

  it('uses an explicit override and nothing else', async () => {
    const root = scratch();
    const path = fakeBin(root, 'custom-name');
    process.env.PLIO_TEST_BIN = path;
    try {
      expect(await locateExecutable({ names: ['nope'], envVar: 'PLIO_TEST_BIN' })).toEqual({ path, via: 'env' });
    } finally {
      delete process.env.PLIO_TEST_BIN;
    }
  });
});
