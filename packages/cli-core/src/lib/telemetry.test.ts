import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Effect, Exit } from "effect";
import { runCommandEffect } from "../test/lib/command.ts";
import { fakePlatform } from "../test/lib/platform.ts";
import { captureTelemetryPayload, fakeTelemetryCommand, useCaptureLog } from "../test/lib/stubs.ts";
import { setLogLevel } from "../startup/log.ts";
import { CURRENT_VERSION } from "../startup/version.ts";
import { _resetMode } from "../startup/mode.ts";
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
  return runCommandEffect(status, platform.layer, "human");
}

describe("Telemetry.status", () => {
  afterEach(() => {
    _resetMode();
  });

  test("is enabled with nothing opting out", async () => {
    expect(await runStatus({ CLERK_TELEMETRY_URL: TELEMETRY_URL })).toStrictEqual(
      Exit.succeed({ enabled: true }),
    );
  });

  test("an env opt-out wins over the persisted one", async () => {
    expect(
      await runStatus({ CLERK_TELEMETRY_URL: TELEMETRY_URL, DO_NOT_TRACK: "yes" }, OPTED_OUT),
    ).toStrictEqual(Exit.succeed({ enabled: false, reason: "env", envVar: "DO_NOT_TRACK" }));
  });

  test("the persisted opt-out beats the endpoint override", async () => {
    expect(await runStatus({ CLERK_TELEMETRY_URL: TELEMETRY_URL }, OPTED_OUT)).toStrictEqual(
      Exit.succeed({ enabled: false, reason: "config" }),
    );
  });

  test("a dev build without the endpoint override is disabled", async () => {
    expect(await runStatus({})).toStrictEqual(
      Exit.succeed({ enabled: false, reason: "dev-build" }),
    );
  });
});

describe("Telemetry.softFail", () => {
  const originalExitCode = process.exitCode;

  afterEach(() => {
    process.exitCode = originalExitCode;
    _resetMode();
  });

  test("records the error's code and exits non-zero without failing the program", async () => {
    startCommandTelemetry(fakeTelemetryCommand("mcp install"));
    const error = new McpError({
      message: "broken config",
      code: ERROR_CODE.MCP_CLIENT_CONFIG_INVALID,
    });
    const softFail = Effect.gen(function* () {
      yield* (yield* Telemetry).softFail(error, { userSuppliedPath: false });
    });

    const exit = await runCommandEffect(softFail, fakePlatform().layer, "human");

    expect(exit).toStrictEqual(Exit.succeed(undefined));
    expect(process.exitCode).toBe(1);
    expect(telemetryResultForSoftExit(EXIT_CODE.GENERAL).errorCode).toBe(
      ERROR_CODE.MCP_CLIENT_CONFIG_INVALID,
    );
  });
});

describe("Telemetry.setPauseStep", () => {
  afterEach(() => {
    _resetMode();
  });

  test("records the step the run stopped on in the event", async () => {
    const { payload } = await captureTelemetryPayload("deploy", async () => {
      await runCommandEffect(
        Telemetry.use((telemetry) => telemetry.setPauseStep("dns")),
        fakePlatform({ env: { CLERK_CONFIG_DIR: CONFIG_DIR } }).layer,
        "human",
      );
    });

    expect(payload.pause_step).toBe("dns");
  });
});

describe("Telemetry.declareSoftExitOutcome", () => {
  afterEach(() => {
    _resetMode();
  });

  test("records a nonzero exit as the declared outcome", async () => {
    startCommandTelemetry(fakeTelemetryCommand("deploy status"));
    const platform = fakePlatform({ env: { CLERK_CONFIG_DIR: CONFIG_DIR } });

    await runCommandEffect(
      Telemetry.use((telemetry) => telemetry.declareSoftExitOutcome("incomplete")),
      platform.layer,
      "human",
    );

    expect(telemetryResultForSoftExit(EXIT_CODE.GENERAL)).toEqual({
      outcome: "incomplete",
      exitCode: EXIT_CODE.GENERAL,
    });
  });
});

// The channel `clerk feedback` sends on. The env lives on the fake platform,
// but the process env is cleared too, so an ambient value can never decide a
// case (see .claude/rules/testing.md).
describe("Telemetry.send", () => {
  const clearTelemetryEnv = () => {
    delete process.env.CLERK_TELEMETRY_URL;
    delete process.env.CLERK_TELEMETRY_DISABLED;
    delete process.env.DO_NOT_TRACK;
  };
  beforeEach(clearTelemetryEnv);
  afterEach(() => {
    clearTelemetryEnv();
    _resetMode();
    setLogLevel("info");
  });
  const captured = useCaptureLog();

  function runSend(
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
    return runCommandEffect(send, platform.layer, "human").then((exit) => ({
      exit,
      posts,
      requests: platform.requests,
    }));
  }

  test("posts the event wrapped in sdk and sdkv to the endpoint, and is accepted on a 2xx", async () => {
    const { exit, posts, requests } = await runSend();
    expect(exit).toStrictEqual(Exit.succeed("accepted"));
    expect(posts).toBe(1);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.method).toBe("POST");
    expect(requests[0]!.url).toBe(TELEMETRY_URL);
    expect(JSON.parse(requests[0]!.body)).toEqual({
      events: [{ sdk: "clerk-cli", sdkv: CURRENT_VERSION, event: "X", payload: { a: 1 } }],
    });
  });

  // A 4xx is the endpoint refusing the event itself, which a caller must be
  // able to tell from a server failure: the refused event was not stored.
  test.each([
    [400, "refused"],
    [404, "refused"],
    [499, "refused"],
    [399, "rejected"],
    [500, "rejected"],
    [503, "rejected"],
  ] as const)("a %i is %s", async (status, outcome) => {
    expect((await runSend({ status })).exit).toStrictEqual(Exit.succeed(outcome));
  });

  test.each([
    ["DO_NOT_TRACK", { env: { DO_NOT_TRACK: "1" } }],
    ["CLERK_TELEMETRY_DISABLED", { env: { CLERK_TELEMETRY_DISABLED: "1" } }],
    ["clerk telemetry disable", { config: OPTED_OUT }],
    ["the dev-build guard", { env: { CLERK_TELEMETRY_URL: "" } }],
  ])("disabled by %s: no request, and onPost never runs", async (_label, options) => {
    const { exit, posts, requests } = await runSend(options);
    expect(exit).toStrictEqual(Exit.succeed("disabled"));
    expect(posts).toBe(0);
    expect(requests).toHaveLength(0);
  });

  test("--verbose prints the event as posted before the request", async () => {
    setLogLevel("debug");
    await runSend();
    expect(captured.err).toContain(
      `telemetry: event ${JSON.stringify({ sdk: "clerk-cli", sdkv: CURRENT_VERSION, event: "X", payload: { a: 1 } })}`,
    );
  });
});

// Each detector reads its variables from the program's env, through the list
// `startup/env-signals.ts` derives from the detectors.
describe("Telemetry.peekEnvelope", () => {
  afterEach(() => {
    _resetMode();
  });

  const peek = (env: Record<string, string>) =>
    runCommandEffect(
      Telemetry.use((telemetry) => telemetry.peekEnvelope),
      fakePlatform({ env: { CLERK_CONFIG_DIR: CONFIG_DIR, ...env } }).layer,
      "human",
    );

  test.each([
    [{ CODEX_CI: "1" }, { ai_agent: "codex_cli" }],
    [{ OPENCLAW_SHELL: "tui-local" }, { ai_agent: "openclaw" }],
    [{ WEZTERM_PANE: "0" }, { terminal_program: "wezterm" }],
    [{ TERM_PROGRAM: "Apple_Terminal" }, { terminal_program: "apple_terminal" }],
    [{ npm_command: "exec" }, { install_method: "npx" }],
    [{ STY: "1234.pts-0" }, { in_screen: true }],
    [{ TMUX: "/tmp/tmux" }, { in_tmux: true }],
    [{ CI: "true" }, { ci: true }],
  ])("%o gives %o", async (env, expected) => {
    const exit = await peek(env);
    if (!Exit.isSuccess(exit)) throw new Error("expected success");
    expect(exit.value).toMatchObject(expected);
  });

  test("a machine with no id previews a null one and creates none", async () => {
    const platform = fakePlatform({ env: { CLERK_CONFIG_DIR: CONFIG_DIR } });
    const exit = await runCommandEffect(
      Telemetry.use((telemetry) => telemetry.peekEnvelope),
      platform.layer,
      "human",
    );
    if (!Exit.isSuccess(exit)) throw new Error("expected success");
    expect(exit.value.machine_uuid).toBeNull();
    expect(platform.files[CONFIG_PATH]).toBeUndefined();
  });
});
