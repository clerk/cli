import { test, expect, describe, beforeEach, afterEach, mock, spyOn } from "bun:test";
import { ERROR_CODE } from "../../lib/errors.ts";
import { stubFetch, useCaptureLog } from "../../test/lib/stubs.ts";
import type { IRelayClient, RelayClientOptions } from "./relay-client.ts";
import type { RelayEventFrame } from "./relay-protocol.ts";

const relayClients: FakeRelayClient[] = [];
const lastClient = () => relayClients.at(-1);

class FakeRelayClient implements IRelayClient {
  token: string;
  started = false;
  stopped = false;

  constructor(readonly options: RelayClientOptions) {
    this.token = options.token;
    relayClients.push(this);
  }

  start(): Promise<void> {
    this.started = true;
    return Promise.resolve();
  }

  stop(): void {
    this.stopped = true;
  }
}

mock.module("./relay-client.ts", () => ({ RelayClient: FakeRelayClient }));

const mockGetRelayEntry = mock();
const mockSetRelayEntry = mock();
mock.module("../../lib/config.ts", () => ({
  // fetch.ts (imported process-wide) reads these from config.ts.
  getTelemetryDisabled: async () => false,
  getTelemetryNoticeShown: async () => true,
  getRelayEntry: (...args: unknown[]) => mockGetRelayEntry(...args),
  setRelayEntry: (...args: unknown[]) => mockSetRelayEntry(...args),
}));

const mockIsAgent = mock();
mock.module("../../startup/mode.ts", () => ({
  isAgent: (...args: unknown[]) => mockIsAgent(...args),
  isHuman: (...args: unknown[]) => !mockIsAgent(...args),
  setMode: () => {},
  getMode: () => "human",
}));

// The drain reports the interrupt before exiting, which pulls telemetry.ts into
// this file's graph — and it imports far more of config.ts than the partial mock
// above provides. Stubbing it keeps the graph small and lets the drain assert
// what it reported.
const mockFinalizeAndSendTelemetry = mock(
  async (_result: { outcome: string; exitCode: number }) => {},
);
mock.module("../../lib/telemetry.ts", () => ({
  finalizeAndSendTelemetry: (...args: [{ outcome: string; exitCode: number }]) =>
    mockFinalizeAndSendTelemetry(...args),
}));

const { webhooksListen } = await import("./listen.ts");

const RELAY_KEY = "__relay_only__";

function event(body: string, overrides: Partial<RelayEventFrame> = {}): RelayEventFrame {
  return {
    id: "frame_1",
    method: "POST",
    headers: {
      "svix-id": "msg_1",
      "svix-timestamp": "1717935000",
      "svix-signature": "v1,Zm9yZ2VkIHNpZ25hdHVyZQ==",
      "content-type": "application/json",
    },
    bodyB64: Buffer.from(body, "utf8").toString("base64"),
    ...overrides,
  };
}

/** listen never resolves; run it and wait until the ready output lands. */
const FWD = "http://localhost:3000/api/webhooks";

async function startListen(
  options: Parameters<typeof webhooksListen>[0],
  captured: { out: string; err: string },
): Promise<void> {
  // --forward-to is required; default it so individual tests opt in to overrides.
  const run = webhooksListen({ forwardTo: FWD, ...options });
  run.catch(() => {});
  for (let i = 0; i < 50; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (captured.out.includes('"ready"') || captured.err.includes("Webhook relay ready")) return;
  }
  throw new Error("listen never became ready");
}

describe("webhooks listen (V1, relay-only)", () => {
  const captured = useCaptureLog();
  const originalFetch = globalThis.fetch;
  let savedSigintListeners: NodeJS.SignalsListener[] = [];

  beforeEach(() => {
    // `listen`'s Ctrl-C path exits through `exitInterrupted`, which re-raises
    // SIGINT for real. `process.kill` is not stubbable, so without this the
    // drain test takes the whole test worker down instead of asserting.
    process.env.CLERK_CLI_NO_SIGNAL_RERAISE = "1";
    savedSigintListeners = process.listeners("SIGINT") as NodeJS.SignalsListener[];
    mockIsAgent.mockReturnValue(false);
    relayClients.length = 0;
    mockGetRelayEntry.mockResolvedValue(undefined);
    mockSetRelayEntry.mockResolvedValue(undefined);
  });

  afterEach(() => {
    delete process.env.CLERK_CLI_NO_SIGNAL_RERAISE;
    process.removeAllListeners("SIGINT");
    for (const listener of savedSigintListeners) process.on("SIGINT", listener);
    globalThis.fetch = originalFetch;
    mockGetRelayEntry.mockReset();
    mockSetRelayEntry.mockReset();
    mockIsAgent.mockReset();
  });

  test("invalid --header is a usage error before any persistence", async () => {
    await expect(webhooksListen({ header: ["not-a-pair"] })).rejects.toMatchObject({
      code: ERROR_CODE.USAGE_ERROR,
    });
    expect(mockGetRelayEntry).not.toHaveBeenCalled();
  });

  test("first run generates and persists a c_-prefixed token under the reserved key", async () => {
    await startListen({}, captured);

    expect(mockGetRelayEntry).toHaveBeenCalledWith(RELAY_KEY);
    const [key, entry] = mockSetRelayEntry.mock.calls[0] as [string, { token: string }];
    expect(key).toBe(RELAY_KEY);
    expect(entry.token).toMatch(/^c_[0-9A-Za-z]{10}$/);
    expect(lastClient()?.started).toBe(true);
    expect(lastClient()?.token).toBe(entry.token);
    // No backend: the banner never carries a signing secret.
    expect(captured.err).toContain("Webhook relay ready");
  });

  test("reuses the persisted token across runs (stable URL), no rewrite when unchanged", async () => {
    mockGetRelayEntry.mockResolvedValue({ token: "c_Persisted1" });

    await startListen({}, captured);

    expect(lastClient()?.token).toBe("c_Persisted1");
    expect(mockSetRelayEntry).not.toHaveBeenCalled();
  });

  test("--token pins the token", async () => {
    await startListen({ token: "c_Pinned1234" }, captured);

    expect(lastClient()?.token).toBe("c_Pinned1234");
    expect(mockSetRelayEntry).toHaveBeenCalledWith(RELAY_KEY, { token: "c_Pinned1234" });
  });

  test("--token with a malformed value is a usage error", async () => {
    await expect(webhooksListen({ token: "nope" })).rejects.toMatchObject({
      code: ERROR_CODE.USAGE_ERROR,
    });
  });

  test("without --token, the banner warns the token is auto-generated and how to pin it", async () => {
    mockGetRelayEntry.mockResolvedValue(undefined);

    await startListen({ forwardTo: "http://localhost:3000/api/webhooks" }, captured);

    expect(captured.err).toContain("auto-generated relay token");
    expect(captured.err).toContain("--token");
    expect(captured.err).toContain("clerk webhooks token");
  });

  test("with --token, no auto-generated-token warning is shown", async () => {
    await startListen(
      { token: "c_Pinned1234", forwardTo: "http://localhost:3000/api/webhooks" },
      captured,
    );

    expect(captured.err).not.toContain("auto-generated relay token");
  });

  test("emits a lean NDJSON ready line in agent mode", async () => {
    mockIsAgent.mockReturnValue(true);
    mockGetRelayEntry.mockResolvedValue({ token: "c_Stable9999" });

    await startListen({ forwardTo: "http://localhost:3000/api/webhooks" }, captured);

    const ready = JSON.parse(captured.out) as Record<string, unknown>;
    expect(ready).toEqual({
      type: "ready",
      relay_url: "https://webhooks.clerk.com/in/c_Stable9999/",
      forward_to: "http://localhost:3000/api/webhooks",
    });
    expect(ready).not.toHaveProperty("signing_secret");
    expect(ready).not.toHaveProperty("endpoint_id");
  });

  test("registers its own SIGINT handler before the socket opens", async () => {
    await startListen({}, captured);

    expect(process.listenerCount("SIGINT")).toBe(1);
    expect(lastClient()?.started).toBe(true);
  });

  test("missing --forward-to is a usage error before any persistence", async () => {
    await expect(webhooksListen({})).rejects.toMatchObject({ code: ERROR_CODE.USAGE_ERROR });
    expect(mockGetRelayEntry).not.toHaveBeenCalled();
  });

  test("missing --forward-to carries a <url>-placeholder example for the handler to show", async () => {
    await expect(webhooksListen({})).rejects.toMatchObject({
      examples: [
        {
          command: "clerk webhooks listen --forward-to <url>",
          description: expect.any(String),
        },
      ],
    });
  });

  test.each(["not-a-url", "", "ftp://example.com"])(
    "invalid --forward-to %p is a usage error",
    async (bad) => {
      await expect(webhooksListen({ forwardTo: bad })).rejects.toMatchObject({
        code: ERROR_CODE.USAGE_ERROR,
      });
    },
  );

  test("svix-* in --header warns at startup that it can't be overridden", async () => {
    await startListen({ header: ["svix-id:forged"] }, captured);
    expect(captured.err).toContain("can't be overridden");
  });

  test("delivery with --forward-to POSTs to the handler and frames the response back", async () => {
    mockIsAgent.mockReturnValue(true);
    let forwarded: { url: string; headers: Headers; body: string } | undefined;
    stubFetch(async (input, init) => {
      forwarded = {
        url: input.toString(),
        headers: new Headers(init?.headers),
        body: String(init?.body),
      };
      return new Response("handled", { status: 201 });
    });

    await startListen(
      { forwardTo: "http://localhost:3000/api/webhooks", header: ["x-env:dev"] },
      captured,
    );
    captured.clear();

    const replies: string[] = [];
    lastClient()!.options.onEvent(event('{"type":"user.created"}'), (frame) => replies.push(frame));
    for (let i = 0; i < 20 && replies.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    expect(forwarded?.url).toBe("http://localhost:3000/api/webhooks");
    expect(forwarded?.headers.get("svix-id")).toBe("msg_1");
    expect(forwarded?.headers.get("x-env")).toBe("dev");
    expect(forwarded?.body).toBe('{"type":"user.created"}');

    const reply = JSON.parse(replies[0]!) as { data: { status: number; body: string } };
    expect(reply.data.status).toBe(201);
    expect(Buffer.from(reply.data.body, "base64").toString("utf8")).toBe("handled");

    const line = JSON.parse(captured.out) as { forward_status: number };
    expect(line.forward_status).toBe(201);
  });

  test("forwards without verifying — a forged signature produces no warning", async () => {
    mockIsAgent.mockReturnValue(true);
    stubFetch(async () => new Response("ok", { status: 200 }));

    await startListen({}, captured);
    captured.clear();

    // Signature is intentionally bogus; V1 has no signing secret, so no verify.
    lastClient()!.options.onEvent(event('{"type":"user.created"}'), () => {});
    for (let i = 0; i < 20 && !captured.out.includes('"type":"event"'); i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    expect(captured.err).not.toContain("verification");
    expect(captured.out).toContain('"type":"event"');
  });

  test("token rotation persists the new token under the reserved key", async () => {
    await startListen({}, captured);

    await lastClient()!.options.onTokenRotated("c_Zz98Yy76Xx");

    expect(mockSetRelayEntry).toHaveBeenLastCalledWith(RELAY_KEY, { token: "c_Zz98Yy76Xx" });
  });

  test("SIGINT stops the relay client and exits 130", async () => {
    await startListen({}, captured);

    const exitSpy = spyOn(process, "exit").mockImplementation((() => {}) as () => never);
    try {
      process.emit("SIGINT");
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(lastClient()!.stopped).toBe(true);
      expect(exitSpy).toHaveBeenCalledWith(130);
    } finally {
      exitSpy.mockRestore();
    }
  });

  test("SIGINT reports the interrupted run before exiting", async () => {
    // `listen` handles its own Ctrl-C so it can drain in-flight forwards, and it
    // used to exit without telling telemetry anything — leaving the command most
    // likely to actually receive a SIGINT as the one that never reported it.
    mockFinalizeAndSendTelemetry.mockClear();
    await startListen({}, captured);

    const exitSpy = spyOn(process, "exit").mockImplementation((() => {}) as () => never);
    try {
      process.emit("SIGINT");
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(mockFinalizeAndSendTelemetry).toHaveBeenCalled();
      // Draining makes the shutdown clean, not the run successful.
      expect(mockFinalizeAndSendTelemetry.mock.calls[0]?.[0]).toMatchObject({
        outcome: "abort",
        exitCode: 130,
      });
    } finally {
      exitSpy.mockRestore();
    }
  });

  test("onReconnect logs a reconnecting message to stderr (human mode)", async () => {
    await startListen({}, captured);
    captured.clear();

    lastClient()!.options.onReconnect();

    expect(captured.err).toContain("reconnect");
  });

  test("onReconnect emits a structured NDJSON line in agent mode", async () => {
    mockIsAgent.mockReturnValue(true);
    await startListen({}, captured);
    captured.clear();

    lastClient()!.options.onReconnect();

    expect(JSON.parse(captured.out.trim())).toEqual({ type: "reconnecting" });
  });
});
