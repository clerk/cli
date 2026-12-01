import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { join } from "node:path";
import {
  googleCredentialsFromFlags,
  readGoogleSecretFile,
  validGoogleClientId,
} from "./credentials.ts";
import {
  FAKE_GOOGLE_CLIENT_ID,
  FAKE_GOOGLE_CLIENT_SECRET,
  androidProject,
  runAndroidEffect,
  failureMessage,
} from "./test-helpers.ts";

/** A file holding `contents` in a new in-memory project, answering the project root and its path. */
function file(contents: string): { root: string; path: string } {
  const project = androidProject();
  const path = join(project.root, "secret");
  project.files[path] = contents;
  return { root: project.root, path };
}

/** Reads `contents` from a file the way --google-client-secret-file does. */
const readSecret = (contents: string) => {
  const { root, path } = file(contents);
  return runAndroidEffect(readGoogleSecretFile(path), { root });
};

const fromFlags = (
  { root, path }: { root: string; path: string },
  options: { googleClientId?: string; secretFile?: boolean },
) =>
  runAndroidEffect(
    googleCredentialsFromFlags({
      ...(options.googleClientId === undefined ? {} : { googleClientId: options.googleClientId }),
      ...(options.secretFile === false ? {} : { googleClientSecretFile: path }),
    }),
    { root },
  );

describe("Google Web client credentials", () => {
  it("recognizes Web client IDs", () => {
    expect(validGoogleClientId(FAKE_GOOGLE_CLIENT_ID)).toBe(true);
    expect(validGoogleClientId("not-a-client")).toBe(false);
    expect(validGoogleClientId(undefined)).toBe(false);
  });

  it.effect("reads a bare secret, a Google Cloud download, or a plain JSON object", () =>
    Effect.gen(function* () {
      expect(yield* readSecret(`${FAKE_GOOGLE_CLIENT_SECRET}\n`)).toEqual({
        clientSecret: FAKE_GOOGLE_CLIENT_SECRET,
      });
      expect(
        yield* readSecret(
          JSON.stringify({
            web: {
              client_id: FAKE_GOOGLE_CLIENT_ID,
              client_secret: FAKE_GOOGLE_CLIENT_SECRET,
              redirect_uris: [],
            },
          }),
        ),
      ).toEqual({ clientId: FAKE_GOOGLE_CLIENT_ID, clientSecret: FAKE_GOOGLE_CLIENT_SECRET });
      expect(
        yield* readSecret(JSON.stringify({ client_secret: FAKE_GOOGLE_CLIENT_SECRET })),
      ).toEqual({
        clientSecret: FAKE_GOOGLE_CLIENT_SECRET,
      });
    }),
  );

  it.effect("reads standard input for -", () =>
    Effect.gen(function* () {
      expect(
        yield* runAndroidEffect(
          readGoogleSecretFile("-"),
          {},
          { stdin: `${FAKE_GOOGLE_CLIENT_SECRET}\n` },
        ),
      ).toEqual({ clientSecret: FAKE_GOOGLE_CLIENT_SECRET });
    }),
  );

  it.effect("rejects missing, empty, or malformed files", () =>
    Effect.gen(function* () {
      expect(
        yield* failureMessage(runAndroidEffect(readGoogleSecretFile("/nonexistent/secret"))),
      ).toContain("no file at");
      expect(yield* failureMessage(readSecret("  \n"))).toContain("empty");
      expect(yield* failureMessage(readSecret("{not json"))).toContain("not valid JSON");
      expect(yield* failureMessage(readSecret('{"web":{"client_id":"x"}}'))).toContain(
        "client_secret",
      );
      expect(yield* failureMessage(readSecret("two words"))).toContain("one client secret");
    }),
  );

  it.effect("refuses a Desktop app client download", () =>
    Effect.gen(function* () {
      expect(
        yield* failureMessage(
          readSecret(
            JSON.stringify({
              installed: {
                client_id: FAKE_GOOGLE_CLIENT_ID,
                client_secret: FAKE_GOOGLE_CLIENT_SECRET,
              },
            }),
          ),
        ),
      ).toContain("Desktop app client");
    }),
  );

  it.effect("refuses a --google-client-id that differs from the download's", () =>
    Effect.gen(function* () {
      const download = file(
        JSON.stringify({
          web: { client_id: FAKE_GOOGLE_CLIENT_ID, client_secret: FAKE_GOOGLE_CLIENT_SECRET },
        }),
      );
      expect(
        yield* failureMessage(
          fromFlags(download, { googleClientId: "999-other.apps.googleusercontent.com" }),
        ),
      ).toContain("doesn't match");
      expect(yield* fromFlags(download, { googleClientId: FAKE_GOOGLE_CLIENT_ID })).toEqual({
        clientId: FAKE_GOOGLE_CLIENT_ID,
        clientSecret: FAKE_GOOGLE_CLIENT_SECRET,
      });
    }),
  );

  it.effect("resolves the flags together and refuses half a client", () =>
    Effect.gen(function* () {
      expect(yield* runAndroidEffect(googleCredentialsFromFlags({}))).toBeUndefined();
      const secret = file(FAKE_GOOGLE_CLIENT_SECRET);
      expect(yield* fromFlags(secret, { googleClientId: FAKE_GOOGLE_CLIENT_ID })).toEqual({
        clientId: FAKE_GOOGLE_CLIENT_ID,
        clientSecret: FAKE_GOOGLE_CLIENT_SECRET,
      });
      const download = file(
        JSON.stringify({
          web: { client_id: FAKE_GOOGLE_CLIENT_ID, client_secret: FAKE_GOOGLE_CLIENT_SECRET },
        }),
      );
      expect((yield* fromFlags(download, {}))?.clientId).toBe(FAKE_GOOGLE_CLIENT_ID);
      expect(
        yield* failureMessage(
          fromFlags(secret, { googleClientId: FAKE_GOOGLE_CLIENT_ID, secretFile: false }),
        ),
      ).toContain("--google-client-secret-file");
      expect(yield* failureMessage(fromFlags(secret, {}))).toContain("--google-client-id too");
      expect(yield* failureMessage(fromFlags(secret, { googleClientId: "bad" }))).toContain(
        "apps.googleusercontent.com",
      );
    }),
  );

  it.effect("an empty --google-client-id falls back to the client ID in the download", () =>
    Effect.gen(function* () {
      const download = file(
        JSON.stringify({
          web: { client_id: FAKE_GOOGLE_CLIENT_ID, client_secret: FAKE_GOOGLE_CLIENT_SECRET },
        }),
      );
      expect(yield* fromFlags(download, { googleClientId: " " })).toEqual({
        clientId: FAKE_GOOGLE_CLIENT_ID,
        clientSecret: FAKE_GOOGLE_CLIENT_SECRET,
      });
    }),
  );
});
