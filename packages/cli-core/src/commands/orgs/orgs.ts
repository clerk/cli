import { Effect } from "effect";
import { Mode } from "../../lib/mode.ts";
import type { AppContextOptions } from "../../startup/config.ts";
import { UsageError, withApiContext } from "../../lib/errors.ts";
import { resolveInstanceTarget } from "../../lib/keyless-target.ts";
import { NEXT_STEPS } from "../../lib/next-steps.ts";
import { Plapi } from "../../lib/plapi.ts";
import { MainLayer, runCliEffect } from "../../lib/runtime.ts";
import { Output } from "../../lib/ui.ts";
import { applyConfigPatch } from "../config/apply-patch.ts";

interface OrgsOptions extends AppContextOptions {
  forceSelection?: boolean;
  autoCreate?: boolean;
  maxMembers?: string;
  domains?: boolean;
  yes?: boolean;
  dryRun?: boolean;
}

const parsePositiveInt = Effect.fn("orgs.parsePositiveInt")(function* (
  value: string,
  flag: string,
) {
  // Reject anything that isn't a sequence of digits — `parseInt("12abc", 10)`
  // would silently truncate and ship corrupt data to the API.
  const n = /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(n) || n < 1) {
    return yield* new UsageError({
      message: `${flag} must be a positive integer (got "${value}").`,
    });
  }
  return n;
});

/**
 * `clerk enable orgs` as an Effect program: turns organizations on, with the
 * optional settings the flags name.
 */
export const orgsEnableProgram = Effect.fn("orgs.enable")(function* (options: OrgsOptions) {
  const target = yield* resolveInstanceTarget({ ...options, cwd: options.cwd ?? process.cwd() });

  const orgSettings: Record<string, unknown> = { enabled: true };
  if (options.forceSelection) orgSettings.force_organization_selection = true;
  if (options.domains) orgSettings.domains_enabled = true;
  if (options.autoCreate) {
    // The API only auto-creates organizations when BOTH the umbrella
    // organization_creation_defaults.enabled and the nested flag are true.
    // Sending both in one patch is safe: the backend's enable transition seeds
    // defaults only for sub-settings not explicitly provided, and re-sending
    // enabled=true on an already-enabled instance is a no-op.
    orgSettings.organization_creation_defaults = {
      enabled: true,
      automatic_organization_creation: { enabled: true },
    };
  }
  if (options.maxMembers !== undefined) {
    orgSettings.max_allowed_memberships = yield* parsePositiveInt(
      options.maxMembers,
      "--max-members",
    );
  }

  const output = yield* Output;
  yield* output.withGutter(
    "Enabling organizations",
    applyConfigPatch({
      target,
      payload: { organization_settings: orgSettings },
      verb: "Enabling organizations",
      successMessage: "Organizations enabled",
      failureContext: "Failed to enable organizations",
      yes: options.yes,
      dryRun: options.dryRun,
    }),
    {
      nextSteps: (applied) => (applied && !options.dryRun ? NEXT_STEPS.ENABLE_ORGS : undefined),
    },
  );
});

/**
 * `clerk disable orgs` as an Effect program: turns organizations off, refusing
 * in agent mode when that would strand organization billing.
 */
export const orgsDisableProgram = Effect.fn("orgs.disable")(function* (options: OrgsOptions) {
  const target = yield* resolveInstanceTarget({ ...options, cwd: options.cwd ?? process.cwd() });
  const output = yield* Output;
  const { isHuman } = yield* Mode;

  const disable = Effect.gen(function* () {
    // Billing lives only in the account-level config document, so a keyless run
    // can't read it. Skip the pre-flight fetch entirely rather than half-run it:
    // applyConfigPatch reads the group it needs on its own.
    let current: Record<string, unknown> | undefined;
    if (target.kind === "account") {
      const plapi = yield* Plapi;
      current = yield* output.withSpinner(
        "Fetching current config...",
        plapi
          .fetchInstanceConfig(target.ctx.appId, target.ctx.instanceId, [
            "billing",
            "organization_settings",
          ])
          .pipe(withApiContext("Failed to fetch config")),
      );
    }

    const billing = current?.billing as Record<string, unknown> | undefined;
    const orgBillingOn = billing?.organization_enabled === true;

    // Agent mode: refuse rather than warn-then-mutate (warn-then-mutate in CI
    // logs reads as "the warning was heeded" when it wasn't).
    if (orgBillingOn && !isHuman && !options.yes) {
      return yield* new UsageError({
        message:
          "Organization billing is enabled. Disabling organizations would leave `billing.organization_enabled` stranded. " +
          "Run `clerk disable billing --for orgs` first, or pass --yes to override.",
      });
    }

    yield* applyConfigPatch({
      target,
      payload: { organization_settings: { enabled: false } },
      verb: "Disabling organizations",
      successMessage: "Organizations disabled",
      failureContext: "Failed to disable organizations",
      yes: options.yes,
      dryRun: options.dryRun,
      warning: orgBillingOn
        ? "Organization billing is currently enabled. Disabling organizations will leave `billing.organization_enabled` stranded — consider running `clerk disable billing --for orgs` separately."
        : undefined,
      currentConfig: current,
    });
  });

  yield* output.withGutter("Disabling organizations", disable);
});

/**
 * Commander action for `clerk enable orgs`.
 */
export async function orgsEnable(options: OrgsOptions): Promise<void> {
  await runCliEffect(orgsEnableProgram(options), MainLayer);
}

/**
 * Commander action for `clerk disable orgs`.
 */
export async function orgsDisable(options: OrgsOptions): Promise<void> {
  await runCliEffect(orgsDisableProgram(options), MainLayer);
}
