import type { RunEventDraft, RunJob, RunnerRuntime, RunUsage } from '@plio/protocol';

export type FinishedDraft = Extract<RunEventDraft, { type: 'run.finished' }>;

export interface AdapterContext {
  job: RunJob;
  /** The worktree (or empty folder) the agent works in. */
  cwd: string;
  /** How the timeline names that folder, e.g. "acme/web @ main". */
  cwdLabel: string;
  emit: (event: RunEventDraft) => void;
  /** Aborted when the person stops the run, or with a LimitReached when it runs out of time. */
  signal: AbortSignal;
  /** Messages people send while the run is going, and replies once a turn ends. Only adapters that can steer open it. */
  inbox: Inbox;
}

/** One per coding agent CLI. Turns its machine-readable output into plio's run events. */
export interface RuntimeAdapter {
  /** The name the web shows and jobs ask for, e.g. "Claude Code". */
  name: string;
  /** Native runtime sandbox support used for isolated jobs. */
  sandbox: 'native' | 'unsupported';
  /** Limits it can stop a run at. Time limits work for every runtime; the runner enforces them. */
  limits: { spend: boolean; tokens: boolean };
  /** The command people know it by, e.g. "claude". */
  cli: string;
  /** What `plio login` launches to sign in. Null when the CLI can't be found. */
  loginCommand(): Promise<{ bin: string; args: string[] } | null>;
  /** What the timeline says when a run has shell commands turned off. */
  shellOffNote: string;
  /** Can take messages mid-run, which reach the agent between its steps, and replies once a turn ends. */
  steer: boolean;
  /** Where in the run's folder it reads project skills. Without one, the adapter places them itself. */
  skillsDir?: string;
  detect(): Promise<RunnerRuntime | null>;
  /** Resolves with the run's last event. It never rejects: failures become a failed run.finished. */
  run(context: AdapterContext): Promise<FinishedDraft>;
}

/** Why a run was stopped early when it ran into one of its limits. Passed as the abort reason. */
export class LimitReached extends Error {}

export const clip = (text: string, max: number): { text: string; truncated: boolean } =>
  text.length > max ? { text: `${text.slice(0, max)}\n… ${text.length - max} more characters`, truncated: true } : { text, truncated: false };

/** A person's message for the agent, sent from the web while the run is going. */
export interface RunInput {
  inputId: string;
  text: string;
  by: string;
}

/**
 * Holds messages until the agent can take them. Messages that arrive while the workspace is still
 * being set up wait here; once the adapter opens it, each goes straight through.
 *
 * It also knows when the agent is waiting for a reply: it has answered everything sent so far and
 * the conversation stays open, so the next message starts a new turn.
 */
export class Inbox {
  private queue: RunInput[] = [];
  private deliver: ((input: RunInput) => boolean) | null = null;
  private end: (() => void) | null = null;
  private closed = false;
  private idle = false;
  /** Told when the agent starts waiting for a reply, with usage so far, and when it has work again. */
  onIdle: (idle: boolean, usage?: RunUsage) => void = () => {};

  /** False when it can't reach the agent any more, e.g. it has already finished. */
  push(input: RunInput): boolean {
    if (this.closed) return false;
    if (!this.deliver) {
      this.queue.push(input);
      return true;
    }
    if (this.idle) {
      this.idle = false;
      this.onIdle(false);
    }
    return this.deliver(input);
  }

  /** The adapter takes over delivery, starting with anything that was waiting. `end` closes the conversation. */
  open(deliver: (input: RunInput) => boolean, end: () => void): void {
    if (this.closed) return;
    this.deliver = deliver;
    this.end = end;
    for (const input of this.queue.splice(0)) deliver(input);
  }

  /** The adapter's turn is over and nothing sent is still unanswered. */
  waitForReply(usage?: RunUsage): void {
    if (this.closed || this.idle) return;
    this.idle = true;
    this.onIdle(true, usage);
  }

  get waiting(): boolean {
    return this.idle && !this.closed;
  }

  /** Ends the conversation while the agent waits for a reply, so the run finishes as done. False if it's busy. */
  wrapUp(): boolean {
    if (!this.waiting || !this.end) return false;
    this.end();
    return true;
  }

  /** Nothing more gets through. Returns what was still waiting, so it can be reported as undelivered. */
  close(): RunInput[] {
    this.closed = true;
    this.idle = false;
    this.deliver = null;
    this.end = null;
    return this.queue.splice(0);
  }

  get isOpen(): boolean {
    return !this.closed;
  }
}
