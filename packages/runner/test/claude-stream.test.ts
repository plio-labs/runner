import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ClaudeStreamParser, cleanToolOutput } from '../src/adapters/claude-stream.js';
import { claudeArgs } from '../src/adapters/claude-code.js';

// Recorded from Claude Code 2.1.71 (`claude -p --output-format stream-json --verbose`), trimmed.
const transcript = readFileSync(join(__dirname, 'fixtures/claude-stream.jsonl'), 'utf8').split('\n');

const parse = (lines: string[]) => {
  const parser = new ClaudeStreamParser('/work/run_test', 'acme/web @ main');
  const events = lines.flatMap((line, i) => parser.push(line, i * 100));
  return { parser, events };
};

describe('ClaudeStreamParser', () => {
  const { parser, events } = parse(transcript);

  it('reports a failing shell command with its exit code and output', () => {
    expect(events[0]).toEqual({ type: 'command', cmd: 'echo hello && false', cwd: 'acme/web @ main', exitCode: 1, durationMs: 200, output: 'hello' });
  });

  it('turns rejected file tool calls into a failed tool result', () => {
    const failed = events.filter((event) => event.type === 'tool.result' && !event.ok);
    expect(failed.length).toBeGreaterThanOrEqual(2);
  });

  it('shows a created file as added lines and an edit as a diff', () => {
    const changes = events.filter((event) => event.type === 'file.change');
    expect(changes).toEqual([
      { type: 'file.change', path: 'hi.txt', added: 1, removed: 0, diff: '@@ -0,0 +1,1 @@\n+hi there' },
      { type: 'file.change', path: 'hi.txt', added: 1, removed: 1, diff: '@@ -1,1 +1,1 @@\n-hi there\n+hi world' },
    ]);
  });

  it('keeps the agent text and skips thinking', () => {
    expect(events.filter((event) => event.type === 'message')).toEqual([{ type: 'message', role: 'agent', text: 'ok' }]);
  });

  it('finishes with usage, and does not repeat the last message as the summary', () => {
    expect(parser.finished).toMatchObject({
      type: 'run.finished',
      status: 'done',
      summary: 'Finished in 7 turns · 10s',
      usage: { model: 'claude-haiku-4-5-20251001', tokensOut: 706 },
    });
    expect(parser.finished?.usage?.tokensIn).toBe(50 + 19380 + 94068);
  });

  it('reports a blocked shell command instead of a fake exit code', () => {
    const { events: blocked } = parse([
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'rm -rf build' } }] } }),
      JSON.stringify({
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: "Claude requested permissions to use Bash, but you haven't granted it yet." }] },
      }),
    ]);
    expect(blocked).toEqual([{ type: 'log', level: 'warn', text: 'Blocked `rm -rf build`: shell commands are turned off for this run.' }]);
  });

  it('picks up a pull request URL printed by a command', () => {
    const { parser: withPr } = parse([
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'gh pr create --fill' } }] } }),
      JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'https://github.com/acme/web/pull/42' }] } }),
      JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'Opened the PR.', num_turns: 2, duration_ms: 1000 }),
    ]);
    expect(withPr.finished?.prUrl).toBe('https://github.com/acme/web/pull/42');
  });
});

describe('token count', () => {
  it('counts each model call once, though its blocks arrive on separate lines', () => {
    const call = (id: string, blocks: number, usage: object) =>
      Array.from({ length: blocks }, () => JSON.stringify({ type: 'assistant', message: { id, usage, content: [{ type: 'text', text: 'x' }] } }));
    const { parser: counted } = parse([
      ...call('msg_1', 3, { input_tokens: 10, cache_read_input_tokens: 1_000, output_tokens: 50 }),
      ...call('msg_2', 2, { input_tokens: 5, cache_creation_input_tokens: 200, output_tokens: 20 }),
    ]);
    expect(counted.tokensUsed).toBe(1_060 + 225);
  });

  it('names a stop at the spend limit plainly', () => {
    const { parser: capped } = parse([JSON.stringify({ type: 'result', subtype: 'error_max_budget_usd', is_error: true, num_turns: 9, duration_ms: 1000 })]);
    expect(capped.finished).toMatchObject({ status: 'failed', summary: "Stopped at this run's spend limit." });
  });
});

describe('messages mid-run', () => {
  const line = (value: object) => JSON.stringify(value);
  const usage = { input_tokens: 10, output_tokens: 5 };

  it('shows a message when Claude takes it in, not the echoed prompt', () => {
    const parser = new ClaudeStreamParser('/w', 'w');
    expect(parser.push(line({ type: 'user', isReplay: true, message: { role: 'user', content: 'do the thing' } }))).toEqual([]);
    parser.expect({ inputId: 'in_1', text: 'stop and use tabs', by: 'Sam' });
    expect(parser.settled).toBe(false);
    expect(parser.push(line({ type: 'user', isReplay: true, message: { role: 'user', content: 'stop and use tabs' } }))).toEqual([
      { type: 'message', role: 'user', text: 'stop and use tabs', by: 'Sam', inputId: 'in_1' },
    ]);
    parser.push(line({ type: 'result', subtype: 'success', num_turns: 3, duration_ms: 2_000, result: 'ok', total_cost_usd: 0.02, usage }));
    expect(parser.settled).toBe(true);
  });

  it('waits for a message that missed the turn, then adds up both turns', () => {
    const parser = new ClaudeStreamParser('/w', 'w');
    parser.push(line({ type: 'user', isReplay: true, message: { role: 'user', content: 'first' } }));
    parser.expect({ inputId: 'in_1', text: 'second', by: 'Sam' });
    parser.push(line({ type: 'result', subtype: 'success', num_turns: 2, duration_ms: 3_000, result: 'one', total_cost_usd: 0.02, usage }));
    expect(parser.settled).toBe(false);
    parser.push(line({ type: 'user', isReplay: true, message: { role: 'user', content: 'second' } }));
    expect(parser.settled).toBe(false);
    parser.push(line({ type: 'result', subtype: 'success', num_turns: 1, duration_ms: 1_000, result: 'two', total_cost_usd: 0.03, usage }));
    expect(parser.settled).toBe(true);
    expect(parser.finished).toMatchObject({ status: 'done', summary: 'two', usage: { tokensIn: 20, tokensOut: 10, costUsd: 0.03 } });
  });

  it('splits usage by model, keeping a model that only the first turn used', () => {
    const parser = new ClaudeStreamParser('/w', 'w');
    const opus = (inputTokens: number, outputTokens: number, costUSD: number) => ({ inputTokens, outputTokens, cacheReadInputTokens: 100, cacheCreationInputTokens: 0, costUSD });
    parser.push(line({ type: 'result', subtype: 'success', num_turns: 1, duration_ms: 1_000, result: 'one', total_cost_usd: 0.05, usage,
      modelUsage: { 'claude-opus-5-5': opus(10, 5, 0.04), 'claude-haiku-5-5': { inputTokens: 300, outputTokens: 20, costUSD: 0.01 } } }));
    parser.push(line({ type: 'result', subtype: 'success', num_turns: 1, duration_ms: 1_000, result: 'two', total_cost_usd: 0.09, usage,
      modelUsage: { 'claude-opus-5-5': opus(20, 10, 0.08) } }));
    expect(parser.finished?.usage).toEqual({
      model: 'claude-opus-5-5',
      tokensIn: 120 + 300,
      tokensOut: 10 + 20,
      costUsd: 0.09,
      models: [
        { model: 'claude-opus-5-5', tokensIn: 120, tokensOut: 10, costUsd: 0.08 },
        { model: 'claude-haiku-5-5', tokensIn: 300, tokensOut: 20, costUsd: 0.01 },
      ],
    });
  });

  it('ends when the agent marks its reply as the last one, and hides the marker', () => {
    const parser = new ClaudeStreamParser('/w', 'w');
    parser.push(line({ type: 'user', isReplay: true, message: { role: 'user', content: 'say bye' } }));
    expect(parser.push(line({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Bye! 👋\n\n[[plio:end]]' }], usage } }))).toEqual([
      { type: 'message', role: 'agent', text: 'Bye! 👋' },
    ]);
    expect(parser.wantsToEnd).toBe(false);
    parser.push(line({ type: 'result', subtype: 'success', num_turns: 1, duration_ms: 1_000, result: 'Bye! 👋\n\n[[plio:end]]', total_cost_usd: 0.01, usage }));
    expect(parser.wantsToEnd).toBe(true);
    expect(parser.finished?.summary).toBe('Finished in 1 turn · 1s');
  });

  it('keeps waiting when a message arrives after the agent said it was done', () => {
    const parser = new ClaudeStreamParser('/w', 'w');
    parser.push(line({ type: 'user', isReplay: true, message: { role: 'user', content: 'say bye' } }));
    parser.push(line({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Bye [[plio:end]]' }], usage } }));
    parser.expect({ inputId: 'in_1', text: 'wait, one more thing', by: 'Sam' });
    parser.push(line({ type: 'result', subtype: 'success', num_turns: 1, duration_ms: 1_000, result: 'Bye', total_cost_usd: 0.01, usage }));
    expect(parser.wantsToEnd).toBe(false);
    parser.push(line({ type: 'user', isReplay: true, message: { role: 'user', content: 'wait, one more thing' } }));
    parser.push(line({ type: 'assistant', message: { id: 'm2', content: [{ type: 'text', text: 'Sure, what is it?' }], usage } }));
    parser.push(line({ type: 'result', subtype: 'success', num_turns: 1, duration_ms: 1_000, result: 'Sure, what is it?', total_cost_usd: 0.02, usage }));
    expect(parser.settled).toBe(true);
    expect(parser.wantsToEnd).toBe(false);
  });
});

describe('claudeArgs', () => {
  const job = { runId: 'run_1', title: 't', prompt: 'p', agent: { slug: 'a', name: 'A' }, runtime: 'Claude Code' };

  it('keeps personal MCP servers out and shell commands off unless allowed', () => {
    const args = claudeArgs({ job: { ...job, allowCommands: false } });
    expect(args).toContain('--strict-mcp-config');
    expect(args[args.indexOf('--disallowedTools') + 1]).toBe('AskUserQuestion,Bash');
    expect(args[args.indexOf('--allowedTools') + 1]).not.toContain('Bash');
  });

  it('allows Bash when the run allows commands', () => {
    const args = claudeArgs({ job: { ...job, allowCommands: true, model: 'haiku', maxBudgetUsd: 1 } });
    expect(args[args.indexOf('--allowedTools') + 1]).toContain('Bash');
    // Only the question tool, which can't reach anyone from a run.
    expect(args[args.indexOf('--disallowedTools') + 1]).toBe('AskUserQuestion');
    expect(args).toEqual(expect.arrayContaining(['--model', 'haiku', '--max-budget-usd', '1']));
  });
});

describe('cleanToolOutput', () => {
  it('drops model-only notes, error tags and line numbers', () => {
    const raw = '     1→{\n     2→  "name": "x"\n<system-reminder>\nWhenever you read a file…\n</system-reminder>\n';
    expect(cleanToolOutput(raw)).toBe('{\n  "name": "x"');
    expect(cleanToolOutput('<tool_use_error>Cancelled: parallel tool call errored</tool_use_error>')).toBe('Cancelled: parallel tool call errored');
  });
});
