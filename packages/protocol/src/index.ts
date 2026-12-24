// Messages between the plio runner and the plio service. The service implements the other side of this
// protocol; docs/PROTOCOL.md describes every message and the compatibility rules for changing them.

import { z } from 'zod';

export const PROTOCOL_VERSION = 1;

/** A proposed pull request carries at most this many files, each this big, and this much in all. */
export const PROPOSAL_MAX_FILES = 300;
export const PROPOSAL_FILE_BYTES = 1024 * 1024;
export const PROPOSAL_TOTAL_BYTES = 3 * 1024 * 1024;

// ─── Machine ─────────────────────────────────────────────────────────────────

/** Work requested by other people always uses workspace keys; a local login only serves its owner. */
export const RuntimeAuth = z.enum(['workspace-key', 'local-login', 'missing']);
export type RuntimeAuth = z.infer<typeof RuntimeAuth>;
export const SandboxCapability = z.enum(['native', 'unsupported']);
export type SandboxCapability = z.infer<typeof SandboxCapability>;
export const ExecutionMode = z.enum(['sandboxed', 'host']);
export type ExecutionMode = z.infer<typeof ExecutionMode>;

export const RunnerKind = z.enum(['Laptop', 'Server', 'CI', 'Cloud']);
export type RunnerKind = z.infer<typeof RunnerKind>;

/** An MCP server set up in a runtime's own config on the machine, e.g. through `claude mcp add`. */
export const McpServer = z.object({
  name: z.string().max(120),
  /** Its URL, or the command that starts it. */
  target: z.string().max(400),
  status: z.enum(['connected', 'needs-auth', 'failed', 'unknown']),
});
export type McpServer = z.infer<typeof McpServer>;

export const RunnerRuntime = z.object({
  name: z.string().max(60),
  version: z.string().max(60),
  auth: RuntimeAuth,
  /** Native, runtime-provided sandbox used by plio when a run requests isolation. */
  sandbox: SandboxCapability.optional(),
  mcpServers: z.array(McpServer).max(100).optional(),
  /** Takes messages from people while a run is going, which reach the agent between its steps. */
  steer: z.boolean().optional(),
});
export type RunnerRuntime = z.infer<typeof RunnerRuntime>;

export const MachineInfo = z.object({
  hostname: z.string().min(1).max(120),
  os: z.string().max(120),
  kind: RunnerKind,
  localUser: z.string().max(120),
  version: z.string().max(40),
  runtimes: z.array(RunnerRuntime).max(20),
  /**
   * It can open the OS's own folder dialog (Finder, File Explorer…) for the person at the machine.
   * Missing on runners older than the folder picker. Runners never list folders to the web.
   */
  folderPicker: z.boolean().optional(),
  /** It answers machine.refresh, so the web can ask it to look for coding agents again. Missing on older runners. */
  recheck: z.boolean().optional(),
  /**
   * It applies a job's startFiles before the agent starts and reports changes.collected when asked,
   * which work shared between the runs of one goal needs. Missing on older runners.
   */
  goalFiles: z.boolean().optional(),
});
export type MachineInfo = z.infer<typeof MachineInfo>;

// ─── Run events ──────────────────────────────────────────────────────────────

/** Tokens and spend for one model, counted from the start of the run. */
export const ModelUsage = z.object({
  model: z.string(),
  tokensIn: z.number().int().nonnegative(),
  tokensOut: z.number().int().nonnegative(),
  /** Missing when the runtime doesn't report a price. */
  costUsd: z.number().nonnegative().optional(),
});
export type ModelUsage = z.infer<typeof ModelUsage>;

/** The run so far. Every report covers the whole run, never just the latest turn. */
export const RunUsage = ModelUsage.extend({
  /**
   * The same totals split by model, when the runtime calls more than one (Claude Code uses a
   * small model for side tasks). Missing means every token went to `model`.
   */
  models: z.array(ModelUsage).max(20).optional(),
});
export type RunUsage = z.infer<typeof RunUsage>;

const base = { seq: z.number().int().positive(), ts: z.string() };

/**
 * One file in a proposed pull request, as it stands in the run's folder. The runner sends the
 * contents; plio keeps them aside and stores the event without them.
 */
export const ProposedFile = z.object({
  path: z.string().min(1).max(1000),
  change: z.enum(['added', 'modified', 'deleted']),
  added: z.number().int().nonnegative(),
  removed: z.number().int().nonnegative(),
  /** Git's file mode: plain, executable, or a symlink (whose content is its target). Missing when deleted. */
  mode: z.enum(['100644', '100755', '120000']).optional(),
  encoding: z.enum(['utf8', 'base64']).optional(),
  content: z.string().max(PROPOSAL_FILE_BYTES * 2).optional(),
  /** Something in it looks like a secret (a key or token). Whoever opens the pull request is warned. */
  secret: z.boolean().optional(),
});
export type ProposedFile = z.infer<typeof ProposedFile>;

export const RunEvent = z.discriminatedUnion('type', [
  z.object({ ...base, type: z.literal('run.started'), runtime: z.string(), model: z.string(), runner: z.string(), cwd: z.string() }),
  z.object({
    ...base,
    type: z.literal('message'),
    role: z.enum(['agent', 'user']),
    text: z.string(),
    /** For a message sent mid-run: who sent it, and the id plio gave it when it was sent. */
    by: z.string().optional(),
    inputId: z.string().optional(),
  }),
  z.object({ ...base, type: z.literal('tool.call'), id: z.string(), tool: z.string(), input: z.string() }),
  z.object({ ...base, type: z.literal('tool.result'), id: z.string(), ok: z.boolean(), output: z.string(), truncated: z.boolean() }),
  z.object({
    ...base,
    type: z.literal('command'),
    cmd: z.string(),
    cwd: z.string(),
    exitCode: z.number().int(),
    durationMs: z.number().int().nonnegative(),
    output: z.string(),
  }),
  z.object({
    ...base,
    type: z.literal('file.change'),
    path: z.string(),
    added: z.number().int().nonnegative(),
    removed: z.number().int().nonnegative(),
    diff: z.string().optional(),
  }),
  /**
   * The agent said its changes are ready for review. The files are everything in the run's folder
   * that differs from baseSha, the commit the run started from on baseBranch. A person decides
   * whether plio opens the pull request; a later proposal in the same run replaces this one.
   */
  z.object({
    ...base,
    type: z.literal('pr.proposed'),
    title: z.string().min(1).max(256),
    body: z.string().max(60_000),
    baseSha: z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/),
    baseBranch: z.string().min(1).max(255),
    files: z.array(ProposedFile).min(1).max(PROPOSAL_MAX_FILES),
  }),
  /**
   * What this run changed itself, sent before run.finished when the job asked for it
   * (collectChanges). The files differ from the folder as it stood once startFiles were in place,
   * so work from earlier runs isn't counted again. Sent only for a run that finished as done.
   */
  z.object({ ...base, type: z.literal('changes.collected'), files: z.array(ProposedFile).min(1).max(PROPOSAL_MAX_FILES) }),
  z.object({ ...base, type: z.literal('approval.requested'), approvalId: z.string(), action: z.string(), approver: z.string() }),
  z.object({ ...base, type: z.literal('approval.decided'), approvalId: z.string(), decision: z.enum(['approved', 'denied']), by: z.string() }),
  z.object({ ...base, type: z.literal('log'), level: z.enum(['info', 'warn', 'error']), text: z.string() }),
  /**
   * The agent has answered everything sent so far and waits for a reply, which starts its next turn.
   * Without one within endsAfterMinutes the run finishes on its own. Usage covers the run so far.
   */
  z.object({ ...base, type: z.literal('turn.ended'), endsAfterMinutes: z.number().positive(), usage: RunUsage.optional() }),
  z.object({
    ...base,
    type: z.literal('run.finished'),
    status: z.enum(['done', 'failed', 'cancelled']),
    summary: z.string(),
    prUrl: z.string().optional(),
    usage: RunUsage.optional(),
  }),
]);
export type RunEvent = z.infer<typeof RunEvent>;
export type RunEventType = RunEvent['type'];

/** An event before the runner stamps it with seq and ts. */
export type RunEventDraft = RunEvent extends infer E ? (E extends RunEvent ? Omit<E, 'seq' | 'ts'> : never) : never;

// ─── Jobs ────────────────────────────────────────────────────────────────────

/**
 * A path inside a skill's folder, e.g. "scripts/tag.sh". Up to six plain segments: nothing hidden,
 * no "." or "..", no absolute paths, and never SKILL.md itself, which is built from the skill.
 */
export function isSkillFilePath(path: string): boolean {
  if (path.length === 0 || path.length > 200 || path.toLowerCase() === 'skill.md') return false;
  const segments = path.split('/');
  return segments.length <= 6 && segments.every((segment) => /^[\w@+-][\w.@+-]{0,99}$/.test(segment));
}

/** A file in a skill besides SKILL.md. Text travels as utf8; anything else as base64. */
export const SkillFile = z.object({
  path: z.string().refine(isSkillFilePath, 'Not a valid path inside a skill'),
  encoding: z.enum(['utf8', 'base64']),
  /** Up to 2 MB once decoded. */
  content: z.string().max(2_800_000),
  /** Scripts the agent runs are written with the execute bit. */
  executable: z.boolean().optional(),
});
export type SkillFile = z.infer<typeof SkillFile>;

/** A workspace skill as a run receives it: the runner writes it out as <name>/SKILL.md plus its files. */
export const RunSkill = z.object({
  name: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/).max(64),
  description: z.string().max(1024),
  body: z.string().max(100_000),
  files: z.array(SkillFile).max(100).optional(),
});
export type RunSkill = z.infer<typeof RunSkill>;

export const RunJob = z.object({
  runId: z.string(),
  title: z.string(),
  prompt: z.string(),
  agent: z.object({ slug: z.string(), name: z.string(), instructions: z.string().optional() }),
  runtime: z.string(),
  model: z.string().optional(),
  /** "owner/name" to clone from GitHub, or an absolute path to a git repo on the machine. None runs in an empty folder. */
  repo: z.string().optional(),
  /** Short-lived GitHub App installation token, only for preparing this repo's worktree. */
  githubToken: z.string().max(1000).optional(),
  /** Who the agent's commits are by. The runner sets it on the run's worktree, so commits carry the employee's name. */
  gitAuthor: z.object({ name: z.string().min(1).max(100), email: z.string().email().max(200) }).optional(),
  /** Shell commands run with the machine user's rights; the worktree only keeps the user's working copy safe. */
  allowCommands: z.boolean(),
  /** Missing on older jobs means sandboxed; runners must fail closed if they cannot provide it. */
  executionMode: ExecutionMode.optional(),
  maxBudgetUsd: z.number().positive().optional(),
  /** Stop once the run has sent and received this many tokens, cached context included. */
  maxTokens: z.number().int().positive().optional(),
  /** Stop once the agent has worked this long. */
  maxMinutes: z.number().positive().optional(),
  /** The machine's own MCP servers this run may use, by name. Every other one stays off. */
  mcpServers: z.array(z.string()).max(100).optional(),
  /** Workspace skills, written into the run's folder where its runtime looks for them. */
  skills: z.array(RunSkill).max(200).optional(),
  /**
   * Earlier work this run builds on (another run of the same goal), written into the folder and
   * committed locally before the agent starts. A deleted file is removed. Needs a repo.
   */
  startFiles: z.array(ProposedFile).max(PROPOSAL_MAX_FILES).optional(),
  /** Report what this run changed itself with changes.collected before it finishes. Needs a repo. */
  collectChanges: z.boolean().optional(),
});
export type RunJob = z.infer<typeof RunJob>;

// ─── Socket messages ─────────────────────────────────────────────────────────

export const RunnerMessage = z.discriminatedUnion('type', [
  z.object({ type: z.literal('hello'), protocol: z.number().int(), machine: MachineInfo, activeRunIds: z.array(z.string()) }),
  z.object({ type: z.literal('heartbeat'), activeRunIds: z.array(z.string()) }),
  z.object({ type: z.literal('run.events'), runId: z.string(), events: z.array(RunEvent).min(1).max(200) }),
  z.object({ type: z.literal('run.rejected'), runId: z.string(), reason: z.string() }),
  /** path is null when the person closed the dialog. root is the git repo the folder belongs to, if any. */
  z.object({ type: z.literal('folders.picked'), requestId: z.string(), path: z.string().max(4096).nullable(), root: z.string().max(4096).nullable() }),
  z.object({ type: z.literal('folders.failed'), requestId: z.string(), error: z.string().max(500) }),
  /**
   * What the machine has now, checked again since hello: after someone signed in to an agent there,
   * or because plio asked with machine.refresh, whose requestId it then carries.
   */
  z.object({ type: z.literal('machine'), machine: MachineInfo, requestId: z.string().optional() }),
]);
export type RunnerMessage = z.infer<typeof RunnerMessage>;

export const RunnerSettings = z.object({
  name: z.string(),
  concurrency: z.number().int().positive(),
  paused: z.boolean(),
});
export type RunnerSettings = z.infer<typeof RunnerSettings>;

export const ServerMessage = z.discriminatedUnion('type', [
  /**
   * webUrl is where people open plio, so the runner can print a link to each run. workspace names the
   * workspace the runner belongs to and the account that owns it, so someone signed in to another account
   * on the web can tell why the runner isn't on their Runners page. Both are missing from older servers.
   */
  z.object({
    type: z.literal('welcome'),
    runnerId: z.string(),
    settings: RunnerSettings,
    webUrl: z.string().max(400).optional(),
    workspace: z.object({ name: z.string().max(200), account: z.string().max(320).nullable() }).optional(),
  }),
  z.object({ type: z.literal('settings'), settings: RunnerSettings }),
  z.object({ type: z.literal('run.assign'), job: RunJob }),
  z.object({ type: z.literal('run.cancel'), runId: z.string() }),
  /** A person's message for the agent while it works. It's reported back as a message event once the agent has it. */
  z.object({ type: z.literal('run.input'), runId: z.string(), inputId: z.string(), text: z.string().min(1).max(8_000), by: z.string() }),
  /** Every event up to and including seq is stored, so the runner can forget them. */
  z.object({ type: z.literal('events.ack'), runId: z.string(), seq: z.number().int() }),
  z.object({ type: z.literal('revoked') }),
  /** Open the OS's folder dialog on the machine for the person there to choose. Answered with folders.picked or folders.failed. */
  z.object({ type: z.literal('folders.pick'), requestId: z.string(), from: z.string().max(4096).optional() }),
  /** Close a folder dialog nobody is waiting on any more. */
  z.object({ type: z.literal('folders.cancel'), requestId: z.string() }),
  /** Look again for coding agents and their sign-in, and answer with a machine message carrying this requestId. */
  z.object({ type: z.literal('machine.refresh'), requestId: z.string() }),
]);
export type ServerMessage = z.infer<typeof ServerMessage>;

/** Close codes the runner acts on. Anything else means reconnect with backoff. */
export const CLOSE_CODES = {
  /** The token is unknown or revoked. Reconnecting won't help. */
  unauthorized: 4401,
  /** Another process connected with the same token. */
  replaced: 4409,
} as const;

// ─── HTTP: connecting a machine ──────────────────────────────────────────────

export const DeviceCodeResponse = z.object({
  deviceCode: z.string(),
  userCode: z.string(),
  verificationUrl: z.string(),
  expiresIn: z.number(),
  interval: z.number(),
});
export type DeviceCodeResponse = z.infer<typeof DeviceCodeResponse>;

export const DeviceTokenRequest = z.object({ deviceCode: z.string() });

export const RunnerCredentials = z.object({ token: z.string(), runnerId: z.string(), name: z.string() });
export type RunnerCredentials = z.infer<typeof RunnerCredentials>;

export const DeviceTokenResponse = z.discriminatedUnion('status', [
  z.object({ status: z.literal('pending') }),
  z.object({ status: z.literal('denied') }),
  z.object({ status: z.literal('expired') }),
  z.object({ status: z.literal('approved'), credentials: RunnerCredentials }),
]);
export type DeviceTokenResponse = z.infer<typeof DeviceTokenResponse>;

export const JoinRequest = z.object({ joinToken: z.string(), machine: MachineInfo });
