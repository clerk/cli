import { Effect } from "effect";
import { keylessCopy } from "../../lib/copy.ts";
import { ClaimRequiredError, InstanceNotFoundError, withApiContext } from "../../lib/errors.ts";
import { resolveInstanceTarget } from "../../lib/keyless-target.ts";
import { Plapi } from "../../lib/plapi.ts";
import { Output } from "../../lib/ui.ts";
import { buildReport } from "./evaluate.ts";
import type { CheckInput, InstanceConfig, InstanceRef } from "./types.ts";

const resolveEnvironmentType = Effect.fn("security.resolveEnvironmentType")(function* (
  appId: string,
  instanceId: string,
  label: string,
) {
  if (label === "development" || label === "production") return label;
  const app = yield* (yield* Plapi).fetchApplication(appId);
  const instance = app.instances.find((i) => i.instance_id === instanceId);
  if (!instance) {
    return yield* new InstanceNotFoundError({
      message: `Instance ${instanceId} does not belong to application ${appId}.`,
    });
  }
  return instance.environment_type;
});

const fetchAuditInput = Effect.fn("security.fetchAuditInput")(function* (
  appId: string,
  instanceId: string,
  instanceLabel: string,
) {
  const plapi = yield* Plapi;
  const [config, environmentType] = yield* Effect.all(
    [
      plapi.fetchInstanceConfig(appId, instanceId).pipe(withApiContext("Failed to fetch config")),
      resolveEnvironmentType(appId, instanceId, instanceLabel).pipe(
        withApiContext("Failed to fetch application"),
      ),
    ],
    { concurrency: "unbounded" },
  );
  return { config: config as InstanceConfig, environmentType };
});

/**
 * Resolve the targeted instance, fetch its config document, and evaluate it.
 * An unclaimed accountless application is refused: the checks read the
 * account-level config document, which its secret key can't reach.
 */
export const loadAudit = Effect.fn("security.loadAudit")(function* (options: {
  app?: string;
  instance?: string;
  cwd?: string;
}) {
  const target = yield* resolveInstanceTarget({ ...options, cwd: options.cwd ?? process.cwd() });
  if (target.kind === "keyless") {
    return yield* new ClaimRequiredError({
      message: keylessCopy.securityNeedsClaimedApplication(),
    });
  }

  const { appId, instanceId, instanceLabel } = target.ctx;
  const { config, environmentType } = yield* (yield* Output).withSpinner(
    `Fetching config from ${target.label}...`,
    fetchAuditInput(appId, instanceId, instanceLabel),
  );

  const ref: InstanceRef = { appId, instanceId, environmentType, label: target.label };
  const input: CheckInput = { config, environmentType };
  return { target, input, report: buildReport(input, ref) };
});
