# Contributing

Thanks for helping. Bug reports, fixes, new agent adapters and better docs are all welcome. For anything large, open an issue first so we can agree on the approach before you write it.

**Security problems:** please follow [SECURITY.md](SECURITY.md) instead of opening an issue.

## Setup

You need Node.js 22.12 or newer, pnpm 10 (`corepack enable` gives you the version pinned in `package.json`) and Git.

```sh
pnpm install
pnpm build       # bundles packages/runner/dist/cli.js
pnpm typecheck
pnpm test
```

Run the CLI from source:

```sh
pnpm runner status
pnpm runner agents
pnpm runner doctor
```

Or link the built CLI so `plio` is on your PATH:

```sh
pnpm --filter @plio/runner build
cd packages/runner && npm link
plio status
```

To connect to a plio API other than `https://api.plio.si`, pass `--api` (or set `PLIO_API_URL`). Set `PLIO_HOME` to a scratch folder so your development runner doesn't share a token, run folders or background service with a runner you use for real work:

```sh
PLIO_HOME=/tmp/plio-dev pnpm runner connect --api http://localhost:8080
```

`pnpm dev` does that for you, the same in any shell (Git Bash, zsh, PowerShell): it keeps the runner in `~/.plio-dev` and, until it's connected, points it at `http://localhost:8080`. Set `PLIO_HOME` or pass `--api` to change either.

```sh
pnpm dev connect
pnpm dev status
pnpm dev start
```

## Layout

| Path | What's there |
| --- | --- |
| `packages/protocol` | `@plio/protocol`: zod schemas for every message between the runner and plio. Bundled into the runner, not published on its own. Documented in [docs/PROTOCOL.md](docs/PROTOCOL.md). |
| `packages/runner/src/cli.ts` | Commands: connect, start, status, agents, login, doctor, service, disconnect |
| `packages/runner/src/daemon.ts` | The outbound WebSocket: hello, heartbeats, reconnects, and the messages plio sends |
| `packages/runner/src/job.ts` | One run: workspace, adapter, limits, event numbering, redaction, buffering until acked |
| `packages/runner/src/workspace.ts` | Each run's folder: a git worktree, or an empty folder |
| `packages/runner/src/adapters/` | One adapter per coding agent CLI, plus a stream parser that turns its output into run events |
| `packages/runner/src/redact.ts` | Secret masking before anything is uploaded |
| `packages/runner/src/proposal.ts` | Pull request proposals read from the run's folder |
| `packages/runner/src/service.ts` | The background service for each OS |
| `packages/runner/test/` | vitest tests; `fixtures/` holds recorded agent output and a fake Claude Code |
| `packages/runner/README.md` | The README npmjs.com shows. Generated from `README.md` with absolute links by `pnpm readme` (and on every pack), so edit the root README instead. |

## Tests

Every change needs tests. Parsers are tested against recorded output in `test/fixtures`, so they run without the real CLIs. `test/fixtures/fake-claude.mjs` stands in for Claude Code in tests of limits and mid-run messages.

`test/trust.test.ts`, `test/machine-info.test.ts` and `test/sandbox-fail-closed.test.ts` back the claims in [docs/what-the-runner-does.md](docs/what-the-runner-does.md). If your change makes one of them fail, the runner no longer does what that document promises. Fix the code, or update the document and the test together in the same pull request and say why in its description. That includes:

- a new message from the runner, or a new field in machine info;
- reading directories, or files outside a run's folder;
- anything that opens a port;
- passing the GitHub token, or other credentials, anywhere new.

## Adding an agent adapter

Only add an agent whose CLI can run non-interactively and print structured output (JSON lines) that can be parsed into run events.

1. **Parser.** Write `src/adapters/<agent>-stream.ts`: a class that takes one line of output and returns run events, and knows when the run finished, with what usage. Keep it free of I/O, so it can be tested on recorded output. Read files only through `readInside()` from `src/paths.ts`.
2. **Adapter.** Write `src/adapters/<agent>.ts` implementing `RuntimeAdapter` from `src/adapters/types.ts`:
   - `detect()` reports the version, whether it's signed in, and its MCP servers. Run it from a neutral folder so one project's settings aren't mistaken for the machine's.
   - `run()` starts the CLI through `runAgentProcess()` in `src/adapters/process.ts`, which handles stopping, limits and crashes the same way for every agent.
   - Set `sandbox: 'native'` only if the CLI has a sandbox the runner turns on for every run that doesn't choose host access, **and** the run fails rather than continuing unsandboxed when it can't start. Otherwise use `'unsupported'`; such an agent then only takes host-access runs.
   - Shell commands stay off unless the job sets `allowCommands`. MCP servers stay off unless the job names them. The owner's own config, plugins, hooks and history stay out of the run where the CLI allows it.
   - Set `limits` truthfully: `spend` and `tokens` only if the CLI reports usage while it runs, so the runner can stop it early.
3. **Register** it in `src/adapters/index.ts`, and add install hints to `src/checkup.ts` and `src/doctor.ts`.
4. **Tests:** a parser test with a recorded fixture, and a test of the CLI arguments that shows the sandbox is on by default, shell and MCP servers are off unless allowed, and nothing from the job's `githubToken` appears (add it to the token test in `test/trust.test.ts`).
5. **Docs:** the agent tables in the README (then `pnpm readme`), and the isolation section of [docs/what-the-runner-does.md](docs/what-the-runner-does.md).

On Windows, resolve the CLI through `exec.ts`, never by spawning a bare name yourself; see [decision 0001](docs/decisions/0001-windows-codex-cli-resolution.md).

## Changing the protocol

The protocol is the contract with the plio service, and older runners keep running for a long time after a release. Follow the compatibility rules in [docs/PROTOCOL.md](docs/PROTOCOL.md): add optional fields rather than changing existing ones, and say in a comment what an older peer sends or does without the field.

## Known gaps worth working on

- `service install` has been checked on a real macOS machine; the systemd unit and the Windows Startup script are covered by unit tests only. Reports from Linux and Windows are very welcome.
- Run events are buffered in memory until plio acknowledges them, so a crash of the runner loses unsent events.
- Codex and Gemini CLI report usage only when a run ends, so token and spend limits can't stop them early.
- Run folders and repository clones are never cleaned up.

## Pull requests

- Keep each pull request to one change, with tests, and run `pnpm typecheck && pnpm test` before you push.
- Write commit messages in the [Conventional Commits](https://www.conventionalcommits.org/) style used in this repository (`feat:`, `fix:`, `docs:`, …).
- Don't reformat code you aren't changing.

## Releases

Maintainers release by publishing a GitHub release whose tag matches the version in `packages/runner/package.json` (for example `v0.2.0`). The release workflow tests, builds and publishes the package to npm with [provenance](https://docs.npmjs.com/generating-provenance-statements), so anyone can check that a published version was built from this repository at that tag. `publishConfig.provenance` is set, so a publish from a laptop fails instead of quietly shipping an unverifiable build.

## License

By contributing, you agree that your contributions are licensed under the [Apache License 2.0](LICENSE), as described in its section 5.
