import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { vi } from "vitest";
import { captureLog, forceMode, withLogLevel } from "../test/lib/effect.ts";
import { dim } from "./color.ts";
import { log, popPrefix, pushPrefix } from "./log.ts";

describe("log levels", () => {
  it.effect("debug messages are hidden at default info level", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* withLogLevel("info");
      log.debug("should be hidden");
      log.info("should be visible");
      expect(captured.stderr).toEqual(["should be visible"]);
    }),
  );

  it.effect("debug messages are shown at debug level", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* withLogLevel("debug");
      log.debug("visible debug");
      expect(captured.stderr.length).toBe(1);
      expect(captured.stderr[0]).toContain("visible debug");
    }),
  );

  it.effect("warn level hides info and debug", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* withLogLevel("warn");
      log.debug("hidden");
      log.info("hidden");
      log.warn("visible");
      log.error("visible");
      expect(captured.stderr.length).toBe(2);
    }),
  );

  it.effect("silent level hides everything", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* withLogLevel("silent");
      log.error("hidden");
      log.warn("hidden");
      log.info("hidden");
      log.debug("hidden");
      expect(captured.stderr).toEqual([]);
    }),
  );

  it.effect("data output is never filtered by log level", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* withLogLevel("silent");
      log.data("always visible");
      expect(captured.stdout).toEqual(["always visible"]);
    }),
  );
});

describe("withTag", () => {
  it.effect("prefixes messages with dim tag", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const tagged = log.withTag("api");
      tagged.info("request sent");
      expect(captured.stderr.length).toBe(1);
      expect(captured.stderr[0]).toContain("[api]");
      expect(captured.stderr[0]).toContain("request sent");
    }),
  );

  it.effect("nested tags combine with colon", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const tagged = log.withTag("http").withTag("request");
      tagged.info("GET /");
      expect(captured.stderr[0]).toContain("[http:request]");
      expect(captured.stderr[0]).toContain("GET /");
    }),
  );

  it.effect("respects log level", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* withLogLevel("warn");
      const tagged = log.withTag("api");
      tagged.info("hidden");
      tagged.warn("visible");
      expect(captured.stderr.length).toBe(1);
      expect(captured.stderr[0]).toContain("visible");
    }),
  );

  it.effect("data goes to stdout without tag prefix", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const tagged = log.withTag("api");
      tagged.data("raw output");
      expect(captured.stdout).toEqual(["raw output"]);
    }),
  );

  it.effect("preserves outer color after dim tag", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* forceMode("human");
      const tagged = log.withTag("api");
      tagged.error("broken");
      expect(captured.stderr).toHaveLength(1);
      const [output] = captured.stderr as [string];
      const tagEnd = output.indexOf("]");
      const afterTagBeforeMessage = output.slice(tagEnd + 1, output.indexOf("broken"));
      expect(afterTagBeforeMessage).not.toContain("\x1b[0m");
      expect(output).toContain("\x1b[22m");
    }),
  );
});

describe("inline highlighting", () => {
  it.effect("backtick spans are highlighted in cyan", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      // Styling only happens for humans; pinned so the runner's TTY doesn't decide.
      yield* forceMode("human");
      log.info("Run `clerk link` to continue");
      expect(captured.stderr.length).toBe(1);
      expect(captured.stderr[0]).toContain("\x1b[36m");
      expect(captured.stderr[0]).toContain("clerk link");
    }),
  );

  it.effect("does not use full ANSI reset that breaks outer styles", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      // Styling only happens for humans; pinned so the runner's TTY doesn't decide.
      yield* forceMode("human");
      log.info("Run `clerk link` then check");
      expect(captured.stderr).toHaveLength(1);
      const [output] = captured.stderr as [string];
      const beforeBacktick = output.indexOf("\x1b[36m");
      const afterBacktick = output.indexOf("clerk link") + "clerk link".length;
      const highlightRegion = output.slice(beforeBacktick, afterBacktick + 10);
      expect(highlightRegion).not.toContain("\x1b[0m");
    }),
  );
});

describe("blank", () => {
  it.effect("includes pipe prefix when inside intro/outro flow", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      pushPrefix();
      log.blank();
      popPrefix();
      expect(captured.stderr.length).toBe(1);
      expect(captured.stderr[0]).toContain("│");
    }),
  );
});

describe("raw", () => {
  it.effect("is never throttled for duplicate messages", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const payload = JSON.stringify({
        error: { code: "auth_required", message: "Not authenticated" },
      });
      log.raw(payload);
      log.raw(payload);
      log.raw(payload);
      expect(captured.stderr.length).toBe(3);
      expect(captured.stderr.every((line) => line === payload)).toBe(true);
    }),
  );
});

describe("agent mode", () => {
  function styledCalls() {
    log.info(dim("x"));
    log.info("use `clerk`");
    log.warn("w");
    log.withTag("api").info("tagged");
    pushPrefix();
    log.info("in gutter");
    log.blank();
    popPrefix();
  }

  it.effect("writes no escape codes", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* forceMode("agent");
      styledCalls();
      expect(captured.stderr).toEqual([
        "x",
        "use `clerk`",
        "w",
        "[api] tagged",
        "│  in gutter",
        "│",
      ]);
    }),
  );

  it.effect("humans still get styled output", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* forceMode("human");
      styledCalls();
      expect(captured.stderr.every((line) => line.includes("\x1b["))).toBe(true);
    }),
  );

  it.effect("NO_COLOR gives humans plain output", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* forceMode("human");
      vi.stubEnv("NO_COLOR", "1");
      styledCalls();
      expect(captured.stderr).toEqual([
        "x",
        "use `clerk`",
        "w",
        "[api] tagged",
        "│  in gutter",
        "│",
      ]);
    }),
  );

  it.effect("data passes through unaltered", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* forceMode("agent");
      const payload = JSON.stringify(
        [{ first_name: "Eve\x10\x90\x9b\x9d" }, { first_name: "Bob" }],
        null,
        2,
      );
      log.data(payload);
      expect(captured.stdout).toEqual([payload]);
    }),
  );

  it.effect("strips SGR with colon-separated parameters too", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* forceMode("agent");
      log.info("\x1b[38:2::255:0:0mred\x1b[0m and \x1b[4:3mcurly\x1b[0m");
      expect(captured.stderr).toEqual(["red and curly"]);
    }),
  );

  it.effect("keeps user text that contains C1 bytes or a lone ESC", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* forceMode("agent");
      log.warn("Skipped (Eve\x90): taken\nSkipped (Bob): taken");
      log.info("\x1b and");
      expect(captured.stderr).toEqual([
        "Skipped (Eve\x90): taken\nSkipped (Bob): taken",
        "\x1b and",
      ]);
    }),
  );
});
