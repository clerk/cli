/**
 * Parses and runs a command line with `effect/cli`, over the
 * {@link CommandSpec} tree the command groups register.
 *
 * The specs are plain data so that startup, help and completion never load
 * Effect; this module, loaded when a command line is parsed, turns them into
 * `effect/cli` commands. Help, version, parse errors and the run's outcome
 * are reported back as data: rendering and exit codes stay with
 * `runProgram` in `cli-program.ts`.
 */

import {
  Cause,
  Console,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Path,
  Queue,
  Stdio,
  Terminal,
} from "effect";
import { Argument, CliConfig, CliError, Command, Flag, GlobalFlag } from "effect/cli";
import type * as Param from "effect/cli/Param";
import { ChildProcessSpawner } from "effect/process";
import {
  type ActionContext,
  type ArgumentSpec,
  attributeName,
  type CommandSpec,
  type OptionSpec,
} from "../startup/command-spec.ts";

/** How a parsed command line ended. */
export type ParseOutcome =
  /** An action ran to completion. */
  | { readonly _tag: "Ran" }
  /** `--help` was given; `path` is the command it asked about, below the root. */
  | { readonly _tag: "Help"; readonly path: readonly string[] }
  | { readonly _tag: "Version" }
  /** A group without an action was named without a subcommand. */
  | { readonly _tag: "MissingSubcommand"; readonly path: readonly string[] }
  /** The line did not parse. */
  | { readonly _tag: "UsageError"; readonly path: readonly string[]; readonly message: string }
  /** An action, or a hook before it, threw or rejected with `error`. */
  | { readonly _tag: "ActionFailed"; readonly error: unknown };

/** What runs around every action; the startup work `cli-program.ts` owns. */
export interface ActionHooks {
  readonly before: (context: ActionContext) => Promise<void>;
  readonly after: (context: ActionContext) => Promise<void>;
}

class ActionFailure {
  readonly _tag = "ActionFailure";
  constructor(readonly error: unknown) {}
}

type AnyFlag = Flag.Flag<unknown>;
type AnyArgument = Argument.Argument<unknown>;

const undefinedWhenNone = <A>(o: Option.Option<A>): A | undefined =>
  Option.isSome(o) ? o.value : undefined;

/** The `effect/cli` flag for one option spec, yielding the value its action receives. */
export function toFlag(spec: OptionSpec): AnyFlag {
  const name = spec.negate ? spec.long.slice(5) : spec.long.slice(2);
  let flag: AnyFlag;
  if (spec.value === "none") {
    const base = Flag.Boolean(name);
    flag = spec.negate
      ? base.pipe(Flag.withDefault(true))
      : spec.defaultValue !== undefined
        ? base.pipe(Flag.withDefault(spec.defaultValue as boolean))
        : base.pipe(Flag.optional, Flag.map(undefinedWhenNone));
  } else {
    const base: Flag.Flag<string> =
      spec.choices && !spec.handlerValidates
        ? Flag.Literals(name, spec.choices)
        : Flag.String(name);
    const described = spec.metavar ? base.pipe(Flag.withMetavar(spec.metavar)) : base;
    if (spec.repeatable) {
      const fallback = spec.defaultValue as readonly string[] | undefined;
      flag = described.pipe(
        Flag.atLeast(0),
        Flag.map((values) =>
          values.length > 0 ? [...values] : fallback ? [...fallback] : undefined,
        ),
      );
    } else if (spec.defaultValue !== undefined) {
      flag = described.pipe(Flag.withDefault(spec.defaultValue as string));
    } else {
      flag = described.pipe(Flag.optional, Flag.map(undefinedWhenNone));
    }
  }
  if (spec.short) flag = flag.pipe(Flag.withAlias(spec.short.slice(1)));
  if (spec.description) flag = flag.pipe(Flag.withDescription(spec.description));
  if (spec.hidden) flag = Flag.withHidden(flag);
  return flag;
}

/** The `effect/cli` argument for one positional spec. */
export function toArgument(spec: ArgumentSpec): AnyArgument {
  const base: Argument.Argument<string> = spec.choices
    ? Argument.Literals(spec.name, spec.choices)
    : Argument.String(spec.name);
  const described = spec.description ? base.pipe(Argument.withDescription(spec.description)) : base;
  if (spec.variadic) {
    return described.pipe(
      Argument.variadic({ min: spec.required ? 1 : 0 }),
      Argument.map((v) => [...v]),
    );
  }
  if (spec.required) return described;
  if (spec.defaultValue !== undefined)
    return described.pipe(Argument.withDefault(spec.defaultValue as string));
  return described.pipe(Argument.optional, Argument.map(undefinedWhenNone));
}

/** Applies each spec's `parse` to the raw values it has one for. */
function parseValues(
  specs: Readonly<Record<string, OptionSpec | ArgumentSpec>>,
  raw: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...raw };
  for (const [key, spec] of Object.entries(specs)) {
    const value = raw[key];
    if (!spec.parse || value === undefined) continue;
    out[key] = Array.isArray(value)
      ? value.map((v: string) => spec.parse!(v))
      : spec.parse(value as string);
  }
  return out;
}

const longOf = (spec: OptionSpec) => spec.long.replace(/^--no-/, "--");

interface Built {
  readonly command: Command.Command.Any;
}

interface Ancestor {
  readonly spec: CommandSpec;
  /** The command an action yields to read this group's parsed flags, when it has any. */
  readonly flags?: Command.Command.Any;
}

interface BuildContext {
  readonly hooks: ActionHooks;
  readonly globals: readonly {
    readonly key: string;
    readonly setting: GlobalFlag.Setting<string, unknown>;
  }[];
}

function build(spec: CommandSpec, ancestors: readonly Ancestor[], context: BuildContext): Built {
  // effect/cli rejects a flag a subcommand shares with a group above it; the
  // group's copy parses it wherever it appears, and the action reads it there.
  const inherited = new Set(ancestors.flatMap((a) => Object.values(a.spec.options).map(longOf)));
  // A command that declares both `--x` and `--no-x` gets one tri-state flag:
  // `--x` is true, `--no-x` false, neither undefined, under `--x`'s key.
  const positives = new Set(
    Object.values(spec.options)
      .filter((o) => !o.negate && o.value === "none")
      .map((o) => o.long),
  );
  const ownOptions = Object.fromEntries(
    Object.entries(spec.options).filter(
      ([, o]) => !inherited.has(longOf(o)) && !(o.negate && positives.has(longOf(o))),
    ),
  );
  const flagConfig = Object.fromEntries(
    Object.entries(ownOptions).map(([key, o]) => [key, toFlag(o)] as const),
  );
  const argumentSpecs: Record<string, ArgumentSpec> = spec.passThrough
    ? {
        ...spec.arguments,
        __rest: {
          _tag: "Argument",
          name: "args",
          required: false,
          variadic: true,
          description: "",
        },
      }
    : { ...spec.arguments };
  const argConfig = Object.fromEntries(
    Object.entries(argumentSpecs).map(([key, a]) => [key, toArgument(a)] as const),
  );
  const isGroup = spec.subcommands.length > 0;
  const path = [
    ...ancestors.slice(1).map((a) => a.spec.name),
    ...(ancestors.length > 0 ? [spec.name] : []),
  ];

  const handler = spec.action
    ? (input: {
        readonly args: Record<string, unknown>;
        readonly options?: Record<string, unknown>;
      }) =>
        Effect.gen(function* () {
          const all: Record<string, unknown> = {};
          for (const { key, setting } of context.globals) {
            const value = yield* setting;
            all[key] = Option.isOption(value) ? undefinedWhenNone(value) : value;
          }
          for (const ancestor of ancestors) {
            if (!ancestor.flags) continue;
            const parsed = (yield* ancestor.flags) as { readonly options: Record<string, unknown> };
            Object.assign(all, parsed.options);
          }
          // A group's shared flags arrive in its own input like any command's.
          const own = input.options ?? {};
          Object.assign(all, own);
          const action = spec.action!;
          const chain = [...ancestors.map((a) => a.spec), spec];
          yield* Effect.tryPromise({
            try: async () => {
              const options = parseValues(spec.options, pick(all, spec.options));
              const { __rest: _rest, ...rawArgs } = input.args;
              const args = parseValues(spec.arguments, rawArgs);
              const actionContext: ActionContext = {
                path: path.join(" "),
                options: { ...all, ...options },
              };
              await context.hooks.before(actionContext);
              for (const command of chain) await command.before?.(actionContext);
              await action(args, options, actionContext);
              await context.hooks.after(actionContext);
            },
            catch: (error) => new ActionFailure(error),
          });
        })
    : undefined;

  // A group's flags are shared, so they parse after its subcommands too.
  const config: Command.Command.Config = isGroup
    ? { args: argConfig }
    : { args: argConfig, options: flagConfig };
  let made: Command.Command.Any = handler
    ? Command.make(spec.name, config, handler as never)
    : Command.make(spec.name, config);
  if (isGroup && Object.keys(flagConfig).length > 0) {
    made = (made as Command.Command<string, unknown>).pipe(
      Command.withSharedFlags({ options: flagConfig }),
    ) as Command.Command.Any;
  }
  const self: { flags?: Command.Command.Any } = {};
  if (isGroup && Object.keys(flagConfig).length > 0) self.flags = made;
  if (spec.description)
    made = Command.withDescription(made as never, spec.description) as Command.Command.Any;
  if (spec.hidden) made = Command.unlisted(made as never) as Command.Command.Any;

  if (isGroup) {
    const next: Ancestor[] = [...ancestors, { spec, ...(self.flags ? { flags: self.flags } : {}) }];
    const children = spec.subcommands.map((sub) => build(sub, next, context).command);
    made = Command.withSubcommands(made as never, children as never) as Command.Command.Any;
  }
  return { command: made };
}

function pick(all: Readonly<Record<string, unknown>>, specs: Readonly<Record<string, OptionSpec>>) {
  const out: Record<string, unknown> = {};
  for (const [key, spec] of Object.entries(specs)) {
    out[key] = all[key] ?? all[attributeName(spec)];
  }
  return out;
}

/** Records which built-in action flag (`--help`, `--version`) ended the parse. */
function actionFlags(onAction: (outcome: ParseOutcome) => void) {
  const help = GlobalFlag.Action({
    flag: Flag.Boolean("help").pipe(Flag.withAlias("h"), Flag.withDefault(false)),
    run: (_, { commandPath }) =>
      Effect.sync(() => onAction({ _tag: "Help", path: commandPath.slice(1) })),
  });
  const version = GlobalFlag.Action({
    flag: Flag.Boolean("version").pipe(Flag.withAlias("v"), Flag.withDefault(false)),
    run: () => Effect.sync(() => onAction({ _tag: "Version" })),
  });
  return [help, version] as const;
}

/**
 * The services `effect/cli` asks for. Parsing reads no files and spawns
 * nothing, and its own help output is replaced by the CLI's, so none of them
 * does anything.
 */
const ParserPlatform = Layer.mergeAll(
  FileSystem.layerNoop({}),
  Path.layer,
  Stdio.layerTest({}),
  Layer.succeed(
    Terminal.Terminal,
    Terminal.make({
      columns: Effect.succeed(80),
      rows: Effect.succeed(24),
      size: Effect.gen(function* () {
        const queue = yield* Queue.sliding<Terminal.Size, Cause.Done>(1);
        Queue.offerUnsafe(queue, { columns: 80, rows: 24 });
        return queue;
      }),
      readInput: Effect.die("effect/cli: no terminal input"),
      readLine: Effect.die("effect/cli: no terminal input"),
      display: () => Effect.void,
    }),
  ),
  Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make(() => Effect.die("effect/cli: no process spawning")),
  ),
);

/** `effect/cli` prints its own help on a parse error; the CLI renders its own instead. */
const silentConsole: Console.Console = {
  ...globalThis.console,
  log: () => {},
  error: () => {},
  info: () => {},
  warn: () => {},
} as unknown as Console.Console;

/** Builds the `effect/cli` command for `root`; throws if the tree is malformed. */
export function buildCommand(
  root: CommandSpec,
  hooks: ActionHooks,
  onAction: (outcome: ParseOutcome) => void,
) {
  const globals = Object.entries(root.options).map(([key, spec]) => ({
    key,
    setting: GlobalFlag.Setting(spec.long.slice(2))({ flag: toFlag(spec) }) as GlobalFlag.Setting<
      string,
      unknown
    >,
  }));
  const tree = build({ ...root, options: {} }, [], { hooks, globals });
  const command = Command.withGlobalFlags(
    tree.command as never,
    globals.map((g) => g.setting) as never,
  );
  return { command: command as Command.Command.Any, builtIns: actionFlags(onAction) };
}

/**
 * Parses `argv` (already prepared by `prepareArgv`) against `root` and
 * runs the action it names.
 */
export async function parseAndRun(
  root: CommandSpec,
  argv: readonly string[],
  hooks: ActionHooks,
  version: string,
): Promise<ParseOutcome> {
  let requested: ParseOutcome | undefined;
  const { command, builtIns } = buildCommand(root, hooks, (outcome) => {
    requested = outcome;
  });
  const program = (
    Command.runWith(command as never, { version, renderErrors: false }) as (
      input: ReadonlyArray<string>,
    ) => Effect.Effect<void, unknown, never>
  )(argv).pipe(
    Effect.provide(
      CliConfig.layer({ builtIns: builtIns as unknown as CliConfig.CliConfig.Service["builtIns"] }),
    ),
    Effect.provide(ParserPlatform),
    Effect.provideService(Console.Console, silentConsole),
  );
  const exit = await Effect.runPromiseExit(program);
  if (Exit.isSuccess(exit)) return requested ?? { _tag: "Ran" };
  return outcomeOfCause(exit.cause);
}

function outcomeOfCause(cause: Cause.Cause<unknown>): ParseOutcome {
  for (const reason of cause.reasons) {
    if (reason._tag === "Fail") {
      const error = reason.error;
      if (error instanceof ActionFailure) return { _tag: "ActionFailed", error: error.error };
      if (CliError.isCliError(error) && error._tag === "ShowHelp") {
        const path = error.commandPath.slice(1);
        if (error.errors.length === 0) return { _tag: "MissingSubcommand", path };
        return { _tag: "UsageError", path, message: error.errors.map((e) => e.message).join("\n") };
      }
      if (CliError.isCliError(error))
        return { _tag: "UsageError", path: [], message: error.message };
      return { _tag: "ActionFailed", error };
    }
    if (reason._tag === "Die") return { _tag: "ActionFailed", error: reason.defect };
  }
  return { _tag: "Ran" };
}

export type { Param };
