import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import {
  FEEDBACK_DAILY_LIMIT,
  FEEDBACK_SENDS_FILE_NAME,
  FEEDBACK_WINDOW_MS,
} from "../../startup/constants.ts";
import type { MainServices } from "../../lib/runtime.ts";
import { runCommand } from "../../test/lib/effect.ts";
import { fakePlatform, inMemoryFileSystem } from "../../test/lib/platform.ts";
import {
  checkFeedbackRateLimit,
  readRecentFeedbackSends,
  recordFeedbackSend,
  type FeedbackSend,
} from "./rate-limit.ts";

const CONFIG_DIR = "/clerk";
const FILE = `${CONFIG_DIR}/cache/${FEEDBACK_SENDS_FILE_NAME}`;

const NOW = 1_800_000_000_000;
const send = (
  sentAt: number,
  command: string | null = null,
  errorCode: string | null = null,
): FeedbackSend => ({ sentAt, command, errorCode });
const sends = (count: number): FeedbackSend[] =>
  Array.from({ length: count }, (_, i) => send(NOW - i * 1000));

describe("checkFeedbackRateLimit", () => {
  it("allows a report when nothing was sent recently", () => {
    expect(checkFeedbackRateLimit([], { command: "users list", errorCode: "x" })).toEqual({
      allowed: true,
    });
  });

  it("the daily limit is 50 reports", () => {
    expect(FEEDBACK_DAILY_LIMIT).toBe(50);
  });

  it("refuses at the daily limit and allows one below it", () => {
    const report = { command: null, errorCode: null };
    expect(checkFeedbackRateLimit(sends(FEEDBACK_DAILY_LIMIT - 1), report)).toEqual({
      allowed: true,
    });
    expect(checkFeedbackRateLimit(sends(FEEDBACK_DAILY_LIMIT), report)).toEqual({
      allowed: false,
      reason: "daily_limit",
    });
  });

  // The repeat check applies only when both fields are present on both sides,
  // so a report about a command that merely did the wrong thing is never
  // collapsed with another.
  it.each([
    ["same command and code", "users list", "not_linked", false],
    ["same command, different code", "users list", "api_error", true],
    ["different command, same code", "apps list", "not_linked", true],
    ["no command on the new report", null, "not_linked", true],
    ["no code on the new report", "users list", null, true],
  ])("%s → allowed %p", (_label, command, errorCode, allowed) => {
    const recent = [send(NOW, "users list", "not_linked")];
    const verdict = checkFeedbackRateLimit(recent, { command, errorCode });
    expect(verdict.allowed).toBe(allowed);
    if (!verdict.allowed) expect(verdict.reason).toBe("repeat");
  });

  // A send the endpoint refused (a 4xx) was not stored, so it never blocks a
  // retry about the same command and code; it still counts toward the
  // daily total.
  it("a send marked daily-total-only never counts as a repeat", () => {
    const recent = [{ ...send(NOW, "users list", "not_linked"), dailyTotalOnly: true }];
    expect(
      checkFeedbackRateLimit(recent, { command: "users list", errorCode: "not_linked" }),
    ).toEqual({ allowed: true });
  });

  it("a send marked daily-total-only counts toward the daily limit", () => {
    const recent = [...sends(FEEDBACK_DAILY_LIMIT - 1), { ...send(NOW - 1), dailyTotalOnly: true }];
    expect(checkFeedbackRateLimit(recent, { command: null, errorCode: null })).toEqual({
      allowed: false,
      reason: "daily_limit",
    });
  });

  it("a recorded send without a code never counts as a repeat", () => {
    const recent = [send(NOW, "users list", null)];
    expect(
      checkFeedbackRateLimit(recent, { command: "users list", errorCode: "not_linked" }),
    ).toEqual({ allowed: true });
  });
});

describe("the sends file", () => {
  /**
   * The cache directory under `CLERK_CONFIG_DIR`, over `files`, with the
   * paths whose writes fail, as a read-only directory would.
   */
  const cache = (files: Record<string, string> = {}, unwritable: string[] = []) =>
    fakePlatform({ env: { CLERK_CONFIG_DIR: CONFIG_DIR }, files, unwritable });

  const run = Effect.fnUntraced(function* <A>(
    platform: ReturnType<typeof cache>,
    effect: Effect.Effect<A, never, MainServices>,
  ) {
    const exit = yield* runCommand(effect, platform.layer);
    if (!Exit.isSuccess(exit)) throw new Error("expected the effect to succeed");
    return exit.value;
  });
  const read = (platform: ReturnType<typeof cache>, now: number) =>
    run(platform, readRecentFeedbackSends(now));
  const record = (platform: ReturnType<typeof cache>, entry: FeedbackSend) =>
    run(platform, recordFeedbackSend(entry));
  const withSends = (entries: unknown[]) => cache({ [FILE]: JSON.stringify({ sends: entries }) });

  it.effect("a missing file is empty", () =>
    Effect.gen(function* () {
      expect(yield* read(cache(), NOW)).toEqual([]);
    }),
  );

  it.effect("an unreadable file is empty", () =>
    Effect.gen(function* () {
      expect(yield* read(cache({ [FILE]: "{not json" }), NOW)).toEqual([]);
    }),
  );

  it.effect("records a send and reads it back", () =>
    Effect.gen(function* () {
      const platform = cache();
      const entry = send(NOW, "users list", "not_linked");
      yield* record(platform, entry);
      expect(yield* read(platform, NOW)).toEqual([entry]);
      // Appends: a second send keeps the first.
      yield* record(platform, send(NOW + 1));
      expect(yield* read(platform, NOW + 1)).toHaveLength(2);
    }),
  );

  it.effect("keeps the daily-total-only mark when read back", () =>
    Effect.gen(function* () {
      const platform = cache();
      const entry = { ...send(NOW, "users list", "not_linked"), dailyTotalOnly: true };
      yield* record(platform, entry);
      expect(yield* read(platform, NOW)).toEqual([entry]);
    }),
  );

  it.effect("drops an entry whose daily-total-only mark is not a boolean", () =>
    Effect.gen(function* () {
      const platform = withSends([{ ...send(NOW), dailyTotalOnly: "yes" }, send(NOW - 1)]);
      expect(yield* read(platform, NOW)).toEqual([send(NOW - 1)]);
    }),
  );

  it.effect("drops sends outside the window and malformed entries", () =>
    Effect.gen(function* () {
      const platform = withSends([
        send(NOW - FEEDBACK_WINDOW_MS), // exactly one window old: out
        send(NOW - FEEDBACK_WINDOW_MS + 1), // just inside
        { sentAt: "yesterday" },
        "garbage",
      ]);
      expect(yield* read(platform, NOW)).toEqual([send(NOW - FEEDBACK_WINDOW_MS + 1)]);
    }),
  );

  // A clock that jumped backwards makes recent sends look like the future.
  // They still count, and the window is measured from the newest send, so the
  // cap is not wiped by setting the clock back.
  it.effect("a send dated after now still counts, and the window runs from the newest send", () =>
    Effect.gen(function* () {
      const later = NOW + 60 * 60 * 1000;
      const platform = withSends([
        send(later - FEEDBACK_WINDOW_MS),
        send(later - 1000),
        send(later),
      ]);
      expect(yield* read(platform, NOW)).toEqual([send(later - 1000), send(later)]);
    }),
  );

  // A send recorded while the clock ran far ahead must not block reports
  // until real time catches up: a record more than one window ahead of now is
  // ignored, both as a send and as the end of the window.
  it.effect("a send dated more than one window ahead of now is ignored", () =>
    Effect.gen(function* () {
      const yearAhead = NOW + 365 * 24 * 60 * 60 * 1000;
      const platform = withSends([
        send(NOW - 1000, "users list", "boom"),
        send(yearAhead, "users list", "boom"),
      ]);
      expect(yield* read(platform, NOW)).toEqual([send(NOW - 1000, "users list", "boom")]);
    }),
  );

  it.effect("a full limit of sends dated a year ahead does not block a report now", () =>
    Effect.gen(function* () {
      const yearAhead = NOW + 365 * 24 * 60 * 60 * 1000;
      const platform = withSends(
        Array.from({ length: FEEDBACK_DAILY_LIMIT }, (_, i) =>
          send(yearAhead + i, "users list", "boom"),
        ),
      );
      expect(
        checkFeedbackRateLimit(yield* read(platform, NOW), {
          command: "users list",
          errorCode: "boom",
        }),
      ).toEqual({ allowed: true });
    }),
  );

  it.effect("recording after a backward clock jump keeps the sends recorded before it", () =>
    Effect.gen(function* () {
      const platform = cache();
      const later = NOW + 60 * 60 * 1000;
      yield* record(platform, send(later));
      yield* record(platform, send(NOW));
      expect(yield* read(platform, NOW)).toEqual([send(NOW), send(later)]);
    }),
  );

  it.effect("recording prunes what is outside the window", () =>
    Effect.gen(function* () {
      const platform = withSends([send(NOW - FEEDBACK_WINDOW_MS - 1)]);
      yield* record(platform, send(NOW));
      expect(yield* read(platform, NOW)).toEqual([send(NOW)]);
    }),
  );

  // A record cut short reads as empty, and the next write would then keep
  // only its own send. Sends racing each other may drop one another's
  // entries, but never the ones recorded before.
  it.effect("a burst of parallel sends keeps every send recorded before it", () =>
    Effect.gen(function* () {
      const platform = withSends(sends(30));
      yield* run(
        platform,
        Effect.all(
          Array.from({ length: 200 }, (_, i) => recordFeedbackSend(send(NOW + 1 + i))),
          { concurrency: "unbounded" },
        ),
      );
      const recent = yield* read(platform, NOW + 200);
      expect(recent.filter((s) => s.sentAt <= NOW)).toHaveLength(30);
    }),
  );

  // Written whole to a temporary file and renamed into place, so a reader
  // sees the earlier record or the new one, never a partial file.
  it.effect("a send is written to a temporary file and renamed over the record", () =>
    Effect.gen(function* () {
      const files: Record<string, string> = {};
      const memory = inMemoryFileSystem(files);
      const written: string[] = [];
      const renamed: Array<[string, string]> = [];
      const platform = fakePlatform({
        env: { CLERK_CONFIG_DIR: CONFIG_DIR },
        fileSystem: {
          ...memory,
          writeFileString: (path, data, options) => {
            written.push(path);
            return memory.writeFileString(path, data, options);
          },
          rename: (from, to) => {
            renamed.push([from, to]);
            return memory.rename(from, to);
          },
        },
      });
      yield* record(platform, send(NOW - 1));
      yield* record(platform, send(NOW));
      expect(written).toHaveLength(2);
      expect(written).not.toContain(FILE);
      expect(renamed).toEqual(written.map((temp) => [temp, FILE]));
      expect(Object.keys(files)).toEqual([FILE]);
      expect(yield* read(platform, NOW)).toEqual([send(NOW - 1), send(NOW)]);
    }),
  );

  it.effect("a write that fails leaves no temporary file behind", () =>
    Effect.gen(function* () {
      const platform = cache({}, [FILE]);
      yield* record(platform, send(NOW));
      expect(Object.keys(platform.files)).toEqual([]);
    }),
  );
});
