import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Exit } from "effect";
import { useCaptureLog } from "../test/lib/stubs.ts";
import { _resetMode, setMode } from "../startup/mode.ts";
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
  Effect.runPromise(
    Effect.exit(
      Effect.gen(function* () {
        const host = yield* HostCapability;
        return yield* host[combinator](details, effect);
      }).pipe(Effect.provide(HostCapability.layer)),
    ),
  );

describe("HostCapability", () => {
  const captured = useCaptureLog();

  beforeEach(() => {
    _resetAgentHostStateProbe();
    setMode("agent");
  });

  afterEach(() => {
    _resetAgentHostStateProbe();
    _resetMode();
  });

  test.each<Combinator>(["network", "homeFs", "keychain"])(
    "%s observes a permission failure and passes the original error through",
    async (combinator) => {
      const error = new Error("EACCES: permission denied");

      const exit = await run(combinator, { operation: "read" }, Effect.fail(error));

      expect(exit).toStrictEqual(Exit.fail(error));
      expect(captured.err).toContain(SANDBOX_WARNING);
    },
  );

  // A browser launch or loopback bind only fails for host reasons, so any
  // failure is a sandbox signal.
  test.each<Combinator>(["browserLaunch", "listen"])(
    "%s treats any failure as a sandbox signal",
    async (combinator) => {
      const error = new Error("spawn-failed");

      const exit = await run(combinator, { operation: "open" }, Effect.fail(error));

      expect(exit).toStrictEqual(Exit.fail(error));
      expect(captured.err).toContain(SANDBOX_WARNING);
    },
  );

  test("a best-effort failure is not observed", async () => {
    const error = new Error("EACCES: permission denied");

    const exit = await run(
      "network",
      { operation: "connect", bestEffort: true },
      Effect.fail(error),
    );

    expect(exit).toStrictEqual(Exit.fail(error));
    expect(captured.err).not.toContain(SANDBOX_WARNING);
  });

  test("a network failure that is not permission-like is not a sandbox signal", async () => {
    const exit = await run(
      "network",
      { operation: "connect" },
      Effect.fail(new Error("ECONNREFUSED")),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    expect(captured.err).not.toContain(SANDBOX_WARNING);
  });

  test("success passes the value through", async () => {
    expect(await run("network", { operation: "connect" }, Effect.succeed(42))).toStrictEqual(
      Exit.succeed(42),
    );
    expect(captured.err).not.toContain(SANDBOX_WARNING);
  });

  test("homeFs probes the target's directory before running", async () => {
    // A directory nested under a regular file can never be created, so the
    // probe fails even though the wrapped effect succeeds.
    const dir = await mkdtemp(join(tmpdir(), "clerk-host-capability-test-"));
    try {
      await writeFile(join(dir, "file"), "");
      const target = join(dir, "file", "nested", "config.json");

      const exit = await run(
        "homeFs",
        { operation: "read", target, label: "CLI config directory" },
        Effect.succeed("ok"),
      );

      expect(exit).toStrictEqual(Exit.succeed("ok"));
      expect(captured.err).toContain(SANDBOX_WARNING);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("stateProbe reports host state as writable in human mode without probing", async () => {
    setMode("human");

    const exit = await Effect.runPromiseExit(
      HostCapability.use((host) => host.stateProbe).pipe(Effect.provide(HostCapability.layer)),
    );

    expect(exit).toStrictEqual(Exit.succeed({ ok: true, failures: [] }));
  });

  test("human mode never warns", async () => {
    setMode("human");

    await run(
      "keychain",
      { operation: "read" },
      Effect.fail(new Error("EACCES: permission denied")),
    );

    expect(captured.err).not.toContain(SANDBOX_WARNING);
  });
});
