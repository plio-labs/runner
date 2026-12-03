import { describe, expect, it } from 'vitest';
import type { RunJob } from '@plio/protocol';
import { claudeArgs } from '../src/adapters/claude-code.js';

const job: RunJob = { runId: 'run_1', title: 't', prompt: 'p', agent: { slug: 'a', name: 'A' }, runtime: 'Claude Code', allowCommands: true };

describe("Claude Code's sandbox", () => {
  it('turns it on through settings, with no way out for commands', () => {
    const args = claudeArgs({ job });
    // Claude Code has no --sandbox flag; passing one fails the run before it starts.
    expect(args).not.toContain('--sandbox');
    const settings = JSON.parse(args[args.indexOf('--settings') + 1]!) as { sandbox: Record<string, unknown> };
    expect(settings.sandbox).toEqual({ enabled: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false });
  });

  it('leaves it off for host access', () => {
    expect(claudeArgs({ job: { ...job, executionMode: 'host' } })).not.toContain('--settings');
  });
});
