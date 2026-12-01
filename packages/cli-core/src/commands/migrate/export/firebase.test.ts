import { beforeAll, describe, expect, it } from "@effect/vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Cause, Effect, Exit } from "effect";
import { MigrateError, toFailure, UsageError } from "../../../lib/errors.ts";
import type { TextOptions } from "../../../lib/prompts.ts";
import type { MainServices } from "../../../lib/runtime.ts";
import { ERROR_CODE } from "../../../startup/errors.ts";
import type { Failure } from "../../../startup/failure.ts";
import {
  failureOf,
  fakePlatform,
  jsonResponse,
  notARepo,
  type FakePlatformOptions,
  type RecordedRequest,
} from "../../../test/lib/platform.ts";
import { captureLog } from "../../../test/lib/effect.ts";
import type { UserLine } from "../lib/run-store.ts";
import { type DriveOptions, drive as driveProgram, assumeYes } from "../test-helpers.ts";
import {
  buildFirebaseExport,
  exportFirebaseProgram,
  fetchAccessToken,
  fetchAllFirebaseUsers,
  fetchHashConfig,
  type FirebaseExportOptions,
  formatHashConfigGuidance,
  loadServiceAccount,
  mapFirebaseUserToExport,
  readServiceAccount,
  signServiceAccountJwt,
  type ServiceAccount,
} from "./firebase.ts";

const CWD = "/project";
const CONFIG_DIR = "/fake-clerk";
const RUNS_DIR = `${CWD}/.clerk/migrate`;
const EMULATOR = { FIREBASE_AUTH_EMULATOR_HOST: "127.0.0.1:9099" };

let account: ServiceAccount;

beforeAll(async () => {
  // A real RSA key, so the signing path is genuinely exercised.
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const pkcs8 = await crypto.subtle.exportKey("pkcs8", pair.privateKey);
  const body = btoa(String.fromCharCode(...new Uint8Array(pkcs8))).replace(/(.{64})/g, "$1\n");

  account = {
    project_id: "demo-fb",
    client_email: "exp@demo-fb.iam.gserviceaccount.com",
    private_key: `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----\n`,
  };
});

/** Answers the token exchange, then one page per entry in `pages`. */
function stubFirebase(pages: Record<string, unknown>[][], hashConfig?: unknown) {
  let page = 0;
  return (request: RecordedRequest): Response => {
    const url = request.url;
    if (url.includes("oauth2.googleapis.com/token")) return jsonResponse({ access_token: "tok" });
    if (url.includes("/config")) {
      return hashConfig === undefined
        ? new Response("forbidden", { status: 403 })
        : jsonResponse(hashConfig);
    }
    const current = pages[page++] ?? [];
    const hasMore = page < pages.length;
    return jsonResponse({ users: current, ...(hasMore ? { nextPageToken: `p${page}` } : {}) });
  };
}

interface SetupOptions {
  readonly respond?: FakePlatformOptions["respond"];
  readonly env?: Record<string, string>;
  readonly files?: Record<string, string>;
  readonly passwords?: ReadonlyArray<string>;
}

/**
 * The fake platform an export runs on: Google answered by `respond`, the key
 * at `<CWD>/sa.json`, and an in-memory disk outside any git checkout.
 */
function setup({ respond, env = {}, files = {}, passwords }: SetupOptions = {}) {
  const platform = fakePlatform({
    env: { CLERK_CONFIG_DIR: CONFIG_DIR, ...env },
    files: {
      [`${CWD}/sa.json`]: JSON.stringify({ type: "service_account", ...account }),
      ...files,
    },
    ...(respond ? { respond } : {}),
    ...(passwords ? { passwords } : {}),
    spawn: notARepo,
  });

  const drive = <A, E>(program: Effect.Effect<A, E, MainServices>, options: DriveOptions = {}) =>
    driveProgram(program, platform.layer, { mode: "agent", ...options });

  const exportRun = (options: FirebaseExportOptions, drive2: DriveOptions = {}) =>
    drive(exportFirebaseProgram({ ...options, cwd: CWD }), drive2);

  /** The envelope the one export run in this project wrote. */
  const onlyExportFile = () => {
    const files = Object.keys(platform.files).filter(
      (file) => file.startsWith(`${RUNS_DIR}/`) && file.endsWith("/export.json"),
    );
    expect(files).toHaveLength(1);
    return JSON.parse(platform.files[files[0] as string] as string) as {
      users: Record<string, unknown>[];
    };
  };

  return { platform, drive, exportRun, onlyExportFile };
}

/** A reported failure, with the fields any kind may carry readable without narrowing. */
type ReportedFailure = Failure & { code?: string | null; exitCode?: number };

/** What a failed run reports to the global handler. */
const errorOf = <A, E>(exit: Exit.Exit<A, E>) => toFailure(failureOf(exit)) as ReportedFailure;

/** The value a run that succeeded settled on. */
function valueOf<A, E>(exit: Exit.Exit<A, E>): A {
  if (Exit.isFailure(exit)) throw new Error(`expected success, got ${errorOf(exit).message}`);
  return exit.value;
}

const fbUser = (i: number, overrides: Record<string, unknown> = {}) => ({
  localId: `fb${i}`,
  email: `u${i}@fb.dev`,
  emailVerified: true,
  displayName: `User ${i}`,
  passwordHash: `SGFzaA${i}`,
  salt: `U2FsdA${i}`,
  createdAt: "1704067200000",
  ...overrides,
});

describe("loadServiceAccount", () => {
  // The prompt takes either, so a key pasted out of a password manager never
  // has to be written to disk first.
  it.effect("accepts the key JSON pasted whole", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const exit = yield* setup().drive(loadServiceAccount(`  ${JSON.stringify(account)}  `, CWD));
      expect(valueOf(exit).project_id).toBe("demo-fb");
    }),
  );

  it.effect("accepts a path to the key file", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const exit = yield* setup().drive(loadServiceAccount("./sa.json", CWD));
      expect(valueOf(exit).project_id).toBe("demo-fb");
    }),
  );

  it.effect("rejects a paste that is not valid JSON", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const exit = yield* setup().drive(loadServiceAccount('{"project_id":', CWD));
      expect(errorOf(exit).message).toMatch(/pasted key is not valid JSON/);
    }),
  );

  it.effect("rejects a paste missing a required field", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const exit = yield* setup().drive(loadServiceAccount('{"type":"service_account"}', CWD));
      expect(errorOf(exit).message).toMatch(
        /The pasted key is not a usable service account key: "project_id" is missing/,
      );
    }),
  );
});

describe("readServiceAccount", () => {
  /** Reads `file` after writing `content` (when given) to it under `CWD`. */
  const read = (file: string, content?: string) =>
    setup({ files: content === undefined ? {} : { [`${CWD}/${file}`]: content } }).drive(
      readServiceAccount(`./${file}`, CWD),
    );

  it.effect("reads a valid key file", () =>
    Effect.gen(function* () {
      yield* captureLog;
      expect(valueOf(yield* read("sa.json")).project_id).toBe("demo-fb");
    }),
  );

  it.effect("reports a path that is not there", () =>
    Effect.gen(function* () {
      yield* captureLog;
      expect(errorOf(yield* read("nope.json")).message).toMatch(/No service account file at/);
    }),
  );

  it.effect("reports a file that is not JSON", () =>
    Effect.gen(function* () {
      yield* captureLog;
      expect(errorOf(yield* read("bad.json", "not json")).message).toMatch(/is not valid JSON/);
    }),
  );

  it.effect.each<[string]>([["null"], ["[]"], ['"key"']])(
    "reports %s as not a JSON object",
    ([content]) =>
      Effect.gen(function* () {
        yield* captureLog;
        expect(errorOf(yield* read("not-object.json", content)).message).toMatch(
          /is not a usable service account key: it is not a JSON object/,
        );
      }),
  );

  // Downloading the web app config instead of a service account key is the
  // usual mistake, and the two files look similar at a glance.
  it.effect("points at the right console page for a web app config", () =>
    Effect.gen(function* () {
      yield* captureLog;
      expect(errorOf(yield* read("web.json", JSON.stringify({ apiKey: "x" }))).message).toMatch(
        /"project_id" is missing/,
      );
    }),
  );

  it.effect("names a wrong type explicitly", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const exit = yield* read("wrong.json", JSON.stringify({ type: "authorized_user" }));
      expect(errorOf(exit).message).toMatch(
        /"type" is "authorized_user".*Generate new private key/s,
      );
    }),
  );

  it.effect.each<[string]>([["project_id"], ["client_email"], ["private_key"]])(
    "reports a missing %s",
    ([field]) =>
      Effect.gen(function* () {
        yield* captureLog;
        const partial: Record<string, unknown> = { type: "service_account", ...account };
        delete partial[field];
        const exit = yield* read(`no-${field}.json`, JSON.stringify(partial));
        expect(errorOf(exit).message).toMatch(new RegExp(`"${field}" is missing`));
      }),
  );

  // Pasting a key through a form that eats newlines is common, and the failure
  // would otherwise surface as an opaque crypto error.
  it.effect("catches a private key whose newlines were mangled", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const exit = yield* read(
        "mangled.json",
        JSON.stringify({ type: "service_account", ...account, private_key: "mangled" }),
      );
      expect(errorOf(exit).message).toMatch(/newlines survived copying/);
    }),
  );

  it.effect("fails with a tagged error so the global handler formats it", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const exit = yield* read("nope.json");
      expect(failureOf(exit)).toBeInstanceOf(MigrateError);
      expect(errorOf(exit)).toMatchObject({
        kind: "cli",
        code: ERROR_CODE.FILE_NOT_FOUND,
        exitCode: 1,
      });
    }),
  );
});

describe("signServiceAccountJwt", () => {
  it.effect("produces a three-segment RS256 JWT", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const jwt = yield* signServiceAccountJwt(account);
      expect(jwt.split(".")).toHaveLength(3);
    }),
  );

  it.effect("claims the right issuer, audience and scopes", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const jwt = yield* signServiceAccountJwt(account, 1_700_000_000);
      const claims = JSON.parse(
        atob((jwt.split(".")[1] as string).replace(/-/g, "+").replace(/_/g, "/")),
      );

      expect(claims).toMatchObject({
        iss: "exp@demo-fb.iam.gserviceaccount.com",
        aud: "https://oauth2.googleapis.com/token",
        iat: 1_700_000_000,
        exp: 1_700_003_600,
      });
      expect(claims.scope).toContain("cloud-platform");
    }),
  );

  it.effect("declares RS256 in the header", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const jwt = yield* signServiceAccountJwt(account);
      const header = JSON.parse(
        atob((jwt.split(".")[0] as string).replace(/-/g, "+").replace(/_/g, "/")),
      );
      expect(header).toEqual({ alg: "RS256", typ: "JWT" });
    }),
  );

  it.effect("rejects a private key that is not valid base64", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const error = yield* Effect.flip(
        signServiceAccountJwt({
          ...account,
          private_key: "-----BEGIN PRIVATE KEY-----\n!!!\n-----END PRIVATE KEY-----",
        }),
      );
      expect(error).toBeInstanceOf(UsageError);
    }),
  );
});

describe("fetchAccessToken", () => {
  it.effect("exchanges the assertion for a token", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { drive, platform } = setup({ respond: stubFirebase([[]]) });

      expect(valueOf(yield* drive(fetchAccessToken(account)))).toBe("tok");
      expect(platform.requests[0]?.body).toContain("grant-type%3Ajwt-bearer");
    }),
  );

  it.effect("explains a rejection rather than surfacing a raw status", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { drive } = setup({
        respond: () => jsonResponse({ error_description: "Invalid JWT Signature" }, 400),
      });

      expect(errorOf(yield* drive(fetchAccessToken(account))).message).toMatch(
        /Google rejected the service account \(400\): Invalid JWT Signature/,
      );
    }),
  );

  it.effect("names the role the service account usually lacks", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { drive } = setup({ respond: () => new Response("{}", { status: 403 }) });
      expect(errorOf(yield* drive(fetchAccessToken(account))).message).toMatch(
        /revoked or deleted/,
      );
    }),
  );

  // An outage is not fixed by another key, so it is not a usage error.
  it.effect("reports an outage as a plain failure", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { drive } = setup({ respond: () => jsonResponse({ error: "backend_error" }, 503) });
      const failure = errorOf(yield* drive(fetchAccessToken(account)));
      expect(failure.message).toMatch(/Google did not issue a token \(503\): backend_error/);
      expect(failure.exitCode).toBe(1);
    }),
  );

  // The emulator has no token endpoint; `firebase-admin` uses the same bearer.
  it.effect("skips the exchange entirely against the emulator", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { drive, platform } = setup({
        env: EMULATOR,
        respond: () => {
          throw new Error("should not have been called");
        },
      });

      expect(valueOf(yield* drive(fetchAccessToken(account)))).toBe("owner");
      expect(platform.requests).toHaveLength(0);
    }),
  );
});

describe("fetchAllFirebaseUsers", () => {
  it.effect("follows nextPageToken until it stops coming", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { drive, platform } = setup({
        respond: stubFirebase([
          Array.from({ length: 1000 }, (_, i) => fbUser(i)),
          Array.from({ length: 7 }, (_, i) => fbUser(1000 + i)),
        ]),
      });

      const all = valueOf(yield* drive(fetchAllFirebaseUsers({ account, token: "tok" })));

      expect(all).toHaveLength(1007);
      expect(platform.requests[1]?.url).toContain("nextPageToken=p1");
    }),
  );

  it.effect("asks for the endpoint's maximum page size", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { drive, platform } = setup({ respond: stubFirebase([[]]) });
      yield* drive(fetchAllFirebaseUsers({ account, token: "tok" }));
      expect(platform.requests[0]?.url).toContain("maxResults=1000");
    }),
  );

  it.effect("targets the project named in the key", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { drive, platform } = setup({ respond: stubFirebase([[]]) });
      yield* drive(fetchAllFirebaseUsers({ account, token: "tok" }));
      expect(platform.requests[0]?.url).toContain("/projects/demo-fb/accounts:batchGet");
    }),
  );

  it.effect("routes through the emulator when one is configured", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { drive, platform } = setup({ env: EMULATOR, respond: stubFirebase([[]]) });

      yield* drive(fetchAllFirebaseUsers({ account, token: "owner" }));

      expect(platform.requests[0]?.url).toMatch(/^http:\/\/127\.0\.0\.1:9099\//);
    }),
  );

  // As `response.json()` does: the parse error itself, not an empty listing.
  it.effect("a users page that is not JSON fails as the parse", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { drive } = setup({
        respond: () => new Response("<html>proxy</html>", { status: 200 }),
      });

      const exit = yield* drive(fetchAllFirebaseUsers({ account, token: "tok" }));
      if (Exit.isSuccess(exit)) throw new Error("expected a failure");
      const defect = Cause.squash(exit.cause);
      expect(defect).toBeInstanceOf(SyntaxError);
      expect((defect as Error).message).toBe("JSON Parse error: Unrecognized token '<'");
    }),
  );

  // A later page that is not JSON must not end the listing as if complete.
  it.effect("a later page that is not JSON fails rather than ending the listing", () =>
    Effect.gen(function* () {
      yield* captureLog;
      let page = 0;
      const { drive } = setup({
        respond: () =>
          page++ === 0
            ? jsonResponse({ users: [fbUser(0)], nextPageToken: "p1" })
            : new Response("<html>proxy</html>", { status: 200 }),
      });

      const exit = yield* drive(fetchAllFirebaseUsers({ account, token: "tok" }));
      if (Exit.isSuccess(exit)) throw new Error("expected a failure");
      expect(Cause.squash(exit.cause)).toBeInstanceOf(SyntaxError);
    }),
  );

  it.effect("raises a clear error on a failed page", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { drive } = setup({ respond: () => new Response("nope", { status: 500 }) });

      expect(
        errorOf(yield* drive(fetchAllFirebaseUsers({ account, token: "tok" }))).message,
      ).toMatch(/Firebase returned 500 listing users/);
    }),
  );
});

describe("mapFirebaseUserToExport", () => {
  it("keeps the fields the firebase transformer maps from", () => {
    expect(mapFirebaseUserToExport(fbUser(0))).toEqual({
      localId: "fb0",
      email: "u0@fb.dev",
      displayName: "User 0",
      createdAt: "1704067200000",
      emailVerified: true,
      passwordHash: "SGFzaA0",
      salt: "U2FsdA0",
    });
  });

  it("drops project internals the import has no use for", () => {
    const mapped = mapFirebaseUserToExport(
      fbUser(0, {
        providerUserInfo: [{ providerId: "password" }],
        lastLoginAt: "1704153600000",
        customAttributes: '{"role":"x"}',
        validSince: "1704067200",
      }),
    );
    for (const noise of ["providerUserInfo", "lastLoginAt", "customAttributes", "validSince"]) {
      expect(noise in mapped).toBe(false);
    }
  });

  // A digest without its salt cannot be verified, so exporting one alone would
  // produce a user nobody can sign in as.
  it.each([
    ["hash without salt", { passwordHash: "H", salt: undefined }],
    ["salt without hash", { passwordHash: undefined, salt: "S" }],
  ])("drops a %s", (_label, overrides) => {
    const mapped = mapFirebaseUserToExport(fbUser(0, overrides));
    expect("passwordHash" in mapped).toBe(false);
    expect("salt" in mapped).toBe(false);
  });

  it("keeps emailVerified when it is false", () => {
    expect(mapFirebaseUserToExport(fbUser(0, { emailVerified: false })).emailVerified).toBe(false);
  });

  it("copes with a phone-only user", () => {
    const mapped = mapFirebaseUserToExport({ localId: "fb9", phoneNumber: "+15555550100" });
    expect(mapped).toEqual({ localId: "fb9", phoneNumber: "+15555550100" });
  });
});

it("mapFirebaseUserToExport keeps disabled only when it is true", () => {
  expect(mapFirebaseUserToExport(fbUser(0, { disabled: true })).disabled).toBe(true);
  expect("disabled" in mapFirebaseUserToExport(fbUser(0, { disabled: false }))).toBe(false);
});

describe("buildFirebaseExport", () => {
  it("counts coverage and records each user", () => {
    const lines: UserLine[] = [];
    const { users, coverage } = buildFirebaseExport(
      [fbUser(0), { localId: "fb1", phoneNumber: "+1555" }],
      (line) => lines.push(line),
    );

    expect(users).toHaveLength(2);
    const byLabel = Object.fromEntries(coverage.map((c) => [c.label, c.count]));
    expect(byLabel["have a password hash"]).toBe(1);
    expect(byLabel["have a phone number"]).toBe(1);
    expect(lines).toHaveLength(2);
  });

  // Firebase returns an empty passwordHash for users it did not hash itself.
  it("counts password users whose hash Firebase did not return", () => {
    const { users, unreadablePasswords } = buildFirebaseExport([
      fbUser(0, { providerUserInfo: [{ providerId: "password" }] }),
      fbUser(1, { passwordHash: "", providerUserInfo: [{ providerId: "password" }] }),
      fbUser(2, { passwordHash: "", providerUserInfo: [{ providerId: "google.com" }] }),
    ]);
    expect(unreadablePasswords).toBe(1);
    expect("passwordHash" in users[1]!).toBe(false);
  });

  // Firebase sends base64 "REDACTED" when the caller may not read hashes: a
  // digest that could never verify, which must not be exported as one.
  it("treats a redacted hash as none, and counts it", () => {
    const { users, redactedPasswords } = buildFirebaseExport([
      fbUser(0, { passwordHash: "UkVEQUNURUQ=", providerUserInfo: [{ providerId: "password" }] }),
    ]);
    expect(redactedPasswords).toBe(1);
    expect("passwordHash" in users[0]!).toBe(false);
    expect("salt" in users[0]!).toBe(false);
  });
});

describe("fetchHashConfig", () => {
  const hashConfigOf = (hashConfig?: unknown) =>
    setup({ respond: stubFirebase([[]], hashConfig) })
      .drive(fetchHashConfig(account, "tok"))
      .pipe(Effect.map(valueOf));

  it.effect("reads the project's scrypt parameters", () =>
    Effect.gen(function* () {
      yield* captureLog;
      expect(
        yield* hashConfigOf({
          signIn: {
            hashConfig: { signerKey: "KEY=", saltSeparator: "Bw==", rounds: 8, memoryCost: 14 },
          },
        }),
      ).toEqual({
        signerKey: "KEY=",
        saltSeparator: "Bw==",
        rounds: 8,
        memoryCost: 14,
      });
    }),
  );

  // Firebase leaves the field out when the project has no separator.
  it.effect("reads a project with no salt separator as an empty one", () =>
    Effect.gen(function* () {
      yield* captureLog;
      expect(
        yield* hashConfigOf({
          signIn: { hashConfig: { signerKey: "KEY=", rounds: 8, memoryCost: 14 } },
        }),
      ).toEqual({
        signerKey: "KEY=",
        saltSeparator: "",
        rounds: 8,
        memoryCost: 14,
      });
    }),
  );

  // Reading the config needs a broader role than listing users, so a project
  // where it is denied must still export.
  it.effect("returns null rather than failing when the call is not permitted", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      expect(yield* hashConfigOf()).toBeNull();
      // Names the permission, so the operator can grant it rather than guess.
      expect(captured.err).toContain("firebaseauth.configs.getHashConfig");
    }),
  );

  // Every digest carries these, so a set Clerk would refuse is not written.
  it.effect("leaves out parameters Clerk would refuse, and says so", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      expect(
        yield* hashConfigOf({
          signIn: {
            hashConfig: { signerKey: "KEY=", saltSeparator: "Bw==", rounds: 17, memoryCost: 14 },
          },
        }),
      ).toBeNull();
      expect(captured.err).toContain(
        "won't work in Clerk (rounds must be a whole number from 1 to 16",
      );
    }),
  );

  it.effect.each<[string]>([["rounds"], ["memoryCost"]])(
    "leaves out a config missing %s",
    ([cost]) =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const hashConfig: Record<string, unknown> = {
          signerKey: "KEY=",
          saltSeparator: "Bw==",
          rounds: 8,
          memoryCost: 14,
        };
        delete hashConfig[cost];
        expect(yield* hashConfigOf({ signIn: { hashConfig } })).toBeNull();
        expect(captured.err).toContain("won't work in Clerk");
      }),
  );

  it.effect("returns null when the response carries no hash config", () =>
    Effect.gen(function* () {
      yield* captureLog;
      expect(yield* hashConfigOf({ signIn: {} })).toBeNull();
    }),
  );
});

describe("formatHashConfigGuidance", () => {
  const config = { signerKey: "KEY==", saltSeparator: "Bw==", rounds: 8, memoryCost: 14 };

  // They are in the envelope now, so the import needs no flags for them.
  it("says the parameters travel in the export file when the project gave them", () => {
    const text = formatHashConfigGuidance(config, 3).join("\n");
    expect(text).toContain("saved in the export file");
    expect(text).not.toContain("--firebase-signer-key");
  });

  it("says where to find them when the project would not say", () => {
    const text = formatHashConfigGuidance(null, 3).join("\n");
    expect(text).toContain("Password hash parameters");
    expect(text).toContain("Authentication → Users");
    expect(text).toContain("--firebase-signer-key");
  });

  // Nothing to configure, so nothing to tell them to configure.
  it("says nothing is needed when the export has no hashes", () => {
    expect(formatHashConfigGuidance(null, 0).join("\n")).toContain("no hash parameters are needed");
  });
});

describe("exportFirebase", () => {
  // `-y` is "do not prompt", at a terminal too.
  it.effect("does not ask for a service account key under -y", () =>
    Effect.gen(function* () {
      yield* captureLog;
      yield* assumeYes();
      const exit = yield* setup().exportRun({}, { mode: "human" });
      expect(errorOf(exit).message).toMatch(/cannot prompt here/);
    }),
  );

  it.effect("exports end to end and reports coverage", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const { exportRun, onlyExportFile } = setup({
        respond: stubFirebase([[fbUser(0), fbUser(1)]], {
          signIn: {
            hashConfig: { signerKey: "KEY=", saltSeparator: "Bw==", rounds: 8, memoryCost: 14 },
          },
        }),
      });

      valueOf(yield* exportRun({ serviceAccount: "./sa.json" }));
      const written = onlyExportFile();
      expect(written).toMatchObject({
        source: "firebase",
        firebase: {
          base64_signer_key: "KEY=",
          base64_salt_separator: "Bw==",
          rounds: 8,
          mem_cost: 14,
        },
      });
      expect(written.users).toHaveLength(2);
      expect(captured.err).toContain("Field coverage");
      expect(captured.err).toContain("demo-fb project");
    }),
  );

  // Firebase's own variable, so it's honoured, but an emulator's users are
  // not the project's: the target line says which.
  it.effect("names the emulator in the target line when one is set", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const { exportRun } = setup({
        env: { FIREBASE_AUTH_EMULATOR_HOST: "localhost:9099" },
        respond: stubFirebase([[fbUser(0)]], { signIn: {} }),
      });
      valueOf(yield* exportRun({ serviceAccount: "./sa.json" }));
      expect(captured.err).toContain("Source: firebase (emulator at localhost:9099)");
    }),
  );

  it.effect("names the command that consumes the file", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const { exportRun } = setup({ respond: stubFirebase([[fbUser(0)]], { signIn: {} }) });
      valueOf(
        yield* exportRun(
          { serviceAccount: "./sa.json", output: "exports/mine.json" },
          { mode: "human" },
        ),
      );
      expect(captured.err).toMatch(/clerk migrate import \d{8}-\d{6}-[0-9a-f]{4}/);
    }),
  );

  it.effect("--output controls the destination", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { exportRun, platform } = setup({
        respond: stubFirebase([[fbUser(0)]], { signIn: {} }),
      });
      valueOf(yield* exportRun({ serviceAccount: "./sa.json", output: "fb.json" }));
      expect(platform.files[`${CWD}/fb.json`]).toBeDefined();
    }),
  );

  // Human runs get a prompt instead; an agent has nobody to ask, so it is told
  // which flag to pass.
  it.effect("agent mode names the flag rather than prompting", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const exit = yield* setup().exportRun({});
      expect(errorOf(exit).message).toMatch(/needs a service account key and cannot prompt here/);
      expect(errorOf(exit).exitCode).toBe(2);
    }),
  );

  // As on main, the prompt loads its answer as it is typed: a wrong path is
  // reported there, and an answer that still fails to load fails the export.
  describe("the key prompt", () => {
    let workDir: string;

    beforeAll(() => {
      // Under the file's own temp dir, which the test setup removes with it.
      workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "clerk-migrate-firebase-")));
      fs.writeFileSync(
        path.join(workDir, "sa.json"),
        JSON.stringify({ type: "service_account", ...account }),
      );
      fs.writeFileSync(path.join(workDir, "broken.json"), "{");
    });

    /** Answers the prompt with `answer` and returns the run's exit and the validator it was given. */
    const ask = (answer: string) =>
      Effect.gen(function* () {
        const asked: TextOptions[] = [];
        const platform = fakePlatform({
          env: { CLERK_CONFIG_DIR: CONFIG_DIR },
          password: async (options) => {
            asked.push(options);
            return answer;
          },
          respond: stubFirebase([[fbUser(0)]], { signIn: {} }),
          spawn: notARepo,
        });
        const exit = yield* driveProgram(exportFirebaseProgram({ cwd: workDir }), platform.layer, {
          mode: "human",
        });
        const validate = asked[0]?.validate as (value?: string) => string | undefined;
        return { exit, asked, validate };
      });

    it.effect("accepts a key file or a pasted key", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { validate } = yield* ask("./nope.json");
        expect(validate("./sa.json")).toBeUndefined();
        expect(validate(JSON.stringify(account))).toBeUndefined();
      }),
    );

    it.effect.each<[string, string]>([
      ["./nope.json", "No service account file at <dir>/nope.json."],
      ["./broken.json", "./broken.json is not valid JSON"],
      ['{"project_id":', "The pasted key is not valid JSON"],
      [
        '{"type":"service_account"}',
        'The pasted key is not a usable service account key: "project_id" is missing',
      ],
    ])("rejects %p as it is typed", ([value, message]) =>
      Effect.gen(function* () {
        yield* captureLog;
        const { validate } = yield* ask("./nope.json");
        expect(validate(value)).toContain(message.replace("<dir>", workDir));
      }),
    );

    it.effect("fails, rather than asking again, when the answer does not load", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { exit, asked } = yield* ask("./nope.json");
        expect(asked).toHaveLength(1);
        expect(errorOf(exit).message).toBe(`No service account file at ${workDir}/nope.json.`);
        expect(errorOf(exit).code).toBe(ERROR_CODE.FILE_NOT_FOUND);
        expect(errorOf(exit).exitCode).toBe(1);
      }),
    );
  });

  it.effect("validates the key file before making any request", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { exportRun, platform } = setup({ respond: stubFirebase([[fbUser(0)]]) });
      const exit = yield* exportRun({ serviceAccount: "./nope.json" });
      expect(failureOf(exit)).toBeInstanceOf(MigrateError);
      expect(platform.requests).toHaveLength(0);
    }),
  );

  it.effect("never puts key material in the output", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const { exportRun } = setup({ respond: stubFirebase([[fbUser(0)]], { signIn: {} }) });
      valueOf(yield* exportRun({ serviceAccount: "./sa.json" }));
      expect(captured.err).not.toContain("BEGIN PRIVATE KEY");
      expect(captured.err).not.toContain(account.private_key.slice(40, 80));
    }),
  );

  it.effect("skips the hash-parameter section when nothing has a password", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const { exportRun } = setup({
        respond: stubFirebase([[{ localId: "fb9", phoneNumber: "+1555" }]], { signIn: {} }),
      });
      valueOf(yield* exportRun({ serviceAccount: "./sa.json" }));
      expect(captured.err).toContain("no hash parameters are needed");
    }),
  );
});
