import { homedir } from "node:os";
import { join } from "node:path";
import { Effect, Option, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { errorMessage } from "../../../startup/errors.ts";
import { AndroidIdentityRequiredError } from "../../../lib/errors.ts";
import { optionalEnv } from "../../../lib/environment.ts";
import { Log } from "../../../lib/log.ts";
import { pathLookup } from "../../../lib/package-manager.ts";
import { isFile } from "./discovery.ts";
import { setupError, NATIVE_APPLICATIONS_DASHBOARD } from "./types.ts";

/** Uppercase, colon-separated SHA-256 fingerprints, deduplicated and sorted. */
export function normalizeFingerprints(values: readonly string[]): string[] {
  return [
    ...new Set(
      values.map((value) => {
        const compact = value
          .trim()
          .replace(/^SHA-?256:\s*/i, "")
          .replaceAll(":", "");
        if (!/^[a-fA-F0-9]{64}$/.test(compact))
          throw setupError(
            `"${value.trim()}" is not a SHA-256 signing certificate fingerprint (64 hex digits, optionally colon-separated).`,
          );
        return compact.toUpperCase().match(/../g)!.join(":");
      }),
    ),
  ].sort();
}

/** {@link normalizeFingerprints}, failing with the setup error a malformed value throws. */
export const fingerprintsOf = (values: readonly string[]) =>
  Effect.try({
    try: () => normalizeFingerprints(values),
    catch: (cause) => cause as ReturnType<typeof setupError>,
  });

export interface DebugKeystore {
  /** `custom-signing`: the debug build type signs with something other than the default keystore. */
  status: "found" | "no-keystore" | "no-keytool" | "failed" | "custom-signing";
  /** SHA-256, as Clerk registers it. */
  fingerprint?: string;
  /** SHA-1, as Google Cloud's Android OAuth client wants it. */
  sha1?: string;
  keystore: string;
  keytool?: string;
  detail?: string;
}
/** The environment variables that say where Android Studio and a JDK keep their files. */
export type AndroidEnvironment = Partial<
  Record<
    | "ANDROID_USER_HOME"
    | "ANDROID_SDK_HOME"
    | "JAVA_HOME"
    | "ProgramFiles"
    | "ProgramFiles(x86)"
    | "LOCALAPPDATA",
    string
  >
>;

const ANDROID_ENVIRONMENT = [
  "ANDROID_USER_HOME",
  "ANDROID_SDK_HOME",
  "JAVA_HOME",
  "ProgramFiles",
  "ProgramFiles(x86)",
  "LOCALAPPDATA",
] as const;

/** The variables in {@link AndroidEnvironment}, as this run sees them. */
export const androidEnvironment = Effect.gen(function* () {
  const env: AndroidEnvironment = {};
  for (const name of ANDROID_ENVIRONMENT) {
    const value = yield* optionalEnv(name);
    if (Option.isSome(value)) env[name] = value.value;
  }
  return env;
});

/** Where Android Studio and Gradle keep the per-machine debug signing certificate. */
export function debugKeystorePath(env: AndroidEnvironment): string {
  const home =
    env.ANDROID_USER_HOME ||
    (env.ANDROID_SDK_HOME ? join(env.ANDROID_SDK_HOME, ".android") : join(homedir(), ".android"));
  return join(home, "debug.keystore");
}

/**
 * Where `keytool` can be besides PATH, in order: JAVA_HOME, then the JDK Android Studio bundles.
 */
export function keytoolCandidates(
  env: AndroidEnvironment,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const windows = platform === "win32";
  const exe = windows ? "keytool.exe" : "keytool";
  const candidates = [
    env.JAVA_HOME && join(env.JAVA_HOME, "bin", exe),
    ...(windows
      ? [
          env.ProgramFiles &&
            join(env.ProgramFiles, "Android", "Android Studio", "jbr", "bin", exe),
          env["ProgramFiles(x86)"] &&
            join(env["ProgramFiles(x86)"], "Android", "Android Studio", "jbr", "bin", exe),
          env.LOCALAPPDATA &&
            join(env.LOCALAPPDATA, "Programs", "Android Studio", "jbr", "bin", exe),
        ]
      : [
          "/Applications/Android Studio.app/Contents/jbr/Contents/Home/bin/keytool",
          join(homedir(), "Applications/Android Studio.app/Contents/jbr/Contents/Home/bin/keytool"),
          "/opt/android-studio/jbr/bin/keytool",
          join(homedir(), "android-studio/jbr/bin/keytool"),
        ]),
  ];
  return candidates.filter((candidate): candidate is string => !!candidate);
}

/** Every `keytool` on disk: the first on PATH, then those of {@link keytoolCandidates}. */
export const findKeytools = Effect.fn("android.findKeytools")(function* (env: AndroidEnvironment) {
  const onPath = yield* (yield* pathLookup)("keytool", { first: true });
  const found: string[] = [];
  for (const candidate of [...onPath, ...keytoolCandidates(env)])
    if (yield* isFile(candidate)) found.push(candidate);
  return found;
});

const runKeytool = Effect.fnUntraced(function* (keytool: string, keystore: string) {
  const log = yield* Log;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const run = Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make(
          keytool,
          [
            "-list",
            "-v",
            "-keystore",
            keystore,
            "-alias",
            "androiddebugkey",
            "-storepass",
            "android",
            "-keypass",
            "android",
          ],
          { stdin: "ignore" },
        ),
      );
      const [stdout, stderr, code] = yield* Effect.all(
        [
          Stream.mkString(Stream.decodeText(handle.stdout)),
          Stream.mkString(Stream.decodeText(handle.stderr)),
          handle.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      return { stdout, stderr, code: code as number };
    }),
  );
  const exit = yield* run.pipe(Effect.timeoutOption("30 seconds"), Effect.result);
  if (exit._tag === "Failure")
    return {
      status: "failed",
      keystore,
      keytool,
      detail: errorMessage(exit.failure),
    } satisfies DebugKeystore as DebugKeystore;
  if (Option.isNone(exit.success))
    return {
      status: "failed",
      keystore,
      keytool,
      detail: "",
    } satisfies DebugKeystore as DebugKeystore;
  const { stdout, stderr, code } = exit.success.value;
  yield* log.debug(`android: ${keytool} -list exited ${code} for ${keystore}`);
  const match = /SHA256:\s*([0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){31})/.exec(stdout);
  const sha1 = /SHA1:\s*([0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){19})/.exec(stdout);
  if (code !== 0 || !match)
    return {
      status: "failed",
      keystore,
      keytool,
      detail: (stderr || stdout).trim().split("\n").slice(-3).join(" "),
    } satisfies DebugKeystore as DebugKeystore;
  return {
    status: "found",
    keystore,
    keytool,
    fingerprint: match[1]!.toUpperCase(),
    ...(sha1 ? { sha1: sha1[1]!.toUpperCase() } : {}),
  } satisfies DebugKeystore as DebugKeystore;
});

/**
 * Reads the SHA-256 fingerprint of the debug certificate with `keytool`. Never fails. The first
 * `keytool` on disk isn't always one that runs: macOS ships `/usr/bin/keytool` as a stub that
 * fails without a system JDK, so every candidate is tried until one reads the keystore, and the
 * first failure is reported when none does.
 */
export const readDebugKeystore = Effect.fn("android.readDebugKeystore")(function* () {
  const env = yield* androidEnvironment;
  const keystore = debugKeystorePath(env);
  if (!(yield* isFile(keystore)))
    return { status: "no-keystore", keystore } satisfies DebugKeystore as DebugKeystore;
  const keytools = yield* findKeytools(env);
  if (!keytools.length)
    return { status: "no-keytool", keystore } satisfies DebugKeystore as DebugKeystore;
  let failed: DebugKeystore | undefined;
  for (const keytool of keytools) {
    const result = yield* runKeytool(keytool, keystore);
    if (result.status === "found") return result;
    failed ??= result;
  }
  return failed!;
});

export interface IdentityDiscovery {
  applicationId: string;
  applicationIdSource: "gradle" | "gradle-debug" | "explicit";
  fingerprints: string[];
  /** Fingerprints passed with --android-fingerprint. */
  explicit: string[];
  debug: DebugKeystore;
  issues: string[];
}

/** Why the debug keystore gave no fingerprint, and what to do about it. */
export function debugKeystoreNote(debug: DebugKeystore): string | undefined {
  switch (debug.status) {
    case "found":
      return undefined;
    case "no-keystore":
      return `No debug keystore at ${debug.keystore}: build the app once (Android Studio or ./gradlew assembleDebug creates it), or pass --android-fingerprint <SHA-256> from ./gradlew signingReport.`;
    case "no-keytool":
      return `keytool was not found on PATH, in JAVA_HOME, or in Android Studio's bundled JDK, so the debug certificate at ${debug.keystore} could not be read. Install a JDK, or pass --android-fingerprint <SHA-256> from ./gradlew signingReport.`;
    case "failed":
      return `keytool could not read ${debug.keystore}${debug.detail ? ` (${debug.detail})` : ""}. Pass --android-fingerprint <SHA-256> from ./gradlew signingReport.`;
    case "custom-signing":
      return `The debug build type signs with its own signing config, not the default debug keystore, so ${debug.keystore} wasn't read. Pass --android-fingerprint <SHA-256> from ./gradlew signingReport.`;
  }
}

/**
 * The applicationId and signing fingerprints to register. `readKeystore` false leaves the debug
 * keystore unread (a dry run, or doctor without keytool).
 */
export const discoverIdentity = Effect.fn("android.discoverIdentity")(function* (
  selection: {
    applicationId: string;
    applicationIdSource: IdentityDiscovery["applicationIdSource"];
    /** From the build script; the default keystore is only read when nothing else signs debug builds. */
    debugSigning?: "default" | "custom";
  },
  explicitFingerprints: readonly string[] | undefined,
  readKeystore: boolean,
) {
  const explicit = yield* fingerprintsOf(explicitFingerprints ?? []);
  const customSigning = selection.debugSigning === "custom";
  const debug: DebugKeystore = customSigning
    ? { status: "custom-signing", keystore: debugKeystorePath(yield* androidEnvironment) }
    : readKeystore
      ? yield* readDebugKeystore()
      : { status: "no-keystore", keystore: debugKeystorePath(yield* androidEnvironment) };
  const fingerprints = yield* fingerprintsOf([
    ...explicit,
    ...(debug.fingerprint ? [debug.fingerprint] : []),
  ]);
  const issues: string[] = [];
  const note = debugKeystoreNote(debug);
  // With --android-fingerprint the identity is usable: an unread keystore is no step to take.
  if (note && (readKeystore || customSigning) && !explicit.length) issues.push(note);
  return {
    applicationId: selection.applicationId,
    applicationIdSource: selection.applicationIdSource,
    fingerprints,
    explicit,
    debug,
    issues,
  } satisfies IdentityDiscovery;
});

export function describeIdentity(identity: IdentityDiscovery) {
  return {
    applicationId: identity.applicationId,
    applicationIdSource: identity.applicationIdSource,
    fingerprints: identity.fingerprints,
    fingerprintSources: {
      explicit: identity.explicit,
      debugKeystore: identity.debug.status,
    },
    ...(identity.debug.sha1 ? { debugSha1: identity.debug.sha1 } : {}),
    issues: identity.issues,
  };
}

/** Setup can't register the app without a signing certificate fingerprint; say how to supply one. */
export function identityRequired(identity: IdentityDiscovery): AndroidIdentityRequiredError {
  return new AndroidIdentityRequiredError({
    message: [
      `No signing certificate fingerprint is known for ${identity.applicationId}, and Clerk serves assetlinks.json for passkeys from the registered fingerprints.`,
      ...identity.issues,
    ].join(" "),
    identity,
  });
}

/** The identity an {@link AndroidIdentityRequiredError} carries. */
export const requiredIdentity = (error: AndroidIdentityRequiredError) =>
  error.identity as IdentityDiscovery;

/** The message for a registration that exists without this machine's fingerprint. */
export function missingFingerprintsMessage(
  packageName: string,
  missing: string[],
  registered: string[],
): string {
  return `Clerk already registers ${packageName} with ${registered.length ? registered.join(", ") : "no fingerprints"}, but not ${missing.join(", ")}. The Platform API can't update a registration yet: add the fingerprint${missing.length === 1 ? "" : "s"} on the Native Applications page (${NATIVE_APPLICATIONS_DASHBOARD}), then rerun clerk init.`;
}
