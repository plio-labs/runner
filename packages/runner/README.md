<!-- Generated from the repository README by scripts/sync-readme.mjs. Edit README.md at the repo root instead. -->

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/plio-labs/runner/main/docs/assets/runner-readme-header-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/plio-labs/runner/main/docs/assets/runner-readme-header-light.png">
  <img src="https://raw.githubusercontent.com/plio-labs/runner/main/docs/assets/runner-readme-header-light.png" alt="plio runner: run your AI employees on computers you control." width="100%">
</picture>

# plio runner

[![npm](https://img.shields.io/npm/v/@plio/runner)](https://www.npmjs.com/package/@plio/runner)
[![Node.js](https://img.shields.io/node/v/@plio/runner)](https://nodejs.org)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue)](https://github.com/plio-labs/runner/blob/main/LICENSE)
[![Website: plio.si](https://img.shields.io/badge/website-plio.si-111111)](https://plio.si)

Run your [plio](https://plio.si) AI employees on computers you control, with the coding agents already installed there: Claude Code, Codex, Gemini CLI or OpenCode.

```sh
npx @plio/runner connect
```

The package is `@plio/runner`; the command it installs is `plio`. You need a plio workspace to connect a machine to.

## How it works

The runner is a small Node.js program. It makes one outgoing WebSocket connection to plio and opens no ports. When work comes in, it starts the agent's own CLI in a fresh git worktree, inside that agent's sandbox, and streams what happens back to plio as run events. Each agent uses the sign-in it already has on this machine; the runner never sees or sends those credentials.

The runner is open source because it runs commands with your logins on your machine, and you should be able to read exactly what it does. **[What the runner does](https://github.com/plio-labs/runner/blob/main/docs/what-the-runner-does.md)** lists what it sends, what it never sends, and how runs are isolated, with links to the code and tests behind each claim.

This repository holds the runner and the protocol it speaks. plio's web app and the service that coordinates employees, policies and approvals aren't open source; the runner talks to them only through the messages in [PROTOCOL.md](https://github.com/plio-labs/runner/blob/main/docs/PROTOCOL.md). See [plio.si/security](https://plio.si/security) for what that service holds.

## Requirements

| | macOS | Linux | Windows |
| --- | --- | --- | --- |
| Node.js 22.12+ and Git | required | required | required (Git for Windows) |
| A supported coding agent, installed and signed in | required | required | required |
| Claude Code's sandbox | built in (uses `sandbox-exec`); needs ripgrep, which the runner borrows from Claude Code if `rg` isn't installed | needs `bwrap` and `socat` | not available, so Claude Code takes host-access runs only |
| Gemini CLI's sandbox | built in (Seatbelt) | needs Docker or Podman | needs Docker or Podman |
| Folder dialog (to choose a local repo from the web) | built in (Finder) | `zenity` or `kdialog`, with a display | built in (File Explorer) |

The runner doesn't install agents or sandbox tools for you. `plio agents` shows what this machine has and what each agent still needs.

## Install

Run it without installing:

```sh
npx @plio/runner
```

Or install it globally, which the background service needs:

```sh
npm install --global @plio/runner
plio
```

The `@plio/` scope is only part of the package name. After a global install, every command starts with plain `plio`. Under npx, put `npx @plio/runner` where the commands below say `plio`.

On Windows, use `npx.cmd` in PowerShell if script execution is blocked.

## Connect a machine

```sh
plio connect
```

The runner prints a short code and opens plio in your browser. Check that the code matches, approve the machine, and the runner starts taking work. Keep the terminal open, or let it run in the background (see below).

For servers and CI, where nobody can approve in a browser, create a one-time join token on the web and pass it:

```sh
plio connect --token <join-token>
```

The runner saves its token in `~/.plio/runner.json`, readable by your user only. It talks to `https://api.plio.si` unless you point it elsewhere with `--api <url>` or `PLIO_API_URL`; see [docs/PROTOCOL.md](https://github.com/plio-labs/runner/blob/main/docs/PROTOCOL.md).

## Supported coding agents

| Agent | CLI | Install | Sign in |
| --- | --- | --- | --- |
| Claude Code | `claude` | `npm install --global @anthropic-ai/claude-code` | `plio login claude` |
| Codex | `codex` | `npm install --global @openai/codex` | `plio login codex` |
| Gemini CLI | `gemini` | `npm install --global @google/gemini-cli` | `plio login gemini` |
| OpenCode | `opencode` | see below | `plio login opencode` |

Only agents with a runner integration can take work. Claude Code accepts a Claude subscription or an Anthropic Console account. Gemini CLI supports Google sign-in and configured Gemini API or Vertex AI credentials.

Install OpenCode any way you like: the `curl -fsSL https://opencode.ai/install | bash` script, `npm`/`pnpm`/`bun`/`yarn` (`opencode-ai`), Homebrew, Scoop, Chocolatey, WinGet, mise, asdf, Nix, the AUR, or the desktop app. The runner finds it even when it isn't on the runner's PATH (for example under the background service): it also checks your login shell's PATH, each installer's folder, and the global folders your package managers report, and uses the first copy that can run `opencode run --format json`. To point at a specific copy, set `PLIO_OPENCODE_BIN=/full/path/to/opencode`. OpenCode works with its free models out of the box; `plio login opencode` runs `opencode auth login` to add a provider. OpenCode has no sandbox the runner can use, so it takes host-access runs only.

After you sign in to an agent, a running runner notices within seconds; there's no need to restart it.

## Commands

| Command | What it does |
| --- | --- |
| `plio` | Open the interactive menu |
| `plio connect` | Connect this machine and start taking work |
| `plio start` | Start taking work in this terminal with the saved connection |
| `plio status` | Show the connection, the background service and which agents are ready |
| `plio agents` | List supported agents and whether each is ready here |
| `plio login <agent>` | Sign in to Claude Code, Codex, Gemini CLI or OpenCode |
| `plio doctor` | Diagnose agent installation, shell and sign-in |
| `plio service install` | Keep it running in the background and start it when you sign in |
| `plio service uninstall` | Stop the background service (the machine stays connected) |
| `plio disconnect` | Revoke this runner, remove its token and stop the background service |

Use `npx @plio/runner <command>` if you didn't install it globally.

## Running in the background

Once `@plio/runner` is installed globally, `plio connect` offers to keep it running in the background, so it takes work with the terminal closed and starts again when you sign in. To set it up later, run `plio service install`. It refuses under `npx`, whose cache gets cleared.

It uses a LaunchAgent on macOS (`si.plio.runner`), a systemd user service on Linux (`plio-runner.service`), and a hidden Startup-folder script on Windows (`plio-runner.vbs`), all without admin rights. On Linux it also asks `loginctl` to keep your user services running after you log out, and tells you the `sudo` command if that isn't allowed. The service passes only `PATH`, `LANG` and `PLIO_*` variables to the runner, never keys from your shell. Its log is `~/.plio/logs/runner.log`.

## Configuration

| Variable | Effect |
| --- | --- |
| `PLIO_API_URL` | The plio API to connect to (default `https://api.plio.si`) |
| `PLIO_HOME` | Where the runner keeps everything (default `~/.plio`); a second folder lets a second runner run beside the first |
| `PLIO_NO_BROWSER=1` | Don't open a browser during `connect` |
| `PLIO_NO_UPDATE_CHECK=1` | Don't ask the npm registry whether a newer runner is out (it asks at most once a day) |
| `PLIO_REPLY_MINUTES` | How long a run waits for a reply once the agent has answered (default 10) |
| `PLIO_CLAUDE_BIN`, `PLIO_CODEX_BIN`, `PLIO_GEMINI_BIN`, `PLIO_OPENCODE_BIN` | Use this executable for that agent |

What the runner keeps in `PLIO_HOME`:

| Path | What it is |
| --- | --- |
| `runner.json` | The runner's token (mode 0600) |
| `work/<runId>/` | Each run's folder: a git worktree, or an empty folder for runs without a repository |
| `repos/<owner>/<name>/` | One shared clone per GitHub repository that runs branch from |
| `logs/runner.log` | The background service's output |
| `bin/rg` | A ripgrep shim for Claude Code's sandbox, when needed |
| `runner.pid`, `recheck`, `update-check.json` | Small state files |

Run folders and clones are not deleted after a run. Remove them yourself when you don't need them.

## Updating

The runner tells you when a newer version is out. Update with `npm install --global @plio/runner@latest`, then start it again (`plio service install` restarts the background service). Under npx, run `npx @plio/runner@latest`.

## Uninstall

```sh
plio disconnect                  # revokes the runner on plio, deletes its token, removes the background service
npm uninstall --global @plio/runner
rm -rf ~/.plio                   # run folders, repository clones and logs
```

On Windows, remove `%USERPROFILE%\.plio` instead. If you used `git worktree` runs on a repository of your own, run `git worktree prune` in it afterwards.

## Windows

If PowerShell blocks npm scripts, use `npx.cmd` in place of `npx`. Claude Code on Windows needs Git for Windows. The runner resolves npm's `.cmd` shims itself, so it finds the npm-installed CLI even when another program of the same name is on PATH ([why](https://github.com/plio-labs/runner/blob/main/docs/decisions/0001-windows-codex-cli-resolution.md)).

## Security

Read [what the runner does](https://github.com/plio-labs/runner/blob/main/docs/what-the-runner-does.md) before you connect a machine you care about. To report a vulnerability, see [SECURITY.md](https://github.com/plio-labs/runner/blob/main/SECURITY.md); please don't open a public issue.

## Contributing

See [CONTRIBUTING.md](https://github.com/plio-labs/runner/blob/main/CONTRIBUTING.md) for setup, tests and how to add an agent adapter. Bugs and ideas go in [GitHub issues](https://github.com/plio-labs/runner/issues).

## License

[Apache-2.0](https://github.com/plio-labs/runner/blob/main/LICENSE). The plio service and web app are separate and not part of this repository.
