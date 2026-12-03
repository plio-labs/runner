import { describe, expect, it } from 'vitest';
import { claudeToolPrefix, parseClaudeMcpList, parseCodexMcpList } from '../src/adapters/mcp.js';
import { claudeArgs } from '../src/adapters/claude-code.js';
import { codexArgs } from '../src/adapters/codex.js';

// Recorded from Claude Code 2.1.71, trimmed.
const claudeList = `Checking MCP server health...

claude.ai Notion: https://mcp.notion.com/mcp - ✓ Connected
claude.ai Bright Data: https://mcp.brightdata.com/sse - ! Needs authentication
github: npx -y @modelcontextprotocol/server-github - ✗ Failed to connect
`;

describe('MCP server lists', () => {
  it('reads claude mcp list', () => {
    expect(parseClaudeMcpList(claudeList)).toEqual([
      { name: 'claude.ai Notion', target: 'https://mcp.notion.com/mcp', status: 'connected' },
      { name: 'claude.ai Bright Data', target: 'https://mcp.brightdata.com/sse', status: 'needs-auth' },
      { name: 'github', target: 'npx -y @modelcontextprotocol/server-github', status: 'failed' },
    ]);
  });

  it('reads codex mcp list --json and skips disabled servers', () => {
    const json = JSON.stringify([
      { name: 'sentry', enabled: true, transport: { type: 'streamable_http', url: 'https://mcp.sentry.dev/mcp' } },
      { name: 'files', enabled: true, transport: { type: 'stdio', command: 'npx', args: ['-y', 'fs-server'] } },
      { name: 'old', enabled: false, transport: { type: 'stdio', command: 'x' } },
    ]);
    expect(parseCodexMcpList(json)).toEqual([
      { name: 'sentry', target: 'https://mcp.sentry.dev/mcp', status: 'unknown' },
      { name: 'files', target: 'npx -y fs-server', status: 'unknown' },
    ]);
    expect(parseCodexMcpList('not json')).toEqual([]);
  });

  it('names Claude Code tools the way it does', () => {
    expect(claudeToolPrefix('claude.ai Google Drive')).toBe('mcp__claude_ai_Google_Drive');
  });
});

const job = { runId: 'run_1', title: 't', prompt: 'p', agent: { slug: 'a', name: 'A' }, allowCommands: false };
const known = ['claude.ai Notion', 'claude.ai Gmail', 'github'];

describe('Claude Code with MCP servers', () => {
  it('loads none when the run was given none', () => {
    const args = claudeArgs({ job: { ...job, runtime: 'Claude Code' } }, known);
    expect(args).toContain('--strict-mcp-config');
    expect(args[args.indexOf('--allowedTools') + 1]).not.toContain('mcp__');
  });

  it('allows the given servers and blocks the rest', () => {
    const args = claudeArgs({ job: { ...job, runtime: 'Claude Code', mcpServers: ['claude.ai Notion'] } }, known);
    expect(args).not.toContain('--strict-mcp-config');
    expect(args[args.indexOf('--allowedTools') + 1]).toContain('mcp__claude_ai_Notion');
    expect(args[args.indexOf('--disallowedTools') + 1]).toBe('AskUserQuestion,Bash,mcp__claude_ai_Gmail,mcp__github');
  });
});

describe('Codex with MCP servers', () => {
  it('ignores the owner config when the run was given none', () => {
    expect(codexArgs({ job: { ...job, runtime: 'Codex' } }, '/w', ['sentry'])).toContain('--ignore-user-config');
  });

  it('loads the config but switches off servers the run was not given', () => {
    const args = codexArgs({ job: { ...job, runtime: 'Codex', executionMode: 'host', mcpServers: ['sentry'] } }, '/w', ['sentry', 'files']);
    expect(args).not.toContain('--ignore-user-config');
    expect(args).toEqual(expect.arrayContaining(['-c', 'mcp_servers.files.enabled=false']));
    expect(args).not.toContain('mcp_servers.sentry.enabled=false');
  });
});
