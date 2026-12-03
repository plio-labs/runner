import { describe, expect, it } from 'vitest';
import { serviceEnv, servicePlan, type ServiceInput } from '../src/service.js';
import { checkAgents, readyAgents, renderChecks } from '../src/checkup.js';
import { isNewer } from '../src/update.js';
import { duration } from '../src/ui.js';

const base: ServiceInput = {
  platform: 'darwin',
  home: '/Users/ada',
  plioHome: '/Users/ada/.plio',
  node: '/opt/homebrew/bin/node',
  cli: '/opt/homebrew/lib/node_modules/@plio/runner/dist/cli.js',
  env: { PATH: '/opt/homebrew/bin:/usr/bin', PLIO_API_URL: 'http://localhost:8080', ANTHROPIC_API_KEY: 'sk-secret', HOME: '/Users/ada' },
};

describe('background service', () => {
  it('keeps PATH and PLIO_ settings, and leaves keys from the shell out', () => {
    expect(serviceEnv(base)).toEqual({ PATH: '/opt/homebrew/bin:/usr/bin', PLIO_API_URL: 'http://localhost:8080', PLIO_SERVICE: '1' });
    expect(serviceEnv({ ...base, platform: 'win32' })).toEqual({ PLIO_API_URL: 'http://localhost:8080', PLIO_SERVICE: '1' });
  });

  it('is a LaunchAgent on macOS that restarts only after a failure', () => {
    const plan = servicePlan(base);
    expect(plan.kind).toBe('launchd');
    expect(plan.file).toBe('/Users/ada/Library/LaunchAgents/si.plio.runner.plist');
    expect(plan.content).toContain('<string>/opt/homebrew/lib/node_modules/@plio/runner/dist/cli.js</string>');
    expect(plan.content).toMatch(/<key>SuccessfulExit<\/key>\s*<false\/>/);
    expect(plan.content).not.toContain('sk-secret');
    expect(plan.log).toBe('/Users/ada/.plio/logs/runner.log');
  });

  it('is a systemd user unit on Linux, quoting what systemd would expand', () => {
    const plan = servicePlan({ ...base, platform: 'linux', home: '/home/ada', plioHome: '/home/ada/.plio', cli: '/home/ada/100%/$bin/cli.js' });
    expect(plan.kind).toBe('systemd');
    expect(plan.file).toBe('/home/ada/.config/systemd/user/plio-runner.service');
    expect(plan.content).toContain('ExecStart="/opt/homebrew/bin/node" "/home/ada/100%%/$$bin/cli.js" start');
    expect(plan.content).toContain('Restart=on-failure');
  });

  it('is a hidden Startup script on Windows that stops looping once removed or told to stop', () => {
    const plan = servicePlan({ ...base, platform: 'win32', home: 'C:\\Users\\ada', plioHome: 'C:\\Users\\ada\\.plio', appData: 'C:\\Users\\ada\\AppData\\Roaming' });
    expect(plan.kind).toBe('windows-startup');
    expect(plan.file).toContain('Startup');
    expect(plan.content).toContain('If code = 0 Or Not files.FileExists(WScript.ScriptFullName) Then Exit Do');
  });

  it('gives a runner in another PLIO_HOME its own service', () => {
    expect(servicePlan({ ...base, plioHome: '/tmp/second' }).name).toMatch(/^si\.plio\.runner\.[0-9a-f]{8}$/);
  });
});

describe('agent checklist', () => {
  it('says what each agent needs next', () => {
    const checks = checkAgents([
      { name: 'Claude Code', version: '2.1.0', auth: 'local-login' },
      { name: 'Codex', version: '0.50.0', auth: 'missing' },
    ]);
    expect(checks.map((check) => check.state)).toEqual(['ready', 'sign-in', 'missing', 'missing']);
    expect(checks[1]!.fix).toMatch(/login codex$/);
    expect(readyAgents(checks)).toHaveLength(1);
    // With something ready, missing agents don't nag with install commands.
    expect(renderChecks(checks).join('\n')).not.toContain('Install:');
    expect(renderChecks(checkAgents([])).join('\n')).toContain('Install:');
  });
});

describe('small helpers', () => {
  it('compares versions', () => {
    expect(isNewer('0.1.2', '0.1.1')).toBe(true);
    expect(isNewer('0.2.0', '0.10.0')).toBe(false);
    expect(isNewer('0.1.1', '0.1.1')).toBe(false);
  });

  it('formats durations', () => {
    expect(duration(58_000)).toBe('58s');
    expect(duration(245_000)).toBe('4m 05s');
    expect(duration(72 * 60_000)).toBe('1h 12m');
  });
});
