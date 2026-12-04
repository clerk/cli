/**
 * `clerk migrate export auth0` — pull users out of an Auth0 tenant.
 *
 * Ported from the standalone migration-tool's `src/export/auth0.ts`, but
 * **without the `auth0` SDK**. The SDK is 28 MB across five transitive
 * dependencies — including a bundled legacy copy of itself — to make two REST
 * calls, and it does its own HTTP, so nothing it sends would appear under
 * `--verbose`. `.claude/rules/debug-logging.md` requires library HTTP to go
 * through `ClerkHttpClient`; two direct calls satisfy that and ship nothing
 * extra inside the compiled binary.
 *
 * **Passwords do not come out of the Management API.** Auth0 exports password
 * hashes only via a support request, and the API gives no way to count who has
 * one. A warning after the export says so rather than leaving it to be
 * discovered when nobody can sign in.
 */

import { Effect, Option } from "effect";
import { FetchHttpClient, HttpClientRequest } from "effect/http";
import { MigrateError, UsageError } from "../../../lib/errors.ts";
import { optionalEnv } from "../../../lib/environment.ts";
import { Log } from "../../../lib/log.ts";
import { Mode } from "../../../lib/mode.ts";
import { Prompts } from "../../../lib/prompts.ts";
import { Output } from "../../../lib/ui.ts";
import { dim } from "../../../startup/color.ts";
import { isAssumeYes } from "../lib/assume-yes.ts";
import { apiFailure, isCredentialStatus, withInputRetry } from "../lib/input-retry.ts";
import type { UserLine } from "../lib/run-store.ts";
import { printTarget } from "../lib/target.ts";
import { splitName } from "../sources/shared.ts";
import {
  type ExportCommonOptions,
  finishExport,
  platformJsonRequest,
  platformRequest,
  retryPlatform429,
  runExport,
  startExportRun,
} from "./shared.ts";

const PAGE_SIZE = 100;

/**
 * Auth0 caps offset pagination on `GET /api/v2/users` at 1000 records.
 * Past that the tenant needs a bulk export job, so the run says so instead of
 * quietly returning the first thousand as though that were everyone.
 */
const AUTH0_PAGINATION_CEILING = 1000;

const DOCS_URL = "https://clerk.com/docs/guides/development/migrating/auth0";

export type Auth0ExportOptions = ExportCommonOptions & {
  domain?: string;
  clientId?: string;
  clientSecret?: string;
};

export type Auth0Credentials = {
  domain: string;
  clientId: string;
  clientSecret: string;
};

/** Strips a scheme and trailing slash, so both forms of `--domain` work. */
export function normalizeAuth0Domain(domain: string): string {
  return domain
    .trim()
    .replace(/^https?:\/\//, "")
    .replace(/\/+$/, "");
}

/**
 * True for a bare host name. The client secret goes to this host, so userinfo
 * (`tenant.auth0.com@elsewhere`), a port, a path, or a query is refused rather
 * than letting URL parsing pick a different host.
 */
export function isAuth0Domain(domain: string): boolean {
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(normalizeAuth0Domain(domain));
}

/** The Management API answers only on the tenant's own domain, not a custom one. */
const AUTH0_HOST = "the tenant's *.auth0.com domain, not a custom domain";

const DOMAIN_HINT = `Pass just the host name of ${AUTH0_HOST}, e.g. my-tenant.us.auth0.com.`;

/**
 * Sends a request without following redirects. A followed 307/308 would resend
 * the client secret (or the bearer token) to wherever it points; unfollowed, a
 * 3xx is just a failed response.
 */
export const withoutRedirects = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.provideService(effect, FetchHttpClient.RequestInit, { redirect: "manual" });

/**
 * Resolves the tenant credentials: flags, then environment, then a prompt.
 *
 * Fails with a `UsageError` in agent mode when anything is still missing,
 * naming each absent flag rather than failing on the first one.
 */
export const resolveAuth0Credentials = Effect.fn("migrate.export.auth0.resolveCredentials")(
  function* (options: Auth0ExportOptions) {
    // Trimmed before the fallback: a blank flag must not hide a set variable,
    // and a blank variable counts as unset, so it is asked for.
    const pick = (flag: string | undefined, variable: Option.Option<string>) =>
      flag?.trim() || Option.getOrUndefined(variable)?.trim() || undefined;
    const resolved = {
      domain: pick(options.domain, yield* optionalEnv("AUTH0_DOMAIN")),
      clientId: pick(options.clientId, yield* optionalEnv("AUTH0_CLIENT_ID")),
      clientSecret: pick(options.clientSecret, yield* optionalEnv("AUTH0_CLIENT_SECRET")),
    };

    if (resolved.domain && !isAuth0Domain(resolved.domain)) {
      return yield* new UsageError({
        message: `"${resolved.domain}" is not an Auth0 domain. ${DOMAIN_HINT}`,
        docsUrl: DOCS_URL,
      });
    }

    const missing = (
      [
        ["domain", "--domain", "AUTH0_DOMAIN"],
        ["clientId", "--client-id", "AUTH0_CLIENT_ID"],
        ["clientSecret", "--client-secret", "AUTH0_CLIENT_SECRET"],
      ] as const
    ).filter(([key]) => !resolved[key]);

    if (missing.length === 0) {
      return {
        domain: normalizeAuth0Domain(resolved.domain as string),
        clientId: resolved.clientId as string,
        clientSecret: resolved.clientSecret as string,
      };
    }

    // `-y` is "do not prompt", as for the other exports.
    if (options.json || isAssumeYes() || !(yield* Mode).isHuman) {
      return yield* new UsageError({
        message:
          `\`clerk migrate export auth0\` needs credentials for a machine-to-machine application and cannot prompt here.\n` +
          `Missing: ${missing.map(([, flag, variable]) => `${flag} (or ${variable})`).join(", ")}.`,
        docsUrl: DOCS_URL,
        examples: [
          {
            command:
              "clerk migrate export auth0 --domain my-tenant.us.auth0.com --client-id … --client-secret …",
            description: "Export with explicit credentials",
          },
        ],
      });
    }

    yield* (yield* Log).info(
      "Auth0 needs a machine-to-machine application with the `read:users` scope. Create one under Applications → APIs → Auth0 Management API → Machine to Machine Applications.",
    );

    return yield* promptAuth0Credentials(resolved);
  },
);

/**
 * Asks for whichever of the three are still missing.
 *
 * Called with nothing known after Auth0 has rejected a set: its error names no
 * field, and the operator may have mistyped any of them — so all three are
 * asked again rather than guessing which one to keep.
 */
export const promptAuth0Credentials = Effect.fn("migrate.export.auth0.promptCredentials")(
  function* (known: Partial<Auth0Credentials> = {}) {
    const prompts = yield* Prompts;
    // What is known came from a flag or its variable, already checked, and
    // answers its prompt.
    const domain = yield* prompts.text({
      message: "Auth0 tenant domain (e.g. my-tenant.us.auth0.com)",
      validate: (value) => {
        if (!value?.trim()) return "A domain is required";
        return isAuth0Domain(value) ? undefined : DOMAIN_HINT;
      },
      answeredBy: { flag: "--domain", value: Option.fromNullishOr(known.domain) },
    });
    const clientId = yield* prompts.text({
      message: "Machine-to-machine client ID",
      validate: (value) => (value?.trim() ? undefined : "A client ID is required"),
      answeredBy: { flag: "--client-id", value: Option.fromNullishOr(known.clientId) },
    });
    const clientSecret = yield* prompts.password({
      message: "Machine-to-machine client secret",
      validate: (value) => (value?.trim() ? undefined : "A client secret is required"),
      answeredBy: { flag: "--client-secret", value: Option.fromNullishOr(known.clientSecret) },
    });

    return {
      domain: normalizeAuth0Domain(domain),
      clientId: clientId.trim(),
      clientSecret: clientSecret.trim(),
    };
  },
);

/** A JSON object body, or an empty one for anything else (as `.json().catch(() => ({}))`). */
const objectBody = (body: unknown): Record<string, unknown> =>
  body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};

/** Exchanges the client credentials for a Management API access token. */
export const fetchAuth0Token = Effect.fn("migrate.export.auth0.fetchToken")(function* (
  credentials: Auth0Credentials,
) {
  const url = new URL(`https://${credentials.domain}/oauth/token`);
  const request = HttpClientRequest.post(url.toString()).pipe(
    HttpClientRequest.bodyText(
      JSON.stringify({
        grant_type: "client_credentials",
        client_id: credentials.clientId,
        client_secret: credentials.clientSecret,
        audience: `https://${credentials.domain}/api/v2/`,
      }),
      "application/json",
    ),
  );

  const { status, ok, parsed } = yield* platformRequest("auth0", request).pipe(
    withoutRedirects,
    Effect.map((parsed) => ({ status: 200, ok: true, parsed })),
    Effect.catchTag("PlatformRequestError", (error) =>
      Effect.succeed({
        status: error.status,
        ok: false,
        parsed: (() => {
          try {
            return JSON.parse(error.body) as unknown;
          } catch {
            return {};
          }
        })(),
      }),
    ),
  );
  const body = objectBody(parsed) as {
    access_token?: string;
    scope?: string;
    error_description?: string;
    error?: string;
  };

  const detail = body.error_description ?? body.error ?? "no access token returned";
  if (!ok && !isCredentialStatus(status)) {
    return yield* apiFailure(
      status,
      `Auth0 did not issue a token (${status}): ${detail}. Try again shortly.`,
      DOCS_URL,
    );
  }
  if (!body.access_token) {
    return yield* new UsageError({
      message:
        `Auth0 rejected the credentials (${status}): ${detail}\n` +
        `Check the domain (${AUTH0_HOST}), client ID and secret, and that the application is authorized for the Management API with the \`read:users\` scope.`,
      docsUrl: DOCS_URL,
    });
  }
  // Auth0 issues a token without the scope, and only the user listing then
  // refuses it, outside the credential retry. The token lists what it was
  // granted, so a missing scope is refused here, where it can be asked again.
  // A response without `scope` is left to the listing.
  if (body.scope !== undefined && !body.scope.split(" ").includes("read:users")) {
    return yield* new UsageError({
      message:
        "Auth0 issued a token without the `read:users` scope. Grant it to the application under Applications → APIs → Auth0 Management API → Machine to Machine Applications.",
      docsUrl: DOCS_URL,
    });
  }

  return body.access_token;
});

type Auth0User = Record<string, unknown> & { user_id?: string };

/**
 * One page of users from the Management API, backing off on a 429 as
 * `export clerk` does.
 */
const fetchAuth0Page = Effect.fn("migrate.export.auth0.fetchPage")(function* (
  credentials: Auth0Credentials,
  token: string,
  page: number,
) {
  const url = new URL(`https://${credentials.domain}/api/v2/users`);
  url.searchParams.set("page", String(page));
  url.searchParams.set("per_page", String(PAGE_SIZE));
  url.searchParams.set("include_totals", "true");
  // A stable order, so a sign-up mid-export shifts a page rather than
  // repeating one user and skipping another.
  url.searchParams.set("sort", "created_at:1");

  const request = HttpClientRequest.get(url.toString()).pipe(
    HttpClientRequest.setHeaders({ Authorization: `Bearer ${token}`, Accept: "application/json" }),
  );

  // A 429 stays a `PlatformRequestError` so `retryPlatform429` backs off,
  // honouring Retry-After.
  const parsed = yield* retryPlatform429(
    platformJsonRequest("auth0", request).pipe(withoutRedirects),
  ).pipe(
    Effect.catchTag("PlatformRequestError", (error) =>
      Effect.fail(
        apiFailure(
          error.status,
          `Auth0 returned ${error.status} listing users: ${error.body}`,
          DOCS_URL,
        ),
      ),
    ),
    Effect.catchTag("RateLimitExceededError", (error) =>
      Effect.fail(
        new MigrateError({
          message:
            `Auth0 kept rate-limiting the Management API (429, ${error.attempts} retries). Nothing was exported. ` +
            "Try again shortly; a free or development tenant allows only a few requests a second.",
          docsUrl: DOCS_URL,
        }),
      ),
    ),
  );

  const body = parsed as { users?: Auth0User[]; total?: number };
  return { users: body.users ?? [], total: body.total ?? 0 };
});

/**
 * Pages through the tenant's users.
 *
 * Stops at Auth0's 1000-record ceiling with a warning naming the bulk export
 * job — silently truncating would read as "that is everyone" — and says so
 * too when fewer users come back than Auth0 counted.
 */
export const fetchAllAuth0Users = Effect.fn("migrate.export.auth0.fetchAllUsers")(
  function* (options: {
    credentials: Auth0Credentials;
    token: string;
    /** Replaces the spinner's message. */
    update?: (message: string) => Effect.Effect<void>;
  }) {
    const log = yield* Log;
    const all: Auth0User[] = [];
    const seen = new Set<string>();
    let total = 0;

    for (let page = 0; ; page++) {
      const result = yield* fetchAuth0Page(options.credentials, options.token, page);
      total = result.total;
      for (const user of result.users) {
        // A user a shifted page repeats would reach the import twice.
        if (typeof user.user_id === "string") {
          if (seen.has(user.user_id)) continue;
          seen.add(user.user_id);
        }
        all.push(user);
      }
      if (options.update)
        yield* options.update(`Fetching users from Auth0: ${all.length} so far...`);

      // A short or empty page is the last one Auth0 has.
      if (result.users.length < PAGE_SIZE) break;
      // Complete under the ceiling. At it, Auth0 counts no higher, so 1000 of
      // 1000 cannot be told apart from 1000 of 50,000.
      if (total > 0 && total < AUTH0_PAGINATION_CEILING && all.length >= total) break;

      // The next page would start at the offset this endpoint won't serve.
      if ((page + 1) * PAGE_SIZE >= AUTH0_PAGINATION_CEILING) {
        yield* log.warn(
          `Auth0 only pages through the first ${AUTH0_PAGINATION_CEILING} users on this endpoint` +
            (total > AUTH0_PAGINATION_CEILING
              ? `, and this tenant reports ${total}`
              : `, and counts no higher, so there may be more`) +
            ". Exported what is reachable; use Auth0's bulk user export job for the rest.",
        );
        return { users: all, truncated: true };
      }
    }

    // Short of what Auth0 counted: some users were never returned.
    if (total > 0 && all.length < Math.min(total, AUTH0_PAGINATION_CEILING)) {
      yield* log.warn(
        `Auth0 reported ${total} users but returned ${all.length}. Exported what was returned; use Auth0's bulk user export job for the rest.`,
      );
      return { users: all, truncated: true };
    }
    return { users: all, truncated: false };
  },
);

/**
 * Keeps the fields the `auth0` transformer maps from.
 *
 * Deliberately a copy rather than the raw record: an Auth0 user carries
 * identities, session counts, and tenant internals that would bloat the export
 * and mean nothing to the import.
 */
export function mapAuth0UserToExport(user: Auth0User): Record<string, unknown> {
  const exported: Record<string, unknown> = {};

  for (const field of [
    "user_id",
    "email",
    "username",
    "name",
    "given_name",
    "family_name",
    "phone_number",
    "created_at",
  ] as const) {
    if (user[field]) exported[field] = user[field];
  }

  // Verification flags are meaningful when false, so they are copied on
  // presence rather than on truthiness.
  for (const field of ["email_verified", "phone_verified"] as const) {
    if (user[field] !== undefined) exported[field] = user[field];
  }

  // Only when true: every unblocked user would otherwise carry a `false`.
  if (user.blocked === true) exported.blocked = true;

  for (const field of ["user_metadata", "app_metadata"] as const) {
    const value = user[field];
    if (value && typeof value === "object" && Object.keys(value).length > 0) {
      exported[field] = value;
    }
  }

  return exported;
}

export type Auth0ExportResult = {
  users: Record<string, unknown>[];
  coverage: { label: string; count: number }[];
};

export function buildAuth0Export(
  users: Auth0User[],
  record: (line: UserLine) => void = () => {},
): Auth0ExportResult {
  const exported: Record<string, unknown>[] = [];
  const counts = { email: 0, username: 0, firstName: 0, lastName: 0, phone: 0 };

  for (const user of users) {
    const userId = String(user.user_id ?? "");
    try {
      const mapped = mapAuth0UserToExport(user);
      exported.push(mapped);

      if (mapped.email) counts.email++;
      if (mapped.username) counts.username++;
      // As the import reads them: given_name/family_name, else `name` split.
      // The email goes along so splitName drops a `name` that is just it.
      const names: Record<string, unknown> = {
        email: mapped.email,
        firstName: mapped.given_name,
        lastName: mapped.family_name,
      };
      if (!names.firstName && !names.lastName)
        splitName(Object.assign(names, { name: mapped.name }));
      if (names.firstName) counts.firstName++;
      if (names.lastName) counts.lastName++;
      if (mapped.phone_number) counts.phone++;

      record({ sourceId: userId, status: "exported" });
    } catch (error) {
      record({ sourceId: userId, status: "skipped", error: (error as Error).message });
    }
  }

  return {
    users: exported,
    coverage: [
      { label: "have an email address", count: counts.email },
      { label: "have a phone number", count: counts.phone },
      { label: "have a username", count: counts.username },
      { label: "have a first name", count: counts.firstName },
      { label: "have a last name", count: counts.lastName },
    ],
  };
}

export const exportAuth0Program = Effect.fn("migrate.export.auth0")(function* (
  options: Auth0ExportOptions,
) {
  const log = yield* Log;
  const output = yield* Output;
  const resolved = yield* resolveAuth0Credentials(options);

  return yield* output.withGutter(
    "Exporting users from Auth0",
    Effect.gen(function* () {
      if (!options.json) yield* printTarget({ platform: "auth0" });
      // Only Auth0 can say whether these three go together, and whether the
      // application carries the `read:users` scope, so a rejected set is asked
      // for again here.
      const { value: token, input: credentials } = yield* withInputRetry(
        resolved,
        promptAuth0Credentials(),
        (candidate) =>
          Effect.gen(function* () {
            yield* log.info(`Exporting from ${candidate.domain}.`);
            return yield* output.withSpinner(
              "Authenticating with Auth0...",
              fetchAuth0Token(candidate),
            );
          }),
        options,
      );

      const { users, truncated } = yield* output.withUpdatingSpinner(
        "Fetching users from Auth0...",
        (update) => fetchAllAuth0Users({ credentials, token, update }),
      );

      const run = yield* startExportRun(options, { platform: "auth0" });
      const lines: UserLine[] = [];
      const { users: exported, coverage } = buildAuth0Export(users, (line) => lines.push(line));
      for (const line of lines) yield* run.append(line);
      const finished = yield* finishExport({ run, options, users: exported, coverage, truncated });

      if (exported.length > 0) {
        yield* log.warn(
          "Auth0's Management API does not return password hashes. Request a password hash export from Auth0 support and add a `passwordHash` field to each user before importing, or migrate without passwords.",
        );
        yield* log.info(dim(`See ${DOCS_URL}`));
      }
      return finished;
    }),
  );
});

export async function exportAuth0(options: Auth0ExportOptions): Promise<void> {
  await runExport(exportAuth0Program(options));
}
