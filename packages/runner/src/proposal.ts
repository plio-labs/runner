// Pull requests the agent proposes. The agent can't branch, commit or push (no credentials, no
// network, and git's own records sit outside its sandbox), so when it says its work is ready, the
// runner reads the changed files out of the run's folder and hands them to plio. A person then
// decides whether plio opens the pull request.

import { lstatSync, readFileSync, readlinkSync } from 'node:fs';
import { isUtf8 } from 'node:buffer';
import { join } from 'node:path';
import {
  PROPOSAL_FILE_BYTES,
  PROPOSAL_MAX_FILES,
  PROPOSAL_TOTAL_BYTES,
  type ProposedFile,
} from '@plio/protocol';
import { exec } from './exec.js';
import { redact } from './redact.js';

export const PR_OPEN = '[[plio:pr]]';
export const PR_CLOSE = '[[/plio:pr]]';
const BLOCK = /\[\[\s*plio:pr\s*\]\]([\s\S]*?)(?:\[\[\s*\/\s*plio:pr\s*\]\]|$)/i;

export interface PrRequest {
  title: string;
  body: string;
}

/**
 * Takes the agent's pull request block out of its reply. The reply keeps everything else; the
 * block's title and description come back separately. A reply without one returns request null.
 */
export function takePrBlock(text: string): { text: string; request: PrRequest | null } {
  const match = BLOCK.exec(text);
  if (!match) return { text, request: null };
  const rest = (text.slice(0, match.index) + text.slice(match.index + match[0].length)).trim();
  const lines = match[1]!.replace(/^\n+/, '').split('\n');
  let title = '';
  const body: string[] = [];
  let inBody = false;
  for (const line of lines) {
    if (!inBody && !title) {
      const field = /^\s*title\s*:\s*(.*)$/i.exec(line);
      if (field) {
        title = field[1]!.trim();
        continue;
      }
    }
    if (!inBody) {
      const field = /^\s*(?:body|description)\s*:\s*(.*)$/i.exec(line);
      if (field) {
        inBody = true;
        if (field[1]!.trim()) body.push(field[1]!);
        continue;
      }
      // A block without a "body:" line: whatever follows the title is the description.
      if (title && line.trim()) inBody = true;
      else continue;
    }
    body.push(line);
  }
  return { text: rest, request: { title: title.replace(/^["'`]|["'`]$/g, '').slice(0, 256), body: body.join('\n').trim() } };
}

export type Changes = { files: ProposedFile[] } | { problem: string };

const git = (cwd: string, args: string[]) => exec('git', ['-C', cwd, ...args], { timeoutMs: 60_000 });

/** NUL-separated output, without the trailing empty entry. */
const fields = (stdout: string): string[] => {
  const parts = stdout.split('\0');
  if (parts[parts.length - 1] === '') parts.pop();
  return parts;
};

const lineCount = (text: string): number => (text === '' ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0));

/**
 * Everything in the folder that differs from the commit the run started from: tracked files the
 * agent changed or deleted, and new files git doesn't ignore. Files under `ignore` that git doesn't
 * track are left out, which keeps the skills the runner wrote for the run out of the pull request.
 */
export async function collectChanges(cwd: string, baseSha: string, ignore: string[] = []): Promise<Changes> {
  const [status, numstat, untracked] = await Promise.all([
    git(cwd, ['diff', '--name-status', '--no-renames', '-z', baseSha, '--']),
    git(cwd, ['diff', '--numstat', '--no-renames', '-z', baseSha, '--']),
    git(cwd, ['ls-files', '--others', '--exclude-standard', '-z']),
  ]);
  const failed = [status, numstat, untracked].find((result) => result.code !== 0);
  if (failed) return { problem: `git couldn't list the changes: ${(failed.stderr || failed.stdout).trim().split('\n').pop() ?? ''}` };

  const counts = new Map<string, { added: number; removed: number }>();
  for (const entry of fields(numstat.stdout)) {
    const [added, removed, path] = entry.split('\t');
    if (path) counts.set(path, { added: Number(added) || 0, removed: Number(removed) || 0 });
  }

  const changed: { path: string; change: ProposedFile['change'] }[] = [];
  const statusFields = fields(status.stdout);
  for (let i = 0; i + 1 < statusFields.length; i += 2) {
    const code = statusFields[i]!.charAt(0);
    changed.push({ path: statusFields[i + 1]!, change: code === 'D' ? 'deleted' : code === 'A' ? 'added' : 'modified' });
  }
  const skipped = (path: string) => ignore.some((dir) => path === dir || path.startsWith(`${dir}/`));
  for (const path of fields(untracked.stdout)) if (!skipped(path)) changed.push({ path, change: 'added' });

  if (!changed.length) return { files: [] };
  if (changed.length > PROPOSAL_MAX_FILES) return { problem: `${changed.length} files changed; a pull request from plio takes up to ${PROPOSAL_MAX_FILES}.` };

  const files: ProposedFile[] = [];
  let total = 0;
  for (const { path, change } of changed) {
    const count = counts.get(path);
    if (change === 'deleted') {
      files.push({ path, change, added: 0, removed: count?.removed ?? 0 });
      continue;
    }
    const full = join(cwd, path);
    let stat;
    try {
      stat = lstatSync(full);
    } catch {
      continue; // Gone between listing and reading.
    }
    if (stat.isDirectory()) continue; // A nested repository; git can't add its files from here.
    let bytes: Buffer;
    let mode: ProposedFile['mode'];
    if (stat.isSymbolicLink()) {
      bytes = Buffer.from(readlinkSync(full), 'utf8');
      mode = '120000';
    } else {
      if (stat.size > PROPOSAL_FILE_BYTES) return { problem: `${path} is ${(stat.size / 1024 / 1024).toFixed(1)} MB; files in a pull request from plio can be up to 1 MB.` };
      bytes = readFileSync(full);
      mode = stat.mode & 0o111 ? '100755' : '100644';
    }
    total += bytes.length;
    if (total > PROPOSAL_TOTAL_BYTES) return { problem: `The changes add up to more than ${PROPOSAL_TOTAL_BYTES / 1024 / 1024} MB, too much for a pull request from plio.` };
    const text = isUtf8(bytes) ? bytes.toString('utf8') : null;
    files.push({
      path,
      change,
      added: count?.added ?? (text === null ? 0 : lineCount(text)),
      removed: count?.removed ?? 0,
      mode,
      ...(text === null ? { encoding: 'base64' as const, content: bytes.toString('base64') } : { encoding: 'utf8' as const, content: text }),
      ...(text !== null && redact(text) !== text ? { secret: true } : {}),
    });
  }
  return { files };
}
