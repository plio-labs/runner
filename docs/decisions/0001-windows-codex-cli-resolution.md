# Decision 0001: Resolve agent CLIs reliably on Windows

**Status:** Accepted
**Date:** 2026-11-04

## Context

A Windows machine can have several commands named `codex`. A common case is the npm-installed `@openai/codex` CLI (`codex.cmd` and `codex.ps1` in npm's global folder) next to a separate `codex.exe` bundled with an editor extension. PowerShell picks the npm `.ps1` shim first, but many machines block PowerShell scripts through the execution policy. A Node child process, meanwhile, can pick the editor's `.exe`. So the runner could detect one CLI and the person could be signed in to another, at a different version.

Windows shells also differ in `HOME`. Windows itself provides `USERPROFILE`; Git Bash exports `HOME` as a POSIX path such as `/c/Users/<name>`, which native Windows CLIs don't understand; some shells don't set `HOME` at all. Codex needs a home folder it can read to find its configuration and sign-in.

## Decision

On Windows, the runner searches `PATH` for `.cmd` and `.bat` shims before other extensions, and uses the same resolution for detection and for runs ([`exec.ts`](../../packages/runner/src/exec.ts)):

- A recognized npm shim is resolved to its JavaScript entry point and run with Node directly. That keeps arguments exact and avoids both `cmd.exe`'s 8K command-line limit and PowerShell's handling of flags such as Codex's `-c`.
- Other `.cmd` and `.bat` files run through `cmd.exe` with quoted arguments.
- If npm's global folder is missing from `PATH`, the runner also checks `%APPDATA%\npm`.
- Agent processes get `HOME` set from `USERPROFILE` when `HOME` is missing or is a Git Bash `/c/...` path.

`PLIO_CODEX_BIN` (and the matching variables for the other agents) still selects a specific executable when a machine needs it.

## Consequences

The npm-installed CLI is chosen consistently even when another `codex.exe` is on `PATH`, and Codex reads the person's Windows configuration without a hand-set `HOME`. The PowerShell execution policy is left alone, since the runner doesn't need `.ps1` shims. `plio doctor` shows the shell, the launcher it chose, each CLI's version and what its sign-in check reports, so a mismatch is visible.

If a PowerShell session still resolves an older runner or Codex, pin the npm shims for that session:

```powershell
$env:PLIO_CODEX_BIN = Join-Path $env:APPDATA 'npm\codex.cmd'
& (Join-Path $env:APPDATA 'npm\plio.cmd') status
```

## Verification

Checked on a Windows machine with `@openai/codex` installed globally through npm, PowerShell script execution disabled, and an editor-bundled `codex.exe` at an older version on `PATH`. Before the change, the runner detected the editor's `codex.exe`. After it, `plio status` and `plio doctor` reported the npm CLI's version and sign-in from PowerShell, and from Git Bash with a POSIX-style `HOME`.
