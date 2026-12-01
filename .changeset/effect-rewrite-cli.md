---
"clerk": major
---

Rebuild command parsing and interactive prompts on Effect's CLI toolkit, with these breaking changes:

- A malformed command line (unknown flag or subcommand, missing value, value outside the allowed choices) now exits 2 with a usage error, printed as the `usage_error` JSON envelope in agent mode, instead of exiting 1 with plain text. The error messages are worded differently.
- `-h` or `--help` anywhere before `--` prints help for the most specific command named, even after `--version` or where an option's value was expected. A value that starts with `-v` (`-d "-v …"`) now reaches its option instead of printing the version, and an `--input-json` value always reaches its option, whatever it looks like. `clerk -hv` prints help, and `clerk help mcp run` fails with the removed-command error, as `clerk mcp run` does.
- `--keys` (`clerk config pull`, `clerk config schema`), `--for` (`clerk enable billing`, `clerk disable billing`) and `--android-fingerprint` (`clerk init`, `clerk doctor`) take one value per flag: repeat the flag or separate values with commas. `--keys a b` no longer works.
- Command groups no longer have a `help` subcommand (`clerk migrate help`). Use `clerk help <command>` or `--help`.
- Prompts look and respond differently: confirm takes y or n, multi-select adds select-all and invert rows, and an invalid answer is corrected in place.
- Pressing Ctrl-C while a spinner is running now exits 130 instead of 0, so scripts see the interruption.
