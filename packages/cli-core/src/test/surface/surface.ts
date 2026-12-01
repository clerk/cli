/**
 * The CLI's user-facing surface as plain data: every command, its aliases,
 * flags and positionals, what shell completion offers at each point, and the
 * exit code and error envelope a malformed invocation gets.
 *
 * `surface.json` beside this file is the surface recorded from the Commander
 * implementation before the move to `effect/cli`. The surface tests rebuild
 * the live surface and diff it against that recording; every difference must
 * be listed, with the reason for it, in `breaking-changes.json`.
 */

export interface SurfaceOption {
  /** The long flag, `--json`. */
  readonly long: string;
  /** The one-letter alias, `-d`. */
  readonly short?: string;
  /** Whether the flag takes a value: none (a switch), required, or optional. */
  readonly value: "none" | "required" | "optional";
  /** Whether the flag may repeat, collecting every value. */
  readonly repeatable: boolean;
  /** Whether one occurrence takes every following value (`--keys a b`). */
  readonly variadic: boolean;
  /** Whether the flag is the negated form of a switch that defaults to on. */
  readonly negate: boolean;
  /** The value used when the flag is absent, when there is one. */
  readonly defaultValue?: unknown;
  /** The only values the parser accepts. */
  readonly choices?: readonly string[];
  /** Whether help and completion leave the flag out. */
  readonly hidden: boolean;
}

export interface SurfaceArgument {
  readonly name: string;
  readonly required: boolean;
  readonly variadic: boolean;
  readonly choices?: readonly string[];
  readonly defaultValue?: unknown;
}

export interface SurfaceCommand {
  /** Space-joined path below the root, `apps list`; `""` for the root. */
  readonly path: string;
  readonly aliases: readonly string[];
  readonly hidden: boolean;
  /** The subcommand that runs when the group is invoked without one. */
  readonly defaultSubcommand?: string;
  /** Whether the command accepts flags and arguments it does not declare. */
  readonly passThrough: boolean;
  readonly arguments: readonly SurfaceArgument[];
  readonly options: readonly SurfaceOption[];
  readonly subcommands: readonly string[];
}

/** One completion request (`clerk __complete ...words`) and its answer lines. */
export interface SurfaceCompletion {
  readonly words: readonly string[];
  readonly output: readonly string[];
}

/** A malformed invocation and how the CLI ended it. */
export interface SurfaceExit {
  readonly argv: readonly string[];
  readonly exitCode: number;
  /** The `error.code` of the JSON envelope on stderr, when there is one. */
  readonly errorCode?: string;
  /** Whether any of stderr parsed as the JSON error envelope. */
  readonly json: boolean;
}

export interface Surface {
  readonly commands: readonly SurfaceCommand[];
  readonly completions: readonly SurfaceCompletion[];
  readonly exits: readonly SurfaceExit[];
}

/** One way the live surface differs from the recording. */
export interface SurfaceChange {
  readonly kind:
    | "command-added"
    | "command-removed"
    | "command-changed"
    | "option-added"
    | "option-removed"
    | "option-changed"
    | "argument-changed"
    | "completion-changed"
    | "exit-changed";
  /** Command path, completion words, or exit argv, space-joined. */
  readonly at: string;
  /** The flag, argument, or field that changed. */
  readonly item?: string;
  readonly from?: unknown;
  readonly to?: unknown;
}

const json = (value: unknown) => JSON.stringify(value);

function diffFields(
  at: string,
  item: string | undefined,
  kind: SurfaceChange["kind"],
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): SurfaceChange[] {
  const changes: SurfaceChange[] = [];
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  for (const key of keys) {
    if (json(before[key]) === json(after[key])) continue;
    changes.push({
      kind,
      at,
      item: item === undefined ? key : `${item}.${key}`,
      from: before[key],
      to: after[key],
    });
  }
  return changes;
}

/** The command-tree differences between two surfaces. */
export function diffCommands(
  before: readonly SurfaceCommand[],
  after: readonly SurfaceCommand[],
): SurfaceChange[] {
  const changes: SurfaceChange[] = [];
  const afterByPath = new Map(after.map((c) => [c.path, c]));
  const beforeByPath = new Map(before.map((c) => [c.path, c]));
  for (const old of before) {
    const next = afterByPath.get(old.path);
    if (!next) {
      changes.push({ kind: "command-removed", at: old.path });
      continue;
    }
    const { options: oldOptions, arguments: oldArgs, path: _p, ...oldRest } = old;
    const { options: newOptions, arguments: newArgs, path: _q, ...newRest } = next;
    changes.push(...diffFields(old.path, undefined, "command-changed", oldRest, newRest));

    const newByLong = new Map(newOptions.map((o) => [o.long, o]));
    const oldByLong = new Map(oldOptions.map((o) => [o.long, o]));
    for (const option of oldOptions) {
      const match = newByLong.get(option.long);
      if (!match) {
        changes.push({ kind: "option-removed", at: old.path, item: option.long });
        continue;
      }
      changes.push(
        ...diffFields(old.path, option.long, "option-changed", { ...option }, { ...match }),
      );
    }
    for (const option of newOptions) {
      if (!oldByLong.has(option.long)) {
        changes.push({ kind: "option-added", at: old.path, item: option.long });
      }
    }
    const width = Math.max(oldArgs.length, newArgs.length);
    for (let i = 0; i < width; i++) {
      changes.push(
        ...diffFields(
          old.path,
          `arg${i}`,
          "argument-changed",
          { ...oldArgs[i] },
          { ...newArgs[i] },
        ),
      );
    }
  }
  for (const next of after) {
    if (!beforeByPath.has(next.path)) changes.push({ kind: "command-added", at: next.path });
  }
  return changes;
}

/** The completion answers that differ, for requests made against both surfaces. */
export function diffCompletions(
  before: readonly SurfaceCompletion[],
  after: readonly SurfaceCompletion[],
): SurfaceChange[] {
  const afterByWords = new Map(after.map((c) => [json(c.words), c]));
  const changes: SurfaceChange[] = [];
  for (const old of before) {
    const next = afterByWords.get(json(old.words));
    if (next && json(next.output) === json(old.output)) continue;
    const added = next?.output.filter((line) => !old.output.includes(line)) ?? [];
    const removed = old.output.filter((line) => !next?.output.includes(line));
    changes.push({
      kind: "completion-changed",
      at: old.words.join(" "),
      from: removed,
      to: next ? added : null,
    });
  }
  return changes;
}

/** The exit behaviour that differs, for invocations made against both surfaces. */
export function diffExits(
  before: readonly SurfaceExit[],
  after: readonly SurfaceExit[],
): SurfaceChange[] {
  const afterByArgv = new Map(after.map((e) => [json(e.argv), e]));
  const changes: SurfaceChange[] = [];
  for (const old of before) {
    const next = afterByArgv.get(json(old.argv));
    const { argv: _a, ...oldRest } = old;
    const { argv: _b, ...newRest } = next ?? { argv: [] };
    changes.push(...diffFields(old.argv.join(" "), undefined, "exit-changed", oldRest, newRest));
  }
  return changes;
}

/** Stable key for a change, used to match it against the declared list. */
export function changeKey(change: SurfaceChange): string {
  return json([
    change.kind,
    change.at,
    change.item ?? null,
    change.from ?? null,
    change.to ?? null,
  ]);
}

/**
 * The completion requests that cover a command tree: every command path with
 * an empty word and with `-`, and every value-taking flag with an empty value.
 */
export function completionRequests(commands: readonly SurfaceCommand[]): string[][] {
  const requests: string[][] = [];
  for (const command of commands) {
    if (command.hidden) continue;
    const words = command.path === "" ? [] : command.path.split(" ");
    requests.push([...words, ""], [...words, "-"]);
    for (const option of command.options) {
      if (option.value !== "none" && !option.hidden) requests.push([...words, option.long, ""]);
    }
  }
  return requests;
}

/**
 * The malformed invocations that pin parse-error handling: an unknown flag on
 * every runnable command, a missing required positional, and an unknown
 * subcommand of every group.
 */
export function exitProbes(commands: readonly SurfaceCommand[]): string[][] {
  const probes: string[][] = [];
  for (const command of commands) {
    if (command.passThrough || command.path === "") continue;
    const words = command.path.split(" ");
    probes.push([...words, "--zz-not-a-flag"]);
    if (command.arguments.some((a) => a.required) && command.subcommands.length === 0) {
      probes.push(words);
    }
    if (command.subcommands.length > 0 && !command.arguments.length) {
      probes.push([...words, "zz-not-a-command"]);
    }
  }
  probes.push(["zz-not-a-command"]);
  return probes;
}

/** Reads the exit code and JSON error envelope of one finished invocation. */
export function toSurfaceExit(
  argv: readonly string[],
  exitCode: number,
  stderr: string,
): SurfaceExit {
  for (const line of stderr.split("\n")) {
    try {
      const parsed = JSON.parse(line) as { error?: { code?: string } };
      if (parsed?.error) {
        return {
          argv,
          exitCode,
          json: true,
          ...(parsed.error.code ? { errorCode: parsed.error.code } : {}),
        };
      }
    } catch {
      // not the envelope
    }
  }
  return { argv, exitCode, json: false };
}
