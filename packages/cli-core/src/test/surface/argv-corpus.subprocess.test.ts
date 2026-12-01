/**
 * Runs the corpus against the live CLI and diffs it against the Commander
 * recording. The spec tree diff can't see how a line is parsed; this does.
 */

import { expect, test } from "vitest";
import recorded from "./argv-corpus.json" with { type: "json" };
import { type Answer, answer, CORPUS } from "./argv-corpus.ts";

const CLI = ["bun", `${import.meta.dirname}/../../cli.ts`];

interface Change extends Answer {
  readonly reason: string;
}

/** Parse errors exit 2 with the `usage_error` code: a declared break. */
const usage: Change = { exit: 2, answer: "usage_error", reason: "parse errors exit 2" };

const CHANGED: Readonly<Record<string, Change>> = {
  "api /users -d -v is a value": {
    exit: 2,
    answer: "invalid_json",
    reason: "Commander read the value as --version; it now reaches --data",
  },
  'env pull --input-json {"file":"-v"}': {
    exit: 1,
    answer: "not_linked",
    reason: "Commander read the JSON value as --version; it now reaches --file",
  },
  "apps create myapp --json false": usage,
  "apps create --json=false myapp": usage,
  "apps create --no-json myapp": usage,
  "apps create -zv myapp": usage,
  "env pull --file": usage,
  "--mode human apps zz": { exit: 2, answer: "text", reason: "parse errors exit 2" },
  "--mode agent apps zz": usage,
};

test("the recording covers the corpus", () => {
  expect(recorded.map((row) => row.argv)).toEqual(CORPUS);
});

test.concurrent.each(recorded)(
  "answers %j as recorded",
  async ({ argv, exit, answer: recordedAnswer }) => {
    const changed = CHANGED[argv.join(" ")];
    const expected = changed
      ? { exit: changed.exit, answer: changed.answer }
      : { exit, answer: recordedAnswer };
    expect(await answer(CLI, argv)).toEqual(expected);
  },
  30_000,
);
