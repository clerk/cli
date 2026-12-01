import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { vi } from "vitest";
import { createProgram, runProgram } from "../../cli-program.ts";
import { getMode } from "../../startup/mode.ts";
import { captureLog, forceMode } from "../../test/lib/effect.ts";

// A --json starter is read by a program, so it runs in agent mode: sign-in, the app picker,
// relinking, and the starter's own questions all stand down instead of prompting mid-JSON.
describe("clerk init --starter --json", () => {
  // The run's failure is reported through `exit`, which records nothing here.
  const exit = (() => undefined) as unknown as (code: number) => never;

  const inHumanMode = (argv: readonly string[]) =>
    Effect.gen(function* () {
      yield* forceMode("human");
      yield* captureLog;
      // --accountless makes the action stop right after the hook (an iOS starter rejects it), so
      // a human-mode run never reaches a prompt; only the hook's effect is under test.
      yield* Effect.promise(() =>
        runProgram(createProgram(), [...argv, "--accountless"], { exit }),
      );
      return getMode();
    });

  it.effect("runs in agent mode", () =>
    Effect.gen(function* () {
      expect(yield* inHumanMode(["init", "--starter", "--framework", "ios", "--json"])).toBe(
        "agent",
      );
    }),
  );

  it.effect.each([
    {
      name: "without --starter",
      argv: ["init", "--json", "--dry-run", "--xcode-project", "/none"],
    },
    { name: "without --json", argv: ["init", "--starter", "--framework", "ios"] },
  ])("leaves the mode alone $name", ({ argv }) =>
    Effect.gen(function* () {
      expect(yield* inHumanMode(argv)).toBe("human");
    }),
  );

  it.effect("an explicit --mode wins", () =>
    Effect.gen(function* () {
      expect(
        yield* inHumanMode([
          "--mode",
          "human",
          "init",
          "--starter",
          "--framework",
          "ios",
          "--json",
        ]),
      ).toBe("human");
    }),
  );

  it.effect("an explicit CLERK_MODE wins", () =>
    Effect.gen(function* () {
      vi.stubEnv("CLERK_MODE", "human");
      expect(yield* inHumanMode(["init", "--starter", "--framework", "ios", "--json"])).toBe(
        "human",
      );
    }),
  );
});
