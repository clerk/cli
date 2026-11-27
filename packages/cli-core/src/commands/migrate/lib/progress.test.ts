import { describe, expect, test } from "bun:test";
import { formatProgress, formatRemaining, progressDisplay } from "./progress.ts";

describe("formatRemaining", () => {
  test.each([
    [9_000, "~9s"],
    [90_000, "~1m 30s"],
    [900_000, "~15m"],
    [500_000, "~8m 20s"],
    [7_500_000, "~2h 5m"],
  ])("%p ms -> %p", (ms, expected) => {
    expect(formatRemaining(ms)).toBe(expected);
  });
});

describe("formatProgress", () => {
  // 10,000 users at ~100 a second, 1% failing: the agreed mockup.
  test("draws an 80-column bar with the report under it", () => {
    const [bar, report] = formatProgress({
      total: 10_000,
      verb: "created",
      counts: { done: 7_500, ok: 7_425, failed: 75 },
      elapsedMs: 75_000,
    });

    expect(bar).toBe(`│  ${"█".repeat(54)}${"░".repeat(18)}  75%`);
    expect([...bar]).toHaveLength(80);
    expect(report).toBe("│  7,500/10,000 users  ·  ✓ 7,425 created  ·  ✗ 75 failed  ·  ~25s left");
  });

  test("shrinks the bar to a narrower terminal", () => {
    const [bar] = formatProgress({
      total: 100,
      verb: "created",
      counts: { done: 50, ok: 50, failed: 0 },
      elapsedMs: 0,
      columns: 60,
    });
    expect([...bar]).toHaveLength(60);
  });

  test.each([
    ["before there is a rate to go on", 1_000, 500],
    ["once every user is done", 10_000, 1_000],
  ])("gives no estimate %s", (_label, elapsedMs, done) => {
    const [, report] = formatProgress({
      total: 1_000,
      verb: "deleted",
      counts: { done, ok: done, failed: 0 },
      elapsedMs,
    });
    expect(report).not.toContain("left");
  });

  // Floored, so 999 of 1,000 never reads as finished.
  test("reads 100% only when every user is done", () => {
    const [bar] = formatProgress({
      total: 1_000,
      verb: "created",
      counts: { done: 999, ok: 999, failed: 0 },
      elapsedMs: 0,
    });
    expect(bar).toEndWith(" 99%");
    expect(bar).toContain("░");
  });
});

describe("progressDisplay", () => {
  const display = progressDisplay({ total: 100, verb: "created" });
  const counts = { done: 30, ok: 29, failed: 1 };

  test("starts at zero", () => {
    expect(display.initial).toEqual({ done: 0, ok: 0, failed: 0 });
  });

  // A log file gets a line per 10%, not a redraw per user.
  test.each([
    [0, 0],
    [9, 0],
    [10, 1],
    [99, 9],
    [100, 10],
  ])("%i of 100 done is milestone %i", (done, milestone) => {
    expect(display.milestone({ done, ok: done, failed: 0 })).toBe(milestone);
  });

  test("draws the gutter dim at a terminal", () => {
    const lines = display.render(counts, { elapsedMs: 0, tty: true });
    expect(lines.map((line) => Bun.stripANSI(line))).toEqual(
      formatProgress({ total: 100, verb: "created", counts, elapsedMs: 0 }),
    );
    expect(lines[0]).not.toBe(Bun.stripANSI(lines[0]!));
  });

  test("prints plain lines without a terminal", () => {
    expect(display.render(counts, { elapsedMs: 0, tty: false })).toEqual(
      formatProgress({ total: 100, verb: "created", counts, elapsedMs: 0 }),
    );
  });
});
