import { Effect } from "effect";
import { Log } from "../../lib/log.ts";
import { Mode } from "../../lib/mode.ts";
import { NEXT_STEPS } from "../../lib/next-steps.ts";
import { MainLayer, runCliEffect } from "../../lib/runtime.ts";
import { Output } from "../../lib/ui.ts";
import { inTier } from "./evaluate.ts";
import { formatReportHuman, formatReportJson } from "./format.ts";
import { loadAudit } from "./load.ts";
import type { AuditOptions } from "./types.ts";

/**
 * `clerk security audit` as an Effect program.
 */
export const securityAuditProgram = Effect.fn("security.audit")(function* (
  options: AuditOptions = {},
) {
  const output = yield* Output;
  const log = yield* Log;
  const json = Boolean(options.json) || (yield* Mode).isAgent;

  // Opened by hand: a failed load leaves the frame to the error report.
  if (!json) yield* output.intro("Security audit");
  const { report } = yield* loadAudit(options);

  if (json) {
    yield* log.data(formatReportJson(report));
    return;
  }

  yield* log.blank;
  for (const line of formatReportHuman(report)) yield* log.info(line);

  const flags = `${options.app ? ` --app ${options.app}` : ""}${options.instance ? ` --instance ${options.instance}` : ""}`;
  // --all skips decision checks unless their flag is passed.
  const needsInput = report.findings.filter(
    (f) => f.status === "unmet" && f.decision && inTier(f, false),
  );
  const flagList = needsInput.map((f) => `\`--${f.decision!.flag}\``).join(" and ");
  const idList = needsInput.map((f) => `\`${f.id}\``).join(" and ");
  const allHint = needsInput.length
    ? `\`clerk security fix --all${flags}\` for the critical and recommended ones that need no input (add ${flagList} to include ${idList})`
    : `\`clerk security fix --all${flags}\` for every critical and recommended one`;
  yield* output.nextStepsOutro(
    report.fixCommand
      ? [
          `Run \`clerk security fix${flags}\` to choose which recommendations to apply, or ${allHint}`,
          ...NEXT_STEPS.SECURITY_AUDIT,
        ]
      : NEXT_STEPS.SECURITY_AUDIT,
  );
});

/**
 * Commander action for `clerk security audit`.
 */
export async function securityAudit(options: AuditOptions = {}): Promise<void> {
  await runCliEffect(securityAuditProgram(options), MainLayer);
}
