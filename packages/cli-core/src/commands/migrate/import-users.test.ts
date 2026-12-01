import { describe, expect, it } from "@effect/vitest";
import { Clock, Effect, Exit, Fiber } from "effect";
import { ProjectFileError } from "../../lib/errors.ts";
import { failureOf, fakePlatform } from "../../test/lib/platform.ts";
import { captureLog } from "../../test/lib/effect.ts";
import {
  buildCreateUserBody,
  importUsers,
  type ImportUsersOptions,
  splitIdentifiers,
} from "./import-users.ts";
import { normalizeErrorMessage } from "./lib/failures.ts";
import type { ResolvedLimits } from "./lib/instance.ts";
import type { UserLine } from "./lib/run-store.ts";
import { drive, type DriveOptions } from "./test-helpers.ts";
import type { User } from "./types.ts";

const LIMITS: ResolvedLimits = { instanceType: "dev", rateLimit: 10_000, concurrencyLimit: 8 };
const BAPI_URL = "https://api.clerk.test";

const user = (overrides: Partial<User> = {}): User =>
  ({ userId: "u1", email: "a@x.dev", ...overrides }) as User;

describe("splitIdentifiers", () => {
  it("promotes the first verified email and phone to primary", () => {
    const result = splitIdentifiers(
      user({ email: ["a@x.dev", "b@x.dev"], phone: ["+15555550100", "+15555550101"] }),
    );
    expect(result.primaryEmail).toBe("a@x.dev");
    expect(result.additionalEmails).toEqual(["b@x.dev"]);
    expect(result.primaryPhone).toBe("+15555550100");
    expect(result.additionalPhones).toEqual(["+15555550101"]);
  });

  it("merges the email and emailAddresses fields, deduping", () => {
    const result = splitIdentifiers(
      user({ email: "a@x.dev", emailAddresses: ["a@x.dev", "b@x.dev"] }),
    );
    expect(result.primaryEmail).toBe("a@x.dev");
    expect(result.additionalEmails).toEqual(["b@x.dev"]);
  });

  it("drops an unverified identifier that is already verified", () => {
    const result = splitIdentifiers(
      user({ email: ["a@x.dev"], unverifiedEmailAddresses: ["a@x.dev", "c@x.dev"] }),
    );
    expect(result.unverifiedEmails).toEqual(["c@x.dev"]);
  });

  it("copes with a user identified only by username", () => {
    const result = splitIdentifiers({ userId: "u1", username: "alice" } as User);
    expect(result.primaryEmail).toBeUndefined();
    expect(result.additionalEmails).toEqual([]);
  });
});

describe("buildCreateUserBody", () => {
  it("maps the schema onto BAPI's snake_case body", () => {
    const target = user({
      firstName: "Alice",
      lastName: "Smith",
      username: "alice",
      createdAt: "2024-01-01T00:00:00.000Z",
      publicMetadata: { plan: "pro" },
      createOrganizationsLimit: 3,
      banned: true,
    });
    const body = buildCreateUserBody(target, splitIdentifiers(target), true);

    expect(body).toMatchObject({
      external_id: "u1",
      email_address: ["a@x.dev"],
      first_name: "Alice",
      last_name: "Smith",
      username: "alice",
      created_at: "2024-01-01T00:00:00.000Z",
      public_metadata: { plan: "pro" },
      create_organizations_limit: 3,
      banned: true,
    });
  });

  it("sends only the primary identifier; the rest are attached separately", () => {
    const target = user({ email: ["a@x.dev", "b@x.dev"] });
    expect(buildCreateUserBody(target, splitIdentifiers(target), true).email_address).toEqual([
      "a@x.dev",
    ]);
  });

  // Only the create can make a reserved identifier, so it goes here, after the
  // verified primary, with a status per address in the same order.
  it("sends unverified identifiers reserved when asked, in order", () => {
    const target = user({
      email: "a@x.dev",
      unverifiedEmailAddresses: ["c@x.dev"],
      unverifiedPhoneNumbers: ["+15555550101"],
    });
    expect(buildCreateUserBody(target, splitIdentifiers(target), true, true)).toMatchObject({
      email_address: ["a@x.dev", "c@x.dev"],
      email_address_identification_status: ["verified", "reserved"],
      phone_number: ["+15555550101"],
      phone_number_identification_status: ["reserved"],
    });
  });

  it("makes a reserved email the primary when there is no verified one", () => {
    const target = user({ email: undefined, unverifiedEmailAddresses: ["c@x.dev"] });
    expect(buildCreateUserBody(target, splitIdentifiers(target), true, true)).toMatchObject({
      email_address: ["c@x.dev"],
      email_address_identification_status: ["reserved"],
    });
  });

  it("sends no status arrays by default, or with nothing to reserve", () => {
    const unverified = user({ unverifiedEmailAddresses: ["c@x.dev"] });
    const body = buildCreateUserBody(unverified, splitIdentifiers(unverified), true);
    expect(body.email_address).toEqual(["a@x.dev"]);
    expect(body).not.toHaveProperty("email_address_identification_status");

    const verified = user();
    expect(
      buildCreateUserBody(verified, splitIdentifiers(verified), true, true),
    ).not.toHaveProperty("email_address_identification_status");
  });

  // Allowlists and blocklists police sign-ups; these users already signed up.
  it("skips the instance's sign-up restrictions", () => {
    expect(buildCreateUserBody(user(), splitIdentifiers(user()), true)).toMatchObject({
      skip_restriction_checks: true,
    });
  });

  it("omits fields the source platform never recorded", () => {
    const body = buildCreateUserBody(user(), splitIdentifiers(user()), true);
    expect("first_name" in body).toBe(false);
    expect("banned" in body).toBe(false);
    expect("created_at" in body).toBe(false);
  });

  it("sends the password digest and hasher together", () => {
    const target = user({ password: "digest", passwordHasher: "bcrypt" });
    const body = buildCreateUserBody(target, splitIdentifiers(target), true);
    expect(body).toMatchObject({ password_digest: "digest", password_hasher: "bcrypt" });
    expect("skip_password_requirement" in body).toBe(false);
  });

  it.each([
    [true, true],
    [false, false],
  ])("skipPasswordRequirement=%p on a passwordless user -> flag present: %p", (skip, present) => {
    const body = buildCreateUserBody(user(), splitIdentifiers(user()), skip);
    expect("skip_password_requirement" in body).toBe(present);
  });
});

describe("normalizeErrorMessage", () => {
  it("sorts field arrays so equivalent errors group together", () => {
    const a = normalizeErrorMessage('["last_name" "first_name"] data does not match');
    const b = normalizeErrorMessage('["first_name" "last_name"] data does not match');
    expect(a).toBe(b);
    expect(a).toBe('["first_name" "last_name"] data does not match');
  });

  it("leaves messages without field arrays untouched", () => {
    expect(normalizeErrorMessage("that email is taken")).toBe("that email is taken");
  });
});

describe("importUsers", () => {
  const ok = (id: string) => new Response(JSON.stringify({ id }), { status: 200 });

  const clerkError = (status: number, message: string, headers?: Record<string, string>) =>
    new Response(JSON.stringify({ errors: [{ code: "err", message, long_message: message }] }), {
      status,
      headers,
    });

  const full = new ProjectFileError({
    path: "/runs/users.ndjson",
    cause: new Error("ENOSPC: no space left on device"),
  });

  /**
   * A fake Clerk replying per `respond`, with the attempt number per URL, and
   * a run store collecting every line. `sentAt` holds the clock time each
   * `creating` line was written, which is as each `POST /v1/users` goes out.
   */
  function setup(respond: (url: string, attempt: number) => Response) {
    const lines: UserLine[] = [];
    const allLines: UserLine[] = [];
    const sentAt: number[] = [];
    const attempts = new Map<string, number>();
    const platform = fakePlatform({
      env: { CLERK_BACKEND_API_URL: BAPI_URL },
      respond: (request) => {
        const attempt = (attempts.get(request.url) ?? 0) + 1;
        attempts.set(request.url, attempt);
        return respond(request.url, attempt);
      },
    });
    // `lines` leaves out the `creating` marker every user gets first; the
    // tests that care read `allLines`.
    const record = (line: UserLine) =>
      Effect.gen(function* () {
        if (line.status === "creating") sentAt.push(yield* Clock.currentTimeMillis);
        allLines.push(line);
        if (line.status !== "creating") lines.push(line);
      });
    const run = (options: Partial<ImportUsersOptions> = {}, driveOptions?: DriveOptions) =>
      drive(
        importUsers({
          users: [user()],
          secretKey: "sk_test_x",
          limits: LIMITS,
          record,
          ...options,
        }),
        platform.layer,
        driveOptions,
      );
    const requests = () =>
      platform.requests.map((request) => ({
        url: request.url,
        body: request.body ? (JSON.parse(request.body) as Record<string, unknown>) : null,
      }));
    return { lines, allLines, sentAt, record, run, requests };
  }

  const summaryOf = <A, E>(exit: Exit.Exit<A, E>): A => {
    if (Exit.isFailure(exit)) throw new Error(`import failed: ${String(exit.cause)}`);
    return exit.value;
  };

  /** Interrupts the import, as a Ctrl-C does, once the clock reaches `ms`. */
  const interruptAt = (ms: number): DriveOptions => ({
    during: (fiber) => Effect.sleep(ms).pipe(Effect.andThen(Fiber.interrupt(fiber))),
  });

  // How a continue or an undo tells its own cut-off create from a user
  // someone else made with the same external_id.
  it.effect("marks each create with its run, keeping the source's private metadata", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, requests } = setup(() => ok("user_created"));

      yield* run({
        users: [user({ userId: "u1", privateMetadata: { plan: "pro" } })],
        runId: "20260101-000000-abcd",
      });

      expect(requests().find((r) => r.url.endsWith("/v1/users"))?.body).toMatchObject({
        private_metadata: { plan: "pro", clerkMigrateRun: "20260101-000000-abcd" },
      });
    }),
  );

  // A Clerk export of users an earlier migration imported carries that run's
  // marker; this run's must win, or a cut-off create could never be adopted.
  it.effect("replaces a marker the source's private metadata already carries", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, requests } = setup(() => ok("user_created"));

      yield* run({
        users: [
          user({ userId: "u1", privateMetadata: { clerkMigrateRun: "20250101-000000-0000" } }),
        ],
        runId: "20260101-000000-abcd",
      });

      expect(requests().find((r) => r.url.endsWith("/v1/users"))?.body).toMatchObject({
        private_metadata: { clerkMigrateRun: "20260101-000000-abcd" },
      });
    }),
  );

  it.effect("creates each user and reports them as successful", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, requests, lines } = setup(() => ok("user_created"));

      const summary = summaryOf(
        yield* run({ users: [user({ userId: "u1" }), user({ userId: "u2", email: "b@x.dev" })] }),
      );

      expect(summary).toMatchObject({ totalProcessed: 2, successful: 2, failed: 0 });
      expect(requests().filter((r) => r.url.endsWith("/v1/users"))).toHaveLength(2);
      expect(lines.filter((line) => line.status === "created")).toHaveLength(2);
    }),
  );

  it.effect("reports the counts as each user finishes", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run } = setup(() => ok("user_created"));
      const reported: unknown[] = [];

      yield* run({
        users: [user({ userId: "u1" }), user({ userId: "u2", email: "b@x.dev" })],
        progress: (counts) => Effect.sync(() => reported.push(counts)),
      });

      expect(reported).toEqual([
        { done: 0, ok: 0, failed: 0 },
        { done: 1, ok: 1, failed: 0 },
        { done: 2, ok: 2, failed: 0 },
      ]);
    }),
  );

  it.effect("a Ctrl-C sends none of the creates still queued, and records none of them", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, requests, allLines } = setup(() => ok("user_created"));

      const exit = yield* run(
        {
          users: ["u1", "u2", "u3"].map((userId) => user({ userId, email: `${userId}@x.dev` })),
          // u2 and u3 wait paced turns, which the Ctrl-C ends.
          limits: { ...LIMITS, concurrencyLimit: 1, rateLimit: 2 },
        },
        interruptAt(100),
      );

      expect(Exit.hasInterrupts(exit)).toBe(true);
      expect(requests().filter((r) => r.url.endsWith("/v1/users"))).toHaveLength(1);
      expect(allLines.map((line) => line.sourceId)).toEqual(["u1", "u1"]);
    }),
  );

  // A create Clerk refused leaves no user, so a re-run need not look it up.
  it.effect("fails a user stopped after its first create was refused, not left creating", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, requests, allLines } = setup(() =>
        clerkError(429, "slow down", { "retry-after": "5" }),
      );

      const exit = yield* run({ users: [user({ userId: "u1" })] }, interruptAt(1000));

      expect(Exit.hasInterrupts(exit)).toBe(true);
      expect(requests()).toHaveLength(1);
      expect(allLines.at(-1)).toMatchObject({
        sourceId: "u1",
        status: "failed",
        code: "stopped",
        error: expect.stringContaining("Stopped before the user was created"),
      });
    }),
  );

  it.effect("attaches additional and unverified identifiers after the user exists", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, requests } = setup(() => ok("user_created"));

      yield* run({
        users: [
          user({
            email: ["a@x.dev", "b@x.dev"],
            unverifiedEmailAddresses: ["c@x.dev"],
            phone: ["+15555550100", "+15555550101"],
          }),
        ],
      });

      const emails = requests().filter((r) => r.url.endsWith("/v1/email_addresses"));
      expect(emails.map((r) => r.body)).toEqual([
        { user_id: "user_created", email_address: "b@x.dev", primary: false, verified: true },
        { user_id: "user_created", email_address: "c@x.dev", primary: false, verified: false },
      ]);
      expect(requests().filter((r) => r.url.endsWith("/v1/phone_numbers"))).toHaveLength(1);
    }),
  );

  it.effect("creates unverified identifiers reserved rather than attaching them", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, requests, lines } = setup(() => ok("user_created"));

      yield* run({
        users: [user({ email: ["a@x.dev", "b@x.dev"], unverifiedEmailAddresses: ["c@x.dev"] })],
        reserveUnverified: true,
      });

      expect(requests().find((r) => r.url.endsWith("/v1/users"))?.body).toMatchObject({
        email_address: ["a@x.dev", "c@x.dev"],
        email_address_identification_status: ["verified", "reserved"],
      });
      expect(
        requests()
          .filter((r) => r.url.endsWith("/v1/email_addresses"))
          .map((r) => r.body),
      ).toEqual([
        { user_id: "user_created", email_address: "b@x.dev", primary: false, verified: true },
      ]);
      expect(lines.at(-1)).not.toHaveProperty("pending");
    }),
  );

  it.effect("marks a user whose password the source dropped", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, requests, lines } = setup(() => ok("user_created"));

      yield* run({ users: [user({ passwordDropped: true })] });

      expect(lines[0]).toMatchObject({ status: "created", passwordDropped: true });
      // Never sent: it is the CLI's own bookkeeping, not a Clerk field.
      expect(JSON.stringify(requests()[0]?.body)).not.toContain("passwordDropped");
    }),
  );

  it.effect("notes a failed additional identifier without failing the user", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, lines } = setup((url) =>
        url.endsWith("/v1/email_addresses")
          ? clerkError(422, "that email is taken")
          : ok("user_created"),
      );

      const summary = summaryOf(yield* run({ users: [user({ email: ["a@x.dev", "b@x.dev"] })] }));

      expect(summary).toMatchObject({ successful: 1, failed: 0 });
      // On record once created with its attach pending, in one line, then with
      // what the attach added. A refused attach is not retried, so nothing is pending.
      expect(lines).toHaveLength(2);
      expect(lines[0]).toEqual({
        sourceId: "u1",
        clerkId: "user_created",
        status: "created",
        pending: [{ kind: "email", value: "b@x.dev", verified: true }],
      });
      expect(lines[1]).toMatchObject({ status: "created", clerkId: "user_created" });
      expect(lines[1]?.error).toContain("Failed to add additional email b@x.dev");
      expect(lines[1]).not.toHaveProperty("pending");
      // Imported without it, which the summary and `runs` report as a warning.
      expect(lines[1]?.refused).toEqual(["additional email: that email is taken"]);
      expect([...summary.droppedIdentifiers]).toEqual([
        ["additional email: that email is taken", 1],
      ]);
    }),
  );

  // A key Clerk stopped accepting says nothing about the email itself.
  it.effect("leaves an attach the key was refused for pending, not refused", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, lines } = setup((url) =>
        url.endsWith("/v1/email_addresses")
          ? clerkError(401, "The provided Clerk Secret Key is invalid.")
          : ok("user_created"),
      );

      const summary = summaryOf(yield* run({ users: [user({ email: ["a@x.dev", "b@x.dev"] })] }));

      expect(lines.at(-1)?.pending).toEqual([{ kind: "email", value: "b@x.dev", verified: true }]);
      expect(lines.at(-1)).not.toHaveProperty("refused");
      // Why it is still pending, which `runs <id>` shows.
      expect(lines.at(-1)?.error).toBe(
        "Not added yet: additional email b@x.dev: The provided Clerk Secret Key is invalid.",
      );
      expect(summary.droppedIdentifiers.size).toBe(0);
    }),
  );

  // The continue tries the attach again: its note replaces the earlier one.
  it.effect("notes a pending attach once across continues", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, lines } = setup((url) =>
        url.endsWith("/v1/email_addresses")
          ? clerkError(401, "The provided Clerk Secret Key is invalid.")
          : ok("user_created"),
      );

      yield* run({
        users: [],
        attachOnly: [
          {
            sourceId: "u1",
            status: "created",
            clerkId: "user_found",
            refused: ["additional email: taken"],
            error:
              "Failed to add additional email c@x.dev: taken; Not added yet: additional email b@x.dev: The provided Clerk Secret Key is invalid.",
            pending: [{ kind: "email", value: "b@x.dev", verified: true }],
          },
        ],
      });

      expect(lines.at(-1)?.error).toBe(
        "Failed to add additional email c@x.dev: taken; Not added yet: additional email b@x.dev: The provided Clerk Secret Key is invalid.",
      );
    }),
  );

  it.effect("leaves an attach pending on a 403 that isn't about the phone", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, lines } = setup((url) =>
        url.endsWith("/v1/email_addresses")
          ? clerkError(403, "You are not authorized to perform this request.")
          : ok("user_created"),
      );

      const summary = summaryOf(yield* run({ users: [user({ email: ["a@x.dev", "b@x.dev"] })] }));

      expect(lines.at(-1)?.pending).toEqual([{ kind: "email", value: "b@x.dev", verified: true }]);
      expect(summary.droppedIdentifiers.size).toBe(0);
    }),
  );

  // A country Clerk doesn't support is about the phone, so it is a refusal.
  it.effect("counts a 403 for the phone's country as refused", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const country = "Phone numbers from this country (Netherlands) are currently not supported.";
      const { run, lines } = setup((url) =>
        url.endsWith("/v1/phone_numbers")
          ? new Response(
              JSON.stringify({
                errors: [
                  {
                    code: "unsupported_country_code",
                    message: "unsupported",
                    long_message: country,
                  },
                ],
              }),
              { status: 403 },
            )
          : ok("user_created"),
      );

      const summary = summaryOf(
        yield* run({
          users: [user({ email: ["a@x.dev"], unverifiedPhoneNumbers: ["+31612345678"] })],
        }),
      );

      expect(lines.at(-1)).not.toHaveProperty("pending");
      expect([...summary.droppedIdentifiers]).toEqual([[`unverified phone: ${country}`, 1]]);
    }),
  );

  // The instance's allowlist or blocklist is about the email, not the key.
  it.effect("counts a 403 for an email the instance doesn't allow as refused", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const blocked = "b@x.dev is not allowed to access this application.";
      const { run, lines } = setup((url) =>
        url.endsWith("/v1/email_addresses")
          ? new Response(
              JSON.stringify({
                errors: [
                  {
                    code: "not_allowed_access",
                    message: "Access not allowed.",
                    long_message: blocked,
                  },
                ],
              }),
              { status: 403 },
            )
          : ok("user_created"),
      );

      const summary = summaryOf(yield* run({ users: [user({ email: ["a@x.dev", "b@x.dev"] })] }));

      expect(lines.at(-1)).not.toHaveProperty("pending");
      expect(lines.at(-1)?.error).toBe(`Failed to add additional email b@x.dev: ${blocked}`);
      // Grouped by reason, without the address: one line for every blocked user.
      expect([...summary.droppedIdentifiers]).toEqual([
        ["additional email: <email> is not allowed to access this application.", 1],
      ]);
    }),
  );

  it.effect("counts each user once per reason Clerk refused its identifiers", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, lines } = setup((url) =>
        url.endsWith("/v1/email_addresses")
          ? clerkError(422, "that email is taken")
          : ok("user_created"),
      );

      const summary = summaryOf(
        yield* run({ users: [user({ email: ["a@x.dev", "b@x.dev", "c@x.dev"] })] }),
      );

      expect(lines.at(-1)?.refused).toEqual(["additional email: that email is taken"]);
      expect([...summary.droppedIdentifiers]).toEqual([
        ["additional email: that email is taken", 1],
      ]);
    }),
  );

  it.effect("keeps an earlier refusal when a continue attaches the rest", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, lines } = setup(() => ok("user_created"));

      const summary = summaryOf(
        yield* run({
          users: [],
          attachOnly: [
            {
              sourceId: "u1",
              clerkId: "user_created",
              status: "created",
              error: "Failed to add additional email b@x.dev: that email is taken",
              refused: ["additional email: that email is taken"],
              pending: [{ kind: "phone", value: "+15555550100", verified: false }],
            },
          ],
        }),
      );

      expect(lines.at(-1)?.refused).toEqual(["additional email: that email is taken"]);
      expect(lines.at(-1)).not.toHaveProperty("pending");
      // Counted by the run that saw the refusal, not again by the continue.
      expect(summary.droppedIdentifiers.size).toBe(0);
    }),
  );

  // A Ctrl-C mid-backoff should not wait out the pause, nor send the attach.
  it.effect("leaves an attach pending when a Ctrl-C lands during its backoff", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, requests, lines } = setup((url) =>
        url.endsWith("/v1/email_addresses")
          ? clerkError(429, "slow down", { "retry-after": "5" })
          : ok("user_created"),
      );

      const exit = yield* run(
        { users: [user({ email: ["a@x.dev", "b@x.dev"] })] },
        interruptAt(1000),
      );

      expect(Exit.hasInterrupts(exit)).toBe(true);
      expect(requests().filter((r) => r.url.endsWith("/v1/email_addresses"))).toHaveLength(1);
      expect(lines.at(-1)?.pending).toEqual([{ kind: "email", value: "b@x.dev", verified: true }]);
    }),
  );

  it.effect("retries an attach that hits a 429", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, requests, lines } = setup((url, attempt) =>
        url.endsWith("/v1/email_addresses") && attempt === 1
          ? clerkError(429, "slow down", { "retry-after": "1" })
          : ok("user_created"),
      );

      yield* run({ users: [user({ email: ["a@x.dev", "b@x.dev"] })] });

      expect(requests().filter((r) => r.url.endsWith("/v1/email_addresses"))).toHaveLength(2);
      expect(lines.at(-1)).not.toHaveProperty("error");
      expect(lines.at(-1)).not.toHaveProperty("pending");
    }),
  );

  // Rate limited past the retries says nothing about the email: a re-run
  // attaches it, so it is no refusal.
  it.effect("keeps an attach pending when its 429 outlasts the retries", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, lines } = setup((url) =>
        url.endsWith("/v1/email_addresses")
          ? clerkError(429, "slow down", { "retry-after": "1" })
          : ok("user_created"),
      );

      const summary = summaryOf(yield* run({ users: [user({ email: ["a@x.dev", "b@x.dev"] })] }));

      expect(lines.at(-1)).toMatchObject({
        status: "created",
        pending: [{ kind: "email", value: "b@x.dev", verified: true }],
      });
      expect(lines.at(-1)).not.toHaveProperty("refused");
      expect(summary.droppedIdentifiers.size).toBe(0);
    }),
  );

  const taken = () =>
    new Response(
      JSON.stringify({
        errors: [
          {
            code: "form_identifier_exists",
            message: "That email address is taken. Please try another.",
            long_message: "That email address is taken. Please try another.",
          },
        ],
      }),
      { status: 422 },
    );
  const userWith = (emails: string[]) =>
    new Response(
      JSON.stringify({
        id: "user_created",
        email_addresses: emails.map((email_address) => ({ email_address })),
      }),
      { status: 200 },
    );
  const attachOnlyEmail: UserLine[] = [
    {
      sourceId: "u1",
      status: "created",
      clerkId: "user_found",
      pending: [{ kind: "email", value: "b@x.dev", verified: true }],
    },
  ];

  // An earlier attach with no answer landed: the continue's retry finds the
  // email taken, by this user, and that is no refusal.
  it.effect("counts an attach as done when the email is taken by this user", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, lines } = setup((url) => {
        if (url.endsWith("/v1/email_addresses")) return taken();
        if (url.endsWith("/v1/users/user_found")) return userWith(["a@x.dev", "B@x.dev"]);
        return ok("user_created");
      });

      const summary = summaryOf(yield* run({ users: [], attachOnly: attachOnlyEmail }));

      expect(lines.at(-1)).toMatchObject({ status: "created", clerkId: "user_found" });
      expect(lines.at(-1)).not.toHaveProperty("refused");
      expect(lines.at(-1)).not.toHaveProperty("pending");
      expect(summary.droppedIdentifiers.size).toBe(0);
    }),
  );

  // Clerk stores the phone in E.164, whatever the source wrote.
  it.effect.each<[string, string, boolean]>([
    ["+15555550100", "+15555550100", false],
    ["+1 555-555-0100", "+15555550100", false],
    ["+15555550100", "+15555550199", true],
  ])("a taken phone %s, the user holding %s, refused: %s", ([source, held, refused]) =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, lines } = setup((url) => {
        if (url.endsWith("/v1/phone_numbers")) return taken();
        if (url.endsWith("/v1/users/user_found")) {
          return Response.json({
            id: "user_found",
            email_addresses: [],
            phone_numbers: [{ phone_number: held }],
          });
        }
        return ok("user_created");
      });

      const summary = summaryOf(
        yield* run({
          users: [],
          attachOnly: [
            {
              sourceId: "u1",
              status: "created",
              clerkId: "user_found",
              pending: [{ kind: "phone", value: source, verified: false }],
            },
          ],
        }),
      );

      expect(lines.at(-1)).not.toHaveProperty("pending");
      expect(lines.at(-1)?.refused?.length ?? 0).toBe(refused ? 1 : 0);
      expect(summary.droppedIdentifiers.size).toBe(refused ? 1 : 0);
    }),
  );

  it.effect("counts an attach as refused when someone else holds the email", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, lines } = setup((url) => {
        if (url.endsWith("/v1/email_addresses")) return taken();
        if (url.endsWith("/v1/users/user_found")) return userWith(["a@x.dev"]);
        return ok("user_created");
      });

      const summary = summaryOf(yield* run({ users: [], attachOnly: attachOnlyEmail }));

      expect(lines.at(-1)?.refused).toEqual([
        "additional email: That email address is taken. Please try another.",
      ]);
      expect(summary.droppedIdentifiers.size).toBe(1);
    }),
  );

  it.effect("keeps a taken attach pending when the user can't be looked up", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, lines } = setup((url) => {
        if (url.endsWith("/v1/email_addresses")) return taken();
        if (url.endsWith("/v1/users/user_found")) return clerkError(503, "unavailable");
        return ok("user_created");
      });

      yield* run({ users: [], attachOnly: attachOnlyEmail });

      expect(lines.at(-1)?.pending).toEqual([{ kind: "email", value: "b@x.dev", verified: true }]);
      expect(lines.at(-1)).not.toHaveProperty("refused");
    }),
  );

  it.effect("keeps an attach with no answer pending, for a continued run", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, lines } = setup((url) =>
        url.endsWith("/v1/email_addresses") ? clerkError(503, "unavailable") : ok("user_created"),
      );

      yield* run({ users: [user({ email: ["a@x.dev", "b@x.dev"] })] });

      expect(lines.at(-1)?.pending).toEqual([{ kind: "email", value: "b@x.dev", verified: true }]);
    }),
  );

  // One slot: a user's attaches go ahead of the next queued create, so a run
  // stopped midway leaves few users without their extra identifiers.
  it.effect("attaches a user's identifiers before the next queued create", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, requests } = setup((url) =>
        ok(url.endsWith("/v1/users") ? "user_created" : "idn_1"),
      );

      yield* run({
        users: [
          user({ userId: "u1", email: ["a@x.dev", "b@x.dev"] }),
          user({ userId: "u2", email: ["c@x.dev", "d@x.dev"] }),
          user({ userId: "u3", email: ["e@x.dev", "f@x.dev"] }),
        ],
        limits: { ...LIMITS, concurrencyLimit: 1 },
      });

      expect(requests().map((r) => new URL(r.url).pathname)).toEqual([
        "/v1/users",
        "/v1/email_addresses",
        "/v1/users",
        "/v1/email_addresses",
        "/v1/users",
        "/v1/email_addresses",
      ]);
    }),
  );

  // The run store's append is real file I/O: the user's line lands only
  // after the slot it was created in would otherwise have moved on.
  it.effect(
    "attaches a user's identifiers before the next queued create when the record write is slow",
    () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { run, requests, record } = setup((url) =>
          ok(url.endsWith("/v1/users") ? "user_created" : "idn_1"),
        );
        const slowRecord = (line: UserLine) => Effect.sleep(1).pipe(Effect.andThen(record(line)));

        yield* run({
          users: [
            user({ userId: "u1", email: ["a@x.dev", "b@x.dev"] }),
            user({ userId: "u2", email: ["c@x.dev", "d@x.dev"] }),
            user({ userId: "u3", email: ["e@x.dev", "f@x.dev"] }),
          ],
          limits: { ...LIMITS, concurrencyLimit: 1 },
          record: slowRecord,
        });

        expect(requests().map((r) => new URL(r.url).pathname)).toEqual([
          "/v1/users",
          "/v1/email_addresses",
          "/v1/users",
          "/v1/email_addresses",
          "/v1/users",
          "/v1/email_addresses",
        ]);
      }),
  );

  it.effect("attachOnly sends just the pending attaches, and clears them", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, requests, lines } = setup(() => ok("idn_1"));

      yield* run({
        users: [],
        attachOnly: [
          {
            sourceId: "u1",
            clerkId: "user_1",
            status: "created",
            pending: [{ kind: "phone", value: "+15555550100", verified: false }],
          },
        ],
      });

      expect(requests().map((r) => [new URL(r.url).pathname, r.body])).toEqual([
        [
          "/v1/phone_numbers",
          { user_id: "user_1", phone_number: "+15555550100", primary: false, verified: false },
        ],
      ]);
      expect(lines.at(-1)).toEqual({ sourceId: "u1", clerkId: "user_1", status: "created" });
    }),
  );

  // A continue with only attaches left would otherwise read 0/0 throughout.
  it.effect("counts an attach-only user towards progress once its attaches are sent", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run } = setup(() => ok("idn_1"));
      const reported: { done: number; ok: number }[] = [];

      const summary = summaryOf(
        yield* run({
          users: [],
          attachOnly: [
            {
              sourceId: "u1",
              clerkId: "user_1",
              status: "created",
              pending: [{ kind: "phone", value: "+15555550100", verified: false }],
            },
          ],
          progress: ({ done, ok }) => Effect.sync(() => reported.push({ done, ok })),
        }),
      );

      // Done on the bar, but created by the run's earlier attempt: the summary
      // counts it as attached, not as imported again.
      expect(reported.at(-1)).toEqual({ done: 1, ok: 1 });
      expect(summary).toMatchObject({ successful: 0, attached: 1 });
    }),
  );

  // One identifier attaches and the other stays pending: the user isn't finished.
  it.effect("an attach-only user with an identifier still pending is not counted as attached", () =>
    Effect.gen(function* () {
      yield* captureLog;
      // No answer: left pending, with no note to say why.
      const { run, lines } = setup((url) =>
        url.endsWith("/v1/phone_numbers") ? clerkError(503, "unavailable") : ok("idn_1"),
      );
      const reported: { done: number; ok: number }[] = [];

      const summary = summaryOf(
        yield* run({
          users: [],
          attachOnly: [
            {
              sourceId: "u1",
              clerkId: "user_1",
              status: "created",
              pending: [
                { kind: "email", value: "b@x.dev", verified: true },
                { kind: "phone", value: "+15555550100", verified: false },
              ],
            },
          ],
          progress: ({ done, ok }) => Effect.sync(() => reported.push({ done, ok })),
        }),
      );

      expect(summary).toMatchObject({ successful: 0, attached: 0 });
      expect(reported.at(-1)).toEqual({ done: 1, ok: 0 });
      expect(lines.at(-1)?.pending).toEqual([
        { kind: "phone", value: "+15555550100", verified: false },
      ]);
    }),
  );

  // The pending phone attaches now, but the email Clerk refused stays refused.
  it.effect("an attach-only user keeps the error its earlier line recorded", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, lines } = setup(() => ok("idn_1"));

      const summary = summaryOf(
        yield* run({
          users: [],
          attachOnly: [
            {
              sourceId: "u1",
              clerkId: "user_1",
              status: "created",
              error: "b@x.dev: That email address is taken.",
              pending: [{ kind: "phone", value: "+15555550100", verified: false }],
            },
          ],
        }),
      );

      expect(lines.at(-1)).toMatchObject({
        sourceId: "u1",
        status: "created",
        error: "b@x.dev: That email address is taken.",
      });
      expect(lines.at(-1)?.pending).toBeUndefined();
      // The earlier refusal was reported then. What was left to attach has now attached.
      expect(summary.attached).toBe(1);
    }),
  );

  it.effect("an adopted user is not created again; only its extras attach", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, requests, lines } = setup(() => ok("idn_1"));

      const summary = summaryOf(
        yield* run({
          users: [user({ email: ["a@x.dev", "b@x.dev"] })],
          adopted: new Map([["u1", "user_found"]]),
        }),
      );

      expect(requests().map((r) => new URL(r.url).pathname)).toEqual(["/v1/email_addresses"]);
      expect(summary.successful).toBe(1);
      expect(lines.at(-1)).toMatchObject({ clerkId: "user_found", status: "created" });
    }),
  );

  // The `creating` line says what the create did, so a continued run that
  // adopts the user knows what is left to attach.
  it.effect("marks a creating line reserved only when the create reserved something", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, allLines } = setup(() => ok("user_created"));

      yield* run({
        users: [
          user({ userId: "u1", unverifiedEmailAddresses: ["c@x.dev"] }),
          user({ userId: "u2", email: "b@x.dev" }),
        ],
        reserveUnverified: true,
      });

      expect(allLines.filter((line) => line.status === "creating")).toEqual([
        { sourceId: "u1", status: "creating", reserved: true },
        { sourceId: "u2", status: "creating" },
      ]);
    }),
  );

  // Adopted, the user is not created again, so its create's mode decides what
  // is still missing, not this run's flag.
  it.effect(
    "attaches an adopted user's unverified email its create left out, even with the flag",
    () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { run, requests } = setup(() => ok("idn_1"));

        yield* run({
          users: [user({ unverifiedEmailAddresses: ["c@x.dev"] })],
          adopted: new Map([["u1", "user_found"]]),
          reserveUnverified: true,
        });

        expect(requests().map((r) => r.body)).toEqual([
          { user_id: "user_found", email_address: "c@x.dev", primary: false, verified: false },
        ]);
      }),
  );

  it.effect(
    "attaches nothing for an adopted user whose create reserved them, even without the flag",
    () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { run, requests } = setup(() => ok("idn_1"));

        yield* run({
          users: [user({ unverifiedEmailAddresses: ["c@x.dev"] })],
          adopted: new Map([["u1", "user_found"]]),
          adoptedLines: new Map([["u1", { sourceId: "u1", status: "creating", reserved: true }]]),
        });

        expect(requests()).toEqual([]);
      }),
  );

  // The retry that dropped them was cut off before its answer: the reserved
  // phones it left out are attached, unverified, as they would have been.
  it.effect("attaches the reserved phones an adopted user's retried create left out", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, requests } = setup(() => ok("idn_1"));

      yield* run({
        users: [
          user({ unverifiedEmailAddresses: ["c@x.dev"], unverifiedPhoneNumbers: ["+31612345678"] }),
        ],
        adopted: new Map([["u1", "user_found"]]),
        adoptedLines: new Map([
          [
            "u1",
            {
              sourceId: "u1",
              status: "creating",
              reserved: true,
              pending: [{ kind: "phone", value: "+31612345678", verified: false }],
            },
          ],
        ]),
      });

      // The email went on the create reserved, so it is not attached again.
      expect(requests().map((r) => r.body)).toEqual([
        { user_id: "user_found", phone_number: "+31612345678", primary: false, verified: false },
      ]);
    }),
  );

  // Shapes from clerk_go's apierror: the country error carries its own code
  // and no param_name; the E.164 error is a form error on phone_number.
  it.effect.each<[number, { code: string; message: string; long_message: string; meta: object }]>([
    [
      403,
      {
        code: "unsupported_country_code",
        message: "Unsupported country code",
        long_message: "Phone numbers from this country (Netherlands) are currently not supported.",
        meta: { alpha2: "NL", country_code: "31" },
      },
    ],
    [
      422,
      {
        code: "form_param_format_invalid",
        message: "is invalid",
        long_message:
          "Phone number must be a valid phone number according to E.164 international standard.",
        meta: { param_name: "phone_number" },
      },
    ],
  ])("retries without a phone Clerk refuses (%i), and notes it", ([status, clerkErr]) =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, requests, lines } = setup((url, attempt) =>
        url.endsWith("/v1/users") && attempt === 1
          ? new Response(JSON.stringify({ errors: [clerkErr] }), { status })
          : ok("user_created"),
      );

      const summary = summaryOf(yield* run({ users: [user({ phone: "+31612345678" })] }));

      expect(summary).toMatchObject({ successful: 1, failed: 0 });
      // Imported, but the summary has to say the phone was lost.
      expect([...summary.droppedPhones]).toEqual([[clerkErr.long_message, 1]]);
      expect(requests()).toHaveLength(2);
      expect(requests()[1]?.body).not.toHaveProperty("phone_number");
      expect(lines.at(-1)?.error).toContain(
        `Failed to add phone +31612345678: ${clerkErr.long_message}`,
      );
      // On the line too, so `runs <id>` warns about it as the summary does.
      expect(lines.at(-1)).toMatchObject({
        status: "created",
        phoneRefused: clerkErr.long_message,
      });
    }),
  );

  // The retry without the phone went out with no answer: the continue that
  // adopts the user still knows the phone was lost.
  it.effect("keeps a refused phone's reason when the user is adopted on a continue", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const reason = "Phone numbers from this country (Netherlands) are currently not supported.";
      const first = setup((url, attempt) =>
        url.endsWith("/v1/users")
          ? attempt === 1
            ? new Response(
                JSON.stringify({
                  errors: [
                    { code: "unsupported_country_code", message: "x", long_message: reason },
                  ],
                }),
                { status: 403 },
              )
            : clerkError(503, "unavailable")
          : ok("user_created"),
      );

      yield* first.run({ users: [user({ phone: "+31612345678" })] });
      expect(first.allLines.at(-1)).toMatchObject({ status: "creating", phoneRefused: reason });

      const second = setup(() => ok("user_created"));
      const summary = summaryOf(
        yield* second.run({
          users: [user({ phone: "+31612345678" })],
          adopted: new Map([["u1", "user_found"]]),
          adoptedLines: new Map([["u1", first.allLines.at(-1)!]]),
        }),
      );

      expect(second.lines.at(-1)).toMatchObject({
        status: "created",
        clerkId: "user_found",
        phoneRefused: reason,
        error: `Failed to add phone: ${reason}`,
      });
      expect([...summary.droppedPhones]).toEqual([[reason, 1]]);
    }),
  );

  // A stop between the user's two lines keeps the first: it says why too.
  it.effect("puts a refused phone's note on the user's first line", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, lines } = setup((url, attempt) =>
        url.endsWith("/v1/users") && attempt === 1
          ? new Response(
              JSON.stringify({
                errors: [
                  { code: "unsupported_country_code", message: "x", long_message: "No NL." },
                ],
              }),
              { status: 403 },
            )
          : ok("user_created"),
      );

      yield* run({ users: [user({ email: ["a@x.dev", "b@x.dev"], phone: "+31612345678" })] });

      expect(lines[0]).toMatchObject({
        status: "created",
        phoneRefused: "No NL.",
        error: "Failed to add phone +31612345678: No NL.",
        pending: [{ kind: "email", value: "b@x.dev", verified: true }],
      });
    }),
  );

  it.effect("drops a refused phone's statuses with it", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, requests, lines } = setup((url, attempt) =>
        url.endsWith("/v1/users") && attempt === 1
          ? new Response(
              JSON.stringify({
                errors: [
                  {
                    code: "form_param_format_invalid",
                    message: "bad phone",
                    meta: { param_name: "phone_number" },
                  },
                ],
              }),
              { status: 422 },
            )
          : ok("user_created"),
      );

      yield* run({
        users: [user({ unverifiedPhoneNumbers: ["+31612345678"] })],
        reserveUnverified: true,
      });

      expect(requests()[0]?.body).toHaveProperty("phone_number_identification_status");
      expect(requests()[1]?.body).not.toHaveProperty("phone_number");
      expect(requests()[1]?.body).not.toHaveProperty("phone_number_identification_status");
      expect(lines.at(-1)?.error).toContain("Failed to add phone +31612345678");
    }),
  );

  describe("a refused phone among reserved ones", () => {
    const phoneRefused = () =>
      new Response(
        JSON.stringify({
          errors: [
            {
              code: "form_param_format_invalid",
              message: "bad phone",
              meta: { param_name: "phone_number" },
            },
          ],
        }),
        { status: 422 },
      );
    const refusePhone = (refusals: number) =>
      setup((url, attempt) =>
        url.endsWith("/v1/users") && attempt <= refusals ? phoneRefused() : ok("user_created"),
      );
    // Refused once, then no answer to the retry.
    const refuseThenNoAnswer = () =>
      setup((url, attempt) =>
        !url.endsWith("/v1/users")
          ? ok("idn_1")
          : attempt === 1
            ? phoneRefused()
            : new Response("upstream", { status: 503 }),
      );
    const withPhones = (fields: Partial<User> = {}) =>
      user({ phone: "+15555550100", unverifiedPhoneNumbers: ["+31612345678"], ...fields });

    // Any of the phones may be the refused one; the verified one goes alone first.
    it.effect("keeps the verified phone, dropping only the reserved ones", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { run, requests, allLines, lines } = refusePhone(1);
        yield* run({ users: [withPhones()], reserveUnverified: true });

        expect(requests()[1]?.body).toMatchObject({ phone_number: ["+15555550100"] });
        expect(requests()[1]?.body).not.toHaveProperty("phone_number_identification_status");
        // Landed, the verified phone alone says the reserved one was refused:
        // recorded before the retry goes out, so a continue knows it is lost,
        // not left to attach.
        const creating = allLines.filter((line) => line.status === "creating");
        expect(creating[0]).not.toHaveProperty("pending");
        expect(creating[1]).toMatchObject({ reserved: true, phoneRefused: "bad phone" });
        expect(creating[1]).not.toHaveProperty("pending");
        expect(lines.at(-1)?.error).toContain("Failed to add phone +31612345678:");
        expect(lines.at(-1)?.error).not.toContain("+15555550100");
      }),
    );

    // A continue reads only the latest line: with no answer, it has to keep
    // what the attempt reserved and left out, or the user is adopted as if
    // nothing was reserved and the left-out phones are never attached.
    it.effect("keeps reserved and the left-out phones when the retried create gets no answer", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const left = ["+31612345678", "+31612345679"];
        const { run, allLines } = refuseThenNoAnswer();

        const summary = summaryOf(
          yield* run({
            users: [withPhones({ unverifiedPhoneNumbers: left })],
            reserveUnverified: true,
          }),
        );

        // Either reserved phone may be the refused one: both are attached later.
        expect(summary).toMatchObject({ failed: 0, unconfirmed: 1 });
        expect(allLines.at(-1)).toMatchObject({
          status: "creating",
          reserved: true,
          pending: left.map((value) => ({ kind: "phone", value, verified: false })),
          error: expect.stringContaining("a re-run checks"),
        });
        expect(allLines.at(-1)).not.toHaveProperty("phoneRefused");
      }),
    );

    // One reserved phone, refused, is lost whichever create landed: a continue
    // that adopts the user warns about it once and doesn't send it again.
    it.effect.each<[string, { phone: string | undefined }]>([
      ["with a verified phone", { phone: "+15555550100" }],
      ["without a verified phone", { phone: undefined }],
    ])("counts a lone reserved phone as lost once, %s", ([_label, fields]) =>
      Effect.gen(function* () {
        yield* captureLog;
        const first = refuseThenNoAnswer();
        const target = withPhones(fields);

        yield* first.run({ users: [target], reserveUnverified: true });
        const creating = first.allLines.at(-1)!;
        expect(creating).toMatchObject({ status: "creating", phoneRefused: "bad phone" });
        expect(creating).not.toHaveProperty("pending");

        const second = setup(() => ok("idn_1"));
        const summary = summaryOf(
          yield* second.run({
            users: [target],
            reserveUnverified: true,
            adopted: new Map([["u1", "user_found"]]),
            adoptedLines: new Map([["u1", creating]]),
          }),
        );

        expect(second.requests().some((request) => request.url.endsWith("/v1/phone_numbers"))).toBe(
          false,
        );
        expect([...summary.droppedPhones]).toEqual([["bad phone", 1]]);
        expect(summary.droppedIdentifiers.size).toBe(0);
      }),
    );

    it.effect("keeps reserved when a reserved create gets no answer", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { run, allLines } = setup(() => new Response("upstream", { status: 503 }));

        yield* run({
          users: [user({ unverifiedEmailAddresses: ["c@x.dev"] })],
          reserveUnverified: true,
        });

        expect(allLines.at(-1)).toMatchObject({ status: "creating", reserved: true });
        expect(allLines.at(-1)).not.toHaveProperty("pending");
      }),
    );

    it.effect("creates a user with no email on its verified phone", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { run } = refusePhone(1);
        const summary = summaryOf(
          yield* run({ users: [withPhones({ email: undefined })], reserveUnverified: true }),
        );

        expect(summary).toMatchObject({ successful: 1, failed: 0 });
      }),
    );

    // The first refusal may have been the verified phone's alone.
    it.effect("drops the verified phone refused alone, and attaches the reserved ones after", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { run, requests, lines } = refusePhone(2);
        yield* run({ users: [withPhones()], reserveUnverified: true });

        expect(requests()[2]?.body).not.toHaveProperty("phone_number");
        expect(lines.at(-1)?.error).toContain("Failed to add phone +15555550100:");
        expect(requests()[3]).toMatchObject({
          url: expect.stringContaining("/v1/phone_numbers"),
          body: { phone_number: "+31612345678", verified: false },
        });
      }),
    );

    // Any one of them may be the refused one, so none is lost with it.
    it.effect("attaches each reserved phone on its own when it can't tell which was refused", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { run, requests, lines } = refusePhone(1);
        yield* run({
          users: [withPhones({ unverifiedPhoneNumbers: ["+31612345678", "+31612345679"] })],
          reserveUnverified: true,
        });

        expect(requests()[1]?.body).toMatchObject({ phone_number: ["+15555550100"] });
        const attached = requests()
          .filter((request) => request.url.includes("/v1/phone_numbers"))
          .map((request) => request.body);
        expect(attached).toEqual([
          expect.objectContaining({ phone_number: "+31612345678", verified: false }),
          expect.objectContaining({ phone_number: "+31612345679", verified: false }),
        ]);
        expect(lines.at(-1)?.error ?? "").not.toContain("Failed to add phone");
      }),
    );
  });

  it.effect("does not retry without the phone when it is the only identifier", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, requests } = setup(
        () =>
          new Response(
            JSON.stringify({
              errors: [
                {
                  code: "form_param_format_invalid",
                  message: "bad phone",
                  meta: { param_name: "phone_number" },
                },
              ],
            }),
            { status: 422 },
          ),
      );

      const summary = summaryOf(
        yield* run({ users: [user({ email: undefined, phone: "+31612345678" })] }),
      );

      expect(summary.failed).toBe(1);
      expect(requests()).toHaveLength(1);
    }),
  );

  it.effect("fails a user whose phone another user holds, rather than drop the phone", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, requests } = setup(
        () =>
          new Response(
            JSON.stringify({
              errors: [
                {
                  code: "form_identifier_exists",
                  message: "That phone number is taken. Please try another.",
                  meta: { param_name: "phone_number" },
                },
              ],
            }),
            { status: 422 },
          ),
      );

      const summary = summaryOf(yield* run({ users: [user({ phone: "+15555550100" })] }));

      expect(summary).toMatchObject({ successful: 0, failed: 1 });
      expect(summary.droppedPhones.size).toBe(0);
      expect(requests()).toHaveLength(1);
    }),
  );

  // The marker `undo` uses to find a user whose create was in flight when the
  // run stopped.
  it.effect("marks each user as creating before its POST /v1/users", () =>
    Effect.gen(function* () {
      yield* captureLog;
      let recordedBeforePost = false;
      const state = setup((url) => {
        if (url.endsWith("/v1/users")) {
          recordedBeforePost = state.allLines.some((line) => line.status === "creating");
        }
        return ok("user_created");
      });

      yield* state.run();

      expect(recordedBeforePost).toBe(true);
      expect(state.allLines.map((line) => line.status)).toEqual(["creating", "created"]);
    }),
  );

  // A run stopped while attaches wait on the scheduler must still have the
  // user on record, or `undo` leaves it behind.
  it.effect("records the user before its additional identifiers attach", () =>
    Effect.gen(function* () {
      yield* captureLog;
      let recordedBeforeAttach = false;
      const state = setup((url) => {
        if (url.endsWith("/v1/email_addresses")) {
          recordedBeforeAttach = state.lines.some(
            (line) => line.status === "created" && line.clerkId === "user_created",
          );
        }
        return ok("user_created");
      });

      yield* state.run({ users: [user({ email: ["a@x.dev", "b@x.dev"] })] });

      expect(recordedBeforeAttach).toBe(true);
    }),
  );

  // A user is on record only once its create may land, so `undo` never
  // looks up users that were still queued when the run stopped.
  it.effect("writes creating only as each POST /v1/users goes out", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const creatingAtFirstPost: number[] = [];
      const state = setup((url) => {
        if (url.endsWith("/v1/users") && creatingAtFirstPost.length === 0) {
          creatingAtFirstPost.push(
            state.allLines.filter((line) => line.status === "creating").length,
          );
        }
        return ok("user_created");
      });

      yield* state.run({
        users: [user({ userId: "u1" }), user({ userId: "u2" }), user({ userId: "u3" })],
        limits: { ...LIMITS, concurrencyLimit: 1 },
      });

      expect(creatingAtFirstPost).toEqual([1]);
    }),
  );

  it.effect.each<[string, () => Response]>([
    ["a 5xx", () => clerkError(502, "bad gateway")],
    [
      "a network error",
      () => {
        throw new TypeError("fetch failed");
      },
    ],
  ])("a create that gets %s keeps creating, not failed", ([_label, respond]) =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, allLines } = setup(respond);

      const summary = summaryOf(yield* run());

      // Clerk may hold the user: not a failure until a continue checks.
      expect(summary).toMatchObject({ failed: 0, unconfirmed: 1 });
      // A second `creating` line, so `runs <id>` can say why.
      expect(allLines.map((line) => line.status)).toEqual(["creating", "creating"]);
      expect(allLines[1]?.error).toContain("a re-run checks");
      expect([...summary.errorBreakdown.keys()][0]).toContain("a re-run checks");
    }),
  );

  it.effect("leaves a create answered without a user ID as unknown, never created", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, allLines } = setup(() => new Response(JSON.stringify({}), { status: 200 }));

      const summary = summaryOf(yield* run({ users: [user({ userId: "u1" })] }));

      expect(summary).toMatchObject({ successful: 0, failed: 0, unconfirmed: 1 });
      expect(allLines).toEqual([
        { sourceId: "u1", status: "creating" },
        {
          sourceId: "u1",
          status: "creating",
          error: expect.stringContaining("without a user ID"),
          code: "unknown",
        },
      ]);
    }),
  );

  // Every create after the first refusal would be refused too, so none is
  // sent: they stay unrecorded, and a re-run picks them up.
  it.effect("stops sending creates once the instance's user quota is reached", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const { run, requests, allLines } = setup((url) =>
        url.endsWith("/v1/users")
          ? new Response(
              JSON.stringify({
                errors: [
                  {
                    code: "user_quota_exceeded",
                    message: "user quota exceeded",
                    long_message: "You have reached your limit of 100 users.",
                  },
                ],
              }),
              { status: 403 },
            )
          : ok("unused"),
      );

      const summary = summaryOf(
        yield* run({
          users: ["u1", "u2", "u3", "u4"].map((userId) =>
            user({ userId, email: `${userId}@x.dev` }),
          ),
          limits: { ...LIMITS, concurrencyLimit: 1 },
        }),
      );

      expect(requests().filter((r) => r.url.endsWith("/v1/users"))).toHaveLength(1);
      expect(summary).toMatchObject({ successful: 0, failed: 1, notSent: 3 });
      expect(allLines.filter((line) => line.status !== "creating")).toMatchObject([
        { sourceId: "u1", status: "failed", code: "403" },
      ]);
      expect(allLines.map((line) => line.sourceId)).not.toContain("u2");
      // Returned for the caller to print after the progress bar, not logged
      // under it, where the bar would redraw over it.
      expect(summary.stopReason).toBe("You have reached your limit of 100 users.");
      expect(captured.err).not.toContain("limit of 100 users");
    }),
  );

  // On dev, at 10 a second, thousands of queued users would otherwise spend
  // minutes taking paced turns only to be skipped.
  it.effect("after the quota stop, queued creates are skipped without waiting their turn", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run } = setup((url) =>
        url.endsWith("/v1/users")
          ? new Response(
              JSON.stringify({
                errors: [{ code: "user_quota_exceeded", message: "quota", long_message: "Full." }],
              }),
              { status: 403 },
            )
          : ok("unused"),
      );

      let finishedAt = 0;
      const exit = yield* run(
        {
          users: Array.from({ length: 6 }, (_, i) =>
            user({ userId: `u${i}`, email: `u${i}@x.dev` }),
          ),
          limits: { ...LIMITS, concurrencyLimit: 1, rateLimit: 2 },
          progress: () =>
            Effect.flatMap(Clock.currentTimeMillis, (now) =>
              Effect.sync(() => {
                finishedAt = now;
              }),
            ),
        },
        { stepMs: 50 },
      );

      expect(summaryOf(exit)).toMatchObject({ failed: 1, notSent: 5 });
      // Paced, the five would take 2.5s; skipped, they take none.
      expect(finishedAt).toBeLessThan(500);
    }),
  );

  it.effect("fails with a line it could not write, never sending that create", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const state = setup(() => ok("user_created"));

      const exit = yield* drive(
        importUsers({
          users: [user()],
          secretKey: "sk_test_x",
          limits: LIMITS,
          record: (line) => (line.status === "creating" ? Effect.fail(full) : state.record(line)),
        }),
        fakePlatform({ env: { CLERK_BACKEND_API_URL: BAPI_URL }, respond: () => ok("x") }).layer,
      );

      // Not a failure with an unknown outcome: the request never went out.
      expect(failureOf(exit)).toBe(full);
      expect(state.allLines).toHaveLength(0);
    }),
  );

  it.effect("after a line it could not write, sends nothing more", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, requests, record } = setup(() => ok("user_created"));

      const exit = yield* run(
        {
          users: ["u1", "u2", "u3"].map((userId) => user({ userId, email: `${userId}@x.dev` })),
          // u2 waits a paced turn, which the failure ends.
          limits: { ...LIMITS, concurrencyLimit: 1, rateLimit: 2 },
          record: (line) => (line.status === "created" ? Effect.fail(full) : record(line)),
        },
        { maxMs: 5000 },
      );

      expect(failureOf(exit)).toBe(full);
      expect(requests().filter((r) => r.url.endsWith("/v1/users"))).toHaveLength(1);
    }),
  );

  it.effect("records a failed user and keeps going", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, lines } = setup((_url, attempt) =>
        attempt === 1 ? clerkError(422, "that email is taken") : ok("user_ok"),
      );

      const summary = summaryOf(
        yield* run({ users: [user({ userId: "u1" }), user({ userId: "u2", email: "b@x.dev" })] }),
      );

      expect(summary.successful + summary.failed).toBe(2);
      expect(summary.failed).toBe(1);
      expect([...summary.errorBreakdown.values()]).toEqual([1]);
      expect(lines.some((line) => line.status === "failed" && line.code === "422")).toBe(true);
    }),
  );

  it.effect("retries a 429 after the interval the server asked for", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, requests, lines, sentAt } = setup((_url, attempt) =>
        attempt === 1 ? clerkError(429, "slow down", { "retry-after": "1" }) : ok("user_ok"),
      );

      const summary = summaryOf(yield* run());

      expect(summary).toMatchObject({ successful: 1, failed: 0 });
      expect(sentAt[1]! - sentAt[0]!).toBeGreaterThanOrEqual(1000);
      expect(requests().filter((r) => r.url.endsWith("/v1/users"))).toHaveLength(2);
      // One line, the retry's note on it: nothing was left to attach.
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ status: "created", clerkId: "user_ok" });
      expect(lines[0]?.error).toContain("Rate limit hit (429)");
    }),
  );

  // The instance is over its limit for every user, so the others wait too.
  it.effect("holds every other user's create through a 429's wait", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, sentAt } = setup((_url, attempt) =>
        attempt === 1 ? clerkError(429, "slow down", { "retry-after": "1" }) : ok("user_ok"),
      );

      const summary = summaryOf(
        yield* run({
          users: [user({ userId: "u1" }), user({ userId: "u2", email: "b@x.dev" })],
          limits: { ...LIMITS, concurrencyLimit: 1 },
        }),
      );

      expect(summary).toMatchObject({ successful: 2, failed: 0 });
      expect(sentAt).toHaveLength(3);
      for (const at of sentAt.slice(1)) expect(at).toBeGreaterThanOrEqual(1000);
    }),
  );

  it.effect("gives up after the retry ceiling and records the user as failed", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, requests, lines } = setup(() =>
        clerkError(429, "slow down", { "retry-after": "1" }),
      );

      const summary = summaryOf(yield* run());

      expect(summary).toMatchObject({ successful: 0, failed: 1 });
      // One initial attempt plus MAX_RETRIES retries.
      expect(requests().filter((r) => r.url.endsWith("/v1/users"))).toHaveLength(6);
      expect(lines).toMatchObject([
        {
          status: "failed",
          code: "429",
          error: expect.stringContaining("Rate limit exceeded after 5 retries"),
        },
      ]);
    }),
  );

  it.effect("carries the validation failure count into the summary", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run } = setup(() => ok("user_ok"));

      expect(summaryOf(yield* run({ validationFailed: 4 })).validationFailed).toBe(4);
    }),
  );
});
