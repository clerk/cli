import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type Effect, Exit } from "effect";
import { runCommandEffect } from "../../test/lib/command.ts";
import {
  failureOf,
  fakePlatform,
  jsonResponse,
  type RecordedRequest,
} from "../../test/lib/platform.ts";
import { useCaptureLog } from "../../test/lib/stubs.ts";
import { _resetMode } from "../../startup/mode.ts";
import { ERROR_CODE } from "../../startup/errors.ts";
import { BapiRequestError, UsageError } from "../../lib/errors.ts";
import type { MainServices } from "../../lib/runtime.ts";
import {
  assertKeylessPayloadEffect,
  patchKeylessConfigEffect,
  pullKeylessConfig,
  readKeylessGroups,
} from "./keyless.ts";

const SECRET_KEY = "sk_test_keyless";
const BAPI_URL = "https://test-bapi.clerk.com";
const TARGET = { secretKey: SECRET_KEY, source: ".env" };

// `workspace_id` is null until the application is claimed.
const INSTANCE = {
  object: "instance",
  id: "ins_1",
  support_email: "old@example.com",
  workspace_id: null,
};
const ORG_SETTINGS = { object: "organization_settings", enabled: false };
const COMMUNICATION = { object: "instance_communication", blocked_country_codes: [] };
const PROTECT = { object: "instance_protect", rules_enabled: false };
const OAUTH_SETTINGS = { object: "oauth_application_settings", dynamic_registration: false };

/** Readable groups keyed by BAPI path, mirroring what a pull collects. */
const READABLE_BODIES: Record<string, unknown> = {
  "/v1/instance": INSTANCE,
  "/v1/instance/communication": COMMUNICATION,
  "/v1/instance/organization_settings": ORG_SETTINGS,
  "/v1/instance/protect": PROTECT,
  "/v1/instance/oauth_application_settings": OAUTH_SETTINGS,
};

const FULL_ENVELOPE = {
  instance: INSTANCE,
  communication: COMMUNICATION,
  organization_settings: ORG_SETTINGS,
  protect: PROTECT,
  oauth_application_settings: OAUTH_SETTINGS,
};

/**
 * A Backend API whose PATCHes merge into the resource and echo it back, apart
 * from `PATCH /v1/instance`, which answers 204 as the real API does.
 */
function respondDefault(request: RecordedRequest): Response | undefined {
  const path = new URL(request.url).pathname;
  if (request.method === "GET") {
    const body = READABLE_BODIES[path];
    return body ? jsonResponse(body) : undefined;
  }
  if (request.method !== "PATCH") return undefined;
  if (path === "/v1/instance") return new Response(null, { status: 204 });
  if (path === "/v1/instance/restrictions") {
    return jsonResponse({ object: "instance_restrictions", allowlist: true });
  }
  const current = READABLE_BODIES[path];
  return current
    ? jsonResponse({ ...(current as object), ...JSON.parse(request.body) })
    : undefined;
}

let respond: (request: RecordedRequest) => Response | undefined;

async function run<A, E>(program: Effect.Effect<A, E, MainServices>) {
  const platform = fakePlatform({ env: { CLERK_BACKEND_API_URL: BAPI_URL }, respond });
  const exit = await runCommandEffect(program, platform.layer, "human");
  const requests = platform.requests.map((r) => `${r.method} ${r.url.replace(BAPI_URL, "")}`);
  return { exit, requests };
}

const messageOf = <A, E>(exit: Exit.Exit<A, E>) => (failureOf(exit) as UsageError).message;

describe("keyless config (Effect)", () => {
  const captured = useCaptureLog();

  beforeEach(() => {
    respond = respondDefault;
  });

  afterEach(() => {
    _resetMode();
  });

  describe("assertKeylessPayloadEffect", () => {
    test("accepts the supported groups", async () => {
      const { exit } = await run(
        assertKeylessPayloadEffect(TARGET, {
          instance: { support_email: "a@b.com" },
          restrictions: {},
        }),
      );

      expect(Exit.isSuccess(exit)).toBe(true);
    });

    test("rejects unknown keys and names the supported ones", async () => {
      const { exit } = await run(assertKeylessPayloadEffect(TARGET, { session: { lifetime: 10 } }));

      expect(failureOf(exit)).toBeInstanceOf(UsageError);
      expect(messageOf(exit)).toMatch(
        /Unsupported config key .*session.*\n.*instance, communication, restrictions, organization_settings, protect, oauth_application_settings, instance_settings/s,
      );
    });

    test("points account-only keys at `clerk auth login`", async () => {
      const { exit } = await run(assertKeylessPayloadEffect(TARGET, { session: { lifetime: 10 } }));

      expect(messageOf(exit)).toMatch(/Run `clerk auth login` to claim the application/);
    });

    // enterprise_connections/saml_connections/oauth_applications/domains are
    // BAPI resource collections reachable on an unclaimed application today —
    // verified live via `clerk api /enterprise_connections`. Telling the user
    // to claim the app for these would be a detour to nowhere: claiming
    // doesn't add them to the config document either.
    test("points BAPI resource collections at `clerk api` instead of login", async () => {
      const { exit } = await run(
        assertKeylessPayloadEffect(TARGET, { enterprise_connections: {} }),
      );

      expect(messageOf(exit)).toMatch(
        /use `clerk api \/enterprise_connections` directly instead of this config document/,
      );
    });

    test("does not suggest `clerk auth login` for a BAPI resource collection", async () => {
      const { exit } = await run(assertKeylessPayloadEffect(TARGET, { domains: {} }));

      expect(messageOf(exit)).not.toMatch(/clerk auth login/);
    });

    test("rejects a group whose value is not an object, as invalid JSON", async () => {
      const { exit } = await run(assertKeylessPayloadEffect(TARGET, { instance: "nope" }));

      expect(messageOf(exit)).toMatch(/must be a JSON object/);
      expect((failureOf(exit) as UsageError).code).toBe(ERROR_CODE.INVALID_JSON);
    });

    // `PATCH /v1/instance` answers 204 and drops field names it doesn't know,
    // so an unrecognised field there is invisible in the response — the only
    // place it can be caught is before the request goes out.
    test("rejects an `instance` field the Backend API would silently drop", async () => {
      const { exit } = await run(
        assertKeylessPayloadEffect(TARGET, { instance: { suport_email: "a@b.com" } }),
      );

      expect(messageOf(exit)).toMatch(/Unsupported field on `instance`.*suport_email/s);
    });

    test.each([
      ["password", "which authentication strategies are enabled"],
      ["social", "social sign-in providers"],
      ["second_factors", "multi-factor authentication policy"],
    ])("explains that `instance.%s` has no Backend API route at all", async (field, reason) => {
      const { exit } = await run(
        assertKeylessPayloadEffect(TARGET, { instance: { [field]: true } }),
      );

      expect(messageOf(exit)).toMatch(new RegExp(`no route for ${reason}`));
    });

    test.each([
      "test_mode",
      "hibp",
      "support_email",
      "clerk_js_version",
      "development_origin",
      "allowed_origins",
      "cookieless_dev",
      "url_based_session_syncing",
      "preferred_sign_in_strategy_when_password_required",
    ])("accepts the documented `instance` field %s", async (field) => {
      const { exit } = await run(
        assertKeylessPayloadEffect(TARGET, { instance: { [field]: "x" } }),
      );

      expect(Exit.isSuccess(exit)).toBe(true);
    });

    test("leaves fields on other groups alone — their writes echo back", async () => {
      const { exit } = await run(
        assertKeylessPayloadEffect(TARGET, { protect: { nonsense_field: true } }),
      );

      expect(Exit.isSuccess(exit)).toBe(true);
    });
  });

  describe("pullKeylessConfig", () => {
    test("returns an envelope of the readable groups", async () => {
      const { exit } = await run(pullKeylessConfig(TARGET));

      expect(exit).toEqual(Exit.succeed(FULL_ENVELOPE));
    });

    test("stays quiet about restrictions on a default pull", async () => {
      await run(pullKeylessConfig(TARGET));

      expect(captured.err).not.toContain("no read route");
    });

    test("warns that restrictions cannot be read and omits it", async () => {
      const { exit, requests } = await run(pullKeylessConfig(TARGET, ["restrictions"]));

      expect(exit).toEqual(Exit.succeed({}));
      expect(requests).toEqual([]);
      expect(captured.err).toContain("no read route for restrictions");
    });

    test("rejects unknown keys", async () => {
      const { exit } = await run(pullKeylessConfig(TARGET, ["session"]));

      expect(messageOf(exit)).toMatch(/Unsupported config key/);
    });
  });

  describe("readKeylessGroups", () => {
    test("reads only the readable groups the payload touches", async () => {
      const { exit, requests } = await run(
        readKeylessGroups(TARGET, { protect: { rules_enabled: true }, restrictions: {} }),
      );

      expect(exit).toEqual(Exit.succeed({ protect: PROTECT }));
      expect(requests).toEqual(["GET /v1/instance/protect"]);
    });

    test("reads nothing when the payload touches no readable group", async () => {
      const { exit, requests } = await run(readKeylessGroups(TARGET, { restrictions: {} }));

      expect(exit).toEqual(Exit.succeed({}));
      expect(requests).toEqual([]);
    });

    test("names the group a failed read was for", async () => {
      respond = () => new Response("boom", { status: 500 });

      const { exit } = await run(readKeylessGroups(TARGET, { protect: {} }));

      expect(failureOf(exit)).toMatchObject({
        _tag: "BapiRequestError",
        status: 500,
        context: "Failed to fetch protect",
      });
    });
  });

  describe("patchKeylessConfigEffect", () => {
    test("sends each group to its own endpoint and confirms the fields landed", async () => {
      const { exit, requests } = await run(
        patchKeylessConfigEffect(TARGET, {
          instance: { support_email: "new@example.com" },
          organization_settings: { enabled: true },
        }),
      );

      expect(requests).toEqual(["PATCH /v1/instance", "PATCH /v1/instance/organization_settings"]);
      // `instance` answered 204, so it contributes no state — deliberately
      // absent rather than re-read, because that read is eventually consistent
      // and would show the pre-write value under a success message.
      expect(exit).toEqual(
        Exit.succeed({
          applied: { organization_settings: { ...ORG_SETTINGS, enabled: true } },
          verification: {
            verifiedFields: ["organization_settings.enabled"],
            droppedFields: [],
            unverifiableGroups: ["instance"],
          },
        }),
      );
    });

    test("sends each group's fields as its JSON body", async () => {
      const platform = fakePlatform({ env: { CLERK_BACKEND_API_URL: BAPI_URL }, respond });

      await runCommandEffect(
        patchKeylessConfigEffect(TARGET, { protect: { rules_enabled: true } }),
        platform.layer,
        "human",
      );

      expect(JSON.parse(platform.requests[0]!.body)).toEqual({ rules_enabled: true });
      expect(platform.requests[0]!.headers.authorization).toBe(`Bearer ${SECRET_KEY}`);
    });

    test("never re-reads a group whose write answered with no body", async () => {
      // Regression: the re-read this asserts against returned the pre-write
      // value often enough that `Config pushed successfully` was printed
      // directly above stale state, reading as though nothing had been applied.
      respond = () => new Response(null, { status: 204 });

      const { exit, requests } = await run(
        patchKeylessConfigEffect(TARGET, { instance: { support_email: "new@example.com" } }),
      );

      expect(requests).toEqual(["PATCH /v1/instance"]);
      expect(exit).toEqual(
        Exit.succeed({
          applied: {},
          verification: { verifiedFields: [], droppedFields: [], unverifiableGroups: ["instance"] },
        }),
      );
    });

    test("names an unconfirmed group as already applied when a later group fails", async () => {
      // `instance` leaves no trace in the envelope, but it did land — a failure
      // downstream still has to say so or the user can't tell how far it got.
      respond = (request) =>
        new URL(request.url).pathname === "/v1/instance"
          ? new Response(null, { status: 204 })
          : jsonResponse({ errors: [{ message: "nope" }] }, 422);

      const { exit } = await run(
        patchKeylessConfigEffect(TARGET, {
          instance: { support_email: "new@example.com" },
          protect: { rules_enabled: true },
        }),
      );

      const error = failureOf(exit);
      expect(error).toBeInstanceOf(BapiRequestError);
      expect(error).toMatchObject({
        status: 422,
        context: "Failed to update protect (already applied: instance)",
      });
    });

    test("names only the failing group when nothing was applied yet", async () => {
      respond = () => jsonResponse({ errors: [{ message: "nope" }] }, 422);

      const { exit } = await run(patchKeylessConfigEffect(TARGET, { protect: {} }));

      expect(failureOf(exit)).toMatchObject({ context: "Failed to update protect" });
    });

    test("reports a field the API silently dropped instead of claiming it landed", async () => {
      // A typo'd field: BAPI's PATCH routes ignore unknown fields inside a
      // group rather than rejecting them, so the request answers 200 with the
      // resource as it actually stands — without the typo'd key.
      respond = () => jsonResponse(PROTECT);

      const { exit } = await run(
        patchKeylessConfigEffect(TARGET, { protect: { rules_enabledx: true } }),
      );

      expect(exit).toEqual(
        Exit.succeed({
          applied: { protect: PROTECT },
          verification: {
            verifiedFields: [],
            droppedFields: ["protect.rules_enabledx"],
            unverifiableGroups: [],
          },
        }),
      );
    });

    // The whole point of checking the PATCH response and not a follow-up read.
    // `instance.support_email` is writable but never echoed by `GET /v1/instance`,
    // and BAPI's reads are eventually consistent — verifying against a re-read
    // reported both as dropped when the write had in fact landed.
    test("never calls a successful instance write dropped just because the read can't show it", async () => {
      respond = (request) =>
        request.method === "PATCH"
          ? new Response(null, { status: 204 })
          : jsonResponse({ ...INSTANCE, allowed_origins: ["https://stale.example.com"] });

      const { exit, requests } = await run(
        patchKeylessConfigEffect(TARGET, {
          instance: {
            support_email: "new@example.com",
            allowed_origins: ["https://fresh.example.com"],
          },
        }),
      );

      expect(requests).toEqual(["PATCH /v1/instance"]);
      expect(exit).toEqual(
        Exit.succeed({
          applied: {},
          verification: { verifiedFields: [], droppedFields: [], unverifiableGroups: ["instance"] },
        }),
      );
    });

    test("applies groups in table order, not payload order", async () => {
      const { requests } = await run(
        patchKeylessConfigEffect(TARGET, {
          protect: { rules_enabled: true },
          instance: { support_email: "a@b.com" },
        }),
      );

      expect(requests).toEqual(["PATCH /v1/instance", "PATCH /v1/instance/protect"]);
    });

    // A group having no GET route doesn't make its write unverifiable: what
    // the PATCH itself answers with is the resource as it now stands, which is
    // the only evidence the check ever uses.
    test("verifies a write-only group from the body its own PATCH returns", async () => {
      const { exit } = await run(
        patchKeylessConfigEffect(TARGET, { restrictions: { allowlist: true } }),
      );

      expect(exit).toEqual(
        Exit.succeed({
          applied: { restrictions: { object: "instance_restrictions", allowlist: true } },
          verification: {
            verifiedFields: ["restrictions.allowlist"],
            droppedFields: [],
            unverifiableGroups: [],
          },
        }),
      );
    });

    test("compares nested fields leaf by leaf", async () => {
      respond = () =>
        jsonResponse({ object: "instance_communication", sms: { enabled: true, limit: 1 } });

      const { exit } = await run(
        patchKeylessConfigEffect(TARGET, {
          communication: { sms: { enabled: true, limit: 5 } },
        }),
      );

      expect(exit).toMatchObject(
        Exit.succeed({
          verification: {
            verifiedFields: ["communication.sms.enabled"],
            droppedFields: ["communication.sms.limit"],
          },
        }),
      );
    });
  });
});
