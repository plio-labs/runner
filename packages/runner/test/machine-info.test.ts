// Machine info goes to plio on every connection, and to the device-code request before anyone has
// approved the machine. Backs a claim in docs/what-the-runner-does.md.

import { describe, expect, it, vi } from 'vitest';
import type { RunnerRuntime } from '@plio/protocol';

vi.mock('../src/adapters/index.js', () => ({
  adapters: [{
    name: 'Fake',
    sandbox: 'native',
    steer: false,
    detect: async (): Promise<RunnerRuntime> => ({
      name: 'Fake',
      version: '1.0.0',
      auth: 'local-login',
      mcpServers: [
        { name: 'linear', target: 'https://mcp.linear.app/sse?token=lin_api_abcdef123456', status: 'connected' }, // gitleaks:allow (fake)
        { name: 'db', target: 'npx @acme/db-mcp --password hunter2hunter2', status: 'unknown' },
      ],
    }),
  }],
}));

const { detectMachine } = await import('../src/detect.js');

describe('machine info', () => {
  it('masks credentials in MCP server targets before they leave the machine', async () => {
    const machine = await detectMachine();
    const sent = JSON.stringify(machine);
    expect(sent).not.toContain('lin_api_abcdef123456');
    expect(sent).not.toContain('hunter2hunter2');
    expect(machine.runtimes[0]!.mcpServers!.map((server) => server.target)).toEqual(['https://mcp.linear.app/sse', 'npx @acme/db-mcp --password ••••']);
  });

  it('holds the machine’s name, OS, user and agents, and nothing about its folders', async () => {
    const machine = await detectMachine();
    expect(Object.keys(machine).sort()).toEqual(['folderPicker', 'goalFiles', 'hostname', 'kind', 'localUser', 'os', 'recheck', 'runtimes', 'version']);
    expect(typeof machine.folderPicker).toBe('boolean');
  });
});
