import { dirname } from "node:path";
import { Effect, FileSystem } from "effect";
import { ProjectFileError } from "../../lib/errors.ts";
import { Log } from "../../lib/log.ts";

/**
 * Prints `value` as pretty JSON to stdout, or writes it to `output` (creating
 * its directory, as `Bun.write` does) and confirms with `writtenLabel`.
 */
export const printOrWriteJson = Effect.fn("config.printOrWriteJson")(function* (
  value: unknown,
  output: string | undefined,
  writtenLabel: string,
) {
  const log = yield* Log;
  const json = JSON.stringify(value, null, 2);

  if (!output) return yield* log.data(json);

  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(dirname(output), { recursive: true }).pipe(
    Effect.andThen(fs.writeFileString(output, json + "\n")),
    Effect.mapError((cause) => new ProjectFileError({ path: output, cause })),
  );
  yield* log.success(`${writtenLabel} written to ${output}`);
});
