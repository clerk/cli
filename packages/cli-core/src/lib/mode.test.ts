import { afterEach, describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { _resetMode, setMode } from "../startup/mode.ts";
import { Mode, type ModeInput } from "./mode.ts";

const resolve = (input: ModeInput) =>
  Effect.runSync(
    Effect.gen(function* () {
      return (yield* Mode).mode;
    }).pipe(Effect.provide(Mode.layerFrom(input))),
  );

describe("Mode.layerFrom", () => {
  test("forced mode wins over env and TTY", () => {
    expect(resolve({ forced: "agent", env: { CLERK_MODE: "human" }, isTTY: true })).toBe("agent");
  });

  test("CLERK_MODE overrides TTY detection", () => {
    expect(resolve({ forced: undefined, env: { CLERK_MODE: "agent" }, isTTY: true })).toBe("agent");
  });

  test("Codex markers resolve to agent even with a TTY", () => {
    expect(resolve({ forced: undefined, env: { CODEX_SANDBOX: "seatbelt" }, isTTY: true })).toBe(
      "agent",
    );
  });

  test.each([
    [true, "human"],
    [false, "agent"],
  ] as const)("TTY=%p resolves to %s", (isTTY, expected) => {
    expect(resolve({ forced: undefined, env: {}, isTTY })).toBe(expected);
  });

  test("isAgent and isHuman follow the resolved mode", () => {
    const flags = Effect.runSync(
      Effect.gen(function* () {
        const mode = yield* Mode;
        return [mode.isAgent, mode.isHuman];
      }).pipe(Effect.provide(Mode.layerFrom({ forced: "agent", env: {}, isTTY: true }))),
    );

    expect(flags).toEqual([true, false]);
  });
});

describe("Mode.layer", () => {
  afterEach(() => {
    _resetMode();
  });

  test("reads the mode the pre-action hook forced", () => {
    setMode("agent");

    const mode = Effect.runSync(
      Effect.gen(function* () {
        return (yield* Mode).mode;
      }).pipe(Effect.provide(Mode.layer)),
    );

    expect(mode).toBe("agent");
  });
});
