import { describe, expect, it } from "@effect/vitest";
import { captureLog, testMainLayer, yieldToMacrotasks } from "../../test/lib/effect.ts";
import { Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { RelayUnreachableError, UsageError } from "../../lib/errors.ts";
import type { MainServices } from "../../lib/runtime.ts";
import {
  failureOf,
  type FakePlatformOptions,
  type FakeWebSocket,
  fakePlatform,
} from "../../test/lib/platform.ts";
import { INTERRUPT_HOLD_MS, SHUTDOWN_DRAIN_MS } from "../../startup/signals.ts";
import {
  LISTEN_EXIT_HOLD_MS,
  webhooksListenProgram,
  type WebhooksListenOptions,
} from "./listen.ts";
import { RELAY_WS_URL } from "./relay-protocol.ts";

const CONFIG_DIR = "/clerk";
const CONFIG_PATH = `${CONFIG_DIR}/config.json`;
const RELAY_KEY = "__relay_only__";
const FWD = "http://localhost:3000/api/webhooks";

type Platform = ReturnType<typeof fakePlatform>;

interface Drive {
  readonly platform: Platform;
  readonly fiber: Fiber.Fiber<never, unknown>;
  /** The most recently opened relay socket. */
  socket(): FakeWebSocket;
}

interface Scenario extends Pick<FakePlatformOptions, "respond" | "webSocketOpens"> {
  readonly options?: WebhooksListenOptions;
  readonly mode?: "human" | "agent";
  /** The relay token already persisted in the CLI config. */
  readonly persistedToken?: string;
  /** Runs once the program is forked; the program is interrupted afterwards. */
  readonly drive?: (drive: Drive) => Effect.Effect<void, unknown, MainServices>;
}

/** Tick until `condition` holds, failing the test after a bounded wait. */
const until = (condition: () => boolean) =>
  Effect.gen(function* () {
    for (let i = 0; i < 100; i++) {
      if (condition()) return;
      yield* yieldToMacrotasks;
    }
    return yield* Effect.die(new Error("condition never held"));
  });

const startFrame = (token: string) =>
  JSON.stringify({ type: "start", version: 1, data: { token } });

const eventFrame = (body: string, headers: Record<string, string> = {}) =>
  JSON.stringify({
    type: "event",
    data: {
      id: "frame_1",
      method: "POST",
      headers: {
        "svix-id": "msg_1",
        "svix-timestamp": "1717935000",
        "svix-signature": "v1,Zm9yZ2VkIHNpZ25hdHVyZQ==",
        "content-type": "application/json",
        ...headers,
      },
      body: Buffer.from(body, "utf8").toString("base64"),
    },
  });

const listen = Effect.fn("listen")(function* (scenario: Scenario = {}) {
  const { options, mode = "human", persistedToken, drive, respond, webSocketOpens } = scenario;
  const platform = fakePlatform({
    env: { CLERK_CONFIG_DIR: CONFIG_DIR },
    files: persistedToken
      ? {
          [CONFIG_PATH]: JSON.stringify({
            profiles: {},
            relay: { [RELAY_KEY]: { token: persistedToken } },
          }),
        }
      : {},
    respond,
    webSocketOpens,
  });
  const configBefore = platform.files[CONFIG_PATH];

  const exit = yield* Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(webhooksListenProgram({ forwardTo: FWD, ...options }));
    yield* yieldToMacrotasks;
    const socket = () => {
      const last = platform.webSockets.at(-1);
      if (!last) throw new Error("no relay socket was opened");
      return last;
    };
    if (drive) yield* drive({ platform, fiber, socket });
    yield* Fiber.interrupt(fiber);
    return yield* Fiber.await(fiber);
  }).pipe(Effect.provide(testMainLayer(platform.layer, mode)));

  const config = JSON.parse(platform.files[CONFIG_PATH] ?? "null") as {
    relay?: Record<string, { token: string }>;
  } | null;
  return {
    exit,
    platform,
    persisted: config?.relay?.[RELAY_KEY]?.token,
    configRewritten: platform.files[CONFIG_PATH] !== configBefore,
  };
});

/** Let a program that fails validation finish, rather than racing the interrupt. */
const settle = ({ fiber }: Drive) => Fiber.await(fiber).pipe(Effect.asVoid);

/** Wait for the relay socket to open and the ready output to print. */
const ready = ({ platform }: Drive) =>
  until(() => platform.webSockets.length > 0).pipe(Effect.andThen(yieldToMacrotasks));

describe("webhooks listen (Effect)", () => {
  describe("validation", () => {
    it.effect("missing --forward-to is a usage error with a <url>-placeholder example", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { exit, platform } = yield* listen({
          options: { forwardTo: undefined },
          drive: settle,
        });

        const error = failureOf(exit);
        expect(error).toBeInstanceOf(UsageError);
        expect(error).toMatchObject({
          message: "--forward-to <url> is required.",
          examples: [{ command: "clerk webhooks listen --forward-to <url>" }],
        });
        expect(platform.files[CONFIG_PATH]).toBeUndefined();
        expect(platform.webSockets).toEqual([]);
      }),
    );

    it.effect.each(["not-a-url", "ftp://example.com"])(
      "invalid --forward-to %s is a usage error",
      (forwardTo) =>
        Effect.gen(function* () {
          yield* captureLog;
          const { exit } = yield* listen({ options: { forwardTo }, drive: settle });

          expect(failureOf(exit)).toBeInstanceOf(UsageError);
        }),
    );

    it.effect("a malformed --token is a usage error", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { exit } = yield* listen({ options: { token: "nope" }, drive: settle });

        expect(failureOf(exit)).toMatchObject({
          _tag: "UsageError",
          message: expect.stringContaining('Invalid --token "nope"'),
        });
      }),
    );

    it.effect("an invalid --header is a usage error before any persistence", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { exit, platform } = yield* listen({
          options: { header: ["not-a-pair"] },
          drive: settle,
        });

        expect(failureOf(exit)).toBeInstanceOf(UsageError);
        expect(platform.files[CONFIG_PATH]).toBeUndefined();
      }),
    );
  });

  describe("connect", () => {
    it.effect("first run generates, persists, and starts the relay with a c_ token", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const { persisted, platform } = yield* listen({ drive: ready });

        expect(persisted).toMatch(/^c_[0-9A-Za-z]{10}$/);
        expect(platform.webSockets).toMatchObject([
          { url: RELAY_WS_URL, sent: [startFrame(persisted!)] },
        ]);
        expect(captured.err).toContain("Webhook relay ready");
        expect(captured.err).toContain(`https://webhooks.clerk.com/in/${persisted}/`);
        // Without --token, the banner warns the token is auto-generated.
        expect(captured.err).toContain("auto-generated relay token");
        expect(captured.err).toContain(`--token ${persisted}`);
      }),
    );

    it.effect("reuses the persisted token across runs without rewriting it", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { platform, configRewritten } = yield* listen({
          persistedToken: "c_Persisted1",
          drive: ready,
        });

        expect(platform.webSockets[0]?.sent).toEqual([startFrame("c_Persisted1")]);
        expect(configRewritten).toBe(false);
      }),
    );

    it.effect("--token pins and persists the token, with no auto-generated warning", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const { persisted, platform } = yield* listen({
          options: { token: "c_Pinned1234" },
          drive: ready,
        });

        expect(persisted).toBe("c_Pinned1234");
        expect(platform.webSockets[0]?.sent).toEqual([startFrame("c_Pinned1234")]);
        expect(captured.err).not.toContain("auto-generated relay token");
      }),
    );

    it.effect("emits a lean NDJSON ready line in agent mode", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        yield* listen({ mode: "agent", persistedToken: "c_Stable9999", drive: ready });

        expect(JSON.parse(captured.out)).toEqual({
          type: "ready",
          relay_url: "https://webhooks.clerk.com/in/c_Stable9999/",
          forward_to: FWD,
        });
        expect(captured.err).not.toContain("Webhook relay ready");
      }),
    );

    it.effect("--json emits NDJSON in human mode too", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        yield* listen({ options: { json: true }, persistedToken: "c_Stable9999", drive: ready });

        expect(JSON.parse(captured.out)).toMatchObject({ type: "ready" });
      }),
    );

    it.effect("svix-* in --header warns at startup that it can't be overridden", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        yield* listen({ options: { header: ["svix-id:forged"] }, drive: ready });

        expect(captured.err).toContain("can't be overridden");
      }),
    );

    it.effect("fails when the relay can't be reached within 30s", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const { exit, platform } = yield* listen({
          webSocketOpens: () => false,
          drive: ({ fiber }) =>
            Effect.gen(function* () {
              yield* TestClock.adjust("30 seconds");
              yield* Fiber.await(fiber);
            }),
        });

        expect(failureOf(exit)).toBeInstanceOf(RelayUnreachableError);
        // Every refused dial is retried after the reconnect delay until then.
        expect(platform.webSockets).toEqual([]);
        expect(captured.err).toContain("relay connection lost — reconnecting…");
      }),
    );

    it.effect("gives up on a dial that never opens after 30s, closing it", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { exit, platform } = yield* listen({
          webSocketOpens: () => "pending",
          drive: ({ fiber }) =>
            Effect.gen(function* () {
              yield* TestClock.adjust("30 seconds");
              yield* Fiber.await(fiber);
            }),
        });

        expect(failureOf(exit)).toBeInstanceOf(RelayUnreachableError);
        expect(platform.webSockets).toMatchObject([{ sent: [], isClosed: true }]);
      }),
    );
  });

  describe("forward", () => {
    it.effect(
      "POSTs a delivery to the handler, frames the response back, and prints an event line",
      () =>
        Effect.gen(function* () {
          const captured = yield* captureLog;
          const { platform } = yield* listen({
            mode: "agent",
            options: { header: ["x-env:dev"] },
            respond: () => new Response("handled", { status: 201 }),
            drive: (drive) =>
              Effect.gen(function* () {
                yield* ready(drive);
                captured.clear();
                drive.socket().receive(eventFrame('{"type":"user.created"}'));
                yield* until(() => drive.socket().sent.length > 1);
              }),
          });

          expect(platform.requests).toMatchObject([
            {
              method: "POST",
              url: FWD,
              body: '{"type":"user.created"}',
              headers: { "svix-id": "msg_1", "x-env": "dev" },
            },
          ]);
          const reply = JSON.parse(platform.webSockets[0]!.sent[1]!) as {
            type: string;
            data: { id: string; status: number; body: string };
          };
          expect(reply).toMatchObject({ type: "event", data: { id: "frame_1", status: 201 } });
          expect(Buffer.from(reply.data.body, "base64").toString("utf8")).toBe("handled");
          expect(JSON.parse(captured.out)).toMatchObject({
            type: "event",
            svix_id: "msg_1",
            event_type: "user.created",
            forward_status: 201,
          });
          // No signing secret, so a forged signature is forwarded without a warning.
          expect(captured.err).not.toContain("verification");
        }),
    );

    it.effect("prints arrival and result lines in human mode", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        yield* listen({
          respond: () => new Response("nope", { status: 401 }),
          drive: (drive) =>
            Effect.gen(function* () {
              yield* ready(drive);
              captured.clear();
              drive.socket().receive(eventFrame('{"type":"user.updated"}'));
              yield* until(() => drive.socket().sent.length > 1);
              yield* yieldToMacrotasks;
            }),
        });

        const plain = Bun.stripANSI(captured.err);
        expect(plain).toMatch(/\d{2}:\d{2}:\d{2} --> user\.updated msg_1\n/);
        expect(plain).toMatch(/\d{2}:\d{2}:\d{2} <-- 401 POST \/api\/webhooks 0ms\n/);
        expect(plain).toContain("auth.protect()");
      }),
    );

    it.effect("ignores non-event frames", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { platform } = yield* listen({
          drive: (drive) =>
            Effect.gen(function* () {
              yield* ready(drive);
              drive.socket().receive('{"type":"ping"}');
              drive.socket().receive("not json");
              yield* yieldToMacrotasks;
            }),
        });

        expect(platform.requests).toEqual([]);
      }),
    );
  });

  describe("heartbeat", () => {
    it.effect("pings only after 30s of silence", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const pings: number[] = [];
        yield* listen({
          drive: (drive) =>
            Effect.gen(function* () {
              yield* ready(drive);
              yield* TestClock.adjust("15 seconds");
              pings.push(drive.socket().pings);
              yield* TestClock.adjust("15 seconds");
              pings.push(drive.socket().pings);
            }),
        });

        expect(pings).toEqual([0, 1]);
      }),
    );

    it.effect("an inbound frame resets the silence clock", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const pings: number[] = [];
        yield* listen({
          drive: (drive) =>
            Effect.gen(function* () {
              yield* ready(drive);
              yield* TestClock.adjust("20 seconds");
              drive.socket().receive('{"type":"keepalive"}');
              yield* yieldToMacrotasks;
              yield* TestClock.adjust("25 seconds");
              pings.push(drive.socket().pings);
              yield* TestClock.adjust("15 seconds");
              pings.push(drive.socket().pings);
            }),
        });

        expect(pings).toEqual([0, 1]);
      }),
    );

    it.effect("a failed ping closes the dead socket and redials with the same token", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { platform } = yield* listen({
          persistedToken: "c_Persisted1",
          drive: (drive) =>
            Effect.gen(function* () {
              yield* ready(drive);
              drive.socket().pingFails = true;
              yield* TestClock.adjust("30 seconds");
              yield* TestClock.adjust("1 second");
              yield* until(() => drive.platform.webSockets.length === 2);
            }),
        });

        expect(platform.webSockets[0]).toMatchObject({ isClosed: true, closedByClient: null });
        expect(platform.webSockets[1]?.sent).toEqual([startFrame("c_Persisted1")]);
      }),
    );
  });

  describe("reconnect", () => {
    it.effect("a dropped connection reconnects with the same token after the delay", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const counts: number[] = [];
        const { platform } = yield* listen({
          persistedToken: "c_Persisted1",
          drive: (drive) =>
            Effect.gen(function* () {
              yield* ready(drive);
              drive.socket().close(1006);
              yield* yieldToMacrotasks;
              counts.push(drive.platform.webSockets.length);
              yield* TestClock.adjust("1 second");
              yield* until(() => drive.platform.webSockets.length === 2);
            }),
        });

        expect(counts).toEqual([1]);
        expect(platform.webSockets[1]?.sent).toEqual([startFrame("c_Persisted1")]);
        expect(captured.err).toContain("relay connection lost — reconnecting…");
      }),
    );

    it.effect("emits a structured reconnecting line in agent mode", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        yield* listen({
          mode: "agent",
          drive: (drive) =>
            Effect.gen(function* () {
              yield* ready(drive);
              captured.clear();
              drive.socket().close(1001);
              yield* yieldToMacrotasks;
            }),
        });

        expect(JSON.parse(captured.out.trim())).toEqual({ type: "reconnecting" });
      }),
    );

    it.effect("a 1008 collision rotates, persists, and redials with a fresh token", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const { platform, persisted } = yield* listen({
          persistedToken: "c_Persisted1",
          drive: (drive) =>
            Effect.gen(function* () {
              yield* ready(drive);
              drive.socket().close(1008, "token in use");
              yield* TestClock.adjust("1 second");
              yield* until(() => drive.platform.webSockets.length === 2);
            }),
        });

        expect(persisted).toMatch(/^c_[0-9A-Za-z]{10}$/);
        expect(persisted).not.toBe("c_Persisted1");
        expect(platform.webSockets[1]?.sent).toEqual([startFrame(persisted!)]);
        expect(captured.err).not.toContain("reconnecting");
      }),
    );
  });

  describe("shutdown", () => {
    it("Ctrl-C waits the whole drain budget, not the shared 250ms cap", () => {
      expect(LISTEN_EXIT_HOLD_MS).toBe(SHUTDOWN_DRAIN_MS);
      expect(LISTEN_EXIT_HOLD_MS).toBeGreaterThan(INTERRUPT_HOLD_MS);
    });

    it.effect("Ctrl-C closes the relay socket normally and ends as an interrupt", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { exit, platform } = yield* listen({ drive: ready });

        expect(Exit.hasInterrupts(exit)).toBe(true);
        expect(platform.webSockets[0]).toMatchObject({ closedByClient: 1000 });
      }),
    );

    it.effect(
      "Ctrl-C before the relay socket opens closes the dial without a start frame or a probe",
      () =>
        Effect.gen(function* () {
          const captured = yield* captureLog;
          const { exit, platform } = yield* listen({
            webSocketOpens: () => "pending",
            drive: (drive) =>
              Effect.gen(function* () {
                yield* until(() => drive.platform.webSockets.length === 1);
                // Still dialling, short of the 30s unreachable timeout.
                yield* TestClock.adjust("29 seconds");
                yield* yieldToMacrotasks;
              }),
          });

          expect(Exit.hasInterrupts(exit)).toBe(true);
          expect(platform.webSockets).toHaveLength(1);
          expect(platform.webSockets[0]).toMatchObject({ sent: [], pings: 0, isClosed: true });
          expect(captured.out).toBe("");
        }),
    );

    it.effect("Ctrl-C lets an in-flight forward finish before exiting", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const { promise: handled, resolve: answer } = Promise.withResolvers<Response>();
        yield* listen({
          mode: "agent",
          respond: () => handled,
          drive: (drive) =>
            Effect.gen(function* () {
              yield* ready(drive);
              captured.clear();
              drive.socket().receive(eventFrame('{"type":"user.created"}'));
              yield* until(() => drive.platform.requests.length === 1);
              const stopping = yield* Effect.forkChild(Fiber.interrupt(drive.fiber));
              yield* yieldToMacrotasks;
              expect(drive.socket().closedByClient).toBe(1000);
              answer(new Response("late", { status: 200 }));
              yield* Fiber.join(stopping);
            }),
        });

        expect(JSON.parse(captured.out)).toMatchObject({ type: "event", forward_status: 200 });
      }),
    );

    it.effect("Ctrl-C stops waiting on a hung forward after 2s", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { exit } = yield* listen({
          respond: () => new Promise<Response>(() => {}),
          drive: (drive) =>
            Effect.gen(function* () {
              yield* ready(drive);
              drive.socket().receive(eventFrame('{"type":"user.created"}'));
              yield* until(() => drive.platform.requests.length === 1);
              const stopping = yield* Effect.forkChild(Fiber.interrupt(drive.fiber));
              yield* until(() => drive.socket().isClosed);
              yield* yieldToMacrotasks;
              expect(stopping.pollUnsafe()).toBeUndefined();
              yield* TestClock.adjust("2 seconds");
              yield* Fiber.join(stopping);
            }),
        });

        expect(Exit.hasInterrupts(exit)).toBe(true);
      }),
    );
  });
});
