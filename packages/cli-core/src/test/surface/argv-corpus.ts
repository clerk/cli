/**
 * Command lines whose meaning lives in how the line is parsed, not in the
 * spec tree: every option form, switches next to literal words, clusters, and
 * `--mode` with a parse error. `argv-corpus.json` records what the Commander
 * build did with each, as an exit code and what it answered with.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const CORPUS: readonly (readonly string[])[] = [
  ["api", "-XPOST", "/users"],
  ["api", "-X", "POST", "/users"],
  ["api", "-X=POST", "/users"],
  ["api", "--method=POST", "/users"],
  ["api", "--method", "POST", "/users"],
  ["api", "-dvalue", "/users"],
  ["api", "/users", "-d", "-v is a value"],
  ["migrate", "export", "auth0", "-y", "-o./vh.json"],
  ["migrate", "export", "auth0", "-yo", "vh.json"],
  ["migrate", "export", "auth0", "-yoshop.json"],
  ["apps", "create", "--json", "yes"],
  ["apps", "create", "--json", "false"],
  ["apps", "create", "myapp", "--json", "false"],
  ["apps", "create", "--json=false", "myapp"],
  ["apps", "create", "--no-json", "myapp"],
  ["apps", "create", "-zv", "myapp"],
  ["apps", "create", "myapp", "--json", "--json"],
  ["--verbose", "apps", "list"],
  ["apps", "--mode", "agent", "list"],
  ["apps", "list", "--mode=agent"],
  ["env", "pull", "--file", "a", "--file=b"],
  ["env", "pull", "--file"],
  ["--version", "yes"],
  ["-v"],
  ["-vh"],
  ["--mode", "human", "apps", "zz"],
  ["--mode", "agent", "apps", "zz"],
  ["mcp", "uninstall", "--client", "bogus"],
  ["mcp", "install", "--client=bogus"],
  // --input-json values are data, even when they look like flags.
  ["env", "pull", "--input-json", '{"file":"--help"}'],
  ["env", "pull", "--input-json", '{"file":"-h"}'],
  ["env", "pull", "--input-json", '{"file":"-v"}'],
  ["api", "/users", "--input-json", '{"data":"-h"}'],
  ["config", "pull", "--input-json", '{"keys":["--help"]}'],
  // Aliases, default subcommands, pass-through, `--` and negative numbers.
  // Nothing here may sign out or write: the keyring is outside the sandbox.
  ["imp", "user_123"],
  ["security", "--app", "app_x"],
  ["deploy"],
  ["mcp", "run", "--anything"],
  ["apps", "create", "--", "-v"],
  ["apps", "create", "--", "--json"],
  ["env", "pull", "--file", "-5"],
  ["api", "/users", "-d", "-5"],
];

export interface Answer {
  readonly exit: number;
  /** The error code, `version`, `help`, or `text` for any other output. */
  readonly answer: string;
}

const answerOf = (stdout: string, stderr: string): string => {
  const code = /"code":"([a-z_]+)"/.exec(stderr)?.[1];
  if (code) return code;
  if (/^\d+\.\d+\.\d+\S*\n$/.test(stdout)) return "version";
  if (stdout.startsWith("Usage:")) return "help";
  return "text";
};

/** Runs `command argv` signed out, in an empty directory, with stdin not a TTY. */
export async function answer(command: readonly string[], argv: readonly string[]): Promise<Answer> {
  const dir = mkdtempSync(join(tmpdir(), "clerk-argv-"));
  try {
    const proc = Bun.spawn([...command, ...argv], {
      cwd: dir,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        CLERK_CONFIG_DIR: join(dir, "config"),
        CLERK_TELEMETRY_DISABLED: "1",
      },
    });
    const [stdout, stderr, exit] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { exit, answer: answerOf(stdout, stderr) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
