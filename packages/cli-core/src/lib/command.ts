/**
 * What every command definition shares: the global flags, the handler that
 * wraps a command's work in the CLI's startup and shutdown steps, and the
 * few flag shapes `effect/cli` spells in more than one call.
 *
 * Commands are `effect/cli` commands (`Command.make`, `Flag`, `Argument`,
 * `Command.withSubcommands`), defined in each group's `commands/<name>/index.ts`
 * and parsed by `Command.runWith` in `cli-program.ts`.
 */

import { Context, Effect, Option } from "effect";
import { Argument, Completions, Flag, GlobalFlag } from "effect/cli";
import type { Command } from "effect/cli";
import { getEnvironment } from "../startup/config.ts";
import {
  getAvailableEnvs,
  getCurrentEnvName,
  getPlapiBaseUrl,
  isValidEnv,
  setCurrentEnv,
} from "../startup/environment.ts";
import { log, setLogLevel } from "../startup/log.ts";
import { setMode } from "../startup/mode.ts";
import { parseIntegerOption } from "../startup/option-parsers.ts";
import { startCommandTelemetry } from "../startup/telemetry.ts";
import { maybeNotifyUpdate } from "../startup/update-check.ts";
import { CURRENT_VERSION } from "../startup/version.ts";

/**
 * A boolean flag that never takes the next word as its value: `--json true`
 * is the switch and an argument. Its value can still be attached
 * (`--json=false`), and `--no-json` comes with it. Every boolean flag is one.
 */
export const booleanFlag = (name: string): Flag.Flag<boolean> =>
  Flag.Boolean(name).pipe(Flag.withOptionalValue("true"));

// ── Global flags ─────────────────────────────────────────────────────────────

/** `--verbose`: debug output for the run. */
export const Verbose = GlobalFlag.Setting("verbose")({
  flag: booleanFlag("verbose").pipe(
    Flag.withDefault(false),
    Flag.withDescription("Show detailed output (enables debug messages)"),
  ),
});

/** `--mode`: forces human or agent interaction for the run. */
export const ModeFlag = GlobalFlag.Setting("mode")({
  flag: Flag.Literals("mode", ["human", "agent"]).pipe(
    Flag.optional,
    Flag.withDescription(
      "Force interaction mode (human or agent). Also settable via the CLERK_MODE environment variable. Defaults to agent when run by a known AI agent or without a TTY.",
    ),
  ),
});

/**
 * `--input-json`: listed so help shows it and a stray one parses. Its value
 * is expanded into flags before the line is parsed (`startup/input-json.ts`).
 */
export const InputJson = GlobalFlag.Setting("input-json")({
  flag: Flag.String("input-json").pipe(
    Flag.optional,
    Flag.withDescription("Pass command options as a JSON string, @file.json, or - for stdin"),
  ),
});

export const GLOBAL_FLAGS = [InputJson, ModeFlag, Verbose] as const;

// ── Help text ────────────────────────────────────────────────────────────────

/**
 * Free text a command's help prints after everything else, read by the help
 * formatter in `cli-program.ts`. Attach it with `Command.annotate(HelpText, text)`.
 */
export const HelpText = Context.Service<"clerk/cli/HelpText", string>("clerk/cli/HelpText");

// ── Flag shapes ──────────────────────────────────────────────────────────────

/**
 * A switch: `true` when given, else `undefined`, so a handler can tell a
 * switch that was set from one that wasn't (`--no-<name>` reads as unset).
 */
export const switchFlag = (name: string, description: string): Flag.Flag<true | undefined> =>
  booleanFlag(name).pipe(
    Flag.withDefault(false),
    Flag.withDescription(description),
    Flag.map((value) => (value ? true : undefined)),
  );

/** A flag's value, or `undefined` when it is absent. */
export const optional = <A>(flag: Flag.Flag<A>): Flag.Flag<A | undefined> =>
  flag.pipe(Flag.optional, Flag.map(Option.getOrUndefined));

/** A string flag that may be left out: `undefined` when absent. */
export const stringFlag = (name: string, description: string): Flag.Flag<string | undefined> =>
  optional(Flag.String(name).pipe(Flag.withDescription(description)));

// "." and ".." can't be an ID: in a request path they address another resource.
const requireId = (value: string, label: string) => {
  if (value === "." || value === "..") {
    throw new Error(`Invalid ${label} value "${value}". Must be an ID.`);
  }
  return value;
};

/**
 * A string flag naming a resource that goes in a request path, such as
 * `--app`. An empty value reads as the flag left out, as for any string flag.
 */
export const idFlag = (name: string, description: string): Flag.Flag<string | undefined> =>
  optional(
    Flag.String(name).pipe(
      Flag.withDescription(description),
      Flag.mapTryCatch(
        (value) => requireId(value, `--${name}`),
        (error) => (error instanceof Error ? error.message : String(error)),
      ),
    ),
  );

/** A required positional ID that goes in a request path; it can't be empty either. */
export const idArgument = (name: string, description: string): Argument.Argument<string> =>
  Argument.String(name).pipe(
    Argument.withDescription(description),
    Argument.mapTryCatch(
      (value) => {
        if (!value) throw new Error(`Invalid <${name}> value "". Must be an ID.`);
        return requireId(value, `<${name}>`);
      },
      (error) => (error instanceof Error ? error.message : String(error)),
    ),
  );

/** A string flag that may repeat (`--tag a --tag b`): every value, in order. */
export const repeatedFlag = (name: string, description: string): Flag.Flag<string[]> =>
  Flag.String(name).pipe(
    Flag.withDescription(description),
    Flag.atLeast(0),
    Flag.map((values) => [...values]),
  );

/** An integer flag checked against a range, `undefined` when absent. */
export const integerFlag = (
  name: string,
  description: string,
  range: { readonly min: number; readonly max?: number },
): Flag.Flag<number | undefined> =>
  optional(
    Flag.String(name).pipe(
      Flag.withMetavar("integer"),
      Flag.withDescription(description),
      Flag.mapTryCatch(
        (value) => parseIntegerOption(value, `--${name}`, range),
        (error) => (error instanceof Error ? error.message : String(error)),
      ),
    ),
  );

/** A positional that may be left out: `undefined` when absent. */
export const optionalArgument = <A>(
  argument: Argument.Argument<A>,
): Argument.Argument<A | undefined> =>
  argument.pipe(Argument.optional, Argument.map(Option.getOrUndefined));

/** The rest of the positionals, in order (`min` of them at least). */
export const restArguments = (
  name: string,
  description: string,
  options: { readonly min?: number } = {},
): Argument.Argument<string[]> =>
  Argument.String(name).pipe(
    Argument.withDescription(description),
    Argument.variadic({ min: options.min ?? 0 }),
    Argument.map((values) => [...values]),
  );

// ── Handlers ─────────────────────────────────────────────────────────────────

/** A command's work failed or threw; `cli-program.ts` reports `error`. */
export class ActionFailure {
  readonly _tag = "ActionFailure";
  constructor(readonly error: unknown) {}
}

/** The line being run, set by `runProgram` before it parses. */
let invocation:
  | { readonly argv: readonly string[]; readonly root: Command.Command.Any; verbose: boolean }
  | undefined;

export function setInvocation(argv: readonly string[], root: Command.Command.Any): void {
  invocation = { argv, root, verbose: false };
}

/** The parsed `--verbose` of the line being run; `false` until a command starts. */
export const invocationVerbose = (): boolean => invocation?.verbose ?? false;

/**
 * The flags the command line set, by the name the command declares them
 * under (`json`, `no-browser`), the command's own first, then each group's
 * above it. Values are never read.
 */
export function flagsSet(
  root: Command.Command.Any,
  path: readonly string[],
  argv: readonly string[],
): string[] {
  const chain: Completions.CommandDescriptor[] = [Completions.fromCommand(root)];
  for (const word of path) {
    const next = chain.at(-1)!.subcommands.find((c) => c.name === word);
    if (!next) break;
    chain.push(next);
  }
  const declared = chain.toReversed().flatMap((c) => c.flags);
  const globals = GLOBAL_FLAGS.map((g) => g.id as string);
  const given = new Set<string>();
  for (const token of argv) {
    if (token === "--") break;
    if (token.startsWith("--")) {
      const name = token.slice(2).split("=")[0]!;
      if (declared.some((f) => f.name === name) || globals.includes(name)) given.add(name);
      else if (name.startsWith("no-") && declared.some((f) => f.name === name.slice(3)))
        given.add(name);
    } else if (/^-[A-Za-z]$/.test(token)) {
      const flag = declared.find((f) => f.aliases.includes(token.slice(1)));
      if (flag) given.add(flag.name);
    }
  }
  const order = [...declared.map((f) => f.name), ...globals];
  return [...given].sort(
    (a, b) => order.indexOf(a.replace(/^no-/, "")) - order.indexOf(b.replace(/^no-/, "")),
  );
}

/**
 * The startup work before a command runs: telemetry, `--verbose` and
 * `--mode`, the active environment and its banner.
 */
async function beforeAction(
  path: string,
  globals: { readonly verbose: boolean; readonly mode: "human" | "agent" | undefined },
): Promise<void> {
  // First so a failure below still produces an event.
  startCommandTelemetry(
    path,
    invocation ? flagsSet(invocation.root, path.split(" "), invocation.argv) : [],
  );
  if (invocation) invocation.verbose = globals.verbose;
  setLogLevel(globals.verbose ? "debug" : "info");
  if (globals.mode) setMode(globals.mode);

  const envName = await getEnvironment();
  if (envName && isValidEnv(envName)) {
    setCurrentEnv(envName); // logs env + platformApiUrl
  } else {
    if (envName) {
      log.warn(
        `Saved environment "${envName}" is not available in this binary. Falling back to production.`,
      );
      log.warn(`Available environments: ${getAvailableEnvs().join(", ")}`);
    }
    log.debug(`env: active environment is "production" (platformApiUrl=${getPlapiBaseUrl()})`);
  }

  // On stderr, so it doesn't pollute stdout for piped commands.
  const activeEnv = getCurrentEnvName();
  if (activeEnv !== "production") {
    process.stderr.write(`[${activeEnv.toUpperCase()}]\n`);
  }
}

/**
 * {@link action} for a subcommand of a group with shared flags
 * (`Command.withSharedFlags`): `run` receives the group's parsed flags
 * merged under the subcommand's own input. `parent` is the group command
 * before `Command.withSubcommands`, which yields those flags.
 *
 * @example
 * const usersBase = Command.make("users").pipe(Command.withSharedFlags({ app }));
 * const list = Command.make("list", { json }, actionWith("users list", usersBase, run));
 * export const usersCommand = usersBase.pipe(Command.withSubcommands([list]));
 */
export const actionWith =
  <P extends object, R, A extends object>(
    path: string,
    parent: Effect.Effect<P, never, R>,
    run: (input: P & A) => void | Promise<void>,
  ) =>
  (input: A) =>
    Effect.flatMap(parent, (shared) => action(path, run)({ ...shared, ...input }));

/** Commands that run their own version check skip the notice after. */
const OWN_UPDATE_CHECK = new Set(["doctor", "update"]);

/**
 * A command's handler: the startup work, `run`, then the update notice.
 * `path` is the command path below `clerk` (`"users list"`), which
 * telemetry records. `run` loads the command's module with a dynamic
 * `import()`, so a command only loads its own code.
 *
 * @example
 * Command.make("list", { json: switchFlag("json", "Output as JSON") },
 *   action("apps list", async (input) => (await import("./list.ts")).list(input)));
 */
export const action =
  <A>(path: string, run: (input: A) => void | Promise<void>) =>
  (input: A) =>
    Effect.gen(function* () {
      const verbose = yield* Verbose;
      const mode = Option.getOrUndefined(yield* ModeFlag);
      yield* Effect.tryPromise({
        try: async () => {
          await beforeAction(path, { verbose, mode });
          await run(input);
          if (!OWN_UPDATE_CHECK.has(path.split(" ").at(-1)!)) {
            await maybeNotifyUpdate(CURRENT_VERSION);
          }
        },
        catch: (error) => new ActionFailure(error),
      });
    });
