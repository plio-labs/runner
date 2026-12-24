// `pnpm dev <command>`: runs the CLI from source against a local plio, with its own home folder,
// so a development runner never shares a token, run folders or service with a real one.
// Plain Node, so it behaves the same in Git Bash, zsh, PowerShell and cmd.
// Override either default by setting PLIO_HOME or PLIO_API_URL yourself.

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const runnerDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'packages', 'runner');

const env = { ...process.env, PLIO_HOME: process.env.PLIO_HOME ?? join(homedir(), '.plio-dev') };
// Once connected, the runner remembers its API (in PLIO_API_URL's place it'd be overridden), so the
// local default only applies to a runner that hasn't connected yet. `--api` still wins over both.
if (!env.PLIO_API_URL && !existsSync(join(env.PLIO_HOME, 'runner.json'))) env.PLIO_API_URL = 'http://localhost:8080';

console.log(`\x1b[2mdev runner · PLIO_HOME=${env.PLIO_HOME}${env.PLIO_API_URL ? ` · PLIO_API_URL=${env.PLIO_API_URL}` : ''}\x1b[22m`);

// tsx is the runner package's dependency, so it's resolved from there.
const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...process.argv.slice(2)], {
  cwd: runnerDir,
  env,
  stdio: 'inherit',
});

// Ctrl+C reaches the runner too; it decides whether to stop (it asks twice while runs are going).
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {});
child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
