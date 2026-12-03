// Parses `codex exec --json` into run events. File contents come in through a FileSource, so the
// parser stays free of I/O and can be tested against recorded transcripts in test/fixtures.

import { isAbsolute, relative } from 'node:path';
import type { RunEventDraft, RunUsage } from '@plio/protocol';
import { clip, type FinishedDraft } from './types.js';
import { textDiff } from './diff.js';

const OUTPUT_LIMIT = 20_000;
const RESULT_LIMIT = 4_000;
/** Bigger files still show as changed, without a diff. */
const DIFF_SOURCE_LIMIT = 1_000_000;

/** Codex reports which files an edit touched, not how; the runner reads them to build the diff. */
export interface FileSource {
  /** The file's text before this run touched it, or '' if it didn't exist. */
  original(path: string): string;
  /** The file's text now, or '' if it's gone. */
  current(path: string): string;
}

type Item =
  | { id: string; type: 'agent_message'; text: string }
  | { id: string; type: 'reasoning'; text: string }
  | { id: string; type: 'command_execution'; command: string; aggregated_output?: string; exit_code?: number | null; status?: string }
  | { id: string; type: 'file_change'; changes?: { path: string; kind: 'add' | 'delete' | 'update' }[]; status?: string }
  | { id: string; type: 'mcp_tool_call'; server: string; tool: string; arguments?: unknown; result?: unknown; error?: { message?: string } | null; status?: string }
  | { id: string; type: 'web_search'; query: string }
  | { id: string; type: 'todo_list' }
  | { id: string; type: 'error'; message: string };

interface StreamLine {
  type: string;
  item?: Item;
  message?: string;
  error?: { message?: string };
  usage?: { input_tokens?: number; cached_input_tokens?: number; output_tokens?: number };
}

const findPrUrl = (text: string): string | undefined => /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/.exec(text)?.[0];

/** Codex runs every command through a login shell: `/bin/zsh -lc 'npm test'` is shown as `npm test`. */
export const unwrapShell = (command: string): string => {
  const match = /^(?:\S*\/)?(?:bash|zsh|sh) -l?c (['"])([\s\S]*)\1$/.exec(command.trim());
  if (!match) return command;
  return match[1] === "'" ? match[2]!.replace(/'\\''/g, "'") : match[2]!.replace(/\\(["\\$`])/g, '$1');
};

/** Transport retries Codex recovers from on its own. They'd only be noise in the timeline. */
const isRetry = (message: string) => /^Reconnecting\.\.\.|Falling back from WebSockets/i.test(message);

const isSignedOut = (message: string) => /401|unauthori[sz]ed|not logged in|missing bearer/i.test(message);

export const friendlyFailure = (message: string): string =>
  isSignedOut(message)
    ? "Codex isn't signed in on this runner. Run `codex login` on that machine, then try again."
    : `Codex stopped: ${message}`;

const mcpOutput = (result: unknown): string => {
  if (typeof result === 'string') return result;
  const content = (result as { content?: unknown } | null)?.content;
  if (Array.isArray(content)) {
    return content.map((part) => (part && typeof part === 'object' && 'text' in part && typeof part.text === 'string' ? part.text : '')).filter(Boolean).join('\n');
  }
  return result == null ? '' : JSON.stringify(result, null, 2);
};

export class CodexStreamParser {
  private startedAt = new Map<string, number>();
  /** Each file's text after the last change the timeline showed, so the next diff shows only what's new. */
  private known = new Map<string, string>();
  private turnStartedAt = 0;
  private lastAgentText = '';
  private prUrl: string | undefined;
  finished: FinishedDraft | null = null;

  constructor(
    private readonly cwd: string,
    private readonly cwdLabel: string,
    private readonly files: FileSource,
    private readonly model: string,
  ) {}

  push(raw: string, now = Date.now()): RunEventDraft[] {
    const line = raw.trim();
    if (!line) return [];
    let parsed: StreamLine;
    try {
      parsed = JSON.parse(line) as StreamLine;
    } catch {
      return [{ type: 'log', level: 'info', text: clip(line, RESULT_LIMIT).text }];
    }

    switch (parsed.type) {
      case 'turn.started':
        this.turnStartedAt = now;
        return [];
      case 'item.started':
        if (parsed.item) this.startedAt.set(parsed.item.id, now);
        return [];
      case 'item.completed':
        return parsed.item ? this.item(parsed.item, now) : [];
      case 'error': {
        const message = parsed.message ?? '';
        // A sign-in failure ends the turn, and turn.failed explains it better.
        return message && !isRetry(message) && !isSignedOut(message) ? [{ type: 'log', level: 'warn', text: clip(message, RESULT_LIMIT).text }] : [];
      }
      case 'turn.completed':
        this.finished = this.done(parsed.usage ?? {}, now);
        return [];
      case 'turn.failed':
        this.finished = { type: 'run.finished', status: 'failed', summary: clip(friendlyFailure(parsed.error?.message ?? 'unknown error'), RESULT_LIMIT).text };
        return [];
      default:
        return [];
    }
  }

  private path(filePath: string): string {
    if (!isAbsolute(filePath)) return filePath;
    const rel = relative(this.cwd, filePath);
    return rel.startsWith('..') ? filePath : rel;
  }

  private item(item: Item, now: number): RunEventDraft[] {
    const startedAt = this.startedAt.get(item.id) ?? now;
    this.startedAt.delete(item.id);

    switch (item.type) {
      case 'agent_message': {
        const text = item.text.trim();
        if (!text) return [];
        this.lastAgentText = text;
        this.prUrl = findPrUrl(text) ?? this.prUrl;
        return [{ type: 'message', role: 'agent', text }];
      }
      case 'command_execution': {
        const cmd = unwrapShell(item.command);
        if (item.status === 'declined') {
          return [{ type: 'log', level: 'warn', text: `Blocked \`${cmd}\`: Codex's sandbox didn't allow it.` }];
        }
        const output = (item.aggregated_output ?? '').trim();
        this.prUrl = findPrUrl(output) ?? this.prUrl;
        return [
          {
            type: 'command',
            cmd,
            cwd: this.cwdLabel,
            exitCode: item.exit_code ?? (item.status === 'failed' ? 1 : 0),
            durationMs: Math.max(0, now - startedAt),
            output: clip(output, OUTPUT_LIMIT).text,
          },
        ];
      }
      case 'file_change': {
        const changes = item.changes ?? [];
        if (item.status === 'failed') {
          return [{ type: 'log', level: 'warn', text: `Couldn't apply an edit to ${changes.map((change) => this.path(change.path)).join(', ') || 'a file'}.` }];
        }
        return changes.map((change) => this.fileChange(change.path, change.kind));
      }
      case 'mcp_tool_call': {
        const ok = item.status !== 'failed' && !item.error;
        const output = ok ? mcpOutput(item.result) : (item.error?.message ?? 'The tool call failed.');
        const result = clip(output, RESULT_LIMIT);
        return [
          { type: 'tool.call', id: item.id, tool: `${item.server}.${item.tool}`, input: clip(JSON.stringify(item.arguments ?? {}, null, 2), RESULT_LIMIT).text },
          { type: 'tool.result', id: item.id, ok, output: result.text, truncated: result.truncated },
        ];
      }
      case 'web_search':
        return [
          { type: 'tool.call', id: item.id, tool: 'WebSearch', input: JSON.stringify({ query: item.query }, null, 2) },
          { type: 'tool.result', id: item.id, ok: true, output: '', truncated: false },
        ];
      case 'error':
        return isRetry(item.message) ? [] : [{ type: 'log', level: 'warn', text: clip(item.message, RESULT_LIMIT).text }];
      default:
        return [];
    }
  }

  private fileChange(filePath: string, kind: 'add' | 'delete' | 'update'): RunEventDraft {
    const path = this.path(filePath);
    const before = this.known.get(filePath) ?? (kind === 'add' ? '' : this.files.original(filePath));
    const after = kind === 'delete' ? '' : this.files.current(filePath);
    this.known.set(filePath, after);

    const binary = before.includes('\u0000') || after.includes('\u0000');
    if (binary || before.length + after.length > DIFF_SOURCE_LIMIT) return { type: 'file.change', path, added: 0, removed: 0 };
    return { type: 'file.change', path, ...textDiff(before, after) };
  }

  private done(usage: NonNullable<StreamLine['usage']>, now: number): FinishedDraft {
    const seconds = Math.round((now - (this.turnStartedAt || now)) / 1000);
    const runUsage: RunUsage = { model: this.model, tokensIn: usage.input_tokens ?? 0, tokensOut: usage.output_tokens ?? 0 };
    return {
      type: 'run.finished',
      status: 'done',
      // The answer was already shown as the agent's last message.
      summary: this.lastAgentText ? `Finished in ${seconds}s` : 'Finished without a reply.',
      prUrl: this.prUrl,
      usage: runUsage,
    };
  }
}
