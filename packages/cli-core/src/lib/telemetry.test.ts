import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { captureLog, runCommand, withLogLevel } from "../test/lib/effect.ts";
import { fakePlatform } from "../test/lib/platform.ts";
import { captureTelemetryPayload, fakeTelemetryCommand } from "../test/lib/stubs.ts";
import { CURRENT_VERSION } from "../startup/version.ts";
import { ERROR_CODE, EXIT_CODE } from "../startup/errors.ts";
import { McpError } from "./errors.ts";
import { Telemetry } from "./telemetry.ts";
import { startCommandTelemetry, telemetryResultForSoftExit } from "../startup/telemetry.ts";

const CONFIG_DIR = "/clerk";
const CONFIG_PATH = `${CONFIG_DIR}/config.json`;
// Tests run as a dev build; the endpoint override is what lifts that guard.
const TELEMETRY_URL = "https://telemetry.clerk.test/v1/event";

const OPTED_OUT = JSON.stringify({ profiles: {}, telemetryDisabled: true });

const status = Effect.gen(function* () {
  return yield* (yield* Telemetry).status;
});

function runStatus(env: Record<string, string>, config?: string) {
  const platform = fakePlatform({
    env: { CLERK_CONFIG_DIR: CONFIG_DIR, ...env },
    files: config === undefined ? {} : { [CONFIG_PATH]: config },
  });
  return runCommand(status, platform.layer);
}

/** Puts `process.exitCode` back when the scope closes. */
const restoreExitCode = Effect.acquireRelease(
  Effect.sync(() => process.exitCode),
  (original) =>
    Effect.sync(() => {
      process.exitCode = original;
    }),
);

describe("Telemetry.status", () => {
  it.effect("is enabled with nothing opting out", () =>
    Effect.gen(function* () {
      expect(yield* runStatus({ CLERK_TELEMETRY_URL: TELEMETRY_URL })).toStrictEqual(
        Exit.succeed({ enabled: true }),
      );
    }),
  );

  it.effect("an env opt-out wins over the persisted one", () =>
    Effect.gen(function* () {
      expect(
        yield* runStatus({ CLERK_TELEMETRY_URL: TELEMETRY_URL, DO_NOT_TRACK: "yes" }, OPTED_OUT),
      ).toStrictEqual(Exit.succeed({ enabled: false, reason: "env", envVar: "DO_NOT_TRACK" }));
    }),
  );

  it.effect("the persisted opt-out beats the endpoint override", () =>
    Effect.gen(function* () {
      expect(yield* runStatus({ CLERK_TELEMETRY_URL: TELEMETRY_URL }, OPTED_OUT)).toStrictEqual(
        Exit.succeed({ enabled: false, reason: "config" }),
      );
    }),
  );

  it.effect("a dev build without the endpoint override is disabled", () =>
    Effect.gen(function* () {
      expect(yield* runStatus({})).toStrictEqual(
        Exit.succeed({ enabled: false, reason: "dev-build" }),
      );
    }),
  );
});

describe("Telemetry.softFail", () => {
  it.effect("records the error's code and exits non-zero without failing the program", () =>
    Effect.gen(function* () {
      yield* restoreExitCode;
      startCommandTelemetry(fakeTelemetryCommand("mcp install"));
      const error = new McpError({
        message: "broken config",
        code: ERROR_CODE.MCP_CLIENT_CONFIG_INVALID,
      });
      const softFail = Effect.gen(function* () {
        yield* (yield* Telemetry).softFail(error, { userSuppliedPath: false });
      });

      const exit = yield* runCommand(softFail, fakePlatform().layer);

      expect(exit).toStrictEqual(Exit.succeed(undefined));
      expect(process.exitCode).toBe(1);
      expect(telemetryResultForSoftExit(EXIT_CODE.GENERAL).errorCode).toBe(
        ERROR_CODE.MCP_CLIENT_CONFIG_INVALID,
      );
    }),
  );
});

describe("Telemetry.setPauseStep", () => {
  it.effect("records the step the run stopped on in the event", () =>
    Effect.gen(function* () {
      // `captureTelemetryPayload` is the Effect-free send path's helper: it
      // takes a callback, so the program runs on this test's services from it.
      const runOnTest = Effect.runPromiseWith(yield* Effect.context<never>());
      const { payload } = yield* Effect.promise(() =>
        captureTelemetryPayload("deploy", async () => {
          await runOnTest(
            runCommand(
              Telemetry.use((telemetry) => telemetry.setPauseStep("dns")),
              fakePlatform({ env: { CLERK_CONFIG_DIR: CONFIG_DIR } }).layer,
            ),
          );
        }),
      );

      expect(payload.pause_step).toBe("dns");
    }),
  );
});

describe("Telemetry.declareSoftExitOutcome", () => {
  it.effect("records a nonzero exit as the declared outcome", () =>
    Effect.gen(function* () {
      startCommandTelemetry(fakeTelemetryCommand("deploy status"));
      const platform = fakePlatform({ env: { CLERK_CONFIG_DIR: CONFIG_DIR } });

      yield* runCommand(
        Telemetry.use((telemetry) => telemetry.declareSoftExitOutcome("incomplete")),
        platform.layer,
      );

      expect(telemetryResultForSoftExit(EXIT_CODE.GENERAL)).toEqual({
        outcome: "incomplete",
        exitCode: EXIT_CODE.GENERAL,
      });
    }),
  );
});

// The channel `clerk feedback` sends on. It reads the opt-outs and the
// endpoint from the program's env, which is the fake platform's alone, so an
// ambient value in the process env can never decide a case.
describe("Telemetry.send", () => {
  const runSend = Effect.fn("runSend")(function* (
    options: { env?: Record<string, string>; config?: string; status?: number } = {},
  ) {
    let posts = 0;
    const platform = fakePlatform({
      env: { CLERK_CONFIG_DIR: CONFIG_DIR, CLERK_TELEMETRY_URL: TELEMETRY_URL, ...options.env },
      files: options.config === undefined ? {} : { [CONFIG_PATH]: options.config },
      respond: () => new Response("{}", { status: options.status ?? 200 }),
    });
    const send = Telemetry.use((telemetry) =>
      telemetry.send({ event: "X", payload: { a: 1 } }, () => {
        posts += 1;
      }),
    );
    const exit = yield* runCommand(send, platform.layer);
    return { exit, posts, requests: platform.requests };
  });

  it.effect(
    "posts the event wrapped in sdk and sdkv to the endpoint, and is accepted on a 2xx",
    () =>
      Effect.gen(function* () {
        const { exit, posts, requests } = yield* runSend();
        expect(exit).toStrictEqual(Exit.succeed("accepted"));
        expect(posts).toBe(1);
        expect(requests).toHaveLength(1);
        expect(requests[0]!.method).toBe("POST");
        expect(requests[0]!.url).toBe(TELEMETRY_URL);
        expect(JSON.parse(requests[0]!.body)).toEqual({
          events: [{ sdk: "clerk-cli", sdkv: CURRENT_VERSION, event: "X", payload: { a: 1 } }],
        });
      }),
  );

  // A 4xx is the endpoint refusing the event itself, which a caller must be
  // able to tell from a server failure: the refused event was not stored.
  it.effect.each([
    [400, "refused"],
    [404, "refused"],
    [499, "refused"],
    [399, "rejected"],
    [500, "rejected"],
    [503, "rejected"],
  ] as const)("a %i is %s", ([status, outcome]) =>
    Effect.gen(function* () {
      expect((yield* runSend({ status })).exit).toStrictEqual(Exit.succeed(outcome));
    }),
  );

  it.effect.each([
    ["DO_NOT_TRACK", { env: { DO_NOT_TRACK: "1" } }],
    ["CLERK_TELEMETRY_DISABLED", { env: { CLERK_TELEMETRY_DISABLED: "1" } }],
    ["clerk telemetry disable", { config: OPTED_OUT }],
    ["the dev-build guard", { env: { CLERK_TELEMETRY_URL: "" } }],
  ] as const)("disabled by %s: no request, and onPost never runs", ([, options]) =>
    Effect.gen(function* () {
      const { exit, posts, requests } = yield* runSend(options);
      expect(exit).toStrictEqual(Exit.succeed("disabled"));
      expect(posts).toBe(0);
      expect(requests).toHaveLength(0);
    }),
  );

  it.effect("--verbose prints the event as posted before the request", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* withLogLevel("debug");
      yield* runSend();
      expect(captured.err).toContain(
        `telemetry: event ${JSON.stringify({ sdk: "clerk-cli", sdkv: CURRENT_VERSION, event: "X", payload: { a: 1 } })}`,
      );
    }),
  );
});

// Each detector reads its variables from the program's env, through the list
// `startup/env-signals.ts` derives from the detectors.
describe("Telemetry.peekEnvelope", () => {
  const peek = (env: Record<string, string>) =>
    runCommand(
      Telemetry.use((telemetry) => telemetry.peekEnvelope),
      fakePlatform({ env: { CLERK_CONFIG_DIR: CONFIG_DIR, ...env } }).layer,
    );

  it.effect.each([
    [{ CODEX_CI: "1" }, { ai_agent: "codex_cli" }],
    [{ OPENCLAW_SHELL: "tui-local" }, { ai_agent: "openclaw" }],
    [{ WEZTERM_PANE: "0" }, { terminal_program: "wezterm" }],
    [{ TERM_PROGRAM: "Apple_Terminal" }, { terminal_program: "apple_terminal" }],
    [{ npm_command: "exec" }, { install_method: "npx" }],
    [{ STY: "1234.pts-0" }, { in_screen: true }],
    [{ TMUX: "/tmp/tmux" }, { in_tmux: true }],
    [{ CI: "true" }, { ci: true }],
  ] as Array<[Record<string, string>, Record<string, unknown>]>)("%o gives %o", ([env, expected]) =>
    Effect.gen(function* () {
      const exit = yield* peek(env);
      if (!Exit.isSuccess(exit)) throw new Error("expected success");
      expect(exit.value).toMatchObject(expected);
    }),
  );

  it.effect("a machine with no id previews a null one and creates none", () =>
    Effect.gen(function* () {
      const platform = fakePlatform({ env: { CLERK_CONFIG_DIR: CONFIG_DIR } });
      const exit = yield* runCommand(
        Telemetry.use((telemetry) => telemetry.peekEnvelope),
        platform.layer,
      );
      if (!Exit.isSuccess(exit)) throw new Error("expected success");
      expect(exit.value.machine_uuid).toBeNull();
      expect(platform.files[CONFIG_PATH]).toBeUndefined();
    }),
  );
});
