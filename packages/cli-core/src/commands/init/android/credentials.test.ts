import { describe, expect, test } from "bun:test";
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
  runAndroid,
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
  return runAndroid(readGoogleSecretFile(path), { root });
};

const fromFlags = (
  { root, path }: { root: string; path: string },
  options: { googleClientId?: string; secretFile?: boolean },
) =>
  runAndroid(
    googleCredentialsFromFlags({
      ...(options.googleClientId === undefined ? {} : { googleClientId: options.googleClientId }),
      ...(options.secretFile === false ? {} : { googleClientSecretFile: path }),
    }),
    { root },
  );

describe("Google Web client credentials", () => {
  test("recognizes Web client IDs", () => {
    expect(validGoogleClientId(FAKE_GOOGLE_CLIENT_ID)).toBe(true);
    expect(validGoogleClientId("not-a-client")).toBe(false);
    expect(validGoogleClientId(undefined)).toBe(false);
  });

  test("reads a bare secret, a Google Cloud download, or a plain JSON object", async () => {
    expect(await readSecret(`${FAKE_GOOGLE_CLIENT_SECRET}\n`)).toEqual({
      clientSecret: FAKE_GOOGLE_CLIENT_SECRET,
    });
    expect(
      await readSecret(
        JSON.stringify({
          web: {
            client_id: FAKE_GOOGLE_CLIENT_ID,
            client_secret: FAKE_GOOGLE_CLIENT_SECRET,
            redirect_uris: [],
          },
        }),
      ),
    ).toEqual({ clientId: FAKE_GOOGLE_CLIENT_ID, clientSecret: FAKE_GOOGLE_CLIENT_SECRET });
    expect(await readSecret(JSON.stringify({ client_secret: FAKE_GOOGLE_CLIENT_SECRET }))).toEqual({
      clientSecret: FAKE_GOOGLE_CLIENT_SECRET,
    });
  });

  test("reads standard input for -", async () => {
    expect(
      await runAndroid(readGoogleSecretFile("-"), {}, { stdin: `${FAKE_GOOGLE_CLIENT_SECRET}\n` }),
    ).toEqual({ clientSecret: FAKE_GOOGLE_CLIENT_SECRET });
  });

  test("rejects missing, empty, or malformed files", async () => {
    await expect(runAndroid(readGoogleSecretFile("/nonexistent/secret"))).rejects.toThrow(
      "no file at",
    );
    await expect(readSecret("  \n")).rejects.toThrow("empty");
    await expect(readSecret("{not json")).rejects.toThrow("not valid JSON");
    await expect(readSecret('{"web":{"client_id":"x"}}')).rejects.toThrow("client_secret");
    await expect(readSecret("two words")).rejects.toThrow("one client secret");
  });

  test("refuses a Desktop app client download", async () => {
    await expect(
      readSecret(
        JSON.stringify({
          installed: {
            client_id: FAKE_GOOGLE_CLIENT_ID,
            client_secret: FAKE_GOOGLE_CLIENT_SECRET,
          },
        }),
      ),
    ).rejects.toThrow("Desktop app client");
  });

  test("refuses a --google-client-id that differs from the download's", async () => {
    const download = file(
      JSON.stringify({
        web: { client_id: FAKE_GOOGLE_CLIENT_ID, client_secret: FAKE_GOOGLE_CLIENT_SECRET },
      }),
    );
    await expect(
      fromFlags(download, { googleClientId: "999-other.apps.googleusercontent.com" }),
    ).rejects.toThrow("doesn't match");
    expect(await fromFlags(download, { googleClientId: FAKE_GOOGLE_CLIENT_ID })).toEqual({
      clientId: FAKE_GOOGLE_CLIENT_ID,
      clientSecret: FAKE_GOOGLE_CLIENT_SECRET,
    });
  });

  test("resolves the flags together and refuses half a client", async () => {
    expect(await runAndroid(googleCredentialsFromFlags({}))).toBeUndefined();
    const secret = file(FAKE_GOOGLE_CLIENT_SECRET);
    expect(await fromFlags(secret, { googleClientId: FAKE_GOOGLE_CLIENT_ID })).toEqual({
      clientId: FAKE_GOOGLE_CLIENT_ID,
      clientSecret: FAKE_GOOGLE_CLIENT_SECRET,
    });
    const download = file(
      JSON.stringify({
        web: { client_id: FAKE_GOOGLE_CLIENT_ID, client_secret: FAKE_GOOGLE_CLIENT_SECRET },
      }),
    );
    expect((await fromFlags(download, {}))?.clientId).toBe(FAKE_GOOGLE_CLIENT_ID);
    await expect(
      fromFlags(secret, { googleClientId: FAKE_GOOGLE_CLIENT_ID, secretFile: false }),
    ).rejects.toThrow("--google-client-secret-file");
    await expect(fromFlags(secret, {})).rejects.toThrow("--google-client-id too");
    await expect(fromFlags(secret, { googleClientId: "bad" })).rejects.toThrow(
      "apps.googleusercontent.com",
    );
  });

  test("an empty --google-client-id falls back to the client ID in the download", async () => {
    const download = file(
      JSON.stringify({
        web: { client_id: FAKE_GOOGLE_CLIENT_ID, client_secret: FAKE_GOOGLE_CLIENT_SECRET },
      }),
    );
    expect(await fromFlags(download, { googleClientId: " " })).toEqual({
      clientId: FAKE_GOOGLE_CLIENT_ID,
      clientSecret: FAKE_GOOGLE_CLIENT_SECRET,
    });
  });
});
