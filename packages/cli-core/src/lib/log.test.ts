import { expect, layer } from "@effect/vitest";
import { Effect } from "effect";
import { captureLog, withLogLevel } from "../test/lib/effect.ts";
import { Log } from "./log.ts";

layer(Log.layer)("Log", (it) => {
  it.effect("data writes to stdout", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* Log.use((log) => log.data('{"ok":true}'));

      expect(captured.out).toBe('{"ok":true}');
      expect(captured.err).toBe("");
    }),
  );

  it.effect("info and warn write to stderr", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const log = yield* Log;
      yield* log.info("hello");
      yield* log.warn("careful");

      expect(captured.out).toBe("");
      expect(captured.err).toContain("hello");
      expect(captured.err).toContain("careful");
    }),
  );

  it.effect("raw writes to stderr verbatim, even below the info level", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* withLogLevel("warn");
      yield* Log.use((log) => log.raw("  session:"));

      expect(captured.out).toBe("");
      expect(captured.err).toBe("  session:");
    }),
  );

  it.effect("ui writes pre-formatted text to stderr byte for byte", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* Log.use((log) => log.ui("--> user.created\n"));

      expect(captured.out).toBe("");
      expect(captured.err).toBe("--> user.created\n");
    }),
  );

  it.effect("debug is silent unless --verbose raised the level", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* withLogLevel("info");
      yield* Log.use((log) => log.debug("plapi: GET https://x"));
      expect(captured.err).toBe("");

      yield* withLogLevel("debug");
      yield* Log.use((log) => log.debug("plapi: GET https://x"));
      expect(captured.err).toContain("plapi: GET https://x");
    }),
  );
});
