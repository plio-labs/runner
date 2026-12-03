// Writes a run's workspace skills where its runtime looks for them: each one a folder with SKILL.md
// and its scripts, references and assets. Skills arrive with every job, as they stood on plio when
// the run was dispatched, and live in the run's own folder: a skill created on plio is in the
// next run, and a deleted one is simply not written again.

import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { isSkillFilePath, type RunSkill } from '@plio/protocol';

const SKILL_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** A YAML string that survives quotes, colons and newlines. JSON strings are valid YAML. */
const yamlString = (text: string): string => JSON.stringify(text.replace(/\s+/g, ' ').trim());

export const skillFile = (skill: Pick<RunSkill, 'name' | 'description' | 'body'>): string =>
  `---\nname: ${skill.name}\ndescription: ${yamlString(skill.description)}\n---\n\n${skill.body.trim()}\n`;

export interface WrittenSkills {
  written: string[];
  /** Names the repository already has a skill for. Its own copy wins. */
  kept: string[];
  /** Files left out because their path would leave the skill's folder. */
  skipped: string[];
}

/** Writes each skill to <dir>/<name>/, leaving any the folder already has. */
export function writeSkills(dir: string, skills: RunSkill[]): WrittenSkills {
  const result: WrittenSkills = { written: [], kept: [], skipped: [] };
  for (const skill of skills) {
    // The protocol checks names too; this keeps a bad one from ever becoming a path.
    if (!SKILL_NAME.test(skill.name)) continue;
    const folder = resolve(dir, skill.name);
    if (existsSync(join(folder, 'SKILL.md'))) {
      result.kept.push(skill.name);
      continue;
    }
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'SKILL.md'), skillFile(skill));
    for (const file of skill.files ?? []) {
      const target = resolve(folder, file.path);
      if (!isSkillFilePath(file.path) || !target.startsWith(folder + sep)) {
        result.skipped.push(`${skill.name}/${file.path}`);
        continue;
      }
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, file.encoding === 'base64' ? Buffer.from(file.content, 'base64') : file.content);
      if (file.executable) chmodSync(target, 0o755);
    }
    result.written.push(skill.name);
  }
  return result;
}

export function describeSkills({ written, kept, skipped }: WrittenSkills): string | null {
  if (!written.length && !kept.length) return null;
  const parts = [written.length ? `Has ${written.length} workspace skill${written.length === 1 ? '' : 's'}: ${written.join(', ')}.` : ''];
  if (kept.length) parts.push(`The repository's own ${kept.join(', ')} ${kept.length === 1 ? 'was' : 'were'} kept instead.`);
  if (skipped.length) parts.push(`Left out ${skipped.join(', ')}: not a path inside the skill.`);
  return parts.filter(Boolean).join(' ');
}
