---
description: Command registration conventions — every command group exports a command spec from its index.ts, listed in COMMANDS
paths:
  - "packages/cli-core/src/cli.ts"
  - "packages/cli-core/src/cli-program.ts"
  - "packages/cli-core/src/commands/*/index.ts"
  - "packages/cli-core/src/startup/**"
  - "packages/cli-core/src/lib/command-parser.ts"
  - "packages/cli-core/src/test/surface/**"
  - "packages/cli-core/src/startup-boundary.test.ts"
  - "packages/cli-core/src/test/lib/startup-boundary.ts"
alwaysApply: false
---

Every command group is described by a **command spec**, plain data exported from the group's `index.ts`, never built inline in `createProgram()`. Specs are parsed and dispatched by `effect/cli`, loaded only once a command line is parsed.

## The pattern

1. Each command group exports `<name>Command`, built with `command(name, { … })` from `packages/cli-core/src/startup/command-spec.ts`: its description, arguments, options, examples, subcommands, and an `action` that loads and calls the handler.
2. `cli-program.ts` imports the spec and adds it to the `COMMANDS` array. `createProgram()` returns the root spec: the global options, `COMMANDS`, and `clerk help`.

**Do not** build a command tree inline inside `createProgram()`. A new group gets its own `index.ts` spec, appended to `COMMANDS`.

## `index.ts` shape

```ts
import { argument, command, option } from "../../startup/command-spec.ts";

export const appsCommand = command("apps", {
  description: "Manage your Clerk applications",
  subcommands: [
    command("list", {
      description: "List your Clerk applications",
      options: { json: option("--json", "Output as JSON") },
      examples: [{ command: "clerk apps list", description: "List all applications" }],
      action: async (_args, options) => {
        // Loaded on demand so other commands don't pay Effect's startup cost.
        const { list } = await import("./list.ts");
        await list(options);
      },
    }),
    command("create", {
      description: "Create a new application",
      arguments: { name: argument("<name>", "Application name") },
      action: async ({ name }, options) => {
        const { create } = await import("./create.ts");
        await create(name, options);
      },
    }),
  ],
});
```

- `option(flags, description, config?)` takes Commander-style flags (`"-o, --output <path>"`, `"--json"`, `"--no-browser"`); the option's key in `options` is the name the action reads. `config` sets `choices`, `default`, `hidden`. `repeatableOption` collects every occurrence into an array (`--type a --type b`); `parsedOption(flags, description, parse)` validates and converts the value with a parser from `startup/option-parsers.ts`. A flag takes one value per occurrence: there are no variadic options.
- Declaring `--x` and `--no-x` on the same command gives one tri-state value under `--x`'s key: `true`, `false`, or `undefined` when neither is passed.
- `argument("<name>")` is required, `"[name]"` optional, `"[names...]"` takes the rest of the positionals.
- `aliases`, `hidden`, `defaultSubcommand` (the subcommand a bare group runs), `passThrough` (accepts flags and arguments it doesn't declare), `summary` (the one-liner `clerk --help` shows) and `helpText` (appended to `--help`) cover the rest.
- An action receives `(args, options, context)`: `context.path` is the command path and `context.options` the merged options of the command, every group above it, and the globals. A `before(context)` on a spec runs ahead of every action at or below it.
- Keep handler _logic_ in sibling files (`list.ts`, `create.ts`, …); `index.ts` is the spec only. A type-only import from a handler file is fine for typing an action's options, because it is erased.

## Parsing

`runProgram` in `cli-program.ts` runs `expandInputJson`, then `prepareArgv` (`startup/argv.ts`: canonical aliases, the default subcommand, `--` after a pass-through command, last-wins for a repeated flag, and the telemetry flag names), then `parseAndRun` from `lib/command-parser.ts`, which builds the `effect/cli` tree from the specs and runs the action. The outcome comes back as data: help (rendered by `startup/help-format.ts`), the version, a bare group (its help on stderr, exit 1), a usage error (exit 2, the `usage_error` envelope in agent mode), or the action's failure for the global handler. The startup work around each action (telemetry, `--verbose`, `--mode`, the environment and its banner; the update notice after) is `actionHooks` in `cli-program.ts`.

## Handlers load lazily

Every command runs `createProgram()`, so whatever a spec imports statically loads before even `clerk --version` can answer. Every handler runs on Effect, and Effect's modules add about 12 ms to that, so a handler is always loaded with a dynamic `import()` inside its action, never imported at the top of `index.ts`. What `index.ts` may import statically is what the spec itself needs: `startup/command-spec.ts`, option parsers (`startup/option-parsers.ts`), and the constants that feed `choices` (`FRAMEWORK_NAMES` in `startup/framework.ts`, `KEYLESS_TEMPLATES` in `startup/keyless.ts`, `PACKAGE_MANAGERS` in `startup/package-manager.ts`).

The handler's promise adapter (`list(options)` above) is the only thing an action calls: it runs the command's Effect program with `runCliEffect(program, MainLayer)`. One command reusing another calls the other's program, not its adapter, since it is already on Effect (autoclaim runs `envPullProgram`; `link` runs the login program; `init` and `doctor --fix` run the login, link, and env pull programs; `migrate import` runs the login and link programs).

## The startup boundary

The code that runs before an action is the startup boundary, declared in `src/test/lib/startup-boundary.ts`:

- `src/startup/`, the Effect-free modules `cli-program.ts` loads: the spec DSL, `argv.ts` and the help formatter, the global error handler and the `startup/failure.ts` data it reads, `startup/telemetry.ts` and its `loggedFetch` send, the post-command `startup/update-check.ts` notice, `startup/config.ts` and `startup/environment.ts` for the action hooks, and `startup/input-json.ts`
- the entry points `cli.ts` (with its `__complete` fast path) and `cli-program.ts`
- each `commands/<name>/index.ts` spec
- `REGISTRATION_HELPERS`, the few command-local files a spec needs to build its options (the completion scripts, the MCP client table, the migrate sources)

Two tests hold it closed:

- `startup-boundary.test.ts` scans the static imports of every module inside the boundary and fails on one that resolves outside it, or that names `effect` or an `@effect/*` package. A dynamic `import()` and an `import type` are allowed.
- `cli-program.subprocess.test.ts` runs `createProgram()`, the `__complete` path, `--version` and `--help` in child processes and fails if any module outside the boundary, or any `effect` / `@effect/*` module, has loaded.

Because `commands/<name>/index.ts` is inside the boundary by name, never use `index.ts` for a command's handler module: name it after the command (`orgs/orgs.ts`, not `orgs/index.ts`). When a spec genuinely needs another Effect-free file, add it to `REGISTRATION_HELPERS`; anything a handler shares with startup belongs in `startup/`. Effect services live in `lib/`, and several share a base name with a `startup/` module (`lib/log.ts` is the `Log` service, `startup/log.ts` the plain `log`), so a spec importing `../../lib/log.ts` fails the boundary check. See [errors.md](./errors.md) for how a tagged failure reaches the handler as plain data.

## The surface fixture

`src/test/surface/surface.json` records the CLI's surface (commands, flags, completions, parse-error exits) as it was under Commander. `surface.test.ts`, `surface.subprocess.test.ts` and `spec-surface.test.ts` diff the live surface against it; every difference must be listed, with the reason, in `breaking-changes.json`. Never re-record `surface.json`; `record.ts <out.json>` writes the live surface elsewhere for comparison.

The tree diff doesn't see how a line is parsed. `argv-corpus.subprocess.test.ts` runs the command lines in `argv-corpus.ts` and diffs exit code and error code against `argv-corpus.json`, recorded from the Commander build; list an intended difference, with its reason, in the test's `CHANGED` table. After adding a line to the corpus, re-record with `record-argv-corpus.ts <commander-binary>`, which only accepts a binary built from commit `d22a4ce0`.

## Groups with shared options and subcommands

A group's own `options` are shared with its subcommands: they parse before or after the subcommand, and the subcommand's action reads them from `context.options`. A group that needs shared setup (e.g. auth) puts it in the group's `before`. See `commands/users/index.ts` for a group with its own action, shared options and subcommands; auth-free groups like `commands/webhooks/index.ts` (`token`, `listen`, `verify`) need no `before`.

Related: [commands.md](./commands.md) (per-command directory + README + agent-mode rules) and [completion.md](./completion.md) (keep `choices` / `__complete.ts` in sync when adding commands or options).
