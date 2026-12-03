import { platform } from 'node:os';
import { childEnv, exec, resolveCommand } from './exec.js';
import { hasGeminiAuth } from './adapters/gemini-cli.js';
import { locateOpencode, opencodeCredentials } from './adapters/opencode.js';
import { pathWith } from './locate.js';
import { SELF } from './config.js';

const agents = [
  { name: 'Codex', bin: process.env.PLIO_CODEX_BIN ?? 'codex', authArgs: ['login', 'status'] },
  { name: 'Claude Code', bin: process.env.PLIO_CLAUDE_BIN ?? 'claude', authArgs: ['auth', 'status'] },
  { name: 'Gemini CLI', bin: process.env.PLIO_GEMINI_BIN ?? 'gemini', authArgs: [] },
] as const;

function shellName(): string {
  if (process.env.MSYSTEM) return `Git Bash / MSYS2 (${process.env.MSYSTEM})`;
  if (process.env.PSModulePath) return 'PowerShell';
  if (process.env.ComSpec && platform() === 'win32') return 'Windows Command Prompt';
  return process.env.SHELL ?? 'unknown shell';
}

const lastLines = (value: string): string => value.trim().split(/\r?\n/).filter(Boolean).slice(-3).join(' | ').slice(0, 300);

/** Local-only checks used by `doctor` and by `connect` when no supported agent was found. */
export async function diagnoseAgents(): Promise<string[]> {
  const homeNote = platform() !== 'win32'
    ? `HOME: ${process.env.HOME ? 'set' : 'missing'}`
    : process.env.HOME && !/^\/[a-zA-Z]\//.test(process.env.HOME)
      ? 'Agent HOME: native Windows path is set'
      : 'Agent HOME: using USERPROFILE as the native Windows path';
  const lines = [
    `Shell: ${shellName()}`,
    ...(platform() === 'win32'
      ? [`Windows home: ${process.env.USERPROFILE ? 'USERPROFILE is set' : 'USERPROFILE is missing'}`, homeNote]
      : [homeNote]),
  ];
  const env = childEnv();

  for (const agent of agents) {
    const resolved = resolveCommand(agent.bin, ['--version']);
    const version = await exec(agent.bin, ['--version'], { env, timeoutMs: 10_000 });
    if (version.code !== 0) {
      const details = lastLines(version.stderr || version.stdout);
      lines.push(`${agent.name}: not launchable (exit ${version.code})${details ? ` — ${details}` : ''}`);
      if (agent.name === 'Claude Code') {
        lines.push(platform() === 'win32'
          ? '  Install: npm.cmd install --global @anthropic-ai/claude-code (PowerShell; Git for Windows required)'
          : '  Install: npm install --global @anthropic-ai/claude-code');
      }
      if (agent.name === 'Gemini CLI') lines.push(platform() === 'win32'
        ? '  Install: npm.cmd install --global @google/gemini-cli'
        : '  Install: npm install --global @google/gemini-cli');
      continue;
    }

    const versionText = lastLines(version.stdout) || 'version command succeeded';
    const auth = agent.name === 'Gemini CLI' ? null : await exec(agent.bin, [...agent.authArgs], { env, timeoutMs: 10_000 });
    const authText = agent.name === 'Gemini CLI'
      ? (hasGeminiAuth() ? 'Gemini auth appears configured' : 'not signed in; run `gemini` and choose an authentication method')
      : lastLines(`${auth?.stdout}\n${auth?.stderr}`);
    lines.push(`${agent.name}: found (${versionText}); ${authText || `authentication check exited ${auth?.code ?? 'unknown'}`}`);
    if (platform() === 'win32' && resolved.command === 'cmd.exe') lines.push(`  Launcher: ${resolved.args[3]?.match(/""([^"]+)/)?.[1] ?? 'Windows command shim'}`);
  }

  // OpenCode is looked for everywhere it can be installed, not only on PATH.
  const opencode = await locateOpencode();
  if (!opencode) {
    lines.push('OpenCode: not found (checked PATH, your login shell, ~/.opencode/bin, npm/pnpm/bun/yarn, Homebrew, Scoop/Chocolatey/WinGet, mise/asdf/Nix, and the desktop app)');
    lines.push(platform() === 'win32'
      ? '  Install: npm.cmd install --global opencode-ai'
      : '  Install: curl -fsSL https://opencode.ai/install | bash   (or: npm install --global opencode-ai)');
    lines.push('  Already installed somewhere else? Set PLIO_OPENCODE_BIN to its full path.');
  } else {
    const version = await exec(opencode.path, ['--version'], { env: childEnv({ PATH: pathWith(opencode.path) }), timeoutMs: 15_000 });
    const providers = opencodeCredentials();
    lines.push(`OpenCode: found at ${opencode.path} (via ${opencode.via}, ${lastLines(version.stdout) || 'version unknown'}); ${providers.length ? `signed in to ${providers.join(', ')}` : 'no provider signed in, so only its free models work; run \`opencode auth login\`'}`);
  }

  lines.push(`Next step: sign in with \`${SELF} login <claude|codex|gemini|opencode>\`. A running runner notices on its own.`);
  return lines;
}
