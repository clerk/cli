---
"clerk": major
---

Define every command directly with Effect's CLI toolkit, and use its help and shell completion. Breaking changes:

- Help has a new layout: `DESCRIPTION`, `USAGE`, `FLAGS`, `GLOBAL FLAGS`, `SUBCOMMANDS` and `EXAMPLES` sections replace `Usage:`, `Options:` and `Commands:`. Flags are listed in declaration order, and a switch that defaults on is shown as `--x` with its `--no-x` form implied. `clerk help <command>` is gone: use `clerk <command> --help`.
- Shell completion is a static script generated from the command tree. Regenerate it (`clerk completion <shell>`) after upgrading. The hidden `clerk __complete` command is gone, and values that came from the CLI at completion time (`mcp install --client`, `migrate --source` and similar hints) are no longer completed. `clerk completion` with no shell is a usage error.
- A command has at most one alias: `clerk auth login` keeps `signin` (`signup` and `sign-in` are gone) and `clerk auth logout` keeps `signout` (`sign-out` is gone).
- A flag given twice is a usage error; the last value no longer wins. Flags that take several values (`--keys`, `--for`, `--android-fingerprint` and others) still repeat.
- A short flag's value is its own word: `-X POST`, not `-XPOST`. A value that starts with `-` must be attached with `=` (`--attempted=-v printed nothing`); as the next word it is read as a flag.
- A group's flags go after the group name and before or after the subcommand (`clerk users --app app_1 list` and `clerk users list --app app_1` both work), but a flag a subcommand does not take is a usage error. The duplicate copies of a parent's flag on its children are gone: `clerk impersonate revoke --open` is now a usage error.
- `clerk deploy run` is gone: run `clerk deploy`. Usage telemetry and `clerk feedback --command` record it as `deploy`. `clerk deploy status --domain` reports an unknown flag.
- `clerk mcp run` no longer passes its flags through: it still prints the removed-command error, but a flag after it is now a usage error.
- An invalid `--mode` value is a usage error raised before the command starts, so it sends no usage telemetry event.
- An explicit flag next to `--input-json` replaces the JSON key of the same name instead of being appended after it.
