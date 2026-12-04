import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { vi } from "vitest";
import { forceMode } from "../test/lib/effect.ts";
import { renderBanner, shouldShowBanner } from "./banner.ts";
import { stubStderr } from "./terminal-test-helpers.ts";

const ESC = new RegExp(String.raw`\u001b\[[0-9;]*m`, "g");

describe("renderBanner", () => {
  const base = { version: "3.4.1", environment: "staging", truecolor: true };
  const plainLines = (environment?: string) =>
    renderBanner({ ...base, environment, color: false })
      .trimEnd()
      .split("\n");

  it("places the title, docs link, and version on the dot's rows", () => {
    const lines = plainLines("staging");
    expect(lines).toHaveLength(7);
    expect(lines[2]?.endsWith("   Clerk CLI")).toBe(true);
    expect(lines[3]?.endsWith("   https://clerk.com/docs")).toBe(true);
    expect(lines[4]?.endsWith("   v3.4.1 · staging")).toBe(true);
    expect([lines[0], lines[1], lines[5], lines[6]].join("")).not.toMatch(/[a-z]/i);
  });

  it("shows only the version when no environment is given", () => {
    expect(plainLines()[4]?.endsWith("   v3.4.1")).toBe(true);
  });

  it("emits no escape codes without color", () => {
    expect(renderBanner({ ...base, color: false })).not.toMatch(ESC);
  });

  it.each([
    { truecolor: true, escape: "\x1b[38;2;108;71;255m" },
    { truecolor: false, escape: "\x1b[38;5;99m" },
  ])("colors only the dot (truecolor=$truecolor)", ({ truecolor, escape }) => {
    const out = renderBanner({ ...base, color: true, truecolor });
    expect(out.split(escape)).toHaveLength(4);
    expect(out.replace(ESC, "")).toBe(renderBanner({ ...base, color: false }));
  });

  it("leaves the arc in the terminal's default foreground", () => {
    const lines = renderBanner({ ...base, color: true }).split("\n");
    expect(lines[0]).not.toMatch(ESC);
    expect(lines[6]).not.toMatch(ESC);
  });
});

describe("shouldShowBanner", () => {
  /** A person at a terminal outside CI who has not opted out. */
  const interactiveHuman = Effect.gen(function* () {
    yield* forceMode("human");
    stubStderr({ isTTY: true });
    vi.stubEnv("CI", undefined);
    vi.stubEnv("CLERK_NO_BANNER", undefined);
  });

  it.effect("shows for an interactive human", () =>
    Effect.gen(function* () {
      yield* interactiveHuman;
      expect(shouldShowBanner()).toBe(true);
    }),
  );

  it.effect("hides in agent mode", () =>
    Effect.gen(function* () {
      yield* interactiveHuman;
      yield* forceMode("agent");
      expect(shouldShowBanner()).toBe(false);
    }),
  );

  it.effect("hides when stderr is not a terminal", () =>
    Effect.gen(function* () {
      yield* interactiveHuman;
      stubStderr({ isTTY: false });
      expect(shouldShowBanner()).toBe(false);
    }),
  );

  it.effect.each(["CI", "CLERK_NO_BANNER"])("hides when %s is set", (key) =>
    Effect.gen(function* () {
      yield* interactiveHuman;
      vi.stubEnv(key, "1");
      expect(shouldShowBanner()).toBe(false);
    }),
  );
});
