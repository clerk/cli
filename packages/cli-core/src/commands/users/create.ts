import { Effect, FileSystem } from "effect";
import { resolveBapiSecretKey } from "../../lib/bapi-command.ts";
import { Bapi } from "../../lib/bapi.ts";
import { ERROR_CODE } from "../../startup/errors.ts";
import { InputFileError, UsageError, UserAbortError } from "../../lib/errors.ts";
import { Log } from "../../lib/log.ts";
import { answeredByYes, Prompts } from "../../lib/prompts.ts";
import { MainLayer, runCliEffect } from "../../lib/runtime.ts";
import { Output } from "../../lib/ui.ts";
import {
  buildCreateUserPayload,
  mergeUsersPayload,
  redactUsersDisplayPayload,
} from "../../lib/users.ts";
import { Mode } from "../../lib/mode.ts";
import { runCreateWizard } from "./create-wizard.ts";
import { getUserId, printUsersMutationResult, reportUsersBapiError } from "./output.ts";

export type CreateUserOptions = {
  email?: string;
  phone?: string;
  username?: string;
  password?: string;
  firstName?: string;
  lastName?: string;
  externalId?: string;
  json?: boolean;
  data?: string;
  file?: string;
  app?: string;
  instance?: string;
  secretKey?: string;
  dryRun?: boolean;
  yes?: boolean;
  /** The directory to resolve the target from; defaults to the process's. */
  cwd?: string;
};

/**
 * How a create that reached BAPI ended: the new user's ID, or a failure the
 * command already reported.
 */
type CreateOutcome =
  | { readonly failed: false; readonly userId?: string }
  | { readonly failed: true };

const noInputMessage = () =>
  "No input provided. Pass curated flags, -d <json>, or --file <path>.\n" +
  "  Example: clerk users create --email alice@example.com --first-name Alice\n" +
  '  Example: clerk users create -d \'{"email_address":["alice@example.com"]}\'\n' +
  "  Example: clerk users create --file user.json";

function hasCreateFlagPayload(options: CreateUserOptions): boolean {
  return Boolean(
    options.email ||
    options.phone ||
    options.username ||
    options.password ||
    options.firstName ||
    options.lastName ||
    options.externalId,
  );
}

/**
 * The raw request body from `-d` or `--file`.
 */
const readPayloadInput = Effect.fn("users.create.readPayloadInput")(function* (options: {
  data?: string;
  file?: string;
}) {
  if (options.data) return options.data;
  const path = options.file ?? "";
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(path).pipe(Effect.orElseSucceed(() => false)))) {
    return yield* new UsageError({
      message: `File not found: ${path}`,
      code: ERROR_CODE.FILE_NOT_FOUND,
    });
  }
  return yield* fs
    .readFileString(path)
    .pipe(Effect.mapError((cause) => new InputFileError({ path, cause })));
});

/**
 * `rawInput` as a user payload, which must be a JSON object.
 */
const parsePayload = (rawInput: string) =>
  Effect.suspend(() => {
    let payload: unknown;
    try {
      payload = JSON.parse(rawInput);
    } catch {
      return Effect.fail(
        new UsageError({
          message: "Invalid JSON input. Please provide valid JSON.",
          code: ERROR_CODE.INVALID_JSON,
        }),
      );
    }
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
      return Effect.fail(
        new UsageError({
          message: "User payload must be a JSON object.",
          code: ERROR_CODE.INVALID_JSON,
        }),
      );
    }
    return Effect.succeed(payload as Record<string, unknown>);
  });

/**
 * The request body and the options it was built from: a raw body, the
 * curated flags, or what the wizard asked for in human mode.
 */
const resolveCreate = Effect.fn("users.create.resolve")(function* (
  options: CreateUserOptions,
  cwd: string,
) {
  let basePayload: Record<string, unknown> = {};
  let resolved = options;
  if (options.data || options.file) {
    basePayload = yield* parsePayload(yield* readPayloadInput(options));
  } else if (!hasCreateFlagPayload(options)) {
    if (!(yield* Mode).isHuman) return yield* new UsageError({ message: noInputMessage() });
    const { fields, targeting } = yield* runCreateWizard({
      app: options.app,
      instance: options.instance,
      secretKey: options.secretKey,
      cwd,
    });
    if (Object.keys(fields).length === 0) {
      return yield* new UsageError({ message: noInputMessage() });
    }
    resolved = { ...options, ...targeting, ...fields };
  }
  return {
    payload: mergeUsersPayload(basePayload, buildCreateUserPayload(resolved)),
    resolved,
  };
});

/**
 * Confirm (human mode, without `--yes`), POST the user, and report it.
 */
const createUser = Effect.fn("users.create.send")(function* (
  payload: Record<string, unknown>,
  resolved: CreateUserOptions,
  secretKey: string,
) {
  const log = yield* Log;
  // Agent mode proceeds without asking, as `--yes` does.
  const answered = resolved.yes || (yield* Mode).isAgent;
  if (!answered) {
    yield* log.info("\nAbout to POST /v1/users");
    yield* log.blank;
    yield* log.info(JSON.stringify(redactUsersDisplayPayload(payload), null, 2));
  }
  const ok = yield* (yield* Prompts).confirm({
    message: "Proceed?",
    answeredBy: answeredByYes(answered),
  });
  if (!ok) return yield* new UserAbortError();

  const bapi = yield* Bapi;
  return yield* (yield* Output)
    .withSpinner("Creating user...", bapi.request("POST", "/users", secretKey, payload))
    .pipe(
      Effect.flatMap((body) =>
        Effect.as(printUsersMutationResult("Created user", body, resolved), {
          failed: false,
          userId: getUserId(body),
        } as CreateOutcome),
      ),
      Effect.catchTag("BapiRequestError", (error) =>
        Effect.as(reportUsersBapiError(error, "Failed to create user", resolved), {
          failed: true,
        } as CreateOutcome),
      ),
    );
});

/**
 * `clerk users create` as an Effect program.
 */
export const usersCreateProgram = Effect.fn("users.create")(function* (options: CreateUserOptions) {
  const cwd = options.cwd ?? process.cwd();
  const { payload, resolved } = yield* resolveCreate(options, cwd);
  const output = yield* Output;

  if (resolved.dryRun) {
    const log = yield* Log;
    return yield* output.withGutter(
      "Creating user",
      Effect.gen(function* () {
        yield* log.info("[dry-run] POST /v1/users");
        yield* log.blank;
        yield* log.info(JSON.stringify(redactUsersDisplayPayload(payload), null, 2));
      }),
      { json: resolved.json },
    );
  }

  const secretKey = yield* resolveBapiSecretKey({
    secretKey: resolved.secretKey,
    app: resolved.app,
    instance: resolved.instance,
    cwd,
  });

  yield* output.withGutter("Creating user", createUser(payload, resolved, secretKey), {
    json: resolved.json,
    nextSteps: (outcome) =>
      !outcome.failed && outcome.userId
        ? [`Run \`clerk users open ${outcome.userId}\` to view this user in the dashboard`]
        : undefined,
    outro: (outcome) => (outcome.failed ? "Failed" : "Done"),
  });
});

/**
 * Commander action for `clerk users create`.
 */
export async function create(options: CreateUserOptions): Promise<void> {
  await runCliEffect(usersCreateProgram(options), MainLayer);
}
