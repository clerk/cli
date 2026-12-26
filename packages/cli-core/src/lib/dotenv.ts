/**
 * Minimal .env file parser and merger.
 * Preserves comments, blank lines, and key ordering when merging new values.
 */

import { join } from "node:path";

/**
 * Env file candidates in Next.js/Vite development load order (highest priority first).
 * Production/test variants (.env.production.local, .env.test.local) are excluded —
 * the CLI always runs in a development-setup context.
 */
export const ENV_FILE_CANDIDATES = [
  ".env.development.local",
  ".env.local",
  ".env.development",
  ".env",
] as const;

/**
 * Returns the first candidate from ENV_FILE_CANDIDATES that exists on disk,
 * or `fallback` if none do.
 */
export async function findExistingEnvFile(cwd: string, fallback: string): Promise<string> {
  for (const candidate of ENV_FILE_CANDIDATES) {
    if (await Bun.file(join(cwd, candidate)).exists()) return candidate;
  }
  return fallback;
}

export type EnvLine =
  | { type: "comment"; raw: string }
  | { type: "blank" }
  | { type: "entry"; key: string; value: string; raw: string };

const ENTRY_RE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/;

export function parseEnvFile(content: string): EnvLine[] {
  if (!content) return [];
  const normalized = content.replace(/\r\n?/g, "\n");
  const raw = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
  return raw.split("\n").map((line): EnvLine => {
    if (line.trim() === "") return { type: "blank" };
    const match = line.match(ENTRY_RE);
    if (!match) return { type: "comment", raw: line };
    const key = match[1]!;
    let value = match[2]!;
    // Strip surrounding quotes (allowing trailing whitespace/inline comment);
    // for unquoted values, drop trailing inline comments and trim
    const doubleQuoted = value.match(/^"((?:\\.|[^"\\])*)"\s*(?:#.*)?$/);
    const singleQuoted = !doubleQuoted ? value.match(/^'([^']*)'\s*(?:#.*)?$/) : null;
    if (doubleQuoted) {
      value = doubleQuoted[1]!;
    } else if (singleQuoted) {
      value = singleQuoted[1]!;
    } else {
      const commentIdx = value.search(/(?:^|\s)#/);
      if (commentIdx !== -1) value = value.slice(0, commentIdx);
      value = value.trim();
    }
    return { type: "entry", key, value, raw: line };
  });
}

export function mergeEnvVars(lines: EnvLine[], vars: Record<string, string>): EnvLine[] {
  const remaining = { ...vars };
  const result = lines.map((line): EnvLine => {
    if (line.type !== "entry" || !Object.hasOwn(vars, line.key)) return line;
    const value = vars[line.key]!;
    delete remaining[line.key];
    return { type: "entry", key: line.key, value, raw: `${line.key}=${value}` };
  });

  const toAppend = Object.entries(remaining);
  if (toAppend.length === 0) return result;

  // Add a Clerk section header if no Clerk keys existed in the original file
  const hadClerkKey = lines.some((l) => l.type === "entry" && l.key in vars);
  if (!hadClerkKey && result.length > 0) {
    result.push({ type: "blank" });
    result.push({ type: "comment", raw: "# Clerk" });
  }

  for (const [key, value] of toAppend) {
    result.push({ type: "entry", key, value, raw: `${key}=${value}` });
  }

  return result;
}

export function serializeEnvFile(lines: EnvLine[]): string {
  const out = lines
    .map((line) => {
      if (line.type === "blank") return "";
      if (line.type === "comment") return line.raw;
      return line.raw;
    })
    .join("\n");
  return out + "\n";
}
