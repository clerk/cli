import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { Effect, FileSystem, Stdio, Stream } from "effect";
import { InitStepError, UsageError } from "../../../lib/errors.ts";
import { Prompts } from "../../../lib/prompts.ts";
import type { GoogleCredentials } from "./native-google.ts";

const CLIENT_ID = /^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$/;

/** A Google Web client ID as Google Cloud issues them. */
export function validGoogleClientId(value: string | undefined): value is string {
  return !!value && CLIENT_ID.test(value.trim());
}

function expandPath(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return resolve(join(homedir(), path.slice(2)));
  return resolve(path);
}

/**
 * The secret, or a whole Web client, from a file the user controls: a Google Cloud Console OAuth
 * client JSON download (its `web` object), a JSON `{ client_id, client_secret }`,
 * or the bare secret. `-` reads standard input, so an agent never puts the secret on a command
 * line. Nothing read here is logged.
 */
export const readGoogleSecretFile = Effect.fn("android.readGoogleSecretFile")(function* (
  path: string,
) {
  const usage = (message: string) => Effect.fail(new UsageError({ message }));
  let contents: string;
  if (path.trim() === "-") {
    const stdio = yield* Stdio.Stdio;
    contents = yield* Stream.mkString(Stream.decodeText(stdio.stdin)).pipe(
      Effect.mapError((cause) => new InitStepError({ cause })),
    );
  } else {
    const fs = yield* FileSystem.FileSystem;
    const location = expandPath(path.trim());
    const exists = yield* fs.stat(location).pipe(
      Effect.map((info) => info.type === "File"),
      Effect.orElseSucceed(() => false),
    );
    if (!exists) return yield* usage(`--google-client-secret-file: no file at ${path}.`);
    contents = yield* fs
      .readFileString(location)
      .pipe(Effect.mapError((cause) => new InitStepError({ cause })));
  }
  const trimmed = contents.trim();
  if (!trimmed) return yield* usage("--google-client-secret-file: the file is empty.");
  if (trimmed.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return yield* usage("--google-client-secret-file: the file is not valid JSON.");
    }
    const root = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
    // Credential Manager's server client ID must be a Web application client; a Desktop client's
    // download (`installed`) would pass every check here and fail only on device.
    if (root.installed)
      return yield* usage(
        "--google-client-secret-file: that download is a Desktop app client; create a Web application OAuth client in Google Cloud instead.",
      );
    const client = (root.web ?? root) as Record<string, unknown>;
    if (typeof client.client_secret !== "string" || !client.client_secret.trim())
      return yield* usage(
        '--google-client-secret-file: expected a Google Cloud OAuth client JSON download (a "web" object) or {"client_id","client_secret"}.',
      );
    return {
      ...(typeof client.client_id === "string" && client.client_id.trim()
        ? { clientId: client.client_id.trim() }
        : {}),
      clientSecret: client.client_secret.trim(),
    } as { clientId?: string; clientSecret: string };
  }
  if (/\s/.test(trimmed))
    return yield* usage(
      "--google-client-secret-file: expected one client secret, or an OAuth client JSON download.",
    );
  return { clientSecret: trimmed } as { clientId?: string; clientSecret: string };
});

/**
 * Resolves the Web client from the flags: both parts, one part with the other from the file, or
 * nothing. A client ID without a secret (or the reverse) is a usage error.
 */
export const googleCredentialsFromFlags = Effect.fn("android.googleCredentialsFromFlags")(
  function* (options: { googleClientId?: string; googleClientSecretFile?: string }) {
    const usage = (message: string) => Effect.fail(new UsageError({ message }));
    if (!options.googleClientId && !options.googleClientSecretFile) return undefined;
    const file = options.googleClientSecretFile
      ? yield* readGoogleSecretFile(options.googleClientSecretFile)
      : undefined;
    // An empty flag (an unset variable, say) defers to the download's client ID.
    const clientId = options.googleClientId?.trim() || file?.clientId;
    // Every later check compares only the client ID, so a secret from another client would pass
    // them all and fail at OAuth time.
    if (options.googleClientId?.trim() && file?.clientId && file.clientId !== clientId)
      return yield* usage(
        "--google-client-id doesn't match the client ID in --google-client-secret-file; pass one or the other.",
      );
    if (!file)
      return yield* usage(
        "--google-client-id needs the matching secret: pass --google-client-secret-file <path>, or - to read it from standard input.",
      );
    if (!clientId)
      return yield* usage(
        "--google-client-secret-file holds a secret but no client ID; pass --google-client-id too.",
      );
    if (!validGoogleClientId(clientId))
      return yield* usage(
        `--google-client-id must be a Google Web client ID ending in .apps.googleusercontent.com; got "${clientId}".`,
      );
    return { clientId, clientSecret: file.clientSecret } satisfies GoogleCredentials as
      | GoogleCredentials
      | undefined;
  },
);

/** Asks for the Web client at a terminal; the secret is masked and never echoed. */
export const promptGoogleCredentials = Effect.gen(function* () {
  const prompts = yield* Prompts;
  const clientId = (yield* prompts.text({
    message: "Google Web client ID (from Google Cloud Console):",
    validate: (value) =>
      validGoogleClientId(value)
        ? undefined
        : "Enter the Web application client ID, ending in .apps.googleusercontent.com.",
  })).trim();
  const clientSecret = (yield* prompts.password({
    message: "Google Web client secret:",
    validate: (value) =>
      (value?.trim().length ?? 0) > 0 ? undefined : "The client secret is required.",
  })).trim();
  return { clientId, clientSecret } satisfies GoogleCredentials;
});
