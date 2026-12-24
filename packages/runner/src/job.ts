// One run on this machine: prepares its folder, drives the runtime adapter, and numbers every
// event. Events stay buffered until plio acks them, so a dropped connection loses nothing.

import type { RunEvent, RunEventDraft, RunJob, RunUsage } from '@plio/protocol';
import { adapterFor } from './adapters/index.js';
import { workDir } from './config.js';
import { Inbox, LimitReached, type FinishedDraft, type RunInput } from './adapters/types.js';
import { redactDeep } from './redact.js';
import { prepareWorkspace, WorkspaceError, type Workspace } from './workspace.js';
import { collectChanges, takePrBlock, type PrRequest } from './proposal.js';
import { describeSkills, writeSkills } from './skills.js';
import { join } from 'node:path';

const FLUSH_MS = 200;
const BATCH_MAX = 100;
/** How long a run waits for a reply once the agent has answered. PLIO_REPLY_MINUTES changes it. */
const REPLY_MINUTES = Number(process.env.PLIO_REPLY_MINUTES) > 0 ? Number(process.env.PLIO_REPLY_MINUTES) : 10;

const minutesLabel = (minutes: number): string => {
  const [amount, unit] = minutes >= 60 && minutes % 60 === 0 ? [minutes / 60, 'hour'] : [minutes, 'minute'];
  return `${amount} ${unit}${amount === 1 ? '' : 's'}`;
};

export type SendEvents = (runId: string, events: RunEvent[]) => boolean;

export class Job {
  private seq = 0;
  private unacked: RunEvent[] = [];
  /** Highest seq handed to the socket on this connection. Reset on reconnect so the rest is resent. */
  private sentUpTo = 0;
  private flushTimer: NodeJS.Timeout | null = null;
  private readonly abort = new AbortController();
  private readonly inbox = new Inbox();
  /** The time limit's clock. It stops while the agent waits for a reply. */
  private clock: NodeJS.Timeout | null = null;
  private clockLeftMs: number | null = null;
  private clockFrom = 0;
  private replyTimer: NodeJS.Timeout | null = null;
  private workspace: Workspace | null = null;
  /** Untracked folders the runner itself wrote into the workspace (skills), kept out of pull requests. */
  private runnerDirs: string[] = [];
  /** Pull requests the agent proposed that are still being read off disk. The run waits for them before it finishes. */
  private proposals: Promise<void>[] = [];
  finished = false;

  constructor(
    readonly job: RunJob,
    private readonly runnerName: string,
    private readonly send: SendEvents,
  ) {
    this.inbox.onIdle = (idle, usage) => (idle ? this.awaitReply(usage) : this.resume());
  }

  get runId(): string {
    return this.job.runId;
  }

  /** Done once it has finished and plio has stored every event. */
  get settled(): boolean {
    return this.finished && this.unacked.length === 0;
  }

  emit = (draft: RunEventDraft): void => {
    if (draft.type === 'message' && draft.role === 'agent') {
      const { text, request } = takePrBlock(draft.text);
      if (request) {
        this.proposals.push(this.propose(request));
        if (!text) return;
        draft = { ...draft, text };
      }
    }
    // File contents go as they are: masking a "secret" would change the code. Files that look like
    // they hold one are flagged instead, and whoever opens the pull request is warned.
    const redacted =
      draft.type === 'pr.proposed' || draft.type === 'changes.collected' ? { ...redactDeep({ ...draft, files: [] }), files: draft.files } : redactDeep(draft);
    const event = { ...redacted, seq: ++this.seq, ts: new Date().toISOString() } as RunEvent;
    this.unacked.push(event);
    if (this.seq - this.sentUpTo >= BATCH_MAX) this.flush();
    else if (!this.flushTimer) this.flushTimer = setTimeout(() => this.flush(), FLUSH_MS);
  };

  flush(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    const pending = this.unacked.filter((event) => event.seq > this.sentUpTo);
    for (let i = 0; i < pending.length; i += BATCH_MAX) {
      const batch = pending.slice(i, i + BATCH_MAX);
      if (!this.send(this.runId, batch)) return;
      this.sentUpTo = batch[batch.length - 1]!.seq;
    }
  }

  ack(seq: number): void {
    this.unacked = this.unacked.filter((event) => event.seq > seq);
  }

  /** After a reconnect: everything not acked goes again. plio ignores what it already has. */
  resend(): void {
    this.sentUpTo = this.unacked[0] ? this.unacked[0].seq - 1 : this.seq;
    this.flush();
  }

  /** The agent says its changes are ready: read them off disk and offer them to plio as a pull request. */
  private async propose(request: PrRequest): Promise<void> {
    const workspace = this.workspace;
    try {
      if (!workspace?.base) {
        this.emit({
          type: 'log',
          level: 'info',
          text: `${this.job.agent.name} has changes ready, but pull requests need a GitHub repository. ${workspace ? `They stay in ${workspace.cwd} on this machine.` : ''}`.trim(),
        });
        return;
      }
      const changes = await collectChanges(workspace.cwd, workspace.base.sha, this.runnerDirs);
      if ('problem' in changes) {
        this.emit({ type: 'log', level: 'error', text: `Couldn't offer a pull request: ${changes.problem}` });
        return;
      }
      if (!changes.files.length) {
        this.emit({ type: 'log', level: 'warn', text: `${this.job.agent.name} proposed a pull request, but nothing in its folder changed, so there's nothing to open.` });
        return;
      }
      this.emit({
        type: 'pr.proposed',
        title: request.title || this.job.title.slice(0, 256),
        body: request.body,
        baseSha: workspace.base.sha,
        baseBranch: workspace.base.branch,
        files: changes.files,
      });
    } catch (error) {
      this.emit({ type: 'log', level: 'error', text: `Couldn't offer a pull request: ${error instanceof Error ? error.message : String(error)}` });
    }
  }

  /** For a run in a goal: what it changed itself, so plio can pass the work on to the next run. */
  private async reportChanges(): Promise<void> {
    const workspace = this.workspace;
    if (!this.job.collectChanges || !workspace?.own) return;
    try {
      const changes = await collectChanges(workspace.cwd, workspace.own, this.runnerDirs);
      if ('problem' in changes) {
        this.emit({ type: 'log', level: 'error', text: `Couldn't pass this run's changes on: ${changes.problem}` });
        return;
      }
      if (changes.files.length) this.emit({ type: 'changes.collected', files: changes.files });
    } catch (error) {
      this.emit({ type: 'log', level: 'error', text: `Couldn't pass this run's changes on: ${error instanceof Error ? error.message : String(error)}` });
    }
  }

  /** Stops the run. While the agent waits for a reply there's nothing to interrupt, so it finishes as done. */
  cancel(): void {
    if (this.inbox.wrapUp()) return;
    this.abort.abort();
  }

  /** A person's message from the web. It reaches the agent between steps, or is reported as not delivered. */
  input(input: RunInput): void {
    const adapter = adapterFor(this.job.runtime);
    if (adapter && !adapter.steer) return this.undelivered(input, `${adapter.name} can't take messages while it works.`);
    if (this.finished || !this.inbox.push(input)) this.undelivered(input, 'The agent had already finished.');
  }

  private undelivered(input: RunInput, why: string): void {
    const preview = input.text.length > 80 ? `${input.text.slice(0, 79)}…` : input.text;
    this.emit({ type: 'log', level: 'warn', text: `${input.by}'s message didn't reach the agent: ${why} "${preview}"` });
  }

  /** The agent answered and waits. Its time limit stops counting until someone replies. */
  private awaitReply(usage?: RunUsage): void {
    this.pauseClock();
    this.emit({ type: 'turn.ended', endsAfterMinutes: REPLY_MINUTES, ...(usage && { usage }) });
    this.replyTimer = setTimeout(() => {
      this.emit({ type: 'log', level: 'info', text: `No reply in ${minutesLabel(REPLY_MINUTES)}, so the run ended.` });
      this.inbox.wrapUp();
    }, REPLY_MINUTES * 60_000);
  }

  private resume(): void {
    if (this.replyTimer) clearTimeout(this.replyTimer);
    this.replyTimer = null;
    this.runClock();
  }

  /** The clock starts once the workspace is ready, so a slow clone doesn't eat the agent's time. */
  private runClock(): void {
    if (this.clockLeftMs === null || this.clock) return;
    this.clockFrom = Date.now();
    const label = minutesLabel(this.job.maxMinutes!);
    this.clock = setTimeout(() => this.abort.abort(new LimitReached(`Stopped after ${label}, this run's time limit.`)), Math.max(0, this.clockLeftMs));
  }

  private pauseClock(): void {
    if (!this.clock || this.clockLeftMs === null) return;
    clearTimeout(this.clock);
    this.clock = null;
    this.clockLeftMs -= Date.now() - this.clockFrom;
  }

  private stopTimers(): void {
    this.pauseClock();
    this.clockLeftMs = null;
    if (this.replyTimer) clearTimeout(this.replyTimer);
    this.replyTimer = null;
  }

  /** Runs it to the end and resolves with how it finished. It never rejects. */
  async start(): Promise<FinishedDraft> {
    const adapter = adapterFor(this.job.runtime);
    let finished: FinishedDraft;
    try {
      if (!adapter) throw new WorkspaceError(`${this.job.runtime} isn't available on this runner.`);
      if (this.job.executionMode !== 'host' && adapter.sandbox !== 'native') {
        throw new WorkspaceError(`${adapter.name} does not have a supported native sandbox on this runner. Choose host access explicitly or use a sandbox-capable runtime.`);
      }
      this.emit({ type: 'run.started', runtime: adapter.name, model: this.job.model ?? 'default', runner: this.runnerName, cwd: workDir(this.runId) });
      this.emit({ type: 'message', role: 'user', text: this.job.prompt });
      const workspace = await prepareWorkspace(this.job, this.emit, this.abort.signal);
      this.workspace = workspace;
      this.emit({
        type: 'log',
        level: this.job.executionMode === 'host' ? 'warn' : 'info',
        text: this.job.executionMode === 'host'
          ? 'Execution mode: host access. The agent uses this machine user’s permissions.'
          : `Execution mode: ${adapter.name} native sandbox requested. The signed-in local CLI handles model access; sandbox guarantees depend on that CLI and OS version.`,
      });
      if (this.job.skills?.length && adapter.skillsDir) {
        this.runnerDirs.push(adapter.skillsDir);
        const note = describeSkills(writeSkills(join(workspace.cwd, adapter.skillsDir), this.job.skills));
        if (note) this.emit({ type: 'log', level: 'info', text: note });
      }
      if (!this.job.allowCommands) {
        const note = adapter.name === 'Codex'
          ? this.job.executionMode === 'host'
            ? 'Codex uses shell tools to read and edit files; host access was explicitly selected for this run.'
            : 'Codex uses shell tools to read and edit files inside its workspace-write sandbox; this runtime cannot provide file edits with shell completely disabled.'
          : adapter.shellOffNote;
        this.emit({ type: 'log', level: 'info', text: note });
      }
      if (this.job.executionMode !== 'host' && this.job.mcpServers?.length) {
        this.emit({ type: 'log', level: 'warn', text: 'Local MCP servers were withheld because they can run outside the agent sandbox.' });
      } else if (this.job.mcpServers?.length) {
        this.emit({ type: 'log', level: 'info', text: `Can use this machine's MCP servers: ${this.job.mcpServers.join(', ')}.` });
      }
      const unsupported = [this.job.maxBudgetUsd && !adapter.limits.spend && 'spend', this.job.maxTokens && !adapter.limits.tokens && 'token'].filter(Boolean);
      if (unsupported.length) {
        this.emit({ type: 'log', level: 'warn', text: `${adapter.name} reports usage only when it finishes, so this run's ${unsupported.join(' and ')} limit can't stop it early.` });
      }
      if (this.abort.signal.aborted) {
        finished = { type: 'run.finished', status: 'cancelled', summary: 'Stopped before it started.' };
      } else {
        this.clockLeftMs = this.job.maxMinutes ? this.job.maxMinutes * 60_000 : null;
        this.runClock();
        try {
          const adapterJob = this.job.executionMode === 'host' ? this.job : { ...this.job, mcpServers: [] };
          finished = await adapter.run({ job: adapterJob, cwd: workspace.cwd, cwdLabel: workspace.label, emit: this.emit, signal: this.abort.signal, inbox: this.inbox });
        } finally {
          this.stopTimers();
        }
      }
    } catch (error) {
      // A workspace problem is the whole story; anything else is a runner bug worth its own log line.
      const message = error instanceof Error ? error.message : String(error);
      if (this.abort.signal.aborted) {
        finished = { type: 'run.finished', status: 'cancelled', summary: 'Stopped before it finished.' };
      } else {
        if (!(error instanceof WorkspaceError)) this.emit({ type: 'log', level: 'error', text: message });
        finished = { type: 'run.finished', status: 'failed', summary: error instanceof WorkspaceError ? message : `The runner hit an error: ${message}` };
      }
    }
    for (const input of this.inbox.close()) this.undelivered(input, 'The run ended first.');
    await Promise.allSettled(this.proposals);
    if (finished.status === 'done') await this.reportChanges();
    this.emit(finished);
    this.finished = true;
    this.flush();
    return finished;
  }
}
