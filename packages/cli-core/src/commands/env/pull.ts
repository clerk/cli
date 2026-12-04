import { basename } from "node:path";
import { Effect, Option } from "effect";
import { resolveAppContext } from "../../lib/app-context.ts";
import type { AppContextOptions } from "../../startup/config.ts";
import {
  InstanceNotFoundError,
  KeyPairMismatchError,
  NoSecretKeyError,
  UsageError,
  withApiContext,
  withBapiContext,
} from "../../lib/errors.ts";
import { isNpmFramework } from "../../startup/framework.ts";
import {
  findLocalPublishableKey,
  hasKeyPairMismatch,
  resolveKeylessTarget,
} from "../../lib/keyless-target.ts";
import type { KeylessTarget } from "../../lib/keyless-target.ts";
import { Log } from "../../lib/log.ts";
import { Plapi } from "../../lib/plapi.ts";
import { ProjectFiles } from "../../lib/project-files.ts";
import { MainLayer, runCliEffect } from "../../lib/runtime.ts";
import { Output } from "../../lib/ui.ts";

interface EnvPullOptions extends AppContextOptions {
  file?: string;
  /** Print `KEY=value` lines to stdout instead of writing an env file. */
  print?: boolean;
}

/** `KEY=value` lines for --print. Clerk keys are plain tokens, so nothing needs quoting. */
function formatEnvLines(vars: Record<string, string>): string {
  return Object.entries(vars)
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");
}

/**
 * Writes an accountless application's local keys into the project's env file,
 * or prints them with `--print`. The
 * publishable key can be missing when an SDK holds only part of the pair; the
 * secret key is always present because it's what identified the target.
 */
const pullKeylessKeys = Effect.fn("env.pullKeylessKeys")(function* (
  cwd: string,
  keyless: KeylessTarget,
  options: Pick<EnvPullOptions, "file" | "print">,
) {
  const files = yield* ProjectFiles;
  const log = yield* Log;

  const publishableKeyName = yield* files.publishableKeyName(cwd);
  const secretKeyName = yield* files.secretKeyName(cwd);
  const publishableKey = Option.getOrUndefined(yield* findLocalPublishableKey(cwd));

  // The secret and publishable key were found independently and may not name
  // the same application. Writing a mismatched pair is worse than writing
  // nothing: it produces an app that fails at runtime in a way that's very
  // hard to trace back to its cause, so this is the stricter of the two
  // checks — whoami only warns, this refuses to write.
  if (publishableKey) {
    const mismatch = yield* hasKeyPairMismatch(keyless, publishableKey).pipe(
      withBapiContext(`Failed to verify the accountless secret key from \`${keyless.source}\``),
    );
    if (mismatch) {
      return yield* new KeyPairMismatchError({
        message:
          `The publishable key found locally doesn't belong to the application the secret key from \`${keyless.source}\` addresses. Writing this pair would leave the server trusting one app while the browser talks to another.\n` +
          `Remove the mismatched ${publishableKeyName} from your env files, or run \`clerk auth login\` to claim the intended application, then pull again.`,
      });
    }
  }

  const vars = {
    [secretKeyName]: keyless.secretKey,
    ...(publishableKey && { [publishableKeyName]: publishableKey }),
  };

  if (options.print) {
    yield* log.data(formatEnvLines(vars));
  } else {
    const targetFile = yield* files.targetEnvFile(cwd, options.file, yield* files.envFile(cwd));
    yield* files.mergeEnvFile(targetFile, vars);
    yield* log.info(
      `Accountless application keys from \`${keyless.source}\` written to ${options.file ?? basename(targetFile)}`,
    );
  }
  if (!publishableKey) {
    yield* log.warn(
      `No publishable key found locally — set ${publishableKeyName} manually, or run \`clerk auth login\` to claim the application.`,
    );
  }
});

/**
 * The pull itself, inside the frame: see `envPullProgram`.
 */
const pullInFrame = Effect.fn("env.pull.run")(
  function* (options: EnvPullOptions) {
    const output = yield* Output;
    const files = yield* ProjectFiles;
    const plapi = yield* Plapi;
    const cwd = options.cwd ?? process.cwd();
    const appOptions = { ...options, cwd };

    // A keyless application's keys are already on this machine — that's the only
    // place they exist. "Pulling" them means copying what an SDK minted into the
    // env file the framework reads, not fetching from an account.
    const keyless = yield* resolveKeylessTarget(appOptions);
    if (Option.isSome(keyless)) {
      yield* pullKeylessKeys(cwd, keyless.value, options);
      return;
    }

    const ctx = yield* resolveAppContext(appOptions);

    const vars = yield* output.withSpinner(
      `Pulling env vars from ${ctx.instanceLabel} instance...`,
      Effect.gen(function* () {
        const app = yield* plapi
          .fetchApplication(ctx.appId)
          .pipe(withApiContext("Failed to fetch API keys"));

        const matched = app.instances.find((i) => i.instance_id === ctx.instanceId);
        if (!matched) {
          return yield* new InstanceNotFoundError({
            message: `Instance ${ctx.instanceId} not found in application response.`,
            docsUrl: "https://clerk.com/docs/guides/development/managing-environments",
          });
        }

        // --print is for handing both keys to a host. With only the publishable
        // key, the host keeps the secret key it already has (usually
        // development's), and the pair no longer matches.
        if (options.print && !matched.secret_key) {
          return yield* new NoSecretKeyError({
            message:
              `Clerk returned no secret key for the ${ctx.instanceLabel} instance, so --print printed nothing. ` +
              "Copy the keys from the API keys page in the Clerk Dashboard instead.",
            usage: false,
          });
        }

        const publishableKeyName = yield* files.publishableKeyName(cwd);
        const secretKeyName = yield* files.secretKeyName(cwd);
        // Native platforms (iOS/Android) configure Clerk with only the publishable
        // key in client source; a secret key has no use there and their default
        // .gitignore templates don't cover .env, so skip writing it entirely
        // rather than leaving a live credential in a tracked file. --print
        // writes nothing, so it always includes the key.
        const includeSecretKey =
          options.print ||
          isNpmFramework(Option.getOrElse(yield* files.detectFramework(cwd), () => ({})));

        if (!matched.publishable_key) {
          yield* (yield* Log).warn(
            `Clerk returned no publishable key for the ${ctx.instanceLabel} instance, so ${publishableKeyName} was left out. ` +
              "Copy it from the API keys page in the Clerk Dashboard.",
          );
        }

        const pulled: Record<string, string> = {
          ...(matched.publishable_key && { [publishableKeyName]: matched.publishable_key }),
          ...(matched.secret_key && includeSecretKey && { [secretKeyName]: matched.secret_key }),
        };
        return pulled;
      }),
    );

    if (options.print) {
      yield* (yield* Log).data(formatEnvLines(vars));
      return;
    }

    const targetFile = yield* files.targetEnvFile(cwd, options.file, yield* files.envFile(cwd));
    yield* files.mergeEnvFile(targetFile, vars);
    yield* output.info(`Environment variables written to ${options.file ?? basename(targetFile)}`);
  },
  // Inside init, autoclaim and doctor --fix, the pull draws its own frame
  // nested in theirs.
  (program) =>
    Output.use((output) =>
      output.withGutter("Pulling environment variables", program, { nested: true }),
    ),
);

/**
 * `clerk env pull` as an Effect program: merges the targeted instance's keys
 * into the project's env file, or prints them with `--print`.
 */
export const envPullProgram = Effect.fn("env.pull")(function* (options: EnvPullOptions) {
  // Refused before the frame opens, so the usage error prints without one.
  if (options.print && options.file) {
    return yield* new UsageError({ message: "--print and --file cannot be combined." });
  }
  yield* pullInFrame(options);
});

/**
 * Commander action for `clerk env pull`. Load it with a dynamic `import()`
 * so callers don't pay Effect's startup cost.
 */
export async function pull(options: EnvPullOptions): Promise<void> {
  await runCliEffect(envPullProgram(options), MainLayer);
}
