---
description: Command registration conventions — every command group defines an effect/cli Command in its index.ts, listed in COMMANDS
paths:
  - "packages/cli-core/src/cli.ts"
  - "packages/cli-core/src/cli-program.ts"
  - "packages/cli-core/src/commands/*/index.ts"
  - "packages/cli-core/src/lib/command.ts"
  - "packages/cli-core/src/startup/**"
  - "packages/cli-core/src/test/surface/**"
  - "packages/cli-core/src/startup-boundary.test.ts"
  - "packages/cli-core/src/test/lib/startup-boundary.ts"
alwaysApply: false
---

Commands are `effect/cli` commands. Every command group builds its `Command` in its own `commands/<name>/index.ts` with `Command.make`, `Flag`, `Argument` and `Command.withSubcommands`, never inline in `cli-program.ts`.

## The pattern

1. Each command group exports `<name>Command` from its `index.ts`.
2. `cli-program.ts` imports it and adds it to `COMMANDS`. `rootCommand` is `clerk` with `COMMANDS` as subcommands and the global flags from `lib/command.ts` (`--input-json`, `--mode`, `--verbose`).

## `index.ts` shape

```ts
import { Argument, Command } from "effect/cli";
import { action, switchFlag } from "../../lib/command.ts";

const json = switchFlag("json", "Output as JSON");

const list = Command.make(
  "list",
  { json },
  action("apps list", async (input) => (await import("./list.ts")).list(input)),
).pipe(
  Command.withDescription("List your Clerk applications"),
  Command.withExamples([{ command: "clerk apps list", description: "List all applications" }]),
);

const create = Command.make(
  "create",
  { name: Argument.String("name").pipe(Argument.withDescription("Application name")), json },
  action("apps create", async ({ name, ...options }) =>
    (await import("./create.ts")).create(name, options),
  ),
).pipe(Command.withDescription("Create a new Clerk application"));

export const appsCommand = Command.make("apps").pipe(
  Command.withDescription("Manage your Clerk applications"),
  Command.withSubcommands([list, create]),
);
```

- The keys of a command's config are the keys its handler's options object reads; flag names are kebab-case (`Flag.String("dry-run")` under the key `dryRun`).
- `lib/command.ts` has the shapes the CLI spells often: `booleanFlag` (every boolean flag: a `Flag.Boolean` that never takes the next word as its value, so `--json true` is the switch and an argument; use it instead of `Flag.Boolean`), `switchFlag` (`true` when given, `undefined` when not; a boolean flag without a default is a required flag), `stringFlag` and `optional` (`undefined` when absent), `repeatedFlag` (`--tag a --tag b`), `integerFlag` (range-checked), `idFlag` and `idArgument` (an ID that goes in a request path, such as `--app`: `.` and `..` are usage errors), `optionalArgument`, `restArguments`. Choices are `Flag.Literals` / `Argument.Literals`: a value outside them is a usage error and shell completion offers them.
- A negated switch is `booleanFlag("browser").pipe(Flag.withDefault(true))`; `--no-browser` comes with every boolean flag. A tri-state switch is `optional(booleanFlag(...))`.
- `Command.withAlias` (one alias), `Command.unlisted` (hidden from help and completion), `Command.withShortDescription` (the one-liner the parent's help lists), `Command.withExamples`, and `Command.annotate(HelpText, text)` (free text after the help screen) cover the rest.
- Keep handler _logic_ in sibling files (`list.ts`, `create.ts`, …); `index.ts` is the command definition only. Never name a handler module `index.ts`.

## Handlers

`action(path, run)` is every command's handler. `path` is the command path below `clerk` (`"users list"`), which telemetry records. Around `run` it does the startup work: telemetry with the flags the line set (`flagsSet`), `--verbose` and `--mode`, the active environment and its banner; after it, the update notice (except for `doctor` and `update`, which check themselves). `run` loads the handler module with a dynamic `import()`, so a command only loads its own code, and calls its promise adapter, which runs the command's Effect program with `runCliEffect(program, MainLayer)`. One command reusing another calls the other's program, not its adapter (autoclaim runs `envPullProgram`; `link` runs the login program; `init` and `doctor --fix` run the login, link, and env pull programs; `migrate import` runs the login and link programs).

A group whose flags apply to every subcommand declares them with `Command.withSharedFlags` on a base command, and its subcommands use `actionWith(path, base, run)`, which hands `run` the shared flags merged into the subcommand's input. A subcommand must not redeclare a shared flag (`effect/cli` throws `DuplicateOption`). `commands/users/index.ts` is the example: a group with its own handler, shared targeting flags and subcommands.

A group with its own handler runs when it is named without a subcommand (`clerk deploy` runs the deploy wizard). A group without one prints its help on stderr and exits 1.

## Parsing

`runProgram` in `cli-program.ts` runs `expandInputJson`, then `Command.runWith(rootCommand, …)`. `effect/cli` parses the line, renders help (`--help`, with `formatHelp` adding the `HelpText` annotation) and the version, and runs the handler. A parse error is a usage error: exit 2, `usage_error` in agent mode's JSON envelope. A handler's failure reaches the global handler (`reportError`) as the thrown error inside `ActionFailure`.

## The startup boundary

Only `clerk --version` answers before Effect loads: `cli.ts` prints it, then dynamically imports `cli-program.ts` for everything else. The boundary is `cli.ts` and the `startup/` directory (`src/test/lib/startup-boundary.ts`), which stays Effect-free because `cli.ts` and the handler hooks in `lib/command.ts` read it:

- `startup-boundary.test.ts` scans the static imports of every module inside the boundary and fails on one that resolves outside it, or that names `effect` or an `@effect/*` package. A dynamic `import()` and an `import type` are allowed.
- `cli-program.subprocess.test.ts` runs `cli.ts --version` in a child process and fails if any module outside the boundary, or any `effect` / `@effect/*` module, has loaded.

Effect services live in `lib/`, and several share a base name with a `startup/` module (`lib/log.ts` is the `Log` service, `startup/log.ts` the plain `log`). See [errors.md](./errors.md) for how a tagged failure reaches the handler as plain data.

## The surface snapshots

`src/test/surface/surface.test.ts` records the CLI's surface as file snapshots in `src/test/surface/__snapshots__/`: the command tree (`Completions.fromCommand`), `--help` for every listed command, each shell's completion script, and the parse errors' exit codes and envelopes. A diff there is a change users see: review it, list it in the changeset when it breaks something, then re-record with `bun --bun vitest run --project unit packages/cli-core/src/test/surface -u`.

Related: [commands.md](./commands.md) (per-command directory + README + agent-mode rules) and [completion.md](./completion.md).
