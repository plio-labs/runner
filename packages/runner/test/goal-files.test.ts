import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ProposedFile, RunEvent } from '@plio/protocol';
import { commitStart, GoalFilesError, isSafeRepoPath, writeStartFiles } from '../src/goal-files.js';
import { collectChanges } from '../src/proposal.js';
import { Job } from '../src/job.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();

function repo(): { cwd: string; base: string } {
  const cwd = mkdtempSync(join(tmpdir(), 'plio-goal-'));
  dirs.push(cwd);
  git(cwd, 'init', '-q');
  git(cwd, 'config', 'user.email', 't@example.com');
  git(cwd, 'config', 'user.name', 'T');
  writeFileSync(join(cwd, 'README.md'), 'one\n');
  writeFileSync(join(cwd, 'old.txt'), 'bye\n');
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-qm', 'base');
  return { cwd, base: git(cwd, 'rev-parse', 'HEAD') };
}

const text = (path: string, content: string, change: ProposedFile['change'] = 'modified'): ProposedFile => ({ path, change, added: 1, removed: 0, mode: '100644', encoding: 'utf8', content });

describe('isSafeRepoPath', () => {
  it('takes plain relative paths and refuses everything that could escape or touch git', () => {
    expect(isSafeRepoPath('src/a.ts')).toBe(true);
    expect(isSafeRepoPath('.github/workflows/ci.yml')).toBe(true);
    for (const bad of ['', '/etc/passwd', '../x', 'a/../../x', 'a//b', './a', '.git/config', '.GIT/hooks/pre-commit', 'a\\b', 'a\0b']) {
      expect(isSafeRepoPath(bad), bad).toBe(false);
    }
  });
});

describe('writeStartFiles', () => {
  it('writes edits, new files, binaries, executables and symlinks, and removes deleted files', () => {
    const { cwd } = repo();
    writeStartFiles(cwd, [
      text('README.md', 'two\n'),
      text('src/new.ts', 'export {};\n', 'added'),
      { path: 'bin/run.sh', change: 'added', added: 1, removed: 0, mode: '100755', encoding: 'utf8', content: '#!/bin/sh\n' },
      { path: 'logo.bin', change: 'added', added: 0, removed: 0, mode: '100644', encoding: 'base64', content: Buffer.from([0, 255]).toString('base64') },
      { path: 'link', change: 'added', added: 0, removed: 0, mode: '120000', encoding: 'utf8', content: 'README.md' },
      { path: 'old.txt', change: 'deleted', added: 0, removed: 1 },
      { path: 'never-existed.txt', change: 'deleted', added: 0, removed: 0 },
    ]);
    expect(readFileSync(join(cwd, 'README.md'), 'utf8')).toBe('two\n');
    expect(readFileSync(join(cwd, 'src/new.ts'), 'utf8')).toBe('export {};\n');
    expect(statSync(join(cwd, 'bin/run.sh')).mode & 0o111).not.toBe(0);
    expect([...readFileSync(join(cwd, 'logo.bin'))]).toEqual([0, 255]);
    expect(readlinkSync(join(cwd, 'link'))).toBe('README.md');
    expect(existsSync(join(cwd, 'old.txt'))).toBe(false);
  });

  it('refuses an unsafe path before writing anything', () => {
    const { cwd } = repo();
    expect(() => writeStartFiles(cwd, [text('README.md', 'changed\n'), text('../outside.txt', 'x')])).toThrow(GoalFilesError);
    expect(readFileSync(join(cwd, 'README.md'), 'utf8')).toBe('one\n');
  });

  it('never writes through a symlink that points outside the folder', () => {
    const { cwd } = repo();
    const outside = mkdtempSync(join(tmpdir(), 'plio-outside-'));
    dirs.push(outside);
    expect(() =>
      writeStartFiles(cwd, [
        { path: 'lib', change: 'added', added: 0, removed: 0, mode: '120000', encoding: 'utf8', content: outside },
        text('lib/passwd', 'pwned', 'added'),
      ]),
    ).toThrow(/outside the run's folder/);
    expect(existsSync(join(outside, 'passwd'))).toBe(false);
  });

  it('replaces a symlink in place of a file rather than writing through it', () => {
    const { cwd } = repo();
    const outside = mkdtempSync(join(tmpdir(), 'plio-outside-'));
    dirs.push(outside);
    writeFileSync(join(outside, 'target.txt'), 'keep\n');
    execFileSync('ln', ['-s', join(outside, 'target.txt'), join(cwd, 'notes.txt')]);
    writeStartFiles(cwd, [text('notes.txt', 'mine\n')]);
    expect(lstatSync(join(cwd, 'notes.txt')).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(cwd, 'notes.txt'), 'utf8')).toBe('mine\n');
    expect(readFileSync(join(outside, 'target.txt'), 'utf8')).toBe('keep\n');
  });

  it('refuses a file without contents', () => {
    const { cwd } = repo();
    expect(() => writeStartFiles(cwd, [{ path: 'a.txt', change: 'added', added: 0, removed: 0 }])).toThrow(/without its contents/);
  });
});

describe('commitStart', () => {
  it('commits the earlier work, so a run reports only its own changes while the base still sees everything', async () => {
    const { cwd, base } = repo();
    // A repository hook must not run for plio's own commit.
    mkdirSync(join(cwd, '.git', 'hooks'), { recursive: true });
    writeFileSync(join(cwd, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    writeStartFiles(cwd, [text('README.md', 'from task one\n'), text('a.ts', 'a\n', 'added')]);
    const own = await commitStart(cwd);
    expect(own).not.toBe(base);

    // The agent's work in this run.
    writeFileSync(join(cwd, 'b.ts'), 'b\n');
    const mine = await collectChanges(cwd, own);
    expect('files' in mine && mine.files.map((file) => file.path)).toEqual(['b.ts']);
    const all = await collectChanges(cwd, base);
    expect('files' in all && all.files.map((file) => file.path).sort()).toEqual(['README.md', 'a.ts', 'b.ts']);
  });

  it('returns HEAD when there is nothing to commit', async () => {
    const { cwd, base } = repo();
    expect(await commitStart(cwd)).toBe(base);
  });
});

describe('Job changes.collected', () => {
  it('keeps file contents unmasked, like a proposal, and masks nothing else away', () => {
    const sent: RunEvent[] = [];
    const handle = new Job({ runId: 'run_g', title: 't', prompt: 'p', agent: { slug: 'a', name: 'A' }, runtime: 'Claude Code', allowCommands: false }, 'laptop', (_, events) => (sent.push(...events), true));
    handle.emit({ type: 'changes.collected', files: [text('config.env', 'API_KEY=abcdefghijklmnop\n', 'added')] });
    handle.flush();
    const event = sent.find((item) => item.type === 'changes.collected');
    expect(event?.type === 'changes.collected' && event.files[0]!.content).toBe('API_KEY=abcdefghijklmnop\n');
  });
});
