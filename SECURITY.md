# Security policy

The plio runner runs coding agents with the logins of the machine it's on, so we treat security reports about it as our highest priority.

## Reporting a vulnerability

Please **don't open a public issue**. Report privately through either channel:

- **GitHub:** [report a vulnerability](https://github.com/plio-labs/runner/security/advisories/new) (private vulnerability reporting).
- **Email:** security@plio.si

Please include:

- the runner version (`plio --version`) and your OS;
- the agent CLI and its version, if one is involved;
- what an attacker can do, and what they need first (for example: control of the plio service, a malicious repository, a prompt the agent reads);
- steps to reproduce, or a proof of concept.

We will acknowledge your report within 3 business days and keep you updated until it's resolved. We'll credit you in the advisory unless you'd rather we didn't.

## Supported versions

Security fixes go into the latest release. Update with `npm install --global @plio/runner@latest`, or run `npx @plio/runner@latest`. The runner tells you when a newer version is out.

## Scope

In scope:

- the runner and the protocol package in this repository;
- the published `@plio/runner` npm package, and whether it matches this source (each release is published with [npm provenance](https://docs.npmjs.com/generating-provenance-statements));
- anything that sends data off the machine that [what the runner does](docs/what-the-runner-does.md) says it doesn't, or that lets a run escape the isolation that document describes.

Report problems in the coding agents themselves (Claude Code, Codex, Gemini CLI, OpenCode) or in their sandboxes to their vendors. Report problems in the plio service or web app to security@plio.si too; they aren't in this repository, but we handle them the same way.

The [known gaps](docs/what-the-runner-does.md#known-gaps) section lists limits we already know about, such as the runner following the safety settings the plio service sends. A report that shows a new way to exploit one is welcome.

## Safe harbor

We won't pursue legal action against good-faith research that follows this policy: test only against machines and plio workspaces you own or are allowed to test, don't access other people's data, and give us reasonable time to fix an issue before you disclose it.
