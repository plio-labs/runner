import { describe, expect, it } from 'vitest';
import { redact, redactDeep } from '../src/redact.js';

describe('redact', () => {
  it.each([
    ['ANTHROPIC_API_KEY=sk-ant-api03-abcdefghijklmnopqrstuvwxyz', 'ANTHROPIC_API_KEY=••••'],
    ['token: ghp_abcdefghijklmnopqrstuvwxyz0123456789', 'token: ••••'], // gitleaks:allow (fake)
    ['export GITHUB_TOKEN="github_pat_11ABCDEFG0123456789_abcdefghij"', 'export GITHUB_TOKEN="••••"'],
    ['"password": "hunter22"', '"password": "••••"'],
    ['mongodb://admin:s3cr3t@db.internal:27017/app', 'mongodb://admin:••••@db.internal:27017/app'],
    ['key AKIAIOSFODNN7EXAMPLE in logs', 'key •••• in logs'],
  ])('masks %s', (input, expected) => {
    expect(redact(input)).toBe(expected);
  });

  it('masks a private key block', () => {
    expect(redact('a\n-----BEGIN RSA PRIVATE KEY-----\nMIIE\nabc\n-----END RSA PRIVATE KEY-----\nb')).toBe('a\n••••\nb'); // gitleaks:allow (fake)
  });

  it('leaves ordinary output alone', () => {
    const text = 'Tests: 17 passed (17)\nsrc/payments/amount.ts:41 toMinorUnits';
    expect(redact(text)).toBe(text);
  });

  it('redacts every string field of an event', () => {
    expect(redactDeep({ type: 'command', cmd: 'echo $X', output: 'SECRET_KEY=abcd1234', exitCode: 0 })).toEqual({
      type: 'command',
      cmd: 'echo $X',
      output: 'SECRET_KEY=••••',
      exitCode: 0,
    });
  });
});
