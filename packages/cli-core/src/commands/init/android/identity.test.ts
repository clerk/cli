import { describe, expect, test } from "bun:test";
import {
  debugKeystoreNote,
  debugKeystorePath,
  discoverIdentity,
  keytoolCandidates,
  missingFingerprintsMessage,
  normalizeFingerprints,
  readDebugKeystore,
} from "./identity.ts";
import {
  DEBUG_FINGERPRINT,
  DEBUG_KEYSTORE,
  RELEASE_FINGERPRINT,
  androidProject,
  keystore,
  keytoolRuns,
  runAndroid,
  runAndroidExit,
} from "./test-helpers.ts";

// macOS's /usr/bin/keytool stub: present, and unable to run without a system JDK.
const STUB_JDK = "/stub";
const STUB_KEYTOOL = "/stub/bin/keytool";
// The JDK Android Studio bundles, where keytool works.
const STUDIO_KEYTOOL = "/opt/android-studio/jbr/bin/keytool";

/** A keystore whose stub keytool fails and whose Android Studio keytool reads it. */
function keytools(studio: boolean) {
  const project = androidProject();
  project.files[STUB_KEYTOOL] = "#!/bin/sh\n";
  if (studio) project.files[STUDIO_KEYTOOL] = "#!/bin/sh\n";
  return project.root;
}

const scriptedKeytools = ({ command }: { command: string }) => {
  if (command === STUB_KEYTOOL)
    return { exitCode: 1, stderr: "Unable to locate a Java Runtime.\n" };
  if (command === STUDIO_KEYTOOL)
    return { stdout: `Certificate fingerprints:\n\t SHA256: ${DEBUG_FINGERPRINT}\n` };
  return undefined;
};

describe("fingerprints", () => {
  test("normalizes to uppercase colon-separated SHA-256 and dedupes", () => {
    expect(
      normalizeFingerprints(["ab".repeat(32), DEBUG_FINGERPRINT, `SHA256: ${"ab".repeat(32)}`]),
    ).toEqual([DEBUG_FINGERPRINT]);
    expect(normalizeFingerprints([RELEASE_FINGERPRINT, DEBUG_FINGERPRINT])).toEqual([
      DEBUG_FINGERPRINT,
      RELEASE_FINGERPRINT,
    ]);
    expect(() => normalizeFingerprints(["ab".repeat(20)])).toThrow("SHA-256");
  });

  test("the debug keystore follows Android's user home variables", () => {
    expect(debugKeystorePath({})).toEndWith("/.android/debug.keystore");
    expect(debugKeystorePath({ ANDROID_USER_HOME: "/custom" })).toBe("/custom/debug.keystore");
    expect(debugKeystorePath({ ANDROID_SDK_HOME: "/legacy" })).toBe(
      "/legacy/.android/debug.keystore",
    );
  });

  test("combines the debug certificate with explicit fingerprints", async () => {
    const identity = await runAndroid(
      discoverIdentity(
        { applicationId: "com.example.app", applicationIdSource: "gradle" },
        [RELEASE_FINGERPRINT],
        true,
      ),
      { debugKeystore: keystore("found") },
    );
    expect(identity.fingerprints).toEqual([DEBUG_FINGERPRINT, RELEASE_FINGERPRINT]);
    expect(identity.explicit).toEqual([RELEASE_FINGERPRINT]);
    expect(identity.issues).toEqual([]);
  });

  const UNREADABLE = ["no-keystore", "no-keytool", "failed"] as const;
  test.each([...UNREADABLE])(
    "says what to do when the debug certificate can't be read (%s)",
    async (status) => {
      const identity = await runAndroid(
        discoverIdentity(
          { applicationId: "com.example.app", applicationIdSource: "gradle" },
          undefined,
          true,
        ),
        { debugKeystore: keystore(status) },
        // No keytool on PATH or in Android Studio's JDK either.
        { env: { PATH: "/none" } },
      );
      expect(identity.debug.status).toBe(status);
      expect(identity.fingerprints).toEqual([]);
      expect(identity.issues[0]).toContain("--android-fingerprint");
      expect(debugKeystoreNote(identity.debug)).toBe(identity.issues[0]);
    },
  );

  test("an explicit fingerprint makes an unread keystore no issue", async () => {
    const identity = await runAndroid(
      discoverIdentity(
        { applicationId: "com.example.app", applicationIdSource: "gradle" },
        [RELEASE_FINGERPRINT],
        true,
      ),
      { debugKeystore: keystore("no-keytool") },
      { env: { PATH: "/none" } },
    );
    expect(identity.fingerprints).toEqual([RELEASE_FINGERPRINT]);
    expect(identity.debug.status).toBe("no-keytool");
    expect(identity.issues).toEqual([]);
  });

  test("a debug build type with its own signing config leaves the keystore unread", async () => {
    const custom = await runAndroidExit(
      discoverIdentity(
        { applicationId: "com.example.app", applicationIdSource: "gradle", debugSigning: "custom" },
        undefined,
        true,
      ),
      { debugKeystore: keystore("found") },
    );
    expect(keytoolRuns(custom.spawned)).toEqual([]);
    if (custom.exit._tag !== "Success") throw new Error("discoverIdentity failed");
    const identity = custom.exit.value;
    expect(identity.debug.status).toBe("custom-signing");
    expect(identity.fingerprints).toEqual([]);
    expect(identity.issues[0]).toContain("signing config");
    expect(identity.issues[0]).toContain("--android-fingerprint");
    const explicit = await runAndroid(
      discoverIdentity(
        { applicationId: "com.example.app", applicationIdSource: "gradle", debugSigning: "custom" },
        [RELEASE_FINGERPRINT],
        true,
      ),
      { debugKeystore: keystore("found") },
    );
    expect(explicit.fingerprints).toEqual([RELEASE_FINGERPRINT]);
    expect(explicit.issues).toEqual([]);
  });

  test.skipIf(process.platform === "win32")(
    "tries every keytool on disk until one reads the keystore",
    async () => {
      const working = await runAndroidExit(
        readDebugKeystore(),
        { root: keytools(true), debugKeystore: keystore("found") },
        { env: { PATH: "/none", JAVA_HOME: STUB_JDK }, spawn: scriptedKeytools },
      );
      if (working.exit._tag !== "Success") throw new Error("readDebugKeystore failed");
      expect(working.exit.value).toMatchObject({
        status: "found",
        fingerprint: DEBUG_FINGERPRINT,
        keystore: DEBUG_KEYSTORE,
        keytool: STUDIO_KEYTOOL,
      });
      expect(keytoolRuns(working.spawned).map(({ command }) => command)).toEqual([
        STUB_KEYTOOL,
        STUDIO_KEYTOOL,
      ]);
      const stubOnly = await runAndroid(
        readDebugKeystore(),
        { root: keytools(false), debugKeystore: keystore("found") },
        { env: { PATH: "/none", JAVA_HOME: STUB_JDK }, spawn: scriptedKeytools },
      );
      expect(stubOnly).toMatchObject({ status: "failed" });
      expect(stubOnly.detail).toContain("Java Runtime");
      expect(
        await runAndroid(
          readDebugKeystore(),
          { debugKeystore: keystore("found") },
          { env: { PATH: "/none", JAVA_HOME: "/none" } },
        ),
      ).toMatchObject({ status: "no-keytool" });
    },
  );

  test("reports no issue when the debug keystore isn't read", async () => {
    const skipped = await runAndroid(
      discoverIdentity({ applicationId: "a.b", applicationIdSource: "gradle" }, undefined, false),
    );
    expect(skipped.issues).toEqual([]);
  });

  test("looks for keytool where each platform keeps it", () => {
    const windows = keytoolCandidates(
      {
        JAVA_HOME: "C:\\jdk",
        ProgramFiles: "C:\\Program Files",
        LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local",
      },
      "win32",
    );
    expect(windows).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/C:\\jdk[\\/]bin[\\/]keytool\.exe$/),
        expect.stringMatching(
          /Program Files[\\/]Android[\\/]Android Studio[\\/]jbr[\\/]bin[\\/]keytool\.exe$/,
        ),
        expect.stringMatching(
          /AppData[\\/]Local[\\/]Programs[\\/]Android Studio[\\/]jbr[\\/]bin[\\/]keytool\.exe$/,
        ),
      ]),
    );
    expect(windows.some((candidate) => candidate.includes("/Applications/"))).toBe(false);
    const mac = keytoolCandidates({ JAVA_HOME: "/jdk" }, "darwin");
    expect(mac).toContain("/jdk/bin/keytool");
    expect(mac).toContain(
      "/Applications/Android Studio.app/Contents/jbr/Contents/Home/bin/keytool",
    );
  });

  test("names the Dashboard page when a registration lacks a fingerprint", () => {
    const message = missingFingerprintsMessage(
      "com.example.app",
      [DEBUG_FINGERPRINT],
      [RELEASE_FINGERPRINT],
    );
    expect(message).toContain("dashboard.clerk.com/~/native-applications");
    expect(message).toContain(DEBUG_FINGERPRINT);
    expect(message).toContain("can't update a registration yet");
  });
});
