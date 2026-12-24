# What the runner does

This document is for people deciding whether to run the plio runner on a machine they care about. It describes what the runner sends to plio, what it doesn't send, how it isolates the work it runs, and what it trusts plio to decide. Each claim links to the code that does it and to a test that checks it. Where a claim has no test, or the runner can't promise something, it says so; the [known gaps](#known-gaps) are collected at the end.

Paths are relative to [`packages/runner`](../packages/runner). The wire format of every message is in [PROTOCOL.md](PROTOCOL.md).

## In short

- The runner makes **one outgoing WebSocket connection** to the plio API and opens no ports.
- It runs a coding agent CLI that is already installed and signed in on the machine, in a **separate folder for each run** (a git worktree), **inside that agent's sandbox** unless the run asks for host access.
- It sends plio **information about the machine** and **a timeline of each run**, with recognizable secrets masked.
- It never sends **folder listings**. Its own code never reads **files outside a run's folder** and never handles **your agent sign-ins**. Each of these has limits, spelled out below.
- **The agent never gets the GitHub token** and the runner never pushes. A person opens every pull request from plio.
- **plio decides how much each run may do** (sandbox or host access, shell commands, limits). The runner enforces those settings but has no policy of its own yet. This is the most important limit in this document; see [what you trust plio with](#what-you-trust-plio-with).

## The connection

| Claim | Code | Test |
| --- | --- | --- |
| No ports are opened. Nothing in the runner creates a server or listens. | [`daemon.ts:1`](../packages/runner/src/daemon.ts#L1) | [`trust.test.ts:39`](../packages/runner/test/trust.test.ts#L39) |
| One WebSocket to `<api>/runner/ws`. It is `wss://` when the API URL is `https://`, which the default `https://api.plio.si` is. | [`daemon.ts:24`](../packages/runner/src/daemon.ts#L24), [`daemon.ts:209`](../packages/runner/src/daemon.ts#L209) | — |
| The runner's token goes only to the API it was connected to, as a bearer header. It's stored in `~/.plio/runner.json`, readable by your user only. | [`daemon.ts:209`](../packages/runner/src/daemon.ts#L209), [`api.ts:25`](../packages/runner/src/api.ts#L25), [`config.ts:51`](../packages/runner/src/config.ts#L51) | — |
| If plio rejects the token (close code 4401) or another process connects with it (4409), the runner stops instead of retrying. Otherwise it reconnects with backoff, at most every 30 s. | [`daemon.ts:225`](../packages/runner/src/daemon.ts#L225) | — |
| When a runner is revoked on the web, it stops its runs and deletes its token. | [`daemon.ts:198`](../packages/runner/src/daemon.ts#L198) | — |

If you point the runner at an `http://` URL with `--api` or `PLIO_API_URL`, the connection and the token are not encrypted. Only do that for local development.

The runner also makes these requests outside the WebSocket:

| To | What | When | Code |
| --- | --- | --- | --- |
| The plio API | `POST /runner/device/code` with [machine info](#machine-info), then polling `/runner/device/token` | `connect`, before anyone has approved the machine | [`cli.ts:113`](../packages/runner/src/cli.ts#L113) |
| The plio API | `POST /runner/join` with a join token and machine info | `connect --token` | [`cli.ts:136`](../packages/runner/src/cli.ts#L136) |
| The plio API | `GET /runner/me`, `POST /runner/disconnect` | `status`, `connect`, `disconnect` | [`cli.ts:145`](../packages/runner/src/cli.ts#L145), [`cli.ts:305`](../packages/runner/src/cli.ts#L305) |
| `registry.npmjs.org` | The latest `@plio/runner` version, to tell you about updates. At most once a day; `PLIO_NO_UPDATE_CHECK=1` turns it off. Nothing about you is sent. | start, `status` | [`update.ts:37`](../packages/runner/src/update.ts#L37) |
| `github.com` | `git clone` / `git fetch` of a GitHub repository a run works on | a run with a GitHub repository | [`workspace.ts:93`](../packages/runner/src/workspace.ts#L93) |

The agent CLIs make their own connections to their model providers (Anthropic, OpenAI, Google, or the providers you set up in OpenCode). The runner doesn't proxy, read or change that traffic.

## What the runner sends to plio

The runner sends plio these messages, and no others. The list is pinned by a test, so a new message can't be added without changing this document ([`trust.test.ts:60`](../packages/runner/test/trust.test.ts#L60), [`trust.test.ts:77`](../packages/runner/test/trust.test.ts#L77)).

| Message | Contents |
| --- | --- |
| `hello` | The protocol version, [machine info](#machine-info), and the ids of runs in progress. Sent on every connection. |
| `heartbeat` | The ids of runs in progress, every 15 seconds. |
| `machine` | Machine info again, when an agent was signed in or out, or when plio asks for a fresh look. |
| `run.events` | Up to 200 [run events](#run-events) of one run. |
| `run.rejected` | A run id and why the runner turned it down (paused, at capacity, agent not installed). |
| `folders.picked` | The one folder a person chose in the OS's folder dialog, and the git repository it belongs to, or nothing if they closed it. See [folders](#folders). |
| `folders.failed` | Why the folder dialog couldn't open, up to 500 characters. |

### Machine info

| Field | What it holds |
| --- | --- |
| `hostname` | The machine's name |
| `os` | OS name and version, and CPU architecture, e.g. `macOS 15.1 · arm64` |
| `kind` | `Laptop`, `Server` or `CI`, guessed from the OS and the `CI` variable |
| `localUser` | The OS user name the runner runs as |
| `version` | The runner's version |
| `runtimes` | For each supported agent that's installed: name, version, whether it's signed in (yes/no only), whether its sandbox can start, and its MCP servers (name, address with credentials masked, status) |
| `folderPicker` | Whether this machine can show a folder dialog |
| `recheck` | Whether this runner can look for agents again on request |
| `goalFiles` | Whether this runner can start a run from a goal's earlier work and pass its changes on |

Machine info is also sent with the device-code request, before anyone approves the machine. So an MCP server's address goes through `publicTarget()`, which keeps only the scheme, host and path of a URL and masks credentials in a command line (flags such as `--api-key`, assignments such as `GITHUB_TOKEN=…`, authorization headers and known key formats). That masking is best effort; see [known gaps](#known-gaps).

Code: [`detect.ts:40`](../packages/runner/src/detect.ts#L40), [`detect.ts:49`](../packages/runner/src/detect.ts#L49), [`adapters/mcp.ts`](../packages/runner/src/adapters/mcp.ts). Tests: [`machine-info.test.ts:27`](../packages/runner/test/machine-info.test.ts#L27), [`machine-info.test.ts:35`](../packages/runner/test/machine-info.test.ts#L35), [`trust.test.ts:64`](../packages/runner/test/trust.test.ts#L64), [`trust.test.ts:84`](../packages/runner/test/trust.test.ts#L84), [`trust.test.ts:90`](../packages/runner/test/trust.test.ts#L90).

### Run events

A run's timeline is what plio shows people on the run's page. It contains:

- `run.started`: the agent, model, runner name, and the absolute path of the run's folder (which includes your home folder's path);
- `message`: the task's prompt, the agent's replies, and messages people sent mid-run;
- `tool.call` and `tool.result`: tools the agent used, with their input and output (output cut to 4,000 characters);
- `command`: shell commands the agent ran, with exit code, duration and output (cut to 20,000 characters), and the runner's own `git` commands when they fail;
- `file.change`: each file the agent changed in the run's folder, with a diff of up to 400 lines;
- `pr.proposed`: a pull request the agent proposed, with the changed files' contents (see below);
- `changes.collected`: in a run that's part of a goal, the files the run changed, with their contents, so plio can hand them to the goal's next run. Sent only when plio asked for it (`collectChanges`) and the run finished as done. Same limits and handling as a pull request;
- `log`, `turn.ended`, `run.finished`: notes, waits for a reply, the result, and token and spend usage.

**Everything in a run's timeline is whatever the agent saw and said.** If the agent reads a file and prints it, that text is in the timeline. The [isolation](#isolation) section describes what each agent can reach.

**Secrets are masked on the machine, before anything is sent.** Every string in every event goes through `redact()` before the event is numbered and queued ([`job.ts:74`](../packages/runner/src/job.ts#L74)). It masks private key blocks, Anthropic, OpenAI, GitHub, Slack, AWS, Google and plio tokens, JWTs, values assigned to names like `*_TOKEN`, `*SECRET*`, `PASSWORD` or `API_KEY`, and passwords in connection strings ([`redact.ts:6`](../packages/runner/src/redact.ts#L6)). Tests: [`redact.test.ts`](../packages/runner/test/redact.test.ts), [`job.test.ts:33`](../packages/runner/test/job.test.ts#L33).

**Pull request contents, and a goal run's collected changes, are not masked.** Masking would change your code. Instead, a file that looks like it holds a secret is flagged, and whoever opens the pull request on plio is warned ([`proposal.ts:144`](../packages/runner/src/proposal.ts#L144), [`proposal.test.ts:59`](../packages/runner/test/proposal.test.ts#L59)). A proposal holds at most 300 files, each up to 1 MB and 3 MB in total. It includes new files that git doesn't ignore, so a file the agent wrote and `.gitignore` doesn't cover is uploaded with the proposal.

Events wait in memory until plio acknowledges them, and are sent again after a reconnect ([`job.ts:28`](../packages/runner/src/job.ts#L28), [`job.test.ts:8`](../packages/runner/test/job.test.ts#L8)).

## What the runner never sends

### Folders

The runner never lists the machine's files or folders to plio. When someone on the web wants to run on a local repository, plio asks the runner to open the **OS's own folder dialog** (Finder, File Explorer, zenity or kdialog) for the person at the machine. The only path that leaves the machine is the one that person chooses. The dialog closes after 5 minutes. On a machine without a dialog, people paste the path on the web instead.

| Claim | Code | Test |
| --- | --- | --- |
| The answer to a folder request is one path or none; the protocol has no way to send a list. | [`daemon.ts:77`](../packages/runner/src/daemon.ts#L77), [`folders.ts:48`](../packages/runner/src/folders.ts#L48) | [`trust.test.ts:50`](../packages/runner/test/trust.test.ts#L50) |
| The runner reads directories only to find agent executables (`locate.ts`) and the skills a repository brings in its own run folder (`adapters/opencode.ts`). Neither result is sent anywhere. | [`locate.ts`](../packages/runner/src/locate.ts), [`adapters/opencode.ts:127`](../packages/runner/src/adapters/opencode.ts#L127) | [`trust.test.ts:45`](../packages/runner/test/trust.test.ts#L45) |
| Machine info holds nothing about folders. | [`detect.ts:49`](../packages/runner/src/detect.ts#L49) | [`machine-info.test.ts:35`](../packages/runner/test/machine-info.test.ts#L35) |

The folder dialog itself is checked by hand only; it can't run in CI.

### Files outside a run's folder

The runner's own code reads files only inside a run's folder. To build diffs, it reads a file the agent reports changing only if the file is inside the folder, and it doesn't follow a symlink out of it. A proposed pull request sends a symlink as the path it points to, never the target's contents.

| Claim | Code | Test |
| --- | --- | --- |
| Paths with `..`, absolute paths elsewhere and links leading out read as empty. | [`paths.ts`](../packages/runner/src/paths.ts) | [`trust.test.ts:117`](../packages/runner/test/trust.test.ts#L117), [`trust.test.ts:123`](../packages/runner/test/trust.test.ts#L123) |
| Codex and OpenCode diffs read only inside the worktree. | [`adapters/codex.ts:48`](../packages/runner/src/adapters/codex.ts#L48) | [`trust.test.ts:130`](../packages/runner/test/trust.test.ts#L130) |
| Gemini CLI diffs read only inside the run folder. | [`adapters/gemini-cli.ts:176`](../packages/runner/src/adapters/gemini-cli.ts#L176) | [`trust.test.ts:140`](../packages/runner/test/trust.test.ts#L140) |
| Proposals use `lstat` and `readlink`, never following links. | [`proposal.ts:119`](../packages/runner/src/proposal.ts#L119) | [`proposal.test.ts:59`](../packages/runner/test/proposal.test.ts#L59) |

**This does not stop the agent from reading files outside the folder.** The agents' sandboxes limit where commands can write and what network they can reach. They generally don't limit what can be read. For example, Claude Code's `Read` tool is allowed for every run and isn't limited to the folder. If an agent reads `~/.aws/credentials` and prints it, the text reaches the timeline, masked only where `redact()` recognizes it. See [isolation](#isolation) and [known gaps](#known-gaps).

### Your credentials

- **Agent sign-ins.** The runner checks only *whether* each agent is signed in. It runs `claude auth status` and `codex login status`, and checks that Gemini CLI's and OpenCode's sign-in files exist. It sends plio yes or no. One exception stays on the machine: for each Gemini CLI run, Gemini's Google sign-in files are copied into a temporary home folder for that run, so none of your other Gemini settings load, and the folder is deleted when the run ends ([`adapters/gemini-cli.ts:83`](../packages/runner/src/adapters/gemini-cli.ts#L83), [`adapters/gemini-cli.ts:105`](../packages/runner/src/adapters/gemini-cli.ts#L105)). No test covers that cleanup.
- **The GitHub token.** For a run on a GitHub repository, plio sends a short-lived GitHub App installation token. The runner hands it to its own `git clone` and `git fetch` through one-off git configuration in environment variables. It ignores your global and system git config and credential helpers for those commands, never writes the token to disk, and never gives it to the agent ([`workspace.ts:26`](../packages/runner/src/workspace.ts#L26)). Tests: [`trust.test.ts:154`](../packages/runner/test/trust.test.ts#L154), [`trust.test.ts:161`](../packages/runner/test/trust.test.ts#L161).
- **Your shell's keys.** The background service passes only `PATH`, `LANG` and `PLIO_*` variables to the runner ([`service.ts:46`](../packages/runner/src/service.ts#L46), [`service.test.ts:17`](../packages/runner/test/service.test.ts#L17)). A runner you start in a terminal inherits that terminal's environment, and **agents inherit the runner's environment** ([`exec.ts:164`](../packages/runner/src/exec.ts#L164)). Any `GITHUB_TOKEN` or `AWS_*` variable in your shell is visible to agents started from it. The runner doesn't send environment variables anywhere itself.

## Isolation

### A folder per run

Each run works in its own folder under `~/.plio/work/<runId>` ([`workspace.ts`](../packages/runner/src/workspace.ts)):

- **A GitHub repository:** one shared clone per repository under `~/.plio/repos/`, and a detached `git worktree` of its default branch for each run ([`workspace.ts:103`](../packages/runner/src/workspace.ts#L103)). Commits in it carry the AI employee's name, set on that worktree only ([`workspace.ts:117`](../packages/runner/src/workspace.ts#L117)).
- **A repository on the machine:** a detached worktree of its current commit ([`workspace.ts:87`](../packages/runner/src/workspace.ts#L87)). Your working copy, its uncommitted changes and its branches are untouched. The worktree is registered in that repository's `.git` folder.
- **No repository:** an empty folder.

Run folders and clones are **not deleted** after a run.

### Sandbox or host access

Every run is either **sandboxed** (the default, and what an older job without the setting means) or has **host access**, where the agent runs with all your user's permissions. plio sends the choice with each run.

If a run asks for a sandbox and the agent has none the runner can use, the run fails before anything else happens. No folder is made and no agent starts ([`job.ts:198`](../packages/runner/src/job.ts#L198), [`trust.test.ts:175`](../packages/runner/test/trust.test.ts#L175)). MCP servers are withheld from sandboxed runs, because they run outside the sandbox ([`job.ts:240`](../packages/runner/src/job.ts#L240)).

| Agent | Sandboxed runs | Code | Tests |
| --- | --- | --- | --- |
| **Claude Code** | Claude Code's sandbox (Seatbelt on macOS, bubblewrap on Linux), turned on through settings, with unsandboxed commands not allowed. Claude Code would otherwise quietly run commands unsandboxed when its sandbox can't start, so **the runner checks that the sandbox can start and fails the run if it can't**. Not available on Windows. | [`claude-sandbox.ts:14`](../packages/runner/src/adapters/claude-sandbox.ts#L14), [`claude-code.ts:102`](../packages/runner/src/adapters/claude-code.ts#L102) | [`claude-sandbox.test.ts:8`](../packages/runner/test/claude-sandbox.test.ts#L8), [`sandbox-fail-closed.test.ts:22`](../packages/runner/test/sandbox-fail-closed.test.ts#L22) |
| **Codex** | `--sandbox workspace-write` with network access off, approvals off, your own Codex config ignored. Codex uses shell commands to read and edit files, so it runs commands even when a run has shell commands off, inside its sandbox. | [`codex.ts:39`](../packages/runner/src/adapters/codex.ts#L39) | [`codex-stream.test.ts:97`](../packages/runner/test/codex-stream.test.ts#L97) |
| **Gemini CLI** | `--sandbox` (Seatbelt on macOS; Docker or Podman elsewhere), no extensions or hooks, a temporary home folder with only its sign-in. The runner doesn't check that Gemini's sandbox can start, so whether a run goes ahead without one is up to Gemini CLI. | [`gemini-cli.ts:58`](../packages/runner/src/adapters/gemini-cli.ts#L58) | [`trust.test.ts:185`](../packages/runner/test/trust.test.ts#L185) |
| **OpenCode** | None: OpenCode has no sandbox the runner can use, so it takes **host-access runs only**. For those, OpenCode's own permission rules deny leaving the run folder, web fetch and web search, and the shell unless allowed. These are rules OpenCode enforces, not an OS sandbox. | [`opencode.ts:140`](../packages/runner/src/adapters/opencode.ts#L140), [`opencode.ts:203`](../packages/runner/src/adapters/opencode.ts#L203) | [`opencode.test.ts:106`](../packages/runner/test/opencode.test.ts#L106) |

What every agent gets, sandboxed or not:

- **Shell commands only when the run allows them.** Claude Code gets file tools only, and `Bash` only when allowed ([`claude-code.ts:14`](../packages/runner/src/adapters/claude-code.ts#L14), [`claude-stream.test.ts:166`](../packages/runner/test/claude-stream.test.ts#L166)). Gemini CLI's tool list leaves out its shell tool unless commands are allowed ([`gemini-cli.ts:89`](../packages/runner/src/adapters/gemini-cli.ts#L89), [`trust.test.ts:185`](../packages/runner/test/trust.test.ts#L185) checks its approval mode; the tool list has no test). OpenCode denies `bash` ([`opencode.test.ts:106`](../packages/runner/test/opencode.test.ts#L106)). Codex is the exception described above.
- **No MCP servers unless the run names them,** and then only those ([`mcp.test.ts:45`](../packages/runner/test/mcp.test.ts#L45), [`mcp.test.ts:60`](../packages/runner/test/mcp.test.ts#L60), [`opencode.test.ts:114`](../packages/runner/test/opencode.test.ts#L114)).
- **None of your own sessions, plugins or history.** Claude Code runs with `--no-session-persistence`, Codex with `--ephemeral`, and OpenCode with `--pure` and a throwaway session database.

**Host access means the agent can do anything your user can.** It can read any file, use your SSH keys and git credentials, and reach the network.

### Pull requests

The agent can't open a pull request itself. It never receives the GitHub token, and the runner has no `git push` ([`trust.test.ts:169`](../packages/runner/test/trust.test.ts#L169)). When the agent says its work is ready, the runner reads the changed files from the run's folder and sends them as a proposal. **A person decides on plio whether to open the pull request**, and plio creates it through the GitHub API.

On a sandboxed run, the agent shouldn't be able to commit or push through git either: the shared clone's `.git` folder is outside the worktree, where the agents' sandboxes don't allow writes, and Codex runs without network. That depends on each agent's sandbox, and there's no test for it here. On a host-access run, the agent can use whatever git credentials your user has.

### Limits

| Limit | How it's enforced | Code | Tests |
| --- | --- | --- | --- |
| **Time** | The runner stops the run. The clock starts once the folder is ready and pauses while the agent waits for a reply. Works for every agent. | [`job.ts:171`](../packages/runner/src/job.ts#L171) | [`limits.test.ts:33`](../packages/runner/test/limits.test.ts#L33) |
| **Tokens** | The runner counts as the agent works and stops it: Claude Code and OpenCode. Codex and Gemini CLI report usage only at the end, so they can't be stopped early, and the run's log says so. | [`claude-code.ts:142`](../packages/runner/src/adapters/claude-code.ts#L142), [`opencode.ts:273`](../packages/runner/src/adapters/opencode.ts#L273) | [`limits.test.ts:27`](../packages/runner/test/limits.test.ts#L27) |
| **Spend** | Claude Code enforces `--max-budget-usd`. The runner stops OpenCode from its per-step cost. Codex and Gemini CLI can't be stopped early. | [`claude-code.ts:58`](../packages/runner/src/adapters/claude-code.ts#L58), [`opencode.ts:274`](../packages/runner/src/adapters/opencode.ts#L274) | [`claude-stream.test.ts:82`](../packages/runner/test/claude-stream.test.ts#L82); the OpenCode spend stop has no test |
| **Waiting** | A run whose agent waits for a reply ends after 10 minutes without one. | [`job.ts:17`](../packages/runner/src/job.ts#L17) | [`limits.test.ts:96`](../packages/runner/test/limits.test.ts#L96) |
| **Stopping** | The agent's whole process tree gets SIGTERM, then SIGKILL after 5 seconds (`taskkill /T` on Windows). | [`adapters/process.ts:57`](../packages/runner/src/adapters/process.ts#L57) | covered by the limit tests above |
| **Runs at once** | Set on the web; work beyond it, or while the runner is paused, is turned down. | [`daemon.ts:124`](../packages/runner/src/daemon.ts#L124) | no test |

## What you trust plio with

The runner does what the plio service asks, within the limits each job carries. Anyone who controls the plio service, or your plio workspace, can:

- **choose each run's settings:** the prompt, the repository, sandbox or host access, shell commands, MCP servers, limits, model and skills ([protocol](../packages/protocol/src/index.ts)). With host access and shell commands allowed, that amounts to running commands as your user. The runner has **no local policy yet** that could refuse a run the machine's owner didn't agree to;
- **name any git repository on this machine by its full path** for a run. The runner doesn't check that a person chose that path in the folder dialog. If the path isn't a git repository, the error says whether it exists ([`workspace.ts:81`](../packages/runner/src/workspace.ts#L81));
- **open a folder dialog** on the machine's screen, which a person must answer;
- **send skills,** instruction files and scripts written into the run's folder, which the agent may run under the run's permissions. Their paths can't leave the skill's folder ([`skills.ts:41`](../packages/runner/src/skills.ts#L41), [`skills.test.ts:51`](../packages/runner/test/skills.test.ts#L51)).
- **send a goal's earlier work** (`startFiles`): files written into the run's worktree and committed there, on the run's own branch, before the agent starts. Paths must stay inside the worktree: absolute paths, `..`, `.git` and symlinked parents that lead outside are refused before anything is written, and an existing symlink is replaced rather than written through ([`goal-files.ts`](../packages/runner/src/goal-files.ts), [`goal-files.test.ts`](../packages/runner/test/goal-files.test.ts)). The commit runs with hooks and signing off, so a repository's own hooks don't run for it.

So connect a runner only to a plio workspace whose admins you trust as much as someone with a shell on the machine. For more separation, run it under a dedicated OS user, in a VM, or in a container that holds only the repositories and agent sign-ins it should use.

## What the runner changes on your machine

- `~/.plio/` (or `PLIO_HOME`): its token, run folders, repository clones, logs, and a ripgrep shim for Claude Code's sandbox when the machine has no `rg` ([`claude-sandbox.ts:55`](../packages/runner/src/adapters/claude-sandbox.ts#L55)).
- `git worktree` entries in local repositories it ran on.
- With `service install`: a LaunchAgent plist (macOS), a systemd user unit (Linux) or a Startup-folder script (Windows). On Linux it also runs `loginctl enable-linger` for your user, so the service keeps running after you log out ([`service.ts:257`](../packages/runner/src/service.ts#L257)).
- Temporary folders for Gemini CLI and OpenCode runs, deleted when each run ends.

`plio disconnect` revokes the runner, deletes its token and removes the background service. It leaves `~/.plio/work` and `~/.plio/repos` in place; see the README's uninstall steps.

## Known gaps

| Gap | Effect | Plan |
| --- | --- | --- |
| No local policy | plio decides sandbox or host access, shell commands and repositories for each run; a compromised service or workspace admin could request host access with shell commands. | A local allowlist only the machine's owner can edit, and runs signed by the person who started them, checked on the runner. |
| Agents can read outside the run folder | The sandboxes limit writes and network, not reads, so what an agent reads can reach the timeline (masked where recognized). | Deny rules for reads outside the run folder where an agent supports them. |
| Agents inherit the runner's environment | Keys in the shell that started the runner are visible to agents. | Use the background service, or start the runner from a clean shell; consider removing known credential variables for sandboxed runs. |
| Masking is pattern-based | A secret in a format `redact()` doesn't know is sent as is. Pull request contents are flagged, not masked. | Add patterns as they're reported. |
| Local repository paths aren't checked | A job can name any git repository on the machine, and the error for a bad path says whether it exists. | The local allowlist above. |
| Gemini CLI's sandbox isn't checked | The runner doesn't check that Gemini CLI's sandbox can start, as it does for Claude Code, so a sandboxed run's safety depends on Gemini CLI refusing to run without it. | Check it before reporting Gemini CLI as sandbox-capable. |
| Run folders are kept | Code and agent output stay in `~/.plio/work` until you delete them. | A cleanup policy. |
| Events are buffered in memory | If the runner crashes, events plio hasn't acknowledged are lost. | — |
| Untested here | The OS folder dialogs, Gemini's temporary-home cleanup, the OpenCode spend stop, turning work down when paused or at capacity, and the Linux and Windows background services on real machines. | Tests where they can run in CI; manual checks otherwise. |

Found something this document gets wrong? Please report it privately as described in [SECURITY.md](../SECURITY.md).
