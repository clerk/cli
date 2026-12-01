/**
 * The CLI's commands as plain data.
 *
 * Every command group describes its commands with {@link command},
 * {@link option} and {@link argument}. The specs stay Effect-free so that
 * registration, `clerk --help` rendering and the `__complete` fast path can
 * read them without loading Effect; `lib/command-parser.ts` turns the tree into
 * `effect/cli` commands when a command line is parsed.
 *
 * The flag and argument syntax follows the usual conventions:
 *
 * - `option("--json", …)`: a switch, `true` when given, `undefined` when not
 * - `option("--no-browser", …)`: a negated switch, read as `browser`; `true` unless given
 * - `option("-d, --data <json>", …)`: takes a value, `undefined` when not given
 * - `argument("<name>")` is required, `argument("[name]")` optional, and
 *   `argument("[ids...]")` takes the rest of the positionals
 */

import type { Example } from "./help.ts";

/** How a flag takes its value. */
export type OptionValueKind = "none" | "required";

export interface OptionSpec<out A = unknown> {
  readonly _tag: "Option";
  /** The long flag, `--data`, or `--no-browser` for a negated switch. */
  readonly long: string;
  /** The one-letter alias, `-d`. */
  readonly short?: string;
  /** The value placeholder shown in help, `json` for `<json>`. */
  readonly metavar?: string;
  readonly value: OptionValueKind;
  /** Whether the flag may repeat; its value is then every occurrence, in order. */
  readonly repeatable: boolean;
  /** Whether this is the negated form (`--no-x`) of a switch that is on by default. */
  readonly negate: boolean;
  readonly choices?: readonly string[];
  /**
   * The parser leaves `choices` to the handler, whose error names its own code.
   * Help and completion still list them.
   */
  readonly handlerValidates?: boolean;
  readonly defaultValue?: unknown;
  /** Shown in help as the default when it differs from {@link defaultValue}. */
  readonly defaultDescription?: string;
  readonly hidden: boolean;
  readonly description: string;
  /** Turns each raw value into the option's value; throw a `CliError` to reject it. */
  readonly parse?: (raw: string) => unknown;
  /** Phantom: the value an action receives. */
  readonly _A?: A;
}

export interface ArgumentSpec<out A = unknown> {
  readonly _tag: "Argument";
  readonly name: string;
  readonly required: boolean;
  readonly variadic: boolean;
  readonly choices?: readonly string[];
  readonly defaultValue?: unknown;
  readonly description: string;
  readonly parse?: (raw: string) => unknown;
  readonly _A?: A;
}

export type OptionSpecs = Readonly<Record<string, OptionSpec>>;
export type ArgumentSpecs = Readonly<Record<string, ArgumentSpec>>;

export type InferOptions<O extends OptionSpecs> = {
  -readonly [K in keyof O]: O[K] extends OptionSpec<infer A> ? A : never;
};
export type InferArguments<A extends ArgumentSpecs> = {
  -readonly [K in keyof A]: A[K] extends ArgumentSpec<infer V> ? V : never;
};

/** What an action and a `before` hook learn about the run besides their own input. */
export interface ActionContext {
  /** The command path below the root, `users list`. */
  readonly path: string;
  /**
   * Every option value on the path: the root's global options, each group's
   * options, then the command's own (the nearest wins), keyed by attribute name.
   */
  readonly options: Readonly<Record<string, unknown>>;
}

export interface CommandSpec {
  readonly _tag: "Command";
  readonly name: string;
  readonly description: string;
  /** The one-liner its parent's help lists; `description` when absent. */
  readonly summary?: string;
  readonly aliases: readonly string[];
  readonly hidden: boolean;
  readonly examples: readonly Example[];
  /** Free text appended to the command's help. */
  readonly helpText?: string;
  readonly arguments: ArgumentSpecs;
  readonly options: OptionSpecs;
  readonly subcommands: readonly CommandSpec[];
  /** The subcommand that runs when the group is invoked without naming one. */
  readonly defaultSubcommand?: string;
  /** Accept flags and positionals the command does not declare. */
  readonly passThrough: boolean;
  /** Runs before the action of this command or any command below it, outermost first. */
  readonly before?: (context: ActionContext) => void | Promise<void>;
  readonly action?: (
    args: Record<string, unknown>,
    options: Record<string, unknown>,
    context: ActionContext,
  ) => void | Promise<void>;
}

// ── Options ──────────────────────────────────────────────────────────────────

/** The value an option given as `Flags` hands its action. */
export type OptionValue<Flags extends string> = Flags extends `${string}--no-${string}`
  ? boolean
  : Flags extends `${string}<${string}>`
    ? string | undefined
    : true | undefined;

export interface OptionConfig<T> {
  /** The only accepted values; also offered by shell completion. */
  readonly choices?: readonly string[];
  /** See {@link OptionSpec.handlerValidates}. */
  readonly handlerValidates?: boolean;
  readonly default?: T;
  readonly defaultDescription?: string;
  readonly hidden?: boolean;
}

const FLAGS = /^(?:-([A-Za-z]),\s*)?--([a-z0-9][a-z0-9-]*)(?:\s+<([^>]+)>)?$/;

function parseFlags(flags: string): {
  long: string;
  short?: string;
  metavar?: string;
} {
  const match = FLAGS.exec(flags.trim());
  if (!match) throw new Error(`Invalid option flags: ${flags}`);
  const [, short, long, metavar] = match;
  return {
    long: `--${long}`,
    ...(short ? { short: `-${short}` } : {}),
    ...(metavar ? { metavar: metavar.replace(/\.\.\.$/, "") } : {}),
  };
}

/**
 * A flag. See the module docs for the syntax of `flags`.
 *
 * @example
 * option("--json", "Output as JSON")
 * option("-d, --data <json>", "Inline request body")
 * option("--pm <name>", "Package manager", { choices: PACKAGE_MANAGERS })
 */
export function option<const Flags extends string>(
  flags: Flags,
  description: string,
): OptionSpec<OptionValue<Flags>>;
export function option<const Flags extends string, const C extends string>(
  flags: Flags,
  description: string,
  config: OptionConfig<C> & { readonly choices: readonly C[]; readonly default: C },
): OptionSpec<C>;
export function option<const Flags extends string, const C extends string>(
  flags: Flags,
  description: string,
  config: OptionConfig<C> & { readonly choices: readonly C[] },
): OptionSpec<C | undefined>;
export function option<const Flags extends string, T>(
  flags: Flags,
  description: string,
  config: OptionConfig<T> & { readonly default: T },
): OptionSpec<Exclude<OptionValue<Flags>, undefined> | T>;
export function option<const Flags extends string>(
  flags: Flags,
  description: string,
  config: OptionConfig<never>,
): OptionSpec<OptionValue<Flags>>;
export function option(
  flags: string,
  description: string,
  config: OptionConfig<unknown> = {},
): OptionSpec {
  const parsed = parseFlags(flags);
  const negate = parsed.long.startsWith("--no-");
  return {
    _tag: "Option",
    ...parsed,
    value: parsed.metavar ? "required" : "none",
    repeatable: false,
    negate,
    ...(config.choices ? { choices: config.choices } : {}),
    ...(config.handlerValidates ? { handlerValidates: true } : {}),
    ...(config.default !== undefined ? { defaultValue: config.default } : {}),
    ...(config.defaultDescription ? { defaultDescription: config.defaultDescription } : {}),
    hidden: config.hidden ?? false,
    description,
  };
}

/**
 * A value flag that may repeat (`--tag a --tag b`); its value is every
 * occurrence in order, or `default` (else `undefined`) when it is absent.
 */
export function repeatableOption<const C extends string>(
  flags: `${string}<${string}>`,
  description: string,
  config: OptionConfig<readonly C[]> & {
    readonly choices: readonly C[];
    readonly default: readonly C[];
  },
): OptionSpec<C[]>;
export function repeatableOption<T = string>(
  flags: `${string}<${string}>`,
  description: string,
  config: OptionConfig<readonly T[]> & {
    readonly default: readonly T[];
    readonly parse?: (raw: string) => T;
  },
): OptionSpec<T[]>;
export function repeatableOption<T = string>(
  flags: `${string}<${string}>`,
  description: string,
  config?: OptionConfig<never> & { readonly parse?: (raw: string) => T },
): OptionSpec<T[] | undefined>;
export function repeatableOption(
  flags: string,
  description: string,
  config: OptionConfig<unknown> & { readonly parse?: (raw: string) => unknown } = {},
): OptionSpec {
  return {
    ...option(flags, description, config as OptionConfig<never>),
    repeatable: true,
    ...(config.parse ? { parse: config.parse } : {}),
  };
}

/**
 * A value flag whose raw value `parse` turns into the action's value. Throw
 * a usage error from `parse` to reject the value.
 */
export function parsedOption<T>(
  flags: `${string}<${string}>`,
  description: string,
  parse: (raw: string) => T,
  config: OptionConfig<T> & { readonly default: T },
): OptionSpec<T>;
export function parsedOption<T>(
  flags: `${string}<${string}>`,
  description: string,
  parse: (raw: string) => T,
  config?: OptionConfig<never>,
): OptionSpec<T | undefined>;
export function parsedOption(
  flags: string,
  description: string,
  parse: (raw: string) => unknown,
  config: OptionConfig<unknown> = {},
): OptionSpec {
  return { ...option(flags, description, config as OptionConfig<never>), parse };
}

// ── Arguments ────────────────────────────────────────────────────────────────

export type ArgumentValue<Syntax extends string> = Syntax extends `[${string}...]`
  ? string[]
  : Syntax extends `<${string}...>`
    ? string[]
    : Syntax extends `[${string}]`
      ? string | undefined
      : string;

const ARGUMENT = /^([<[])([a-z][a-z0-9|-]*)(\.\.\.)?[>\]]$/i;

/**
 * A positional argument: `<name>` is required, `[name]` optional, and a
 * trailing `...` takes every remaining positional.
 */
export function argument<const Syntax extends string>(
  syntax: Syntax,
  description: string,
): ArgumentSpec<ArgumentValue<Syntax>>;
export function argument<const Syntax extends string, const C extends string>(
  syntax: Syntax,
  description: string,
  config: { readonly choices: readonly C[] },
): ArgumentSpec<Syntax extends `[${string}]` ? C | undefined : C>;
export function argument<const Syntax extends string, T>(
  syntax: Syntax,
  description: string,
  config: { readonly default: T },
): ArgumentSpec<Exclude<ArgumentValue<Syntax>, undefined> | T>;
export function argument(
  syntax: string,
  description: string,
  config: { readonly choices?: readonly string[]; readonly default?: unknown } = {},
): ArgumentSpec {
  const match = ARGUMENT.exec(syntax.trim());
  if (!match) throw new Error(`Invalid argument syntax: ${syntax}`);
  const [, bracket, name, dots] = match;
  return {
    _tag: "Argument",
    name: name!,
    required: bracket === "<",
    variadic: dots !== undefined,
    ...(config.choices ? { choices: config.choices } : {}),
    ...(config.default !== undefined ? { defaultValue: config.default } : {}),
    description,
  };
}

// ── Commands ─────────────────────────────────────────────────────────────────

export interface CommandDefinition<A extends ArgumentSpecs, O extends OptionSpecs> {
  readonly description: string;
  readonly summary?: string;
  readonly aliases?: readonly string[];
  readonly hidden?: boolean;
  readonly examples?: readonly Example[];
  readonly helpText?: string;
  /** Positionals, in order. */
  readonly arguments?: A;
  /**
   * Flags. A group's flags are also accepted after any of its subcommands,
   * and reach their actions through `context.options`.
   */
  readonly options?: O;
  readonly subcommands?: readonly CommandSpec[];
  readonly defaultSubcommand?: string;
  readonly passThrough?: boolean;
  readonly before?: (context: ActionContext) => void | Promise<void>;
  readonly action?: (
    args: InferArguments<A>,
    options: InferOptions<O>,
    context: ActionContext,
  ) => void | Promise<void>;
}

/** A command. A command with `subcommands` and no `action` is a group. */
export function command<
  const A extends ArgumentSpecs = Record<never, never>,
  const O extends OptionSpecs = Record<never, never>,
>(name: string, definition: CommandDefinition<A, O>): CommandSpec {
  const subcommands = definition.subcommands ?? [];
  if (
    definition.defaultSubcommand !== undefined &&
    !subcommands.some((s) => s.name === definition.defaultSubcommand)
  ) {
    throw new Error(`${name}: no subcommand named ${definition.defaultSubcommand}`);
  }
  return {
    _tag: "Command",
    name,
    description: definition.description,
    ...(definition.summary ? { summary: definition.summary } : {}),
    aliases: definition.aliases ?? [],
    hidden: definition.hidden ?? false,
    examples: definition.examples ?? [],
    ...(definition.helpText ? { helpText: definition.helpText } : {}),
    arguments: definition.arguments ?? {},
    options: definition.options ?? {},
    subcommands,
    ...(definition.defaultSubcommand ? { defaultSubcommand: definition.defaultSubcommand } : {}),
    passThrough: definition.passThrough ?? false,
    ...(definition.before ? { before: definition.before } : {}),
    ...(definition.action
      ? { action: definition.action as unknown as NonNullable<CommandSpec["action"]> }
      : {}),
  };
}

// ── Tree queries ─────────────────────────────────────────────────────────────

export const isCommandSpec = (u: unknown): u is CommandSpec =>
  typeof u === "object" && u !== null && (u as { _tag?: unknown })._tag === "Command";

/** The attribute name an option's value is read under: `--dry-run` → `dryRun`, `--no-browser` → `browser`. */
export function attributeName(spec: OptionSpec): string {
  const bare = spec.negate ? spec.long.slice(5) : spec.long.slice(2);
  return bare.replace(/-([a-z0-9])/g, (_, c: string) => c.toUpperCase());
}

/** The subcommand of `parent` called `word` by name or alias. */
export function findSubcommand(parent: CommandSpec, word: string): CommandSpec | undefined {
  return parent.subcommands.find((c) => c.name === word || c.aliases.includes(word));
}

/**
 * Root commands that only print (`clerk help`): they run without the startup
 * work around an action and record no usage event.
 */
export const BARE_COMMANDS: ReadonlySet<string> = new Set(["help"]);

/** The chain of commands from the root that `path` names, or undefined when one is unknown. */
export function resolvePath(root: CommandSpec, path: readonly string[]): CommandSpec[] | undefined {
  const chain = [root];
  for (const word of path) {
    const next = findSubcommand(chain.at(-1)!, word);
    if (!next) return undefined;
    chain.push(next);
  }
  return chain;
}

/** The flag in `chain` (nearest command first) that `word` spells, long or short. */
export function findOption(
  chain: readonly CommandSpec[],
  word: string,
): { spec: OptionSpec; key: string } | undefined {
  for (let i = chain.length - 1; i >= 0; i--) {
    for (const [key, spec] of Object.entries(chain[i]!.options)) {
      if (spec.long === word || spec.short === word) return { spec, key };
    }
  }
  return undefined;
}
