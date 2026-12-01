import { describe, expect, it } from "@effect/vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Exit } from "effect";
import { captureLog, forceMode } from "../test/lib/effect.ts";
import type { Mode } from "../startup/mode.ts";
import {
  _resetAgentHostStateProbe,
  type HostCapabilityDetails,
} from "../startup/host-execution.ts";
import { HostCapability } from "./host-execution.ts";

const SANDBOX_WARNING = "Host-only Clerk state or capabilities may be unavailable in agent mode";

type Combinator = "network" | "homeFs" | "keychain" | "browserLaunch" | "listen";

const run = <A, E>(
  combinator: Combinator,
  details: HostCapabilityDetails,
  effect: Effect.Effect<A, E>,
) =>
  Effect.exit(HostCapability.use((host) => host[combinator](details, effect))).pipe(
    Effect.provide(HostCapability.layer),
  );

/**
 * The `log.*` output of a run in `mode` that hasn't probed host state or
 * warned about the sandbox yet. That warn-once state lives in the Effect-free
 * `startup/host-execution.ts`, so it is cleared on both sides of the test.
 */
const freshRun = (mode: Mode = "agent") =>
  Effect.gen(function* () {
    yield* Effect.acquireRelease(Effect.sync(_resetAgentHostStateProbe), () =>
      Effect.sync(_resetAgentHostStateProbe),
    );
    yield* forceMode(mode);
    return yield* captureLog;
  });

/** A temp dir removed when the test's scope closes. */
const tempDir = Effect.acquireRelease(
  Effect.promise(async () => mkdtemp(join(tmpdir(), "clerk-host-capability-test-"))),
  (dir) => Effect.promise(async () => rm(dir, { recursive: true, force: true })),
);

describe("HostCapability", () => {
  it.effect.each<Combinator>(["network", "homeFs", "keychain"])(
    "%s observes a permission failure and passes the original error through",
    (combinator) =>
      Effect.gen(function* () {
        const captured = yield* freshRun();
        const error = new Error("EACCES: permission denied");

        const exit = yield* run(combinator, { operation: "read" }, Effect.fail(error));

        expect(exit).toStrictEqual(Exit.fail(error));
        expect(captured.err).toContain(SANDBOX_WARNING);
      }),
  );

  // A browser launch or loopback bind only fails for host reasons, so any
  // failure is a sandbox signal.
  it.effect.each<Combinator>(["browserLaunch", "listen"])(
    "%s treats any failure as a sandbox signal",
    (combinator) =>
      Effect.gen(function* () {
        const captured = yield* freshRun();
        const error = new Error("spawn-failed");

        const exit = yield* run(combinator, { operation: "open" }, Effect.fail(error));

        expect(exit).toStrictEqual(Exit.fail(error));
        expect(captured.err).toContain(SANDBOX_WARNING);
      }),
  );

  it.effect("a best-effort failure is not observed", () =>
    Effect.gen(function* () {
      const captured = yield* freshRun();
      const error = new Error("EACCES: permission denied");

      const exit = yield* run(
        "network",
        { operation: "connect", bestEffort: true },
        Effect.fail(error),
      );

      expect(exit).toStrictEqual(Exit.fail(error));
      expect(captured.err).not.toContain(SANDBOX_WARNING);
    }),
  );

  it.effect("a network failure that is not permission-like is not a sandbox signal", () =>
    Effect.gen(function* () {
      const captured = yield* freshRun();
      const exit = yield* run(
        "network",
        { operation: "connect" },
        Effect.fail(new Error("ECONNREFUSED")),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      expect(captured.err).not.toContain(SANDBOX_WARNING);
    }),
  );

  it.effect("success passes the value through", () =>
    Effect.gen(function* () {
      const captured = yield* freshRun();
      expect(yield* run("network", { operation: "connect" }, Effect.succeed(42))).toStrictEqual(
        Exit.succeed(42),
      );
      expect(captured.err).not.toContain(SANDBOX_WARNING);
    }),
  );

  it.effect("homeFs probes the target's directory before running", () =>
    Effect.gen(function* () {
      const captured = yield* freshRun();
      // A directory nested under a regular file can never be created, so the
      // probe fails even though the wrapped effect succeeds.
      const dir = yield* tempDir;
      yield* Effect.promise(async () => writeFile(join(dir, "file"), ""));
      const target = join(dir, "file", "nested", "config.json");

      const exit = yield* run(
        "homeFs",
        { operation: "read", target, label: "CLI config directory" },
        Effect.succeed("ok"),
      );

      expect(exit).toStrictEqual(Exit.succeed("ok"));
      expect(captured.err).toContain(SANDBOX_WARNING);
    }),
  );

  it.effect("stateProbe reports host state as writable in human mode without probing", () =>
    Effect.gen(function* () {
      yield* freshRun("human");

      const exit = yield* Effect.exit(
        HostCapability.use((host) => host.stateProbe).pipe(Effect.provide(HostCapability.layer)),
      );

      expect(exit).toStrictEqual(Exit.succeed({ ok: true, failures: [] }));
    }),
  );

  it.effect("human mode never warns", () =>
    Effect.gen(function* () {
      const captured = yield* freshRun("human");

      yield* run(
        "keychain",
        { operation: "read" },
        Effect.fail(new Error("EACCES: permission denied")),
      );

      expect(captured.err).not.toContain(SANDBOX_WARNING);
    }),
  );
});
