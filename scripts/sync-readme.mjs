// Writes packages/runner/README.md, the README npmjs.com shows, from the repo's README.md.
// npm doesn't resolve links relative to the repository, so each relative link becomes an absolute
// GitHub one. Run by `pnpm readme` and by the runner's prepack, so a publish always ships the current text.

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = 'https://github.com/plio-labs/runner/blob/main/';
const root = join(dirname(fileURLToPath(import.meta.url)), '..');

const source = readFileSync(join(root, 'README.md'), 'utf8');
// Markdown links whose target isn't a URL, a #fragment or a mailto: point into this repository.
const absolute = source.replace(/\]\((?!https?:|#|mailto:)([^)\s]+)\)/g, (_, target) => `](${REPO}${target})`);

const header = '<!-- Generated from the repository README by scripts/sync-readme.mjs. Edit README.md at the repo root instead. -->\n\n';
writeFileSync(join(root, 'packages', 'runner', 'README.md'), header + absolute);
