/**
 * `clerk migrate sources [source]` — which platforms an import can read, and
 * what each one brings across.
 *
 * A compiled binary's users have no source tree to read the mappings in, so
 * this is where they are shown. `sources` alone lists every source with its
 * passwords, MFA, and metadata at a glance. `sources <source>` shows one in
 * full: what each field becomes, how to export from it, and its caveats.
 */

import { Effect } from "effect";
import { Log } from "../../../lib/log.ts";
import { MainLayer, runCliEffect } from "../../../lib/runtime.ts";
import { bold, cyan, dim, green, red, yellow } from "../../../startup/color.ts";
import { exportPlatforms } from "../export/registry.ts";
import type { Carry, CarryLevel, SourceEntry } from "../types.ts";
import { userSchema } from "../validator.ts";
import { ACCOUNT_LINKING_NOTE, CUSTOM_SOURCES_URL, sources as builtIns } from "./registry.ts";
import { resolveSource } from "./resolve.ts";

export type SourcesOptions = {
  json?: boolean;
  /** Resolves a source path; the process's own when unset. */
  cwd?: string;
};

/** Every field the import schema declares: what Clerk stores. */
const SCHEMA_FIELDS: ReadonlySet<string> = new Set(Object.keys(userSchema.shape));

/** A line of output; `null` is a blank line. */
type Line = string | null;

const KINDS = [
  ["passwords", "Passwords"],
  ["mfa", "MFA"],
  ["metadata", "Metadata"],
] as const;

/**
 * Capped, not just measured: a description that rewrapped differently on every
 * terminal makes two runs of the same command look like different output. 80 is
 * the same width `--help` lays itself out at.
 */
const MAX_WIDTH = 80;

function outputWidth(): number {
  return Math.min(process.stderr.columns || MAX_WIDTH, MAX_WIDTH);
}

/**
 * A run of non-space characters, except that a backticked span counts as one
 * character run even when it contains spaces. Keeps `SELECT a, b FROM users`
 * whole: `log.info` pairs backticks per line, so a span broken across two lines
 * leaves an unmatched backtick on each and colours the wrong half of both.
 */
const WORD = /(?:`[^`]*`|\S)+/g;

/**
 * Wraps on whitespace. Safe to measure raw because the backtick spans
 * `log.info` highlights keep their backticks — the colour it adds is invisible
 * to width, and nothing here is coloured before wrapping.
 */
export function wrapText(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = "";

  for (const word of text.match(WORD) ?? []) {
    if (!line) line = word;
    else if (line.length + 1 + word.length <= width) line += ` ${word}`;
    else {
      lines.push(line);
      line = word;
    }
  }
  if (line) lines.push(line);

  return lines;
}

function levelMark(level: CarryLevel): string {
  if (level === "yes") return green("yes");
  if (level === "partial") return yellow("partial");
  return red("no");
}

/** The command that writes a file this source reads, when there is one. */
function exportCommand(entry: SourceEntry): string | undefined {
  const platform = exportPlatforms.find((candidate) => candidate.sourceKey === entry.key);
  return platform ? `clerk migrate export ${platform.key}` : undefined;
}

function toJson(entry: SourceEntry, custom?: string) {
  return {
    key: entry.key,
    label: entry.label,
    description: entry.description,
    ...(custom ? { path: custom } : {}),
    carries: entry.carries,
    export_command: exportCommand(entry) ?? null,
    fields: entry.transformer,
    defaults: entry.defaults ?? {},
    caveats: entry.caveats ?? [],
  };
}

function listLines(width: number): Line[] {
  const lines: Line[] = [];
  for (const line of wrapText(
    "A source maps one platform's export onto the fields Clerk imports. A file from " +
      "`clerk migrate export` names its own; anything else takes `--source <key|path>`.",
    width,
  )) {
    lines.push(line);
  }
  lines.push(null);

  const keyWidth = Math.max(...builtIns.map((entry) => entry.key.length)) + 2;
  lines.push(
    bold(
      `${"SOURCE".padEnd(keyWidth)}${"PASSWORDS".padEnd(11)}${"MFA".padEnd(9)}${"METADATA".padEnd(10)}`,
    ),
  );
  for (const entry of builtIns) {
    const cell = (carry: Carry, pad: number) =>
      levelMark(carry.level) + " ".repeat(Math.max(1, pad - carry.level.length));
    lines.push(
      `${cyan(entry.key.padEnd(keyWidth))}${cell(entry.carries.passwords, 11)}` +
        `${cell(entry.carries.mfa, 9)}${levelMark(entry.carries.metadata.level)}`,
    );
  }

  lines.push(null);
  for (const line of wrapText(ACCOUNT_LINKING_NOTE, width)) lines.push(dim(line));
  lines.push(null);
  lines.push("Run `clerk migrate sources <source>` for what each field becomes.");
  lines.push("Migrating from something else? Write a source and pass --source ./my-source.ts.");
  lines.push(`How to write one: ${CUSTOM_SOURCES_URL}`);
  return lines;
}

function detailLines(entry: SourceEntry, width: number, custom?: string): Line[] {
  const lines: Line[] = [];
  lines.push(
    `${cyan(bold(entry.key))}  ${entry.label}${custom ? dim(` (custom — ${custom})`) : ""}`,
  );
  for (const line of wrapText(entry.description, width)) lines.push(line);

  const command = exportCommand(entry);
  if (command) {
    lines.push(null);
    lines.push(`${bold("Export with")}  \`${command}\``);
  }

  lines.push(null);
  lines.push(bold("What comes across"));
  for (const [kind, label] of KINDS) {
    const carry = entry.carries[kind];
    lines.push(`  ${label.padEnd(10)}${levelMark(carry.level)}`);
    for (const line of wrapText(carry.note, width - 4)) lines.push(`    ${dim(line)}`);
  }

  const fields = Object.entries(entry.transformer);
  const fromWidth = Math.max(...fields.map(([from]) => from.length)) + 2;
  lines.push(null);
  lines.push(bold("Where each field lands"));
  for (const [from, to] of fields) {
    // A built-in maps some columns to keys its postTransform consumes. In a
    // source you wrote, the same is a column Clerk drops unless yours moves it.
    const note = SCHEMA_FIELDS.has(to)
      ? ""
      : custom
        ? yellow("  not a Clerk field: Clerk won't store it unless postTransform moves it")
        : dim("  not a Clerk field; the source handles it");
    lines.push(`  ${from.padEnd(fromWidth)}→ ${to}${note}`);
  }
  if (entry.defaults) {
    for (const [field, value] of Object.entries(entry.defaults)) {
      lines.push(dim(`  ${field} is always ${JSON.stringify(value)}`));
    }
  }

  if (entry.caveats?.length) {
    lines.push(null);
    lines.push(bold("Caveats"));
    for (const caveat of entry.caveats) {
      const [first, ...rest] = wrapText(caveat, width - 4);
      lines.push(`  - ${first ?? ""}`);
      for (const line of rest) lines.push(`    ${line}`);
    }
  }

  lines.push(null);
  for (const line of wrapText(ACCOUNT_LINKING_NOTE, width)) lines.push(dim(line));
  return lines;
}

const printLines = Effect.fn("migrate.sources.printLines")(function* (lines: Line[]) {
  const log = yield* Log;
  for (const line of lines) yield* line === null ? log.blank : log.info(line);
});

/** `clerk migrate sources [source]` as an Effect program. */
export const sourcesProgram = Effect.fn("migrate.sources")(function* (
  key: string | undefined,
  options: SourcesOptions = {},
) {
  const log = yield* Log;
  const width = outputWidth();

  if (key === undefined) {
    if (options.json) {
      yield* log.data(
        JSON.stringify(
          {
            sources: builtIns.map((entry) => toJson(entry)),
            account_linking: ACCOUNT_LINKING_NOTE,
          },
          null,
          2,
        ),
      );
      return;
    }
    yield* printLines(listLines(width));
    return;
  }

  // No gutter: this reads a static registry, it does not run anything.
  const resolved = yield* resolveSource(key, { cwd: options.cwd ?? process.cwd() });
  if (options.json) {
    yield* log.data(
      JSON.stringify(
        { ...toJson(resolved.entry, resolved.path), account_linking: ACCOUNT_LINKING_NOTE },
        null,
        2,
      ),
    );
    return;
  }
  yield* printLines(detailLines(resolved.entry, width, resolved.path ? key : undefined));
});

/**
 * Commander action for `clerk migrate sources`.
 */
export async function list(key: string | undefined, options: SourcesOptions = {}): Promise<void> {
  await runCliEffect(sourcesProgram(key, options), MainLayer);
}
