import {
  type CommandSpec,
  findOption,
  findSubcommand,
  option,
  type OptionSpec,
} from "../../startup/command-spec.ts";
import { isCluster, splitCluster } from "../../startup/argv.ts";
import { FEEDBACK_OUTCOME_CHOICES } from "../feedback/options.ts";
import { sources } from "../migrate/sources/registry.ts";
import { CHECKS, findCheck } from "../security/catalog.ts";
import { KNOWN_DASHBOARD_PATHS } from "../open/dashboard-paths.ts";

const DIRECTIVE = {
  DEFAULT: 0,
  NO_FILE_COMP: 4,
} as const;

type Directive = (typeof DIRECTIVE)[keyof typeof DIRECTIVE];

interface Completion {
  name: string;
  description: string;
}

interface CompletionResult {
  completions: Completion[];
  directive: Directive;
}

const EMPTY_NO_FILE: CompletionResult = { completions: [], directive: DIRECTIVE.NO_FILE_COMP };
const EMPTY_DEFAULT: CompletionResult = { completions: [], directive: DIRECTIVE.DEFAULT };

function noFileComp(completions: Completion[]): CompletionResult {
  return { completions, directive: DIRECTIVE.NO_FILE_COMP };
}

/** The known values that start with `partial`, from a registry entry. */
function matching(known: Completion[], partial: string): CompletionResult {
  const completions = known.filter((c) => c.name.startsWith(partial));
  // A migrate source can be a path to one you wrote, so the shell still
  // completes files beside the built-in keys.
  return known === SOURCE_COMPLETIONS
    ? { completions, directive: DIRECTIVE.DEFAULT }
    : noFileComp(completions);
}

const HTTP_METHOD_COMPLETIONS: Completion[] = [
  { name: "GET", description: "Read resource" },
  { name: "POST", description: "Create resource" },
  { name: "PUT", description: "Replace resource" },
  { name: "PATCH", description: "Partially update resource" },
  { name: "DELETE", description: "Delete resource" },
];

/**
 * The built-in migrate sources. `--source` also takes a path to a source you
 * wrote, so it cannot use `.choices()`.
 */
const SOURCE_COMPLETIONS: Completion[] = sources.map((entry) => ({
  name: entry.key,
  description: entry.label,
}));

/**
 * Hardcoded option-value completions for options that don't use the spec's `choices`.
 * Keys are the long or short flag (e.g., "--mode", "-X").
 */
const KNOWN_OPTION_VALUES: Record<string, Completion[]> = {
  "--mode": [
    { name: "human", description: "Interactive terminal mode" },
    { name: "agent", description: "Non-interactive agent mode" },
  ],
  "--instance": [
    { name: "dev", description: "Development instance" },
    { name: "prod", description: "Production instance" },
  ],
  "--method": HTTP_METHOD_COMPLETIONS,
  "-X": HTTP_METHOD_COMPLETIONS,
  "--channel": [
    { name: "latest", description: "Latest stable release" },
    { name: "canary", description: "Latest canary (pre-release) build" },
  ],
  "--source": SOURCE_COMPLETIONS,
  "--factors": [
    ...findCheck("mfa")!.decision!.options.map((o) => ({ name: o.value, description: o.label })),
    { name: "authenticator,backup-code", description: "Authenticator app and backup codes" },
  ],
  "--for": [
    { name: "orgs", description: "Organizations only" },
    { name: "users", description: "Users only" },
    { name: "orgs,users", description: "Both organizations and users" },
  ],
  // Kept off `choices` so an invalid value gets the handler's usage error,
  // with the command's examples, rather than the parser's.
  "--outcome": FEEDBACK_OUTCOME_CHOICES.map((choice) => ({
    name: choice.value,
    description: choice.description,
  })),
};

/**
 * Positional-argument completions for commands where the argument accepts
 * arbitrary values (no `choices`) but we still want to suggest
 * known candidates on tab. Keys are the space-joined command path relative
 * to root, e.g. "open dashboard".
 */
const KNOWN_POSITIONAL_COMPLETIONS: Record<string, Completion[]> = {
  "migrate sources": SOURCE_COMPLETIONS,
  "open dashboard": KNOWN_DASHBOARD_PATHS.map((path) => ({
    name: path,
    description: "Dashboard subpath",
  })),
  "security fix": CHECKS.map((check) => ({ name: check.id, description: check.title })),
};

/**
 * Entry point called from cli.ts early-exit path.
 * Outputs tab-separated completions to stdout, one per line,
 * followed by a Cobra-style directive on the final line.
 */
export function completeHandler(program: CommandSpec, args: string[]): void {
  const result = generateCompletions(program, args);
  for (const c of result.completions) {
    process.stdout.write(`${c.name}\t${c.description}\n`);
  }
  process.stdout.write(`:${result.directive}\n`);
}

/**
 * Generate completion candidates for the given argument list.
 *
 * The args array represents the words after the binary name. The last element
 * is the partial word currently being typed (may be "" if the cursor is after
 * a space). Example: for `clerk auth lo<TAB>`, args = ["auth", "lo"].
 * For `clerk auth <TAB>`, args = ["auth", ""].
 */
export function generateCompletions(root: CommandSpec, args: string[]): CompletionResult {
  const partial = args.at(-1) ?? "";
  const preceding = args.slice(0, -1);
  const { chain, words, usedOptions, positionalCount } = walkCommandTree(root, preceding);
  const pendingValue = findPendingOptionValue(chain, words);

  if (pendingValue) {
    return completeOptionValue(pendingValue.option, pendingValue.flag, partial);
  }

  // When partial starts with -, only show options (user is typing a flag)
  if (partial.startsWith("-")) {
    return completeOptions(chain, partial, usedOptions);
  }

  // Combine subcommands + argument choices + options
  const argument = completeArguments(chain, partial, positionalCount);
  const completions = [
    ...completeSubcommands(chain.at(-1)!, partial).completions,
    ...argument.completions,
    ...completeOptions(chain, "", usedOptions).completions,
  ];

  // The argument decides file completion: on only for one that can be a path.
  return { completions, directive: argument.directive };
}

// ── Tree walking ─────────────────────────────────────────────────────────────

/** `words` comes back with each short cluster split into its flags. */
function walkCommandTree(
  root: CommandSpec,
  preceding: string[],
): { chain: CommandSpec[]; words: string[]; usedOptions: Set<string>; positionalCount: number } {
  const words = [...preceding];
  const chain = [root];
  const usedOptions = new Set<string>();
  let positionalCount = 0;
  let i = 0;

  while (i < words.length) {
    const word = words[i]!;
    const sub = findSubcommand(chain.at(-1)!, word);

    if (sub) {
      chain.push(sub);
      positionalCount = 0; // reset for the new subcommand
      i += 1;
      continue;
    }

    if (isCluster(word)) {
      const split = splitCluster(word, (flag) => findOption(chain, flag)?.spec);
      if (split.unknown === undefined) {
        words.splice(i, 1, ...split.words);
        continue;
      }
    }

    const [flag, attached] = word.startsWith("--") ? word.split("=", 2) : [word];
    const opt = findOption(chain, flag!)?.spec;
    if (opt) {
      markOptionUsed(usedOptions, opt);
      i += opt.value === "required" && attached === undefined ? 2 : 1;
      continue;
    }

    // Not a subcommand or option — it's a positional argument
    positionalCount += 1;
    i += 1;
  }

  return { chain, words, usedOptions, positionalCount };
}

/** The root's `-v, --version`, which the parser adds rather than the spec declaring it. */
const VERSION_OPTION = option("-v, --version", "Output the version number");

/** Every option on the chain, the nearest command's first, then the root's `--version`. */
function* walkOptions(chain: readonly CommandSpec[]): Generator<OptionSpec> {
  for (let i = chain.length - 1; i > 0; i--) {
    yield* Object.values(chain[i]!.options);
  }
  yield VERSION_OPTION;
  yield* Object.values(chain[0]!.options);
}

function findPendingOptionValue(
  chain: readonly CommandSpec[],
  words: string[],
): { option: OptionSpec; flag: string } | null {
  const flag = words.at(-1);
  if (!flag) return null;

  const opt = findOption(chain, flag)?.spec;
  if (!opt || opt.value !== "required") return null;

  return { option: opt, flag };
}

// ── Completion generators ────────────────────────────────────────────────────

function completeSubcommands(cmd: CommandSpec, partial: string): CompletionResult {
  const completions: Completion[] = [];

  for (const sub of cmd.subcommands) {
    if (sub.hidden) continue;

    const desc = sub.description;
    pushCompletion(completions, sub.name, desc, partial);
    for (const alias of sub.aliases) {
      pushCompletion(completions, alias, desc, partial);
    }
  }

  return noFileComp(completions);
}

function completeArguments(
  chain: readonly CommandSpec[],
  partial: string,
  consumedCount: number,
): CompletionResult {
  const registeredArgs = Object.values(chain.at(-1)!.arguments);
  const last = registeredArgs.at(-1);
  const arg =
    consumedCount < registeredArgs.length
      ? registeredArgs[consumedCount]
      : last?.variadic
        ? last
        : undefined;
  if (!arg) return EMPTY_NO_FILE;

  // Prefer strict choices when available.
  if (arg.choices) {
    const completions = arg.choices
      .filter((c) => c.startsWith(partial))
      .map((c) => ({ name: c, description: arg.description ?? "" }));
    return noFileComp(completions);
  }

  // Fall back to the positional completion registry for commands that
  // accept free-form values but still want tab suggestions.
  const path = chain
    .slice(1)
    .map((c) => c.name)
    .join(" ");
  const registered = KNOWN_POSITIONAL_COMPLETIONS[path];
  if (registered) {
    return matching(registered, partial);
  }

  return EMPTY_NO_FILE;
}

function completeOptions(
  chain: readonly CommandSpec[],
  partial: string,
  usedOptions: Set<string>,
): CompletionResult {
  const completions: Completion[] = [];
  const seen = new Set<string>();

  for (const opt of walkOptions(chain)) {
    if (opt.hidden || isOptionUsed(opt, usedOptions)) continue;
    pushCompletion(completions, opt.long, opt.description, partial, seen);
  }

  return noFileComp(completions);
}

function completeOptionValue(opt: OptionSpec, flag: string, partial: string): CompletionResult {
  const candidates = resolveOptionValues(opt, flag);
  if (!candidates) return EMPTY_DEFAULT;

  return matching(candidates, partial);
}

function resolveOptionValues(opt: OptionSpec, flag: string): Completion[] | undefined {
  if (opt.choices) {
    return opt.choices.map((c) => ({ name: c, description: "" }));
  }
  return KNOWN_OPTION_VALUES[flag] ?? KNOWN_OPTION_VALUES[opt.long];
}

// ── Small utilities ──────────────────────────────────────────────────────────

function isOptionUsed(opt: OptionSpec, used: Set<string>): boolean {
  return used.has(opt.long) || (opt.short !== undefined && used.has(opt.short));
}

function markOptionUsed(used: Set<string>, opt: OptionSpec): void {
  used.add(opt.long);
  if (opt.short) used.add(opt.short);
}

function pushCompletion(
  completions: Completion[],
  name: string,
  description: string,
  partial: string,
  seen?: Set<string>,
): void {
  if (!name.startsWith(partial)) return;
  if (seen?.has(name)) return;
  seen?.add(name);
  completions.push({ name, description });
}
