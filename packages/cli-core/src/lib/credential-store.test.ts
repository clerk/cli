import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import { Effect, Exit, FileSystem, Layer, Option, PlatformError } from "effect";
import { fakeHostCapability } from "../test/lib/host-capability.ts";
import { fakeEnvironment } from "../test/lib/platform.ts";
import { useCaptureLog } from "../test/lib/stubs.ts";
import { CREDENTIALS_FILE } from "../startup/constants.ts";
import { CredentialStore, type OAuthSession } from "./credential-store.ts";
import { CredentialStoreError } from "./errors.ts";
import { Keychain } from "./keychain.ts";
import { setLogLevel } from "../startup/log.ts";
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
    Effect.runPromiseExit(program.pipe(Effect.provide(layer)));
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

describe("CredentialStore", () => {
  const captured = useCaptureLog();

  beforeEach(() => {
    setLogLevel("debug");
  });

  afterEach(() => {
    setLogLevel("info");
  });

  test("a keychain hit wins without reading the file", async () => {
    const { run, hostCapability } = setup({
      keychain: { "oauth-access-token": LEGACY_SESSION },
      files: { [`${CONFIG_DIR}/credentials`]: "file-session" },
    });

    expect(await run(read)).toStrictEqual(Exit.succeed(Option.some(LEGACY_SESSION)));
    expect(hostCapability.calls).toStrictEqual([]);
    expect(captured.err).not.toContain("credentials: checking file");
  });

  test("falls back to the credentials file, trimmed", async () => {
    const path = `${CONFIG_DIR}/credentials`;
    const { run, hostCapability } = setup({ files: { [path]: `${LEGACY_SESSION}\n` } });

    expect(await run(read)).toStrictEqual(Exit.succeed(Option.some(LEGACY_SESSION)));
    expect(hostCapability.calls).toStrictEqual([
      {
        capability: "homeFs",
        details: { operation: "read", target: path, label: "credential fallback directory" },
        failure: undefined,
      },
    ]);
    expect(captured.err).toContain(`credentials: checking file ${path}`);
    expect(captured.err).toContain("credentials: found session in file");
  });

  test("no keychain entry and no file reads as none", async () => {
    const { run } = setup({});

    expect(await run(read)).toStrictEqual(Exit.succeed(Option.none()));
    expect(captured.err).toContain("credentials: credentials file not found");
  });

  test("a blank credentials file reads as none", async () => {
    const { run } = setup({ files: { [`${CONFIG_DIR}/credentials`]: "  \n" } });

    expect(await run(read)).toStrictEqual(Exit.succeed(Option.none()));
    expect(captured.err).toContain("credentials: credentials file is empty");
  });

  test("a non-production environment uses its own account and file", async () => {
    const path = `${CONFIG_DIR}/credentials.staging`;
    const { run, keychainReads } = setup({
      envName: "staging",
      files: { [path]: LEGACY_SESSION },
    });

    expect(await run(read)).toStrictEqual(Exit.succeed(Option.some(LEGACY_SESSION)));
    expect(keychainReads).toStrictEqual(["oauth-access-token:staging"]);
    expect(captured.err).toContain(`credentials: checking file ${path}`);
  });

  test("with no config dir the file is the default credentials file", async () => {
    const { run } = setup({ configDir: Option.none() });

    await run(read);

    expect(captured.err).toContain(`credentials: checking file ${CREDENTIALS_FILE}`);
  });

  test("a file read failure is a CredentialStoreError", async () => {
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

    expect(Exit.findErrorOption(await run(read))).toStrictEqual(
      Option.some(new CredentialStoreError({ path, cause: failure })),
    );
    expect(hostCapability.calls[0]?.failure).toBe(failure);
  });

  describe("session", () => {
    test("decodes a session in the legacy encoding", async () => {
      const { run } = setup({ keychain: { "oauth-access-token": LEGACY_SESSION } });

      expect(await run(session)).toStrictEqual(
        Exit.succeed(
          Option.some({
            accessToken: "oat_1",
            refreshToken: "ort_1",
            expiresAt: 1_900_000_000_000,
            tokenType: "Bearer",
          }),
        ),
      );
    });

    test.each([
      ["a pre-JSON raw token", "oat_raw"],
      ["JSON missing a field", JSON.stringify({ accessToken: "oat_1", refreshToken: "ort_1" })],
    ])("%s is not a session", async (_, stored) => {
      const { run } = setup({ keychain: { "oauth-access-token": stored } });

      expect(await run(session)).toStrictEqual(Exit.succeed(Option.none()));
    });

    test("nothing stored is no session", async () => {
      const { run } = setup({});

      expect(await run(session)).toStrictEqual(Exit.succeed(Option.none()));
    });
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

    test("saves to the keychain in the legacy encoding and removes a stale file", async () => {
      const { run, keychain, files, hostCapability } = setup({
        files: { [PATH]: "stale-session" },
      });

      expect(await run(store(SESSION))).toStrictEqual(Exit.succeed(undefined));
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
    });

    test("a non-finite expiry is saved as null, as the legacy JSON.stringify writes it", async () => {
      const { run, keychain } = setup({});
      const value = { ...SESSION, expiresAt: Number.NaN };

      await run(store(value));

      expect(keychain.entries).toStrictEqual({
        "oauth-access-token":
          '{"accessToken":"oat_1","refreshToken":"ort_1","expiresAt":null,"tokenType":"Bearer"}',
      });
    });

    test("a missing stale file is not an error", async () => {
      const { run, fsOps } = setup({});

      expect(await run(store(SESSION))).toStrictEqual(Exit.succeed(undefined));
      expect(fsOps).toStrictEqual([`remove ${PATH}`]);
    });

    test("falls back to a 0600 file in a 0700 directory when the keychain refuses", async () => {
      const { run, keychain, files, fsOps, hostCapability } = setup({
        refuseKeychainWrites: true,
      });

      expect(await run(store(SESSION))).toStrictEqual(Exit.succeed(undefined));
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
    });

    test("a non-production environment saves to its own account and file", async () => {
      const path = `${CONFIG_DIR}/credentials.staging`;
      const keychainRun = setup({ envName: "staging" });
      const fileRun = setup({ envName: "staging", refuseKeychainWrites: true });

      await keychainRun.run(store(SESSION));
      await fileRun.run(store(SESSION));

      expect(Object.keys(keychainRun.keychain.entries)).toStrictEqual([
        "oauth-access-token:staging",
      ]);
      expect(keychainRun.fsOps).toStrictEqual([`remove ${path}`]);
      expect(Object.keys(fileRun.files)).toStrictEqual([path]);
    });

    test("a file write failure is a CredentialStoreError", async () => {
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

      expect(Exit.findErrorOption(await run(store(SESSION)))).toStrictEqual(
        Option.some(new CredentialStoreError({ path: PATH, cause: failure })),
      );
      expect(hostCapability.calls[0]?.failure).toBe(failure);
    });
  });

  describe("delete", () => {
    const PATH = `${CONFIG_DIR}/credentials`;

    const remove = Effect.gen(function* () {
      return yield* (yield* CredentialStore).delete;
    });

    test("removes the keychain entry, then the file", async () => {
      const { run, keychain, files, hostCapability } = setup({
        keychain: { "oauth-access-token": LEGACY_SESSION },
        files: { [PATH]: LEGACY_SESSION },
      });

      expect(await run(remove)).toStrictEqual(Exit.succeed(undefined));
      expect(keychain.deletes).toStrictEqual(["oauth-access-token"]);
      expect(keychain.entries).toStrictEqual({});
      expect(files).toStrictEqual({});
      expect(hostCapability.calls.map((call) => call.details)).toStrictEqual([
        { operation: "delete", target: PATH, label: "credential fallback directory" },
      ]);
      expect(captured.err).toContain(`credentials: deleting credentials file ${PATH}`);
    });

    test("succeeds when nothing is stored, without observing a failure", async () => {
      const { run, keychain, hostCapability } = setup({});

      expect(await run(remove)).toStrictEqual(Exit.succeed(undefined));
      expect(keychain.deletes).toStrictEqual(["oauth-access-token"]);
      expect(hostCapability.calls[0]?.failure).toBeUndefined();
    });
  });

  describe("compatibility with earlier CLI versions, through a real credentials file", () => {
    let configDir: string;

    beforeEach(async () => {
      configDir = await mkdtemp(join(tmpdir(), "clerk-credential-store-effect-"));
    });

    afterEach(async () => {
      await rm(configDir, { recursive: true, force: true });
    });

    const realFs = () =>
      Effect.runPromise(
        Effect.gen(function* () {
          return yield* FileSystem.FileSystem;
        }).pipe(Effect.provide(BunFileSystem.layer)),
      );

    test("a session the store wrote is plain JSON, as earlier versions read it", async () => {
      const value: OAuthSession = {
        accessToken: "oat_effect",
        refreshToken: "ort_effect",
        expiresAt: 1_900_000_000_000,
        tokenType: "Bearer",
      };
      const { run } = setup({
        refuseKeychainWrites: true,
        fs: await realFs(),
        configDir: Option.some(configDir),
      });

      await run(
        Effect.gen(function* () {
          return yield* (yield* CredentialStore).store(value);
        }),
      );

      const path = join(configDir, "credentials");
      expect((await stat(path)).mode & 0o777).toBe(0o600);
      expect(JSON.parse(await Bun.file(path).text())).toStrictEqual(value);
    });

    test("a session in the earlier encoding is read by the store", async () => {
      await writeFile(join(configDir, "credentials"), LEGACY_SESSION, { mode: 0o600 });
      const { run } = setup({ fs: await realFs(), configDir: Option.some(configDir) });

      expect(await run(session)).toStrictEqual(
        Exit.succeed(Option.some(JSON.parse(LEGACY_SESSION) as OAuthSession)),
      );
    });
  });
});
