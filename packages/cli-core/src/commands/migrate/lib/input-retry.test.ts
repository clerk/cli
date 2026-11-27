/**
 * `withInputRetry` — the loop that puts a credential prompt back up when the
 * far end rejects what it was given.
 */

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Effect, Exit } from "effect";
import { MigrateError, toFailure, UsageError } from "../../../lib/errors.ts";
import type { MainServices } from "../../../lib/runtime.ts";
import { EXIT_CODE, UserAbortError as PromptCancel } from "../../../startup/errors.ts";
import { failureOf, fakePlatform } from "../../../test/lib/platform.ts";
import { useCaptureLog } from "../../../test/lib/stubs.ts";
import { promptDbUrl, resolveDbUrl, withDbConnection } from "../export/db-options.ts";
import { driveEffect, realFileSystem } from "../test-helpers.ts";
import { setAssumeYes } from "./assume-yes.ts";
import { withInputRetry } from "./input-retry.ts";
import { terminal } from "./terminal.ts";

const captured = useCaptureLog();

const CONFIG = {
  platform: "authjs",
  envVar: "AUTHJS_DB_URL",
  prompt: "Auth.js database connection string",
} as const;

const FIRST = "libsql://typo.turso.io?authToken=t";
const SECOND = "libsql://right.turso.io?authToken=t";

const rejected = () => new UsageError({ message: "Could not reach it" });

/** Answers to the masked prompt, consumed in order. */
let answers: string[] = [];
let cancelPrompt = false;
let mode: "human" | "agent" = "human";

/** Runs `program` with the prompt answered from `answers`, on the real disk. */
async function run<A, E>(program: Effect.Effect<A, E, MainServices>) {
  return driveEffect(
    program,
    fakePlatform({
      fileSystem: realFileSystem(),
      password: async (options) => {
        if (cancelPrompt) throw new PromptCancel();
        const answer = answers.shift();
        if (answer === undefined) throw new Error(`unscripted prompt: ${options.message}`);
        return answer;
      },
    }).layer,
    { mode },
  );
}

/** The failure the global handler would report, failing the test on success. */
async function fails<A, E>(program: Effect.Effect<A, E, MainServices>) {
  const exit = await run(program);
  if (Exit.isSuccess(exit)) throw new Error("expected the program to fail");
  return toFailure(failureOf(exit));
}

/** The program's value, failing the test on failure. */
async function succeeds<A, E>(program: Effect.Effect<A, E, MainServices>): Promise<A> {
  const exit = await run(program);
  if (Exit.isFailure(exit)) throw new Error(toFailure(failureOf(exit)).message);
  return exit.value;
}

// Whether this process has a terminal is not what most of these tests are about.
const realTerminal = terminal.available;

beforeEach(() => {
  mode = "human";
  setAssumeYes(false);
  answers = [];
  cancelPrompt = false;
  terminal.available = () => true;
});

afterAll(() => {
  terminal.available = realTerminal;
  setAssumeYes(false);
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
  test("fails rather than asking again when there is no terminal to ask on", async () => {
    terminal.available = () => false;
    answers = [SECOND];
    const { work } = until();

    expect((await fails(withInputRetry(FIRST, promptDbUrl(CONFIG), work))).message).toBe(
      "Could not reach it",
    );
    expect(answers).toEqual([SECOND]);
  });

  test("returns the first result without prompting when the work succeeds", async () => {
    const { seen, work } = until();

    const { value, input } = await succeeds(withInputRetry(SECOND, promptDbUrl(CONFIG), work));

    expect(value).toBe("rows");
    expect(input).toBe(SECOND);
    expect(seen).toEqual([SECOND]);
  });

  test("asks again after a failure and runs with the new input", async () => {
    answers = [SECOND];
    const { seen, work } = until();

    const { value } = await succeeds(withInputRetry(FIRST, promptDbUrl(CONFIG), work));

    expect(value).toBe("rows");
    expect(seen).toEqual([FIRST, SECOND]);
    // The operator has to be told what was wrong with a string they cannot see.
    expect(captured.err).toContain("Could not reach it");
  });

  // Later steps run against the credential that worked, not the one first tried
  // — a Firebase export reads its project id off the key that Google accepted.
  test("reports the input that finally worked", async () => {
    answers = [SECOND];

    const { input } = await succeeds(withInputRetry(FIRST, promptDbUrl(CONFIG), until().work));

    expect(input).toBe(SECOND);
  });

  test("keeps asking until an input works", async () => {
    answers = [FIRST, FIRST, SECOND];
    const { seen, work } = until();

    await succeeds(withInputRetry(FIRST, promptDbUrl(CONFIG), work));

    expect(seen).toHaveLength(4);
  });

  // Cancelling the prompt is an answer: it ends the command rather than looping
  // on a question the operator has already declined.
  test("lets a cancelled prompt out of the loop", async () => {
    cancelPrompt = true;

    expect((await fails(withInputRetry(FIRST, promptDbUrl(CONFIG), until().work))).kind).toBe(
      "abort",
    );
  });

  test("fails without prompting when there is nobody to ask", async () => {
    mode = "agent";
    const { seen, work } = until();

    expect((await fails(withInputRetry(FIRST, promptDbUrl(CONFIG), work))).kind).toBe("cli");
    expect(seen).toHaveLength(1);
  });

  // `--json` is non-interactive by contract, even when a human is at the TTY.
  test("fails without prompting under --json", async () => {
    const { seen, work } = until();

    await fails(withInputRetry(FIRST, promptDbUrl(CONFIG), work, { json: true }));

    expect(seen).toHaveLength(1);
  });

  // `-y` is a human on a TTY who could be asked and said not to. Agent mode
  // cannot reach the prompt at all; this one can and declines to, so it needs
  // its own check rather than riding on the mode assertion above.
  test("fails without prompting when `-y` said not to ask", async () => {
    setAssumeYes(true);
    const { seen, work } = until();

    await fails(withInputRetry(FIRST, promptDbUrl(CONFIG), work));

    expect(seen).toHaveLength(1);
  });

  // Another credential would not fix an outage, a 429 or a refused connection.
  test.each([
    ["a refused connection", "Could not reach x"],
    ["a 503", "Auth0 returned 503 listing users"],
  ])("does not ask again after %s", async (_label, message) => {
    const { seen, work } = until(() => new MigrateError({ message }));

    const failure = await fails(withInputRetry(FIRST, promptDbUrl(CONFIG), work));

    expect(failure.message).toBe(message);
    expect(seen).toHaveLength(1);
  });

  // A bug inside the work, or an interrupt, is not a wrong answer to a prompt.
  test("does not retry a defect", async () => {
    let attempts = 0;

    const failure = await fails(
      withInputRetry(FIRST, promptDbUrl(CONFIG), () =>
        Effect.suspend(() => {
          attempts++;
          return Effect.die(new TypeError("undefined is not a function"));
        }),
      ),
    );

    expect(failure.kind).toBe("unexpected");
    expect(attempts).toBe(1);
  });
});

describe("resolveDbUrl", () => {
  test("does not prompt under --json, even with a human at the TTY", async () => {
    answers = [FIRST];

    expect((await fails(resolveDbUrl({ json: true }, CONFIG))).message).toMatch(
      /cannot prompt here/,
    );
    expect(answers).toEqual([FIRST]);
  });

  // `-y` is "do not prompt", at a terminal too.
  test("does not prompt under -y, even with a human at the TTY", async () => {
    answers = [FIRST];
    setAssumeYes(true);

    expect((await fails(resolveDbUrl({}, CONFIG))).message).toMatch(/cannot prompt here/);
    expect(answers).toEqual([FIRST]);
  });
});

// Only the connect proves the connection string. A failure after it is not a
// wrong string, so it is not asked for again, and it is not a usage error.
describe("withDbConnection", () => {
  const sqlite = () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "clerk-dbconn-")), "db.sqlite");
    new Database(file, { create: true }).close();
    return file;
  };

  test("asks again when the connection fails, then runs the work once", async () => {
    answers = [sqlite()];
    let runs = 0;

    const value = await succeeds(
      withDbConnection("./no-such-dir/missing.sqlite", CONFIG, {}, () =>
        Effect.sync(() => {
          runs++;
          return "rows";
        }),
      ),
    );

    expect(value).toBe("rows");
    expect(runs).toBe(1);
    expect(answers).toEqual([]);
  });

  test("does not ask again when the read fails after connecting, and exits 1", async () => {
    answers = [sqlite()];

    const failure = await fails(
      withDbConnection(sqlite(), CONFIG, {}, (client) =>
        client.query("SELECT * FROM no_such_table"),
      ),
    );

    expect(failure.kind).toBe("cli");
    expect(failure.kind === "cli" && failure.exitCode).toBe(EXIT_CODE.GENERAL);
    expect(failure.message).toContain("no_such_table");
    expect(answers).toHaveLength(1);
  });
});
