---
description: Shell completion — how new commands and options get tab-completed
paths:
  - "packages/cli-core/src/commands/**"
  - "packages/cli-core/src/cli-program.ts"
  - "packages/cli-core/src/commands/completion/**"
alwaysApply: false
---

`clerk completion <shell>` prints the static script `effect/cli`'s `Completions.generate` builds from the whole command tree (`Completions.fromCommand(rootCommand)`), for bash, zsh, fish and PowerShell. The script never calls back into the CLI, so completion costs nothing at Tab time and knows only what the tree declares.

## When you add or change a command

Nothing extra: command names, aliases, flags, and the values of `Flag.Literals` / `Argument.Literals` are completed automatically. `Command.unlisted` commands and `Flag.withHidden` flags are left out, as they are from help.

- Fixed values that should also reject other input: `Flag.Literals` / `Argument.Literals`. A value outside them is a usage error (exit 2, the `usage_error` envelope in agent mode).
- Values the handler validates itself, or open-ended values (app IDs, file paths, live API data): `Flag.String`. The shell falls back to file completion or freeform input; there are no dynamic or hint-only completions.

The completion scripts are recorded in `src/test/surface/__snapshots__/completion.<shell>`, so a change to the tree shows up there; re-record per [command-registration.md](./command-registration.md).
