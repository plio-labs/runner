// Gives each run its own folder. With a repo, that's a git worktree, so the agent never touches
// anyone's working copy and several runs on one repo don't collide.

import { existsSync, mkdirSync } from 'node:fs';
import { basename, dirname, isAbsolute } from 'node:path';
import type { RunEventDraft, RunJob } from '@plio/protocol';
import { exec } from './exec.js';
import { repoCacheDir, workDir } from './config.js';
import { clip } from './adapters/types.js';
import { commitStart, GoalFilesError, writeStartFiles } from './goal-files.js';

export interface Workspace {
  cwd: string;
  label: string;
  /** For a GitHub repository: the commit the worktree started from, and its branch. A pull request is based on them. */
  base?: { sha: string; branch: string };
  /**
   * For a run in a goal: the local commit holding the earlier work it was given. Its own changes
   * (changes.collected) are measured from here; a pull request is still measured from `base`.
   */
  own?: string;
}

const GITHUB_REPO = /^[\w.-]+\/[\w.-]+$/;

export class WorkspaceError extends Error {}

/**
 * Runs the runner's own git housekeeping. It isn't the agent's work, so it only reaches the
 * timeline as a full command when it fails; success is summed up in one line.
 */
async function git(args: string[], emit: (event: RunEventDraft) => void, label: string, cwd?: string, signal?: AbortSignal, token?: string, isolateGithubCredentials = false): Promise<string> {
  const started = Date.now();
  const env = isolateGithubCredentials ? {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_CONFIG_COUNT: token ? '3' : '2',
    GIT_CONFIG_KEY_0: 'credential.helper',
    GIT_CONFIG_VALUE_0: '',
    GIT_CONFIG_KEY_1: 'http.https://github.com/.extraheader',
    GIT_CONFIG_VALUE_1: '',
    ...(token ? {
      GIT_CONFIG_KEY_2: 'http.https://github.com/.extraheader',
      GIT_CONFIG_VALUE_2: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`,
    } : {}),
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '',
    SSH_ASKPASS: '',
    GCM_INTERACTIVE: 'Never',
  } : undefined;
  const result = await exec('git', args, { cwd, timeoutMs: 10 * 60_000, signal, env: env ? { ...process.env, ...env } : undefined });
  if (result.code !== 0) {
    const output = (result.stdout + result.stderr).trim();
    emit({
      type: 'command',
      cmd: `git ${args.join(' ')}`,
      cwd: label,
      exitCode: result.code,
      durationMs: Date.now() - started,
      output: clip(output, 4_000).text,
    });
    throw new WorkspaceError(`git ${args[0]} failed: ${output.split('\n').pop() ?? ''}`);
  }
  return result.stdout.trim();
}

export async function prepareWorkspace(job: RunJob, emit: (event: RunEventDraft) => void, signal?: AbortSignal): Promise<Workspace> {
  const started = Date.now();
  const workspace = await prepare(job, emit, signal);
  if (job.repo) {
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    emit({ type: 'log', level: 'info', text: `Working in a fresh worktree of ${workspace.label} (ready in ${seconds}s)` });
  }
  if (job.repo && (job.startFiles?.length || job.collectChanges)) {
    try {
      if (job.startFiles?.length) writeStartFiles(workspace.cwd, job.startFiles);
      workspace.own = await commitStart(workspace.cwd, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new WorkspaceError(error instanceof GoalFilesError ? error.message : `Couldn't apply the earlier work in this goal: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (job.startFiles?.length) {
      const count = job.startFiles.length;
      emit({ type: 'log', level: 'info', text: `Applied earlier work from this goal: ${count} file${count === 1 ? '' : 's'}.` });
    }
  }
  return workspace;
}

async function prepare(job: RunJob, emit: (event: RunEventDraft) => void, signal?: AbortSignal): Promise<Workspace> {
  const target = workDir(job.runId);
  mkdirSync(dirname(target), { recursive: true });

  if (!job.repo) {
    mkdirSync(target, { recursive: true });
    return { cwd: target, label: 'empty folder' };
  }

  if (isAbsolute(job.repo)) {
    if (!existsSync(job.repo)) throw new WorkspaceError(`${job.repo} doesn't exist on this machine.`);
    const top = (await exec('git', ['-C', job.repo, 'rev-parse', '--show-toplevel'], { signal })).stdout.trim();
    if (!top) throw new WorkspaceError(`${job.repo} isn't a git repository.`);
    const label = basename(top);
    const branch = (await exec('git', ['-C', top, 'rev-parse', '--abbrev-ref', 'HEAD'], { signal })).stdout.trim() || 'HEAD';
    await git(['-C', top, 'worktree', 'add', '--detach', target, 'HEAD'], emit, label, undefined, signal);
    return { cwd: target, label: `${label} @ ${branch}` };
  }

  if (!GITHUB_REPO.test(job.repo)) throw new WorkspaceError(`"${job.repo}" isn't a repository this runner understands.`);

  // One shared clone per repo, kept up to date; each run branches a worktree off it.
  const cache = repoCacheDir(job.repo);
  if (existsSync(cache)) {
    await git(['-C', cache, 'remote', 'set-url', 'origin', `https://github.com/${job.repo}.git`], emit, job.repo, undefined, signal);
    await git(['-C', cache, 'fetch', '--prune', 'origin'], emit, job.repo, undefined, signal, job.githubToken, true);
  } else {
    mkdirSync(dirname(cache), { recursive: true });
    await git(['clone', '--filter=blob:none', `https://github.com/${job.repo}.git`, cache], emit, job.repo, undefined, signal, job.githubToken, true);
  }
  const head = (await exec('git', ['-C', cache, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], { signal })).stdout.trim() || 'origin/main';
  await git(['-C', cache, 'worktree', 'add', '--detach', target, head], emit, job.repo, undefined, signal);
  if (job.gitAuthor) await commitAs(cache, target, job.gitAuthor, emit, job.repo, signal);
  const branch = head.replace(/^origin\//, '');
  const sha = await git(['-C', target, 'rev-parse', 'HEAD'], emit, job.repo, undefined, signal);
  return { cwd: target, label: `${job.repo} @ ${branch}`, base: { sha, branch } };
}

/**
 * Makes commits in this worktree carry the employee's name instead of the machine owner's. It's set on
 * the worktree alone, so runs by different employees on the same repo don't overwrite each other.
 */
async function commitAs(cache: string, target: string, author: NonNullable<RunJob['gitAuthor']>, emit: (event: RunEventDraft) => void, label: string, signal?: AbortSignal): Promise<void> {
  try {
    await git(['-C', cache, 'config', 'extensions.worktreeConfig', 'true'], emit, label, undefined, signal);
    await git(['-C', target, 'config', '--worktree', 'user.name', author.name], emit, label, undefined, signal);
    await git(['-C', target, 'config', '--worktree', 'user.email', author.email], emit, label, undefined, signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    emit({ type: 'log', level: 'warn', text: `Couldn't set the commit author to ${author.name}; commits will use this machine's git identity.` });
  }
}
