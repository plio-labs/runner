// The runner reads files only inside a run's own folder. Agents report the paths they touched, and a
// reported path can point anywhere: up and out with "..", somewhere absolute, or through a symlink the
// agent made inside the folder. Every read of a reported path goes through these two checks.

import { readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';

const within = (folder: string, path: string): boolean => {
  const rel = relative(folder, path);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};

/** The absolute path when it's inside folder as written (links not followed yet). Null otherwise. */
export function insideFolder(folder: string, path: string): string | null {
  if (!path) return null;
  const full = resolve(folder, path);
  return within(resolve(folder), full) ? full : null;
}

/** A file's text when it is really inside folder, links followed. '' when it isn't, or can't be read. */
export function readInside(folder: string, path: string): string {
  const full = insideFolder(folder, path);
  if (!full) return '';
  try {
    if (!within(realpathSync(folder), realpathSync(full))) return '';
    return readFileSync(full, 'utf8');
  } catch {
    return '';
  }
}
