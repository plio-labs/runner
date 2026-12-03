// Parses `claude -p --output-format stream-json --verbose` into run events. Kept free of I/O so it
// can be tested against recorded transcripts in test/fixtures.
//
// Runs use stream-json input with --replay-user-messages, so people can message the agent while it
// works. Claude echoes each message back at the moment it takes it in: mid-turn, right after the
// tool call that was running, or as a turn of its own once the current one ends. Each turn ends
// with its own result line; usage there covers that turn alone, total_cost_usd the whole session.

import { relative, isAbsolute } from 'node:path';
import type { ModelUsage, RunEventDraft } from '@plio/protocol';
import { clip, type FinishedDraft, type RunInput } from './types.js';
import { capLines, hunksToDiff, type Hunk } from './diff.js';

const OUTPUT_LIMIT = 20_000;
const RESULT_LIMIT = 4_000;

/** Tools whose calls become richer events than a plain tool call. */
const FILE_TOOLS = new Set(['Edit', 'MultiEdit', 'Write']);

interface PendingTool {
  name: string;
  input: Record<string, unknown>;
  startedAt: number;
}

type Block =
  | { type: 'text'; text: string }
  | { type: 'thinking' }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; tool_use_id: string; content: unknown; is_error?: boolean };

interface Usage {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
}

/** One model's share in a result line's modelUsage. Covers the whole session, like total_cost_usd. */
interface ModelUsageLine {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  costUSD?: number;
}

const tokensOf = (usage: Usage): number =>
  (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.output_tokens ?? 0);

interface StreamLine {
  type: string;
  subtype?: string;
  model?: string;
  message?: { id?: string; content?: Block[] | string; usage?: Usage };
  /** A user message we sent, echoed back when Claude takes it in. */
  isReplay?: boolean;
  tool_use_result?: unknown;
  // result
  is_error?: boolean;
  result?: string;
  num_turns?: number;
  duration_ms?: number;
  total_cost_usd?: number;
  usage?: Usage;
  modelUsage?: Record<string, ModelUsageLine>;
}

const asText = (content: unknown): string => {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === 'object' && 'text' in part && typeof part.text === 'string' ? part.text : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
};

const str = (value: unknown): string => (typeof value === 'string' ? value : '');

/** What the agent puts at the end of a reply that needs no answer. The run then closes instead of waiting. */
export const END_MARKER = '[[plio:end]]';
const END_PATTERN = /\[\[\s*plio:end\s*\]\]/gi;
const hasEndMarker = (text: string): boolean => text.search(END_PATTERN) !== -1;
const withoutEndMarker = (text: string): string => text.replace(END_PATTERN, '').trim();

const findPrUrl = (text: string): string | undefined => /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/.exec(text)?.[0];

const isDenial = (text: string) => /requested permissions|haven't granted|permission to use/i.test(text);

/**
 * Claude Code wraps tool results in notes meant for the model (system reminders, error tags) and
 * numbers every line it reads. People only need the content.
 */
export const cleanToolOutput = (text: string): string =>
  text
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .replace(/<\/?tool_use_error>/g, '')
    .replace(/^ *\d+→/gm, '')
    .trim();

const splitLines = (text: string): string[] => (text === '' ? [] : text.replace(/\n$/, '').split('\n'));

export class ClaudeStreamParser {
  private pending = new Map<string, PendingTool>();
  private model = '';
  private lastAgentText = '';
  /** The last pull request a command printed, e.g. from `gh pr create`. */
  private prUrl: string | undefined;
  /** Tokens per model call. Each content block arrives as its own line carrying the same message's usage. */
  private callTokens = new Map<string, number>();
  /** Messages written to Claude's stdin that it hasn't taken in yet, oldest first. */
  private waiting: RunInput[] = [];
  private promptTaken = false;
  /** Between a message being taken in and the result that ends that turn. */
  private turnOpen = false;
  /** The agent marked its last reply as the end of the conversation. A new message cancels that. */
  private endAsked = false;
  private totals = { turns: 0, results: 0, durationMs: 0, tokensIn: 0, tokensOut: 0, costUsd: 0 };
  /** Each model's session totals, from the latest result line that named it. */
  private models = new Map<string, ModelUsage>();
  finished: FinishedDraft | null = null;

  constructor(
    private readonly cwd: string,
    private readonly cwdLabel: string,
  ) {}

  get sessionModel(): string {
    return this.model;
  }

  /** Tokens sent and received so far, counted the same way as the finished run's usage. */
  get tokensUsed(): number {
    let total = 0;
    for (const tokens of this.callTokens.values()) total += tokens;
    return total;
  }

  /** A message was written to stdin. It shows in the timeline once Claude echoes it back. */
  expect(input: RunInput): void {
    this.waiting.push(input);
  }

  /** The last turn has ended and every message sent has been answered, so the agent waits for a reply. */
  get settled(): boolean {
    return this.totals.results > 0 && !this.turnOpen && this.waiting.length === 0;
  }

  /** Settled, and the agent said there's nothing left to talk about, so the run ends rather than waits. */
  get wantsToEnd(): boolean {
    return this.settled && this.endAsked;
  }

  /** One line of stdout. Lines that aren't JSON are returned as runner logs rather than dropped. */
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
      case 'system':
        if (parsed.subtype === 'init' && parsed.model) this.model = parsed.model;
        return [];
      case 'assistant': {
        if (parsed.message?.id && parsed.message.usage) this.callTokens.set(parsed.message.id, tokensOf(parsed.message.usage));
        const content = parsed.message?.content;
        return (Array.isArray(content) ? content : []).flatMap((block) => this.assistantBlock(block, now));
      }
      case 'user': {
        if (parsed.isReplay) return this.replay(parsed);
        const content = parsed.message?.content;
        return Array.isArray(content)
          ? content.flatMap((block) => (block.type === 'tool_result' ? this.toolResult(block, parsed.tool_use_result, now) : []))
          : [];
      }
      case 'result':
        this.finished = this.result(parsed);
        return [];
      default:
        return [];
    }
  }

  /** The first echo is the run's prompt, which the runner already showed. Later ones are people's messages. */
  private replay(line: StreamLine): RunEventDraft[] {
    this.turnOpen = true;
    this.endAsked = false;
    if (!this.promptTaken) {
      this.promptTaken = true;
      return [];
    }
    const input = this.waiting.shift();
    const text = input?.text ?? asText(line.message?.content).trim();
    return text ? [{ type: 'message', role: 'user', text, ...(input && { by: input.by, inputId: input.inputId }) }] : [];
  }

  private path(filePath: string): string {
    if (!filePath) return '(unknown file)';
    if (!isAbsolute(filePath)) return filePath;
    const rel = relative(this.cwd, filePath);
    return rel.startsWith('..') ? filePath : rel;
  }

  private assistantBlock(block: Block, now: number): RunEventDraft[] {
    if (block.type === 'text') {
      if (hasEndMarker(block.text)) this.endAsked = true;
      const text = withoutEndMarker(block.text);
      if (!text) return [];
      this.lastAgentText = text;
      return [{ type: 'message', role: 'agent', text }];
    }
    if (block.type !== 'tool_use') return [];

    this.pending.set(block.id, { name: block.name, input: block.input ?? {}, startedAt: now });
    // Commands and file edits are reported once their result is in, with exit code and diff.
    if (block.name === 'Bash' || FILE_TOOLS.has(block.name)) return [];
    return [{ type: 'tool.call', id: block.id, tool: block.name, input: clip(JSON.stringify(block.input ?? {}, null, 2), RESULT_LIMIT).text }];
  }

  private toolResult(block: Extract<Block, { type: 'tool_result' }>, structured: unknown, now: number): RunEventDraft[] {
    const tool = this.pending.get(block.tool_use_id);
    this.pending.delete(block.tool_use_id);
    const text = cleanToolOutput(asText(block.content));
    const failed = block.is_error === true;

    if (!tool) {
      return [{ type: 'tool.result', id: block.tool_use_id, ok: !failed, ...this.clipResult(text) }];
    }

    if (tool.name === 'Bash') {
      const cmd = str(tool.input.command);
      if (failed && isDenial(text)) {
        return [{ type: 'log', level: 'warn', text: `Blocked \`${cmd}\`: shell commands are turned off for this run.` }];
      }
      const exit = failed ? /^Exit code (\d+)/.exec(text) : null;
      const exitCode = failed ? Number(exit?.[1] ?? 1) : 0;
      const body = exit ? text.slice(exit[0].length).replace(/^\n/, '') : text;
      this.prUrl = findPrUrl(body) ?? this.prUrl;
      return [
        {
          type: 'command',
          cmd,
          cwd: this.cwdLabel,
          exitCode,
          durationMs: Math.max(0, now - tool.startedAt),
          output: clip(body, OUTPUT_LIMIT).text,
        },
      ];
    }

    if (FILE_TOOLS.has(tool.name)) {
      if (failed) {
        return [
          { type: 'tool.call', id: block.tool_use_id, tool: tool.name, input: clip(JSON.stringify(tool.input, null, 2), RESULT_LIMIT).text },
          { type: 'tool.result', id: block.tool_use_id, ok: false, ...this.clipResult(text) },
        ];
      }
      return [this.fileChange(tool, structured)];
    }

    return [{ type: 'tool.result', id: block.tool_use_id, ok: !failed, ...this.clipResult(text) }];
  }

  private clipResult(text: string): { output: string; truncated: boolean } {
    const { text: output, truncated } = clip(text, RESULT_LIMIT);
    return { output, truncated };
  }

  private fileChange(tool: PendingTool, structured: unknown): RunEventDraft {
    const info = (structured && typeof structured === 'object' ? structured : {}) as {
      filePath?: string;
      type?: string;
      content?: string;
      structuredPatch?: Hunk[];
    };
    const path = this.path(info.filePath ?? str(tool.input.file_path));

    if (info.structuredPatch && info.structuredPatch.length > 0) {
      return { type: 'file.change', path, ...hunksToDiff(info.structuredPatch) };
    }

    // A new file has no patch; show its content as added lines.
    const created = info.type === 'create' ? str(info.content) : tool.name === 'Write' ? str(tool.input.content) : '';
    if (created) {
      const lines = splitLines(created);
      return { type: 'file.change', path, added: lines.length, removed: 0, diff: capLines([`@@ -0,0 +1,${lines.length} @@`, ...lines.map((l) => `+${l}`)]) };
    }

    // Older CLIs don't send a patch; fall back to what the edit asked for.
    const oldLines = splitLines(str(tool.input.old_string));
    const newLines = splitLines(str(tool.input.new_string));
    if (oldLines.length || newLines.length) {
      return {
        type: 'file.change',
        path,
        added: newLines.length,
        removed: oldLines.length,
        diff: capLines([...oldLines.map((l) => `-${l}`), ...newLines.map((l) => `+${l}`)]),
      };
    }
    return { type: 'file.change', path, added: 0, removed: 0 };
  }

  private result(line: StreamLine): FinishedDraft {
    const usage = line.usage ?? {};
    const totals = this.totals;
    this.turnOpen = false;
    totals.results++;
    totals.turns += line.num_turns ?? 0;
    totals.durationMs += line.duration_ms ?? 0;
    totals.tokensIn += tokensOf(usage) - (usage.output_tokens ?? 0);
    totals.tokensOut += usage.output_tokens ?? 0;
    totals.costUsd = Math.max(totals.costUsd, line.total_cost_usd ?? 0);

    for (const [name, counts] of Object.entries(line.modelUsage ?? {})) {
      const seen = this.models.get(name);
      // Session totals only grow; the larger figure wins if a line arrives out of step.
      this.models.set(name, {
        model: name,
        tokensIn: Math.max(seen?.tokensIn ?? 0, (counts.inputTokens ?? 0) + (counts.cacheReadInputTokens ?? 0) + (counts.cacheCreationInputTokens ?? 0)),
        tokensOut: Math.max(seen?.tokensOut ?? 0, counts.outputTokens ?? 0),
        costUsd: Math.max(seen?.costUsd ?? 0, counts.costUSD ?? 0),
      });
    }
    const models = [...this.models.values()].sort((a, b) => (b.costUsd ?? 0) - (a.costUsd ?? 0) || b.tokensIn + b.tokensOut - (a.tokensIn + a.tokensOut));
    const model = models[0]?.model ?? this.model;
    const failed = line.is_error === true || line.subtype !== 'success';
    const text = withoutEndMarker(line.result ?? '');
    const seconds = Math.round(totals.durationMs / 1000);
    const turns = totals.turns;

    let summary: string;
    if (line.subtype === 'error_max_budget_usd') summary = "Stopped at this run's spend limit.";
    else if (failed) summary = text || `Claude Code stopped: ${(line.subtype ?? 'error').replace(/_/g, ' ')}`;
    // The answer was already shown as the agent's last message.
    else if (!text || text === this.lastAgentText) summary = `Finished in ${turns} turn${turns === 1 ? '' : 's'} · ${seconds}s`;
    else summary = text;

    return {
      type: 'run.finished',
      status: failed ? 'failed' : 'done',
      summary: clip(summary, RESULT_LIMIT).text,
      prUrl: findPrUrl(text) ?? this.prUrl,
      usage: models.length
        ? {
            model: model || 'unknown',
            // The per-model figures include side calls (titles, summaries) that the turn usage leaves out.
            tokensIn: Math.max(totals.tokensIn, models.reduce((sum, item) => sum + item.tokensIn, 0)),
            tokensOut: Math.max(totals.tokensOut, models.reduce((sum, item) => sum + item.tokensOut, 0)),
            costUsd: totals.costUsd,
            models,
          }
        : { model: model || 'unknown', tokensIn: totals.tokensIn, tokensOut: totals.tokensOut, costUsd: totals.costUsd },
    };
  }
}
