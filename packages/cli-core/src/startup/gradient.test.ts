import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { vi } from "vitest";
import { captureLog } from "../test/lib/effect.ts";
import { bold } from "./color.ts";
import { animateHeader, cursorRowsBelowHeader, hslToRgb, rgbTo256, shineText } from "./gradient.ts";
import { stubStderr } from "./terminal-test-helpers.ts";

const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;

function firstRgb(s: string): [number, number, number] {
  const m = s.match(/38;2;(\d+);(\d+);(\d+)/);
  if (!m) throw new Error("no truecolor escape found");
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

describe("hslToRgb", () => {
  it.each([
    { hue: 0, rgb: [255, 0, 0], name: "red" },
    { hue: 120, rgb: [0, 255, 0], name: "green" },
    { hue: 240, rgb: [0, 0, 255], name: "blue" },
  ])("hue $hue maps to $name", ({ hue, rgb }) => {
    expect(hslToRgb(hue, 1, 0.5)).toEqual(rgb as [number, number, number]);
  });

  it("clamps channels to the 0-255 byte range", () => {
    const [r, g, b] = hslToRgb(300, 1, 0.6);
    for (const channel of [r, g, b]) {
      expect(channel).toBeGreaterThanOrEqual(0);
      expect(channel).toBeLessThanOrEqual(255);
    }
  });
});

describe("rgbTo256", () => {
  it.each([
    { rgb: [0, 0, 0], idx: 16, name: "black to cube origin" },
    { rgb: [255, 255, 255], idx: 231, name: "white to cube apex" },
    { rgb: [255, 0, 0], idx: 196, name: "red to cube red" },
  ])("$name", ({ rgb, idx }) => {
    expect(rgbTo256(rgb[0]!, rgb[1]!, rgb[2]!)).toBe(idx);
  });
});

describe("shineText", () => {
  it("emits one truecolor escape per visible character and resets fg at the end", () => {
    const out = shineText("Hi", { truecolor: true });
    expect(count(out, "\x1b[38;2;")).toBe(2);
    expect(out.endsWith("\x1b[39m")).toBe(true);
    expect(out).toContain("H");
    expect(out).toContain("i");
  });

  it("flat base color (no center) paints every character the same color", () => {
    const out = shineText("abcd", { truecolor: true });
    const triples = [...out.matchAll(/38;2;(\d+;\d+;\d+)/g)].map((m) => m[1]);
    expect(triples).toHaveLength(4);
    expect(new Set(triples).size).toBe(1);
  });

  it("the reflex brightens characters near its center", () => {
    const flat = firstRgb(shineText("Next", { truecolor: true }));
    const lit = firstRgb(shineText("Next", { truecolor: true, center: 0 }));
    const sum = (c: [number, number, number]) => c[0] + c[1] + c[2];
    expect(sum(lit)).toBeGreaterThan(sum(flat));
  });

  it("the reflex is local, a far character is unaffected", () => {
    const flatFirst = firstRgb(shineText("Next", { truecolor: true }));
    const litLastFirst = firstRgb(shineText("Next", { truecolor: true, center: 1 }));
    expect(litLastFirst).toEqual(flatFirst);
  });

  it("uses the 256-color palette when truecolor is unavailable", () => {
    const out = shineText("Hi", { truecolor: false });
    expect(out).toContain("\x1b[38;5;");
    expect(out).not.toContain("\x1b[38;2;");
  });

  it("leaves spaces uncolored so the gutter stays clean", () => {
    const out = shineText("a b", { truecolor: true });
    expect(count(out, "\x1b[38;2;")).toBe(2);
    expect(out).toContain(" ");
  });

  it("a single character renders without a divide-by-zero blowup", () => {
    const out = shineText("X", { truecolor: true, center: 0 });
    expect(count(out, "\x1b[38;2;")).toBe(1);
    expect(out).toContain("X");
  });

  it.each([
    { label: "", name: "empty string" },
    { label: "   ", name: "whitespace only" },
  ])("$name emits no bare foreground reset that would clobber a surrounding color", ({ label }) => {
    const out = shineText(label, { truecolor: true });
    expect(out).toBe(label);
    expect(out).not.toContain("\x1b[39m");
  });
});

describe("animateHeader (non-interactive)", () => {
  const nonInteractive = Effect.gen(function* () {
    stubStderr({ isTTY: false });
    return yield* captureLog;
  });

  it.live("emits the fallback-styled header once with no in-place redraw escapes", () =>
    Effect.gen(function* () {
      const captured = yield* nonInteractive;
      yield* Effect.promise(() =>
        animateHeader({ prefix: "", label: "Next steps", fallback: bold }),
      );
      expect(captured.stderr).toHaveLength(1);
      const line = captured.stderr[0]!;
      expect(line).toBe(`${bold("Next steps")}\n`);
      expect(line).not.toContain("\r");
      expect(line).not.toContain("\x1b[?25l");
    }),
  );

  it.live("preserves a caller-supplied gutter prefix", () =>
    Effect.gen(function* () {
      const captured = yield* nonInteractive;
      yield* Effect.promise(() =>
        animateHeader({ prefix: "│  ", label: "Next steps", fallback: bold }),
      );
      expect(captured.stderr[0]).toBe(`│  ${bold("Next steps")}\n`);
    }),
  );

  it.live("prints the header and body together in one write", () =>
    Effect.gen(function* () {
      const captured = yield* nonInteractive;
      yield* Effect.promise(() =>
        animateHeader({
          prefix: "",
          label: "Next steps",
          fallback: bold,
          body: "   → a\n   → b\n",
        }),
      );
      expect(captured.stderr).toHaveLength(1);
      expect(captured.stderr[0]).toBe(`${bold("Next steps")}\n   → a\n   → b\n`);
    }),
  );
});

// The animation runs on real timers (`intervalMs`), so these tests use `it.live`.
describe("animateHeader (interactive gating)", () => {
  /** A truecolor terminal outside CI with no colour overrides. */
  const interactiveTerminal = Effect.gen(function* () {
    stubStderr({ isTTY: true });
    vi.stubEnv("CI", undefined);
    vi.stubEnv("COLORTERM", "truecolor");
    return yield* captureLog;
  });

  const run = Effect.promise(() =>
    animateHeader({ prefix: "", label: "Hi", fallback: bold, frames: 2, intervalMs: 1 }),
  );

  it.live("animates on an interactive TTY and balances cursor hide/restore", () =>
    Effect.gen(function* () {
      const captured = yield* interactiveTerminal;
      yield* run;
      expect(captured.err).toContain("\r");
      expect(captured.err).toContain("\x1b[?25l");
      expect(captured.err).toContain("\x1b[?25h");
    }),
  );

  it.live("prints the body before sweeping the header so it never looks hung", () =>
    Effect.gen(function* () {
      const captured = yield* interactiveTerminal;
      yield* Effect.promise(() =>
        animateHeader({
          prefix: "",
          label: "Hi",
          fallback: bold,
          body: "   → a\n   → b\n",
          frames: 2,
          intervalMs: 1,
        }),
      );
      const out = captured.err;
      expect(out).toContain("→ a");
      expect(out).toContain("→ b");
      // The body is written before the first in-place header redraw (\r).
      expect(out.indexOf("→ a")).toBeLessThan(out.indexOf("\r"));
      // The cursor steps up to the header (1 + 2 body newlines) and back down.
      expect(out).toContain("\x1b[3A");
      expect(out).toContain("\x1b[3B");
    }),
  );

  it.live("steps up by the WRAPPED row count so a long line never strands the header", () =>
    Effect.gen(function* () {
      const captured = yield* interactiveTerminal;
      stubStderr({ columns: 20 });
      const body = `   → ${"x".repeat(40)}\n   → short\n`; // first line wraps at 20 cols
      const expected = cursorRowsBelowHeader(body, 20); // 1 + 2 newlines + 2 wrap rows = 5
      expect(expected).toBeGreaterThan(3); // would have been a too-small 3 before the fix
      yield* Effect.promise(() =>
        animateHeader({ prefix: "", label: "Hi", fallback: bold, body, frames: 2, intervalMs: 1 }),
      );
      expect(captured.err).toContain(`\x1b[${expected}A`);
      expect(captured.err).toContain(`\x1b[${expected}B`);
    }),
  );

  it.live("NO_COLOR disables the animation (plain fallback, no redraw)", () =>
    Effect.gen(function* () {
      const captured = yield* interactiveTerminal;
      vi.stubEnv("NO_COLOR", "1");
      yield* run;
      expect(captured.err).not.toContain("\r");
      expect(captured.err).not.toContain("\x1b[?25l");
    }),
  );

  it.live.each([
    { force: "0", name: "FORCE_COLOR=0" },
    { force: "false", name: "FORCE_COLOR=false" },
    { force: "", name: "FORCE_COLOR=''" },
  ])("$name does not override NO_COLOR", ({ force }) =>
    Effect.gen(function* () {
      const captured = yield* interactiveTerminal;
      vi.stubEnv("NO_COLOR", "1");
      vi.stubEnv("FORCE_COLOR", force);
      yield* run;
      expect(captured.err).not.toContain("\r");
    }),
  );

  it.live("FORCE_COLOR=1 forces the animation even with NO_COLOR set", () =>
    Effect.gen(function* () {
      const captured = yield* interactiveTerminal;
      vi.stubEnv("NO_COLOR", "1");
      vi.stubEnv("FORCE_COLOR", "1");
      yield* run;
      expect(captured.err).toContain("\r");
    }),
  );

  it.live("falls back to a plain write when the block is taller than the terminal", () =>
    Effect.gen(function* () {
      const captured = yield* interactiveTerminal;
      stubStderr({ rows: 5 });
      yield* Effect.promise(() =>
        animateHeader({
          prefix: "",
          label: "Hi",
          fallback: bold,
          // 5 newlines → rowsBelow = 6, which exceeds rows = 5
          body: "a\nb\nc\nd\ne\n",
          frames: 2,
          intervalMs: 1,
        }),
      );
      expect(captured.err).not.toContain("\r");
      expect(captured.err).not.toContain("\x1b[?25l");
      expect(captured.err).toContain("a");
    }),
  );
});

describe("cursorRowsBelowHeader", () => {
  it("counts one row per newline when nothing wraps", () => {
    // header newline (1) + two body newlines = 3
    expect(cursorRowsBelowHeader("step1\nstep2\n", 80)).toBe(3);
  });

  it("adds a row for each wrapped line", () => {
    // a 25-wide line at columns=10 spans 3 visual rows → +2 over its newline
    const line = "x".repeat(25);
    expect(cursorRowsBelowHeader(`${line}\n`, 10)).toBe(1 + 1 + 2);
  });

  it("ignores ANSI when measuring width", () => {
    // 8 visible chars wrapped in color codes must not count as wrapped at cols=20
    expect(cursorRowsBelowHeader("\x1b[36mabcdefgh\x1b[0m\n", 20)).toBe(2);
  });

  it("falls back to newline count when columns is unknown", () => {
    expect(cursorRowsBelowHeader("x".repeat(200) + "\n", undefined)).toBe(2);
  });
});
