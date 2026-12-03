import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { describeSkills, skillFile, writeSkills } from '../src/skills.js';

const skill = { name: 'release-checklist', description: 'Use when: shipping a "release"\nto prod', body: '# Steps\n\n1. Tag it.' };

describe('writeSkills', () => {
  it('writes each skill as <name>/SKILL.md with frontmatter', () => {
    const dir = mkdtempSync(join(tmpdir(), 'plio-skills-'));
    const result = writeSkills(dir, [skill]);
    expect(result).toEqual({ written: ['release-checklist'], kept: [], skipped: [] });
    const text = readFileSync(join(dir, 'release-checklist', 'SKILL.md'), 'utf8');
    expect(text).toBe(skillFile(skill));
    expect(text).toContain('name: release-checklist\ndescription: "Use when: shipping a \\"release\\" to prod"\n---');
    expect(text.endsWith('1. Tag it.\n')).toBe(true);
  });

  it("keeps the repository's own skill of the same name", () => {
    const dir = mkdtempSync(join(tmpdir(), 'plio-skills-'));
    mkdirSync(join(dir, 'release-checklist'));
    writeFileSync(join(dir, 'release-checklist', 'SKILL.md'), 'repo version');
    expect(writeSkills(dir, [skill])).toEqual({ written: [], kept: ['release-checklist'], skipped: [] });
    expect(readFileSync(join(dir, 'release-checklist', 'SKILL.md'), 'utf8')).toBe('repo version');
  });

  it('never turns a bad name into a path', () => {
    const dir = mkdtempSync(join(tmpdir(), 'plio-skills-'));
    expect(writeSkills(dir, [{ ...skill, name: '../escape' }]).written).toEqual([]);
  });

  it('writes scripts, references and binary assets, with scripts runnable', () => {
    const dir = mkdtempSync(join(tmpdir(), 'plio-skills-'));
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]);
    writeSkills(dir, [{
      ...skill,
      files: [
        { path: 'scripts/tag.sh', encoding: 'utf8', content: '#!/bin/sh\necho tag\n', executable: true },
        { path: 'references/rollout.md', encoding: 'utf8', content: '# Rollout' },
        { path: 'assets/logo.png', encoding: 'base64', content: png.toString('base64') },
      ],
    }]);
    const root = join(dir, 'release-checklist');
    expect(readFileSync(join(root, 'scripts/tag.sh'), 'utf8')).toBe('#!/bin/sh\necho tag\n');
    expect(statSync(join(root, 'scripts/tag.sh')).mode & 0o111).not.toBe(0);
    expect(statSync(join(root, 'references/rollout.md')).mode & 0o111).toBe(0);
    expect(readFileSync(join(root, 'assets/logo.png')).equals(png)).toBe(true);
  });

  it('never writes a file outside its skill', () => {
    const dir = mkdtempSync(join(tmpdir(), 'plio-skills-'));
    const result = writeSkills(dir, [{ ...skill, files: [
      { path: '../escape.sh', encoding: 'utf8', content: 'x' },
      { path: '/etc/evil', encoding: 'utf8', content: 'x' },
      { path: 'SKILL.md', encoding: 'utf8', content: 'override' },
    ] }]);
    expect(result.skipped).toEqual(['release-checklist/../escape.sh', 'release-checklist//etc/evil', 'release-checklist/SKILL.md']);
    expect(existsSync(join(dir, 'escape.sh'))).toBe(false);
    expect(readFileSync(join(dir, 'release-checklist', 'SKILL.md'), 'utf8')).toBe(skillFile(skill));
  });

  it('describes what it did', () => {
    expect(describeSkills({ written: ['a', 'b'], kept: [], skipped: [] })).toBe('Has 2 workspace skills: a, b.');
    expect(describeSkills({ written: [], kept: [], skipped: [] })).toBeNull();
  });
});
