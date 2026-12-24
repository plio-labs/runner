# Runner protocol

This is how the plio runner and the plio service talk. The source of truth is the zod schemas in [`packages/protocol/src/index.ts`](../packages/protocol/src/index.ts); this document explains them. A test fails if a message type is missing here ([`trust.test.ts:72`](../packages/runner/test/trust.test.ts#L72)).

The plio service is the only supported server. The protocol is documented so the runner can be audited, and tested against a stand-in server.

Current version: **`PROTOCOL_VERSION = 1`**.

## Choosing the API

The runner connects to `https://api.plio.si` by default. To use another API, in order of precedence:

1. `--api <url>` on `connect`;
2. the `PLIO_API_URL` environment variable;
3. the API saved in `~/.plio/runner.json` when the machine was connected.

The WebSocket URL is the API URL with `http` replaced by `ws` (so `https` becomes `wss`), plus `/runner/ws` ([`config.ts`](../packages/runner/src/config.ts), [`daemon.ts:24`](../packages/runner/src/daemon.ts#L24)). Use `PLIO_HOME` to keep a second runner's token and folders apart from your main one.

## Transport

- **Connecting** uses HTTPS with JSON bodies. Responses are wrapped as `{ success, data, message }`. The runner reads `data` on success, and shows `message` on an error status.
- **Everything else** goes over one WebSocket, as JSON text frames, one message per frame. The runner authenticates with `Authorization: Bearer <runner token>` on the upgrade request.
- Every message has a `type`. Receivers validate with the schemas. The runner ignores a server message it can't parse, and logs that updating the runner may help.

## Connecting a machine (HTTPS)

| Request | Body | Response `data` |
| --- | --- | --- |
| `POST /runner/device/code` | `MachineInfo` | `DeviceCodeResponse`: `deviceCode`, `userCode`, `verificationUrl`, `expiresIn` (s), `interval` (s) |
| `POST /runner/device/token` | `{ deviceCode }` | `DeviceTokenResponse`: `{ status: 'pending' }`, `'denied'`, `'expired'`, or `{ status: 'approved', credentials }` |
| `POST /runner/join` | `JoinRequest`: `joinToken`, `machine` | `RunnerCredentials` |
| `GET /runner/me` (bearer) | — | `{ name, status, activeJobs }`. A 401 means the token is no longer valid. |
| `POST /runner/disconnect` (bearer) | `{}` | — (revokes the token) |

`RunnerCredentials` is `{ token, runnerId, name }`. The runner shows `userCode`, opens `verificationUrl`, and polls `/runner/device/token` every `interval` seconds until `expiresIn` runs out. `/runner/join` takes a one-time token from the web instead, for servers and CI.

## The WebSocket session

1. The runner connects and sends `hello`.
2. The service answers `welcome` with the runner's settings.
3. The runner sends a `heartbeat` every 15 seconds.
4. Runs are assigned, streamed and acknowledged as described [below](#runs).

### Close codes

| Code | Meaning | The runner |
| --- | --- | --- |
| `4401` | The token is unknown or revoked | stops; `connect` again to continue |
| `4409` | Another process connected with the same token | stops |
| anything else | — | reconnects after 1 s, doubling to at most 30 s, with ±25% jitter, then sends `hello` again |

## Runner → service

| Message | Fields | When |
| --- | --- | --- |
| `hello` | `protocol` (int), `machine: MachineInfo`, `activeRunIds: string[]` | First message on every connection |
| `heartbeat` | `activeRunIds: string[]` | Every 15 s |
| `run.events` | `runId`, `events: RunEvent[]` (1–200) | As a run produces events; the runner sends batches of up to 100 |
| `run.rejected` | `runId`, `reason` | The runner won't take an assigned run: paused, at its limit of runs at once, or the agent isn't installed |
| `folders.picked` | `requestId`, `path: string \| null`, `root: string \| null` | The person closed the folder dialog: the folder they chose (null if none) and the git repository it's in (null if none) |
| `folders.failed` | `requestId`, `error` (≤ 500 chars) | The folder dialog couldn't open |
| `machine` | `machine: MachineInfo`, `requestId?` | An agent was signed in or out, or in answer to `machine.refresh` (with its `requestId`) |

## Service → runner

| Message | Fields | The runner |
| --- | --- | --- |
| `welcome` | `runnerId`, `settings: RunnerSettings`, `webUrl?` | Applies the settings and resends any events not yet acknowledged. `webUrl` is used only to print links. |
| `settings` | `settings: RunnerSettings` | Applies them: `name`, `concurrency` (runs at once), `paused` (finish running work, take no new work) |
| `run.assign` | `job: RunJob` | Starts the run, or answers `run.rejected`. A run it already has (re-sent after a reconnect) is ignored. |
| `run.cancel` | `runId` | Stops the run. A run waiting for a reply finishes as done instead. |
| `run.input` | `runId`, `inputId`, `text` (1–8,000 chars), `by` | Passes a person's message to the agent. Once the agent has it, it's reported as a `message` event with the same `inputId`; if it can't be delivered, as a `log` warning. |
| `events.ack` | `runId`, `seq` | Forgets every event of that run up to and including `seq` |
| `revoked` | — | Stops all runs and deletes the token |
| `folders.pick` | `requestId`, `from?` | Opens the OS folder dialog, starting at `from` if it exists. Only one dialog at a time. Answered with `folders.picked` or `folders.failed`. |
| `folders.cancel` | `requestId` | Closes that dialog |
| `machine.refresh` | `requestId` | Looks for coding agents again and answers `machine` with this `requestId` |

## Runs

### Assignment: `RunJob`

| Field | Type | Meaning |
| --- | --- | --- |
| `runId` | string | |
| `title`, `prompt` | string | The task |
| `agent` | `{ slug, name, instructions? }` | The AI employee; `instructions` are added to the agent's system prompt |
| `runtime` | string | Which agent runs it: `Claude Code`, `Codex`, `Gemini CLI` or `OpenCode` |
| `model` | string? | The model, in the agent's own naming |
| `repo` | string? | `owner/name` on GitHub, or an absolute path to a git repository on the machine. None means an empty folder. |
| `githubToken` | string? | A short-lived GitHub App installation token, used only to clone and fetch `repo` |
| `gitAuthor` | `{ name, email }`? | Who the run's commits are by |
| `allowCommands` | boolean | Whether the agent may run shell commands |
| `executionMode` | `'sandboxed' \| 'host'`? | Missing means `sandboxed`. A runner that can't sandbox the run must fail it. |
| `maxBudgetUsd`, `maxTokens`, `maxMinutes` | number? | Limits; see [what the runner does](what-the-runner-does.md#limits) |
| `mcpServers` | string[]? | The machine's MCP servers this run may use, by name; withheld from sandboxed runs |
| `skills` | `RunSkill[]`? | Workspace skills (`name`, `description`, `body`, `files`) written into the run's folder |
| `startFiles` | `ProposedFile[]`? | Earlier work from another run of the same goal. Written into the folder (a `deleted` file is removed) and committed locally before the agent starts. Needs `repo`. Sent only to runners with `goalFiles`. |
| `collectChanges` | boolean? | Report the run's own changes with `changes.collected` before `run.finished`. Needs `repo`. Sent only to runners with `goalFiles`. |

### Events

The runner numbers each run's events from `seq: 1` with no gaps and stamps each with `ts` (ISO 8601). It keeps every event until an `events.ack` covers it, and after a reconnect sends everything not yet acknowledged again. **The service must ignore events whose `seq` it already has.** Strings are masked on the runner before an event is numbered; see [what the runner does](what-the-runner-does.md#run-events).

| Event | Fields (besides `seq`, `ts`) |
| --- | --- |
| `run.started` | `runtime`, `model`, `runner`, `cwd` |
| `message` | `role: 'agent' \| 'user'`, `text`, `by?`, `inputId?` |
| `tool.call` | `id`, `tool`, `input` |
| `tool.result` | `id`, `ok`, `output`, `truncated` |
| `command` | `cmd`, `cwd`, `exitCode`, `durationMs`, `output` |
| `file.change` | `path`, `added`, `removed`, `diff?` |
| `pr.proposed` | `title`, `body`, `baseSha`, `baseBranch`, `files: ProposedFile[]` (1–300) |
| `changes.collected` | `files: ProposedFile[]` (1–300) — what this run changed itself, measured from the folder once `startFiles` were in place. Only when the job set `collectChanges` and the run finished as done. |
| `approval.requested` | `approvalId`, `action`, `approver` (defined for the service's use; this runner doesn't send it yet) |
| `approval.decided` | `approvalId`, `decision: 'approved' \| 'denied'`, `by` (likewise) |
| `log` | `level: 'info' \| 'warn' \| 'error'`, `text` |
| `turn.ended` | `endsAfterMinutes`, `usage?` — the agent answered and waits for a reply |
| `run.finished` | `status: 'done' \| 'failed' \| 'cancelled'`, `summary`, `prUrl?`, `usage?` — always the last event |

`usage` (`RunUsage`) always covers the whole run so far: `model`, `tokensIn`, `tokensOut`, `costUsd?`, and `models?` with the same totals per model.

A `ProposedFile` is `path`, `change: 'added' | 'modified' | 'deleted'`, `added`, `removed`, `mode?` (`100644`, `100755`, or `120000` for a symlink), `encoding?` (`utf8` or `base64`), `content?`, and `secret?` (set when the content looks like it holds a secret). A proposal is limited to `PROPOSAL_MAX_FILES` (300) files of up to `PROPOSAL_FILE_BYTES` (1 MB) each and `PROPOSAL_TOTAL_BYTES` (3 MB) in all. A later proposal in the same run replaces an earlier one.

### Machine info

`MachineInfo` is `hostname`, `os`, `kind` (`Laptop`, `Server`, `CI` or `Cloud`), `localUser`, `version`, `runtimes`, and the capability flags `folderPicker?`, `recheck?` and `goalFiles?` (it applies `startFiles` and sends `changes.collected`). Each `RunnerRuntime` is `name`, `version`, `auth` (`local-login`, `workspace-key` or `missing`), `sandbox?` (`native` or `unsupported`), `mcpServers?` (`name`, `target`, `status`) and `steer?` (it takes messages mid-run). [What the runner does](what-the-runner-does.md#machine-info) describes what each holds and how MCP targets are masked.

## Versioning and compatibility

Old runners keep running for a long time after a release, often as background services nobody looks at. The protocol changes under these rules:

1. **Add, don't change.** A new field is optional, and its schema comment says what an older peer sends or does without it ("Missing on older runners…"). Existing fields keep their names, types and meaning.
2. **Missing must mean safe.** A field that can loosen a run's safety defaults to the safe behaviour when missing. For example, a job without `executionMode` is sandboxed, and a runner that can't sandbox it fails the run.
3. **New service → runner messages need a capability.** The service sends a new message type only to runners that advertise support in `MachineInfo` (as `folderPicker` and `recheck` do today). Runners ignore server messages they don't understand anyway.
4. **New runner → service messages and event types ship in the service first.** The runner sends them only once the service accepts them.
5. **Receivers ignore unknown fields.** The runner's schemas drop fields they don't know.
6. **Breaking changes bump `PROTOCOL_VERSION`.** Removing or renaming a field, changing a type or meaning, or making an optional field required is a breaking change. The runner reports its version in `hello`, so the service can keep serving older runners, or close the connection with a message telling the person to update. plio will keep accepting the previous protocol version for at least six months after a new one ships.

The runner checks npm for a newer version at most once a day and tells the person how to update ([`update.ts`](../packages/runner/src/update.ts)).

## Changing the protocol

Change [`packages/protocol/src/index.ts`](../packages/protocol/src/index.ts), this document, and the pinned lists in [`trust.test.ts`](../packages/runner/test/trust.test.ts) together. If the change affects what leaves the machine, update [what the runner does](what-the-runner-does.md) too.
