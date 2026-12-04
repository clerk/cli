/**
 * The progress display for the import and undo loops: a bar on one line, the
 * counts on the next.
 *
 * Used instead of a spinner on purpose. A clack spinner puts stdin in raw mode
 * and calls `process.exit(0)` on Ctrl-C, so an interrupted import looked like
 * a finished one and `clerk migrate import … && rm -rf <export>` carried on.
 * This leaves stdin alone: Ctrl-C reaches the CLI's handler, in-flight
 * requests abort, and the process exits 130 (`.claude/rules/interrupts.md`).
 */

import type { Effect } from "effect";
import { dim } from "../../../startup/color.ts";
import type { ProgressDisplay } from "../../../lib/ui.ts";

export type ProgressCounts = { done: number; ok: number; failed: number };

/** Receives the counts as each user finishes. */
export type ProgressUpdate = (counts: ProgressCounts) => Effect.Effect<void>;

type ProgressLine = {
  total: number;
  /** What happened to the users counted in `ok`: "created", "finished", "deleted". */
  verb: string;
  counts: ProgressCounts;
  elapsedMs: number;
  /** Terminal columns; the bar fills the line up to 80. */
  columns?: number;
};

const MAX_WIDTH = 80;
/** No estimate until there is this much of a rate to go on. */
const ESTIMATE_AFTER_MS = 2000;

const GUTTER = "│  ";
const number = (value: number) => value.toLocaleString("en-US");

/** `~9s`, `~1m 30s`, `~15m`, `~2h 5m`. */
export function formatRemaining(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return `~${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    const rest = seconds % 60;
    return rest ? `~${minutes}m ${rest}s` : `~${minutes}m`;
  }
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `~${hours}h ${rest}m` : `~${hours}h`;
}

/** The bar line and the report line, without color. */
export function formatProgress(line: ProgressLine): [string, string] {
  const { total, verb, counts, elapsedMs } = line;
  const width = Math.min(MAX_WIDTH, line.columns ?? MAX_WIDTH);
  const fraction = total > 0 ? Math.min(1, counts.done / total) : 1;

  // Floored, so the bar reads full only when every user is done.
  const percent = `${Math.floor(fraction * 100)}%`.padStart(4);
  const cells = Math.max(10, width - GUTTER.length - 1 - percent.length);
  const filled = Math.floor(cells * fraction);
  const bar = `${GUTTER}${"█".repeat(filled)}${"░".repeat(cells - filled)} ${percent}`;

  const parts = [
    `${number(counts.done)}/${number(total)} users`,
    `✓ ${number(counts.ok)} ${verb}`,
    `✗ ${number(counts.failed)} failed`,
  ];
  if (elapsedMs >= ESTIMATE_AFTER_MS && counts.done > 0 && counts.done < total) {
    parts.push(`${formatRemaining(((total - counts.done) * elapsedMs) / counts.done)} left`);
  }
  return [bar, `${GUTTER}${parts.join("  ·  ")}`];
}

/**
 * The display `Output.withProgress` draws for `total` users.
 *
 * At a terminal, the two lines redraw in place. When stderr is not a terminal
 * (a log file, CI), the report line is printed at each 10% instead. An agent
 * gets nothing, as it got nothing from the spinner.
 */
export function progressDisplay(options: {
  total: number;
  verb: string;
}): ProgressDisplay<ProgressCounts> {
  // The gutter in the gray clack draws it in.
  const gutter = (line: string) => `${dim("│")}${line.slice(1)}`;
  return {
    initial: { done: 0, ok: 0, failed: 0 },
    render: (counts, { elapsedMs, columns, tty }) => {
      const lines = formatProgress({
        ...options,
        counts,
        elapsedMs,
        ...(columns ? { columns } : {}),
      });
      return tty ? lines.map(gutter) : lines;
    },
    milestone: (counts) => Math.floor((counts.done / Math.max(1, options.total)) * 10),
  };
}
