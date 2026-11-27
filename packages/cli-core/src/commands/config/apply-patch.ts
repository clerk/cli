/**
 * The fetch, diff, confirm, and PATCH a feature toggle runs, with the same
 * output as `clerk config patch`.
 */

import { Effect } from "effect";
import { Mode } from "../../lib/mode.ts";
import { UserAbortError } from "../../lib/errors.ts";
import type { InstanceTarget } from "../../lib/keyless-target.ts";
import { Log } from "../../lib/log.ts";
import { answeredByYes, Prompts } from "../../lib/prompts.ts";
import { Output } from "../../lib/ui.ts";
import { diffLines, hasConfigChanges, writeOutcome } from "./diff.ts";
import { LOCAL_DRY_RUN_MESSAGE, supportsServerDryRun } from "./io-types.ts";
import { assertPayloadWritable, readInstanceConfig, writeInstanceConfig } from "./io.ts";
import { redactSecrets } from "./redact.ts";

export interface ApplyPatchOptions {
  readonly target: InstanceTarget;
  readonly payload: Record<string, unknown>;
  readonly verb: string;
  readonly successMessage: string;
  readonly failureContext: string;
  readonly yes?: boolean;
  readonly dryRun?: boolean;
  readonly warning?: string;
  /** Pre-fetched current config; skips the extra GET when caller already has it. */
  readonly currentConfig?: Record<string, unknown>;
  /** Receives the response body: the written document, or the projection under `--dry-run`. */
  readonly onWritten?: (body: Record<string, unknown>) => void;
}

/**
 * Fetch + diff + confirm + PATCH, matching `clerk config patch` semantics.
 * Succeeds with whether anything was sent: `false` when the payload changes
 * nothing.
 */
export const applyConfigPatch = Effect.fn("config.applyPatch")(function* (opts: ApplyPatchOptions) {
  const { target, payload, verb, successMessage, failureContext, yes, dryRun, warning } = opts;
  const output = yield* Output;
  const log = yield* Log;
  const { isHuman } = yield* Mode;

  yield* assertPayloadWritable(target, payload);

  const current =
    opts.currentConfig ??
    (yield* output.withSpinner("Fetching current config...", readInstanceConfig(target, payload)));

  if (!hasConfigChanges(current, payload, true)) {
    yield* log.info(dryRun ? "[dry-run] No changes detected" : "No changes detected");
    return false;
  }

  const headline = `${dryRun ? "[dry-run] " : ""}${verb} on ${target.label}:`;
  yield* log.info(`\n${headline}\n`);
  for (const line of diffLines(current, payload, true, isHuman)) yield* log.raw(line);

  // Warning prints whenever it's set, even when --yes or agent mode skips the
  // prompt — the warning is an audit signal, not a confirmation cue.
  if (warning) yield* log.warn(warning);

  if (dryRun && !supportsServerDryRun(target)) {
    yield* log.success(LOCAL_DRY_RUN_MESSAGE);
    return true;
  }

  if (!dryRun) {
    // Agent mode proceeds without asking, as `--yes` does.
    const ok = yield* (yield* Prompts).confirm({
      message: "Proceed?",
      answeredBy: answeredByYes(yes || !isHuman),
    });
    if (!ok) return yield* new UserAbortError();
  }

  const spinnerMsg = `${dryRun ? "[dry-run] " : ""}${verb} on ${target.label}...`;
  const result = yield* output.withSpinner(
    spinnerMsg,
    writeInstanceConfig(target, payload, { method: "PATCH", dryRun, failureContext }),
  );

  yield* log.debug(`config: ${JSON.stringify(redactSecrets(result.body))}`);
  opts.onWritten?.(result.body);
  if (dryRun) {
    yield* log.success("[dry-run] Validation passed — no changes applied");
  } else {
    const outcome = writeOutcome(result.verification, successMessage);
    if (outcome.warning) yield* log.warn(outcome.warning);
    yield* log.success(outcome.success);
  }
  return true;
});
