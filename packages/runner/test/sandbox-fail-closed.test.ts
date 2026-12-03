// Claude Code quietly runs commands unsandboxed when its sandbox can't start, so the runner checks
// first and fails the run instead. Backs a claim in docs/what-the-runner-does.md.

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { RunEvent } from '@plio/protocol';

process.env.PLIO_HOME = mkdtempSync(join(tmpdir(), 'plio-failclosed-'));
// Never reached: the run must stop before Claude Code starts. If it did start, this makes it fail loudly.
process.env.PLIO_CLAUDE_BIN = join(tmpdir(), 'no-such-claude');

vi.mock('../src/adapters/claude-sandbox.js', async (original) => ({
  ...(await original<typeof import('../src/adapters/claude-sandbox.js')>()),
  claudeSandbox: async () => ({ ready: false, reason: 'ripgrep is missing.' }),
}));

const { Job } = await import('../src/job.js');

describe("Claude Code's sandbox", () => {
  it('fails the run when the sandbox cannot start, instead of running without it', async () => {
    const events: RunEvent[] = [];
    const handle = new Job({ runId: 'run_failclosed', title: 't', prompt: 'p', agent: { slug: 'a', name: 'A' }, runtime: 'Claude Code', allowCommands: true }, 'laptop', (_, batch) => (events.push(...batch), true));
    const finished = await handle.start();
    expect(finished).toMatchObject({ status: 'failed', summary: "Claude Code's sandbox can't start on this machine. ripgrep is missing." });
    expect(events.some((event) => event.type === 'command' || event.type === 'tool.call')).toBe(false);
  });
});
