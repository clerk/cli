/**
 * The platform keyring behind the credential store: a lazily loaded
 * `@napi-rs/keyring` binding, with `credentials:` debug lines. Failures never
 * propagate; they are observed for sandbox hints and read as an absent entry.
 */

import { Context, Effect, Layer, Option } from "effect";
import { errorMessage } from "../startup/errors.ts";
import { HostCapability } from "./host-execution.ts";
import { Log } from "./log.ts";
import { CURRENT_VERSION, IS_DEV_BUILD } from "../startup/version.ts";

const KEYCHAIN_SERVICE = "clerk-cli";
const LOCAL_DEV_KEYCHAIN_SERVICE = "clerk-cli-dev";
const RELEASE_MACOS_TEAM_ID = "L8SD6SB282";
const RELEASE_MACOS_IDENTIFIER = "clerk";
const LABEL = "credential keychain entry";

/**
 * One keyring entry, as `@napi-rs/keyring`'s `Entry` exposes it.
 */
export interface KeyringEntry {
  getPassword(): string | null;
  setPassword(password: string): void;
  deletePassword(): boolean;
}

/**
 * The part of the `@napi-rs/keyring` module the Keychain uses.
 */
export interface KeyringBinding {
  readonly Entry: new (service: string, account: string) => KeyringEntry;
}

/**
 * What the Keychain needs from the host process, replaceable in tests.
 */
export interface KeychainHost {
  /**
   * Load the native binding; a rejection means no keyring is available.
   */
  readonly loadBinding: () => Promise<KeyringBinding>;
  readonly platform: NodeJS.Platform;
  readonly version: string | undefined;
  readonly isDevBuild: boolean;
  readonly execPath: string;
  /**
   * Run `codesign -dvvv` against `execPath`, returning its combined output.
   */
  readonly codesign: (execPath: string) => { exitCode: number | null; output: string };
}

/**
 * Whether `codesign -dvvv` output identifies a Clerk-signed release binary.
 */
export function isReleaseSignedMacosBinary(
  cliVersion: string | undefined,
  codesignOutput: string,
): boolean {
  if (!cliVersion) return false;
  return (
    codesignOutput.includes(`TeamIdentifier=${RELEASE_MACOS_TEAM_ID}`) &&
    codesignOutput.includes(`Identifier=${RELEASE_MACOS_IDENTIFIER}`)
  );
}

const liveHost: KeychainHost = {
  loadBinding: async () => import("@napi-rs/keyring"),
  platform: process.platform,
  version: CURRENT_VERSION,
  isDevBuild: IS_DEV_BUILD,
  execPath: process.execPath,
  codesign: (execPath) => {
    const proc = Bun.spawnSync(["codesign", "-dvvv", execPath], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    return {
      exitCode: proc.exitCode,
      output: `${proc.stdout.toString()}${proc.stderr.toString()}`,
    };
  },
};

/**
 * Get, set and delete entries in the platform keyring. An unavailable keyring
 * or a failed operation reads as absent (`None`, or `false` for writes).
 */
export class Keychain extends Context.Service<
  Keychain,
  {
    get(account: string): Effect.Effect<Option.Option<string>>;
    /**
     * Store `value`; `false` when the keyring is unavailable or refused it.
     */
    set(account: string, value: string): Effect.Effect<boolean>;
    /**
     * Delete the entry; `false` when the keyring is unavailable or refused it.
     */
    delete(account: string): Effect.Effect<boolean>;
  }
>()("clerk-cli/lib/Keychain") {
  /**
   * Build the Keychain over an explicit host. The binding and the service
   * name are each resolved on first use and then reused for the run.
   */
  static layerFrom(host: KeychainHost): Layer.Layer<Keychain, never, HostCapability | Log> {
    return Layer.effect(
      Keychain,
      Effect.gen(function* () {
        const capability = yield* HostCapability;
        const log = yield* Log;

        const binding = yield* Effect.cached(
          Effect.tryPromise(host.loadBinding).pipe(Effect.option),
        );

        // On macOS only a Clerk-signed release uses the release namespace;
        // dev builds and other binaries get the local one.
        const service = yield* Effect.cached(
          Effect.gen(function* () {
            if (host.platform !== "darwin") return KEYCHAIN_SERVICE;
            if (host.isDevBuild) {
              yield* log.debug(
                `credentials: using local macOS keychain namespace (service=${LOCAL_DEV_KEYCHAIN_SERVICE}, reason=unversioned-cli)`,
              );
              return LOCAL_DEV_KEYCHAIN_SERVICE;
            }
            const codesign = host.codesign(host.execPath);
            if (
              codesign.exitCode === 0 &&
              isReleaseSignedMacosBinary(host.version, codesign.output)
            ) {
              return KEYCHAIN_SERVICE;
            }
            yield* log.debug(
              `credentials: using local macOS keychain namespace (service=${LOCAL_DEV_KEYCHAIN_SERVICE}, execPath=${host.execPath})`,
            );
            return LOCAL_DEV_KEYCHAIN_SERVICE;
          }),
        );

        const entryOp = <A>(
          mod: KeyringBinding,
          service: string,
          account: string,
          operation: "read" | "write" | "delete",
          use: (entry: KeyringEntry) => A,
        ) =>
          capability.keychain(
            { operation, target: `${service}/${account}`, label: LABEL },
            Effect.try({
              try: () => use(new mod.Entry(service, account)),
              catch: (cause) => cause,
            }),
          );

        const get = Effect.fn("Keychain.get")(function* (account: string) {
          const mod = yield* binding;
          if (Option.isNone(mod)) {
            yield* log.debug("credentials: keyring not available");
            return Option.none<string>();
          }
          const name = yield* service;
          yield* log.debug(`credentials: checking keyring (service=${name}, account=${account})`);
          return yield* entryOp(mod.value, name, account, "read", (entry) =>
            entry.getPassword(),
          ).pipe(
            Effect.tap((value) =>
              log.debug(
                `credentials: ${value ? "found session in keyring" : "no session in keyring"}`,
              ),
            ),
            Effect.map((value) => (value ? Option.some(value) : Option.none<string>())),
            Effect.catch((error) =>
              Effect.as(
                log.debug(`credentials: keyring lookup failed: ${errorMessage(error)}`),
                Option.none<string>(),
              ),
            ),
          );
        });

        const set = Effect.fn("Keychain.set")(function* (account: string, value: string) {
          const mod = yield* binding;
          if (Option.isNone(mod)) return false;
          const name = yield* service;
          yield* log.debug(
            `credentials: storing session in keyring (service=${name}, account=${account})`,
          );
          return yield* entryOp(mod.value, name, account, "write", (entry) =>
            entry.setPassword(value),
          ).pipe(
            Effect.as(true),
            Effect.catch((error) =>
              Effect.as(
                log.debug(
                  `credentials: failed to store session in keyring: ${errorMessage(error)}`,
                ),
                false,
              ),
            ),
          );
        });

        const remove = Effect.fn("Keychain.delete")(function* (account: string) {
          const mod = yield* binding;
          if (Option.isNone(mod)) return false;
          const name = yield* service;
          yield* log.debug(
            `credentials: deleting session from keyring (service=${name}, account=${account})`,
          );
          return yield* entryOp(mod.value, name, account, "delete", (entry) =>
            entry.deletePassword(),
          ).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );
        });

        return Keychain.of({ get, set, delete: remove });
      }),
    );
  }

  /**
   * The keyring for this process: the real binding and build metadata.
   */
  static readonly layer: Layer.Layer<Keychain, never, HostCapability | Log> =
    Keychain.layerFrom(liveHost);
}
