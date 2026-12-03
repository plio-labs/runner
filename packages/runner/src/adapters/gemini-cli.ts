import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import type { RunnerRuntime, McpServer } from '@plio/protocol';
import { childEnv, exec } from '../exec.js';
import { insideFolder, readInside } from '../paths.js';
import { textDiff } from './diff.js';
import { runAgentProcess } from './process.js';
import { describeSkills, writeSkills } from '../skills.js';
import { clip, type AdapterContext, type FinishedDraft, type RuntimeAdapter } from './types.js';

const BIN = process.env.PLIO_GEMINI_BIN ?? 'gemini';
const OUTPUT_LIMIT = 20_000;
const RESULT_LIMIT = 4_000;
const FILE_TOOLS = new Set(['write_file', 'replace']);

type GeminiServerConfig = { command?: string; args?: string[]; url?: string; httpUrl?: string };
type GeminiSettings = {
  security?: { auth?: { selectedType?: string; enforcedType?: string } };
  selectedAuthType?: string;
  mcpServers?: Record<string, GeminiServerConfig>;
};

const userGeminiDir = (): string => join(process.env.GEMINI_CLI_HOME ?? homedir(), '.gemini');

function readSettings(): GeminiSettings {
  try { return JSON.parse(readFileSync(join(userGeminiDir(), 'settings.json'), 'utf8')) as GeminiSettings; }
  catch { return {}; }
}

function authType(settings = readSettings()): string | undefined {
  return settings.security?.auth?.selectedType ?? settings.selectedAuthType;
}

export function hasGeminiAuth(settings = readSettings()): boolean {
  if (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || process.env.GOOGLE_GENAI_USE_VERTEXAI === 'true' || process.env.GOOGLE_GENAI_USE_GCA === 'true' || process.env.GEMINI_CLI_USE_COMPUTE_ADC === 'true') return true;
  const type = authType(settings);
  if (!type) return false;
  if (type === 'oauth-personal') return existsSync(join(userGeminiDir(), 'oauth_creds.json'));
  if (type === 'gemini-api-key') return Boolean(process.env.GEMINI_API_KEY);
  if (type === 'vertex-ai') return Boolean(process.env.GOOGLE_APPLICATION_CREDENTIALS || process.env.GOOGLE_CLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT_ID || process.env.GOOGLE_GENAI_USE_VERTEXAI === 'true');
  if (type === 'compute-default-credentials') return process.env.CLOUD_SHELL === 'true' || process.env.GEMINI_CLI_USE_COMPUTE_ADC === 'true';
  return type === 'gateway' && Boolean(process.env.GOOGLE_GEMINI_BASE_URL);
}

function configuredServers(settings = readSettings()): McpServer[] {
  return Object.entries(settings.mcpServers ?? {}).map(([name, server]) => ({
    name,
    target: server.url ?? server.httpUrl ?? [server.command, ...(server.args ?? [])].filter(Boolean).join(' '),
    status: 'unknown',
  }));
}

export function geminiArgs(job: AdapterContext['job']): string[] {
  const allowed = job.mcpServers ?? [];
  return [
    '--output-format', 'stream-json',
    ...(job.executionMode !== 'host' ? ['--sandbox'] : []),
    '--approval-mode', job.allowCommands ? 'yolo' : 'auto_edit',
    '--extensions', 'none',
    '--allowed-mcp-server-names', ...(allowed.length ? allowed : ['plio-disabled-no-mcp']),
    '--skip-trust',
    ...(job.model ? ['--model', job.model] : []),
  ];
}

function isolatedGeminiEnv(job: AdapterContext['job'], emit: AdapterContext['emit']): { env: NodeJS.ProcessEnv; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'plio-gemini-'));
  const configDir = join(root, '.gemini');
  mkdirSync(configDir, { recursive: true });
  const settings = readSettings();
  const allowed = new Set(job.mcpServers ?? []);
  const mcpServers = Object.fromEntries(Object.entries(settings.mcpServers ?? {}).filter(([name]) => allowed.has(name)));
  const isolatedSettings: GeminiSettings & Record<string, unknown> = {
    security: { auth: authType(settings) ? { selectedType: authType(settings) } : undefined },
    selectedAuthType: authType(settings),
    mcpServers,
  };
  writeFileSync(join(configDir, 'settings.json'), JSON.stringify(isolatedSettings, null, 2));

  // Gemini CLI uses these local files for Google OAuth. Copy only auth state, never the owner's
  // settings, extensions, hooks, skills, or MCP servers. The temporary copy is removed after exit.
  for (const name of ['oauth_creds.json', 'google_accounts.json']) {
    const source = join(userGeminiDir(), name);
    if (existsSync(source)) copyFileSync(source, join(configDir, name));
  }

  const systemSettings = join(root, 'system-settings.json');
  const allowedTools = ['read_file', 'read_many_files', 'list_directory', 'glob', 'grep_search', 'write_file', 'replace'];
  if (job.allowCommands) allowedTools.push('run_shell_command');

  // Workspace skills go in the isolated home, never the owner's; skills stay off without them.
  const skills = job.skills ?? [];
  if (skills.length) {
    const note = describeSkills(writeSkills(join(configDir, 'skills'), skills));
    if (note) emit({ type: 'log', level: 'info', text: note });
    allowedTools.push('activate_skill');
  }
  writeFileSync(systemSettings, JSON.stringify({
    hooksConfig: { enabled: false },
    skills: { enabled: skills.length > 0 },
    tools: { core: allowedTools },
  }));
  const env = childEnv({ GEMINI_CLI_HOME: root, GEMINI_CLI_SYSTEM_SETTINGS_PATH: systemSettings, GEMINI_CLI_TRUST_WORKSPACE: 'true' });
  return { env, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

interface GeminiEvent {
  type: string;
  role?: string;
  content?: unknown;
  delta?: boolean;
  model?: string;
  session_id?: string;
  tool_name?: string;
  tool_id?: string;
  parameters?: Record<string, unknown>;
  status?: string;
  output?: unknown;
  error?: unknown;
  message?: string;
  stats?: { input_tokens?: number; output_tokens?: number; total_cost_usd?: number; duration_ms?: number };
}

interface PendingTool {
  name: string;
  args: Record<string, unknown>;
  startedAt: number;
  before?: string;
  path?: string;
}

const asString = (value: unknown): string => typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value);

export class GeminiStreamParser {
  private pending = new Map<string, PendingTool>();
  private model = '';
  private latestText = '';
  private fatalError = '';
  tokensUsed = 0;
  finished: FinishedDraft | null = null;

  constructor(private readonly cwd: string, private readonly cwdLabel: string) {}

  push(raw: string, now = Date.now()): import('@plio/protocol').RunEventDraft[] {
    const line = raw.trim();
    if (!line) return [];
    let event: GeminiEvent;
    try { event = JSON.parse(line) as GeminiEvent; }
    catch { return [{ type: 'log', level: 'info', text: clip(line, RESULT_LIMIT).text }]; }

    if (event.type === 'init') { this.model = event.model ?? this.model; return []; }
    if (event.type === 'message') {
      if (event.role !== 'assistant') return [];
      const text = asString(event.content);
      if (!text) return [];
      this.latestText = text;
      return [{ type: 'message', role: 'agent', text }];
    }
    if (event.type === 'tool_use') return this.toolUse(event, now);
    if (event.type === 'tool_result') return this.toolResult(event, now);
    if (event.type === 'error') {
      this.fatalError = event.message ?? asString(event.error) ?? 'Gemini CLI reported an error.';
      this.finished = { type: 'run.finished', status: 'failed', summary: clip(this.fatalError, RESULT_LIMIT).text };
      return [{ type: 'log', level: 'error', text: clip(this.fatalError, RESULT_LIMIT).text }];
    }
    if (event.type === 'result') { this.finish(event); return []; }
    return [];
  }

  private toolUse(event: GeminiEvent, now: number): import('@plio/protocol').RunEventDraft[] {
    const id = event.tool_id ?? `gemini-tool-${now}`;
    const name = event.tool_name ?? 'unknown';
    const args = event.parameters ?? {};
    const pending: PendingTool = { name, args, startedAt: now };
    if (FILE_TOOLS.has(name)) {
      const supplied = typeof args.file_path === 'string' ? args.file_path : '';
      const inside = insideFolder(this.cwd, supplied);
      if (inside) {
        pending.path = inside;
        pending.before = readInside(this.cwd, inside);
      }
    }
    this.pending.set(id, pending);
    if (name === 'run_shell_command' || FILE_TOOLS.has(name)) return [];
    return [{ type: 'tool.call', id, tool: name, input: clip(JSON.stringify(args, null, 2), RESULT_LIMIT).text }];
  }

  private toolResult(event: GeminiEvent, now: number): import('@plio/protocol').RunEventDraft[] {
    const id = event.tool_id ?? `gemini-tool-${now}`;
    const tool = this.pending.get(id);
    this.pending.delete(id);
    const output = asString(event.output);
    const ok = event.status === 'success';
    if (!tool) return [{ type: 'tool.result', id, ok, output: clip(output || asString(event.error), RESULT_LIMIT).text, truncated: output.length > RESULT_LIMIT }];
    if (tool.name === 'run_shell_command') {
      const command = typeof tool.args.command === 'string' ? tool.args.command : '';
      return [{ type: 'command', cmd: command, cwd: this.cwdLabel, exitCode: ok ? 0 : 1, durationMs: Math.max(0, now - tool.startedAt), output: clip(output || asString(event.error), OUTPUT_LIMIT).text }];
    }
    if (FILE_TOOLS.has(tool.name) && tool.path) {
      if (!ok) return [{ type: 'tool.call', id, tool: tool.name, input: clip(JSON.stringify(tool.args, null, 2), RESULT_LIMIT).text }, { type: 'tool.result', id, ok: false, output: clip(output || asString(event.error), RESULT_LIMIT).text, truncated: output.length > RESULT_LIMIT }];
      const after = readInside(this.cwd, tool.path);
      const diff = textDiff(tool.before ?? '', after);
      const path = relative(this.cwd, tool.path).split('\\').join('/');
      return diff.added || diff.removed ? [{ type: 'file.change', path, ...diff }] : [];
    }
    return [{ type: 'tool.result', id, ok, output: clip(output || asString(event.error), RESULT_LIMIT).text, truncated: output.length > RESULT_LIMIT }];
  }

  private finish(event: GeminiEvent): void {
    const stats = event.stats ?? {};
    const tokensIn = stats.input_tokens ?? 0;
    const tokensOut = stats.output_tokens ?? 0;
    this.tokensUsed = tokensIn + tokensOut;
    const failed = event.status !== 'success' || Boolean(this.fatalError);
    const model = this.model || 'gemini default';
    this.finished = {
      type: 'run.finished',
      status: failed ? 'failed' : 'done',
      summary: clip(failed ? this.fatalError || `Gemini CLI stopped: ${event.status ?? 'error'}` : `Finished with ${model}.`, RESULT_LIMIT).text,
      usage: { model, tokensIn, tokensOut, ...(stats.total_cost_usd === undefined ? {} : { costUsd: stats.total_cost_usd }) },
    };
  }
}

export const geminiCli: RuntimeAdapter = {
  name: 'Gemini CLI',
  sandbox: 'native',
  limits: { spend: false, tokens: false },
  steer: false,
  cli: 'gemini',
  loginCommand: async () => ({ bin: BIN, args: [] }),
  shellOffNote: 'Shell commands are disabled for this run. Gemini can read and edit files only.',

  async detect(): Promise<RunnerRuntime | null> {
    const env = childEnv();
    const version = await exec(BIN, ['--version'], { env, timeoutMs: 10_000 });
    if (version.code !== 0) return null;
    const settings = readSettings();
    const semver = /\d+\.\d+\.\d+/.exec(version.stdout)?.[0] ?? version.stdout.trim();
    return { name: this.name, version: semver, auth: hasGeminiAuth(settings) ? 'local-login' : 'missing', mcpServers: configuredServers(settings) };
  },

  run(context: AdapterContext): Promise<FinishedDraft> {
    const { job, cwd, cwdLabel, emit, signal } = context;
    const isolated = isolatedGeminiEnv(job, emit);
    const parser = new GeminiStreamParser(cwd, cwdLabel);
    const instructions = job.agent.instructions ? `\n\nplio agent instructions:\n${job.agent.instructions}` : '';
    return runAgentProcess({
      name: this.name,
      bin: BIN,
      args: geminiArgs(job),
      cwd,
      env: isolated.env,
      input: `${job.prompt}${instructions}`,
      emit,
      signal,
      onLine: (line) => parser.push(line),
      finished: () => parser.finished,
    }).finally(isolated.cleanup);
  },
};

export const geminiConfigDirectory = userGeminiDir;
