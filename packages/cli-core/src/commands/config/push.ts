import { Effect, FileSystem, Stdio, Stream } from "effect";
import { Mode } from "../../lib/mode.ts";
import type { AppContextOptions } from "../../startup/config.ts";
import { keylessCopy } from "../../lib/copy.ts";
import { ERROR_CODE } from "../../startup/errors.ts";
import {
  ClaimRequiredError,
  InputFileError,
  UsageError,
  UserAbortError,
} from "../../lib/errors.ts";
import { keyAccess, resolveInstanceTarget } from "../../lib/keyless-target.ts";
import { Log } from "../../lib/log.ts";
import { credentialPlaceholder, credentialPlaceholderPaths } from "../../lib/oauth-config.ts";
import { NEXT_STEPS } from "../../lib/next-steps.ts";
import { answeredByYes, Prompts } from "../../lib/prompts.ts";
import { MainLayer, runCliEffect } from "../../lib/runtime.ts";
import { Output } from "../../lib/ui.ts";
import { diffLines, hasConfigChanges, writeOutcome } from "./diff.ts";
import { LOCAL_DRY_RUN_MESSAGE, supportsServerDryRun, type ConfigMethod } from "./io-types.ts";
import { assertPayloadWritable, readInstanceConfig, writeInstanceConfig } from "./io.ts";
import { REDACTED, redactSecrets, redactedSecretPaths } from "./redact.ts";

interface ConfigPushOptions extends AppContextOptions {
  file?: string;
  json?: string;
  dryRun?: boolean;
  yes?: boolean;
  destructive?: boolean;
}

type Operation = {
  method: ConfigMethod;
  verb: string;
  warning?: string;
  title: string;
};

const PUT_OP: Operation = {
  method: "PUT",
  verb: "Replacing",
  warning: "This will overwrite the entire instance configuration.",
  title: "Replacing configuration",
};

const PATCH_OP: Operation = {
  method: "PATCH",
  verb: "Updating",
  title: "Patching configuration",
};

const NO_INPUT_MESSAGE =
  "No input provided. Use --file <path>, --json <string>, or pipe JSON to stdin.\n" +
  "  Example: clerk config patch --file config.json\n" +
  '  Example: clerk config patch --json \'{"session":{"lifetime":3600}}\'\n' +
  "  Example: cat config.json | clerk config patch";

/**
 * The raw config JSON from `--json`, `--file`, or piped stdin, in that order.
 */
const readInput = Effect.fn("config.readInput")(function* (options: ConfigPushOptions) {
  if (options.json) return options.json;

  if (options.file) {
    const path = options.file;
    const fs = yield* FileSystem.FileSystem;
    // Only a regular file counts: a directory is "not found", as `Bun.file`
    // reported it on main.
    const isFile = yield* fs.stat(path).pipe(
      Effect.map((info) => info.type === "File"),
      Effect.orElseSucceed(() => false),
    );
    if (!isFile) {
      return yield* new UsageError({
        message: `File not found: ${path}`,
        code: ERROR_CODE.FILE_NOT_FOUND,
      });
    }
    return yield* fs
      .readFileString(path)
      .pipe(Effect.mapError((cause) => new InputFileError({ path, cause })));
  }

  if (!(yield* Prompts).stdinIsTerminal) {
    const stdio = yield* Stdio.Stdio;
    const text = (yield* Stream.mkString(Stream.decodeText(stdio.stdin)).pipe(Effect.orDie)).trim();
    if (!text) return yield* new UsageError({ message: "No input received from stdin" });
    return text;
  }

  return yield* new UsageError({ message: NO_INPUT_MESSAGE });
});

/**
 * Parses the raw input into a config object, rejecting anything else.
 */
const parsePayload = Effect.fn("config.parsePayload")(function* (rawInput: string) {
  const payload: unknown = yield* Effect.try({
    try: () => JSON.parse(rawInput) as unknown,
    catch: () =>
      new UsageError({
        message: "Invalid JSON input. Please provide valid JSON.",
        code: ERROR_CODE.INVALID_JSON,
      }),
  });

  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    return yield* new UsageError({
      message: "Config must be a JSON object.",
      code: ERROR_CODE.INVALID_JSON,
    });
  }

  // Strip config_version — it's returned by pull but not accepted by the backend
  const config = { ...(payload as Record<string, unknown>) };
  delete config.config_version;
  return config;
});

/**
 * `clerk deploy`'s `oauth.setup` payload is a template the user fills in.
 * Saved with a placeholder left, the placeholder would become the production
 * credential, so it is refused before any config read or write, dry runs
 * included. The message names fields and placeholders only, never a value.
 */
const assertNoCredentialPlaceholders = Effect.fn("config.assertNoCredentialPlaceholders")(
  function* (payload: Record<string, unknown>) {
    const paths = credentialPlaceholderPaths(payload);
    if (paths.length === 0) return;
    const placeholders = paths.map((path) =>
      credentialPlaceholder(path.slice(path.lastIndexOf(".") + 1)),
    );
    return yield* new UsageError({
      message:
        paths.length === 1
          ? `Nothing was saved: ${paths[0]} still holds its placeholder, ${placeholders[0]}. ` +
            "Replace it with the real value, then run the command again."
          : `Nothing was saved: ${new Intl.ListFormat("en", { type: "conjunction" }).format(paths)} ` +
            `still hold their placeholders (${placeholders.join(", ")}). ` +
            "Replace them with the real values, then run the command again.",
    });
  },
);

/**
 * `patch` and `put` print secret-named values as `[REDACTED]`. That output fed
 * back in would save the text over the real secret, so it is refused before
 * any config read or write, dry runs included.
 */
const assertNoRedactedSecrets = Effect.fn("config.assertNoRedactedSecrets")(function* (
  payload: Record<string, unknown>,
) {
  const paths = redactedSecretPaths(payload);
  if (paths.length === 0) return;
  return yield* new UsageError({
    message:
      paths.length === 1
        ? `Nothing was saved: ${paths[0]} holds ${REDACTED}, which \`clerk config\` prints in place ` +
          "of a secret. Replace it with the real value, then run the command again."
        : `Nothing was saved: ${new Intl.ListFormat("en", { type: "conjunction" }).format(paths)} ` +
          `hold ${REDACTED}, which \`clerk config\` prints in place of a secret. ` +
          "Replace them with the real values, then run the command again.",
  });
});

const configPush = Effect.fn("config.push")(function* (options: ConfigPushOptions, op: Operation) {
  const target = yield* resolveInstanceTarget({ ...options, cwd: options.cwd ?? process.cwd() });

  if (target.kind === "keyless" && op.method === "PUT") {
    return yield* new ClaimRequiredError({
      message: keylessCopy.putNeedsClaimedApplication(yield* keyAccess(target.keyless)),
    });
  }

  const configPayload = yield* parsePayload(yield* readInput(options));
  yield* assertNoCredentialPlaceholders(configPayload);
  yield* assertNoRedactedSecrets(configPayload);
  yield* assertPayloadWritable(target, configPayload);

  const output = yield* Output;
  const log = yield* Log;
  const { isHuman } = yield* Mode;
  const isPatch = op.method === "PATCH";

  const push = Effect.gen(function* () {
    const currentConfig = {
      ...(yield* output.withSpinner(
        "Fetching current config...",
        readInstanceConfig(target, configPayload),
      )),
    };
    delete currentConfig.config_version;

    if (!hasConfigChanges(currentConfig, configPayload, isPatch)) {
      return yield* log.info(
        options.dryRun ? "[dry-run] No changes detected" : "No changes detected",
      );
    }

    const prefix = options.dryRun ? `[dry-run] Proposing ${op.method}` : op.verb;
    yield* log.info(`\n${prefix} config on ${target.label}:\n`);
    for (const line of diffLines(currentConfig, configPayload, isPatch, isHuman)) {
      yield* log.raw(line);
    }

    if (options.dryRun && !supportsServerDryRun(target)) {
      yield* log.success(LOCAL_DRY_RUN_MESSAGE);
      return yield* output.nextSteps(NEXT_STEPS.CONFIG_DRY_RUN_PATCH);
    }

    if (!options.dryRun) {
      // Agent mode proceeds without asking, as `--yes` does.
      const answered = options.yes || !isHuman;
      if (!answered && op.warning) yield* log.warn(op.warning);
      const ok = yield* (yield* Prompts).confirm({
        message: "Proceed?",
        answeredBy: answeredByYes(answered),
      });
      if (!ok) return yield* new UserAbortError();
    }

    const spinnerMsg = options.dryRun
      ? `[dry-run] Validating config on ${target.label}...`
      : `${op.verb} config on ${target.label}...`;
    const result = yield* output.withSpinner(
      spinnerMsg,
      writeInstanceConfig(target, configPayload, {
        method: op.method,
        destructive: options.destructive,
        dryRun: options.dryRun,
        failureContext: "Failed to push config",
      }),
    );
    yield* log.data(JSON.stringify(redactSecrets(result.body), null, 2));

    if (options.dryRun) {
      yield* log.success("[dry-run] Validation passed — no changes applied");
      return yield* output.nextSteps(
        isPatch ? NEXT_STEPS.CONFIG_DRY_RUN_PATCH : NEXT_STEPS.CONFIG_DRY_RUN_PUT,
      );
    }

    const outcome = writeOutcome(result.verification, "Config pushed successfully");
    if (outcome.warning) yield* log.warn(outcome.warning);
    yield* log.success(outcome.success);
    yield* output.nextSteps(NEXT_STEPS.CONFIG_PUSH);
  });

  // The frame opens only once the input is known to be writable, as before:
  // a usage error prints without one.
  yield* output.withGutter(op.title, push);
});

/**
 * `clerk config patch` as an Effect program: merges the input into the
 * targeted instance's config after showing the diff.
 */
export const configPatchProgram = Effect.fn("config.patch")(function* (options: ConfigPushOptions) {
  yield* configPush(options, PATCH_OP);
});

/**
 * `clerk config put` as an Effect program: replaces the targeted instance's
 * config with the input after showing the diff.
 */
export const configPutProgram = Effect.fn("config.put")(function* (options: ConfigPushOptions) {
  yield* configPush(options, PUT_OP);
});

/**
 * Commander action for `clerk config patch`.
 */
export async function configPatch(options: ConfigPushOptions): Promise<void> {
  await runCliEffect(configPatchProgram(options), MainLayer);
}

/**
 * Commander action for `clerk config put`.
 */
export async function configPut(options: ConfigPushOptions): Promise<void> {
  await runCliEffect(configPutProgram(options), MainLayer);
}
