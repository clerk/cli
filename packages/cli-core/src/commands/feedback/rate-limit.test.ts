import { afterEach, describe, expect, test } from "bun:test";
import { Effect, Exit } from "effect";
import { _resetMode } from "../../startup/mode.ts";
import {
  FEEDBACK_DAILY_LIMIT,
  FEEDBACK_SENDS_FILE_NAME,
  FEEDBACK_WINDOW_MS,
} from "../../startup/constants.ts";
import type { MainServices } from "../../lib/runtime.ts";
import { runCommandEffect } from "../../test/lib/command.ts";
import { fakePlatform, inMemoryFileSystem } from "../../test/lib/platform.ts";
import {
  checkFeedbackRateLimit,
  readRecentFeedbackSends,
  recordFeedbackSend,
  type FeedbackSend,
} from "./rate-limit.ts";

const CONFIG_DIR = "/clerk";
const FILE = `${CONFIG_DIR}/cache/${FEEDBACK_SENDS_FILE_NAME}`;

afterEach(() => {
  _resetMode();
});

const NOW = 1_800_000_000_000;
const send = (
  sentAt: number,
  command: string | null = null,
  errorCode: string | null = null,
): FeedbackSend => ({ sentAt, command, errorCode });
const sends = (count: number): FeedbackSend[] =>
  Array.from({ length: count }, (_, i) => send(NOW - i * 1000));

describe("checkFeedbackRateLimit", () => {
  test("allows a report when nothing was sent recently", () => {
    expect(checkFeedbackRateLimit([], { command: "users list", errorCode: "x" })).toEqual({
      allowed: true,
    });
  });

  test("the daily limit is 50 reports", () => {
    expect(FEEDBACK_DAILY_LIMIT).toBe(50);
  });

  test("refuses at the daily limit and allows one below it", () => {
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
  test.each([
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
  test("a send marked daily-total-only never counts as a repeat", () => {
    const recent = [{ ...send(NOW, "users list", "not_linked"), dailyTotalOnly: true }];
    expect(
      checkFeedbackRateLimit(recent, { command: "users list", errorCode: "not_linked" }),
    ).toEqual({ allowed: true });
  });

  test("a send marked daily-total-only counts toward the daily limit", () => {
    const recent = [...sends(FEEDBACK_DAILY_LIMIT - 1), { ...send(NOW - 1), dailyTotalOnly: true }];
    expect(checkFeedbackRateLimit(recent, { command: null, errorCode: null })).toEqual({
      allowed: false,
      reason: "daily_limit",
    });
  });

  test("a recorded send without a code never counts as a repeat", () => {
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

  const run = async <A>(
    platform: ReturnType<typeof cache>,
    effect: Effect.Effect<A, never, MainServices>,
  ): Promise<A> => {
    const exit = await runCommandEffect(effect, platform.layer, "human");
    if (!Exit.isSuccess(exit)) throw new Error("expected the effect to succeed");
    return exit.value;
  };
  const read = (platform: ReturnType<typeof cache>, now: number) =>
    run(platform, readRecentFeedbackSends(now));
  const record = (platform: ReturnType<typeof cache>, entry: FeedbackSend) =>
    run(platform, recordFeedbackSend(entry));
  const withSends = (entries: unknown[]) => cache({ [FILE]: JSON.stringify({ sends: entries }) });

  test("a missing file is empty", async () => {
    expect(await read(cache(), NOW)).toEqual([]);
  });

  test("an unreadable file is empty", async () => {
    expect(await read(cache({ [FILE]: "{not json" }), NOW)).toEqual([]);
  });

  test("records a send and reads it back", async () => {
    const platform = cache();
    const entry = send(NOW, "users list", "not_linked");
    await record(platform, entry);
    expect(await read(platform, NOW)).toEqual([entry]);
    // Appends: a second send keeps the first.
    await record(platform, send(NOW + 1));
    expect(await read(platform, NOW + 1)).toHaveLength(2);
  });

  test("keeps the daily-total-only mark when read back", async () => {
    const platform = cache();
    const entry = { ...send(NOW, "users list", "not_linked"), dailyTotalOnly: true };
    await record(platform, entry);
    expect(await read(platform, NOW)).toEqual([entry]);
  });

  test("drops an entry whose daily-total-only mark is not a boolean", async () => {
    const platform = withSends([{ ...send(NOW), dailyTotalOnly: "yes" }, send(NOW - 1)]);
    expect(await read(platform, NOW)).toEqual([send(NOW - 1)]);
  });

  test("drops sends outside the window and malformed entries", async () => {
    const platform = withSends([
      send(NOW - FEEDBACK_WINDOW_MS), // exactly one window old: out
      send(NOW - FEEDBACK_WINDOW_MS + 1), // just inside
      { sentAt: "yesterday" },
      "garbage",
    ]);
    expect(await read(platform, NOW)).toEqual([send(NOW - FEEDBACK_WINDOW_MS + 1)]);
  });

  // A clock that jumped backwards makes recent sends look like the future.
  // They still count, and the window is measured from the newest send, so the
  // cap is not wiped by setting the clock back.
  test("a send dated after now still counts, and the window runs from the newest send", async () => {
    const later = NOW + 60 * 60 * 1000;
    const platform = withSends([send(later - FEEDBACK_WINDOW_MS), send(later - 1000), send(later)]);
    expect(await read(platform, NOW)).toEqual([send(later - 1000), send(later)]);
  });

  // A send recorded while the clock ran far ahead must not block reports
  // until real time catches up: a record more than one window ahead of now is
  // ignored, both as a send and as the end of the window.
  test("a send dated more than one window ahead of now is ignored", async () => {
    const yearAhead = NOW + 365 * 24 * 60 * 60 * 1000;
    const platform = withSends([
      send(NOW - 1000, "users list", "boom"),
      send(yearAhead, "users list", "boom"),
    ]);
    expect(await read(platform, NOW)).toEqual([send(NOW - 1000, "users list", "boom")]);
  });

  test("a full limit of sends dated a year ahead does not block a report now", async () => {
    const yearAhead = NOW + 365 * 24 * 60 * 60 * 1000;
    const platform = withSends(
      Array.from({ length: FEEDBACK_DAILY_LIMIT }, (_, i) =>
        send(yearAhead + i, "users list", "boom"),
      ),
    );
    expect(
      checkFeedbackRateLimit(await read(platform, NOW), {
        command: "users list",
        errorCode: "boom",
      }),
    ).toEqual({ allowed: true });
  });

  test("recording after a backward clock jump keeps the sends recorded before it", async () => {
    const platform = cache();
    const later = NOW + 60 * 60 * 1000;
    await record(platform, send(later));
    await record(platform, send(NOW));
    expect(await read(platform, NOW)).toEqual([send(NOW), send(later)]);
  });

  test("recording prunes what is outside the window", async () => {
    const platform = withSends([send(NOW - FEEDBACK_WINDOW_MS - 1)]);
    await record(platform, send(NOW));
    expect(await read(platform, NOW)).toEqual([send(NOW)]);
  });

  // A record cut short reads as empty, and the next write would then keep
  // only its own send. Sends racing each other may drop one another's
  // entries, but never the ones recorded before.
  test("a burst of parallel sends keeps every send recorded before it", async () => {
    const platform = withSends(sends(30));
    await run(
      platform,
      Effect.all(
        Array.from({ length: 200 }, (_, i) => recordFeedbackSend(send(NOW + 1 + i))),
        { concurrency: "unbounded" },
      ),
    );
    const recent = await read(platform, NOW + 200);
    expect(recent.filter((s) => s.sentAt <= NOW)).toHaveLength(30);
  });

  // Written whole to a temporary file and renamed into place, so a reader
  // sees the earlier record or the new one, never a partial file.
  test("a send is written to a temporary file and renamed over the record", async () => {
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
    await record(platform, send(NOW - 1));
    await record(platform, send(NOW));
    expect(written).toHaveLength(2);
    expect(written).not.toContain(FILE);
    expect(renamed).toEqual(written.map((temp) => [temp, FILE]));
    expect(Object.keys(files)).toEqual([FILE]);
    expect(await read(platform, NOW)).toEqual([send(NOW - 1), send(NOW)]);
  });

  test("a write that fails leaves no temporary file behind", async () => {
    const platform = cache({}, [FILE]);
    await record(platform, send(NOW));
    expect(Object.keys(platform.files)).toEqual([]);
  });
});
