import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { Log } from "../../lib/log.ts";
import { reportedFailureOf, asCliFailure } from "../../test/lib/platform.ts";
import { captureLog } from "../../test/lib/effect.ts";
import { ERROR_CODE, EXIT_CODE } from "../../startup/errors.ts";
import {
  resolveFilters as resolveFiltersEffect,
  resolveTimeRange,
  type LogFilterOptions,
} from "./filters.ts";
import type { TimeRangeOptions } from "./time.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const resolveFilters = (options: LogFilterOptions) =>
  Effect.runSync(resolveFiltersEffect(options).pipe(Effect.provide(Log.layer)));

/** The message of the usage error `options` are rejected with. */
const rejectedWith = (options: LogFilterOptions) =>
  asCliFailure(
    reportedFailureOf(
      Effect.runSyncExit(resolveFiltersEffect(options).pipe(Effect.provide(Log.layer))),
    ),
  ).message;

const resolve = (options: TimeRangeOptions, now: number) =>
  Effect.runSync(resolveTimeRange(options, now));

const rejection = (options: TimeRangeOptions, now: number) =>
  asCliFailure(reportedFailureOf(Effect.runSyncExit(resolveTimeRange(options, now)))).message;

describe("resolveFilters", () => {
  it("sends nothing without filter flags", () => {
    expect(resolveFilters({})).toEqual([]);
  });

  it.each<[string, LogFilterOptions, Array<[string, string]>]>([
    ["--type", { type: "user.created" }, [["type", "user.created"]]],
    ["--type with a trailing wildcard", { type: "sign_in.*" }, [["type", "sign_in.*"]]],
    ["--user", { user: "user_123" }, [["user_id", "user_123"]]],
    ["--identifier", { identifier: "ada@example.com" }, [["identifier", "ada@example.com"]]],
    ["--actor", { actor: "user_123" }, [["actor", "user_123"]]],
    ["--subject", { subject: "sess_123" }, [["subject", "sess_123"]]],
    ["--session", { session: "sess_123" }, [["session_id", "sess_123"]]],
    ["--client", { client: "client_123" }, [["client_id", "client_123"]]],
    ["--ip", { ip: "203.0.113.7" }, [["ip_address", "203.0.113.7"]]],
    [
      "--trace",
      { trace: "0123456789abcdef0123456789abcdef" },
      [["trace_id", "0123456789abcdef0123456789abcdef"]],
    ],
    ["--impersonator", { impersonator: "user_456" }, [["impersonator_user_id", "user_456"]]],
    [
      "--payload-filter",
      { type: "sms.failed", payloadFilter: ["phone_number=+15555550100"] },
      [
        ["type", "sms.failed"],
        ["payload_filter[phone_number]", "+15555550100"],
      ],
    ],
    [
      "repeated --payload-filter, keeping an = inside the value",
      { type: "user.created", payloadFilter: ["user_id=user_1", "a.b.c.d=x=y"] },
      [
        ["type", "user.created"],
        ["payload_filter[user_id]", "user_1"],
        ["payload_filter[a.b.c.d]", "x=y"],
      ],
    ],
    [
      "--fields, trimmed",
      { type: "user.created", fields: "user_id, email_address" },
      [
        ["type", "user.created"],
        ["payload_fields", "user_id,email_address"],
      ],
    ],
    [
      "--match any",
      { actor: "user_1", match: "any" },
      [
        ["actor", "user_1"],
        ["filter_match", "any"],
      ],
    ],
    ["--match all, the API default", { actor: "user_1", match: "all" }, [["actor", "user_1"]]],
  ])("maps %s", (_name, options, expected) => {
    expect(resolveFilters(options)).toEqual(expected);
  });

  it.effect("--end-user-only still sends its parameter but warns that it does nothing", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const params = yield* resolveFiltersEffect({ endUserOnly: true }).pipe(
        Effect.provide(Log.layer),
      );
      expect(params).toEqual([["end_user_facing_only", "true"]]);
      expect(captured.err).toContain("`--end-user-only` is deprecated and has no effect.");
    }),
  );

  it.effect("no deprecation warning without --end-user-only", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      yield* resolveFiltersEffect({ actor: "user_1" }).pipe(Effect.provide(Log.layer));
      expect(captured.err).not.toContain("--end-user-only");
    }),
  );

  it.each<[string, LogFilterOptions, string]>([
    [
      "--user with --identifier",
      { user: "user_1", identifier: "a@b.co" },
      "--user can't be combined with --identifier.",
    ],
    [
      "--user with --actor",
      { user: "user_1", actor: "user_2" },
      "--user can't be combined with --actor.",
    ],
    [
      "--user with --subject",
      { user: "user_1", subject: "user_2" },
      "--user can't be combined with --subject.",
    ],
    [
      "--identifier with --actor",
      { identifier: "a@b.co", actor: "user_2" },
      "--identifier can't be combined with --actor.",
    ],
    [
      "--identifier with --subject",
      { identifier: "a@b.co", subject: "user_2" },
      "--identifier can't be combined with --subject.",
    ],
    [
      "--user that isn't a user ID",
      { user: "ada@example.com" },
      'Invalid --user value "ada@example.com"',
    ],
    ["--user that is only the prefix", { user: "user_" }, 'Invalid --user value "user_"'],
    [
      "--identifier that is a user ID",
      { identifier: "user_1" },
      "Use --user user_1 to filter by user ID.",
    ],
    ["--type with a leading wildcard", { type: "*.created" }, 'Invalid --type value "*.created"'],
    [
      "--type with a middle wildcard",
      { type: "sign*.created" },
      'Invalid --type value "sign*.created"',
    ],
    ["--type with two wildcards", { type: "sign_in.**" }, 'Invalid --type value "sign_in.**"'],
    [
      "--payload-filter without --type",
      { payloadFilter: ["user_id=user_1"] },
      "--payload-filter requires --type.",
    ],
    ["--fields without --type", { fields: "user_id" }, "--fields requires --type."],
    [
      "--payload-filter without =",
      { type: "t", payloadFilter: ["user_id"] },
      'Invalid --payload-filter "user_id". Use <path>=<value>',
    ],
    [
      "--payload-filter with an empty path",
      { type: "t", payloadFilter: ["=x"] },
      'The path before "=" can\'t be empty.',
    ],
    [
      "--payload-filter with an empty value",
      { type: "t", payloadFilter: ["user_id="] },
      'The value after "=" can\'t be empty.',
    ],
    [
      "--payload-filter with an empty segment",
      { type: "t", payloadFilter: ["a..b=x"] },
      'Invalid --payload-filter path "a..b"',
    ],
    ["an empty --fields", { type: "t", fields: " , " }, "--fields needs at least one payload path"],
    [
      "--fields with --match any",
      { type: "t", fields: "user_id", match: "any" },
      "--fields can't be combined with --match any",
    ],
  ])("rejects %s", (_name, options, message) => {
    expect(rejectedWith(options)).toContain(message);
  });

  it.each<[string, LogFilterOptions]>([
    ["--payload-filter", { payloadFilter: ["user_id=user_1"] }],
    ["--fields", { fields: "user_id" }],
  ])("%s without --type points at clerk logs schema", (_flag, options) => {
    const exit = Effect.runSyncExit(resolveFiltersEffect(options).pipe(Effect.provide(Log.layer)));
    const failure = asCliFailure(reportedFailureOf(exit));
    expect(failure.code).toBe(ERROR_CODE.USAGE_ERROR);
    expect(failure.exitCode).toBe(EXIT_CODE.USAGE);
    expect(failure.message).toContain("Run `clerk logs schema` to list the event types");
    expect(failure.examples?.map((example) => example.command)).toEqual([
      "clerk logs schema --json",
      "clerk logs list --type user.created --payload-filter user_id=user_123",
    ]);
  });

  it.each([
    ["--type", "type"],
    ["--user", "user"],
    ["--identifier", "identifier"],
    ["--actor", "actor"],
    ["--subject", "subject"],
    ["--session", "session"],
    ["--client", "client"],
    ["--ip", "ip"],
    ["--trace", "trace"],
    ["--impersonator", "impersonator"],
  ] as const)("rejects an empty %s", (flag, key) => {
    expect(rejectedWith({ [key]: "" })).toContain(`${flag} needs a value`);
    expect(rejectedWith({ [key]: "  " })).toContain(`${flag} needs a value`);
  });

  it("leaves payload path limits to the API", () => {
    const value = "値".repeat(200);
    const fields = Array.from({ length: 11 }, (_, i) => `f${i}`).join(",");
    expect(
      resolveFilters({ type: "t", payloadFilter: [`a.b.c.d.e=${value}`, "a.b.c.d.e=y"], fields }),
    ).toEqual([
      ["type", "t"],
      ["payload_filter[a.b.c.d.e]", value],
      ["payload_filter[a.b.c.d.e]", "y"],
      ["payload_fields", fields],
    ]);
  });
});

describe("resolveTimeRange", () => {
  const now = Date.UTC(2026, 10, 9, 18, 0);

  it("sends no bounds without time flags", () => {
    expect(resolve({}, now)).toEqual({ after: undefined, before: undefined });
  });

  it("turns --since into now minus the duration", () => {
    expect(resolve({ since: HOUR }, now)).toEqual({
      after: now - HOUR,
      before: undefined,
    });
  });

  it("passes --from and --to through", () => {
    expect(resolve({ from: 1_000, to: 2_000 }, now)).toEqual({
      after: 1_000,
      before: 2_000,
    });
  });

  it("combines --since with --to", () => {
    expect(resolve({ since: HOUR, to: now }, now)).toEqual({
      after: now - HOUR,
      before: now,
    });
  });

  it("rejects --since with --from", () => {
    expect(rejection({ since: HOUR, from: 1_000 }, now)).toContain(
      "Pass either --since or --from, not both.",
    );
  });

  it.each([
    ["--from", { from: 2_000, to: 1_000 }],
    ["--since", { since: HOUR, to: now - 2 * HOUR }],
  ])("rejects a %s that starts after --to", (flag, options) => {
    expect(rejection(options, now)).toContain(`${flag} must start before --to.`);
  });
});
