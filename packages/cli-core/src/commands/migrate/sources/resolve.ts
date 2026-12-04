/**
 * Resolving `--source`: a built-in key, or a path to a source you wrote.
 *
 * Apart from the registry because loading a source someone wrote reads their
 * file and imports it, which the startup-time registry must not do.
 */

import { createHash } from "node:crypto";
import path from "node:path";
import { Effect, FileSystem } from "effect";
import { UsageError } from "../../../lib/errors.ts";
import type { SourceEntry } from "../types.ts";
import { loadCustomSource } from "./load-custom.ts";
import { isSourcePath, registerCustomSource, sourceKeys, sources } from "./registry.ts";

/** A resolved `--source`: its key, and for a custom one, the file's content hash. */
export type ResolvedSource = { key: string; entry: SourceEntry; path?: string; hash?: string };

/**
 * Resolves `--source`: a built-in key, or a path to a source you wrote,
 * resolved against `cwd`.
 *
 * A custom source is keyed by a hash of its file as well as its key, so an
 * edited source is a different source when a re-run decides whether to
 * continue an earlier import.
 *
 * Fails with a usage error for an unknown key, listing the valid ones.
 */
export const resolveSource = Effect.fn("migrate.resolveSource")(function* (
  value: string,
  options: { cwd: string },
) {
  if (isSourcePath(value)) {
    const fs = yield* FileSystem.FileSystem;
    const resolved = path.resolve(options.cwd, value);
    // Hashed first, and loaded by that hash: the record names the very code
    // that maps the users, even if the file was edited since a last load.
    // Only a file: loadCustomSource reports a missing path or a directory.
    const info = yield* fs.stat(resolved).pipe(Effect.option);
    const hash =
      info._tag === "Some" && info.value.type === "File"
        ? yield* fs.readFile(resolved).pipe(
            Effect.map((bytes) => createHash("sha256").update(bytes).digest("hex")),
            Effect.orElseSucceed(() => undefined),
          )
        : undefined;
    const entry = yield* loadCustomSource(value, {
      cwd: options.cwd,
      reservedKeys: sourceKeys(),
      ...(hash ? { version: hash } : {}),
    });
    registerCustomSource(entry);
    return { key: entry.key, entry, path: resolved, hash } satisfies ResolvedSource;
  }

  const entry = sources.find((candidate) => candidate.key === value);
  if (!entry) {
    return yield* new UsageError({
      message:
        `Unknown source "${value}". Valid sources: ${sourceKeys().join(", ")}.\n` +
        "For a platform with no built-in, pass the path to a source you wrote, e.g. --source ./my-source.ts.",
      examples: [{ command: "clerk migrate sources", description: "List the built-in sources" }],
    });
  }
  return { key: entry.key, entry } satisfies ResolvedSource;
});
