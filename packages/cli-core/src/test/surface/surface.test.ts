/**
 * The command tree and shell completion match the surface recorded in
 * `surface.json`, except for the changes `breaking-changes.json` declares.
 * A failure prints the undeclared and the stale entries: declare a deliberate
 * change there with the reason for it, or fix the regression.
 */
import { expect, test } from "vitest";
import recorded from "./surface.json" with { type: "json" };
import { collectCommands, collectCompletions } from "./collect.ts";
import { declaredKeys, keysOf } from "./declared.ts";
import { diffCommands, diffCompletions, type Surface } from "./surface.ts";

const reference = recorded as unknown as Surface;

test("the command tree differs from the recording only by the declared changes", () => {
  const changes = diffCommands(reference.commands, collectCommands());
  expect(keysOf(changes)).toEqual(
    declaredKeys([
      "command-added",
      "command-removed",
      "command-changed",
      "option-added",
      "option-removed",
      "option-changed",
      "argument-changed",
    ]),
  );
});

test("shell completion differs from the recording only by the declared changes", () => {
  const changes = diffCompletions(reference.completions, collectCompletions(reference.commands));
  expect(keysOf(changes)).toEqual(declaredKeys(["completion-changed"]));
});
