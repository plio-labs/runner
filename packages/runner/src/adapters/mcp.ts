// The MCP servers a runtime has set up on this machine. Runs get none of them unless the runner's
// owner ticked them on the runner's page; plio then names the allowed ones in each job.

import type { McpServer } from '@plio/protocol';
import { redact } from '../redact.js';

const STATUS: Array<[RegExp, McpServer['status']]> = [
  [/connected/i, 'connected'],
  [/needs authentication/i, 'needs-auth'],
  [/failed/i, 'failed'],
];

/**
 * Reads `claude mcp list`, one server per line:
 * `claude.ai Notion: https://mcp.notion.com/mcp - ✓ Connected`
 */
export function parseClaudeMcpList(stdout: string): McpServer[] {
  return stdout.split('\n').flatMap((line) => {
    const match = /^(.+?): (.+) - (.+)$/.exec(line.trim());
    if (!match) return [];
    const [, name, target, health] = match as unknown as [string, string, string, string];
    const status = STATUS.find(([pattern]) => pattern.test(health))?.[1] ?? 'unknown';
    return [{ name, target: target.slice(0, 400), status }];
  });
}

/** Reads `codex mcp list --json`. Codex doesn't check health when listing. */
export function parseCodexMcpList(stdout: string): McpServer[] {
  try {
    const entries = JSON.parse(stdout) as Array<{ name?: string; enabled?: boolean; transport?: { url?: string; command?: string; args?: string[] } }>;
    if (!Array.isArray(entries)) return [];
    return entries.flatMap((entry) => {
      if (!entry.name || entry.enabled === false) return [];
      const transport = entry.transport ?? {};
      const target = transport.url ?? [transport.command, ...(transport.args ?? [])].filter(Boolean).join(' ');
      return [{ name: entry.name, target: target.slice(0, 400), status: 'unknown' as const }];
    });
  } catch {
    return [];
  }
}

const MASK = '••••';
/** A flag that names a credential, e.g. `--api-key`, `--token`, `--password`. One-letter flags can't be told apart, so they aren't masked. */
const SECRET_FLAG = /^--?[\w-]*(?:token|key|secret|password|passwd|auth|credential|bearer)[\w-]*$/i;
/** A path segment that looks like a key rather than a name: long, with letters and digits. */
const OPAQUE_SEGMENT = /^(?=[^/]*\d)(?=[^/]*[A-Za-z])[\w.~-]{16,}$/;

/**
 * What plio is shown of an MCP server's URL or command. A server's target often carries a key (a
 * query string, a flag, an env assignment, a header), and machine info leaves this machine before
 * anyone has approved it, so only the readable parts go: scheme, host and path for a URL, with
 * anything that looks like a credential masked; the program and its plain arguments for a command.
 */
export function publicTarget(target: string): string {
  const text = target.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\/\S+$/i.test(text)) {
    try {
      const url = new URL(text);
      const path = url.pathname.split('/').map((segment) => (OPAQUE_SEGMENT.test(segment) ? MASK : segment)).join('/');
      return redact(`${url.protocol}//${url.host}${path}`).slice(0, 400);
    } catch {
      // Not a URL after all; treat it as a command.
    }
  }
  const words = text
    .replace(/(authorization["']?\s*[:=]\s*["']?)(?:(?:bearer|basic|token)\s+)?[^\s"']+/gi, `$1${MASK}`)
    .replace(/\b(bearer|basic)\s+[^\s"']+/gi, `$1 ${MASK}`)
    .split(/\s+/);
  const masked = words.map((word, index) => {
    const flag = /^(--?[\w-]+)=/.exec(word)?.[1];
    if (flag && SECRET_FLAG.test(flag)) return `${flag}=${MASK}`;
    const previous = words[index - 1];
    return previous && SECRET_FLAG.test(previous) && !word.startsWith('-') ? MASK : word;
  });
  return redact(masked.join(' ')).slice(0, 400);
}

/** Claude Code names a server's tools `mcp__<server>__<tool>`, with anything unusual in the name as `_`. */
export const claudeToolPrefix = (server: string): string => `mcp__${server.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
