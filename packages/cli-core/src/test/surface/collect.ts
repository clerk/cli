/**
 * Builds the live {@link Surface} from the program `createProgram()` returns.
 */
import type { CommandUnknownOpts, Option } from "@commander-js/extra-typings";
import { createProgram } from "../../cli-program.ts";
import { generateCompletions } from "../../commands/completion/__complete.ts";
import {
  completionRequests,
  type SurfaceArgument,
  type SurfaceCommand,
  type SurfaceCompletion,
  type SurfaceOption,
} from "./surface.ts";

interface CommanderInternals {
  _hidden?: boolean;
  _defaultCommandName?: string | null;
  _allowUnknownOption?: boolean;
}

const internals = (cmd: CommandUnknownOpts) => cmd as unknown as CommanderInternals;

function toOption(option: Option): SurfaceOption {
  return {
    long: option.long!,
    ...(option.short ? { short: option.short } : {}),
    value: option.required ? "required" : option.optional ? "optional" : "none",
    // An argParser that folds each value into the previous ones (`collectOptionValues`,
    // logs' `collectChoice`) makes the flag repeatable.
    repeatable: option.variadic || /\.\.\.prev(ious)?\b/.test(String(option.parseArg ?? "")),
    variadic: option.variadic,
    negate: option.negate,
    ...(option.defaultValue !== undefined && !option.negate
      ? { defaultValue: option.defaultValue }
      : {}),
    ...(option.argChoices ? { choices: [...option.argChoices] } : {}),
    hidden: option.hidden,
  };
}

function pathOf(cmd: CommandUnknownOpts): string {
  const parts: string[] = [];
  for (let c: CommandUnknownOpts | null = cmd; c?.parent; c = c.parent) parts.unshift(c.name());
  return parts.join(" ");
}

function collect(cmd: CommandUnknownOpts, out: SurfaceCommand[]): void {
  const own = internals(cmd);
  const options = cmd.options.map(toOption);
  if (!cmd.parent && !options.some((o) => o.long === "--version")) {
    options.push({
      long: "--version",
      short: "-v",
      value: "none",
      repeatable: false,
      variadic: false,
      negate: false,
      hidden: false,
    });
  }
  out.push({
    path: pathOf(cmd),
    aliases: [...cmd.aliases()],
    hidden: Boolean(own._hidden),
    ...(own._defaultCommandName ? { defaultSubcommand: own._defaultCommandName } : {}),
    passThrough: Boolean(own._allowUnknownOption),
    arguments: cmd.registeredArguments.map((arg): SurfaceArgument => ({
      name: arg.name(),
      required: arg.required,
      variadic: arg.variadic,
      ...(arg.argChoices ? { choices: [...arg.argChoices] } : {}),
      ...(arg.defaultValue !== undefined ? { defaultValue: arg.defaultValue } : {}),
    })),
    options: options.sort((a, b) => a.long.localeCompare(b.long)),
    subcommands: cmd.commands.map((c) => c.name()).sort(),
  });
  for (const sub of cmd.commands) collect(sub, out);
}

/** Every command in the live tree, root first, in registration order. */
export function collectCommands(): SurfaceCommand[] {
  const out: SurfaceCommand[] = [];
  collect(createProgram(), out);
  return out;
}

/** What `__complete` answers for each request that covers the tree. */
export function collectCompletions(commands: readonly SurfaceCommand[]): SurfaceCompletion[] {
  const program = createProgram();
  return completionRequests(commands).map((words) => {
    const result = generateCompletions(program, words);
    return {
      words,
      output: [
        ...result.completions.map((c) => `${c.name}\t${c.description}`),
        `:${result.directive}`,
      ],
    };
  });
}
