import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { captureLog, forceMode } from "../test/lib/effect.ts";
import { _resetAgentHostStateProbe, observeHostCapabilityFailure } from "./host-execution.ts";

describe("observeHostCapabilityFailure sandbox hinting", () => {
  /**
   * An agent-mode run that has not warned yet: the warning is once per
   * process, so each test starts from a cleared probe.
   */
  const agentRun = Effect.gen(function* () {
    yield* forceMode("agent");
    yield* Effect.sync(_resetAgentHostStateProbe);
    return yield* captureLog;
  });

  it.effect("a plain connectivity failure (unreachable host, VPN, DNS) does not warn", () =>
    Effect.gen(function* () {
      const captured = yield* agentRun;
      observeHostCapabilityFailure("network", new Error("ECONNREFUSED 127.0.0.1:443"));
      expect(captured.err).not.toContain("sandboxed run");
    }),
  );

  it.effect("a permission-like network failure warns about a possible sandbox (message)", () =>
    Effect.gen(function* () {
      const captured = yield* agentRun;
      observeHostCapabilityFailure("network", new Error("operation not permitted"));
      expect(captured.err).toContain("sandboxed run");
    }),
  );

  it.effect("a Bun fetch error with permission-like code warns about a possible sandbox", () =>
    Effect.gen(function* () {
      const captured = yield* agentRun;
      const cause = Object.assign(new Error("operation not permitted"), { code: "EPERM" });
      const bunFetchError = Object.assign(new Error("fetch failed"), { cause });
      observeHostCapabilityFailure("network", bunFetchError);
      expect(captured.err).toContain("sandboxed run");
    }),
  );

  it.effect("a Bun fetch error with non-permission code does not warn", () =>
    Effect.gen(function* () {
      const captured = yield* agentRun;
      const cause = Object.assign(new Error("Connection refused"), { code: "ConnectionRefused" });
      const bunFetchError = Object.assign(new Error("fetch failed"), { cause });
      observeHostCapabilityFailure("network", bunFetchError);
      expect(captured.err).not.toContain("sandboxed run");
    }),
  );

  it.effect("browser-launch and localhost-bind failures always warn", () =>
    Effect.gen(function* () {
      const captured = yield* agentRun;
      observeHostCapabilityFailure("browser-launch", new Error("spawn ENOENT"));
      expect(captured.err).toContain("sandboxed run");
    }),
  );

  it.effect("the hint is a single line", () =>
    Effect.gen(function* () {
      const captured = yield* agentRun;
      observeHostCapabilityFailure("network", new Error("EPERM"));
      const warnLines = captured.err.split("\n").filter((line) => line.includes("agent mode"));
      expect(warnLines).toHaveLength(1);
    }),
  );

  it.effect("does not warn in human mode", () =>
    Effect.gen(function* () {
      const captured = yield* agentRun;
      yield* forceMode("human");
      observeHostCapabilityFailure("network", new Error("operation not permitted"));
      expect(captured.err).not.toContain("sandboxed run");
    }),
  );
});
