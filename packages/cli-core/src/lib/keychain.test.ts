import { describe, expect, it, test } from "@effect/vitest";
import { Effect, Layer, Option } from "effect";
import { captureLog, withLogLevel } from "../test/lib/effect.ts";
import { fakeHostCapability } from "../test/lib/host-capability.ts";
import {
  isReleaseSignedMacosBinary,
  Keychain,
  type KeychainHost,
  type KeyringBinding,
} from "./keychain.ts";
import { Log } from "./log.ts";

const ACCOUNT = "oauth-access-token:staging";

const SIGNED = `
Executable=/tmp/clerk
Identifier=clerk
TeamIdentifier=L8SD6SB282
`;

/**
 * An in-memory keyring keyed by `service/account`, recording which services
 * entries were opened against. `fail` makes every entry operation throw.
 */
function fakeKeyring(entries: Record<string, string> = {}, fail?: Error) {
  const services: string[] = [];
  const binding: KeyringBinding = {
    Entry: class {
      private readonly key: string;
      constructor(service: string, account: string) {
        services.push(service);
        this.key = `${service}/${account}`;
      }
      getPassword() {
        if (fail) throw fail;
        return entries[this.key] ?? null;
      }
      setPassword(password: string) {
        if (fail) throw fail;
        entries[this.key] = password;
      }
      deletePassword() {
        if (fail) throw fail;
        return delete entries[this.key];
      }
    },
  };
  return { binding, entries, services };
}

function setup(overrides: Partial<KeychainHost> & { binding?: KeyringBinding | Error } = {}) {
  let codesignCalls = 0;
  const { binding = fakeKeyring().binding, ...rest } = overrides;
  const hostCapability = fakeHostCapability();
  const host: KeychainHost = {
    loadBinding: async () => {
      if (binding instanceof Error) throw binding;
      return binding;
    },
    platform: "linux",
    version: "1.2.3",
    isDevBuild: false,
    execPath: "/usr/local/bin/clerk",
    codesign: () => {
      codesignCalls++;
      return { exitCode: 0, output: SIGNED };
    },
    ...rest,
  };
  const layer = Keychain.layerFrom(host).pipe(
    Layer.provide(hostCapability.layer),
    Layer.provide(Log.layer),
  );
  const run = <A, E>(program: Effect.Effect<A, E, Keychain>) => program.pipe(Effect.provide(layer));
  return { run, hostCapability, codesignCalls: () => codesignCalls };
}

const get = Effect.gen(function* () {
  return yield* (yield* Keychain).get(ACCOUNT);
});

/** The `log.*` output of a test, at debug level. */
const debugOutput = Effect.gen(function* () {
  yield* withLogLevel("debug");
  return yield* captureLog;
});

describe("Keychain", () => {
  describe("an unloadable binding", () => {
    const unavailable = new Error("Cannot find module '@napi-rs/keyring'");

    it.effect("reads as absent", () =>
      Effect.gen(function* () {
        const captured = yield* debugOutput;
        const { run } = setup({ binding: unavailable });

        expect(yield* run(get)).toStrictEqual(Option.none());
        expect(captured.err).toContain("credentials: keyring not available");
      }),
    );

    it.effect("stores and deletes nothing", () =>
      Effect.gen(function* () {
        const { run } = setup({ binding: unavailable });

        const result = yield* run(
          Effect.gen(function* () {
            const keychain = yield* Keychain;
            return {
              stored: yield* keychain.set(ACCOUNT, "value"),
              deleted: yield* keychain.delete(ACCOUNT),
            };
          }),
        );

        expect(result).toStrictEqual({ stored: false, deleted: false });
      }),
    );
  });

  it.effect("returns the stored value", () =>
    Effect.gen(function* () {
      const captured = yield* debugOutput;
      const keyring = fakeKeyring({ [`clerk-cli/${ACCOUNT}`]: "session" });
      const { run, hostCapability } = setup({ binding: keyring.binding });

      expect(yield* run(get)).toStrictEqual(Option.some("session"));
      expect(captured.err).toContain(
        `credentials: checking keyring (service=clerk-cli, account=${ACCOUNT})`,
      );
      expect(captured.err).toContain("credentials: found session in keyring");
      expect(hostCapability.calls).toStrictEqual([
        {
          capability: "keychain",
          details: {
            operation: "read",
            target: `clerk-cli/${ACCOUNT}`,
            label: "credential keychain entry",
          },
          failure: undefined,
        },
      ]);
    }),
  );

  it.effect.each([
    ["missing", {}],
    ["empty", { [`clerk-cli/${ACCOUNT}`]: "" }],
  ] as const)("an %s entry reads as absent", ([, entries]) =>
    Effect.gen(function* () {
      const captured = yield* debugOutput;
      const { run } = setup({ binding: fakeKeyring(entries).binding });

      expect(yield* run(get)).toStrictEqual(Option.none());
      expect(captured.err).toContain("credentials: no session in keyring");
    }),
  );

  it.effect("a failed lookup is observed and reads as absent", () =>
    Effect.gen(function* () {
      const captured = yield* debugOutput;
      const failure = new Error("EACCES: keychain locked");
      const { run, hostCapability } = setup({ binding: fakeKeyring({}, failure).binding });

      expect(yield* run(get)).toStrictEqual(Option.none());
      expect(hostCapability.calls[0]?.failure).toBe(failure);
      expect(captured.err).toContain("credentials: keyring lookup failed: EACCES: keychain locked");
    }),
  );

  it.effect("set then get then delete round-trips through the binding", () =>
    Effect.gen(function* () {
      const captured = yield* debugOutput;
      const keyring = fakeKeyring();
      const { run, hostCapability } = setup({ binding: keyring.binding });

      const result = yield* run(
        Effect.gen(function* () {
          const keychain = yield* Keychain;
          const stored = yield* keychain.set(ACCOUNT, "session");
          const read = yield* keychain.get(ACCOUNT);
          const deleted = yield* keychain.delete(ACCOUNT);
          return { stored, read, deleted, after: yield* keychain.get(ACCOUNT) };
        }),
      );

      expect(result).toStrictEqual({
        stored: true,
        read: Option.some("session"),
        deleted: true,
        after: Option.none(),
      });
      expect(hostCapability.calls.map((call) => call.details.operation)).toStrictEqual([
        "write",
        "read",
        "delete",
        "read",
      ]);
      expect(captured.err).toContain(
        `credentials: storing session in keyring (service=clerk-cli, account=${ACCOUNT})`,
      );
      expect(captured.err).toContain(
        `credentials: deleting session from keyring (service=clerk-cli, account=${ACCOUNT})`,
      );
    }),
  );

  it.effect("failed writes and deletes are observed and report false", () =>
    Effect.gen(function* () {
      const captured = yield* debugOutput;
      const failure = new Error("EACCES: keychain locked");
      const { run, hostCapability } = setup({ binding: fakeKeyring({}, failure).binding });

      const result = yield* run(
        Effect.gen(function* () {
          const keychain = yield* Keychain;
          return {
            stored: yield* keychain.set(ACCOUNT, "session"),
            deleted: yield* keychain.delete(ACCOUNT),
          };
        }),
      );

      expect(result).toStrictEqual({ stored: false, deleted: false });
      expect(hostCapability.calls.map((call) => call.failure)).toStrictEqual([failure, failure]);
      expect(captured.err).toContain(
        "credentials: failed to store session in keyring: EACCES: keychain locked",
      );
    }),
  );

  describe("service name", () => {
    const serviceFor = Effect.fn("serviceFor")(function* (overrides: Partial<KeychainHost>) {
      const keyring = fakeKeyring();
      yield* setup({ binding: keyring.binding, ...overrides }).run(get);
      return keyring.services[0];
    });

    it.effect("is clerk-cli off macOS, even for dev builds", () =>
      Effect.gen(function* () {
        expect(yield* serviceFor({ platform: "linux", isDevBuild: true })).toBe("clerk-cli");
      }),
    );

    it.effect("is clerk-cli-dev for a macOS dev build", () =>
      Effect.gen(function* () {
        const captured = yield* debugOutput;
        expect(yield* serviceFor({ platform: "darwin", isDevBuild: true })).toBe("clerk-cli-dev");
        expect(captured.err).toContain(
          "credentials: using local macOS keychain namespace (service=clerk-cli-dev, reason=unversioned-cli)",
        );
      }),
    );

    it.effect("is clerk-cli for a Clerk-signed macOS release build", () =>
      Effect.gen(function* () {
        expect(yield* serviceFor({ platform: "darwin" })).toBe("clerk-cli");
      }),
    );

    it.effect.each([
      ["codesign fails", { exitCode: 1, output: SIGNED }],
      ["the binary is signed by someone else", { exitCode: 0, output: "TeamIdentifier=OTHER" }],
    ] as const)("is clerk-cli-dev for a macOS release build when %s", ([, codesign]) =>
      Effect.gen(function* () {
        const captured = yield* debugOutput;
        expect(yield* serviceFor({ platform: "darwin", codesign: () => codesign })).toBe(
          "clerk-cli-dev",
        );
        expect(captured.err).toContain(
          "credentials: using local macOS keychain namespace (service=clerk-cli-dev, execPath=/usr/local/bin/clerk)",
        );
      }),
    );

    it.effect("is resolved once per run", () =>
      Effect.gen(function* () {
        const { run, codesignCalls } = setup({ platform: "darwin" });

        yield* run(Effect.andThen(get, get));

        expect(codesignCalls()).toBe(1);
      }),
    );
  });
});

describe("isReleaseSignedMacosBinary", () => {
  test("returns false for unversioned dev builds", () => {
    expect(isReleaseSignedMacosBinary(undefined, SIGNED)).toBe(false);
  });

  test("returns true for Clerk-signed release binaries", () => {
    const output = `
Executable=/tmp/clerk
Identifier=clerk
Authority=Developer ID Application: Clerk, Inc (L8SD6SB282)
TeamIdentifier=L8SD6SB282
`;

    expect(isReleaseSignedMacosBinary("1.2.3", output)).toBe(true);
  });

  test("returns false for non-Clerk-signed binaries", () => {
    const output = `
Executable=/opt/homebrew/bin/bun
Identifier=bun
Authority=Developer ID Application: Oven SH (7FRXF46ZSN)
TeamIdentifier=7FRXF46ZSN
`;

    expect(isReleaseSignedMacosBinary("1.2.3", output)).toBe(false);
  });

  test("returns false when the identifier does not match Clerk", () => {
    const output = `
Executable=/tmp/not-clerk
Identifier=not-clerk
TeamIdentifier=L8SD6SB282
`;

    expect(isReleaseSignedMacosBinary("1.2.3", output)).toBe(false);
  });
});
