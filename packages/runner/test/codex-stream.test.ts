import { describe, expect, it } from 'vitest';
import { CodexStreamParser, friendlyFailure, unwrapShell, type FileSource } from '../src/adapters/codex-stream.js';
import { codexArgs } from '../src/adapters/codex.js';

const files = (original: Record<string, string>, current: Record<string, string>): FileSource => ({
  original: (path) => original[path] ?? '',
  current: (path) => current[path] ?? '',
});

const parse = (lines: object[], source = files({}, {})) => {
  const parser = new CodexStreamParser('/work/run_test', 'acme/web @ main', source, 'gpt-6.1-sol');
  const events = lines.flatMap((line, i) => parser.push(JSON.stringify(line), i * 100));
  return { parser, events };
};

describe('CodexStreamParser', () => {
  it('reports a command with its exit code, output and duration, without the login shell', () => {
    const { events } = parse([
      { type: 'item.started', item: { id: 'item_1', type: 'command_execution', command: "/bin/zsh -lc 'npm test -- --grep '\\''signup'\\'''", status: 'in_progress' } },
      { type: 'item.completed', item: { id: 'item_1', type: 'command_execution', command: "/bin/zsh -lc 'npm test -- --grep '\\''signup'\\'''", aggregated_output: '1 failing\n', exit_code: 1, status: 'failed' } },
    ]);
    expect(events).toEqual([{ type: 'command', cmd: "npm test -- --grep 'signup'", cwd: 'acme/web @ main', exitCode: 1, durationMs: 100, output: '1 failing' }]);
  });

  it('diffs an edit against the original, and the next edit against the last one', () => {
    const path = '/work/run_test/src/a.ts';
    const current: Record<string, string> = { [path]: 'one\nTWO\n' };
    const source = files({ [path]: 'one\ntwo\n' }, current);
    const parser = new CodexStreamParser('/work/run_test', 'acme/web @ main', source, 'm');
    const edit = (id: string) => JSON.stringify({ type: 'item.completed', item: { id, type: 'file_change', changes: [{ path, kind: 'update' }], status: 'completed' } });

    expect(parser.push(edit('e1'))).toEqual([{ type: 'file.change', path: 'src/a.ts', added: 1, removed: 1, diff: '@@ -1,2 +1,2 @@\n one\n-two\n+TWO' }]);
    current[path] = 'one\nTWO\nthree\n';
    expect(parser.push(edit('e2'))).toEqual([{ type: 'file.change', path: 'src/a.ts', added: 1, removed: 0, diff: '@@ -1,2 +1,3 @@\n one\n TWO\n+three' }]);
  });

  it('shows a new file as added lines', () => {
    const path = '/work/run_test/notes.md';
    const { events } = parse([{ type: 'item.completed', item: { id: 'f', type: 'file_change', changes: [{ path, kind: 'add' }], status: 'completed' } }], files({}, { [path]: 'hi\n' }));
    expect(events).toEqual([{ type: 'file.change', path: 'notes.md', added: 1, removed: 0, diff: '@@ -0,0 +1,1 @@\n+hi' }]);
  });

  it('keeps agent messages, drops reasoning and transport retries', () => {
    const { events } = parse([
      { type: 'thread.started', thread_id: 't' },
      { type: 'turn.started' },
      { type: 'error', message: 'Reconnecting... 2/5 (stream disconnected)' },
      { type: 'item.completed', item: { id: 'r', type: 'reasoning', text: 'thinking' } },
      { type: 'item.completed', item: { id: 'm', type: 'agent_message', text: 'Fixed it.' } },
    ]);
    expect(events).toEqual([{ type: 'message', role: 'agent', text: 'Fixed it.' }]);
  });

  it('finishes with token usage and no price, and picks up the pull request', () => {
    const { parser } = parse([
      { type: 'turn.started' },
      { type: 'item.completed', item: { id: 'c', type: 'command_execution', command: 'bash -lc "gh pr create --fill"', aggregated_output: 'https://github.com/acme/web/pull/7', exit_code: 0, status: 'completed' } },
      { type: 'item.completed', item: { id: 'm', type: 'agent_message', text: 'Opened the PR.' } },
      { type: 'turn.completed', usage: { input_tokens: 24_000, cached_input_tokens: 20_000, output_tokens: 900 } },
    ]);
    expect(parser.finished).toEqual({
      type: 'run.finished',
      status: 'done',
      summary: 'Finished in 0s',
      prUrl: 'https://github.com/acme/web/pull/7',
      usage: { model: 'gpt-6.1-sol', tokensIn: 24_000, tokensOut: 900 },
    });
  });

  it('turns a sign-in failure into something a person can act on', () => {
    const { parser } = parse([{ type: 'turn.failed', error: { message: 'unexpected status 401 Unauthorized: Missing bearer or basic authentication in header' } }]);
    expect(parser.finished).toMatchObject({ status: 'failed', summary: expect.stringContaining('codex login') });
    expect(friendlyFailure('context window exceeded')).toBe('Codex stopped: context window exceeded');
  });

  it('reports MCP tool calls as a call and a result', () => {
    const { events } = parse([
      { type: 'item.completed', item: { id: 'x', type: 'mcp_tool_call', server: 'github', tool: 'get_issue', arguments: { n: 1 }, result: { content: [{ type: 'text', text: 'Issue 1' }] }, status: 'completed' } },
    ]);
    expect(events).toEqual([
      { type: 'tool.call', id: 'x', tool: 'github.get_issue', input: '{\n  "n": 1\n}' },
      { type: 'tool.result', id: 'x', ok: true, output: 'Issue 1', truncated: false },
    ]);
  });
});

describe('unwrapShell', () => {
  it('leaves plain commands alone', () => {
    expect(unwrapShell('ls -la')).toBe('ls -la');
    expect(unwrapShell('bash -lc "echo \\"hi\\""')).toBe('echo "hi"');
  });
});

describe('codexArgs', () => {
  const job = { runId: 'run_1', title: 't', prompt: 'p', agent: { slug: 'a', name: 'A', instructions: 'Be "brief".\nAlways test.' }, runtime: 'Codex' };

  it('keeps Codex sandboxed unless host access is explicit, and keeps the owner config out', () => {
    const off = codexArgs({ job: { ...job, allowCommands: false } }, '/w');
    expect(off).toEqual(expect.arrayContaining(['--ignore-user-config', '--ephemeral', '--json']));
    expect(off[off.indexOf('--sandbox') + 1]).toBe('workspace-write');
    expect(off).toContain('sandbox_workspace_write.network_access=false');
    expect(off.at(-1)).toBe('-');
    const on = codexArgs({ job: { ...job, allowCommands: true, executionMode: 'host', model: 'gpt-6.1-sol' } }, '/w');
    expect(on[on.indexOf('--sandbox') + 1]).toBe('danger-full-access');
    expect(on).toEqual(expect.arrayContaining(['--model', 'gpt-6.1-sol']));
  });

  it('passes the employee instructions as a TOML string', () => {
    const args = codexArgs({ job: { ...job, allowCommands: false } }, '/w');
    expect(args).toContain('developer_instructions="Be \\"brief\\".\\nAlways test."');
  });
});
