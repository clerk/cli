import { describe, expect, it } from "@effect/vitest";
import { captureLog, runCommand } from "../../test/lib/effect.ts";
import { Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { UsageError } from "../../lib/errors.ts";
import { type FakePlatformOptions, fakePlatform } from "../../test/lib/platform.ts";
import { buildForwardHeaders, forwardDelivery, parseHeaderFlag } from "./forward.ts";

describe("parseHeaderFlag", () => {
  it.each<{ label: string; value: string; expected: [string, string] }>([
    { label: "simple pair", value: "x-env:dev", expected: ["x-env", "dev"] },
    {
      label: "value containing colons (split on FIRST colon)",
      value: "authorization:Bearer abc:def",
      expected: ["authorization", "Bearer abc:def"],
    },
    { label: "empty value", value: "x-empty:", expected: ["x-empty", ""] },
    { label: "trims whitespace", value: " x-env : dev ", expected: ["x-env", "dev"] },
  ])("parses $label", ({ value, expected }) => {
    expect(Effect.runSync(parseHeaderFlag(value))).toEqual(expected);
  });

  it.each([
    { label: "pair without a colon", value: "not-a-pair" },
    { label: "pair with an empty key", value: ":value" },
  ])("fails with a usage error on $label", ({ value }) => {
    expect(Effect.runSync(Effect.flip(parseHeaderFlag(value)))).toBeInstanceOf(UsageError);
  });
});

describe("buildForwardHeaders", () => {
  const eventHeaders = {
    "svix-id": "msg_1",
    "svix-timestamp": "1717935000",
    "svix-signature": "v1,abc",
    "content-type": "application/json",
  };

  it("preserves delivery headers and adds extras", () => {
    const extra = new Headers({ "x-env": "dev" });
    const headers = buildForwardHeaders(eventHeaders, extra);

    expect(headers.get("svix-id")).toBe("msg_1");
    expect(headers.get("content-type")).toBe("application/json");
    expect(headers.get("x-env")).toBe("dev");
  });

  it("extras may override non-svix delivery headers", () => {
    const extra = new Headers({ "Content-Type": "text/plain" });
    const headers = buildForwardHeaders(eventHeaders, extra);

    expect(headers.get("content-type")).toBe("text/plain");
  });

  it.each([
    { label: "lowercase", key: "svix-signature" },
    { label: "uppercase", key: "SVIX-SIGNATURE" },
    { label: "mixed case", key: "Svix-Signature" },
  ])("extras can never override svix-* headers ($label)", ({ key }) => {
    const extra = new Headers({ [key]: "v1,forged" });
    const headers = buildForwardHeaders(eventHeaders, extra);

    expect(headers.get("svix-signature")).toBe("v1,abc");
  });

  it("strips hop-by-hop headers from event headers", () => {
    const withHopByHop = {
      ...eventHeaders,
      host: "svix-relay.example.com",
      connection: "keep-alive",
      "transfer-encoding": "chunked",
    };
    const headers = buildForwardHeaders(withHopByHop, new Headers());

    expect(headers.has("host")).toBe(false);
    expect(headers.has("connection")).toBe(false);
    expect(headers.has("transfer-encoding")).toBe(false);
    expect(headers.get("svix-id")).toBe("msg_1");
  });

  it("allows duplicate extra headers via append", () => {
    const extra = new Headers();
    extra.append("x-custom", "first");
    extra.append("x-custom", "second");
    const headers = buildForwardHeaders({}, extra);

    expect(headers.get("x-custom")).toBe("first, second");
  });
});

describe("forwardDelivery", () => {
  const FORWARD_TO = "http://localhost:3000/api/webhooks";

  const forward = Effect.fn("forward")(function* (
    respond: FakePlatformOptions["respond"],
    headers = buildForwardHeaders({ "svix-id": "msg_1" }, new Headers()),
  ) {
    const platform = fakePlatform({ respond });
    const exit = yield* runCommand(
      forwardDelivery({ forwardTo: FORWARD_TO, method: "POST", headers, body: '{"a":1}' }),
      platform.layer,
      "human",
    );
    if (!Exit.isSuccess(exit)) throw new Error("forwardDelivery failed");
    return { outcome: exit.value, requests: platform.requests };
  });

  it.effect("POSTs the body with headers and captures the response", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { outcome, requests } = yield* forward(
        () =>
          new Response("ok body", {
            status: 200,
            headers: { "x-served-by": "test", "content-length": "7" },
          }),
        buildForwardHeaders(
          { "svix-id": "msg_1", "content-type": "application/json" },
          new Headers({ "x-env": "dev" }),
        ),
      );

      expect(requests).toMatchObject([
        {
          method: "POST",
          url: FORWARD_TO,
          body: '{"a":1}',
          headers: { "svix-id": "msg_1", "x-env": "dev", "content-type": "application/json" },
        },
      ]);
      expect(outcome).toEqual({
        status: 200,
        headers: { "x-served-by": "test" },
        bodyText: "ok body",
        bodyB64: Buffer.from("ok body", "utf8").toString("base64"),
        latencyMs: 0,
        failed: false,
      });
    }),
  );

  it.effect("sends no content type when the delivery has none", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { requests } = yield* forward(() => new Response("ok"));

      expect(requests[0]?.headers).not.toHaveProperty("content-type");
      expect(requests[0]?.body).toBe('{"a":1}');
    }),
  );

  it.effect("returns a synthetic 502 when the local handler is unreachable", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { outcome } = yield* forward(() => {
        throw new Error("connection refused");
      });

      expect(outcome).toMatchObject({ failed: true, status: 502, bodyText: "connection refused" });
      expect(Buffer.from(outcome.bodyB64, "base64").toString("utf8")).toBe("connection refused");
    }),
  );

  it.effect("non-2xx handler responses are captured, not thrown", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { outcome } = yield* forward(() => new Response("boom", { status: 500 }));

      expect(outcome).toMatchObject({ failed: false, status: 500, bodyText: "boom" });
    }),
  );

  it.effect("a handler that never answers within 30s yields a synthetic 502", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const platform = fakePlatform({ respond: () => new Promise<Response>(() => {}) });

      const exit = yield* runCommand(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(
            forwardDelivery({
              forwardTo: FORWARD_TO,
              method: "POST",
              headers: new Headers(),
              body: "",
            }),
          );
          yield* TestClock.adjust("30 seconds");
          return yield* Fiber.join(fiber);
        }),
        platform.layer,
        "human",
      );

      expect(exit).toEqual(
        Exit.succeed({
          status: 502,
          headers: {},
          bodyText: "The operation timed out.",
          bodyB64: Buffer.from("The operation timed out.", "utf8").toString("base64"),
          latencyMs: 30_000,
          failed: true,
        }),
      );
    }),
  );
});
