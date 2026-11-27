import { createHash } from "node:crypto";
import { Effect } from "effect";
import { HttpClientError } from "effect/http";
import { ERROR_CODE } from "../../../startup/errors.ts";
import { AndroidSetupError, IOSSetupError, PlapiRequestError } from "../../../lib/errors.ts";
import { decodePublishableKey } from "../../../lib/fapi.ts";
import { Plapi } from "../../../lib/plapi.ts";
import type { NativeSetupError, SetupErrorFactory } from "./types.ts";

/** The engine's setup error, reporting a Clerk response that doesn't match the request. */
const unexpectedResponse = <E extends NativeSetupError>(error: E): E =>
  (error._tag === "IOSSetupError"
    ? new IOSSetupError({ message: error.message, code: ERROR_CODE.PLAPI_UNEXPECTED_RESPONSE })
    : new AndroidSetupError({
        message: error.message,
        code: ERROR_CODE.PLAPI_UNEXPECTED_RESPONSE,
      })) as E;

export type InstanceEnvironment = "development" | "production";

/** The Clerk instance a native app is set up against, with its public key and Frontend API host. */
export interface InstanceContext {
  applicationId: string;
  instanceId: string;
  publishableKey: string;
  frontendHost: string;
}

/**
 * Finds the one instance of the linked application in `environment`, and its publishable key.
 * Native setup never reads secret keys. `setupError` names the engine the failure belongs to.
 */
export const resolveInstance = Effect.fn("native.resolveInstance")(function* <
  E extends NativeSetupError,
>(
  input: { applicationId: string; instanceId?: string },
  environment: InstanceEnvironment,
  setupError: SetupErrorFactory<E>,
) {
  const plapi = yield* Plapi;
  const application = yield* plapi.fetchApplication(input.applicationId, {
    includeSecretKeys: false,
  });
  if (application.application_id !== input.applicationId)
    return yield* unexpectedResponse(
      setupError("Clerk returned a different application; review the linked account."),
    );
  const instances = application.instances.filter(
    (instance) =>
      instance.environment_type === environment &&
      (!input.instanceId || instance.instance_id === input.instanceId),
  );
  if (instances.length !== 1 || !instances[0]!.instance_id)
    return yield* setupError(`Select exactly one ${environment} instance for native setup.`);
  const instance = instances[0]!;
  // An instance without a key fails the decode as a malformed key would.
  const publishableKey = instance.publishable_key ?? "";
  const decoded = yield* decodePublishableKey(publishableKey);
  if (decoded.instanceType !== environment)
    return yield* setupError(`Native setup requires a ${environment} publishable key.`);
  return {
    applicationId: input.applicationId,
    instanceId: instance.instance_id,
    publishableKey,
    frontendHost: decoded.fapiHost,
  } satisfies InstanceContext;
});

/**
 * A create whose outcome is unknown: the connection failed, or the server
 * answered 422 or 5xx after possibly writing the row.
 */
export const outcomeUnknown = (error: unknown) =>
  error instanceof HttpClientError.HttpClientError ||
  (error instanceof PlapiRequestError && (error.status === 422 || error.status >= 500));

/**
 * A deterministic `Idempotency-Key`, so a rerun within the server's idempotency window replays
 * the original response instead of creating a second registration.
 */
export function idempotencyKey(prefix: string, material: unknown): string {
  return `${prefix}-${createHash("sha256").update(JSON.stringify(material)).digest("hex")}`;
}

/**
 * Creates a native registration and confirms Clerk recorded the requested identity. A concurrent
 * creator or a lost successful response can leave the row in place, so a failed create re-reads
 * the registrations and accepts a matching one; it never creates a second registration.
 */
export const registerNativeApplication = <T, E1, R1, E2, R2, E3, R3, M>(options: {
  create: Effect.Effect<T, E1, R1>;
  list: Effect.Effect<ReadonlyArray<T>, E2, R2>;
  matching: (registrations: ReadonlyArray<T>) => Effect.Effect<T | undefined, E3, R3>;
  /** The error for a successful create whose response doesn't carry the requested identity. */
  mismatch: () => M;
}) =>
  Effect.gen(function* () {
    const created = yield* options.create;
    if (!(yield* options.matching([created]))) return yield* Effect.fail(options.mismatch());
  }).pipe(
    Effect.catchIf(outcomeUnknown, (error) =>
      Effect.gen(function* () {
        // If the re-read fails too, report the create failure, which says why.
        const current = yield* options.list.pipe(Effect.mapError(() => error));
        if (!(yield* options.matching(current))) return yield* Effect.fail(error);
      }),
    ),
  );
