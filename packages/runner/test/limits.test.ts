import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { RunEvent, RunJob } from '@plio/protocol';

// Both are read when the modules load, so they're set before importing. The fake can't sandbox,
// so these runs use host access; the sandbox has its own tests.
process.env.PLIO_CLAUDE_BIN = join(__dirname, 'fixtures/fake-claude.mjs');
process.env.PLIO_HOME = mkdtempSync(join(tmpdir(), 'plio-limits-'));
// A short reply window, so a run nobody answers ends within the test.
process.env.PLIO_REPLY_MINUTES = '0.01';

let Job: typeof import('../src/job.js').Job;
beforeAll(async () => {
  ({ Job } = await import('../src/job.js'));
});

const run = async (limits: Partial<RunJob>) => {
  const events: RunEvent[] = [];
  const job = new Job({ runId: `run_${Math.random().toString(36).slice(2)}`, title: 't', prompt: 'loop', agent: { slug: 'a', name: 'A' }, runtime: 'Claude Code', allowCommands: false, executionMode: 'host', ...limits }, 'laptop', (_, batch) => (events.push(...batch), true));
  await job.start();
  return { events, finished: events.find((event) => event.type === 'run.finished') };
};

describe('run limits', () => {
  it('stops at the token limit', async () => {
    const { events, finished } = await run({ maxTokens: 3_000 });
    expect(finished).toMatchObject({ status: 'failed', summary: "Stopped at 3K tokens, this run's token limit." });
    expect(events.filter((event) => event.type === 'message' && event.role === 'agent')).toHaveLength(3);
  });

  it('stops at the time limit', async () => {
    const started = Date.now();
    const { finished } = await run({ maxMinutes: 0.005 });
    expect(finished).toMatchObject({ status: 'failed', summary: "Stopped after 0.005 minutes, this run's time limit." });
    expect(Date.now() - started).toBeLessThan(3_000);
  });
});

type Job = InstanceType<typeof import('../src/job.js').Job>;

const steerJob = (runId: string) => {
  const events: RunEvent[] = [];
  const job = new Job({ runId, title: 't', prompt: 'steer', agent: { slug: 'a', name: 'A' }, runtime: 'Claude Code', allowCommands: false, executionMode: 'host' }, 'laptop', (_, batch) => (events.push(...batch), true));
  return { job, events };
};

/** Flushes the job's events until one matches. */
const waitFor = async (job: Job, events: RunEvent[], match: (event: RunEvent) => boolean, count = 1) => {
  while (events.filter(match).length < count) {
    job.flush();
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

const turnEnded = (event: RunEvent) => event.type === 'turn.ended';

describe('messages mid-run', () => {
  it('passes a message to the agent while it works and shows it once the agent has it', async () => {
    const { job, events } = steerJob('run_steer');
    const done = job.start();
    // Wait for the agent's first step, then send.
    await waitFor(job, events, (event) => event.type === 'message' && event.role === 'agent');
    job.input({ inputId: 'in_1', text: 'use tabs, not spaces', by: 'Sam' });
    await waitFor(job, events, turnEnded);
    job.cancel();
    await done;

    const sent = events.find((event) => event.type === 'message' && event.role === 'user' && event.inputId === 'in_1');
    expect(sent).toMatchObject({ text: 'use tabs, not spaces', by: 'Sam' });
    const answer = events.filter((event) => event.type === 'message' && event.role === 'agent').at(-1);
    expect(answer).toMatchObject({ text: 'heard: use tabs, not spaces' });
    // Stopping a run that waits for a reply just ends the conversation.
    expect(events.find((event) => event.type === 'run.finished')).toMatchObject({ status: 'done' });
    // The echoed prompt isn't shown twice.
    expect(events.filter((event) => event.type === 'message' && event.role === 'user')).toHaveLength(2);
  });

  it('waits for a reply once the agent has answered, and the reply starts a new turn', async () => {
    const { job, events } = steerJob('run_reply');
    const done = job.start();
    await waitFor(job, events, turnEnded);
    expect(events.find(turnEnded)).toMatchObject({ endsAfterMinutes: 0.01, usage: { costUsd: 0.01 } });

    job.input({ inputId: 'in_3', text: 'good thanks', by: 'Sam' });
    await waitFor(job, events, turnEnded, 2);
    job.cancel();
    await done;

    expect(events.find((event) => event.type === 'message' && event.inputId === 'in_3')).toMatchObject({ role: 'user', by: 'Sam' });
    expect(events.filter((event) => event.type === 'message' && event.role === 'agent').at(-1)).toMatchObject({ text: 'reply: good thanks' });
    expect(events.find((event) => event.type === 'run.finished')).toMatchObject({ status: 'done', usage: { costUsd: 0.02 } });
  });

  it('ends on its own when nobody replies in time', async () => {
    const { job, events } = steerJob('run_quiet');
    await job.start();
    expect(events.some(turnEnded)).toBe(true);
    expect(events.find((event) => event.type === 'log' && event.text.startsWith('No reply'))).toBeTruthy();
    expect(events.find((event) => event.type === 'run.finished')).toMatchObject({ status: 'done' });
  });

  it('says so when a message arrives after the run ended', async () => {
    const { job, events } = steerJob('run_late');
    await job.start();
    job.input({ inputId: 'in_2', text: 'too late', by: 'Sam' });
    job.flush();
    expect(events.at(-1)).toMatchObject({ type: 'log', level: 'warn', text: expect.stringContaining("Sam's message didn't reach the agent") });
  });
});
