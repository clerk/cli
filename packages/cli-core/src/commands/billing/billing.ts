import { Effect, Option } from "effect";
import { Mode } from "../../lib/mode.ts";
import type { AppContextOptions } from "../../startup/config.ts";
import { keylessCopy } from "../../lib/copy.ts";
import { ClaimRequiredError, UsageError } from "../../lib/errors.ts";
import { keyAccess, resolveInstanceTarget } from "../../lib/keyless-target.ts";
import { Log } from "../../lib/log.ts";
import { NEXT_STEPS } from "../../lib/next-steps.ts";
import { PackageManagers } from "../../lib/package-manager.ts";
import { answeredByYes, Prompts } from "../../lib/prompts.ts";
import { MainLayer, runCliEffect } from "../../lib/runtime.ts";
import { Skills } from "../../lib/skills.ts";
import { Output } from "../../lib/ui.ts";
import { applyConfigPatch } from "../config/apply-patch.ts";

interface BillingOptions extends AppContextOptions {
  for?: string[];
  yes?: boolean;
  dryRun?: boolean;
  skills?: boolean;
}

type Target = "orgs" | "users";

// `org`/`user` are accepted as aliases for backward compatibility with the
// initial release that used singular tokens.
const TARGET_ALIASES: Record<string, Target> = {
  org: "orgs",
  orgs: "orgs",
  user: "users",
  users: "users",
};

// Accepts variadic (`--for orgs users`), CSV (`--for orgs,users`), or repeated
// (`--for orgs --for users`) — mirrors `--keys` on `clerk config pull`.
const parseForTargets = Effect.fn("billing.parseForTargets")(function* (
  values: string[] | undefined,
) {
  if (!values?.length) return ["orgs", "users"] as Target[];
  const seen = new Set<Target>();
  for (const value of values) {
    for (const part of value.split(",")) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const canonical = TARGET_ALIASES[trimmed];
      if (!canonical) {
        return yield* new UsageError({
          message: `Invalid --for value: "${trimmed}". Expected "orgs" and/or "users".`,
        });
      }
      seen.add(canonical);
    }
  }
  if (seen.size === 0) {
    return yield* new UsageError({
      message: '--for must include at least one of: "orgs", "users".',
    });
  }
  return [...seen];
});

function describeTargets(targets: Target[]): string {
  const parts = targets.map((t) => (t === "orgs" ? "organizations" : "users"));
  return parts.length === 2 ? `${parts[0]} and ${parts[1]}` : parts[0]!;
}

/**
 * Parse `--for` and resolve the instance. Billing settings live only in the
 * account-level config document — Clerk's Backend API exposes no billing
 * resource — so these commands can't run against any keyless target the way
 * the org toggles can. The refusal asks Clerk whether the key's application is
 * claimed, to word itself.
 */
const resolveBillingTarget = Effect.fn("billing.resolveTarget")(function* (
  options: BillingOptions,
) {
  const targets = yield* parseForTargets(options.for);
  const target = yield* resolveInstanceTarget({
    ...options,
    cwd: options.cwd ?? process.cwd(),
  });
  if (target.kind === "keyless") {
    return yield* new ClaimRequiredError({
      message: keylessCopy.billingNeedsClaimedApplication(yield* keyAccess(target.keyless)),
    });
  }
  return { targets, target };
});

/**
 * Offer the `clerk-billing` agent skill. `clerk init` doesn't bundle it —
 * billing is opt-in — so enabling billing is where it's surfaced.
 */
const offerBillingSkillInstall = Effect.fn("billing.offerSkillInstall")(function* (
  options: BillingOptions,
  cwd: string,
) {
  const { isHuman, isAgent } = yield* Mode;
  const log = yield* Log;
  const skipPrompt = options.yes === true || isAgent;

  const ok = yield* (yield* Prompts).confirm({
    message: "Install the `clerk-billing` agent skill? (gives AI agents Clerk billing context)",
    default: true,
    answeredBy: answeredByYes(skipPrompt),
  });
  if (!ok) return;

  const interactive = isHuman && !skipPrompt;
  const skills = yield* Skills;
  const packageManager = yield* (yield* PackageManagers).detect(cwd);
  const runner = yield* skills.resolveRunner(packageManager, interactive);
  if (Option.isNone(runner)) return;

  const installed = yield* skills.add({
    runner: runner.value,
    cwd,
    source: "clerk/skills",
    skills: ["clerk-billing"],
    interactive,
    label: "clerk-billing",
  });
  if (installed) {
    yield* log.blank;
    yield* log.success("`clerk-billing` agent skill installed.");
  }
});

/**
 * `clerk enable billing` as an Effect program: turns billing on for the
 * targets `--for` names, then offers the `clerk-billing` agent skill.
 */
export const billingEnableProgram = Effect.fn("billing.enable")(function* (
  options: BillingOptions,
) {
  const { targets, target } = yield* resolveBillingTarget(options);
  const cwd = options.cwd ?? process.cwd();

  const billing: Record<string, unknown> = {};
  const payload: Record<string, unknown> = { billing };
  if (targets.includes("orgs")) {
    billing.organization_enabled = true;
    // Org billing requires orgs enabled; cascade is idempotent.
    payload.organization_settings = { enabled: true };
  }
  if (targets.includes("users")) {
    billing.user_enabled = true;
  }

  const enable = Effect.gen(function* () {
    const applied = yield* applyConfigPatch({
      target,
      payload,
      verb: `Enabling billing for ${describeTargets(targets)}`,
      successMessage: `Billing enabled for ${describeTargets(targets)}`,
      failureContext: "Failed to enable billing",
      yes: options.yes,
      dryRun: options.dryRun,
    });
    if (!applied || options.dryRun) return false;

    if (options.skills !== false) yield* offerBillingSkillInstall(options, cwd);
    return true;
  });

  const output = yield* Output;
  yield* output.withGutter("Enabling billing", enable, {
    nextSteps: (enabled) => (enabled ? NEXT_STEPS.ENABLE_BILLING : undefined),
  });
});

/**
 * `clerk disable billing` as an Effect program: turns billing off for the
 * targets `--for` names, leaving organizations themselves enabled.
 */
export const billingDisableProgram = Effect.fn("billing.disable")(function* (
  options: BillingOptions,
) {
  const { targets, target } = yield* resolveBillingTarget(options);

  // No cascade: leave organization_settings untouched.
  const billing: Record<string, unknown> = {};
  if (targets.includes("orgs")) billing.organization_enabled = false;
  if (targets.includes("users")) billing.user_enabled = false;

  const output = yield* Output;
  yield* output.withGutter(
    "Disabling billing",
    applyConfigPatch({
      target,
      payload: { billing },
      verb: `Disabling billing for ${describeTargets(targets)}`,
      successMessage: `Billing disabled for ${describeTargets(targets)}`,
      failureContext: "Failed to disable billing",
      yes: options.yes,
      dryRun: options.dryRun,
    }),
  );
});

/**
 * Commander action for `clerk enable billing`.
 */
export async function billingEnable(options: BillingOptions): Promise<void> {
  await runCliEffect(billingEnableProgram(options), MainLayer);
}

/**
 * Commander action for `clerk disable billing`.
 */
export async function billingDisable(options: BillingOptions): Promise<void> {
  await runCliEffect(billingDisableProgram(options), MainLayer);
}
