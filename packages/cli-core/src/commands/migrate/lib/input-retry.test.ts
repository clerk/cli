/**
 * `withInputRetry` — the loop that puts a credential prompt back up when the
 * far end rejects what it was given.
 */

import { describe, expect, it } from "@effect/vitest";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Effect, Exit } from "effect";
import { MigrateError, toFailure, UsageError } from "../../../lib/errors.ts";
import type { MainServices } from "../../../lib/runtime.ts";
import { EXIT_CODE, UserAbortError as PromptCancel } from "../../../startup/errors.ts";
import { failureOf, fakePlatform } from "../../../test/lib/platform.ts";
import { captureLog } from "../../../test/lib/effect.ts";
import { promptDbUrl, resolveDbUrl, withDbConnection } from "../export/db-options.ts";
import { drive, realFileSystem, assumeYes, withoutTerminal } from "../test-helpers.ts";
import { withInputRetry } from "./input-retry.ts";

const CONFIG = {
  platform: "authjs",
  envVar: "AUTHJS_DB_URL",
  prompt: "Auth.js database connection string",
} as const;

const FIRST = "libsql://typo.turso.io?authToken=t";
const SECOND = "libsql://right.turso.io?authToken=t";

const rejected = () => new UsageError({ message: "Could not reach it" });

/** How the run is driven: the masked prompt's answers (consumed in order), a cancel, the mode. */
interface Script {
  readonly answers?: string[];
  readonly cancel?: boolean;
  readonly mode?: "human" | "agent";
}

/** Runs `program` with the prompt answered from `answers`, on the real disk. */
const run = <A, E>(
  program: Effect.Effect<A, E, MainServices>,
  { answers = [], cancel = false, mode = "human" }: Script = {},
) =>
  drive(
    program,
    fakePlatform({
      fileSystem: realFileSystem(),
      password: async (options) => {
        if (cancel) throw new PromptCancel();
        const answer = answers.shift();
        if (answer === undefined) throw new Error(`unscripted prompt: ${options.message}`);
        return answer;
      },
    }).layer,
    { mode },
  );

/** The failure the global handler would report, failing the test on success. */
const fails = <A, E>(program: Effect.Effect<A, E, MainServices>, script?: Script) =>
  Effect.gen(function* () {
    const exit = yield* run(program, script);
    if (Exit.isSuccess(exit)) throw new Error("expected the program to fail");
    return toFailure(failureOf(exit));
  });

/** The program's value, failing the test on failure. */
const succeeds = <A, E>(program: Effect.Effect<A, E, MainServices>, script?: Script) =>
  Effect.gen(function* () {
    const exit = yield* run(program, script);
    if (Exit.isFailure(exit)) throw new Error(toFailure(failureOf(exit)).message);
    return exit.value;
  });

/** Work that fails with `failure` until it is given `SECOND`, counting attempts. */
const until = (failure: () => UsageError | MigrateError = rejected) => {
  const seen: string[] = [];
  const work = (url: string) =>
    Effect.suspend(() => {
      seen.push(url);
      return url === SECOND ? Effect.succeed("rows") : Effect.fail(failure());
    });
  return { seen, work };
};

describe("withInputRetry", () => {
  // `CLERK_MODE=human` with no terminal: a prompt would fail to open one and spin.
  it.effect("fails rather than asking again when there is no terminal to ask on", () =>
    Effect.gen(function* () {
      yield* captureLog;
      yield* withoutTerminal;
      const answers = [SECOND];
      const { work } = until();

      expect(
        (yield* fails(withInputRetry(FIRST, promptDbUrl(CONFIG), work), { answers })).message,
      ).toBe("Could not reach it");
      expect(answers).toEqual([SECOND]);
    }),
  );

  it.effect("returns the first result without prompting when the work succeeds", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { seen, work } = until();

      const { value, input } = yield* succeeds(withInputRetry(SECOND, promptDbUrl(CONFIG), work));

      expect(value).toBe("rows");
      expect(input).toBe(SECOND);
      expect(seen).toEqual([SECOND]);
    }),
  );

  it.effect("asks again after a failure and runs with the new input", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const { seen, work } = until();

      const { value } = yield* succeeds(withInputRetry(FIRST, promptDbUrl(CONFIG), work), {
        answers: [SECOND],
      });

      expect(value).toBe("rows");
      expect(seen).toEqual([FIRST, SECOND]);
      // The operator has to be told what was wrong with a string they cannot see.
      expect(captured.err).toContain("Could not reach it");
    }),
  );

  // Later steps run against the credential that worked, not the one first tried
  // — a Firebase export reads its project id off the key that Google accepted.
  it.effect("reports the input that finally worked", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { input } = yield* succeeds(withInputRetry(FIRST, promptDbUrl(CONFIG), until().work), {
        answers: [SECOND],
      });

      expect(input).toBe(SECOND);
    }),
  );

  it.effect("keeps asking until an input works", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { seen, work } = until();

      yield* succeeds(withInputRetry(FIRST, promptDbUrl(CONFIG), work), {
        answers: [FIRST, FIRST, SECOND],
      });

      expect(seen).toHaveLength(4);
    }),
  );

  // Cancelling the prompt is an answer: it ends the command rather than looping
  // on a question the operator has already declined.
  it.effect("lets a cancelled prompt out of the loop", () =>
    Effect.gen(function* () {
      yield* captureLog;
      expect(
        (yield* fails(withInputRetry(FIRST, promptDbUrl(CONFIG), until().work), { cancel: true }))
          .kind,
      ).toBe("abort");
    }),
  );

  it.effect("fails without prompting when there is nobody to ask", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { seen, work } = until();

      expect(
        (yield* fails(withInputRetry(FIRST, promptDbUrl(CONFIG), work), { mode: "agent" })).kind,
      ).toBe("cli");
      expect(seen).toHaveLength(1);
    }),
  );

  // `--json` is non-interactive by contract, even when a human is at the TTY.
  it.effect("fails without prompting under --json", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { seen, work } = until();

      yield* fails(withInputRetry(FIRST, promptDbUrl(CONFIG), work, { json: true }));

      expect(seen).toHaveLength(1);
    }),
  );

  // `-y` is a human on a TTY who could be asked and said not to. Agent mode
  // cannot reach the prompt at all; this one can and declines to, so it needs
  // its own check rather than riding on the mode assertion above.
  it.effect("fails without prompting when `-y` said not to ask", () =>
    Effect.gen(function* () {
      yield* captureLog;
      yield* assumeYes();
      const { seen, work } = until();

      yield* fails(withInputRetry(FIRST, promptDbUrl(CONFIG), work));

      expect(seen).toHaveLength(1);
    }),
  );

  // Another credential would not fix an outage, a 429 or a refused connection.
  it.effect.each([
    ["a refused connection", "Could not reach x"],
    ["a 503", "Auth0 returned 503 listing users"],
  ] as const)("does not ask again after %s", ([, message]) =>
    Effect.gen(function* () {
      yield* captureLog;
      const { seen, work } = until(() => new MigrateError({ message }));

      const failure = yield* fails(withInputRetry(FIRST, promptDbUrl(CONFIG), work));

      expect(failure.message).toBe(message);
      expect(seen).toHaveLength(1);
    }),
  );

  // A bug inside the work, or an interrupt, is not a wrong answer to a prompt.
  it.effect("does not retry a defect", () =>
    Effect.gen(function* () {
      yield* captureLog;
      let attempts = 0;

      const failure = yield* fails(
        withInputRetry(FIRST, promptDbUrl(CONFIG), () =>
          Effect.suspend(() => {
            attempts++;
            return Effect.die(new TypeError("undefined is not a function"));
          }),
        ),
      );

      expect(failure.kind).toBe("unexpected");
      expect(attempts).toBe(1);
    }),
  );
});

describe("resolveDbUrl", () => {
  it.effect("does not prompt under --json, even with a human at the TTY", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const answers = [FIRST];

      expect((yield* fails(resolveDbUrl({ json: true }, CONFIG), { answers })).message).toMatch(
        /cannot prompt here/,
      );
      expect(answers).toEqual([FIRST]);
    }),
  );

  // `-y` is "do not prompt", at a terminal too.
  it.effect("does not prompt under -y, even with a human at the TTY", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const answers = [FIRST];
      yield* assumeYes();

      expect((yield* fails(resolveDbUrl({}, CONFIG), { answers })).message).toMatch(
        /cannot prompt here/,
      );
      expect(answers).toEqual([FIRST]);
    }),
  );
});

// Only the connect proves the connection string. A failure after it is not a
// wrong string, so it is not asked for again, and it is not a usage error.
describe("withDbConnection", () => {
  const sqlite = () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "clerk-dbconn-")), "db.sqlite");
    new Database(file, { create: true }).close();
    return file;
  };

  it.effect("asks again when the connection fails, then runs the work once", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const answers = [sqlite()];
      let runs = 0;

      const value = yield* succeeds(
        withDbConnection("./no-such-dir/missing.sqlite", CONFIG, {}, () =>
          Effect.sync(() => {
            runs++;
            return "rows";
          }),
        ),
        { answers },
      );

      expect(value).toBe("rows");
      expect(runs).toBe(1);
      expect(answers).toEqual([]);
    }),
  );

  it.effect("does not ask again when the read fails after connecting, and exits 1", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const answers = [sqlite()];

      const failure = yield* fails(
        withDbConnection(sqlite(), CONFIG, {}, (client) =>
          client.query("SELECT * FROM no_such_table"),
        ),
        { answers },
      );

      expect(failure.kind).toBe("cli");
      expect(failure.kind === "cli" && failure.exitCode).toBe(EXIT_CODE.GENERAL);
      expect(failure.message).toContain("no_such_table");
      expect(answers).toHaveLength(1);
    }),
  );
});
