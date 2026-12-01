/**
 * Renders a command's help screen from its {@link CommandSpec}.
 *
 * The layout: usage, description, then Arguments, Options and Commands, each
 * with its own column width, then Examples and the command's own help text.
 * Options and commands are listed alphabetically; commands show their
 * positionals in a second column; easter eggs (`bird`) list last.
 */

import type { ArgumentSpec, CommandSpec, OptionSpec } from "./command-spec.ts";

/** Wrapping stops when a description column would be narrower than this. */
const MIN_WIDTH_TO_WRAP = 40;

const HELP_OPTION = { term: "-h, --help", sortKey: "h", description: "Display help for command" };
const VERSION_OPTION = {
  term: "-v, --version",
  sortKey: "v",
  description: "Output the version number",
};

/** Wraps `text` to `width` columns; text whose lines are already indented is left as written. */
export function wrap(text: string, width: number, indent = 0): string {
  if (/\n[^\S\r\n]/.test(text)) return text;
  const pad = " ".repeat(indent);
  return text
    .split("\n")
    .map((paragraph) => {
      const words = paragraph.split(/[ \t]+/).filter(Boolean);
      const lines: string[] = [];
      let line = "";
      for (const word of words) {
        if (line && line.length + 1 + word.length > width) {
          lines.push(line);
          line = word;
        } else {
          line = line ? `${line} ${word}` : word;
        }
      }
      lines.push(line);
      return lines.join(`\n${pad}`);
    })
    .join(`\n${pad}`);
}

function formatItem(
  term: string,
  termWidth: number,
  description: string,
  helpWidth: number,
): string {
  if (!description) return `  ${term}`;
  const descWidth = helpWidth - termWidth - 4;
  const body =
    descWidth < MIN_WIDTH_TO_WRAP ? description : wrap(description, descWidth, termWidth + 4);
  return `  ${term.padEnd(termWidth)}  ${body}`;
}

function section(
  title: string,
  items: readonly { term: string; description: string }[],
  width: number,
): string[] {
  if (items.length === 0) return [];
  const termWidth = Math.max(...items.map((i) => i.term.length));
  return [title, ...items.map((i) => formatItem(i.term, termWidth, i.description, width)), ""];
}

function optionTerm(spec: OptionSpec): string {
  const long = spec.metavar ? `${spec.long} <${spec.metavar}>` : spec.long;
  return spec.short ? `${spec.short}, ${long}` : long;
}

function extras(
  choices: readonly string[] | undefined,
  defaultValue: unknown,
  defaultDescription?: string,
): string {
  const parts: string[] = [];
  if (choices) parts.push(`choices: ${choices.map((c) => JSON.stringify(c)).join(", ")}`);
  if (defaultDescription !== undefined) parts.push(`default: ${defaultDescription}`);
  else if (defaultValue !== undefined) parts.push(`default: ${JSON.stringify(defaultValue)}`);
  return parts.length ? ` (${parts.join(", ")})` : "";
}

function optionDescription(spec: OptionSpec): string {
  return `${spec.description}${spec.negate ? "" : extras(spec.choices, spec.defaultValue, spec.defaultDescription)}`.trim();
}

function argumentTerm(spec: ArgumentSpec): string {
  const name = spec.name + (spec.variadic ? "..." : "");
  return spec.required ? `<${name}>` : `[${name}]`;
}

/** `[options] <name> [rest...]`: what a command's usage line and its parent's listing show after the name. */
export function commandArgsTerm(
  spec: CommandSpec,
  show: { readonly options: boolean; readonly command: boolean },
): string {
  const parts: string[] = [];
  if (show.options) parts.push("[options]");
  if (show.command && spec.subcommands.length > 0) parts.push("[command]");
  parts.push(...Object.values(spec.arguments).map(argumentTerm));
  return parts.join(" ");
}

/**
 * The help screen for the last command of `chain`, the commands from the
 * root down. `width` is the terminal width to wrap to.
 */
export function formatHelp(chain: readonly CommandSpec[], width = 80): string {
  const spec = chain.at(-1)!;
  const isRoot = chain.length === 1;
  const alias = spec.aliases[0] ? `|${spec.aliases[0]}` : "";
  const names = chain.map((c) => c.name).join(" ") + alias;
  const out: string[] = [
    `Usage: ${names} ${commandArgsTerm(spec, { options: true, command: true })}`.trimEnd(),
    "",
  ];

  if (spec.description) out.push(wrap(spec.description, width), "");

  const args = Object.values(spec.arguments).filter((a) => a.description);
  out.push(
    ...section(
      "Arguments:",
      args.map((a) => ({
        term: a.name,
        description: `${a.description}${extras(a.choices, a.defaultValue)}`,
      })),
      width,
    ),
  );

  const options = [
    ...Object.values(spec.options)
      .filter((o) => !o.hidden)
      .map((o) => ({
        term: optionTerm(o),
        sortKey: (o.short ?? o.long).replace(/^-+/, ""),
        description: optionDescription(o),
      })),
    HELP_OPTION,
    ...(isRoot ? [VERSION_OPTION] : []),
  ].sort((a, b) => a.sortKey.localeCompare(b.sortKey));
  out.push(...section("Options:", options, width));

  const visible = spec.subcommands
    .filter((c) => !c.hidden)
    .sort((a, b) => a.name.localeCompare(b.name));
  const ordered = [
    ...visible.filter((c) => c.name !== "bird"),
    ...visible.filter((c) => c.name === "bird"),
  ];
  if (ordered.length > 0) {
    const labels = ordered.map((c) => c.name + (c.aliases[0] ? `|${c.aliases[0]}` : ""));
    const nameWidth = Math.max(...labels.map((l) => l.length));
    out.push(
      ...section(
        "Commands:",
        ordered.map((c, i) => {
          const argsTerm = commandArgsTerm(c, {
            options: Object.keys(c.options).length > 0,
            command: false,
          });
          return {
            term: argsTerm ? labels[i]!.padEnd(nameWidth + 2) + argsTerm : labels[i]!,
            description: c.summary ?? c.description,
          };
        }),
        width,
      ),
    );
  }

  if (spec.examples.length > 0) {
    out.push(
      ...section(
        "Examples:",
        spec.examples.map((e) => ({ term: `$ ${e.command}`, description: e.description })),
        width,
      ),
    );
  }

  let text = out.join("\n").trimEnd();
  if (spec.helpText) text += `\n${spec.helpText}`;
  return text;
}
