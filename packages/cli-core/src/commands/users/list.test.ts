import { describe, expect, it } from "@effect/vitest";
import { captureLog, captureUi, runCommand } from "../../test/lib/effect.ts";
import { Exit, Effect } from "effect";
import { failureOf, jsonResponse } from "../../test/lib/platform.ts";
import {
  DEV_INSTANCE,
  isRequest,
  LINKED_PROFILE,
  USERS_CWD,
  usersPlatform,
  type UsersPlatformOptions,
} from "../../test/lib/users.ts";
import { NoSecretKeyError } from "../../lib/errors.ts";
import { usersListProgram, type UsersListOptions } from "./list.ts";

/** The log output of a test, with ui output kept off the terminal. */
const output = Effect.gen(function* () {
  yield* captureUi;
  return yield* captureLog;
});

const ALICE = {
  id: "user_123",
  first_name: "Alice",
  last_name: "Example",
  primary_email_address_id: "idn_1",
  email_addresses: [{ id: "idn_1", email_address: "alice@example.com" }],
};
const BOB = { id: "user_456", username: "bob" };

const linked: UsersPlatformOptions = {
  profiles: { [USERS_CWD]: LINKED_PROFILE },
  apps: { app_linked: [DEV_INSTANCE] },
};

function setup(platformOptions: UsersPlatformOptions = {}) {
  const platform = usersPlatform({
    ...linked,
    users: () => jsonResponse([ALICE, BOB]),
    ...platformOptions,
  });
  const run = (options: UsersListOptions = {}, mode: "human" | "agent" = "human") =>
    runCommand(usersListProgram({ cwd: USERS_CWD, ...options }), platform.layer, mode);
  const usersRequests = () => platform.requests.filter(isRequest("GET", "/v1/users"));
  return { run, platform, usersRequests };
}

describe("users list", () => {
  it.effect("lists the linked instance's users as a table in a frame", () =>
    Effect.gen(function* () {
      const ui = yield* captureUi;
      const captured = yield* captureLog;
      const { run, usersRequests } = setup();

      const exit = yield* run();

      expect(exit).toEqual(Exit.succeed(undefined));
      expect(usersRequests()[0]!.headers.authorization).toBe("Bearer sk_test_dev");
      expect(captured.out).toBe("");
      expect(captured.err).toContain("Alice Example");
      expect(captured.err).toContain("user_123");
      expect(captured.err).toContain("alice@example.com");
      expect(captured.err).toContain("bob");
      expect(captured.err).toContain("2 users returned");
      expect(ui.out).toContain("Listing users");
    }),
  );

  it.effect("serializes filters and pagination into the query, asking for one extra row", () =>
    Effect.gen(function* () {
      yield* output;
      const { run, usersRequests } = setup();

      yield* run({
        limit: 20,
        offset: 40,
        query: " alice ",
        orderBy: "-created_at",
        emailAddress: ["a@example.com,b@example.com"],
        phoneNumber: ["+15551234567"],
        username: ["alice"],
        userId: ["user_1", "user_2"],
        externalId: ["crm_1"],
      });

      const params = new URL(usersRequests()[0]!.url).searchParams;
      expect(params.get("limit")).toBe("21");
      expect(params.get("offset")).toBe("40");
      expect(params.get("query")).toBe("alice");
      expect(params.get("order_by")).toBe("-created_at");
      expect(params.getAll("email_address")).toEqual(["a@example.com", "b@example.com"]);
      expect(params.getAll("phone_number")).toEqual(["+15551234567"]);
      expect(params.getAll("username")).toEqual(["alice"]);
      expect(params.getAll("user_id")).toEqual(["user_1", "user_2"]);
      expect(params.getAll("external_id")).toEqual(["crm_1"]);
    }),
  );

  it.effect("defaults to a page of 100", () =>
    Effect.gen(function* () {
      yield* output;
      const { run, usersRequests } = setup();

      yield* run();

      expect(new URL(usersRequests()[0]!.url).searchParams.get("limit")).toBe("101");
    }),
  );

  it.effect("warns when no users come back", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { run } = setup({ users: () => jsonResponse([]) });

      yield* run();

      expect(captured.err).toContain("No users found.");
    }),
  );

  it.effect.each([
    { label: "--json", options: { json: true }, mode: "human" as const },
    { label: "agent mode", options: {}, mode: "agent" as const },
  ])("prints JSON to stdout with $label", ({ options, mode }) =>
    Effect.gen(function* () {
      const ui = yield* captureUi;
      const captured = yield* captureLog;
      const { run } = setup();

      yield* run(options, mode);

      expect(JSON.parse(captured.out)).toEqual({ data: [ALICE, BOB], hasMore: false });
      expect(ui.out).not.toContain("Listing users");
    }),
  );

  it.effect("flags hasMore and drops the extra row when BAPI returns limit + 1", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { run } = setup({ users: () => jsonResponse([ALICE, BOB, { id: "user_789" }]) });

      yield* run({ limit: 2, json: true });

      expect(JSON.parse(captured.out)).toEqual({ data: [ALICE, BOB], hasMore: true });
    }),
  );

  it.effect("hints at the next --offset when more results are available", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { run } = setup({ users: () => jsonResponse([ALICE, BOB, { id: "user_789" }]) });

      yield* run({ limit: 2, offset: 10 });

      expect(Bun.stripANSI(captured.err)).toContain("(more available, re-run with `--offset 12`)");
    }),
  );

  it.effect("falls back to the app picker in human mode when no secret key resolves", () =>
    Effect.gen(function* () {
      yield* output;
      const { run, usersRequests, platform } = setup({
        profiles: {},
        apps: { app_picked: [DEV_INSTANCE] },
        selects: ["app_picked"],
      });

      const exit = yield* run();

      expect(exit).toEqual(Exit.succeed(undefined));
      expect(platform.prompted).toEqual(["Select a Clerk application to use:"]);
      expect(usersRequests()[0]!.headers.authorization).toBe("Bearer sk_test_dev");
    }),
  );

  it.effect("keeps the no-secret-key error in agent mode without picking", () =>
    Effect.gen(function* () {
      yield* output;
      const { run, platform } = setup({ profiles: {} });

      const exit = yield* run({}, "agent");

      const error = failureOf(exit);
      expect(error).toBeInstanceOf(NoSecretKeyError);
      expect((error as NoSecretKeyError).usage).toBe(true);
      expect(platform.prompted).toEqual([]);
    }),
  );

  it.effect.each([
    { label: "--app", options: { app: "app_missing" } },
    { label: "--instance", options: { instance: "prod" } },
  ])("keeps the original error without picking when $label is set", ({ options }) =>
    Effect.gen(function* () {
      yield* output;
      const { run, platform } = setup({ profiles: {} });

      const exit = yield* run(options);

      expect(Exit.isFailure(exit)).toBe(true);
      expect(platform.prompted).toEqual([]);
    }),
  );

  it.effect("an exported CLERK_SECRET_KEY counts as an explicit target", () =>
    Effect.gen(function* () {
      yield* output;
      const { run, usersRequests } = setup({
        profiles: {},
        env: { CLERK_SECRET_KEY: "sk_test_env" },
      });

      yield* run();

      expect(usersRequests()[0]!.headers.authorization).toBe("Bearer sk_test_env");
    }),
  );
});
