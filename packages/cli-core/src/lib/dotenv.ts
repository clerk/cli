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

const ENTRY_RE = /^(export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;

export function parseEnvFile(content: string): EnvLine[] {
  if (!content) return [];
  const raw = content.endsWith("\n") ? content.slice(0, -1) : content;
  return raw.split("\n").map((line): EnvLine => {
    if (line.trim() === "") return { type: "blank" };
    const match = line.match(ENTRY_RE);
    if (!match) return { type: "comment", raw: line };
    const key = match[2]!;
    let value = match[3]!;
    // Strip surrounding quotes
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    return { type: "entry", key, value, raw: line };
  });
}

/**
 * Reads the values in an env file, joining a quoted value that spans lines,
 * such as a pasted PEM. `parseEnvFile` keeps one entry per line so files can be
 * rewritten in place; it only sees the first line of such a value.
 */
export function readEnvValues(content: string): Record<string, string> {
  const values: Record<string, string> = {};
  const lines = parseEnvFile(content);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.type !== "entry") continue;
    values[line.key] = line.value;
    const opening = line.raw.slice(line.raw.indexOf("=") + 1);
    const quote = opening[0];
    if ((quote !== '"' && quote !== "'") || (opening.length > 1 && opening.endsWith(quote))) {
      continue;
    }
    const parts = [opening.slice(1)];
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j]!;
      const text = next.type === "blank" ? "" : next.raw;
      if (text.endsWith(quote)) {
        parts.push(text.slice(0, -1));
        values[line.key] = parts.join("\n");
        i = j;
        break;
      }
      parts.push(text);
    }
  }
  return values;
}

export function mergeEnvVars(lines: EnvLine[], vars: Record<string, string>): EnvLine[] {
  const remaining = { ...vars };
  const result = lines.map((line): EnvLine => {
    if (line.type !== "entry" || !(line.key in remaining)) return line;
    const value = remaining[line.key]!;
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
