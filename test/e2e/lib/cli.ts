import { join } from "node:path";

/** The CLI's entry point, run from source. */
export const CLI_PATH = join(import.meta.dirname, "../../../packages/cli-core/src/cli.ts");

type ShellExpression = Parameters<typeof Bun.$>[1];

/** `bun <CLI_PATH> ` before a template's first part, `< /dev/null` after its last. */
function wrap(parts: readonly string[]): string[] {
  const wrapped = ["bun ", ` ${parts[0]}`, ...parts.slice(1)];
  wrapped[wrapped.length - 1] += " < /dev/null";
  return wrapped;
}

/**
 * A `Bun.$` template that runs the CLI from source with stdin read from
 * `/dev/null`: ``clerk`users list --json` `` runs `bun <CLI_PATH> users list --json`.
 *
 * Vitest's fork pool gives every worker a stdin pipe that never closes, and a
 * shell command inherits it. A command that reads a non-terminal stdin to its
 * end, such as `clerk api` without `-d` reading a request body, would wait
 * on it forever.
 */
export function clerk(strings: TemplateStringsArray, ...values: ShellExpression[]) {
  const parts = Object.assign(wrap(strings), { raw: wrap(strings.raw) });
  return Bun.$(parts as unknown as TemplateStringsArray, CLI_PATH, ...values);
}
