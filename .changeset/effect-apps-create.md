---
"clerk": minor
---

Check Platform API responses, write the config file atomically, add the user ID to `clerk whoami --json`, name an account without an email by its user ID, and give clearer errors for unreadable files and prompts in agent mode.

- A Platform API response whose fields have the wrong type now stops the command with an "unexpected response from the Platform API" error (`plapi_unexpected_response`) that names the field, instead of being used as is. Fields the API marks optional, such as an instance's publishable key, may still be missing.
- When an instance has no publishable key, `clerk env pull` leaves `CLERK_PUBLISHABLE_KEY` out and warns, instead of writing `undefined`, and `clerk api --fapi` and native `clerk init` report a malformed key instead of an unexpected error.
- Writes to the CLI config file are now atomic, so a command running at the same time never reads a half-written file. A symlinked config file keeps its link and its file permissions.
- Because the config file is now replaced rather than rewritten in place, its folder must be writable, and a hard-linked config file is replaced by a separate copy.
- An input file that exists but can't be read (`clerk config patch --file`, `clerk config put --file`, `clerk users create`, `clerk api`, `clerk webhooks verify`) now reports the `file_not_found` error code and names the file, instead of an unexpected error.
- When your account has no email address, `clerk auth login`, `clerk whoami`, `clerk doctor` and the `clerk impersonate` actor name it by its user ID instead of printing `undefined`.
- For such an account, `clerk impersonate` stamps new sessions `cli:<user id>` instead of `cli:undefined`, so `clerk impersonate revoke` doesn't find sessions an earlier version stamped `cli:undefined`.
- In agent mode, no prompt ever waits for input. A prompt fails at once, and when a flag can answer it, the usage error names that flag.
- A flag that answers a prompt is now checked the same way a typed answer is: `clerk init --starter --name ""` reports a usage error instead of saying the directory already exists.
- `clerk whoami --json` now includes `userId`, the signed-in account's user ID, or `null` for an accountless application.
- When Clerk creates the accountless application for `clerk init --accountless` but sends back no publishable key or no secret key, `clerk init` now stops with the `keyless_app_incomplete` error (exit 1), names the missing key, and writes no keys to your env file, instead of writing `undefined` ones. A response with both keys but no claim link still writes them, then warns.
- `clerk api --platform --dry-run` no longer requires you to be signed in.
- `clerk mcp install` and `clerk mcp uninstall` now report the `mcp_client_cli_failed` error code when an MCP client's CLI can't be started, instead of an unexpected error.
- `clerk migrate export auth0` now treats an empty `AUTH0_DOMAIN`, `AUTH0_CLIENT_ID` or `AUTH0_CLIENT_SECRET` as unset and asks for it, instead of sending a blank credential to Auth0.
- `clerk migrate` now reports a CSV file it can't parse the same way as an unreadable JSON file, naming the file, instead of as an unexpected error.
- SIGTERM and SIGHUP are now handled like Ctrl-C: the CLI stops the processes it started, such as a package install or your editor, and exits 143 or 129.
- When the editor can't be run, the command now fails with the `editor_failed` error code and says to set `VISUAL` or `EDITOR`, instead of an unexpected error.
- Rate limits that outlast every retry, an unreachable webhook relay, a Backend API timeout, and `migrate` and `agents mcp` failures without a specific code now report `rate_limited`, `relay_unreachable`, `bapi_timeout`, `migrate_failed`, and `agents_mcp_failed`, so agent mode always prints its JSON error.
- An empty `--name`, `--bundle-id`, `--team-id`, or `--android-package` is now reported as invalid, instead of being ignored.
- A blank environment variable is now read as unset.
