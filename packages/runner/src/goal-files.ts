// Work shared between the runs of one goal. Each run gets a fresh worktree, so a run that builds on
// another's changes receives them as startFiles: the runner writes them in and commits them locally
// before the agent starts. That commit is where the run's own changes are measured from
// (changes.collected), while a pull request is still measured from the GitHub commit underneath,
// so it carries the whole goal's work.

import { lstatSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync, chmodSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import type { ProposedFile } from '@plio/protocol';
import { exec } from './exec.js';

export class GoalFilesError extends Error {}

/**
 * A path the runner may write: relative, no "." or ".." segments, nothing under .git, no NUL.
 * Anything else is refused outright rather than cleaned up.
 */
export function isSafeRepoPath(path: string): boolean {
  if (!path || path.length > 1000 || path.includes('\0') || path.includes('\\') || isAbsolute(path)) return false;
  const segments = path.split('/');
  return segments.every((segment) => segment !== '' && segment !== '.' && segment !== '..') && segments[0]!.toLowerCase() !== '.git';
}

/** True when `target` is `root` or inside it, after following symlinks on the way. */
const inside = (root: string, target: string): boolean => {
  const rel = relative(root, target);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
};

/**
 * The deepest existing folder on the way to `path`, resolved, must still be inside the worktree.
 * Without this, an earlier symlink in the list ("lib" → "/etc") would let a later file
 * ("lib/passwd") be written outside it.
 */
function assertContained(root: string, path: string): void {
  let dir = dirname(join(root, path));
  for (;;) {
    try {
      const real = realpathSync(dir);
      if (!inside(root, real)) throw new GoalFilesError(`${path} would be written outside the run's folder, so the earlier work wasn't applied.`);
      return;
    } catch (error) {
      if (error instanceof GoalFilesError) throw error;
      const parent = dirname(dir);
      if (parent === dir) throw new GoalFilesError(`Couldn't check where ${path} goes.`);
      dir = parent;
    }
  }
}

/** Writes the files into the worktree. Throws GoalFilesError on anything unsafe, before or during. */
export function writeStartFiles(cwd: string, files: ProposedFile[]): void {
  const root = realpathSync(cwd);
  const bad = files.find((file) => !isSafeRepoPath(file.path));
  if (bad) throw new GoalFilesError(`"${bad.path.slice(0, 200)}" isn't a path the runner writes, so the earlier work wasn't applied.`);
  for (const file of files) {
    assertContained(root, file.path);
    const full = join(root, file.path);
    if (file.change === 'deleted') {
      rmSync(full, { force: true, recursive: false });
      continue;
    }
    if (file.content === undefined) throw new GoalFilesError(`${file.path} came without its contents, so the earlier work wasn't applied.`);
    mkdirSync(dirname(full), { recursive: true });
    // Never write through whatever is there now: a symlink in its place would send the bytes elsewhere.
    try {
      if (lstatSync(full).isDirectory()) throw new GoalFilesError(`${file.path} is a folder in this copy, so the earlier work wasn't applied.`);
      rmSync(full, { force: true });
    } catch (error) {
      if (error instanceof GoalFilesError) throw error;
    }
    const bytes = file.encoding === 'base64' ? Buffer.from(file.content, 'base64') : Buffer.from(file.content, 'utf8');
    if (file.mode === '120000') {
      symlinkSync(bytes.toString('utf8'), full);
      continue;
    }
    writeFileSync(full, bytes, { flag: 'wx' });
    chmodSync(full, file.mode === '100755' ? 0o755 : 0o644);
  }
}

const git = (cwd: string, args: string[], signal?: AbortSignal) => exec('git', ['-C', cwd, ...args], { timeoutMs: 60_000, signal });

/**
 * Commits whatever is in the worktree as the starting point of this run, without the repository's
 * hooks or signing (neither is the agent's work), and returns that commit. With nothing to commit,
 * HEAD is the starting point.
 */
export async function commitStart(cwd: string, signal?: AbortSignal): Promise<string> {
  const add = await git(cwd, ['add', '-A'], signal);
  if (add.code !== 0) throw new GoalFilesError(`git add failed: ${(add.stderr || add.stdout).trim().split('\n').pop() ?? ''}`);
  const staged = await git(cwd, ['diff', '--cached', '--quiet'], signal);
  if (staged.code === 1) {
    const commit = await git(
      cwd,
      ['-c', 'user.name=plio', '-c', 'user.email=runner@agents.plio.si', '-c', 'commit.gpgsign=false', 'commit', '--no-verify', '--no-gpg-sign', '-q', '-m', 'plio: earlier work in this goal'],
      signal,
    );
    if (commit.code !== 0) throw new GoalFilesError(`git commit failed: ${(commit.stderr || commit.stdout).trim().split('\n').pop() ?? ''}`);
  } else if (staged.code !== 0) {
    throw new GoalFilesError(`git couldn't compare the earlier work: ${(staged.stderr || staged.stdout).trim().split('\n').pop() ?? ''}`);
  }
  const head = await git(cwd, ['rev-parse', 'HEAD'], signal);
  const sha = head.stdout.trim();
  if (head.code !== 0 || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sha)) throw new GoalFilesError("git couldn't name the starting commit.");
  return sha;
}
