/**
 * Runs the corpus against the live CLI and diffs it against the Commander
 * recording. The spec tree diff can't see how a line is parsed; this does.
 */

import { expect, test } from "vitest";
import recorded from "./argv-corpus.json" with { type: "json" };
import { type Answer, answer, CORPUS } from "./argv-corpus.ts";

const CLI = ["bun", `${import.meta.dirname}/../../cli.ts`];

/** Parse errors exit 2 with the `usage_error` code: a declared break. */
const usage: Answer = { exit: 2, answer: "usage_error" };

const CHANGED: Readonly<Record<string, Answer>> = {
  // Commander read the value as `--version`; it now reaches `--data`.
  "api /users -d -v is a value": { exit: 2, answer: "invalid_json" },
  "apps create myapp --json false": usage,
  "apps create --json=false myapp": usage,
  "apps create --no-json myapp": usage,
  "apps create -zv myapp": usage,
  "env pull --file": usage,
  "--mode human apps zz": { exit: 2, answer: "text" },
  "--mode agent apps zz": usage,
};

test("the recording covers the corpus", () => {
  expect(recorded.map((row) => row.argv)).toEqual(CORPUS);
});

test.concurrent.each(recorded)(
  "answers %j as recorded",
  async ({ argv, exit, answer: recordedAnswer }) => {
    const expected = CHANGED[argv.join(" ")] ?? { exit, answer: recordedAnswer };
    expect(await answer(CLI, argv)).toEqual(expected);
  },
  30_000,
);
