import { afterEach, describe, expect, test } from "bun:test";
import { createHmac, randomBytes } from "node:crypto";
import { Effect, Exit } from "effect";
import { TestClock } from "effect/testing";
import { ERROR_CODE, EXIT_CODE } from "../../startup/errors.ts";
import { toFailure, UsageError } from "../../lib/errors.ts";
import { runCommandEffect } from "../../test/lib/command.ts";
import { failureOf, fakePlatform } from "../../test/lib/platform.ts";
import { useCaptureLog } from "../../test/lib/stubs.ts";
import { _resetMode } from "../../startup/mode.ts";
import {
  decodeWebhookSecret,
  parseDeliveryLine,
  verifyWebhookSignature,
  webhooksVerifyProgram,
  type WebhooksVerifyOptions,
} from "./verify.ts";

const KEY = randomBytes(24);
const SECRET = `whsec_${KEY.toString("base64")}`;
const ID = "msg_2xyz";
// The fake platform's clock is set to this delivery's send time.
const NOW_SECONDS = 1_717_935_000;
const TIMESTAMP = String(NOW_SECONDS);
const PAYLOAD = '{"object":"event","type":"user.created"}';

function sign(id: string, timestamp: string, payload: string, key: Buffer = KEY): string {
  return createHmac("sha256", key).update(`${id}.${timestamp}.${payload}`, "utf8").digest("base64");
}

const VALID_SIGNATURE = `v1,${sign(ID, TIMESTAMP, PAYLOAD)}`;

describe("decodeWebhookSecret", () => {
  test.each([
    { label: "valid whsec_ secret", secret: SECRET, expected: true },
    { label: "missing whsec_ prefix", secret: KEY.toString("base64"), expected: false },
    { label: "empty suffix", secret: "whsec_", expected: false },
    { label: "empty string", secret: "", expected: false },
  ])("$label", ({ secret, expected }) => {
    const key = decodeWebhookSecret(secret);
    expect(key !== null).toBe(expected);
    if (key) expect(key.equals(KEY)).toBe(true);
  });
});

describe("verifyWebhookSignature", () => {
  const base = { secret: SECRET, id: ID, timestamp: TIMESTAMP, payload: PAYLOAD };

  test("accepts a valid single signature", () => {
    expect(verifyWebhookSignature({ ...base, signature: VALID_SIGNATURE })).toBe(true);
  });

  test("accepts when any space-separated entry matches (rotation grace window)", () => {
    const oldKey = randomBytes(24);
    const staleEntry = `v1,${sign(ID, TIMESTAMP, PAYLOAD, oldKey)}`;
    expect(verifyWebhookSignature({ ...base, signature: `${staleEntry} ${VALID_SIGNATURE}` })).toBe(
      true,
    );
  });

  test.each([
    { label: "tampered body", input: { ...base, payload: PAYLOAD + " " } },
    { label: "wrong timestamp", input: { ...base, timestamp: String(Number(TIMESTAMP) + 1) } },
    { label: "wrong id", input: { ...base, id: "msg_other" } },
    {
      label: "wrong secret",
      input: { ...base, secret: `whsec_${randomBytes(24).toString("base64")}` },
    },
  ])("rejects $label", ({ input }) => {
    expect(verifyWebhookSignature({ ...input, signature: VALID_SIGNATURE })).toBe(false);
  });

  test.each([
    { label: "non-v1 version entries", signature: `v1a,${sign(ID, TIMESTAMP, PAYLOAD)}` },
    { label: "entry without a comma", signature: "v1" },
    { label: "empty header", signature: "" },
    { label: "whitespace-only header", signature: "   " },
    { label: "truncated base64 signature", signature: "v1,AAAA" },
    { label: "garbage entry", signature: "v1,!!!not-base64!!!" },
  ])("rejects $label without crashing", ({ signature }) => {
    expect(verifyWebhookSignature({ ...base, signature })).toBe(false);
  });

  test("rejects everything when the secret is malformed", () => {
    expect(
      verifyWebhookSignature({ ...base, secret: "not-a-secret", signature: VALID_SIGNATURE }),
    ).toBe(false);
  });
});

describe("parseDeliveryLine", () => {
  test("extracts the four fields from a listen event line", () => {
    const line = JSON.stringify({
      type: "event",
      svix_id: ID,
      event_type: "user.created",
      headers: {
        "svix-id": ID,
        "svix-timestamp": TIMESTAMP,
        "svix-signature": VALID_SIGNATURE,
      },
      body_b64: Buffer.from(PAYLOAD, "utf8").toString("base64"),
      forward_status: 200,
      latency_ms: 12,
    });

    expect(Effect.runSync(parseDeliveryLine(line))).toEqual({
      id: ID,
      timestamp: TIMESTAMP,
      signature: VALID_SIGNATURE,
      payload: PAYLOAD,
    });
  });

  test.each([
    { label: "invalid JSON", raw: "{nope" },
    { label: "non-object JSON", raw: '"hello"' },
  ])("fails with a usage error on $label", ({ raw }) => {
    expect(failureOf(Effect.runSyncExit(parseDeliveryLine(raw)))).toBeInstanceOf(UsageError);
  });

  test("returns undefined fields when headers are missing", () => {
    expect(Effect.runSync(parseDeliveryLine("{}"))).toEqual({
      id: undefined,
      timestamp: undefined,
      signature: undefined,
    });
  });
});

const deliveryLine = (fields: { id?: string; signature?: string; payload?: string } = {}) =>
  JSON.stringify({
    headers: {
      "svix-id": fields.id ?? ID,
      "svix-timestamp": TIMESTAMP,
      "svix-signature": fields.signature ?? VALID_SIGNATURE,
    },
    body_b64: Buffer.from(fields.payload ?? PAYLOAD, "utf8").toString("base64"),
  });

function runVerify(
  options: WebhooksVerifyOptions,
  {
    files = {},
    stdin,
    mode = "human",
  }: { files?: Record<string, string>; stdin?: string; mode?: "human" | "agent" } = {},
) {
  const platform = fakePlatform({ files, stdin });
  return runCommandEffect(
    Effect.andThen(TestClock.setTime(NOW_SECONDS * 1000), webhooksVerifyProgram(options)),
    platform.layer,
    mode,
  );
}

const reportedFailureOf = <A, E>(exit: Exit.Exit<A, E>) => toFailure(failureOf(exit));

describe("webhooks verify command", () => {
  const captured = useCaptureLog();

  afterEach(() => {
    _resetMode();
  });

  const explicitFlags = () => ({
    secret: SECRET,
    id: ID,
    timestamp: TIMESTAMP,
    signature: VALID_SIGNATURE,
  });

  test("verifies with explicit flags and a payload file", async () => {
    const exit = await runVerify(
      { ...explicitFlags(), payload: "@/work/body.json" },
      { files: { "/work/body.json": PAYLOAD } },
    );

    expect(Exit.isSuccess(exit)).toBe(true);
    expect(captured.err).toContain("Signature verified.");
    expect(captured.out).toBe("");
  });

  test("verifies from a --delivery event file alone", async () => {
    const exit = await runVerify(
      { secret: SECRET, delivery: "@/work/event.json" },
      { files: { "/work/event.json": `${deliveryLine()}\n` } },
    );

    expect(Exit.isSuccess(exit)).toBe(true);
    expect(captured.err).toContain("Signature verified.");
  });

  test("a multi-line --delivery file verifies against the first non-empty line", async () => {
    const secondLine = deliveryLine({
      id: "msg_later",
      signature: "v1,deadbeef",
      payload: '{"type":"user.deleted"}',
    });

    const exit = await runVerify(
      { secret: SECRET, delivery: "@/work/events.ndjson" },
      { files: { "/work/events.ndjson": `${deliveryLine()}\n${secondLine}\n` } },
    );

    expect(Exit.isSuccess(exit)).toBe(true);
    expect(captured.err).toContain("Signature verified.");
  });

  test("skips the `ready` line of a full `listen --json` stream", async () => {
    const ready = JSON.stringify({ type: "ready", relayUrl: "https://relay.test/c_AbCd123456" });

    const exit = await runVerify(
      { secret: SECRET, delivery: "@/work/stream.ndjson" },
      { files: { "/work/stream.ndjson": `${ready}\n${deliveryLine()}\n` } },
    );

    expect(Exit.isSuccess(exit)).toBe(true);
    expect(captured.err).toContain("Signature verified.");
  });

  test("explicit flags override --delivery fields", async () => {
    // The file's svix-id would fail; the explicit --id matching the signature wins.
    const exit = await runVerify(
      { secret: SECRET, delivery: "@/work/event.json", id: ID },
      { files: { "/work/event.json": deliveryLine({ id: "msg_other" }) } },
    );

    expect(Exit.isSuccess(exit)).toBe(true);
    expect(captured.err).toContain("Signature verified.");
  });

  test("a signature mismatch fails with exit 1 and invalid_webhook_signature", async () => {
    const exit = await runVerify(
      { ...explicitFlags(), payload: "@/work/body.json" },
      { files: { "/work/body.json": PAYLOAD + "tampered" } },
    );

    const error = reportedFailureOf(exit);
    expect(error.message).toBe("Signature verification failed: no signature entry matched.");
    expect(error).toMatchObject({
      code: ERROR_CODE.INVALID_WEBHOOK_SIGNATURE,
      exitCode: EXIT_CODE.GENERAL,
    });
  });

  test.each([
    { label: "agent mode without --json", flags: {}, mode: "agent" as const },
    { label: "--json in a human TTY", flags: { json: true }, mode: "human" as const },
  ])("success in $label emits {valid: true} on stdout", async ({ flags, mode }) => {
    await runVerify(
      { ...explicitFlags(), ...flags, payload: "@/work/body.json" },
      { files: { "/work/body.json": PAYLOAD }, mode },
    );

    expect(captured.out).toBe('{"valid":true}');
    expect(captured.err).toBe("");
  });

  test.each([
    { label: "stale", offset: -3600, expected: "the timestamp is 60 minutes in the past" },
    { label: "future", offset: 3600, expected: "the timestamp is 60 minutes in the future" },
  ])(
    "mismatch on a $label timestamp includes a humanized skew hint",
    async ({ offset, expected }) => {
      const exit = await runVerify(
        {
          ...explicitFlags(),
          timestamp: String(NOW_SECONDS + offset),
          payload: "@/work/body.json",
        },
        { files: { "/work/body.json": PAYLOAD } },
      );

      expect(reportedFailureOf(exit).message).toContain(expected);
    },
  );

  test("mismatch on a fresh timestamp has no skew hint", async () => {
    const exit = await runVerify(
      { ...explicitFlags(), payload: "@/work/body.json" },
      { files: { "/work/body.json": PAYLOAD + "tampered" } },
    );

    expect(reportedFailureOf(exit).message).not.toContain("Note: the timestamp");
  });

  test("mismatch with a trailing newline in --payload points at it", async () => {
    const exit = await runVerify(
      { ...explicitFlags(), payload: "@/work/body.json" },
      { files: { "/work/body.json": `${PAYLOAD}\n` } },
    );

    expect(reportedFailureOf(exit).message).toContain(
      "Note: the --payload file ends with a trailing newline",
    );
  });

  test.each([
    { label: "missing --secret", options: {} },
    { label: "malformed --secret", options: { secret: "sk_nope" } },
    {
      label: "missing inputs (no --delivery, incomplete flags)",
      options: { secret: SECRET, id: ID },
    },
    {
      label: "non-integer --timestamp",
      options: {
        secret: SECRET,
        id: ID,
        timestamp: "2026-06-09T12:00:00Z",
        signature: VALID_SIGNATURE,
        payload: "-",
      },
    },
    {
      label: "inline --payload (not @file or -)",
      options: {
        secret: SECRET,
        id: ID,
        timestamp: TIMESTAMP,
        signature: VALID_SIGNATURE,
        payload: "{}",
      },
    },
    {
      // An explicit empty --payload must surface as a usage error, not fall
      // through to the --delivery body or hash an `undefined` pre-image.
      label: "empty --payload",
      options: {
        secret: SECRET,
        id: ID,
        timestamp: TIMESTAMP,
        signature: VALID_SIGNATURE,
        payload: "",
      },
    },
    {
      label: "--delivery - with --payload -",
      options: { secret: SECRET, delivery: "-", payload: "-" },
    },
  ])("$label is a usage error", async ({ options }) => {
    const exit = await runVerify(options);

    expect(reportedFailureOf(exit)).toMatchObject({
      code: ERROR_CODE.USAGE_ERROR,
      exitCode: EXIT_CODE.USAGE,
    });
  });

  test.each([
    { label: "--payload", options: { ...explicitFlags(), payload: "@/definitely/not/here.json" } },
    { label: "--delivery", options: { secret: SECRET, delivery: "@/definitely/not/here.json" } },
  ])("a missing $label file maps to file_not_found", async ({ options }) => {
    const exit = await runVerify(options);

    const error = reportedFailureOf(exit);
    expect(error.message).toStartWith("Could not read /definitely/not/here.json: ");
    expect(error).toMatchObject({ code: ERROR_CODE.FILE_NOT_FOUND });
  });

  test("reads the --delivery event line from stdin with -", async () => {
    const exit = await runVerify(
      { secret: SECRET, delivery: "-" },
      { stdin: `${deliveryLine()}\n` },
    );

    expect(Exit.isSuccess(exit)).toBe(true);
    expect(captured.err).toContain("Signature verified.");
  });

  test("reads the --payload body from stdin with -", async () => {
    const exit = await runVerify({ ...explicitFlags(), payload: "-" }, { stdin: PAYLOAD });

    expect(Exit.isSuccess(exit)).toBe(true);
    expect(captured.err).toContain("Signature verified.");
  });

  test("empty --delivery input is a usage error", async () => {
    const exit = await runVerify(
      { secret: SECRET, delivery: "@/work/empty.json" },
      { files: { "/work/empty.json": "\n\n" } },
    );

    expect(reportedFailureOf(exit)).toMatchObject({ code: ERROR_CODE.USAGE_ERROR });
  });
});
