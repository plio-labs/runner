import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { RunEvent } from '@plio/protocol';
import { collectChanges, takePrBlock } from '../src/proposal.js';
import { Job } from '../src/job.js';

describe('takePrBlock', () => {
  it('takes the block out of the reply and reads its title and description', () => {
    const reply = [
      'I fixed the hosts script.',
      '',
      '[[plio:pr]]',
      'title: Check for admin rights in changehost.bat',
      'body:',
      '## What changed',
      '- Skips entries already present.',
      '[[/plio:pr]]',
    ].join('\n');
    expect(takePrBlock(reply)).toEqual({
      text: 'I fixed the hosts script.',
      request: { title: 'Check for admin rights in changehost.bat', body: '## What changed\n- Skips entries already present.' },
    });
  });

  it('treats what follows the title as the description when there is no body line, and tolerates a missing close', () => {
    expect(takePrBlock('Done.\n[[plio:pr]]\ntitle: "Fix typo"\nFixes the README typo.').request).toEqual({ title: 'Fix typo', body: 'Fixes the README typo.' });
  });

  it('leaves a reply without a block alone', () => {
    expect(takePrBlock('Just an answer.')).toEqual({ text: 'Just an answer.', request: null });
  });
});

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();

function repo(): { cwd: string; base: string } {
  const cwd = mkdtempSync(join(tmpdir(), 'plio-proposal-'));
  dirs.push(cwd);
  git(cwd, 'init', '-q');
  git(cwd, 'config', 'user.email', 't@example.com');
  git(cwd, 'config', 'user.name', 'T');
  writeFileSync(join(cwd, 'README.md'), 'one\ntwo\n');
  writeFileSync(join(cwd, 'old.txt'), 'bye\n');
  writeFileSync(join(cwd, '.gitignore'), 'dist/\n');
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-qm', 'base');
  return { cwd, base: git(cwd, 'rev-parse', 'HEAD') };
}

describe('collectChanges', () => {
  it('lists edits, deletions and new files against the base commit, leaving out ignored and runner-written folders', async () => {
    const { cwd, base } = repo();
    writeFileSync(join(cwd, 'README.md'), 'one\n2\nthree\n');
    unlinkSync(join(cwd, 'old.txt'));
    writeFileSync(join(cwd, 'run.sh'), '#!/bin/sh\necho hi\n');
    chmodSync(join(cwd, 'run.sh'), 0o755);
    writeFileSync(join(cwd, 'logo.bin'), Buffer.from([0, 255, 1, 254]));
    symlinkSync('README.md', join(cwd, 'link'));
    mkdirSync(join(cwd, 'dist'));
    writeFileSync(join(cwd, 'dist', 'out.js'), 'built');
    mkdirSync(join(cwd, '.claude', 'skills', 'deploy'), { recursive: true });
    writeFileSync(join(cwd, '.claude', 'skills', 'deploy', 'SKILL.md'), 'skill');
    writeFileSync(join(cwd, 'config.env'), 'API_KEY=abcdefgh\n');

    const changes = await collectChanges(cwd, base, ['.claude/skills']);
    expect('files' in changes).toBe(true);
    if (!('files' in changes)) return;
    const byPath = Object.fromEntries(changes.files.map((file) => [file.path, file]));
    expect(Object.keys(byPath).sort()).toEqual(['README.md', 'config.env', 'link', 'logo.bin', 'old.txt', 'run.sh']);
    expect(byPath['README.md']).toMatchObject({ change: 'modified', added: 2, removed: 1, mode: '100644', encoding: 'utf8', content: 'one\n2\nthree\n' });
    expect(byPath['old.txt']).toEqual({ path: 'old.txt', change: 'deleted', added: 0, removed: 1 });
    expect(byPath['run.sh']).toMatchObject({ change: 'added', mode: '100755', added: 2 });
    expect(byPath['logo.bin']).toMatchObject({ encoding: 'base64', content: Buffer.from([0, 255, 1, 254]).toString('base64') });
    expect(byPath['link']).toMatchObject({ mode: '120000', content: 'README.md' });
    expect(byPath['config.env']).toMatchObject({ secret: true, content: 'API_KEY=abcdefgh\n' });
  });

  it('finds nothing when the folder matches the base commit', async () => {
    const { cwd, base } = repo();
    expect(await collectChanges(cwd, base)).toEqual({ files: [] });
  });
});

describe('Job proposals', () => {
  it('strips the block from the reply, and an empty reply with only a block sends no message', () => {
    const sent: RunEvent[] = [];
    const handle = new Job({ runId: 'run_1', title: 't', prompt: 'p', agent: { slug: 'a', name: 'A' }, runtime: 'Claude Code', allowCommands: false }, 'laptop', (_, events) => (sent.push(...events), true));
    handle.emit({ type: 'message', role: 'agent', text: 'All done.\n[[plio:pr]]\ntitle: x\n[[/plio:pr]]' });
    handle.emit({ type: 'message', role: 'agent', text: '[[plio:pr]]\ntitle: y\n[[/plio:pr]]' });
    handle.flush();
    expect(sent.filter((event) => event.type === 'message').map((event) => event.type === 'message' && event.text)).toEqual(['All done.']);
  });
});
