import { tmpdir } from 'node:os';
import type { Writable } from 'node:stream';
import type { RunnerRuntime } from '@plio/protocol';
import { childEnv, exec } from '../exec.js';
import { ClaudeStreamParser, END_MARKER } from './claude-stream.js';
import { LimitReached, type AdapterContext, type FinishedDraft, type RuntimeAdapter } from './types.js';
import { runAgentProcess } from './process.js';
import { claudeToolPrefix, parseClaudeMcpList } from './mcp.js';
import { checkClaudeSandbox, claudeSandbox, SANDBOX_SETTINGS, sandboxEnv } from './claude-sandbox.js';

const BIN = process.env.PLIO_CLAUDE_BIN ?? 'claude';

/** Reading and editing files in the worktree never needs a person. Shell commands are opt-in per run. */
const FILE_TOOLS = ['Read', 'Glob', 'Grep', 'Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'TodoWrite'];

const formatTokens = (tokens: number): string =>
  tokens >= 1_000_000 ? `${+(tokens / 1_000_000).toFixed(1)}M` : `${Math.round(tokens / 1_000)}K`;

/** The machine's MCP servers, as of the last detect. Runs block every one they weren't given. */
let knownServers: string[] = [];

/**
 * Without this, models tend to treat a message that lands mid-task as an aside and finish the old
 * plan first, which defeats the point of steering.
 */
export const STEER_NOTE =
  'While you work, the person who gave you this task may send more messages. They arrive as user messages between your steps and come from that same person. Treat each one as an update to your instructions: where it conflicts with what you were doing, follow the newer message and change course straight away instead of finishing the old plan first. ' +
  'The conversation stays open after you reply. If you need an answer from them, ask in your reply and end your turn; their reply arrives as the next message. ' +
  `When there is nothing left to discuss (the task is finished and you are not asking them anything, or they have said they are done or said goodbye), put ${END_MARKER} on its own line at the very end of your final reply. That closes the conversation and they never see the marker. Never add it to a reply that asks them something or waits on their input.`;

/** One message on Claude's stream-json input. */
export const userLine = (text: string): string => `${JSON.stringify({ type: 'user', message: { role: 'user', content: text } })}\n`;

export function claudeArgs(context: Pick<AdapterContext, 'job'>, known: string[] = knownServers): string[] {
  const { job } = context;
  const allowed = job.mcpServers ?? [];
  const blocked = known.filter((name) => !allowed.includes(name)).map(claudeToolPrefix);
  // Its question tool needs Claude Code's own terminal; here the agent asks in its reply instead.
  const disallowed = ['AskUserQuestion', ...(job.allowCommands ? [] : ['Bash']), ...(allowed.length ? blocked : [])];
  return [
    '-p',
    // Messages go in as JSON lines on stdin, so people can add to the conversation mid-run; each
    // is echoed back when Claude takes it in.
    '--input-format', 'stream-json',
    '--replay-user-messages',
    '--output-format', 'stream-json',
    '--verbose',
    '--no-session-persistence',
    '--permission-mode', 'acceptEdits',
    // Claude Code has no sandbox flag: its sandbox is a setting (see claude-sandbox.ts).
    ...(job.executionMode !== 'host' ? ['--settings', SANDBOX_SETTINGS] : []),
    // With nothing allowed, the owner's MCP servers and claude.ai connectors don't load at all.
    ...(allowed.length ? [] : ['--strict-mcp-config']),
    '--allowedTools', [...FILE_TOOLS, ...(job.skills?.length ? ['Skill'] : []), ...(job.allowCommands ? ['Bash'] : []), ...allowed.map(claudeToolPrefix)].join(','),
    '--disallowedTools', disallowed.join(','),
    ...(job.model ? ['--model', job.model] : []),
    '--append-system-prompt', [job.agent.instructions, STEER_NOTE].filter(Boolean).join('\n\n'),
    ...(job.maxBudgetUsd ? ['--max-budget-usd', String(job.maxBudgetUsd)] : []),
  ];
}

export const claudeCode: RuntimeAdapter = {
  name: 'Claude Code',
  sandbox: 'native',
  limits: { spend: true, tokens: true },
  steer: true,
  cli: 'claude',
  loginCommand: async () => ({ bin: BIN, args: [] }),
  shellOffNote: 'Shell commands are off for this run. It can read and edit files only.',
  skillsDir: '.claude/skills',

  async detect(): Promise<RunnerRuntime | null> {
    const env = childEnv();
    const version = await exec(BIN, ['--version'], { env, timeoutMs: 10_000 });
    if (version.code !== 0) return null;
    const semver = /\d+\.\d+\.\d+/.exec(version.stdout)?.[0] ?? version.stdout.trim();

    // Listing checks each server's health, which takes a few seconds; it runs alongside the auth check.
    // From a neutral folder, so one project's local servers aren't mistaken for the machine's.
    const [status, mcp, sandbox] = await Promise.all([
      process.env.ANTHROPIC_API_KEY ? null : exec(BIN, ['auth', 'status'], { env, timeoutMs: 10_000 }),
      exec(BIN, ['mcp', 'list'], { env, cwd: tmpdir(), timeoutMs: 60_000 }),
      checkClaudeSandbox(),
    ]);
    const mcpServers = mcp.code === 0 ? parseClaudeMcpList(mcp.stdout) : [];
    knownServers = mcpServers.map((server) => server.name);

    let signedIn = true;
    if (status) {
      try {
        signedIn = (JSON.parse(status.stdout) as { loggedIn?: boolean }).loggedIn === true;
      } catch {
        // Versions without `auth status` can't tell us; assume the owner is signed in.
      }
    }
    return { name: this.name, version: semver, auth: signedIn ? 'local-login' : 'missing', mcpServers, sandbox: sandbox.ready ? 'native' : 'unsupported' };
  },

  async run({ job, cwd, cwdLabel, emit, signal, inbox }: AdapterContext): Promise<FinishedDraft> {
    // Claude Code would run the agent unsandboxed rather than fail, so a sandbox that can't start stops the run here.
    const sandbox = job.executionMode === 'host' ? null : await claudeSandbox();
    if (sandbox && !sandbox.ready) return { type: 'run.finished', status: 'failed', summary: `Claude Code's sandbox can't start on this machine. ${sandbox.reason ?? ''}`.trim() };
    const parser = new ClaudeStreamParser(cwd, cwdLabel);
    let stdin: Writable | null = null;
    // Claude keeps the session going while stdin is open. Once a turn ends with every message
    // answered, the run waits for a reply; closing stdin ends the conversation and Claude exits.
    const hangUp = () => {
      if (!inbox.isOpen) return;
      inbox.close();
      stdin?.end();
    };
    return runAgentProcess({
      name: this.name,
      bin: BIN,
      args: claudeArgs({ job }),
      cwd,
      env: sandbox ? sandboxEnv(sandbox) : undefined,
      input: userLine(job.prompt),
      keepStdin: (pipe) => {
        stdin = pipe;
        inbox.open(
          (input) => {
            parser.expect(input);
            pipe.write(userLine(input.text));
            return true;
          },
          hangUp,
        );
      },
      emit,
      signal,
      onLine: (line) => {
        const events = parser.push(line);
        if (parser.settled) {
          // A failed turn, e.g. at the spend limit, ends the run, and so does an agent that said it's done.
          // Otherwise the agent waits for a reply.
          if (parser.finished?.status === 'failed' || parser.wantsToEnd) hangUp();
          else inbox.waitForReply(parser.finished?.usage);
        }
        return events;
      },
      overLimit: () =>
        job.maxTokens && parser.tokensUsed >= job.maxTokens ? new LimitReached(`Stopped at ${formatTokens(job.maxTokens)} tokens, this run's token limit.`) : null,
      finished: () => parser.finished,
    });
  },
};
