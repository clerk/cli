/**
 * The stored OAuth session.
 *
 * The keychain entry first, then the plaintext credentials file, under
 * per-environment account and file names. The JSON encoding is the one
 * earlier CLI versions wrote, so a session saved by either is visible to the
 * other.
 */

import { dirname, join } from "node:path";
import { Context, Effect, FileSystem, Layer, Option, Schema } from "effect";
import { CREDENTIALS_FILE } from "../startup/constants.ts";
import { Environment } from "./environment.ts";
import { CredentialStoreError } from "./errors.ts";
import { HostCapability } from "./host-execution.ts";
import { Keychain } from "./keychain.ts";
import { Log } from "./log.ts";

const KEYCHAIN_ACCOUNT = "oauth-access-token";

/**
 * The OAuth session as stored by `clerk auth login`.
 */
export const OAuthSession = Schema.Struct({
  accessToken: Schema.String,
  refreshToken: Schema.String,
  expiresAt: Schema.Number,
  tokenType: Schema.String,
});

/**
 * A decoded {@link OAuthSession}.
 */
export type OAuthSession = typeof OAuthSession.Type;

const StoredSession = Schema.fromJsonString(OAuthSession);

const decodeStoredSession = Schema.decodeUnknownOption(StoredSession);

// Keys encode in schema field order, the order `clerk auth login` writes.
const encodeStoredSession = Schema.encodeSync(StoredSession);

/**
 * The stored OAuth session for the active environment.
 */
export class CredentialStore extends Context.Service<CredentialStore>()(
  "clerk-cli/lib/CredentialStore",
  {
    make: Effect.gen(function* () {
      const keychain = yield* Keychain;
      const fs = yield* FileSystem.FileSystem;
      const host = yield* HostCapability;
      const { envName, configDir } = yield* Environment;
      const log = yield* Log;

      const basePath = Option.match(configDir, {
        onNone: () => CREDENTIALS_FILE,
        onSome: (dir) => join(dir, "credentials"),
      });
      const account =
        envName === "production" ? KEYCHAIN_ACCOUNT : `${KEYCHAIN_ACCOUNT}:${envName}`;
      const path = envName === "production" ? basePath : `${basePath}.${envName}`;

      const readFile = Effect.gen(function* () {
        yield* log.debug(`credentials: checking file ${path}`);
        return yield* host
          .homeFs(
            { operation: "read", target: path, label: "credential fallback directory" },
            Effect.gen(function* () {
              if (!(yield* fs.exists(path))) {
                yield* log.debug("credentials: credentials file not found");
                return Option.none<string>();
              }
              const value = (yield* fs.readFileString(path)).trim();
              yield* log.debug(
                `credentials: ${value ? "found session in file" : "credentials file is empty"}`,
              );
              return value ? Option.some(value) : Option.none<string>();
            }),
          )
          .pipe(Effect.mapError((cause) => new CredentialStoreError({ path, cause })));
      });

      const deleteFile = host.homeFs(
        { operation: "delete", target: path, label: "credential fallback directory" },
        Effect.gen(function* () {
          yield* log.debug(`credentials: deleting credentials file ${path}`);
          yield* fs.remove(path).pipe(Effect.ignore);
        }),
      );

      const writeFile = Effect.fn("CredentialStore.writeFile")(function* (value: string) {
        yield* log.debug(`credentials: storing session in file ${path}`);
        yield* host
          .homeFs(
            { operation: "write", target: path, label: "credential fallback directory" },
            Effect.gen(function* () {
              yield* fs.makeDirectory(dirname(path), { recursive: true, mode: 0o700 });
              yield* fs.writeFileString(path, value, { mode: 0o600 });
              // `writeFileString` leaves an existing file's mode alone, so
              // reset it in case it drifted from 0o600.
              yield* fs.chmod(path, 0o600);
            }),
          )
          .pipe(Effect.mapError((cause) => new CredentialStoreError({ path, cause })));
      });

      const store = Effect.fn("CredentialStore.store")(function* (session: OAuthSession) {
        const value = encodeStoredSession(session);
        if (yield* keychain.set(account, value)) return yield* deleteFile;
        return yield* writeFile(value);
      });

      const remove = Effect.andThen(keychain.delete(account), deleteFile);

      const read = Effect.gen(function* () {
        const stored = yield* keychain.get(account);
        if (Option.isSome(stored)) return stored;
        return yield* readFile;
      });

      return {
        /**
         * The raw stored value. A value that is not a session (e.g. a pre-JSON
         * token) still counts as stored credentials.
         */
        read,
        /**
         * The stored value decoded as an {@link OAuthSession}; `None` when nothing
         * is stored or it is not a session.
         */
        session: Effect.map(read, Option.flatMap(decodeStoredSession)),
        /**
         * Save `session`: in the keychain, removing any stale credentials file,
         * or in the credentials file when the keychain refuses it.
         */
        store,
        /**
         * Remove the keychain entry and the credentials file. Never fails; a
         * missing file is nothing to delete.
         */
        delete: remove,
      } as const;
    }),
  },
) {
  static readonly layer: Layer.Layer<
    CredentialStore,
    never,
    Keychain | FileSystem.FileSystem | HostCapability | Environment | Log
  > = Layer.effect(this, this.make);
}
