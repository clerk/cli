import { afterEach, describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { useCaptureLog } from "../test/lib/stubs.ts";
import { setLogLevel } from "../startup/log.ts";
import { Log } from "./log.ts";

const run = (program: Effect.Effect<void, never, Log>) =>
  Effect.runSync(program.pipe(Effect.provide(Log.layer)));

describe("Log", () => {
  const captured = useCaptureLog();

  afterEach(() => {
    setLogLevel("info");
  });

  test("data writes to stdout", () => {
    run(Log.use((log) => log.data('{"ok":true}')));

    expect(captured.out).toBe('{"ok":true}');
    expect(captured.err).toBe("");
  });

  test("info and warn write to stderr", () => {
    run(
      Effect.gen(function* () {
        const log = yield* Log;
        yield* log.info("hello");
        yield* log.warn("careful");
      }),
    );

    expect(captured.out).toBe("");
    expect(captured.err).toContain("hello");
    expect(captured.err).toContain("careful");
  });

  test("raw writes to stderr verbatim, even below the info level", () => {
    setLogLevel("warn");
    run(Log.use((log) => log.raw("  session:")));

    expect(captured.out).toBe("");
    expect(captured.err).toBe("  session:");
  });

  test("ui writes pre-formatted text to stderr byte for byte", () => {
    run(Log.use((log) => log.ui("--> user.created\n")));

    expect(captured.out).toBe("");
    expect(captured.err).toBe("--> user.created\n");
  });

  test("debug is silent unless --verbose raised the level", () => {
    setLogLevel("info");
    run(Log.use((log) => log.debug("plapi: GET https://x")));
    expect(captured.err).toBe("");

    setLogLevel("debug");
    run(Log.use((log) => log.debug("plapi: GET https://x")));
    expect(captured.err).toContain("plapi: GET https://x");
  });
});
