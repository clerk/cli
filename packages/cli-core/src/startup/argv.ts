/**
 * Prepares a command line for the `effect/cli` parser, and reads off what
 * telemetry records about it, by walking the {@link CommandSpec} tree:
 *
 * - an alias is replaced by the command's name (`effect/cli` knows one alias per command)
 * - a group's default subcommand is named when the line leaves it out
 * - everything after a pass-through command becomes operands (after `--`)
 * - `--opt value` becomes `--opt=value`, so a value that starts like a flag
 *   (`--issue "-v is ignored"`) reaches its option instead of printing the version
 * - a short cluster is split as Commander split it: `-XPOST` is `--method=POST`,
 *   `-yo out` is `-y -o out`
 */

import { type CommandSpec, findOption, findSubcommand, type OptionSpec } from "./command-spec.ts";

export interface PreparedArgv {
  /** The command line to parse. */
  readonly argv: string[];
  /** The commands the line names, below the root. */
  readonly path: string[];
  /** The flags the line sets, by name (`json`, `no-browser`), never values. */
  readonly flags: string[];
  /** The `--mode` value on the line, for errors raised before any action hook. */
  readonly mode?: string;
  /** A usage error `effect/cli` would not raise itself. */
  readonly error?: string;
}

const isFlag = (word: string) => word.startsWith("-") && word !== "-" && !/^-\d/.test(word);

/** The flag name telemetry records: the long flag without dashes. */
const flagName = (spec: OptionSpec) => spec.long.slice(2);

/** Splits `--opt=value` into the flag and its attached value. */
function splitAttached(word: string): [flag: string, value: string | undefined] {
  const eq = word.indexOf("=");
  return eq > 0 && word.startsWith("--")
    ? [word.slice(0, eq), word.slice(eq + 1)]
    : [word, undefined];
}

/** A short flag with something attached: `-XPOST`, `-yq`, `-o=file`. */
export const isCluster = (word: string) => isFlag(word) && word.length > 2 && word[1] !== "-";

/**
 * Splits a cluster into one word per flag. The first flag that takes a value
 * takes the rest of the word. `-h` and `-v` are the parser's own, and `-v`
 * only counts first, where it ends the line as `--version` does. `unknown`
 * is what is left from the first letter that names no flag.
 */
export function splitCluster(
  word: string,
  lookup: (short: string) => OptionSpec | undefined,
): { readonly words: string[]; readonly unknown?: string } {
  if (word.startsWith("-v")) return { words: ["-v"] };
  const words: string[] = [];
  for (let i = 1; i < word.length; i++) {
    const short = `-${word[i]}`;
    const spec = short === "-h" ? undefined : lookup(short);
    if (!spec && short !== "-h") return { words, unknown: `-${word.slice(i)}` };
    if (spec?.value === "required") {
      const rest = word.slice(i + 1);
      words.push(rest ? `${spec.long}=${rest}` : short);
      break;
    }
    words.push(short);
  }
  return { words };
}

/** The last `--mode` value among `words`, before any `--`. */
function modeIn(words: readonly string[]): string | undefined {
  let mode: string | undefined;
  for (let i = 0; i < words.length && words[i] !== "--"; i++) {
    const [flag, attached] = splitAttached(words[i]!);
    if (flag === "--mode") mode = attached ?? words[i + 1];
  }
  return mode;
}

/**
 * Whether the first command word after `group` (skipping flags and their
 * values) names one of its subcommands, or the line asks for help instead.
 */
function namesSubcommandOrHelp(chain: readonly CommandSpec[], words: readonly string[]): boolean {
  const group = chain.at(-1)!;
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    if (word === "--") return false;
    if (word === "-h" || word === "--help") return true;
    if (isFlag(word)) {
      const lookup = (flag: string) =>
        (findOption(chain, flag) ?? findOptionIn(group.subcommands, flag))?.spec;
      const split = isCluster(word) ? splitCluster(word, lookup).words : [word];
      if (split.includes("-h")) return true;
      const [flag, attached] = splitAttached(split.at(-1) ?? word);
      if (lookup(flag)?.value === "required" && attached === undefined) i++;
      continue;
    }
    return findSubcommand(group, word) !== undefined;
  }
  return false;
}

function findOptionIn(commands: readonly CommandSpec[], word: string) {
  for (const command of commands) {
    const found = findOption([command], word);
    if (found) return found;
  }
  return undefined;
}

/** The root flags the parser adds rather than the spec declaring them. */
const ROOT_BUILT_INS = new Set(["-h", "--help", "-v", "--version"]);

/**
 * A flag `effect/cli` adds itself, in any spelling: `-v`, `-h`, `--version`,
 * `--no-help`, `--help=<v>`.
 */
const BUILT_IN = /^(?:-([hv])|--(no-)?(help|version)(?:=(.*))?)$/s;

/** The words `effect/cli` takes as the value of a switch written without one. */
const BOOLEAN_LITERALS = new Set(["true", "yes", "on", "1", "y", "false", "no", "off", "0", "n"]);

/** The name a switch and its `--no-` form share. */
const switchName = (spec: OptionSpec) => spec.long.replace(/^--no-/, "--");

/**
 * Whether `word` is the form of a switch the spec doesn't declare (`--no-json`
 * for `--json`, `--browser` for `--no-browser`), which `effect/cli` accepts.
 */
function isUndeclaredForm(chain: readonly CommandSpec[], word: string): boolean {
  if (!word.startsWith("--")) return false;
  const other = word.startsWith("--no-") ? `--${word.slice(5)}` : `--no-${word.slice(2)}`;
  return findOption(chain, splitAttached(other)[0])?.spec.value === "none";
}

/** Prepares `argv` (the words after the binary name) for parsing under `root`. */
export function prepareArgv(root: CommandSpec, argv: readonly string[]): PreparedArgv {
  const out: string[] = [];
  const chain: CommandSpec[] = [root];
  const flags = new Set<string>();
  const isRootFlag = (word: string) =>
    ROOT_BUILT_INS.has(word) ||
    (!/\s/.test(word) &&
      Object.values(root.options).some(
        (o) =>
          word === o.long ||
          word === o.short ||
          (o.value === "required" && word.startsWith(`${o.long}=`)),
      ));
  let positionals = 0;
  // effect/cli rejects a flag given twice; the CLI has always kept the last.
  const lastValueAt = new Map<string, number>();
  const superseded = new Set<number>();
  const pushValue = (spec: OptionSpec, word: string) => {
    const previous = lastValueAt.get(switchName(spec));
    if (previous !== undefined && !spec.repeatable) superseded.add(previous);
    lastValueAt.set(switchName(spec), out.length);
    out.push(word);
  };
  // effect/cli rejects a built-in given twice; the CLI has always read the first of each.
  const readBuiltIns = new Set<string>();
  let hasBuiltIn = false;
  // `--=x`: no flag has an empty name, but effect/cli reads the word as a positional.
  let namelessFlag: string | undefined;
  const words = [...argv];
  let mode: string | undefined;
  let error: string | undefined;

  const enterDefaults = (rest: readonly string[]) => {
    for (
      let group = chain.at(-1)!;
      group.defaultSubcommand && positionals === 0;
      group = chain.at(-1)!
    ) {
      if (namesSubcommandOrHelp(chain, rest)) return;
      out.push(group.defaultSubcommand);
      chain.push(findSubcommand(group, group.defaultSubcommand)!);
    }
  };

  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    const current = chain.at(-1)!;
    if (word === "--") {
      out.push(...words.slice(i));
      break;
    }
    if (isFlag(word)) {
      const lookup = (flag: string) => {
        const found = findOption(chain, flag);
        if (found || !current.defaultSubcommand || positionals > 0) return found?.spec;
        enterDefaults(words.slice(i));
        return findOption(chain, flag)?.spec;
      };
      if (isCluster(word)) {
        const { words: split, unknown } = splitCluster(word, lookup);
        if (unknown) error ??= `Unrecognized flag: ${unknown}`;
        // Re-read the cluster as separate flags.
        words.splice(i--, 1, ...split);
        continue;
      }
      const builtIn = BUILT_IN.exec(word);
      if (builtIn) {
        hasBuiltIn = true;
        const [, short, negated, long, attached] = builtIn;
        const name = long ?? (short === "h" ? "help" : "version");
        const bare = !negated && attached === undefined;
        const valued = attached !== undefined || BOOLEAN_LITERALS.has(words[i + 1] ?? "");
        // Left as written: bare help, which `quickOutcome` answers however often it is
        // given, and a negated built-in with a value, which the parser rejects.
        if ((name === "help" && bare) || (negated && valued)) {
          out.push(word);
          continue;
        }
        if (readBuiltIns.has(name)) continue;
        readBuiltIns.add(name);
        // A lone `-v` or `--version` is also `quickOutcome`'s. Otherwise the value goes
        // inline, so the built-in never takes the next word.
        const inline = `--${name}=${attached ?? String(!negated)}`;
        out.push(bare && words.length === 1 ? word : inline);
        continue;
      }
      const [flag, attached] = splitAttached(word);
      const spec = lookup(flag);
      if (!spec) {
        if (word.startsWith("--=")) {
          const command = ["clerk", ...chain.slice(1).map((c) => c.name)].join(" ");
          namelessFlag ??= `Unrecognized flag: -- in command ${command}`;
          // Not pushed: as a positional it would hide the subcommand after it.
          continue;
        }
        if (isUndeclaredForm(chain, flag)) error ??= `Unrecognized flag: ${word}`;
        else out.push(word);
        continue;
      }
      flags.add(flagName(spec));
      if (spec.value === "none") {
        if (attached !== undefined) error ??= `Unrecognized flag: ${word}`;
        else pushValue(spec, flag);
        continue;
      }
      const next = words[i + 1];
      if (attached === undefined && next !== undefined && isRootFlag(next)) {
        // The value is missing; stop here so the parser says so.
        mode = modeIn(words.slice(i + 1)) ?? mode;
        out.push(word, next);
        hasBuiltIn ||= BUILT_IN.test(next);
        break;
      }
      const value = attached ?? next;
      if (value === undefined) {
        out.push(word);
        continue;
      }
      if (spec.long === "--mode") mode = value;
      pushValue(spec, attached === undefined ? `${flag}=${value}` : word);
      if (attached === undefined) i++;
      continue;
    }
    const sub = positionals === 0 ? findSubcommand(current, word) : undefined;
    if (sub) {
      chain.push(sub);
      out.push(sub.name);
      if (sub.passThrough) {
        out.push("--", ...words.slice(i + 1));
        break;
      }
      enterDefaults(words.slice(i + 1));
      continue;
    }
    if (current.defaultSubcommand && positionals === 0) {
      enterDefaults(words.slice(i));
      if (chain.at(-1) !== current) {
        i--;
        continue;
      }
    }
    positionals++;
    out.push(word);
  }
  // As any unknown flag does, it gives way to a built-in.
  if (!hasBuiltIn) error ??= namelessFlag;
  return {
    argv: out.filter((_, i) => !superseded.has(i)),
    path: chain.slice(1).map((c) => c.name),
    flags: [...flags],
    ...(mode === undefined ? {} : { mode }),
    ...(error === undefined ? {} : { error }),
  };
}

/**
 * The outcomes the parser would reach without running anything, decided here
 * so `clerk --version` and `--help` don't load Effect: `--help` or `-h`
 * anywhere before `--`, and a lone `--version` or `-v`. Anything else is
 * undefined, for the parser to decide.
 */
export function quickOutcome(
  prepared: PreparedArgv,
): { readonly _tag: "Help"; readonly path: string[] } | { readonly _tag: "Version" } | undefined {
  const end = prepared.argv.indexOf("--");
  const words = end < 0 ? prepared.argv : prepared.argv.slice(0, end);
  if (words.length === 1 && (words[0] === "-v" || words[0] === "--version")) {
    return { _tag: "Version" };
  }
  if (words.some((w) => w === "-h" || w === "--help")) return { _tag: "Help", path: prepared.path };
  return undefined;
}
