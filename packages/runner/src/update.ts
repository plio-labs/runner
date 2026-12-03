// Tells people when a newer runner is out. It asks the npm registry at most once a day and
// never holds anything up: no answer in a couple of seconds means no notice.

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { plioHome, PACKAGE, VERSION, VIA_NPX } from './config.js';

const DAY_MS = 24 * 60 * 60_000;
const cachePath = (): string => join(plioHome(), 'update-check.json');

const parts = (version: string): number[] => version.split('-')[0]!.split('.').map((part) => Number.parseInt(part, 10) || 0);

/** True when `latest` is a later release than `current`. Pre-release tags are ignored. */
export function isNewer(latest: string, current: string): boolean {
  const [a, b] = [parts(latest), parts(current)];
  for (let i = 0; i < 3; i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  }
  return false;
}

function cached(): string | null {
  try {
    const saved = JSON.parse(readFileSync(cachePath(), 'utf8')) as { checkedAt?: number; latest?: string };
    return typeof saved.latest === 'string' && typeof saved.checkedAt === 'number' && Date.now() - saved.checkedAt < DAY_MS ? saved.latest : null;
  } catch {
    return null;
  }
}

/** The latest published version if it's newer than this one, else null. PLIO_NO_UPDATE_CHECK turns it off. */
export async function newerVersion(): Promise<string | null> {
  if (process.env.PLIO_NO_UPDATE_CHECK || process.env.CI) return null;
  let latest = cached();
  if (!latest) {
    try {
      const res = await fetch(`https://registry.npmjs.org/${PACKAGE}/latest`, { signal: AbortSignal.timeout(2_500) });
      if (!res.ok) return null;
      latest = ((await res.json()) as { version?: string }).version ?? null;
      if (!latest) return null;
      mkdirSync(plioHome(), { recursive: true, mode: 0o700 });
      writeFileSync(cachePath(), JSON.stringify({ checkedAt: Date.now(), latest }));
    } catch {
      return null;
    }
  }
  return isNewer(latest, VERSION) ? latest : null;
}

/** How to get it, the way this copy was started. */
export const updateCommand = (): string => (VIA_NPX ? `npx ${PACKAGE}@latest` : `npm install --global ${PACKAGE}@latest`);

export const updateNotice = (latest: string): string =>
  `${PACKAGE} ${latest} is out (this is ${VERSION}). ${VIA_NPX ? 'Start it next time with' : 'Update with'} \`${updateCommand()}\`${VIA_NPX ? '' : ', then start the runner again'}.`;
