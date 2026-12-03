// Parses `opencode run --format json` into run events. opencode prints one JSON line per finished
// part: step_start, text, reasoning, tool_use (only once a tool has completed or failed),
// step_finish (with that step's tokens and cost), and error. There is no closing "result" line;
// the run is over when the process exits, so the outcome is decided there.
//
// File contents come in through a FileSource, as for Codex: opencode's `write` tool reports no
// diff, and reading the worktree gives every edit tool the same, correct diff.

import { isAbsolute, relative, resolve } from 'node:path';
import type { RunEventDraft } from '@plio/protocol';
import { clip, type FinishedDraft } from './types.js';
import { textDiff } from './diff.js';
import type { FileSource } from './codex-stream.js';

const OUTPUT_LIMIT = 20_000;
const RESULT_LIMIT = 4_000;
const DIFF_SOURCE_LIMIT = 1_000_000;

/** Tools that change files, and how each names the files it touched. */
const FILE_TOOLS = new Set(['edit', 'write', 'apply_patch', 'patch', 'multiedit']);
/** opencode's own bookkeeping; it would only be noise in the timeline. */
const QUIET_TOOLS = new Set(['todowrite', 'todoread', 'invalid']);

interface ToolState {
  status: 'pending' | 'running' | 'completed' | 'error';
  input?: Record<string, unknown>;
  output?: string;
  error?: string;
  title?: string;
  metadata?: Record<string, unknown>;
  time?: { start?: number; end?: number };
}

interface Part {
  type: string;
  text?: string;
  tool?: string;
  callID?: string;
  state?: ToolState;
  reason?: string;
  cost?: number;
  tokens?: { input?: number; output?: number; reasoning?: number; cache?: { read?: number; write?: number } };
}

interface Line {
  type: string;
  sessionID?: string;
  part?: Part;
  error?: { name?: string; data?: { message?: string; statusCode?: number; providerID?: string } };
}

const findPrUrl = (text: string): string | undefined => /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/.exec(text)?.[0];

const asString = (value: unknown): string => (typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value, null, 2));

/** The shell tool appends `<shell_metadata>` notes for the model; people don't need them. */
const shellOutput = (output: string): string => output.replace(/\n*<shell_metadata>[\s\S]*?<\/shell_metadata>\s*$/, '').trim();

/** A tool call that a permission rule turned away. */
const isDenied = (error: string): boolean => /rule which prevents you from using|permission|rejected|denied/i.test(error);

export function friendlyOpencodeError(error: Line['error']): string {
  const message = error?.data?.message ?? error?.name ?? 'unknown error';
  if (error?.data?.statusCode === 401 || /incorrect api key|invalid api key|unauthori[sz]ed/i.test(message)) {
    return `OpenCode's provider key was rejected. On the runner, run \`opencode auth login\` (or \`plio login opencode\`), then try again. (${clip(message, 300).text})`;
  }
  if (/free usage limit/i.test(message)) {
    return "OpenCode's free models have hit their usage limit. Sign in to a provider with `opencode auth login` on the runner, or pick a model from one you're signed in to.";
  }
  return `OpenCode stopped: ${message}`;
}

export class OpencodeStreamParser {
  private known = new Map<string, string>();
  private lastAgentText = '';
  private prUrl: string | undefined;
  private fatal: string | null = null;
  private steps = 0;
  private readonly startedAt = Date.now();
  tokensIn = 0;
  tokensOut = 0;
  costUsd = 0;
  sessionID: string | undefined;

  constructor(
    private readonly cwd: string,
    private readonly cwdLabel: string,
    private readonly files: FileSource,
    private readonly model: string,
  ) {}

  /** Everything the run has used so far, cached context included, for the token limit. */
  get tokensUsed(): number {
    return this.tokensIn + this.tokensOut;
  }

  push(raw: string, now = Date.now()): RunEventDraft[] {
    const line = raw.trim();
    if (!line) return [];
    let parsed: Line;
    try {
      parsed = JSON.parse(line) as Line;
    } catch {
      return [{ type: 'log', level: 'info', text: clip(line, RESULT_LIMIT).text }];
    }
    this.sessionID ??= parsed.sessionID;
    const part = parsed.part;

    switch (parsed.type) {
      case 'text': {
        const text = part?.text?.trim() ?? '';
        if (!text) return [];
        this.lastAgentText = text;
        this.prUrl = findPrUrl(text) ?? this.prUrl;
        return [{ type: 'message', role: 'agent', text }];
      }
      case 'tool_use':
        return part ? this.tool(part) : [];
      case 'step_finish':
        if (part) this.step(part);
        return [];
      case 'error': {
        const summary = friendlyOpencodeError(parsed.error);
        this.fatal = this.fatal ? `${this.fatal}\n${summary}` : summary;
        return [];
      }
      default:
        // step_start, reasoning: nothing to show.
        return [];
    }
  }

  private step(part: Part): void {
    this.steps++;
    const tokens = part.tokens ?? {};
    this.tokensIn += (tokens.input ?? 0) + (tokens.cache?.read ?? 0) + (tokens.cache?.write ?? 0);
    this.tokensOut += (tokens.output ?? 0) + (tokens.reasoning ?? 0);
    this.costUsd += part.cost ?? 0;
  }

  private rel(filePath: string): string {
    const absolute = isAbsolute(filePath) ? filePath : resolve(this.cwd, filePath);
    const rel = relative(this.cwd, absolute);
    return rel.startsWith('..') || isAbsolute(rel) ? filePath : rel.split('\\').join('/');
  }

  private tool(part: Part): RunEventDraft[] {
    const name = part.tool ?? 'unknown';
    const state = part.state ?? { status: 'error' };
    const input = state.input ?? {};
    const id = part.callID ?? `opencode-${name}-${this.steps}`;
    const ok = state.status === 'completed';
    const error = state.error ?? '';
    if (QUIET_TOOLS.has(name)) return [];

    if (name === 'bash') {
      const cmd = asString(input.command);
      if (!ok && isDenied(error)) return [{ type: 'log', level: 'warn', text: `Blocked \`${cmd}\`: shell commands are off for this run.` }];
      const output = ok ? shellOutput(state.output ?? '') : error;
      this.prUrl = findPrUrl(output) ?? this.prUrl;
      const exit = state.metadata?.exit;
      const start = state.time?.start ?? 0;
      const end = state.time?.end ?? start;
      return [
        {
          type: 'command',
          cmd,
          cwd: this.cwdLabel,
          exitCode: typeof exit === 'number' ? exit : ok ? 0 : 1,
          durationMs: Math.max(0, end - start),
          output: clip(output, OUTPUT_LIMIT).text,
        },
      ];
    }

    if (FILE_TOOLS.has(name)) {
      const changes = this.fileTargets(name, state);
      if (!ok) {
        const where = changes.map((change) => this.rel(change.path)).join(', ') || 'a file';
        return [{ type: 'log', level: 'warn', text: clip(`Couldn't apply an edit to ${where}: ${error || 'the edit failed.'}`, RESULT_LIMIT).text }];
      }
      return changes.map((change) => this.fileChange(change.path, change.kind));
    }

    const result = clip(ok ? asString(state.output) : error || 'The tool call failed.', RESULT_LIMIT);
    return [
      { type: 'tool.call', id, tool: name, input: clip(JSON.stringify(input, null, 2), RESULT_LIMIT).text },
      { type: 'tool.result', id, ok, output: result.text, truncated: result.truncated },
    ];
  }

  private fileTargets(name: string, state: ToolState): Array<{ path: string; kind: 'add' | 'delete' | 'update' }> {
    const files = state.metadata?.files;
    if ((name === 'apply_patch' || name === 'patch') && Array.isArray(files)) {
      return files.flatMap((file: { filePath?: string; movePath?: string; type?: string }) => {
        if (!file.filePath) return [];
        if (file.movePath) return [{ path: file.filePath, kind: 'delete' as const }, { path: file.movePath, kind: 'add' as const }];
        return [{ path: file.filePath, kind: file.type === 'add' ? ('add' as const) : file.type === 'delete' ? ('delete' as const) : ('update' as const) }];
      });
    }
    const filePath = asString(state.input?.filePath ?? state.metadata?.filepath);
    return filePath ? [{ path: isAbsolute(filePath) ? filePath : resolve(this.cwd, filePath), kind: 'update' }] : [];
  }

  private fileChange(filePath: string, kind: 'add' | 'delete' | 'update'): RunEventDraft {
    const path = this.rel(filePath);
    const before = this.known.get(filePath) ?? (kind === 'add' ? '' : this.files.original(filePath));
    const after = kind === 'delete' ? '' : this.files.current(filePath);
    this.known.set(filePath, after);
    const binary = before.includes('\u0000') || after.includes('\u0000');
    if (binary || before.length + after.length > DIFF_SOURCE_LIMIT) return { type: 'file.change', path, added: 0, removed: 0 };
    return { type: 'file.change', path, ...textDiff(before, after) };
  }

  /** The run's last event, once the process has exited with `code`. */
  finish(code: number | null, now = Date.now()): FinishedDraft {
    const usage = this.steps
      ? { model: this.model, tokensIn: this.tokensIn, tokensOut: this.tokensOut, costUsd: Math.round(this.costUsd * 1e6) / 1e6 }
      : undefined;
    if (this.fatal) return { type: 'run.finished', status: 'failed', summary: clip(this.fatal, RESULT_LIMIT).text, usage };
    if (code !== 0) return { type: 'run.finished', status: 'failed', summary: `OpenCode exited with code ${code ?? 'unknown'} before finishing.`, usage };
    const seconds = Math.round((now - this.startedAt) / 1000);
    return {
      type: 'run.finished',
      status: 'done',
      summary: this.lastAgentText ? `Finished in ${seconds}s` : 'Finished without a reply.',
      prUrl: this.prUrl,
      usage,
    };
  }
}
