/**
 * Keyless (accountless) applications on the Effect code path: creating one,
 * writing its keys and the breadcrumb that lets `clerk auth login` claim it,
 * and where `clerk open` finds an unclaimed application's claim link.
 */

import { join } from "node:path";
import { Clock, Context, Effect, FileSystem, Layer, Option, Schema } from "effect";
import { HttpClientRequest } from "effect/http";
import { Environment, optionalEnv } from "./environment.ts";
import {
  BapiRequestError,
  BapiResponseError,
  BapiTimeoutError,
  ProjectFileError,
} from "./errors.ts";
import { ClerkHttpClient, isOkStatus } from "./fetch.ts";
import type { KeylessTemplate } from "../startup/keyless.ts";
import { Git } from "./git.ts";
import { Log } from "./log.ts";
import { ProjectFiles } from "./project-files.ts";

const BREADCRUMB_DIR = ".clerk";
const BREADCRUMB_FILE = "keyless.json";

/**
 * Attribution written to `applications.from_source` for apps `clerk init`
 * creates. Data reads it as `from_source` to count CLI onboarding. Automated
 * runs (agent evals, CI) should set `CLERK_ACCOUNTLESS_SOURCE` (e.g. `clerk-eval`)
 * to keep their apps out of those metrics. It is an env var rather than a flag so
 * an agent following the public setup prompt never sees it. The backend accepts
 * any value matching `^[a-z0-9._-]{1,36}$` and rejects anything else with a 422.
 */
const DEFAULT_ACCOUNTLESS_SOURCE = "cli";

/**
 * Where a Clerk SDK in keyless mode writes the app it created:
 * `{ publishableKey, secretKey, claimUrl, apiKeysUrl }`.
 */
export const SDK_KEYLESS_FILE = [".clerk", ".tmp", "keyless.json"];

const CREATE_TIMEOUT_SECONDS = 15;

// The keys are optional here so that `clerk init` can name the one Clerk
// left out, rather than reporting an unreadable response.
const AccountlessApp = Schema.Struct({
  publishable_key: Schema.optional(Schema.String),
  secret_key: Schema.optional(Schema.String),
  // Optional as on main: without it the keys are still written, and init
  // then warns that it couldn't record the claim.
  claim_url: Schema.optional(Schema.String),
});

/**
 * A newly created accountless application: its development keys, and where
 * to claim it.
 */
export type AccountlessApp = typeof AccountlessApp.Type;

/**
 * Development keys to write into a project's env file.
 */
export interface KeylessKeys {
  readonly publishableKey: string;
  readonly secretKey: string;
}

const KeylessBreadcrumbShape = Schema.Struct({
  claimToken: Schema.String,
  createdAt: Schema.String,
});

/**
 * The claim token a keyless project was started with.
 */
export type KeylessBreadcrumb = typeof KeylessBreadcrumbShape.Type;

/**
 * Where an unclaimed keyless application can be claimed.
 */
export interface KeylessClaimDestination {
  readonly url: string;
  /**
   * The file the claim link came from, for display.
   */
  readonly source: string;
}

const JsonValue = Schema.fromJsonString(Schema.Unknown);
const isKeylessBreadcrumb = Schema.is(KeylessBreadcrumbShape);

/**
 * The keyless breadcrumb in a project directory, and the claim link it (or the
 * SDK's own keyless file) leads to. Reading never fails: an unreadable file
 * reads as none, and clearing is idempotent.
 */
export class Keyless extends Context.Service<Keyless>()("clerk-cli/lib/Keyless", {
  make: Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const log = yield* Log;
    const environment = yield* Environment;
    const files = yield* ProjectFiles;
    const git = yield* Git;
    const client = (yield* ClerkHttpClient).client("bapi");

    const breadcrumbPath = (cwd: string) => join(cwd, BREADCRUMB_DIR, BREADCRUMB_FILE);

    const clear = (cwd: string) =>
      fs.remove(breadcrumbPath(cwd)).pipe(
        Effect.andThen(log.debug("Cleared accountless breadcrumb")),
        // idempotent
        Effect.ignore,
      );

    const readJson = (cwd: string) =>
      fs
        .readFileString(breadcrumbPath(cwd))
        .pipe(Effect.flatMap(Schema.decodeUnknownEffect(JsonValue)), Effect.option);

    const peek = Effect.fn("Keyless.peek")(function* (cwd: string) {
      return Option.filter(yield* readJson(cwd), isKeylessBreadcrumb);
    });

    const read = Effect.fn("Keyless.read")(function* (cwd: string) {
      const data = yield* readJson(cwd);
      if (Option.isNone(data)) return Option.none<KeylessBreadcrumb>();
      if (isKeylessBreadcrumb(data.value)) return Option.some(data.value);

      yield* log.warn("Keyless breadcrumb file has wrong shape; clearing it to allow fresh setup.");
      yield* clear(cwd);
      return Option.none<KeylessBreadcrumb>();
    });

    const write = Effect.fn("Keyless.write")(function* (cwd: string, claimToken: string) {
      yield* git.ensureGitignoreEntry(cwd, `${BREADCRUMB_DIR}/`);

      const path = breadcrumbPath(cwd);
      const breadcrumb: KeylessBreadcrumb = {
        claimToken,
        createdAt: new Date(yield* Clock.currentTimeMillis).toISOString(),
      };
      yield* fs.makeDirectory(join(cwd, BREADCRUMB_DIR), { recursive: true }).pipe(
        Effect.andThen(fs.writeFileString(path, `${JSON.stringify(breadcrumb, null, 2)}\n`)),
        Effect.mapError((cause) => new ProjectFileError({ path, cause })),
      );
      yield* log.debug(`Wrote accountless breadcrumb to ${BREADCRUMB_DIR}/${BREADCRUMB_FILE}`);
    });

    /**
     * The SDK writes its own full `claimUrl` (already pointed at the right
     * dashboard host) into this file. It's written by another process, so
     * untrusted. The browser launcher on Windows runs `cmd /c start "" "<url>"`,
     * so only https goes through, and only as the parsed URL's `href`, which
     * percent-encodes quotes and spaces: no raw `"` can end the argument.
     */
    const readSdkClaimUrl = Effect.fn("Keyless.readSdkClaimUrl")(
      function* (cwd: string) {
        const path = join(cwd, ...SDK_KEYLESS_FILE);
        if (!(yield* fs.exists(path))) return Option.none<string>();
        const parsed = yield* fs
          .readFileString(path)
          .pipe(Effect.flatMap(Schema.decodeUnknownEffect(JsonValue)));
        const claimUrl =
          typeof parsed === "object" && parsed !== null && "claimUrl" in parsed
            ? parsed.claimUrl
            : undefined;
        if (typeof claimUrl !== "string" || !claimUrl) return Option.none<string>();
        const url = URL.parse(claimUrl);
        if (url?.protocol !== "https:") {
          yield* log.debug(`keyless: ignoring non-https claimUrl in ${SDK_KEYLESS_FILE.join("/")}`);
          return Option.none<string>();
        }
        return Option.some(url.href);
      },
      // A half-written file during an SDK refresh isn't worth failing over.
      Effect.orElseSucceed(() => Option.none<string>()),
    );

    const claimDestination = Effect.fn("Keyless.claimDestination")(function* (cwd: string) {
      const sdkClaimUrl = yield* readSdkClaimUrl(cwd);
      if (Option.isSome(sdkClaimUrl)) {
        return Option.some<KeylessClaimDestination>({
          url: sdkClaimUrl.value,
          source: SDK_KEYLESS_FILE.join("/"),
        });
      }

      const breadcrumb = yield* read(cwd);
      if (Option.isNone(breadcrumb)) return Option.none<KeylessClaimDestination>();
      return Option.some<KeylessClaimDestination>({
        url: environment.claimUrl(breadcrumb.value.claimToken),
        source: `${BREADCRUMB_DIR}/${BREADCRUMB_FILE}`,
      });
    });

    // `CLERK_ACCOUNTLESS_SOURCE`, trimmed, else {@link DEFAULT_ACCOUNTLESS_SOURCE}.
    const accountlessSource = Effect.gen(function* () {
      const override = Option.getOrUndefined(
        yield* optionalEnv("CLERK_ACCOUNTLESS_SOURCE"),
      )?.trim();
      if (!override) return DEFAULT_ACCOUNTLESS_SOURCE;
      yield* log.debug(`bapi: accountless source=${override} (from CLERK_ACCOUNTLESS_SOURCE)`);
      return override;
    });

    // Debug logging lives in ClerkHttpClient; don't add it here.
    const createAccountlessApp = Effect.fn("Keyless.createAccountlessApp")(function* (
      framework?: string,
      template?: KeylessTemplate,
    ) {
      const url = `${environment.bapiBaseUrl}/v1/accountless_applications`;
      const source = yield* accountlessSource;
      const request = HttpClientRequest.post(url).pipe(
        HttpClientRequest.acceptJson,
        HttpClientRequest.setHeaders(framework ? { "Clerk-Framework": framework } : {}),
        HttpClientRequest.bodyUrlParams({ source, ...(template && { template }) }),
      );
      const response = yield* client.execute(request).pipe(
        Effect.timeoutOrElse({
          duration: `${CREATE_TIMEOUT_SECONDS} seconds`,
          orElse: () => Effect.fail(new BapiTimeoutError({ url, seconds: CREATE_TIMEOUT_SECONDS })),
        }),
      );
      const text = yield* response.text;
      if (!isOkStatus(response)) {
        return yield* new BapiRequestError({ status: response.status, body: text, url });
      }
      return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(AccountlessApp))(text).pipe(
        Effect.mapError(
          () => new BapiResponseError({ message: "Unexpected accountless application response." }),
        ),
      );
    });

    const writeKeys = Effect.fn("Keyless.writeKeys")(function* (cwd: string, keys: KeylessKeys) {
      const envFile = yield* files.envFile(cwd);
      yield* files.mergeEnvFile(join(cwd, envFile), {
        [yield* files.publishableKeyName(cwd)]: keys.publishableKey,
        [yield* files.secretKeyName(cwd)]: keys.secretKey,
      });
      yield* log.info(`Environment variables written to ${envFile}`);
    });

    return {
      /**
       * Create an accountless application through BAPI's public endpoint,
       * telling it which `framework` asked and which application `template`
       * to pre-configure. Gives up after 15 seconds.
       */
      createAccountlessApp,
      /**
       * Merge `keys` into the env file the project's framework prefers, under
       * the framework's key names.
       */
      writeKeys,
      /**
       * The breadcrumb in `cwd`. Missing or malformed JSON reads as `None`; a
       * file of the wrong shape is cleared with a warning so a fresh setup can
       * replace it.
       */
      read,
      /**
       * {@link read} with no side effects: no warning, and a file of the
       * wrong shape is left in place. For paths that only report state
       * (`doctor`), which must leave the project exactly as found.
       */
      peek,
      /**
       * Record `claimToken` as `cwd`'s breadcrumb, first making sure `.clerk/`
       * is gitignored so the token is never committed.
       */
      write,
      /**
       * Remove the breadcrumb from `cwd`, if there is one.
       */
      clear,
      /**
       * The claim URL a Clerk SDK in keyless mode wrote to
       * `.clerk/.tmp/keyless.json`, as its parsed `href`, when it is
       * well-formed https. `clerk open` opens it, and the `not_linked` advice
       * recommends `clerk open` only when it exists. Never fails.
       */
      sdkClaimUrl: readSdkClaimUrl,
      /**
       * The claim link for an unclaimed keyless application in `cwd`: the
       * SDK's own `.clerk/.tmp/keyless.json` URL ({@link sdkClaimUrl}), else one rebuilt
       * from the breadcrumb `clerk init --accountless` writes, on the active
       * dashboard. `None` when neither has one.
       */
      claimDestination,
    } as const;
  }),
}) {
  static readonly layer: Layer.Layer<
    Keyless,
    never,
    FileSystem.FileSystem | Log | Environment | ProjectFiles | ClerkHttpClient | Git
  > = Layer.effect(this, this.make);
}
