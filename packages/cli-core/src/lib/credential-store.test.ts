import { describe, expect, it } from "@effect/vitest";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import { Effect, Exit, FileSystem, Layer, Option, PlatformError } from "effect";
import { captureLog, withLogLevel } from "../test/lib/effect.ts";
import { fakeHostCapability } from "../test/lib/host-capability.ts";
import { fakeEnvironment } from "../test/lib/platform.ts";
import { CREDENTIALS_FILE } from "../startup/constants.ts";
import { CredentialStore, type OAuthSession } from "./credential-store.ts";
import { CredentialStoreError } from "./errors.ts";
import { Keychain } from "./keychain.ts";
import { Log } from "./log.ts";

const CONFIG_DIR = "/fake-clerk";

/**
 * A session exactly as earlier CLI versions encode it.
 */
const LEGACY_SESSION = JSON.stringify({
  accessToken: "oat_1",
  refreshToken: "ort_1",
  expiresAt: 1_900_000_000_000,
  tokenType: "Bearer",
});

/**
 * A Keychain over a map of account to value, recording the accounts read.
 * `set` stores into the map unless `refuseWrites`, which reads as an
 * unavailable keyring.
 */
function fakeKeychain(entries: Record<string, string>, refuseWrites: boolean) {
  const reads: string[] = [];
  const deletes: string[] = [];
  const layer = Layer.succeed(
    Keychain,
    Keychain.of({
      get: (account) =>
        Effect.sync(() => {
          reads.push(account);
          return Option.fromNullishOr(entries[account]);
        }),
      set: (account, value) =>
        Effect.sync(() => {
          if (refuseWrites) return false;
          entries[account] = value;
          return true;
        }),
      delete: (account) =>
        Effect.sync(() => {
          deletes.push(account);
          return delete entries[account];
        }),
    }),
  );
  return { reads, deletes, entries, layer };
}

const notFound = (method: string, path: string) =>
  PlatformError.systemError({
    _tag: "NotFound",
    module: "FileSystem",
    method,
    pathOrDescriptor: path,
  });

/**
 * A FileSystem over the files given, keyed by path. Writes and removals
 * update `files`, and every mutating call is recorded in `ops`.
 */
function fakeFs(files: Record<string, string>) {
  const ops: string[] = [];
  const fs = FileSystem.makeNoop({
    exists: (path) => Effect.succeed(path in files),
    readFileString: (path) => {
      const contents = files[path];
      return contents === undefined
        ? Effect.fail(notFound("readFileString", path))
        : Effect.succeed(contents);
    },
    makeDirectory: (path, options) =>
      Effect.sync(() => {
        ops.push(
          `mkdir ${path} recursive=${options?.recursive} mode=${options?.mode?.toString(8)}`,
        );
      }),
    writeFileString: (path, data, options) =>
      Effect.sync(() => {
        ops.push(`write ${path} mode=${options?.mode?.toString(8)}`);
        files[path] = data;
      }),
    chmod: (path, mode) =>
      Effect.sync(() => {
        ops.push(`chmod ${path} mode=${mode.toString(8)}`);
      }),
    remove: (path) =>
      Effect.suspend(() => {
        ops.push(`remove ${path}`);
        if (!(path in files)) return Effect.fail(notFound("remove", path));
        delete files[path];
        return Effect.void;
      }),
  });
  return { fs, files, ops };
}

function setup(options: {
  keychain?: Record<string, string>;
  refuseKeychainWrites?: boolean;
  files?: Record<string, string>;
  fs?: FileSystem.FileSystem;
  envName?: string;
  configDir?: Option.Option<string>;
}) {
  const keychain = fakeKeychain(options.keychain ?? {}, options.refuseKeychainWrites ?? false);
  const files = fakeFs(options.files ?? {});
  const hostCapability = fakeHostCapability();
  const layer = CredentialStore.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        keychain.layer,
        hostCapability.layer,
        Layer.succeed(FileSystem.FileSystem, options.fs ?? files.fs),
        fakeEnvironment({
          envName: options.envName ?? "production",
          configDir: options.configDir ?? Option.some(CONFIG_DIR),
        }),
        Log.layer,
      ),
    ),
  );
  const run = <A, E>(program: Effect.Effect<A, E, CredentialStore>) =>
    Effect.exit(program.pipe(Effect.provide(layer)));
  return {
    run,
    keychain,
    keychainReads: keychain.reads,
    files: files.files,
    fsOps: files.ops,
    hostCapability,
  };
}

const read = Effect.gen(function* () {
  return yield* (yield* CredentialStore).read;
});

const session = Effect.gen(function* () {
  return yield* (yield* CredentialStore).session;
});

/** The `log.*` output of a test, at debug level. */
const debugOutput = Effect.gen(function* () {
  yield* withLogLevel("debug");
  return yield* captureLog;
});

/** A real temporary config directory, removed when the scope closes. */
const tempConfigDir = Effect.acquireRelease(
  Effect.promise(() => mkdtemp(join(tmpdir(), "clerk-credential-store-effect-"))),
  (dir) => Effect.promise(() => rm(dir, { recursive: true, force: true })),
);

/** The real FileSystem. */
const realFs = Effect.gen(function* () {
  return yield* FileSystem.FileSystem;
}).pipe(Effect.provide(BunFileSystem.layer));

describe("CredentialStore", () => {
  it.effect("a keychain hit wins without reading the file", () =>
    Effect.gen(function* () {
      const captured = yield* debugOutput;
      const { run, hostCapability } = setup({
        keychain: { "oauth-access-token": LEGACY_SESSION },
        files: { [`${CONFIG_DIR}/credentials`]: "file-session" },
      });

      expect(yield* run(read)).toStrictEqual(Exit.succeed(Option.some(LEGACY_SESSION)));
      expect(hostCapability.calls).toStrictEqual([]);
      expect(captured.err).not.toContain("credentials: checking file");
    }),
  );

  it.effect("falls back to the credentials file, trimmed", () =>
    Effect.gen(function* () {
      const captured = yield* debugOutput;
      const path = `${CONFIG_DIR}/credentials`;
      const { run, hostCapability } = setup({ files: { [path]: `${LEGACY_SESSION}\n` } });

      expect(yield* run(read)).toStrictEqual(Exit.succeed(Option.some(LEGACY_SESSION)));
      expect(hostCapability.calls).toStrictEqual([
        {
          capability: "homeFs",
          details: { operation: "read", target: path, label: "credential fallback directory" },
          failure: undefined,
        },
      ]);
      expect(captured.err).toContain(`credentials: checking file ${path}`);
      expect(captured.err).toContain("credentials: found session in file");
    }),
  );

  it.effect("no keychain entry and no file reads as none", () =>
    Effect.gen(function* () {
      const captured = yield* debugOutput;
      const { run } = setup({});

      expect(yield* run(read)).toStrictEqual(Exit.succeed(Option.none()));
      expect(captured.err).toContain("credentials: credentials file not found");
    }),
  );

  it.effect("a blank credentials file reads as none", () =>
    Effect.gen(function* () {
      const captured = yield* debugOutput;
      const { run } = setup({ files: { [`${CONFIG_DIR}/credentials`]: "  \n" } });

      expect(yield* run(read)).toStrictEqual(Exit.succeed(Option.none()));
      expect(captured.err).toContain("credentials: credentials file is empty");
    }),
  );

  it.effect("a non-production environment uses its own account and file", () =>
    Effect.gen(function* () {
      const captured = yield* debugOutput;
      const path = `${CONFIG_DIR}/credentials.staging`;
      const { run, keychainReads } = setup({
        envName: "staging",
        files: { [path]: LEGACY_SESSION },
      });

      expect(yield* run(read)).toStrictEqual(Exit.succeed(Option.some(LEGACY_SESSION)));
      expect(keychainReads).toStrictEqual(["oauth-access-token:staging"]);
      expect(captured.err).toContain(`credentials: checking file ${path}`);
    }),
  );

  it.effect("with no config dir the file is the default credentials file", () =>
    Effect.gen(function* () {
      const captured = yield* debugOutput;
      const { run } = setup({ configDir: Option.none() });

      yield* run(read);

      expect(captured.err).toContain(`credentials: checking file ${CREDENTIALS_FILE}`);
    }),
  );

  it.effect("a file read failure is a CredentialStoreError", () =>
    Effect.gen(function* () {
      const path = `${CONFIG_DIR}/credentials`;
      const failure = PlatformError.systemError({
        _tag: "PermissionDenied",
        module: "FileSystem",
        method: "readFileString",
        pathOrDescriptor: path,
      });
      const { run, hostCapability } = setup({
        fs: FileSystem.makeNoop({
          exists: () => Effect.succeed(true),
          readFileString: () => Effect.fail(failure),
        }),
      });

      expect(Exit.findErrorOption(yield* run(read))).toStrictEqual(
        Option.some(new CredentialStoreError({ path, cause: failure })),
      );
      expect(hostCapability.calls[0]?.failure).toBe(failure);
    }),
  );

  describe("session", () => {
    it.effect("decodes a session in the legacy encoding", () =>
      Effect.gen(function* () {
        const { run } = setup({ keychain: { "oauth-access-token": LEGACY_SESSION } });

        expect(yield* run(session)).toStrictEqual(
          Exit.succeed(
            Option.some({
              accessToken: "oat_1",
              refreshToken: "ort_1",
              expiresAt: 1_900_000_000_000,
              tokenType: "Bearer",
            }),
          ),
        );
      }),
    );

    it.effect.each([
      ["a pre-JSON raw token", "oat_raw"],
      ["JSON missing a field", JSON.stringify({ accessToken: "oat_1", refreshToken: "ort_1" })],
    ] as const)("%s is not a session", ([, stored]) =>
      Effect.gen(function* () {
        const { run } = setup({ keychain: { "oauth-access-token": stored } });

        expect(yield* run(session)).toStrictEqual(Exit.succeed(Option.none()));
      }),
    );

    it.effect("nothing stored is no session", () =>
      Effect.gen(function* () {
        const { run } = setup({});

        expect(yield* run(session)).toStrictEqual(Exit.succeed(Option.none()));
      }),
    );
  });

  describe("store", () => {
    // Deliberately not in the legacy key order: the encoding fixes it.
    const SESSION: OAuthSession = {
      tokenType: "Bearer",
      expiresAt: 1_900_000_000_000,
      refreshToken: "ort_1",
      accessToken: "oat_1",
    };
    const PATH = `${CONFIG_DIR}/credentials`;

    const store = (value: OAuthSession) =>
      Effect.gen(function* () {
        return yield* (yield* CredentialStore).store(value);
      });

    it.effect("saves to the keychain in the legacy encoding and removes a stale file", () =>
      Effect.gen(function* () {
        const captured = yield* debugOutput;
        const { run, keychain, files, hostCapability } = setup({
          files: { [PATH]: "stale-session" },
        });

        expect(yield* run(store(SESSION))).toStrictEqual(Exit.succeed(undefined));
        expect(keychain.entries).toStrictEqual({ "oauth-access-token": LEGACY_SESSION });
        expect(files).toStrictEqual({});
        expect(hostCapability.calls).toStrictEqual([
          {
            capability: "homeFs",
            details: { operation: "delete", target: PATH, label: "credential fallback directory" },
            failure: undefined,
          },
        ]);
        expect(captured.err).toContain(`credentials: deleting credentials file ${PATH}`);
        expect(captured.err).not.toContain("credentials: storing session in file");
      }),
    );

    it.effect("a non-finite expiry is saved as null, as the legacy JSON.stringify writes it", () =>
      Effect.gen(function* () {
        const { run, keychain } = setup({});
        const value = { ...SESSION, expiresAt: Number.NaN };

        yield* run(store(value));

        expect(keychain.entries).toStrictEqual({
          "oauth-access-token":
            '{"accessToken":"oat_1","refreshToken":"ort_1","expiresAt":null,"tokenType":"Bearer"}',
        });
      }),
    );

    it.effect("a missing stale file is not an error", () =>
      Effect.gen(function* () {
        const { run, fsOps } = setup({});

        expect(yield* run(store(SESSION))).toStrictEqual(Exit.succeed(undefined));
        expect(fsOps).toStrictEqual([`remove ${PATH}`]);
      }),
    );

    it.effect("falls back to a 0600 file in a 0700 directory when the keychain refuses", () =>
      Effect.gen(function* () {
        const captured = yield* debugOutput;
        const { run, keychain, files, fsOps, hostCapability } = setup({
          refuseKeychainWrites: true,
        });

        expect(yield* run(store(SESSION))).toStrictEqual(Exit.succeed(undefined));
        expect(keychain.entries).toStrictEqual({});
        expect(files).toStrictEqual({ [PATH]: LEGACY_SESSION });
        expect(fsOps).toStrictEqual([
          `mkdir ${CONFIG_DIR} recursive=true mode=700`,
          `write ${PATH} mode=600`,
          `chmod ${PATH} mode=600`,
        ]);
        expect(hostCapability.calls).toStrictEqual([
          {
            capability: "homeFs",
            details: { operation: "write", target: PATH, label: "credential fallback directory" },
            failure: undefined,
          },
        ]);
        expect(captured.err).toContain(`credentials: storing session in file ${PATH}`);
      }),
    );

    it.effect("a non-production environment saves to its own account and file", () =>
      Effect.gen(function* () {
        const path = `${CONFIG_DIR}/credentials.staging`;
        const keychainRun = setup({ envName: "staging" });
        const fileRun = setup({ envName: "staging", refuseKeychainWrites: true });

        yield* keychainRun.run(store(SESSION));
        yield* fileRun.run(store(SESSION));

        expect(Object.keys(keychainRun.keychain.entries)).toStrictEqual([
          "oauth-access-token:staging",
        ]);
        expect(keychainRun.fsOps).toStrictEqual([`remove ${path}`]);
        expect(Object.keys(fileRun.files)).toStrictEqual([path]);
      }),
    );

    it.effect("a file write failure is a CredentialStoreError", () =>
      Effect.gen(function* () {
        const failure = PlatformError.systemError({
          _tag: "PermissionDenied",
          module: "FileSystem",
          method: "writeFileString",
          pathOrDescriptor: PATH,
        });
        const { run, hostCapability } = setup({
          refuseKeychainWrites: true,
          fs: FileSystem.makeNoop({
            makeDirectory: () => Effect.void,
            writeFileString: () => Effect.fail(failure),
          }),
        });

        expect(Exit.findErrorOption(yield* run(store(SESSION)))).toStrictEqual(
          Option.some(new CredentialStoreError({ path: PATH, cause: failure })),
        );
        expect(hostCapability.calls[0]?.failure).toBe(failure);
      }),
    );
  });

  describe("delete", () => {
    const PATH = `${CONFIG_DIR}/credentials`;

    const remove = Effect.gen(function* () {
      return yield* (yield* CredentialStore).delete;
    });

    it.effect("removes the keychain entry, then the file", () =>
      Effect.gen(function* () {
        const captured = yield* debugOutput;
        const { run, keychain, files, hostCapability } = setup({
          keychain: { "oauth-access-token": LEGACY_SESSION },
          files: { [PATH]: LEGACY_SESSION },
        });

        expect(yield* run(remove)).toStrictEqual(Exit.succeed(undefined));
        expect(keychain.deletes).toStrictEqual(["oauth-access-token"]);
        expect(keychain.entries).toStrictEqual({});
        expect(files).toStrictEqual({});
        expect(hostCapability.calls.map((call) => call.details)).toStrictEqual([
          { operation: "delete", target: PATH, label: "credential fallback directory" },
        ]);
        expect(captured.err).toContain(`credentials: deleting credentials file ${PATH}`);
      }),
    );

    it.effect("succeeds when nothing is stored, without observing a failure", () =>
      Effect.gen(function* () {
        const { run, keychain, hostCapability } = setup({});

        expect(yield* run(remove)).toStrictEqual(Exit.succeed(undefined));
        expect(keychain.deletes).toStrictEqual(["oauth-access-token"]);
        expect(hostCapability.calls[0]?.failure).toBeUndefined();
      }),
    );
  });

  describe("compatibility with earlier CLI versions, through a real credentials file", () => {
    it.effect("a session the store wrote is plain JSON, as earlier versions read it", () =>
      Effect.gen(function* () {
        const value: OAuthSession = {
          accessToken: "oat_effect",
          refreshToken: "ort_effect",
          expiresAt: 1_900_000_000_000,
          tokenType: "Bearer",
        };
        const configDir = yield* tempConfigDir;
        const { run } = setup({
          refuseKeychainWrites: true,
          fs: yield* realFs,
          configDir: Option.some(configDir),
        });

        yield* run(
          Effect.gen(function* () {
            return yield* (yield* CredentialStore).store(value);
          }),
        );

        const path = join(configDir, "credentials");
        expect((yield* Effect.promise(() => stat(path))).mode & 0o777).toBe(0o600);
        expect(JSON.parse(yield* Effect.promise(() => Bun.file(path).text()))).toStrictEqual(value);
      }),
    );

    it.effect("a session in the earlier encoding is read by the store", () =>
      Effect.gen(function* () {
        const configDir = yield* tempConfigDir;
        yield* Effect.promise(() =>
          writeFile(join(configDir, "credentials"), LEGACY_SESSION, { mode: 0o600 }),
        );
        const { run } = setup({ fs: yield* realFs, configDir: Option.some(configDir) });

        expect(yield* run(session)).toStrictEqual(
          Exit.succeed(Option.some(JSON.parse(LEGACY_SESSION) as OAuthSession)),
        );
      }),
    );
  });
});
