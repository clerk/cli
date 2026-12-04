import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Effect, Layer, Option } from "effect";
import { fakeHostCapability } from "../test/lib/host-capability.ts";
import { useCaptureLog } from "../test/lib/stubs.ts";
import {
  isReleaseSignedMacosBinary,
  Keychain,
  type KeychainHost,
  type KeyringBinding,
} from "./keychain.ts";
import { setLogLevel } from "../startup/log.ts";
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
  const run = <A, E>(program: Effect.Effect<A, E, Keychain>) =>
    Effect.runPromise(program.pipe(Effect.provide(layer)));
  return { run, hostCapability, codesignCalls: () => codesignCalls };
}

const get = Effect.gen(function* () {
  return yield* (yield* Keychain).get(ACCOUNT);
});

describe("Keychain", () => {
  const captured = useCaptureLog();

  beforeEach(() => {
    setLogLevel("debug");
  });

  afterEach(() => {
    setLogLevel("info");
  });

  describe("an unloadable binding", () => {
    const unavailable = new Error("Cannot find module '@napi-rs/keyring'");

    test("reads as absent", async () => {
      const { run } = setup({ binding: unavailable });

      expect(await run(get)).toStrictEqual(Option.none());
      expect(captured.err).toContain("credentials: keyring not available");
    });

    test("stores and deletes nothing", async () => {
      const { run } = setup({ binding: unavailable });

      const result = await run(
        Effect.gen(function* () {
          const keychain = yield* Keychain;
          return {
            stored: yield* keychain.set(ACCOUNT, "value"),
            deleted: yield* keychain.delete(ACCOUNT),
          };
        }),
      );

      expect(result).toStrictEqual({ stored: false, deleted: false });
    });
  });

  test("returns the stored value", async () => {
    const keyring = fakeKeyring({ [`clerk-cli/${ACCOUNT}`]: "session" });
    const { run, hostCapability } = setup({ binding: keyring.binding });

    expect(await run(get)).toStrictEqual(Option.some("session"));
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
  });

  test.each([
    ["missing", {}],
    ["empty", { [`clerk-cli/${ACCOUNT}`]: "" }],
  ])("an %s entry reads as absent", async (_, entries) => {
    const { run } = setup({ binding: fakeKeyring(entries).binding });

    expect(await run(get)).toStrictEqual(Option.none());
    expect(captured.err).toContain("credentials: no session in keyring");
  });

  test("a failed lookup is observed and reads as absent", async () => {
    const failure = new Error("EACCES: keychain locked");
    const { run, hostCapability } = setup({ binding: fakeKeyring({}, failure).binding });

    expect(await run(get)).toStrictEqual(Option.none());
    expect(hostCapability.calls[0]?.failure).toBe(failure);
    expect(captured.err).toContain("credentials: keyring lookup failed: EACCES: keychain locked");
  });

  test("set then get then delete round-trips through the binding", async () => {
    const keyring = fakeKeyring();
    const { run, hostCapability } = setup({ binding: keyring.binding });

    const result = await run(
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
  });

  test("failed writes and deletes are observed and report false", async () => {
    const failure = new Error("EACCES: keychain locked");
    const { run, hostCapability } = setup({ binding: fakeKeyring({}, failure).binding });

    const result = await run(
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
  });

  describe("service name", () => {
    const serviceFor = async (overrides: Partial<KeychainHost>) => {
      const keyring = fakeKeyring();
      await setup({ binding: keyring.binding, ...overrides }).run(get);
      return keyring.services[0];
    };

    test("is clerk-cli off macOS, even for dev builds", async () => {
      expect(await serviceFor({ platform: "linux", isDevBuild: true })).toBe("clerk-cli");
    });

    test("is clerk-cli-dev for a macOS dev build", async () => {
      expect(await serviceFor({ platform: "darwin", isDevBuild: true })).toBe("clerk-cli-dev");
      expect(captured.err).toContain(
        "credentials: using local macOS keychain namespace (service=clerk-cli-dev, reason=unversioned-cli)",
      );
    });

    test("is clerk-cli for a Clerk-signed macOS release build", async () => {
      expect(await serviceFor({ platform: "darwin" })).toBe("clerk-cli");
    });

    test.each([
      ["codesign fails", { exitCode: 1, output: SIGNED }],
      ["the binary is signed by someone else", { exitCode: 0, output: "TeamIdentifier=OTHER" }],
    ])("is clerk-cli-dev for a macOS release build when %s", async (_, codesign) => {
      expect(await serviceFor({ platform: "darwin", codesign: () => codesign })).toBe(
        "clerk-cli-dev",
      );
      expect(captured.err).toContain(
        "credentials: using local macOS keychain namespace (service=clerk-cli-dev, execPath=/usr/local/bin/clerk)",
      );
    });

    test("is resolved once per run", async () => {
      const { run, codesignCalls } = setup({ platform: "darwin" });

      await run(Effect.andThen(get, get));

      expect(codesignCalls()).toBe(1);
    });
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
