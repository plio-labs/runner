import { claudeCode } from './claude-code.js';
import { codex } from './codex.js';
import { geminiCli } from './gemini-cli.js';
import { opencode } from './opencode.js';
import type { RuntimeAdapter } from './types.js';

export const adapters: RuntimeAdapter[] = [claudeCode, codex, geminiCli, opencode];

export const adapterFor = (runtime: string): RuntimeAdapter | undefined => adapters.find((adapter) => adapter.name === runtime);
