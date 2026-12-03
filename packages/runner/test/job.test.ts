import { describe, expect, it } from 'vitest';
import type { RunEvent } from '@plio/protocol';
import { Job } from '../src/job.js';

const job = { runId: 'run_1', title: 't', prompt: 'p', agent: { slug: 'a', name: 'A' }, runtime: 'Claude Code', allowCommands: false };

describe('Job event delivery', () => {
  it('numbers events, keeps them until acked, and resends after a reconnect', () => {
    const sent: RunEvent[][] = [];
    let online = true;
    const handle = new Job(job, 'laptop', (_, events) => {
      if (!online) return false;
      sent.push(events);
      return true;
    });

    handle.emit({ type: 'log', level: 'info', text: 'one' });
    handle.emit({ type: 'log', level: 'info', text: 'two' });
    handle.flush();
    expect(sent.flat().map((event) => event.seq)).toEqual([1, 2]);

    handle.ack(1);
    online = false;
    handle.emit({ type: 'log', level: 'info', text: 'three' });
    handle.flush();
    expect(sent).toHaveLength(1);

    online = true;
    handle.resend();
    expect(sent[1]!.map((event) => event.seq)).toEqual([2, 3]);
  });

  it('redacts before numbering', () => {
    const sent: RunEvent[] = [];
    const handle = new Job(job, 'laptop', (_, events) => (sent.push(...events), true));
    handle.emit({ type: 'log', level: 'info', text: 'API_KEY=abcdefgh' });
    handle.flush();
    expect(sent[0]).toMatchObject({ seq: 1, text: 'API_KEY=••••' });
  });
});
