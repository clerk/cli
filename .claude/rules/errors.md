---
description: Error handling conventions — tagged errors in Effect programs, the Failure the handler renders, and the classes startup code throws
paths:
  - "packages/cli-core/src/commands/**"
  - "packages/cli-core/src/lib/**"
  - "packages/cli-core/src/startup/**"
  - "packages/cli-core/src/cli-program.ts"
alwaysApply: false
---

Commands fail; they never print an error and exit. The global handler (`runProgram` and `reportError` in `src/cli-program.ts`) renders the failure, picks the exit code, and reports it to telemetry (`telemetryResultForError` in `src/startup/telemetry.ts`). **Never call `console.error` + `process.exit` directly in commands.**

## Effect programs — tagged errors

Every command runs on Effect, and its program fails with the `Schema.TaggedError` classes in `src/lib/errors.ts` (`UsageError`, `NotLinkedError`, `PlapiRequestError`, `AuthRequiredError`, …), so each function's signature lists what it can produce:

```ts
import { NotLinkedError, UsageError } from "../../lib/errors.ts";

const program = Effect.fn("cmd.sub")(function* (options: Options) {
  if (!options.app && !linked) {
    return yield* new NotLinkedError({ message: "No Clerk project linked. Run `clerk link`." });
  }
  if (options.instance && keyless) {
    return yield* new UsageError({ message: "--instance is not supported here." });
  }
  // …
});
```

A cancelled or declined prompt fails with the tagged `UserAbortError`, which the handler exits on quietly (exit 0):

```ts
const proceed = Effect.gen(function* () {
  const ok = yield* (yield* Prompts).confirm({ message: "Proceed?" });
  if (!ok) return yield* new UserAbortError();
});
```

A declined or cancelled `Prompts.confirm` fails with `UserAbortError` itself. A cancelled `Prompts.select`, `Prompts.search`, `Prompts.text`, or `Prompts.password` fails the same way. In agent mode every prompt, `confirm` and `editor` included, fails without rendering: with `NoInteractiveTerminalError` (`NO_INTERACTIVE_TERMINAL`), or, when the call names the flag that answers it, with a `UsageError` (exit 2) saying to pass that flag. A flag with a value answers the prompt without asking, in either mode, after passing the prompt's `validate` (a rejected value is a `UsageError`, `Invalid value for --name: <validate's message>`):

```ts
const chosen =
  yield *
  prompts.search({
    message: "Which framework?",
    source,
    answeredBy: { flag: "--framework", value: Option.fromNullishOr(options.framework) },
  }); // agent mode without it: `Cannot prompt in agent mode: "Which framework?". Pass --framework.`
```

A flag whose rejected value needs its own error passes `invalid`, which builds that error from validate's message; its type joins the prompt's error channel. The native starters' `--name`, `--bundle-id`, `--team-id`, and `--android-package` fail this way with `starterInputRequired(…, field)`, so `--json` still reports them as `input-required`:

```ts
answeredBy: {
  flag: "--bundle-id",
  value: Option.fromNullishOr(flag),
  invalid: (problem) => starterInputRequired(`Invalid --bundle-id "${flag}": ${problem}`, "bundleId"),
},
```

A confirm that `--yes` skips takes `answeredBy: answeredByYes(answered)` from `lib/prompts.ts`. Where agent mode proceeds without `--yes`, `answered` includes it (`options.yes || isAgent`), so the confirm is answered rather than failing.

Attach a human-readable prefix to API failures with `withApiContext` (PLAPI) or `withBapiContext` (BAPI) from `lib/errors.ts`; the handler prints it before the API's own message:

```ts
const apps = plapi.listApplications.pipe(withApiContext("Failed to fetch applications"));
```

A helper shared by Effect callers fails with a tagged error too, rather than throwing for the caller to catch (`resolveInstanceId` in `lib/app-context.ts`, `decodePublishableKey` in `lib/fapi.ts`, `validateKeyPrefix` in `lib/plapi.ts`).

## Adding a tagged error

Add the class to `lib/errors.ts`, add it to the `EffectCliError` union, and add its `fromTagged` case, all together. `runCliEffect` only accepts programs whose errors are in `CliFailure` (that union plus `HttpClientError`), so a missing union entry is a type error, and `fromTagged`'s exhaustive `switch` makes a missing case one too. The case picks the user-visible message, the `ERROR_CODE`, the exit code, and any `docsUrl`/`examples`.

## What the handler reads — `Failure`

`runCliEffect` maps every failure through `toFailure` (`lib/errors.ts`) into a `Failure` (`src/startup/failure.ts`) and rejects with a `CommandFailure` carrying it. A `Failure` is plain data: `abort`, `cli` (message, code, exit code, docs URL, examples), `api` (a Clerk API error response with its parsed body, context, and the URL verbose mode shows), or `unexpected`. The handler and telemetry render and classify that data, never the tagged classes, because they run at startup: `cli-program.ts` and `telemetry.ts` load before any command, and `cli-program.subprocess.test.ts` fails if startup loads `effect` or a module outside the startup boundary (see [command-registration.md](./command-registration.md)). `startup/failure.ts` must therefore stay free of Effect imports.

`failure-report.test.ts` pins what the handler prints (human, verbose, agent JSON), the exit code, and the telemetry result for every tagged error, against the recording in `failure-report.expected.json`. A new tagged error gets a fixture in `src/test/lib/failure-fixtures.ts`; re-record with `CLERK_RECORD_FAILURE_REPORT=1` only for an intended user-visible change.

Effect code reads the tagged errors directly: `error instanceof PlapiRequestError && error.status === 404`, `parseApiBody(error.status, error.body).meta`. For the message the handler would print, use `failureMessage`; for "were the credentials missing or refused", use `isAuthFailure`:

```ts
const debugFailure = (error: CliFailure) =>
  log.debug(`whoami: key pairing check failed (${failureMessage(error)})`);
```

## Startup code — `CliError` and `UserAbortError`

Code that runs before an Effect program, and so must not load Effect, throws the two `startup/errors.ts` classes, `CliError` and `UserAbortError`, which the handler reads through `failureOfThrown` in `startup/failure.ts`: Commander option parsers (`startup/option-parsers.ts`), the `preAction` hook in `cli-program.ts`, `--input-json` expansion (`startup/input-json.ts`), experiment gating (`startup/experimental.ts`), the post-command update check (`startup/update-check.ts`), and the clack/listage prompt renderers under `Prompts` (`startup/prompts.ts`, `startup/listage.ts`), whose cancel `Prompts` turns into the tagged `UserAbortError`.

```ts
import { throwUsageError } from "./errors.ts";

if (!Number.isInteger(parsed)) {
  throwUsageError(`Invalid ${flag} value "${value}". Must be an integer.`); // exit 2
}
```

`throwUsageError` exits with `EXIT_CODE.USAGE` (2) and `USAGE_ERROR` unless given a code; `throwUserAbort()` exits cleanly with no output; `new CliError(message, { code, docsUrl, examples })` covers the rest, and a Clerk `docsUrl` gains `.md` in agent mode.

## Auth flow errors

The auth flow's tagged errors and the failure each reports:

| Tagged error        | Reasons                                                             | Failure                                                                                                                                      |
| ------------------- | ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `UserAbortError`    | none                                                                | `abort`, which the global handler exits on quietly                                                                                           |
| `AuthCallbackError` | `Timeout`, `Denied`, `StateMismatch`, `MissingCode`, `ListenFailed` | `cli` with `AUTH_TIMEOUT`, `OAUTH_PROVIDER_ERROR`, `OAUTH_STATE_MISMATCH`, `OAUTH_NO_CODE`, or `CALLBACK_BIND_FAILED`, and the text for each |
| `UserInfoError`     | `Refused { status, body }`, `Failed { cause }`                      | `Refused` is an `api` failure with the context "Failed to fetch user info"; `Failed` reports its cause                                       |

Related: [command-registration.md](./command-registration.md) (why handlers load lazily), [interrupts.md](./interrupts.md) (Ctrl-C exit codes).
