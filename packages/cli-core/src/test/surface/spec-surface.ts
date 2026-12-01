/**
 * The {@link SurfaceCommand}s a {@link CommandSpec} tree declares.
 */
import type { CommandSpec, OptionSpec } from "../../startup/command-spec.ts";
import type { SurfaceCommand, SurfaceOption } from "./surface.ts";

function toOption(spec: OptionSpec): SurfaceOption {
  return {
    long: spec.long,
    ...(spec.short ? { short: spec.short } : {}),
    value: spec.value,
    repeatable: spec.repeatable,
    // effect/cli takes one value per occurrence.
    variadic: false,
    negate: spec.negate,
    ...(spec.defaultValue !== undefined && !spec.negate ? { defaultValue: spec.defaultValue } : {}),
    ...(spec.choices ? { choices: [...spec.choices] } : {}),
    hidden: spec.hidden,
  };
}

/** Every command in `spec`'s tree, `spec` first, with paths below `prefix`. */
export function specSurface(spec: CommandSpec, prefix: readonly string[] = []): SurfaceCommand[] {
  const words = prefix.length === 0 && spec.name === "clerk" ? [] : [...prefix, spec.name];
  const options = Object.values(spec.options).map(toOption);
  if (words.length === 0) {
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
  const own: SurfaceCommand = {
    path: words.join(" "),
    aliases: [...spec.aliases],
    hidden: spec.hidden,
    ...(spec.defaultSubcommand ? { defaultSubcommand: spec.defaultSubcommand } : {}),
    passThrough: spec.passThrough,
    arguments: Object.values(spec.arguments).map((a) => ({
      name: a.name,
      required: a.required,
      variadic: a.variadic,
      ...(a.choices ? { choices: [...a.choices] } : {}),
      ...(a.defaultValue !== undefined ? { defaultValue: a.defaultValue } : {}),
    })),
    options: options.sort((a, b) => a.long.localeCompare(b.long)),
    subcommands: spec.subcommands.map((c) => c.name).sort(),
  };
  return [own, ...spec.subcommands.flatMap((sub) => specSurface(sub, words))];
}
