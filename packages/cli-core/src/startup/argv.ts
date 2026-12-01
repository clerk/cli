/**
 * Prepares a command line for the `effect/cli` parser, and reads off what
 * telemetry records about it, by walking the {@link CommandSpec} tree:
 *
 * - an alias is replaced by the command's name (`effect/cli` knows one alias per command)
 * - a group's default subcommand is named when the line leaves it out
 * - everything after a pass-through command becomes operands (after `--`)
 * - `--opt value` becomes `--opt=value`, so a value that starts like a flag
 *   (`--issue "-v is ignored"`) reaches its option instead of printing the version
 */

import { type CommandSpec, findOption, findSubcommand, type OptionSpec } from "./command-spec.ts";

export interface PreparedArgv {
  /** The command line to parse. */
  readonly argv: string[];
  /** The commands the line names, below the root. */
  readonly path: string[];
  /** The flags the line sets, by name (`json`, `no-browser`), never values. */
  readonly flags: string[];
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
      const [flag, attached] = splitAttached(word);
      const found = findOption(chain, flag) ?? findOptionIn(group.subcommands, flag);
      if (found?.spec.value === "required" && attached === undefined) i++;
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
  // effect/cli keeps the first value of a flag given twice; the CLI has always kept the last.
  const lastValueAt = new Map<OptionSpec, number>();
  const superseded = new Set<number>();
  const pushValue = (spec: OptionSpec, word: string) => {
    const previous = lastValueAt.get(spec);
    if (previous !== undefined && !spec.repeatable) superseded.add(previous);
    lastValueAt.set(spec, out.length);
    out.push(word);
  };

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

  for (let i = 0; i < argv.length; i++) {
    const word = argv[i]!;
    const current = chain.at(-1)!;
    if (word === "--") {
      out.push(...argv.slice(i));
      break;
    }
    if (isFlag(word)) {
      const [flag, attached] = splitAttached(word);
      let found = findOption(chain, flag);
      if (!found && current.defaultSubcommand && positionals === 0) {
        enterDefaults(argv.slice(i));
        found = findOption(chain, flag);
      }
      if (!found) {
        out.push(word);
        continue;
      }
      flags.add(flagName(found.spec));
      const takesValue = found.spec.value === "required" && attached === undefined;
      if (takesValue && i + 1 < argv.length && isRootFlag(argv[i + 1]!)) {
        out.push(...argv.slice(i));
        break;
      }
      if (takesValue && i + 1 < argv.length) {
        pushValue(found.spec, `${flag}=${argv[++i]}`);
        continue;
      }
      if (attached !== undefined) pushValue(found.spec, word);
      else out.push(word);
      continue;
    }
    const sub = positionals === 0 ? findSubcommand(current, word) : undefined;
    if (sub) {
      chain.push(sub);
      out.push(sub.name);
      if (sub.passThrough) {
        out.push("--", ...argv.slice(i + 1));
        break;
      }
      enterDefaults(argv.slice(i + 1));
      continue;
    }
    if (current.defaultSubcommand && positionals === 0) {
      enterDefaults(argv.slice(i));
      if (chain.at(-1) !== current) {
        i--;
        continue;
      }
    }
    positionals++;
    out.push(word);
  }
  return {
    argv: out.filter((_, i) => !superseded.has(i)),
    path: chain.slice(1).map((c) => c.name),
    flags: [...flags],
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
