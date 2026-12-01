/**
 * The `clerk feedback` program on the fake platform: the config file, the
 * cap file and the POST live in memory, and the endpoint is the one
 * CLERK_TELEMETRY_URL names. Exit codes and the JSON error envelope of a real
 * invocation, and the prompts through the real program, are covered by the
 * integration test (`src/test/integration/feedback.test.ts`).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { Cause, Effect, Exit, Fiber, FileSystem, PlatformError } from "effect";
import { createProgram } from "../../cli-program.ts";
import { UserAbortError } from "../../lib/errors.ts";
import { EMAIL_MARKER, REDACTED } from "../../lib/redact.ts";
import { makeMainLayer } from "../../lib/runtime.ts";
import { FEEDBACK_DAILY_LIMIT, GITHUB_ISSUES_URL } from "../../startup/constants.ts";
import { EXIT_CODE } from "../../startup/errors.ts";
import { setLogLevel } from "../../startup/log.ts";
import { _resetMode, setMode } from "../../startup/mode.ts";
import { CURRENT_VERSION } from "../../startup/version.ts";
import { runCommandEffect } from "../../test/lib/command.ts";
import {
  asCliFailure,
  failureOf,
  fakePlatform,
  type FakePlatformOptions,
  inMemoryFileSystem,
  type RecordedRequest,
  reportedFailureOf,
} from "../../test/lib/platform.ts";
import { useCaptureLog } from "../../test/lib/stubs.ts";
import type { EditorOptions } from "../../lib/prompts.ts";
import {
  ATTACHED_FIELD_PHRASES,
  FEEDBACK_EVENT,
  feedbackProgram,
  resolveCommand,
  type CommandTree,
  type FeedbackOptions,
  type FeedbackResult,
} from "./feedback.ts";

const CONFIG_DIR = "/clerk";
const CONFIG_PATH = `${CONFIG_DIR}/config.json`;
const SENDS_PATH = `${CONFIG_DIR}/cache/feedback-sends.json`;
const CAPTURE_URL = "https://capture.invalid/v1/event";
const MACHINE_UUID = "00000000-0000-4000-8000-000000000000";
const program = createProgram();

const COMPLETE: FeedbackOptions = {
  goal: "pull the dev keys",
  attempted: "ran clerk env pull and expected .env.local",
  issue: "it wrote .env instead",
  outcome: "worked_around",
};

type Mode = "human" | "agent";
type PostedEvent = { event: string; sdk: string; sdkv: string; payload: Record<string, unknown> };

/**
 * One machine across the runs of a test: its config and cap files, its env,
 * and what the telemetry endpoint answers. Each run builds a fresh fake
 * platform over the same files, so a later run sees what an earlier one
 * wrote, and the fake clock starts at 0 every time.
 */
class World {
  readonly files: Record<string, string> = {};
  readonly env: Record<string, string> = { CLERK_CONFIG_DIR: CONFIG_DIR };
  readonly unwritable: string[] = [];
  /** Every request that reached the endpoint, across runs. */
  readonly requests: RecordedRequest[] = [];
  respond: (request: RecordedRequest) => Response | Promise<Response> = () => new Response("{}");
  /** Wraps the in-memory FileSystem, to fail or stall one call. */
  fileSystem: (memory: FileSystem.FileSystem) => FileSystem.FileSystem = (memory) => memory;

  get config(): Record<string, unknown> {
    return JSON.parse(this.files[CONFIG_PATH] ?? "{}") as Record<string, unknown>;
  }

  set config(config: Record<string, unknown>) {
    this.files[CONFIG_PATH] = JSON.stringify({ profiles: {}, ...config });
  }

  platform(extra: FakePlatformOptions = {}) {
    return fakePlatform({
      env: this.env,
      fileSystem: this.fileSystem(inMemoryFileSystem(this.files, [], this.unwritable)),
      respond: async (request) => {
        if (request.url !== this.env.CLERK_TELEMETRY_URL) {
          throw new Error(`unexpected request ${request.method} ${request.url}`);
        }
        this.requests.push(request);
        return this.respond(request);
      },
      ...extra,
    });
  }
}

let world: World;
const captured = useCaptureLog();

beforeEach(() => {
  world = new World();
});
afterEach(() => {
  _resetMode();
  setLogLevel("info");
});

function exitOf(options: FeedbackOptions, mode: Mode = "agent", extra: FakePlatformOptions = {}) {
  return runCommandEffect(feedbackProgram(options, program), world.platform(extra).layer, mode);
}

/** Run to completion in agent mode, and the one JSON line it printed last. */
async function run(options: FeedbackOptions): Promise<FeedbackResult> {
  const exit = await exitOf(options);
  if (!Exit.isSuccess(exit)) throw new Error(`expected success: ${Cause.pretty(exit.cause)}`);
  return JSON.parse(captured.out.trim().split("\n").at(-1)!) as FeedbackResult;
}

/** Run until `reached` settles, then interrupt it as Ctrl-C would. */
function interruptedRun(options: FeedbackOptions, reached: Promise<void>) {
  const platform = world.platform();
  setMode("agent");
  return Effect.runPromiseExit(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(feedbackProgram(options, program));
      yield* Effect.promise(() => reached);
      yield* Fiber.interrupt(fiber);
      return yield* Fiber.await(fiber);
    }).pipe(Effect.provide(makeMainLayer(platform.layer))),
  ).then((exit) => {
    if (!Exit.isSuccess(exit)) throw new Error(`harness failed: ${Cause.pretty(exit.cause)}`);
    return exit.value;
  });
}

/** The handler's usage error, as `runProgram` would render it: exit 2 with examples. */
async function usageErrorOf(options: FeedbackOptions) {
  const failure = asCliFailure(reportedFailureOf(await exitOf(options)));
  expect(failure.exitCode).toBe(EXIT_CODE.USAGE);
  expect(failure.code).toBe("usage_error");
  expect(failure.examples?.length).toBeGreaterThan(0);
  return failure;
}

/** Every event body the endpoint received. */
const posted = () =>
  world.requests.flatMap(
    (request) => (JSON.parse(request.body) as { events: PostedEvent[] }).events,
  );
const feedbackEvents = () => posted().filter((event) => event.event === FEEDBACK_EVENT);

/** Past the first-run notice and with the dev-build guard lifted: the shape every send test wants. */
function readyToSend(): void {
  markTelemetryNoticeShown();
  world.env.CLERK_TELEMETRY_URL = CAPTURE_URL;
}

function markTelemetryNoticeShown(): void {
  world.config = { ...world.config, telemetryNoticeShown: true };
}

/** `clerk telemetry disable`'s write: the opt-out, with the machine id shed. */
function setTelemetryDisabled(): void {
  const { machineUuid: _shed, ...config } = world.config;
  world.config = { ...config, telemetryDisabled: true };
}

/** `count` earlier sends, just before the fake clock's 0. */
function recordSends(count: number): void {
  world.files[SENDS_PATH] = JSON.stringify({
    sends: Array.from({ length: count }, (_, i) => ({
      sentAt: -10_000 + i,
      command: null,
      errorCode: null,
    })),
  });
}

const permissionDenied = (method: string, path: string) =>
  PlatformError.systemError({
    _tag: "PermissionDenied",
    module: "FileSystem",
    method,
    pathOrDescriptor: path,
  });

/** The config file cannot be checked for, so every read of it fails with `ConfigError`. */
const configUnreadable =
  (after: () => boolean = () => true) =>
  (memory: FileSystem.FileSystem): FileSystem.FileSystem => ({
    ...memory,
    exists: (path) =>
      path === CONFIG_PATH && after()
        ? Effect.fail(permissionDenied("exists", path))
        : memory.exists(path),
  });

describe("resolveCommand", () => {
  // The result must be a name usage events record (`commandPathOf` in
  // telemetry.ts): the command whose action ran. Verified against the real
  // tree: `deploy` and `open` are the only groups with a default child;
  // `impersonate` is the only group with its own argument; `users` runs a
  // menu when bare.
  test.each([
    ["users list", "users list"],
    ["clerk users list", "users list"],
    ["  clerk   users   list  ", "users list"],
    ["feedback", "feedback"],
    // A group with a default child is recorded as that child.
    ["deploy", "deploy run"],
    ["clerk deploy", "deploy run"],
    ["deploy run", "deploy run"],
    ["open", "open dashboard"],
    // A word that is not a subcommand is the default child's argument.
    ["open users", "open dashboard"],
    // ...but only when the default child takes an argument. `deploy run` takes
    // none, so `clerk deploy statsu` fails in Commander and no usage event
    // carries it; a typo there must not be recorded as a real `deploy run`.
    ["deploy statsu", null],
    // A group with its own argument is recorded as itself.
    ["impersonate user_123", "impersonate"],
    // A group that runs a menu when bare is a real command name.
    ["users", "users"],
    // Arguments and flags after the command are dropped; they are never sent.
    ["users list --limit 5", "users list"],
    ["deploy status --verbose", "deploy status"],
    ["clerk users open user_123", "users open"],
    ["deploy status extra words", "deploy status"],
    // A flag before the command is complete may belong to any command named
    // so far, or to a default child, so it is an error.
    ["deploy --verbose status", null],
    ["open --print", null],
    ["users --json list", null],
    // A typo under a group is still an error.
    ["users lst", null],
    ["nope", null],
    ["users nope", null],
    // A bare group that runs nothing on its own never appears in usage events.
    ["auth", null],
    ["apps", null],
    ["clerk env", null],
    // Only the path after `clerk` is read, not a whole pasted command line.
    ["npx clerk users list", null],
    ["clerk@latest users list", null],
    ["--mode agent users list", null],
    ["help users", null],
    ["", null],
    ["clerk", null],
  ])("%j → %j", (input, expected) => {
    expect(resolveCommand(program, input).path).toBe(expected);
  });

  test("a bare group's usage error names its subcommands", async () => {
    const error = await usageErrorOf({ ...COMPLETE, command: "auth" });
    expect(error.message).toContain('"auth" runs nothing on its own');
    expect(error.message).toContain("auth login");
    expect(error.message).toContain("auth logout");
  });

  // A hidden subcommand is not something to suggest: `mcp run` is what MCP
  // clients launch, not a command a person types.
  test("a bare group's usage error leaves hidden subcommands out", async () => {
    const error = await usageErrorOf({ ...COMPLETE, command: "mcp" });
    expect(error.message).toContain("mcp install, mcp list, mcp uninstall.");
    expect(error.message).not.toContain("mcp run");
  });

  test("an alias resolves to the canonical name", () => {
    const leaf: CommandTree = {
      name: () => "list",
      aliases: () => ["ls"],
      commands: [],
      parent: null,
    };
    const group: CommandTree = {
      name: () => "users",
      aliases: () => [],
      commands: [leaf],
      parent: null,
    };
    const root: CommandTree = {
      name: () => "clerk",
      aliases: () => [],
      commands: [group],
      parent: null,
    };
    expect(resolveCommand(root, "users ls").path).toBe("users list");
  });

  // Commander dispatches a group's default child before it considers the
  // group's own action or arguments (`_parseCommand`), so a group with all
  // three is recorded as its default child. No group in the real tree has
  // all three, hence a small tree built for the test.
  describe("a group with its own action, its own argument and a default child", () => {
    const node = (
      name: string,
      extra: Partial<CommandTree> & { commands?: CommandTree[] } = {},
    ): CommandTree => ({
      name: () => name,
      aliases: () => [],
      commands: [],
      parent: null,
      ...extra,
    });
    const withArgument = node("takes", { registeredArguments: [{}] });
    const withoutArgument = node("plain");
    const root = node("clerk", {
      commands: [
        node("grp", {
          commands: [withArgument],
          registeredArguments: [{}],
          _actionHandler: () => {},
          _defaultCommandName: "takes",
        }),
        node("strict", {
          commands: [withoutArgument],
          registeredArguments: [{}],
          _actionHandler: () => {},
          _defaultCommandName: "plain",
        }),
      ],
    });

    test.each([
      // Bare: the default child runs, not the group's action.
      ["grp", "grp takes"],
      // An unknown word goes to the default child, which takes an argument.
      ["grp foo", "grp takes"],
      ["strict", "strict plain"],
      // The default child takes no argument, so Commander rejects the extra word.
      ["strict foo", null],
    ])("%j → %j", (input, expected) => {
      expect(resolveCommand(root, input).path).toBe(expected);
    });
  });
});

// The help text is built from the same list, so this pins the README to it: a
// reader of either learns every field the envelope attaches.
describe("the README names every attached field the help text names", () => {
  const readme = Bun.file(join(import.meta.dirname, "README.md")).text();
  test.each(ATTACHED_FIELD_PHRASES.map((phrase) => [phrase]))("%s", async (phrase) => {
    expect(await readme).toContain(phrase);
  });
});

describe("validation happens before any gating", () => {
  test.each([
    ["invalid --outcome", { ...COMPLETE, outcome: "gave_up" }, 'Invalid --outcome "gave_up"'],
    ["unknown --command", { ...COMPLETE, command: "users nope" }, 'Unknown --command "users nope"'],
    ["malformed --error-code", { ...COMPLETE, errorCode: "Not-Linked" }, "Invalid --error-code"],
  ])("%s is a usage error even when telemetry is disabled", async (_label, options, message) => {
    world.env.CLERK_TELEMETRY_DISABLED = "1";
    const error = await usageErrorOf(options);
    expect(error.message).toContain(message);
    expect(posted()).toHaveLength(0);
  });

  test.each([
    ["without --dry-run", {}],
    ["with --dry-run", { dryRun: true }],
  ])("a missing required field is a usage error %s", async (_label, extra) => {
    world.env.CLERK_TELEMETRY_DISABLED = "1";
    const error = await usageErrorOf({ goal: "x", outcome: "blocked", ...extra });
    expect(error.message).toBe("Missing required options: --attempted, --issue.");
    expect(captured.out).toBe("");
    expect(posted()).toHaveLength(0);
  });

  test("a required field that is empty after trimming counts as missing", async () => {
    const error = await usageErrorOf({ ...COMPLETE, issue: "   " });
    expect(error.message).toBe("Missing required option: --issue.");
  });
});

// Scrubbing reads the whole field, so the field has a ceiling; past it the
// text is refused rather than cut, because a cut before scrubbing could split
// a secret. The ceiling is far above any cap, so it only ever meets a script
// that pasted a whole log into one field.
describe("a field over the input ceiling", () => {
  const CEILING = 1_000_000;

  test.each([["goal"], ["attempted"], ["issue"], ["errorText"], ["suggestion"]] as const)(
    "%s one character over is a usage error naming the field and the limit",
    async (field) => {
      world.env.CLERK_TELEMETRY_DISABLED = "1";
      const error = await usageErrorOf({ ...COMPLETE, [field]: "x".repeat(CEILING + 1) });
      expect(error.message).toContain(`--${field.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`);
      expect(error.message).toContain("1,000,000");
      expect(posted()).toHaveLength(0);
    },
  );

  test("exactly at the ceiling is accepted, scrubbed and cut to the cap", async () => {
    readyToSend();
    const result = await run({
      ...COMPLETE,
      issue: `${"x".repeat(CEILING - 20)} sk_test_abcdef1234`,
    });
    expect(result.sent).toBe(true);
    const issue = feedbackEvents()[0]!.payload.issue as string;
    expect(issue).toHaveLength(4000);
    expect(feedbackEvents()[0]!.payload.redactions).toBe(1);
  });
});

describe("gating", () => {
  test.each([
    ["CLERK_TELEMETRY_DISABLED", { CLERK_TELEMETRY_DISABLED: "1" }],
    ["DO_NOT_TRACK", { DO_NOT_TRACK: "1" }],
  ])("opt-out via %s yields telemetry_disabled and no request", async (_label, env) => {
    readyToSend();
    Object.assign(world.env, env);
    expect(await run(COMPLETE)).toEqual({
      sent: false,
      reason: "telemetry_disabled",
      fallback: GITHUB_ISSUES_URL,
    });
    expect(posted()).toHaveLength(0);
  });

  test("opt-out via `clerk telemetry disable` yields telemetry_disabled and no request", async () => {
    readyToSend();
    setTelemetryDisabled();
    expect(await run(COMPLETE)).toMatchObject({ sent: false, reason: "telemetry_disabled" });
    expect(posted()).toHaveLength(0);
  });

  test("a dev build without CLERK_TELEMETRY_URL yields dev_build", async () => {
    markTelemetryNoticeShown();
    expect(await run(COMPLETE)).toEqual({
      sent: false,
      reason: "dev_build",
      fallback: GITHUB_ISSUES_URL,
    });
    expect(posted()).toHaveLength(0);
  });

  test("the daily cap refuses the 51st report and allows the 50th", async () => {
    readyToSend();
    recordSends(FEEDBACK_DAILY_LIMIT - 1);
    expect((await run(COMPLETE)).sent).toBe(true);
    expect(await run(COMPLETE)).toMatchObject({ sent: false, reason: "rate_limited" });
    expect(feedbackEvents()).toHaveLength(1);
  });

  test("the repeat check refuses the same command and code, and allows a different code or an absent field", async () => {
    readyToSend();
    const first = { ...COMPLETE, command: "users list", errorCode: "not_linked" };
    expect((await run(first)).sent).toBe(true);
    expect(await run(first)).toMatchObject({ sent: false, reason: "rate_limited" });
    expect((await run({ ...first, errorCode: "api_error" })).sent).toBe(true);
    expect((await run({ ...first, errorCode: undefined })).sent).toBe(true);
    expect((await run({ ...first, command: undefined })).sent).toBe(true);
  });

  // An error code is matched without regard to case: `NOT_LINKED` and
  // `not_linked` are the same code.
  test("the repeat check treats an error code in capitals as the same code", async () => {
    readyToSend();
    const first = { ...COMPLETE, command: "users list", errorCode: "not_linked" };
    expect((await run(first)).sent).toBe(true);
    expect(await run({ ...first, errorCode: "NOT_LINKED" })).toMatchObject({
      sent: false,
      reason: "rate_limited",
    });
  });

  // A send stopped before any POST (here by an opt-out) is not recorded; a
  // POST that was attempted is, whatever the endpoint answered (see "sending").
  test("a refused send is never recorded against the cap", async () => {
    readyToSend();
    const first = { ...COMPLETE, command: "users list", errorCode: "not_linked" };
    world.env.CLERK_TELEMETRY_DISABLED = "1";
    expect(await run(first)).toMatchObject({ sent: false, reason: "telemetry_disabled" });
    delete world.env.CLERK_TELEMETRY_DISABLED;
    expect((await run(first)).sent).toBe(true);
    expect(posted()).toHaveLength(1);
  });
});

describe("sending", () => {
  test("an accepted POST yields sent: true with the report id the event carries", async () => {
    readyToSend();
    const result = await run(COMPLETE);
    expect(result.sent).toBe(true);
    expect(result.report_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(world.requests).toHaveLength(1);
    const [event] = posted();
    expect(event!.event).toBe(FEEDBACK_EVENT);
    expect(event!.sdk).toBe("clerk-cli");
    expect(event!.payload.report_id).toBe(result.report_id);
    expect(event!.payload.source).toBe("cli");
  });

  // A 5xx may have been stored before the server failed, so the report keeps
  // its id, as a timeout does.
  test.each([[500], [503]])(
    "a %i from the endpoint yields send_failed with the report id",
    async (status) => {
      readyToSend();
      world.respond = () => new Response("rejected", { status });
      const result = await run(COMPLETE);
      expect(result).toMatchObject({
        sent: false,
        reason: "send_failed",
        fallback: GITHUB_ISSUES_URL,
      });
      expect(result.report_id).toMatch(/^[0-9a-f-]{36}$/);
    },
  );

  // A 4xx is the endpoint refusing the event itself, so nothing was stored:
  // there is no report to remove, and a corrected retry about the same
  // command and code must not be blocked. It still counts toward the daily
  // total, so a retry loop against a server that refuses everything stays
  // bounded.
  describe("a 4xx from the endpoint", () => {
    const report = { ...COMPLETE, command: "users list", errorCode: "boom" };

    test.each([[400], [413], [422]])("%i yields send_failed with no report id", async (status) => {
      readyToSend();
      world.respond = () => new Response("refused", { status });
      expect(await run(report)).toEqual({
        sent: false,
        reason: "send_failed",
        fallback: GITHUB_ISSUES_URL,
      });
    });

    test("does not block a retry with the same command and code", async () => {
      readyToSend();
      world.respond = () => new Response("refused", { status: 400 });
      await run(report);
      world.respond = () => new Response("{}");
      expect((await run(report)).sent).toBe(true);
      expect(feedbackEvents()).toHaveLength(2);
    });

    test("still counts toward the daily total", async () => {
      readyToSend();
      recordSends(FEEDBACK_DAILY_LIMIT - 1);
      world.respond = () => new Response("refused", { status: 400 });
      await run(report);
      world.respond = () => new Response("{}");
      expect(await run(COMPLETE)).toMatchObject({ sent: false, reason: "rate_limited" });
    });
  });

  test("a network failure yields send_failed with the report id and never throws", async () => {
    readyToSend();
    world.respond = () => {
      throw new Error("network down");
    };
    const result = await run(COMPLETE);
    expect(result).toMatchObject({ sent: false, reason: "send_failed" });
    expect(result.report_id).toMatch(/^[0-9a-f-]{36}$/);
  });

  // The id is the handle for a later removal, so it is promised exactly when
  // a POST was attempted: a failure before the POST carries none.
  test("a failure before any POST yields send_failed with no report id", async () => {
    readyToSend();
    world.fileSystem = configUnreadable();
    expect(await run(COMPLETE)).toEqual({
      sent: false,
      reason: "send_failed",
      fallback: GITHUB_ISSUES_URL,
    });
    expect(posted()).toHaveLength(0);
  });

  // The sender reads the opt-out itself, after the first-run notice is marked
  // shown; that read failing is still before any POST.
  test("a sender failure before the POST yields send_failed with no report id", async () => {
    world.env.CLERK_TELEMETRY_URL = CAPTURE_URL;
    world.config = { machineUuid: MACHINE_UUID };
    let noticeMarked = false;
    world.fileSystem = (memory) => {
      const unreadable = configUnreadable(() => noticeMarked)(memory);
      return {
        ...unreadable,
        rename: (from, to) =>
          Effect.tap(
            memory.rename(from, to),
            Effect.sync(() => {
              if (to === CONFIG_PATH) noticeMarked = true;
            }),
          ),
      };
    };
    expect(await run(COMPLETE)).toEqual({
      sent: false,
      reason: "send_failed",
      fallback: GITHUB_ISSUES_URL,
    });
    expect(noticeMarked).toBe(true);
    expect(posted()).toHaveLength(0);
  });

  // Ctrl-C interrupts the program, and the CLI's interrupt path exits 130. A
  // request that was already out may have landed, so the id, the handle for a
  // later removal, is printed on the way out.
  test("an interrupt during the POST prints the report id, then is rethrown", async () => {
    readyToSend();
    const reached = Promise.withResolvers<void>();
    world.respond = () => {
      reached.resolve();
      return new Promise<Response>(() => {});
    };
    const exit = await interruptedRun(COMPLETE, reached.promise);
    expect(Exit.hasInterrupts(exit)).toBe(true);
    expect(JSON.parse(captured.out.trim())).toEqual({
      sent: false,
      reason: "send_failed",
      fallback: GITHUB_ISSUES_URL,
      report_id: feedbackEvents()[0]!.payload.report_id,
    });
  });

  test("an interrupt before the POST prints nothing and is rethrown", async () => {
    world.env.CLERK_TELEMETRY_URL = CAPTURE_URL;
    world.config = { machineUuid: MACHINE_UUID };
    const reached = Promise.withResolvers<void>();
    // The first-run notice's mark is the last write before the POST.
    world.fileSystem = (memory) => ({
      ...memory,
      rename: (from, to) =>
        to === CONFIG_PATH
          ? Effect.andThen(
              Effect.sync(() => reached.resolve()),
              Effect.never,
            )
          : memory.rename(from, to),
    });
    const exit = await interruptedRun(COMPLETE, reached.promise);
    expect(Exit.hasInterrupts(exit)).toBe(true);
    expect(captured.out).toBe("");
    expect(posted()).toHaveLength(0);
  });

  // Ctrl-C while the request is out: it may have landed, so it counts, and
  // the interrupt still goes to the CLI's interrupt path.
  test("an interrupt during the POST is recorded against the cap before it is rethrown", async () => {
    readyToSend();
    const report = { ...COMPLETE, command: "users list", errorCode: "boom" };
    const reached = Promise.withResolvers<void>();
    world.respond = () => {
      reached.resolve();
      return new Promise<Response>(() => {});
    };
    expect(Exit.hasInterrupts(await interruptedRun(report, reached.promise))).toBe(true);
    world.respond = () => new Response("{}");
    expect(await run(report)).toMatchObject({ sent: false, reason: "rate_limited" });
  });

  // The cap counts a send whenever the request may have reached the server:
  // any response, a timeout, or a failure the CLI cannot place. A connection
  // that was never made (refused, unresolvable host, offline) sent nothing.
  const connectionError = (code: string) => () => {
    throw Object.assign(new Error("Unable to connect."), { code });
  };
  test.each([
    ["a rejected POST", () => new Response("rejected", { status: 500 })],
    [
      "a POST that throws an unknown error",
      () => {
        throw new Error("network down");
      },
    ],
    [
      "a POST that times out",
      () => {
        throw new DOMException("The operation timed out.", "AbortError");
      },
    ],
    ["a connection reset after the request", connectionError("ECONNRESET")],
  ])("%s is recorded against the cap", async (_label, respond) => {
    readyToSend();
    const report = { ...COMPLETE, command: "users list", errorCode: "boom" };
    world.respond = respond;
    expect(await run(report)).toMatchObject({ sent: false, reason: "send_failed" });
    world.respond = () => new Response("{}");
    expect(await run(report)).toMatchObject({ sent: false, reason: "rate_limited" });
    expect(world.requests).toHaveLength(1);
  });

  // Whether a failed send counts is decided only from structured facts that
  // prove no connection was made: the error code (and, for a permission
  // error, the connect syscall), on the error or on its cause. Message text
  // and the URL are never read, so a proxy saying "access denied" or a
  // telemetry URL containing "sandbox" still counts and keeps its id.
  test.each([
    ["EPERM", "connect EPERM 203.0.113.5:443"],
    ["EACCES", "connect EACCES 203.0.113.5:443"],
  ])(
    "a permission error raised by connect (%s) is not counted and prints no report id",
    async (code, message) => {
      readyToSend();
      const report = { ...COMPLETE, command: "users list", errorCode: "boom" };
      world.respond = () => {
        throw Object.assign(new Error(message), { code, syscall: "connect" });
      };
      expect(await run(report)).toEqual({
        sent: false,
        reason: "send_failed",
        fallback: GITHUB_ISSUES_URL,
      });
      world.respond = () => new Response("{}");
      expect((await run(report)).sent).toBe(true);
    },
  );

  test("a permission error on connect wrapped as the cause (Node's fetch) is not counted", async () => {
    readyToSend();
    const report = { ...COMPLETE, command: "users list", errorCode: "boom" };
    world.respond = () => {
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error("connect EPERM"), { code: "EPERM", syscall: "connect" }),
      });
    };
    expect((await run(report)).report_id).toBeUndefined();
    world.respond = () => new Response("{}");
    expect((await run(report)).sent).toBe(true);
  });

  test.each([
    [
      "a proxy error whose message says access denied",
      new Error("Proxy error: access denied by policy"),
    ],
    ["a message that says permission denied", new Error("upstream said: permission denied")],
    [
      "EPERM raised by something other than connect",
      Object.assign(new Error("EPERM"), { code: "EPERM", syscall: "write" }),
    ],
  ])("%s is counted and keeps its report id", async (_label, error) => {
    readyToSend();
    const report = { ...COMPLETE, command: "users list", errorCode: "boom" };
    world.respond = () => {
      throw error;
    };
    const failed = await run(report);
    expect(failed).toMatchObject({ sent: false, reason: "send_failed" });
    expect(failed.report_id).toMatch(/^[0-9a-f-]{36}$/);
    world.respond = () => new Response("{}");
    expect(await run(report)).toMatchObject({ sent: false, reason: "rate_limited" });
  });

  test("a telemetry URL containing sandbox does not make a failed send uncounted", async () => {
    markTelemetryNoticeShown();
    const sandboxUrl = "https://telemetry-sandbox.invalid/v1/event";
    world.env.CLERK_TELEMETRY_URL = sandboxUrl;
    let calls = 0;
    world.respond = (request) => {
      calls += 1;
      if (calls === 1) throw new Error(`request to ${request.url} failed, reason: sandbox`);
      return new Response("{}");
    };
    const report = { ...COMPLETE, command: "users list", errorCode: "boom" };
    const failed = await run(report);
    expect(failed.report_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(await run(report)).toMatchObject({ sent: false, reason: "rate_limited" });
  });

  test.each([
    ["refused or unresolvable (Bun reports both this way)", "ConnectionRefused"],
    ["a socket that could not open", "FailedToOpenSocket"],
    ["an unresolvable host", "ENOTFOUND"],
    ["a refused connection", "ECONNREFUSED"],
    ["no network", "ENETUNREACH"],
  ])(
    "a connection never made (%s) is not counted and prints no report id",
    async (_label, code) => {
      readyToSend();
      const report = { ...COMPLETE, command: "users list", errorCode: "boom" };
      world.respond = connectionError(code);
      // Nothing left the machine, so there is no report anyone could remove.
      expect(await run(report)).toEqual({
        sent: false,
        reason: "send_failed",
        fallback: GITHUB_ISSUES_URL,
      });
      world.respond = () => new Response("{}");
      expect((await run(report)).sent).toBe(true);
    },
  );

  // The TLS handshake fails before the request is written. The codes are the
  // ones Bun's fetch throws for each case.
  test.each([
    ["self-signed", "DEPTH_ZERO_SELF_SIGNED_CERT"],
    ["an untrusted root sent in the chain", "SELF_SIGNED_CERT_IN_CHAIN"],
    ["an untrusted root behind an intermediate", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY"],
    ["an unknown issuer", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"],
    ["expired", "CERT_HAS_EXPIRED"],
    ["not yet valid", "CERT_NOT_YET_VALID"],
    ["issued for another host", "ERR_TLS_CERT_ALTNAME_INVALID"],
  ])(
    "a rejected server certificate (%s) is not counted and prints no report id",
    async (_label, code) => {
      readyToSend();
      const report = { ...COMPLETE, command: "users list", errorCode: "boom" };
      world.respond = connectionError(code);
      expect(await run(report)).toEqual({
        sent: false,
        reason: "send_failed",
        fallback: GITHUB_ISSUES_URL,
      });
      world.respond = () => new Response("{}");
      expect((await run(report)).sent).toBe(true);
    },
  );

  // The error Bun itself throws, not a hand-built one: a fetch to a local port
  // that nothing listens on (the port is taken from the OS, then released).
  test("the error Bun's fetch throws for a connection refused is not counted and prints no report id", async () => {
    readyToSend();
    const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const closedPort = listener.port;
    listener.stop(true);
    const report = { ...COMPLETE, command: "users list", errorCode: "boom" };
    world.respond = () => fetch(`http://127.0.0.1:${closedPort}/v1/event`, { method: "POST" });
    expect(await run(report)).toEqual({
      sent: false,
      reason: "send_failed",
      fallback: GITHUB_ISSUES_URL,
    });
    world.respond = () => new Response("{}");
    expect((await run(report)).sent).toBe(true);
  });

  test("--command is normalised to the telemetry spelling", async () => {
    readyToSend();
    await run({ ...COMPLETE, command: "clerk users list" });
    expect(feedbackEvents()[0]!.payload.command).toBe("users list");
  });

  test("--error-code is sent in lowercase", async () => {
    readyToSend();
    await run({ ...COMPLETE, errorCode: "NOT_LINKED" });
    expect(feedbackEvents()[0]!.payload.error_code).toBe("not_linked");
  });

  test("--verbose prints the CLI_FEEDBACK event before the POST", async () => {
    readyToSend();
    setLogLevel("debug");
    await run(COMPLETE);
    expect(captured.err).toContain('"event":"CLI_FEEDBACK"');
    expect(captured.err).toContain('"sdk":"clerk-cli"');
  });

  // The warehouse parses this payload by key; the key set is the contract.
  test("the payload carries exactly the agreed keys", async () => {
    readyToSend();
    await run({
      ...COMPLETE,
      command: "users list",
      errorText: "boom",
      errorCode: "x",
      suggestion: "y",
    });
    const payload = feedbackEvents()[0]!.payload;
    expect(Object.keys(payload).sort()).toEqual(
      [
        "ai_agent",
        "app_id",
        "arch",
        "attempted",
        "ci",
        "command",
        "env",
        "error_code",
        "error_text",
        "goal",
        "in_screen",
        "in_tmux",
        "install_method",
        "issue",
        "machine_uuid",
        "mode",
        "os",
        "outcome",
        "redactions",
        "report_id",
        "source",
        "suggestion",
        "terminal_program",
        "workspace_id",
      ].sort(),
    );
  });

  // The envelope reads the env the program runs with, not the test runner's.
  test("the envelope describes the machine from the program's env", async () => {
    readyToSend();
    Object.assign(world.env, { CLAUDECODE: "1", TMUX: "/tmp/tmux", CI: "true" });
    await run(COMPLETE);
    expect(feedbackEvents()[0]!.payload).toMatchObject({
      ai_agent: "claude_code",
      in_tmux: true,
      in_screen: false,
      ci: true,
      mode: "agent",
      install_method: "unknown",
      workspace_id: null,
      app_id: null,
    });
  });

  test("optional fields are null, never absent, when not given", async () => {
    readyToSend();
    await run(COMPLETE);
    const payload = feedbackEvents()[0]!.payload;
    expect(payload.command).toBeNull();
    expect(payload.error_text).toBeNull();
    expect(payload.error_code).toBeNull();
    expect(payload.suggestion).toBeNull();
    expect(payload.redactions).toBe(0);
  });
});

// The request-level proof that the scrubber is on every path: a secret of
// each CLI-specific shape, placed in each free-text field, never reaches the
// captured request. Fixtures are assembled at runtime where their shape would
// trip GitHub's push protection.
describe("every free-text field is scrubbed before the POST", () => {
  // Each fixture with what its field must carry in its place: the secret's
  // marker, or the home path rewritten to `~`.
  const SECRETS: Array<[string, string, string]> = [
    ["Platform API key", ["ak_", "1234567890abcdef"].join(""), REDACTED],
    ["named assignment", "CLERK_SECRET_KEY=notsk_value_123", REDACTED],
    ["URL credentials", "postgres://alice:hunter2@db.example.com/app", REDACTED],
    ["Authorization header", "Authorization: token abc123", REDACTED],
    ["home directory", "/Users/alice/app/index.ts", "~/app/index.ts"],
    ["email", "alice@example.com", EMAIL_MARKER],
  ];
  const FIELDS = ["goal", "attempted", "issue", "errorText", "suggestion"] as const;
  const PAYLOAD_KEY = {
    goal: "goal",
    attempted: "attempted",
    issue: "issue",
    errorText: "error_text",
    suggestion: "suggestion",
  } as const;
  const cases = FIELDS.flatMap((field) =>
    SECRETS.map(([label, secret, replacement]) => [field, label, secret, replacement] as const),
  );

  test.each(cases)("%s containing a %s", async (field, _label, secret, replacement) => {
    readyToSend();
    await run({ ...COMPLETE, [field]: `context ${secret} more context` });
    const body = JSON.stringify(posted()[0]!);
    const needle = secret.startsWith("CLERK_SECRET_KEY=")
      ? "notsk_value_123"
      : secret.replace(/^Authorization: /, "");
    expect(body).not.toContain(needle);
    // The field itself, as posted, carries the replacement where the secret was.
    expect(feedbackEvents()[0]!.payload[PAYLOAD_KEY[field]]).toContain(replacement);
    expect(feedbackEvents()[0]!.payload.redactions).toBeGreaterThanOrEqual(1);
  });

  test("a field longer than its cap arrives at exactly the cap, scrubbed first", async () => {
    readyToSend();
    await run({
      ...COMPLETE,
      issue: `${"x".repeat(3990)} sk_test_abcdef123456 ${"y".repeat(100)}`,
    });
    const issue = feedbackEvents()[0]!.payload.issue as string;
    expect(issue.length).toBeLessThanOrEqual(4000);
    expect(issue).not.toContain("abcdef");
  });
});

// Agent-mode dry-run output: the report a real run would send, plus whether a
// real run would send it now and, if not, the same reason a real run would
// print. Runs before the gates on purpose (it is how someone sees what would
// be sent), but never creates a machine id on an opted-out machine.
describe("--dry-run", () => {
  type DryRun = {
    dry_run: true;
    would_send: boolean;
    reason?: string;
    event: PostedEvent;
  };
  const dryRun = async (): Promise<DryRun> => {
    expect(Exit.isSuccess(await exitOf({ ...COMPLETE, dryRun: true }))).toBe(true);
    return JSON.parse(captured.out) as DryRun;
  };

  // No id is shown, because none exists until a report is sent: an id from a
  // dry run would be one nobody could ever ask Clerk to remove.
  test("when telemetry is on: would_send true, the report with a placeholder id, and nothing posted", async () => {
    world.env.CLERK_TELEMETRY_URL = CAPTURE_URL;
    const out = await dryRun();
    expect(out.dry_run).toBe(true);
    expect(out.would_send).toBe(true);
    expect(out.reason).toBeUndefined();
    expect(out.event.payload.report_id).toBe("<assigned when sent>");
    expect(out.event.payload.goal).toBe(COMPLETE.goal);
    expect(out.event.payload.machine_uuid).toMatch(/^[0-9a-f-]{36}$/);
    expect(posted()).toHaveLength(0);
  });

  test("shows no first-run notice and touches no cap file, but may create the machine id", async () => {
    world.env.CLERK_TELEMETRY_URL = CAPTURE_URL;
    await dryRun();
    expect(captured.err).not.toContain("usage telemetry");
    expect(world.files[SENDS_PATH]).toBeUndefined();
    expect(world.config.machineUuid).toMatch(/^[0-9a-f-]{36}$/);
    expect(world.config.telemetryNoticeShown).toBeUndefined();
  });

  test("under an opt-out: would_send false with the reason, a null machine id, and no id created", async () => {
    world.env.CLERK_TELEMETRY_DISABLED = "1";
    const out = await dryRun();
    expect(out.would_send).toBe(false);
    expect(out.reason).toBe("telemetry_disabled");
    expect(out.event.payload.report_id).toBe("<assigned when sent>");
    expect(out.event.payload.machine_uuid).toBeNull();
    expect(world.config.machineUuid).toBeUndefined();
    expect(posted()).toHaveLength(0);
  });

  test("under an opt-out, an existing machine id is shown rather than null", async () => {
    world.env.CLERK_TELEMETRY_URL = CAPTURE_URL;
    await exitOf(COMPLETE); // creates the id
    const existing = world.config.machineUuid;
    expect(existing).toMatch(/^[0-9a-f-]{36}$/);
    world.env.CLERK_TELEMETRY_DISABLED = "1";
    captured.clear();
    const out = await dryRun();
    expect(out.event.payload.machine_uuid).toBe(existing);
  });

  test("when capped: would_send false with rate_limited", async () => {
    world.env.CLERK_TELEMETRY_URL = CAPTURE_URL;
    recordSends(FEEDBACK_DAILY_LIMIT);
    const out = await dryRun();
    expect(out.would_send).toBe(false);
    expect(out.reason).toBe("rate_limited");
  });

  // The dry run predicts only the opt-out and the rate limit. A config
  // directory that cannot be written still fails a real run (`send_failed`),
  // but the dry run does not try to foresee it: it shows the report, with no
  // machine id, and says a real run would send.
  test("a config directory that cannot be written still prints the report, with no machine id", async () => {
    world.env.CLERK_TELEMETRY_URL = CAPTURE_URL;
    world.unwritable.push(CONFIG_PATH);
    const out = await dryRun();
    expect(out.would_send).toBe(true);
    expect(out.reason).toBeUndefined();
    expect(out.event.payload.machine_uuid).toBeNull();
  });

  // A dry run must not rewrite the config file: a rewrite would race a
  // concurrent `clerk auth login` and would drop keys this version does not
  // know.
  test("never rewrites the config file, keys it does not know included", async () => {
    world.env.CLERK_TELEMETRY_URL = CAPTURE_URL;
    const withUnknownKey = JSON.stringify({
      keyFromANewerVersion: { x: 1 },
      profiles: {},
      machineUuid: MACHINE_UUID,
    });
    world.files[CONFIG_PATH] = withUnknownKey;
    const written: string[] = [];
    world.fileSystem = (memory) => ({
      ...memory,
      rename: (from, to) => {
        written.push(to);
        return memory.rename(from, to);
      },
    });
    expect((await dryRun()).would_send).toBe(true);
    expect(world.files[CONFIG_PATH]).toBe(withUnknownKey);
    expect(written).toEqual([]);
  });

  // Whatever fails inside a dry run, it still prints the dry-run shape.
  test("an error inside the dry run still prints the dry-run shape, with send_failed", async () => {
    world.env.CLERK_TELEMETRY_URL = CAPTURE_URL;
    world.fileSystem = configUnreadable();
    const out = await dryRun();
    expect(out.dry_run).toBe(true);
    expect(out.would_send).toBe(false);
    expect(out.reason).toBe("send_failed");
    expect(out.event.payload.goal).toBe(COMPLETE.goal);
    expect(posted()).toHaveLength(0);
  });

  // The preview is the event as posted, envelope wrapper included.
  test("shows the full event: sdk, CLI version, event name and payload", async () => {
    world.env.CLERK_TELEMETRY_URL = CAPTURE_URL;
    const out = await dryRun();
    expect(out.event.sdk).toBe("clerk-cli");
    expect(out.event.sdkv).toBe(CURRENT_VERSION);
    expect(out.event.event).toBe(FEEDBACK_EVENT);
    expect(Object.keys(out.event).sort()).toEqual(["event", "payload", "sdk", "sdkv"]);
  });
});

// Config failures must never escape as an exit-1 error: the per-run flush
// swallows them, and the feedback command reports `send_failed` instead.
describe("a config write failure", () => {
  test("creating the machine id in a read-only config dir yields send_failed, exit 0 semantics", async () => {
    world.env.CLERK_TELEMETRY_URL = CAPTURE_URL;
    world.env.CI = "true";
    world.unwritable.push(CONFIG_PATH);
    expect(await run(COMPLETE)).toEqual({
      sent: false,
      reason: "send_failed",
      fallback: GITHUB_ISSUES_URL,
    });
    expect(posted()).toHaveLength(0);
  });

  test("marking the first-run notice shown failing yields send_failed with no report id and no POST", async () => {
    world.env.CLERK_TELEMETRY_URL = CAPTURE_URL;
    world.config = { machineUuid: MACHINE_UUID };
    world.unwritable.push(CONFIG_PATH);
    // No POST was attempted, so no id: the README promises the id only when one was.
    expect(await run(COMPLETE)).toEqual({
      sent: false,
      reason: "send_failed",
      fallback: GITHUB_ISSUES_URL,
    });
    expect(posted()).toHaveLength(0);
  });
});

describe("the human-mode rate-limit message says which limit applied", () => {
  test("the daily cap names the limit and the window", async () => {
    readyToSend();
    recordSends(FEEDBACK_DAILY_LIMIT);
    await exitOf({ ...COMPLETE, yes: true }, "human");
    expect(captured.err).toContain(`${FEEDBACK_DAILY_LIMIT} reports in 24 hours`);
    expect(captured.err).not.toContain("same command and error code");
  });

  test("the repeat check names the command and code", async () => {
    readyToSend();
    world.files[SENDS_PATH] = JSON.stringify({
      sends: [{ sentAt: -1000, command: "users list", errorCode: "x" }],
    });
    await exitOf({ ...COMPLETE, command: "users list", errorCode: "x", yes: true }, "human");
    expect(captured.err).toContain("same command and error code");
    expect(captured.err).toContain("24 hours");
  });
});

describe("first-run notice", () => {
  test("a first run shows the feedback variant immediately before the POST and still sends", async () => {
    world.env.CLERK_TELEMETRY_URL = CAPTURE_URL;
    const result = await run(COMPLETE);
    expect(result.sent).toBe(true);
    expect(captured.err).toContain("This run sends the feedback report you asked for");
    expect(captured.err).not.toContain("Nothing has been sent during this run");
    expect(world.requests).toHaveLength(1);
    // Marked shown: the next run is silent.
    captured.clear();
    await run(COMPLETE);
    expect(captured.err).not.toContain("usage telemetry");
  });

  test("an opted-out first run shows no notice", async () => {
    world.env.CLERK_TELEMETRY_URL = CAPTURE_URL;
    world.env.DO_NOT_TRACK = "1";
    await run(COMPLETE);
    expect(captured.err).not.toContain("usage telemetry");
  });

  test("a capped first run shows no notice", async () => {
    world.env.CLERK_TELEMETRY_URL = CAPTURE_URL;
    recordSends(FEEDBACK_DAILY_LIMIT);
    expect(await run(COMPLETE)).toMatchObject({ reason: "rate_limited" });
    expect(captured.err).not.toContain("usage telemetry");
  });

  test("CI sends on the first run with no notice", async () => {
    world.env.CLERK_TELEMETRY_URL = CAPTURE_URL;
    world.env.CI = "true";
    expect((await run(COMPLETE)).sent).toBe(true);
    expect(captured.err).not.toContain("usage telemetry");
  });
});

// Human mode, with the prompts scripted: the opt-out is checked again after
// the prompts close, and once more at the moment of sending, so an opt-out
// that lands while the editor is open never results in a POST.
describe("an opt-out that lands during a human-mode prompt", () => {
  test("during the editor: told before any preview, no POST, no machine id created", async () => {
    readyToSend();
    await exitOf({ ...COMPLETE, attempted: undefined, yes: true }, "human", {
      editor: async () => {
        setTelemetryDisabled();
        return "typed in the editor";
      },
    });
    expect(captured.out).toBe("");
    expect(captured.err).toContain("Telemetry is disabled on this machine");
    expect(posted()).toHaveLength(0);
    expect(world.config.machineUuid).toBeUndefined();
  });

  // Only the send path turns a failure into send_failed. A prompt or editor
  // that fails is the person's problem to see, with its own message.
  test.each([
    ["the editor", "editor", { attempted: undefined }],
    ["a text prompt", "text", { goal: undefined }],
    ["the confirmation", "confirm", {}],
  ] as const)(
    "a failure in %s surfaces as its own error, not send_failed",
    async (_label, prompt, missing) => {
      readyToSend();
      const exit = await exitOf({ ...COMPLETE, ...missing }, "human", {
        [prompt]: async () => {
          throw new Error("Editor exited with code 1");
        },
      });
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit))
        expect(Cause.pretty(exit.cause)).toContain("Editor exited with code 1");
      expect(captured.err).not.toContain("could not be sent");
      expect(posted()).toHaveLength(0);
    },
  );

  test("the preview prints the full event as posted", async () => {
    readyToSend();
    await exitOf({ ...COMPLETE, yes: true }, "human");
    const preview = JSON.parse(captured.out) as PostedEvent;
    expect(preview.sdk).toBe("clerk-cli");
    expect(preview.sdkv).toBe(CURRENT_VERSION);
    expect(posted()[0]).toEqual(preview);
  });

  // On a fresh machine, so the first-run notice is still owed: it must not be
  // shown or marked for a report that the late opt-out stops.
  test("during the confirmation: the previewed report is not posted and the first-run notice stays owed", async () => {
    world.env.CLERK_TELEMETRY_URL = CAPTURE_URL;
    await exitOf(COMPLETE, "human", {
      confirm: async () => {
        setTelemetryDisabled();
        return true;
      },
    });
    expect(captured.out).toContain('"goal": "pull the dev keys"');
    expect(captured.err).toContain("Telemetry is disabled on this machine");
    expect(captured.err).not.toContain("usage telemetry");
    expect(posted()).toHaveLength(0);
    expect(world.config.telemetryNoticeShown).toBeUndefined();
  });
});

describe("an empty editor in human mode", () => {
  test.each([
    ["--attempted", { attempted: undefined }, ""],
    ["--issue", { issue: undefined }, " \n\t"],
  ] as const)(
    "an empty %s cancels after one launch and sends nothing",
    async (flag, missing, saved) => {
      readyToSend();
      const opened: EditorOptions[] = [];
      const exit = await exitOf({ ...COMPLETE, ...missing, yes: true }, "human", {
        editor: async (options) => {
          opened.push(options);
          return saved;
        },
      });
      expect(failureOf(exit)).toBeInstanceOf(UserAbortError);
      expect(opened).toHaveLength(1);
      // `Prompts.editor` reopens while its check fails, so the check must let an empty save through.
      expect(opened[0]!.validate?.("")).toBeUndefined();
      expect(captured.err).toContain(`pass ${flag}`);
      expect(captured.out).toBe("");
      expect(posted()).toHaveLength(0);
    },
  );
});
