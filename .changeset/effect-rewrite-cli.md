---
"clerk": major
---

Rebuild the CLI on Effect's CLI toolkit: every command is defined with it, and it parses the command line and renders help, prompts and shell completion. Breaking changes:

- A malformed command line (unknown flag or subcommand, missing value, value outside the allowed choices) now exits 2 with a usage error, printed as the `usage_error` JSON envelope in agent mode, instead of exiting 1 with plain text. The error messages are worded differently.
- Help has a new layout: `DESCRIPTION`, `USAGE`, `FLAGS`, `GLOBAL FLAGS`, `SUBCOMMANDS` and `EXAMPLES` sections replace `Usage:`, `Options:` and `Commands:`. Flags are listed in declaration order, and a switch that defaults on is shown as `--x` with its `--no-x` form implied.
- `clerk help <command>` and the `help` subcommand of command groups (`clerk migrate help`) are gone: use `clerk <command> --help`.
- `-h` or `--help` anywhere before `--` prints help for the most specific command named, even after `--version` or where a flag's value was expected. `clerk -hv` prints help.
- Shell completion is a static script generated from the command tree. Regenerate it (`clerk completion <shell>`) after upgrading. The hidden `clerk __complete` command is gone, and values that came from the CLI at completion time (`mcp install --client`, `migrate --source` and similar hints) are no longer completed. `clerk completion` with no shell is a usage error.
- A command has at most one alias: `clerk auth login` keeps `signin` (`signup` and `sign-in` are gone) and `clerk auth logout` keeps `signout` (`sign-out` is gone).
- `--keys` (`clerk config pull`, `clerk config schema`), `--for` (`clerk enable billing`, `clerk disable billing`) and `--android-fingerprint` (`clerk init`, `clerk doctor`) take one value per flag: repeat the flag or separate values with commas. `--keys a b` no longer works.
- Any other flag given twice is a usage error; the last value no longer wins. This includes `--help` and `-h` (`clerk --help --help`) and `--version` written with a value (`--version=true --version=true`); a bare `clerk --version --version` still prints the version (with any other word on the line, such as `--mode agent`, it is a usage error).
- `--help` and `--version` answer whatever form they are written in: `--no-help`, `--help=false`, `--no-version` and `--version=false` print help or the version and exit 0, instead of failing as unknown options.
- `clerk open help` no longer prints help: `help` is read as a dashboard subpath. Use `clerk open --help`.
- A `clerk feedback --outcome` outside the allowed values (an empty or space-padded one included) is rejected while parsing: the usage error is worded differently, carries no examples, and sends no usage telemetry event.
- A short flag's value is its own word: `-X POST`, not `-XPOST`. A value that starts with `-` must be attached with `=` (`--attempted=-v printed nothing`); as the next word it is read as a flag, except a negative number (`--limit -5`). An `--input-json` value always reaches its flag, whatever it looks like.
- A group's flags go after the group name and before or after the subcommand (`clerk users --app app_1 list` and `clerk users list --app app_1` both work), but a flag a subcommand does not take is a usage error. The duplicate copies of a parent's flag on its children are gone: `clerk impersonate revoke --open` is now a usage error.
- `clerk deploy run` is gone: run `clerk deploy`, which usage telemetry still records as `deploy run`. `clerk deploy status --domain` reports an unknown flag.
- `--=<value>` (a flag with no name) is read as an argument: a usage error where the command takes none, and the endpoint where one is expected (`clerk api --=users`).
- `clerk mcp run` no longer passes its flags through: it still prints the removed-command error, but a flag after it is now a usage error.
- An invalid `--mode` value is a usage error raised before the command starts, so it sends no usage telemetry event.
- An explicit flag next to `--input-json` replaces the JSON key of the same name instead of being appended after it.
- Prompts look and respond differently: confirm takes y or n, multi-select adds select-all and invert rows, and an invalid answer is corrected in place.
- Pressing Ctrl-C while a spinner is running now exits 130 instead of 0, so scripts see the interruption.
