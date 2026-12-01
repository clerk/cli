/**
 * Malformed invocations end the way `surface.json` recorded (exit code, and
 * whether stderr carries the JSON error envelope), except for the changes
 * `breaking-changes.json` declares. Each probe runs the real entry point in a
 * child process with no TTY, so the CLI is in agent mode as a script sees it.
 */
import { expect, test } from "vitest";
import recorded from "./surface.json" with { type: "json" };
import { declaredKeys, keysOf } from "./declared.ts";
import { recordExits } from "./record.ts";
import { diffExits, type Surface } from "./surface.ts";

const reference = recorded as unknown as Surface;

test("parse errors exit as recorded, except for the declared changes", async () => {
  const exits = await recordExits(reference.exits.map((e) => [...e.argv]));
  expect(keysOf(diffExits(reference.exits, exits))).toEqual(declaredKeys(["exit-changed"]));
}, 120_000);
