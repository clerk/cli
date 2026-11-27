/**
 * `clerk migrate export firebase` — pull users out of Firebase Authentication.
 *
 * Ported from the standalone migration-tool's `src/export/firebase.ts`, but
 * **without `firebase-admin`**.
 *
 * The spike the ticket asked for was run first, and it passed: a
 * `bun build --compile` binary imports `firebase-admin`, initializes it, and
 * completes `listUsers` against Identity Toolkit. The known Firestore-under-
 * compile bug does not reach the Auth Admin surface.
 *
 * The SDK was still not adopted, on the second measurement: it is **74 MB
 * across 158 packages**, including `@google-cloud/firestore` and
 * `@google-cloud/storage`, neither of which this command touches. The compiled
 * `clerk` binary is ~65 MB today, so that roughly doubles the artifact every
 * user downloads — to serve one subcommand.
 *
 * What the SDK actually does here is two REST calls and an RS256 JWT, and Bun's
 * Web Crypto signs RS256 with no dependency at all (verified compiled). So this
 * adds **zero** packages, and its HTTP goes through `ClerkHttpClient`, so a
 * `--verbose` run shows the requests — which an SDK doing its own fetch would
 * not.
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { Effect, FileSystem, Option } from "effect";
import { HttpClientRequest } from "effect/http";
import { optionalEnv } from "../../../lib/environment.ts";
import { MigrateError, UsageError } from "../../../lib/errors.ts";
import { Log } from "../../../lib/log.ts";
import { Mode } from "../../../lib/mode.ts";
import { Prompts } from "../../../lib/prompts.ts";
import { Output } from "../../../lib/ui.ts";
import { bold, dim } from "../../../startup/color.ts";
import { ERROR_CODE } from "../../../startup/errors.ts";
import { isAssumeYes } from "../lib/assume-yes.ts";
import { firebaseHashConfigProblem } from "../lib/firebase-hash.ts";
import { apiFailure, isCredentialStatus, withInputRetry } from "../lib/input-retry.ts";
import type { UserLine } from "../lib/run-store.ts";
import { printTarget } from "../lib/target.ts";
import type { FirebaseHashConfig } from "../types.ts";
import {
  type ExportCommonOptions,
  exportCwd,
  finishExport,
  platformJsonRequest,
  platformRequest,
  PlatformRequestError,
  runExport,
  startExportRun,
} from "./shared.ts";

/** Identity Toolkit's maximum for `accounts:batchGet`. */
const PAGE_SIZE = 1000;

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const SCOPES = [
  "https://www.googleapis.com/auth/cloud-platform",
  "https://www.googleapis.com/auth/firebase",
].join(" ");

const DOCS_URL = "https://clerk.com/docs/guides/development/migrating/firebase";

/** Firebase's own variable for its local Auth emulator. */
const EMULATOR_ENV = "FIREBASE_AUTH_EMULATOR_HOST";

export type FirebaseExportOptions = ExportCommonOptions & {
  serviceAccount?: string;
};

export type ServiceAccount = {
  project_id: string;
  client_email: string;
  private_key: string;
};

/** Why a key could not be loaded: a usage error, or a missing or unparseable file. */
type LoadFailure = UsageError | MigrateError;

/**
 * Validates already-parsed JSON as a service-account key.
 *
 * Every failure names the field, because the usual causes are downloading the
 * wrong JSON from the console (a web app config rather than a service account)
 * or pasting a key with its newlines mangled.
 *
 * @param label how to refer to the source in an error — a file name, or
 *   "the pasted key" when it came from the prompt.
 * @returns The key, or the usage error explaining why it is not one.
 */
function validateServiceAccount(parsed: unknown, label: string): ServiceAccount | UsageError {
  const invalid = (problem: string) =>
    new UsageError({
      message: `${label} is not a usable service account key: ${problem}`,
      docsUrl: DOCS_URL,
    });
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return invalid("it is not a JSON object");
  }
  const account = parsed as Partial<ServiceAccount> & { type?: string };

  if (account.type && account.type !== "service_account") {
    return invalid(
      `its "type" is "${account.type}", not "service_account". Download a private key from ` +
        "Project settings → Service accounts → Generate new private key.",
    );
  }
  for (const field of ["project_id", "client_email", "private_key"] as const) {
    if (typeof account[field] !== "string" || account[field].length === 0) {
      return invalid(`"${field}" is missing`);
    }
  }
  if (!account.private_key?.includes("PRIVATE KEY")) {
    return invalid(
      '"private_key" does not look like a PEM key — check its newlines survived copying',
    );
  }

  return account as ServiceAccount;
}

/** Parses and validates a key's JSON text, naming the source as `label` in any error. */
function parseServiceAccount(
  text: string,
  label: string,
  invalidJson: string,
): ServiceAccount | LoadFailure {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return new MigrateError({
      message: `${invalidJson} is not valid JSON: ${(error as Error).message}`,
      code: ERROR_CODE.INVALID_JSON,
      docsUrl: DOCS_URL,
    });
  }
  return validateServiceAccount(parsed, label);
}

/** The pasted key, parsed and validated; never touches the disk. */
function parsePastedServiceAccount(trimmed: string): ServiceAccount | LoadFailure {
  return parseServiceAccount(trimmed, "The pasted key", "The pasted key");
}

const isLoadFailure = (value: ServiceAccount | LoadFailure): value is LoadFailure =>
  value instanceof UsageError || value instanceof MigrateError;

/** Reads and validates a service-account key file, resolved against `cwd`. */
export const readServiceAccount = Effect.fn("migrate.export.firebase.readServiceAccount")(
  function* (file: string, cwd: string = process.cwd()) {
    const fs = yield* FileSystem.FileSystem;
    const resolved = path.resolve(cwd, file);

    if (!(yield* fs.exists(resolved).pipe(Effect.orElseSucceed(() => false)))) {
      return yield* new MigrateError({
        message: `No service account file at ${resolved}.`,
        code: ERROR_CODE.FILE_NOT_FOUND,
        docsUrl: DOCS_URL,
      });
    }

    const text = yield* fs.readFileString(resolved).pipe(
      Effect.mapError(
        (error) =>
          new MigrateError({
            message: `${file} is not valid JSON: ${readFailure(error)}`,
            code: ERROR_CODE.INVALID_JSON,
            docsUrl: DOCS_URL,
          }),
      ),
    );

    const loaded = parseServiceAccount(text, file, file);
    if (isLoadFailure(loaded)) return yield* loaded;
    return loaded;
  },
);

/**
 * {@link loadServiceAccount} for the prompt's validator, which runs as the user
 * answers and so leaves no room for an effect: a path is read straight from the
 * disk, so a missing or unusable file is caught before the answer is taken.
 */
function loadServiceAccountNow(source: string, cwd: string): ServiceAccount | LoadFailure {
  const trimmed = source.trim();
  if (trimmed.startsWith("{")) return parsePastedServiceAccount(trimmed);

  const resolved = path.resolve(cwd, trimmed);
  if (!existsSync(resolved)) {
    return new MigrateError({
      message: `No service account file at ${resolved}.`,
      code: ERROR_CODE.FILE_NOT_FOUND,
      docsUrl: DOCS_URL,
    });
  }
  let text: string;
  try {
    text = readFileSync(resolved, "utf-8");
  } catch (error) {
    return new MigrateError({
      message: `${trimmed} is not valid JSON: ${(error as Error).message}`,
      code: ERROR_CODE.INVALID_JSON,
      docsUrl: DOCS_URL,
    });
  }
  return parseServiceAccount(text, trimmed, trimmed);
}

/** A failed read's own message, as `fs` words it. */
function readFailure(error: { message: string; cause?: unknown }): string {
  return error.cause instanceof Error ? error.cause.message : error.message;
}

/**
 * Accepts what the prompt accepts: a path to the downloaded key file, or the
 * key's JSON pasted in whole. Console downloads land as a file, but a key
 * pasted at the prompt from a password manager never touches disk.
 */
export const loadServiceAccount = Effect.fn("migrate.export.firebase.loadServiceAccount")(
  function* (source: string, cwd: string = process.cwd()) {
    const trimmed = source.trim();
    if (!trimmed.startsWith("{")) return yield* readServiceAccount(trimmed, cwd);

    const loaded = parsePastedServiceAccount(trimmed);
    if (isLoadFailure(loaded)) return yield* loaded;
    return loaded;
  },
);

/**
 * Resolves the key: the flag, then a prompt — the shape `export supabase` uses
 * for its connection string. Prompted as a password: the JSON carries a private
 * key, and a path typed blind is short enough to survive being masked.
 */
const resolveServiceAccount = Effect.fn("migrate.export.firebase.resolveServiceAccount")(function* (
  options: FirebaseExportOptions,
) {
  const cwd = exportCwd(options);
  if (options.serviceAccount) return yield* loadServiceAccount(options.serviceAccount, cwd);

  // `-y` is "do not prompt", as for the other exports.
  if (options.json || isAssumeYes() || !(yield* Mode).isHuman) {
    return yield* new UsageError({
      message:
        "`clerk migrate export firebase` needs a service account key and cannot prompt here. " +
        "Pass --service-account with the path to the key file.",
      docsUrl: DOCS_URL,
      examples: [
        {
          command: "clerk migrate export firebase --service-account ./service-account.json",
          description: "Export using a downloaded service account key",
        },
      ],
    });
  }

  yield* (yield* Log).info(
    dim("Firebase console → Project settings → Service accounts → Generate new private key."),
  );

  return yield* promptServiceAccount(cwd);
});

/**
 * Asks for the key, masked.
 *
 * Masked because the JSON carries a private key, and a path typed blind is
 * short enough to survive it. The answer is loaded as it is typed, so a file
 * that is missing or not a key is reported before the answer is taken. What the
 * file cannot tell us — whether Google still accepts the key — is left to the
 * token exchange, which is why this is separate from
 * {@link resolveServiceAccount}: a revoked key has to be asked for again after
 * that call fails, not before it is made.
 */
const promptServiceAccount = Effect.fn("migrate.export.firebase.promptServiceAccount")(function* (
  cwd: string,
) {
  const answer = yield* (yield* Prompts).password({
    message: "Path to the service account key file, or paste the key JSON",
    validate: (value) => {
      const loaded = loadServiceAccountNow(value ?? "", cwd);
      return isLoadFailure(loaded) ? loaded.message : undefined;
    },
  });

  return yield* loadServiceAccount(answer, cwd);
});

function base64Url(input: string | Uint8Array): string {
  const binary =
    typeof input === "string" ? input : String.fromCharCode(...(input as unknown as number[]));
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Imports the PEM private key for RS256 signing. */
const importPrivateKey = Effect.fn("migrate.export.firebase.importPrivateKey")(function* (
  pem: string,
) {
  const body = pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const der = yield* Effect.try({
    try: () => Uint8Array.from(atob(body), (character) => character.charCodeAt(0)),
    catch: () =>
      new UsageError({
        message: "The service account's private_key is not valid base64.",
        docsUrl: DOCS_URL,
      }),
  });

  return yield* Effect.tryPromise({
    try: async () =>
      crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, [
        "sign",
      ]),
    catch: (error) =>
      new UsageError({
        message: `The service account's private_key could not be read: ${(error as Error).message}`,
        docsUrl: DOCS_URL,
      }),
  });
});

/**
 * Signs the assertion Google exchanges for an access token.
 *
 * @param now - Seconds since the epoch; injectable so tests are not clock-bound.
 */
export const signServiceAccountJwt = Effect.fn("migrate.export.firebase.signServiceAccountJwt")(
  function* (account: ServiceAccount, now: number = Math.floor(Date.now() / 1000)) {
    const key = yield* importPrivateKey(account.private_key);
    const claims = {
      iss: account.client_email,
      scope: SCOPES,
      aud: TOKEN_URL,
      iat: now,
      exp: now + 3600,
    };
    const body = `${base64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${base64Url(JSON.stringify(claims))}`;

    const signature = yield* Effect.promise(async () =>
      crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(body)),
    );

    return `${body}.${base64Url(new Uint8Array(signature))}`;
  },
);

/** The emulator's host, when `FIREBASE_AUTH_EMULATOR_HOST` names one. */
const emulatorHost = optionalEnv(EMULATOR_ENV).pipe(
  Effect.map((value) => Option.getOrUndefined(Option.filter(value, (host) => host !== ""))),
);

type TokenBody = { access_token?: string; error_description?: string; error?: string };

/** A token endpoint's body as JSON, or `{}` when it is not. */
function tokenBody(body: unknown): TokenBody {
  if (typeof body === "string") {
    try {
      const parsed: unknown = JSON.parse(body);
      return typeof parsed === "object" && parsed !== null ? (parsed as TokenBody) : {};
    } catch {
      return {};
    }
  }
  return typeof body === "object" && body !== null ? (body as TokenBody) : {};
}

/**
 * Exchanges the signed assertion for an Identity Toolkit access token.
 *
 * Against the emulator there is nothing to exchange with — Google's token
 * endpoint is not part of it — so the run uses the `owner` bearer the emulator
 * accepts, matching what `firebase-admin` does.
 */
export const fetchAccessToken = Effect.fn("migrate.export.firebase.fetchAccessToken")(function* (
  account: ServiceAccount,
) {
  if (yield* emulatorHost) return "owner";

  const assertion = yield* signServiceAccountJwt(account);

  const answer = yield* platformRequest(
    "firebase",
    HttpClientRequest.post(TOKEN_URL).pipe(
      HttpClientRequest.bodyUrlParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion,
      }),
    ),
  ).pipe(
    Effect.map((body) => ({ status: 200, ok: true, body: tokenBody(body) })),
    Effect.catchIf(
      (error): error is PlatformRequestError => error instanceof PlatformRequestError,
      (error) => Effect.succeed({ status: error.status, ok: false, body: tokenBody(error.body) }),
    ),
  );

  const { status, body } = answer;
  const detail = body.error_description ?? body.error ?? "no access token returned";
  if (!answer.ok && !isCredentialStatus(status)) {
    return yield* apiFailure(
      status,
      `Google did not issue a token (${status}): ${detail}. Try again shortly.`,
      DOCS_URL,
    );
  }
  if (!answer.ok || !body.access_token) {
    return yield* new UsageError({
      message:
        `Google rejected the service account (${status}): ${detail}\n` +
        "Check the key has not been revoked or deleted, in the Google Cloud console under IAM → Service accounts.",
      docsUrl: DOCS_URL,
    });
  }

  return body.access_token;
});

/**
 * Base URL for Identity Toolkit.
 *
 * Honours `FIREBASE_AUTH_EMULATOR_HOST`, the variable Firebase's own tooling
 * uses, so this works against the local emulator as well as production.
 */
const identityToolkitBase = emulatorHost.pipe(
  Effect.map((emulator) =>
    emulator
      ? `http://${emulator}/identitytoolkit.googleapis.com`
      : "https://identitytoolkit.googleapis.com",
  ),
);

export type FirebaseUser = Record<string, unknown> & { localId?: string };

/** Pages through every user in the project. */
export const fetchAllFirebaseUsers = Effect.fn("migrate.export.firebase.fetchAllFirebaseUsers")(
  function* (options: {
    account: ServiceAccount;
    token: string;
    /** Replaces the spinner's message as pages arrive. */
    update?: (message: string) => Effect.Effect<void>;
  }) {
    const base = yield* identityToolkitBase;
    const all: FirebaseUser[] = [];
    let pageToken: string | undefined;

    do {
      const url = new URL(`${base}/v1/projects/${options.account.project_id}/accounts:batchGet`);
      url.searchParams.set("maxResults", String(PAGE_SIZE));
      if (pageToken) url.searchParams.set("nextPageToken", pageToken);

      const body = (yield* platformJsonRequest(
        "firebase",
        HttpClientRequest.get(url.toString()).pipe(
          HttpClientRequest.bearerToken(options.token),
          HttpClientRequest.acceptJson,
        ),
      ).pipe(
        Effect.catchIf(
          (error): error is PlatformRequestError => error instanceof PlatformRequestError,
          (error) =>
            Effect.fail(
              apiFailure(
                error.status,
                `Firebase returned ${error.status} listing users: ${error.body}`,
                DOCS_URL,
              ),
            ),
        ),
      )) as { users?: FirebaseUser[]; nextPageToken?: string };

      all.push(...(body.users ?? []));
      if (options.update)
        yield* options.update(`Fetching users from Firebase: ${all.length} so far...`);
      pageToken = body.nextPageToken;
    } while (pageToken);

    return all;
  },
);

export type HashConfig = {
  signerKey: string;
  saltSeparator: string;
  rounds: number;
  memoryCost: number;
};

/**
 * Reads the project's scrypt parameters.
 *
 * These are the whole reason a Firebase migration keeps its passwords: without
 * them Clerk cannot verify a single digest. Fetching them here saves the user
 * hunting through the console — and if the call is not permitted, the run says
 * exactly where to look instead.
 *
 * @returns `null` when the config could not be read.
 */
export const fetchHashConfig = Effect.fn("migrate.export.firebase.fetchHashConfig")(function* (
  account: ServiceAccount,
  token: string,
) {
  const log = yield* Log;
  const base = yield* identityToolkitBase;
  const url = `${base}/admin/v2/projects/${account.project_id}/config`;

  const read = yield* Effect.result(
    platformRequest(
      "firebase",
      HttpClientRequest.get(url).pipe(
        HttpClientRequest.bearerToken(token),
        HttpClientRequest.acceptJson,
      ),
    ),
  );
  if (read._tag === "Failure") {
    const error = read.failure;
    if (error instanceof PlatformRequestError) {
      if (error.status === 403) {
        yield* log.warn(
          "The service account cannot read the project's password hash parameters: it needs the " +
            "`firebaseauth.configs.getHashConfig` permission. Grant it and export again, or pass the " +
            "parameters to the import with --firebase-*.",
        );
      } else {
        yield* log.debug(`firebase: ${error.status} reading the project config`);
      }
    } else {
      yield* log.debug(`firebase: could not read the project config: ${String(error)}`);
    }
    return null;
  }

  const body = read.success as {
    signIn?: { hashConfig?: Partial<HashConfig> & { algorithm?: string } };
  } | null;
  const config = typeof body === "object" ? body?.signIn?.hashConfig : undefined;
  if (!config?.signerKey) return null;

  const hashConfig: HashConfig = {
    signerKey: config.signerKey,
    // Firebase omits an empty separator.
    saltSeparator: config.saltSeparator ?? "",
    // No default for a missing cost: a guess that is wrong for this project
    // imports every password, then fails each one at sign-in.
    rounds: Number(config.rounds),
    memoryCost: Number(config.memoryCost),
  };
  // Every digest the import builds carries these, so a set Clerk would
  // refuse is left out rather than written: the import then asks for them.
  const problem = firebaseHashConfigProblem(toFirebaseHashConfig(hashConfig));
  if (problem) {
    yield* log.warn(
      `The project's password hash parameters won't work in Clerk (${problem}), so the export carries none. ` +
        "Pass the right ones to the import with --firebase-*.",
    );
    return null;
  }
  return hashConfig;
});
/**
 * Keeps the fields the `firebase` transformer maps from.
 *
 * A Firebase user also carries provider records, custom claims, and sign-in
 * timestamps that would bloat the export and mean nothing to the import.
 */
export function mapFirebaseUserToExport(user: FirebaseUser): Record<string, unknown> {
  const exported: Record<string, unknown> = {};

  for (const field of ["localId", "email", "displayName", "phoneNumber", "createdAt"] as const) {
    if (user[field]) exported[field] = user[field];
  }
  // Meaningful when false, so copied on presence rather than truthiness.
  if (user.emailVerified !== undefined) exported.emailVerified = user.emailVerified;
  // Only when true: every active user would otherwise carry a `false`.
  if (user.disabled === true) exported.disabled = true;

  // Both halves or neither: a digest without its salt cannot be verified. A
  // redacted hash is no hash at all.
  if (user.passwordHash && user.passwordHash !== REDACTED_HASH && user.salt) {
    exported.passwordHash = user.passwordHash;
    exported.salt = user.salt;
  }

  return exported;
}

/**
 * What Firebase sends as `passwordHash` when the caller may not read hashes:
 * base64 for "REDACTED". `firebase-admin` treats it as no hash.
 */
export const REDACTED_HASH = "UkVEQUNURUQ=";

function hasPasswordProvider(user: FirebaseUser): boolean {
  const providers = user.providerUserInfo;
  return (
    Array.isArray(providers) &&
    providers.some((provider) => (provider as { providerId?: unknown })?.providerId === "password")
  );
}

export function buildFirebaseExport(
  users: FirebaseUser[],
  record: (line: UserLine) => void = () => {},
) {
  const exported: Record<string, unknown>[] = [];
  const counts = { email: 0, verified: 0, password: 0, name: 0, phone: 0 };
  // Password users Firebase returned no hash for: it only returns digests it
  // made itself (scrypt), and an empty string for users uploaded with bcrypt,
  // HMAC, or any other hasher.
  let unreadablePasswords = 0;
  // Hashes Firebase redacted because the caller may not read them.
  let redactedPasswords = 0;

  for (const user of users) {
    const userId = String(user.localId ?? "");
    try {
      const mapped = mapFirebaseUserToExport(user);
      exported.push(mapped);

      if (mapped.email) counts.email++;
      if (mapped.emailVerified) counts.verified++;
      if (mapped.passwordHash) counts.password++;
      else if (user.passwordHash === REDACTED_HASH) redactedPasswords++;
      else if (hasPasswordProvider(user)) unreadablePasswords++;
      if (mapped.displayName) counts.name++;
      if (mapped.phoneNumber) counts.phone++;

      record({ sourceId: userId, status: "exported" });
    } catch (error) {
      record({ sourceId: userId, status: "skipped", error: (error as Error).message });
    }
  }

  return {
    users: exported,
    unreadablePasswords,
    redactedPasswords,
    coverage: [
      { label: "have an email address", count: counts.email },
      { label: "have a verified email", count: counts.verified },
      { label: "have a password hash", count: counts.password },
      { label: "have a display name", count: counts.name },
      { label: "have a phone number", count: counts.phone },
    ],
  };
}

/**
 * What the reader needs to know about the hash parameters.
 *
 * When they were read, they are already in the export file, so the import
 * needs nothing extra. When they were not, the import has to be given them.
 */
export function formatHashConfigGuidance(
  config: HashConfig | null,
  passwordCount: number,
): string[] {
  if (passwordCount === 0) {
    return [dim("No password hashes in this export, so no hash parameters are needed.")];
  }

  if (!config) {
    return [
      bold("Password hash parameters"),
      "This export carries password hashes, which Clerk can only verify with the project's",
      "scrypt parameters. Find them in the Firebase console under",
      "Authentication → Users → (⋮) → Password hash parameters, then pass them to the import:",
      dim(
        "  --firebase-signer-key --firebase-salt-separator --firebase-rounds --firebase-mem-cost",
      ),
    ];
  }

  return [
    bold("Password hash parameters"),
    dim("Read from the project and saved in the export file, so the import needs nothing more."),
  ];
}

/** The hash parameters in the shape the import reads them. */
export function toFirebaseHashConfig(config: HashConfig): FirebaseHashConfig {
  return {
    base64_signer_key: config.signerKey,
    base64_salt_separator: config.saltSeparator,
    rounds: config.rounds,
    mem_cost: config.memoryCost,
  };
}

export const exportFirebaseProgram = Effect.fn("migrate.export.firebase")(function* (
  options: FirebaseExportOptions,
) {
  const log = yield* Log;
  const output = yield* Output;
  // Read and validate before anything reaches the network, so a wrong file
  // fails in a second rather than after an auth round-trip.
  const resolved = yield* resolveServiceAccount(options);

  return yield* output.withGutter(
    "Exporting users from Firebase",
    Effect.gen(function* () {
      // The emulator variable is Firebase's own, so it is honoured, but named:
      // an export from it is not the production project's users.
      const emulator = yield* emulatorHost;
      if (!options.json) {
        yield* printTarget({
          platform: emulator ? `firebase (emulator at ${emulator})` : "firebase",
        });
      }
      // Only Google can say whether a well-formed key is still a valid one, so a
      // revoked or deleted key fails here and is asked for again.
      const { value: token, input: account } = yield* withInputRetry(
        resolved,
        promptServiceAccount(exportCwd(options)),
        (candidate) =>
          Effect.gen(function* () {
            yield* log.info(`Exporting from the ${candidate.project_id} project.`);
            return yield* output.withSpinner(
              "Authenticating with Google...",
              fetchAccessToken(candidate),
            );
          }),
        options,
      );

      const users = yield* output.withUpdatingSpinner("Fetching users from Firebase...", (update) =>
        fetchAllFirebaseUsers({ account, token, update }),
      );

      const run = yield* startExportRun(options, { platform: "firebase" });
      const lines: UserLine[] = [];
      const {
        users: exported,
        coverage,
        unreadablePasswords,
        redactedPasswords,
      } = buildFirebaseExport(users, (line) => lines.push(line));
      for (const line of lines) yield* run.append(line);

      // Read before the file is written, so the envelope carries them and the
      // import needs no --firebase-* flags.
      const passwordCount = coverage.find((entry) => entry.label.includes("password"))?.count ?? 0;
      const hashConfig = passwordCount > 0 ? yield* fetchHashConfig(account, token) : null;

      const finished = yield* finishExport({
        run,
        options,
        users: exported,
        coverage,
        ...(hashConfig ? { firebase: toFirebaseHashConfig(hashConfig) } : {}),
      });

      if (!options.json) {
        yield* log.blank;
        for (const line of formatHashConfigGuidance(hashConfig, passwordCount)) {
          yield* log.info(line);
        }
      }

      if (redactedPasswords > 0) {
        yield* log.warn(
          `${redactedPasswords} user${redactedPasswords === 1 ? "'s" : "s'"} password hash came back redacted: ` +
            "the service account can't read hashes. Grant it `firebaseauth.configs.getHashConfig` and export again, " +
            "or those users are imported without a password and need to reset it.",
        );
      }

      if (unreadablePasswords > 0) {
        yield* log.warn(
          `${unreadablePasswords} user${unreadablePasswords === 1 ? " has" : "s have"} a password Firebase did not return. ` +
            "Firebase only returns hashes it made itself; users imported into Firebase with bcrypt, HMAC or another hasher come back without one. " +
            "They will be imported without a password and need to reset it.",
        );
      }

      return finished;
    }),
  );
});

export async function exportFirebase(options: FirebaseExportOptions): Promise<void> {
  await runExport(exportFirebaseProgram(options));
}
