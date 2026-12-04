---
description: Debug logging conventions — when to add a debug log, format, and the ClerkHttpClient that logs every request
paths:
  - "packages/cli-core/src/**/*.ts"
alwaysApply: false
---

The debug log is the CLI's `--verbose` channel: `Log.debug` from `src/lib/log.ts` in Effect code, `log.debug()` from `src/startup/log.ts` in the Effect-free startup code. It exists for one job: give a Clerk engineer (or an AI agent helping them) enough context to diagnose a failed command by re-running it with `--verbose`. Well-placed debug logs make the difference between "Failed to list applications (500)" and a complete trail from config file → environment resolution → credential source → request URL → response body.

## When to add a debug log

Instrument **boundaries** where information crosses in or out of the CLI's process:

- **HTTP requests** — URL, method, status, response body on error
- **File I/O** — the path being read, written, or checked
- **External tool execution** — the command, exit code, and output on failure
- **Decisions with multiple sources** — env var vs. config file vs. hardcoded default (which won?)
- **Cache read/write state transitions** — hit/miss, stale, refreshed

Skip: pure in-memory computation, loop internals, prompt rendering, anything a caller can deduce from the logged inputs/outputs.

## Format

```ts
Log.use((log) => log.debug(`<namespace>: <message>`)); // Effect code
log.debug(`<namespace>: <message>`); // Effect-free startup code
```

- `<namespace>` — tag the subsystem. Existing tags: `plapi`, `bapi`, `oauth`, `update-check`, `credentials`, `config`, `env`, `auth-server`, `git`, `autolink`, `framework`, `runners`, `mcp`. Add new ones sparingly.
- `<message>` — one line. Put the primary identifier (URL, path, commit) inline, not on a separate line.

Examples:

```ts
log.debug(`plapi: GET ${url}`);
log.debug(`plapi: ${response.status} GET ${url} — ${body}`);
log.debug(`credentials: found token in keyring (account=${account})`);
log.debug(`git: toplevel=${toplevel}, remote=${remote}`);
log.debug(`framework: detected "next" via dependency in package.json`);
```

Do not use `log.withTag()` for debug output. `withTag()` produces `[tag] msg` brackets which visually compete with the dim styling of debug lines. Reserve `withTag()` for `info`/`warn`/`error` output in complex flows where scoped context helps humans scan the stream.

## HTTP calls go through `ClerkHttpClient`

Every outbound request is made with a client from `ClerkHttpClient` in `src/lib/fetch.ts`. `client(tag)` sets the CLI's User-Agent and emits the `tag: METHOD url` line before the request and the `tag: status METHOD url — body` line on a non-ok response, so the caller keeps only error construction and body parsing:

```ts
import { ClerkHttpClient, isOkStatus } from "./fetch.ts";

const get = Effect.fn("Plapi.get")(function* (url: string) {
  const client = (yield* ClerkHttpClient).client("plapi");
  const response = yield* client.execute(HttpClientRequest.get(url));
  const text = yield* response.text;
  if (!isOkStatus(response)) {
    return yield* new PlapiRequestError({ status: response.status, body: text, url });
  }
  return JSON.parse(text) as unknown;
});
```

The typed Platform and Backend API calls run `@distilled.cloud/clerk` operations through `runOperation` in `src/lib/distilled.ts`, which hands the SDK the same tagged client (`plapi` or `bapi`), so they log the same two lines. `runOperation` turns the SDK's retries off, keeps the response as the API sent it, and undoes what the SDK adds on its own (trace headers, its own redirect following); `Plapi` and `Bapi.run`/`runText` supply credentials from the CLI's own sources. Add a call by passing the SDK operation to them rather than building the path yourself.

**Never use a bare `HttpClient` or `fetch()` in library code**, and don't log the request again in the caller. Tests are exempt. If a client has many call sites with the same auth + error pattern, give it a service with a local `send` wrapper (as `Plapi`, `Bapi`, and `Fapi` do) rather than repeating the pattern.

The one exception is `loggedFetch` in `src/startup/fetch.ts`, which logs the same two lines for the code that must not load Effect: the telemetry send and the post-command update check (see [command-registration.md](./command-registration.md)). Don't add other callers.

## Noise control

Debug logs only fire with `--verbose`, but when the user opts in they should be **useful**, not spammy. If a line would fire more than ~5 times per command invocation with identical content, either:

1. **Cache the underlying call** so the log fires once. See `startup/git.ts` `getGitRepoInfo()` (module-level cache).
2. **Gate behind a module-level `let xLogged = false`** flag that flips on first emit. See `startup/environment.ts` `profilesSourceLogged`.

Per-request logs (each HTTP call, each credential lookup) are fine as-is — they're diagnostic even when identical, because timing between them matters.

## One log per event

When a call is already logged inside `ClerkHttpClient` (or any other primitive), don't log it again in the caller. Callers add context the primitive doesn't have — e.g. which retry attempt, which config source, which environment resolution branch — not duplicate what was already emitted.

## When to emit more than debug

If a code path is silently taking a non-obvious fallback that would confuse users (e.g. "saved environment not available, falling back to production"), emit `log.warn()` too — not just `log.debug()`. Users shouldn't need `--verbose` to learn that their configured state was ignored.
