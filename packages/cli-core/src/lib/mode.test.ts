import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { forceMode } from "../test/lib/effect.ts";
import { Mode, type ModeInput } from "./mode.ts";

const currentMode = Effect.gen(function* () {
  return (yield* Mode).mode;
});

const resolve = (input: ModeInput) => currentMode.pipe(Effect.provide(Mode.layerFrom(input)));

describe("Mode.layerFrom", () => {
  it.effect("forced mode wins over env and TTY", () =>
    Effect.gen(function* () {
      expect(yield* resolve({ forced: "agent", env: { CLERK_MODE: "human" }, isTTY: true })).toBe(
        "agent",
      );
    }),
  );

  it.effect("CLERK_MODE overrides TTY detection", () =>
    Effect.gen(function* () {
      expect(yield* resolve({ forced: undefined, env: { CLERK_MODE: "agent" }, isTTY: true })).toBe(
        "agent",
      );
    }),
  );

  it.effect("Codex markers resolve to agent even with a TTY", () =>
    Effect.gen(function* () {
      expect(
        yield* resolve({ forced: undefined, env: { CODEX_SANDBOX: "seatbelt" }, isTTY: true }),
      ).toBe("agent");
    }),
  );

  it.effect.each([
    [true, "human"],
    [false, "agent"],
  ] as const)("TTY=%j resolves to %s", ([isTTY, expected]) =>
    Effect.gen(function* () {
      expect(yield* resolve({ forced: undefined, env: {}, isTTY })).toBe(expected);
    }),
  );

  it.effect("isAgent and isHuman follow the resolved mode", () =>
    Effect.gen(function* () {
      const mode = yield* Mode;
      expect([mode.isAgent, mode.isHuman]).toEqual([true, false]);
    }).pipe(Effect.provide(Mode.layerFrom({ forced: "agent", env: {}, isTTY: true }))),
  );
});

describe("Mode.layer", () => {
  it.effect("reads the mode the pre-action hook forced", () =>
    Effect.gen(function* () {
      yield* forceMode("agent");
      const mode = yield* currentMode.pipe(Effect.provide(Mode.layer));

      expect(mode).toBe("agent");
    }),
  );
});
