/**
 * `clerk migrate export workos` — pull users out of a WorkOS tenant.
 *
 * Structurally the Auth0 case, and written against the same shape: two REST
 * calls through `ClerkHttpClient` rather than the `@workos-inc/node` SDK, so
 * everything the command sends shows up under `--verbose`. See the header of
 * `auth0.ts` and `.claude/rules/debug-logging.md`.
 *
 * **WorkOS is API-only, and no credential leaves it.** There is no
 * bring-your-own-database option — apps mirror WorkOS users into their own
 * store through webhooks, but that mirror is a derived copy holding no secrets,
 * which is why this has no `--db-url` sibling. Password hashes are accepted on
 * import and never returned; TOTP secrets come back on enrol only, never on
 * list or get. So a WorkOS migration moves identities, and every password user
 * signs in again by reset. The run says so rather than leaving it to be
 * discovered when nobody can sign in.
 */

import { Deferred, Effect, Option } from "effect";
import { HttpClientRequest } from "effect/http";
import { MigrateError, UsageError } from "../../../lib/errors.ts";
import { Log } from "../../../lib/log.ts";
import { Mode } from "../../../lib/mode.ts";
import { optionalEnv } from "../../../lib/environment.ts";
import { Prompts } from "../../../lib/prompts.ts";
import { Output } from "../../../lib/ui.ts";
import { dim } from "../../../startup/color.ts";
import type { UserLine } from "../lib/run-store.ts";
import { printTarget } from "../lib/target.ts";
import { isAssumeYes } from "../lib/assume-yes.ts";
import { apiFailure, withInputRetry } from "../lib/input-retry.ts";
import { makeApiScheduler } from "../lib/scheduler.ts";
import {
  type ExportCommonOptions,
  type ExportSection,
  finishExport,
  platformJsonRequest,
  retryPlatform429,
  runExport,
  startExportRun,
} from "./shared.ts";

const API_BASE = "https://api.workos.com/user_management";

/** WorkOS caps `limit` at 100. */
const PAGE_SIZE = 100;

/**
 * Pacing for the per-user identity fan-out.
 *
 * WorkOS allows 6,000 requests a minute, so this is nowhere near the ceiling —
 * it is here so a 50,000-user tenant does not open 50,000 sockets at once.
 */
const IDENTITY_CONCURRENCY = 10;
const IDENTITY_RATE_PER_SECOND = 20;

/**
 * How often a non-interactive run says where it has got to.
 *
 * `Output.withUpdatingSpinner` hands a no-op `update` outside human mode, so an
 * agent exporting 50,000 users with `--with-identities` would otherwise see
 * nothing at all while the fan-out runs, at 20 users a second. These two print
 * through `Log.info` instead, which every mode gets.
 */
const IDENTITY_PROGRESS_EVERY = 500;
const USER_PROGRESS_EVERY_PAGES = 10;

const NO_PROVIDER_LABEL = "no OAuth provider";
const NOT_READABLE_LABEL = "not readable";

const DOCS_URL = "https://clerk.com/docs/guides/development/migrating/workos";

export type WorkOsExportOptions = ExportCommonOptions & {
  apiKey?: string;
  /** Unset means "ask"; `--no-with-identities` sets it to false. */
  withIdentities?: boolean;
};

export type WorkOsUser = Record<string, unknown> & { id?: string };

export type WorkOsIdentity = { idp_id?: string; type?: string; provider?: string };

/** Replaces a spinner's message; a no-op when no spinner is drawn. */
type Progress = (message: string) => Effect.Effect<void>;

/**
 * Resolves the API key: flag, then environment, then a prompt.
 *
 * One value rather than Auth0's three, so there is no "name everything that is
 * missing" pass — there is only ever the one thing.
 *
 * Fails with a `UsageError` in agent mode when nothing supplied it.
 */
export const resolveWorkOsApiKey = Effect.fn("migrate.export.workos.resolveApiKey")(function* (
  options: WorkOsExportOptions,
) {
  const env = Option.getOrUndefined(yield* optionalEnv("WORKOS_API_KEY"));
  // Trimmed before the fallback: a blank flag must not hide a set variable.
  const resolved = options.apiKey?.trim() || env?.trim();

  if (resolved) return resolved;

  if (options.json || isAssumeYes() || !(yield* Mode).isHuman) {
    return yield* new UsageError({
      message:
        "`clerk migrate export workos` needs a WorkOS API key and cannot prompt here.\n" +
        "Missing: --api-key (or WORKOS_API_KEY).",
      docsUrl: DOCS_URL,
      examples: [
        {
          command: "clerk migrate export workos --api-key sk_…",
          description: "Export with an explicit API key",
        },
      ],
    });
  }

  yield* (yield* Log).info(
    "WorkOS needs a secret API key, the one starting `sk_`. Find it in the WorkOS dashboard under API Keys.",
  );

  return yield* promptWorkOsApiKey;
});

export const promptWorkOsApiKey = Effect.gen(function* () {
  const key = yield* (yield* Prompts).password({
    message: "WorkOS secret API key (sk_…)",
    validate: (value) => (value?.trim() ? undefined : "An API key is required"),
  });
  return key.trim();
});

/**
 * Whatever WorkOS put in an error body, in one string. A non-JSON body — a
 * proxy's HTML error page — is the case worth surfacing verbatim.
 */
function describeFailure(text: string): string {
  const raw = text.trim();
  if (!raw) return "no detail returned";

  try {
    const body = JSON.parse(raw) as {
      message?: string;
      error_description?: string;
      error?: string;
    };
    return body.message ?? body.error_description ?? body.error ?? raw;
  } catch {
    return raw;
  }
}

export type WorkOsPage = { users: WorkOsUser[]; after?: string };

/**
 * One WorkOS read, backing off on a 429 as the Auth0 and Clerk exports do.
 * WorkOS allows 1,000 reads per 10 seconds per environment, shared with the
 * live app, so a busy tenant can push an export over it. Running out of
 * retries fails with `RateLimitExceededError`; any other non-ok status with
 * `PlatformRequestError`.
 */
const getFromWorkOs = (apiKey: string, url: URL) =>
  retryPlatform429(
    platformJsonRequest(
      "workos",
      HttpClientRequest.get(url.toString()).pipe(
        HttpClientRequest.bearerToken(apiKey),
        HttpClientRequest.acceptJson,
      ),
    ),
  );

/**
 * Fetches one page of users.
 *
 * Cursor pagination, so unlike Auth0's offset endpoint there is no record
 * ceiling to warn about — `after` runs to the end of the tenant.
 */
export const fetchWorkOsPage = Effect.fn("migrate.export.workos.fetchPage")(function* (
  apiKey: string,
  after?: string,
) {
  const url = new URL(`${API_BASE}/users`);
  url.searchParams.set("limit", String(PAGE_SIZE));
  url.searchParams.set("order", "asc");
  if (after) url.searchParams.set("after", after);

  const body = (yield* getFromWorkOs(apiKey, url).pipe(
    Effect.catchTag("RateLimitExceededError", (error) =>
      Effect.fail(
        new MigrateError({
          message:
            `WorkOS kept rate-limiting the API (429, ${error.attempts} retries). Nothing was exported. ` +
            "Try again shortly; the limit is shared with the live app.",
          docsUrl: DOCS_URL,
        }),
      ),
    ),
    Effect.catchTag("PlatformRequestError", (error) =>
      Effect.fail(
        apiFailure(
          error.status,
          `WorkOS returned ${error.status} listing users: ${describeFailure(error.body)}\n` +
            "Check that the key is a secret key (`sk_…`) for the right environment, and that it has not been revoked.",
          DOCS_URL,
        ),
      ),
    ),
  )) as {
    data?: WorkOsUser[];
    list_metadata?: { after?: string | null };
  };

  return { users: body.data ?? [], after: body.list_metadata?.after ?? undefined } as WorkOsPage;
});

/**
 * Pages through the tenant's users.
 *
 * @param firstPage - A page already fetched, so the request that proved the API
 *   key is not sent twice.
 */
export const fetchAllWorkOsUsers = Effect.fn("migrate.export.workos.fetchAllUsers")(
  function* (options: { apiKey: string; firstPage?: WorkOsPage; update?: Progress }) {
    const log = yield* Log;
    const { isHuman } = yield* Mode;
    const update = options.update ?? (() => Effect.void);
    let page = options.firstPage ?? (yield* fetchWorkOsPage(options.apiKey));
    const all = [...page.users];
    yield* update(`Fetching users from WorkOS: ${all.length} so far...`);

    // Counted in pages rather than users: a short page would knock a
    // `users % N` check off its multiple and silence every later one.
    for (let pages = 1; page.after; pages++) {
      const cursor = page.after;
      page = yield* fetchWorkOsPage(options.apiKey, cursor);
      // A cursor that does not move would refetch the same page forever.
      if (page.after === cursor) {
        return yield* new MigrateError({
          message: `WorkOS returned the same pagination cursor twice (${cursor}).`,
        });
      }
      all.push(...page.users);
      yield* update(`Fetching users from WorkOS: ${all.length} so far...`);
      if (!isHuman && pages % USER_PROGRESS_EVERY_PAGES === 0) {
        yield* log.info(`Fetched ${all.length} users from WorkOS so far...`);
      }
    }

    return all;
  },
);

/**
 * Whether to spend one request per user on OAuth providers.
 *
 * Off unless asked for, both times. WorkOS has no bulk identities endpoint, so
 * this is the difference between ten requests and one per user — and nothing it
 * returns can be imported, because `POST /v1/users` has no external-accounts
 * field. It is a line in the coverage report, and a record kept in the file.
 *
 * Agent mode, `--json`, and `-y` get the flag's answer and no question: there
 * is nobody to ask, and `-y` takes the prompt's default, no, rather than
 * committing to one request per user unasked.
 */
export const resolveWithIdentities = Effect.fn("migrate.export.workos.resolveWithIdentities")(
  function* (options: WorkOsExportOptions, userCount: number) {
    if (options.withIdentities === undefined) {
      if (userCount === 0) return false;
      if (isAssumeYes()) return false;
      if (options.json || !(yield* Mode).isHuman) return false;
    }

    return yield* (yield* Prompts).confirm({
      message: `Also fetch each user's OAuth providers? That is ${userCount} extra request${userCount === 1 ? "" : "s"}, and the result is report-only — Clerk's import cannot take external accounts.`,
      default: false,
      answeredBy: {
        flag: "--with-identities",
        value: Option.fromNullishOr(options.withIdentities),
      },
    });
  },
);

/** Fetches one user's OAuth identities. */
export const fetchWorkOsIdentities = Effect.fn("migrate.export.workos.fetchIdentities")(function* (
  apiKey: string,
  userId: string,
) {
  // Retries run out as a RateLimitExceededError, which the fan-out counts as
  // one user not readable, like any other failed lookup.
  const body = (yield* getFromWorkOs(
    apiKey,
    new URL(`${API_BASE}/users/${encodeURIComponent(userId)}/identities`),
  ).pipe(
    Effect.catchTag("PlatformRequestError", (error) =>
      Effect.fail(
        apiFailure(
          error.status,
          `WorkOS returned ${error.status} listing identities for ${userId}: ${describeFailure(error.body)}`,
          DOCS_URL,
        ),
      ),
    ),
  )) as WorkOsIdentity[] | { data?: WorkOsIdentity[] };

  // The endpoint returns a bare array; the envelope is handled too so a future
  // move to WorkOS's usual `{ data }` shape does not read as "no providers".
  return Array.isArray(body) ? body : (body.data ?? []);
});

/**
 * Fetches identities for every user.
 *
 * A user missing from the returned map is one whose lookup **failed**, which is
 * not the same as one with no providers — so failures are counted and returned
 * separately rather than flattened into an empty list.
 *
 * A key WorkOS stops accepting partway is not a failed lookup: every later one
 * would fail the same way. It stops the fan-out and is the failure. A Ctrl-C
 * interrupts every queued lookup outright.
 */
export const fetchAllWorkOsIdentities = Effect.fn("migrate.export.workos.fetchAllIdentities")(
  function* (options: { apiKey: string; users: WorkOsUser[]; update?: Progress }) {
    const log = yield* Log;
    const { isHuman } = yield* Mode;
    const update = options.update ?? (() => Effect.void);
    const schedule = yield* makeApiScheduler(IDENTITY_CONCURRENCY, IDENTITY_RATE_PER_SECOND);
    const total = options.users.length;
    const identities = new Map<string, WorkOsIdentity[]>();
    let failed = 0;
    let done = 0;
    let fatal: UsageError | undefined;
    // Done with `fatal`: each user still queued then runs at once and
    // returns, rather than spending a paced slot first.
    const halt = yield* Deferred.make<void>();

    yield* Effect.forEach(
      options.users,
      (user) =>
        schedule(
          Effect.gen(function* () {
            if (fatal) return;
            const userId = String(user.id ?? "");
            // Counted, so the report's totals still add up.
            if (!userId) failed++;
            else {
              // A body that is not JSON dies as the parse; it is one failed
              // lookup too, not "no providers".
              const lookup = yield* Effect.result(
                fetchWorkOsIdentities(options.apiKey, userId).pipe(Effect.catchDefect(Effect.fail)),
              );
              if (lookup._tag === "Success") identities.set(userId, lookup.success);
              else if (lookup.failure instanceof UsageError) {
                fatal ??= lookup.failure;
                yield* Deferred.succeed(halt, undefined);
                return;
              } else failed++;
            }
            done++;
            yield* update(`Fetching OAuth providers: ${done}/${total}...`);
            if (!isHuman && done % IDENTITY_PROGRESS_EVERY === 0) {
              yield* log.info(`Fetched OAuth providers for ${done}/${total} users...`);
            }
          }),
          { stop: halt },
        ),
      { concurrency: "unbounded", discard: true },
    );

    if (fatal) return yield* fatal;
    return { identities, failed };
  },
);

/**
 * The OAuth provider breakdown, as its own block under the coverage table.
 *
 * Kept out of coverage on purpose: a coverage row means "N of the M users have
 * this field", and these rows do not. One user can hold two providers, so the
 * counts can sum past the user count, and "not readable" is not a property of
 * the user at all. Two kinds of row under one heading would make both harder
 * to read.
 */
export function buildIdentityReport(
  users: WorkOsUser[],
  identities: Map<string, WorkOsIdentity[]>,
  failed: number,
): ExportSection {
  const byProvider = new Map<string, number>();
  let none = 0;

  for (const user of users) {
    const found = identities.get(String(user.id ?? ""));
    // Absent means the lookup failed; `failed` already counts it.
    if (!found) continue;
    if (found.length === 0) {
      none++;
      continue;
    }
    for (const identity of found) {
      const provider = identity.provider ?? "unknown";
      byProvider.set(provider, (byProvider.get(provider) ?? 0) + 1);
    }
  }

  // Busiest provider first; alphabetical within a tie so two runs of the same
  // tenant print the same order.
  const entries = [...byProvider].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));

  const items = [
    ...entries.map(([label, count]) => ({ label, count })),
    { label: NO_PROVIDER_LABEL, count: none },
    ...(failed > 0 ? [{ label: NOT_READABLE_LABEL, count: failed }] : []),
  ];

  return {
    title: "OAuth providers",
    items,
    ...(failed > 0
      ? { note: "Those users have no `identities` field in the export, rather than an empty one." }
      : {}),
  };
}

/**
 * Keeps the fields the `workos` transformer maps from, plus `identities` when
 * they were fetched.
 *
 * A copy rather than the raw record: WorkOS also returns `locale`,
 * `profile_picture_url`, `last_sign_in_at`, and `updated_at`, which the import
 * does not carry. `identities` has no target field either and is
 * dropped at validation, so it rides along purely as a record for whoever runs
 * the migration.
 */
export function mapWorkOsUserToExport(
  user: WorkOsUser,
  identities?: WorkOsIdentity[],
): Record<string, unknown> {
  const exported: Record<string, unknown> = {};

  for (const field of [
    "id",
    "email",
    "first_name",
    "last_name",
    "external_id",
    "created_at",
  ] as const) {
    if (user[field]) exported[field] = user[field];
  }

  // Meaningful when false: dropping it would import an address WorkOS never
  // confirmed as a verified one.
  if (user.email_verified !== undefined) exported.email_verified = user.email_verified;

  const metadata = user.metadata;
  if (metadata && typeof metadata === "object" && Object.keys(metadata).length > 0) {
    exported.metadata = metadata;
  }

  if (identities && identities.length > 0) exported.identities = identities;

  return exported;
}

export type WorkOsExportResult = {
  users: Record<string, unknown>[];
  coverage: { label: string; count: number }[];
};

export function buildWorkOsExport(
  users: WorkOsUser[],
  record: (line: UserLine) => void = () => {},
  identities?: Map<string, WorkOsIdentity[]>,
): WorkOsExportResult {
  const exported: Record<string, unknown>[] = [];
  const counts = { email: 0, firstName: 0, lastName: 0, metadata: 0 };

  for (const user of users) {
    const userId = String(user.id ?? "");
    try {
      const mapped = mapWorkOsUserToExport(user, identities?.get(userId));
      exported.push(mapped);

      if (mapped.email) counts.email++;
      if (mapped.first_name) counts.firstName++;
      if (mapped.last_name) counts.lastName++;
      if (mapped.metadata) counts.metadata++;

      record({ sourceId: userId, status: "exported" });
    } catch (error) {
      record({ sourceId: userId, status: "skipped", error: (error as Error).message });
    }
  }

  return {
    users: exported,
    coverage: [
      { label: "have an email address", count: counts.email },
      { label: "have a first name", count: counts.firstName },
      { label: "have a last name", count: counts.lastName },
      { label: "have metadata", count: counts.metadata },
      // Always present, always zero. WorkOS returns no digest for anyone, and
      // seeing that before the import is the whole reason the row is here.
      { label: "have a password (WorkOS returns none)", count: 0 },
    ],
  };
}

export const exportWorkOsProgram = Effect.fn("migrate.export.workos")(function* (
  options: WorkOsExportOptions,
) {
  const log = yield* Log;
  const output = yield* Output;
  const resolved = yield* resolveWorkOsApiKey(options);

  return yield* output.withGutter(
    "Exporting users from WorkOS",
    Effect.gen(function* () {
      if (!options.json) yield* printTarget({ platform: "workos" });
      // Only WorkOS can say whether the key is live, for the right environment,
      // and not revoked — so a rejected key is asked for again here. The page it
      // fetches is kept and reused, so proving the key costs no extra request.
      const { value: firstPage, input: apiKey } = yield* withInputRetry(
        resolved,
        promptWorkOsApiKey,
        (candidate) =>
          output.withSpinner("Authenticating with WorkOS...", fetchWorkOsPage(candidate)),
        options,
      );

      const users = yield* output.withUpdatingSpinner("Fetching users from WorkOS...", (update) =>
        fetchAllWorkOsUsers({ apiKey, firstPage, update }),
      );

      const providers = (yield* resolveWithIdentities(options, users.length))
        ? yield* output.withUpdatingSpinner("Fetching OAuth providers...", (update) =>
            fetchAllWorkOsIdentities({ apiKey, users, update }),
          )
        : undefined;

      const run = yield* startExportRun(options, { platform: "workos" });
      const lines: UserLine[] = [];
      const { users: exported, coverage } = buildWorkOsExport(
        users,
        (line) => lines.push(line),
        providers?.identities,
      );
      for (const line of lines) yield* run.append(line);
      const finished = yield* finishExport({
        run,
        options,
        users: exported,
        coverage,
        sections: providers
          ? [buildIdentityReport(users, providers.identities, providers.failed)]
          : [],
      });

      if (exported.length > 0) {
        yield* log.warn(
          "WorkOS's API does not return password hashes or TOTP secrets. Imported users who signed in with a password must reset it on their first Clerk sign-in, and anyone using an authenticator app has to re-enrol. SSO and social users don't need a reset, but set up those providers in Clerk first: social accounts link by verified email, and SSO needs an enterprise connection.",
        );
        yield* log.info(dim(`See ${DOCS_URL}`));
      }
      return finished;
    }),
  );
});

export async function exportWorkOs(options: WorkOsExportOptions): Promise<void> {
  await runExport(exportWorkOsProgram(options));
}
