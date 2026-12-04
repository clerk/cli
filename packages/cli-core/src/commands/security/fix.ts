import { Effect } from "effect";
import {
  PlanInsufficientError,
  PlapiRequestError,
  UsageError,
  UserAbortError,
} from "../../lib/errors.ts";
import { Log } from "../../lib/log.ts";
import { Mode } from "../../lib/mode.ts";
import { NEXT_STEPS } from "../../lib/next-steps.ts";
import { type MultiselectOptions, Prompts } from "../../lib/prompts.ts";
import { MainLayer, runCliEffect } from "../../lib/runtime.ts";
import { Output } from "../../lib/ui.ts";
import { parseApiBody } from "../../startup/errors.ts";
import type { Example } from "../../startup/help.ts";
import { isRecord } from "../../startup/objects.ts";
import { applyConfigPatch } from "../config/apply-patch.ts";
import { CHECK_IDS, findCheck } from "./catalog.ts";
import { evaluate, fixCommand, fixableIds, inTier } from "./evaluate.ts";
import { formatScoreTransition } from "./format.ts";
import { loadAudit } from "./load.ts";
import { deepMerge, projectPatches, withoutGated } from "./merge.ts";
import { computeScore } from "./score.ts";
import type {
  AuditReport,
  CheckDef,
  CheckInput,
  DecisionFlag,
  Finding,
  FixOptions,
  FixSummary,
  InstanceConfig,
  InstanceRef,
  SkipReason,
} from "./types.ts";

const EXAMPLES: Example[] = [
  { command: "clerk security fix user-lockout device-trust --yes", description: "Apply two fixes" },
  {
    command: "clerk security fix mfa --factors authenticator,backup-code --yes",
    description: "Enable two-factor authentication",
  },
  { command: "clerk security fix --all --yes", description: "Apply every fixable recommendation" },
];

const SKIP_REASON_TEXT: Record<SkipReason, string> = {
  met: "already met",
  not_applicable: "not applicable to this instance",
};

interface Selection {
  checks: CheckDef[];
  skipped: FixSummary["skipped"];
}

/** A multiselect option, with the hint the terminal shows beside its label. */
type Choice<A> = MultiselectOptions<A>["options"][number] & { readonly hint?: string };

const byCatalogOrder = (checks: CheckDef[]): CheckDef[] =>
  [...checks].sort((a, b) => CHECK_IDS.indexOf(a.id) - CHECK_IDS.indexOf(b.id));

type Supplied = Partial<Record<DecisionFlag, string[]>>;

const openIds = (findings: Finding[]): string[] =>
  findings.filter((f) => f.status !== "met").map((f) => f.id);

function suppliedDecisions(options: FixOptions): Supplied {
  const factors = options.factors
    ?.flatMap((v) => v.split(","))
    .map((v) => v.trim())
    .filter(Boolean);
  return {
    ...(factors?.length && { factors }),
    ...(options.strategy && { strategy: [options.strategy] }),
  };
}

const multiselect = Effect.fn("security.multiselect")(function* <A>(
  options: Omit<MultiselectOptions<A>, "options"> & { readonly options: ReadonlyArray<Choice<A>> },
) {
  return [...(yield* (yield* Prompts).multiselect(options))];
});

const selectByIds = Effect.fn("security.selectByIds")(function* (
  ids: string[],
  findings: Finding[],
  ref: InstanceRef,
) {
  const byId = new Map(findings.map((f) => [f.id, f]));
  const problems: string[] = [];
  const selection: Selection = { checks: [], skipped: [] };
  for (const id of ids) {
    const finding = byId.get(id);
    const check = findCheck(id)!;
    if (!finding) {
      selection.skipped.push({ id, reason: "not_applicable" });
    } else if (finding.status === "met") {
      selection.skipped.push({ id, reason: "met" });
    } else if (
      // Blocked is allowed when the prerequisite is fixed in the same call.
      (finding.status === "blocked" && !ids.includes(finding.blockedBy!)) ||
      (!check.patch && !check.decision)
    ) {
      problems.push(`${id}: ${finding.remedy}`);
    } else {
      selection.checks.push(check);
    }
  }

  if (problems.length > 0) {
    const fixable = selection.checks.filter((c) => c.patch).map((c) => c.id);
    const examples: Example[] = fixable.length
      ? [
          {
            command: fixCommand(fixable, ref),
            description: "Apply the fixable recommendations from this selection",
          },
          ...EXAMPLES,
        ]
      : EXAMPLES;
    return yield* new UsageError({
      message: `${problems.length === 1 ? "This recommendation needs" : "These recommendations need"} a manual change:\n  ${problems.join("\n  ")}`,
      examples,
    });
  }
  return selection;
});

function selectAll(findings: Finding[], supplied: Supplied, goodToHave: boolean): Selection {
  const ids = new Set(fixableIds(findings, goodToHave));
  for (const f of findings) {
    if (f.status === "unmet" && f.decision && supplied[f.decision.flag]) ids.add(f.id);
  }
  return { checks: [...ids].map((id) => findCheck(id)!), skipped: [] };
}

const selectInteractively = Effect.fn("security.selectInteractively")(function* (
  findings: Finding[],
) {
  const candidates = findings.filter((f) => f.status === "unmet" && (f.patch || f.decision));
  if (candidates.length === 0) return { checks: [], skipped: [] } satisfies Selection;

  const chosen = yield* multiselect<string>({
    message: "Which recommendations should be applied?",
    options: candidates.map((f) => ({
      value: f.id,
      label: f.title,
      hint: f.decision
        ? `${f.id} · asks which ${f.decision.flag}`
        : `${f.id} · ${f.current} → ${f.recommended}`,
    })),
    initialValues: candidates.filter((f) => f.patch && inTier(f, false)).map((f) => f.id),
    required: false,
  });
  if (chosen.length === 0) return yield* new UserAbortError();
  return { checks: chosen.map((id) => findCheck(id)!), skipped: [] } satisfies Selection;
});

const pickUnlocked = (unlocked: Finding[]) =>
  multiselect<string>({
    message: "Your selection makes these recommendations available. Apply any of them too?",
    options: unlocked.map((f) => ({
      value: f.id,
      label: f.title,
      hint: `${f.id} · ${f.description}`,
    })),
    initialValues: [],
    required: false,
  });

type TakeUnlocked<E, R> = (unlocked: Finding[]) => Effect.Effect<string[], E, R>;

// A fix can unblock a check (mfa → mfa-required) or make one applicable
// (email-link sign-in → same-client), so the selection is closed over the
// projected document. Checks the user already saw as unmet stay declined.
const withUnlocked = <E, R>(
  initial: CheckDef[],
  report: AuditReport,
  input: CheckInput,
  take: TakeUnlocked<E, R>,
) =>
  Effect.gen(function* () {
    let checks = initial;
    const seen = new Set(report.findings.filter((f) => f.status === "unmet").map((f) => f.id));
    for (;;) {
      const projection = projectPatches(input, checks);
      const after = evaluate({ ...input, config: projection.projected }, report.instance);
      const chosen = new Set(checks.map((c) => c.id));
      const unlocked = after.filter(
        (f) => f.status === "unmet" && f.patch && !chosen.has(f.id) && !seen.has(f.id),
      );
      const extra = unlocked.length ? yield* take(unlocked) : [];
      if (extra.length === 0) return { ...projection, checks };
      for (const f of unlocked) seen.add(f.id);
      // Catalog order: prerequisites first.
      checks = byCatalogOrder([...checks, ...extra.map((id) => findCheck(id)!)]);
    }
  });

const resolveDecision = Effect.fn("security.resolveDecision")(function* (
  check: CheckDef,
  supplied: Supplied,
  input: CheckInput,
  ref: InstanceRef,
) {
  const decision = check.decision!;
  const valid = decision.options.map((o) => o.value);
  const given = supplied[decision.flag];
  if (given) {
    const bad = given.filter((v) => !valid.includes(v));
    if (bad.length > 0) {
      return yield* new UsageError({
        message: `Unknown --${decision.flag} value${bad.length === 1 ? "" : "s"} for ${check.id}: ${bad.join(", ")}. Choose from ${valid.join(", ")}.`,
      });
    }
    if (!decision.multiple && given.length > 1) {
      return yield* new UsageError({
        message: `--${decision.flag} takes a single value for ${check.id}.`,
      });
    }
    return given;
  }

  const defaults = decision.defaults(input);
  if ((yield* Mode).isAgent) {
    return yield* new UsageError({
      message: `${check.id} needs --${decision.flag} (${valid.join(", ")}).`,
      examples: [
        {
          command: fixCommand([check.id], ref, { [check.id]: defaults }),
          description: `Apply ${check.id} with the suggested ${decision.flag}`,
        },
      ],
    });
  }

  if (decision.multiple) {
    const values = yield* multiselect<string>({
      message: decision.prompt,
      options: decision.options,
      initialValues: defaults,
      required: true,
    });
    if (values.length === 0) return yield* new UserAbortError();
    return values;
  }
  const value = yield* (yield* Prompts).select<string>({
    message: decision.prompt,
    choices: decision.options.map((o) => ({ value: o.value, name: o.label })),
    default: defaults[0],
  });
  return [value];
});

// A dry-run answers `{dry_run, before, after}` and a write may echo only touched
// sections, so the server's view is layered over the fetched document.
function afterDocument(
  body: InstanceConfig | undefined,
  before: InstanceConfig,
  projected: InstanceConfig,
): InstanceConfig {
  if (!isRecord(body)) return projected;
  const view = body.dry_run === true && isRecord(body.after) ? body.after : body;
  const sections = Object.fromEntries(
    Object.entries(view).filter(([key]) => key in before && key !== "config_version"),
  );
  return Object.keys(sections).length ? deepMerge(before, sections) : projected;
}

// Production rejects plan-gated fields with a 402; name the checks and offer the rest.
function translatePlanError<E>(
  error: E,
  checks: CheckDef[],
  decisions: Record<string, string[]>,
  input: CheckInput,
  ref: InstanceRef,
): E | PlanInsufficientError {
  if (!(error instanceof PlapiRequestError) || error.status !== 402) return error;
  const { code, meta } = parseApiBody(error.status, error.body);
  if (code !== "unsupported_subscription_plan_features") return error;
  const raw = meta?.unsupported_features;
  const unsupported = Array.isArray(raw) ? raw.map(String) : [];
  const gated = checks.filter((c) => c.features?.some((f) => unsupported.includes(f)));
  const rest = withoutGated(input, checks, unsupported).map((c) => c.id);
  const subject = gated.length ? gated.map((c) => c.id).join(", ") : "This change";
  return new PlanInsufficientError({
    message: `${subject} need${gated.length > 1 ? "" : "s"} a plan that includes ${unsupported.join(", ")}.`,
    docsUrl: "https://clerk.com/pricing",
    ...(rest.length &&
      rest.length < checks.length && {
        examples: [
          {
            command: fixCommand(rest, ref, decisions),
            description: "Apply the rest without the plan-gated checks",
          },
        ],
      }),
  });
}

// Everything that needs no instance: ids, --all, and agent mode's requirements.
const validateArguments = Effect.fn("security.validateFixArguments")(function* (
  selected: string[],
  options: FixOptions,
) {
  const all = Boolean(options.all);
  if (selected.length > 0 && all) {
    return yield* new UsageError({
      message: "Pass either check ids or --all, not both.",
      examples: EXAMPLES,
    });
  }
  const unknown = selected.filter((id) => !CHECK_IDS.includes(id));
  if (unknown.length > 0) {
    return yield* new UsageError({
      message: `Unknown ${unknown.length === 1 ? "check" : "checks"}: ${unknown.join(", ")}.\nValid ids: ${CHECK_IDS.join(", ")}.`,
      examples: EXAMPLES,
    });
  }
  if (!(yield* Mode).isAgent) return;
  if (selected.length === 0 && !all) {
    return yield* new UsageError({
      message: "Pass one or more check ids, or --all. Run `clerk security checks` to list them.",
      examples: EXAMPLES,
    });
  }
  if (!options.yes && !options.dryRun) {
    return yield* new UsageError({
      message: "Pass --yes to apply security fixes in agent mode.",
      examples: EXAMPLES,
    });
  }
});

/**
 * `clerk security fix` as an Effect program. Succeeds with whether the
 * instance still has open recommendations after a real write, which is when
 * the frame closes with next steps.
 */
const applyFixes = Effect.fn("security.applyFixes")(function* (
  selected: string[],
  options: FixOptions,
) {
  const log = yield* Log;
  const all = Boolean(options.all);
  const json = Boolean(options.json) || (yield* Mode).isAgent;
  const supplied = suppliedDecisions(options);

  const { target, input, report } = yield* loadAudit(options);
  const { checks, skipped } = all
    ? selectAll(report.findings, supplied, Boolean(options.goodToHave))
    : selected.length > 0
      ? yield* selectByIds(selected, report.findings, report.instance)
      : yield* selectInteractively(report.findings);
  for (const { id, reason } of skipped) {
    yield* log.info(`Skipping \`${id}\`: ${SKIP_REASON_TEXT[reason]}`);
  }

  const dryRun = Boolean(options.dryRun);
  const summary: FixSummary = {
    changed: false,
    dryRun,
    applied: [],
    decisions: {},
    skipped,
    score: { before: report.score, after: report.score },
    remaining: openIds(report.findings),
  };

  if (checks.length === 0) {
    yield* log.info("Nothing to fix.");
    if (json) yield* log.data(JSON.stringify(summary, null, 2));
    return false;
  }

  const decided: CheckDef[] = [];
  for (const check of byCatalogOrder(checks)) {
    const { decision } = check;
    if (check.patch || !decision) {
      decided.push(check);
      continue;
    }
    const values = yield* resolveDecision(check, supplied, input, report.instance);
    const problem = decision.validate?.(values, input);
    if (problem) return yield* new UsageError({ message: problem });
    summary.decisions[check.id] = values;
    decided.push({
      ...check,
      features: decision.features?.(values) ?? check.features,
      patch: (i) => decision.patch(values, i),
    });
  }

  // --all takes what it unlocks at its tiers, the picker asks, explicit ids never grow.
  const {
    checks: resolved,
    payload,
    projected,
  } = all
    ? yield* withUnlocked(decided, report, input, (unlocked) =>
        Effect.succeed(
          unlocked.filter((f) => inTier(f, Boolean(options.goodToHave))).map((f) => f.id),
        ),
      )
    : selected.length > 0
      ? yield* withUnlocked(decided, report, input, () => Effect.succeed([]))
      : yield* withUnlocked(decided, report, input, pickUnlocked);
  const applied = resolved.map((c) => c.id);
  const flowNotes = resolved.filter((c) => c.customFlows);
  const warning = flowNotes.length
    ? [
        "Prebuilt components handle these automatically; custom flows must be updated:",
        ...flowNotes.map((c) => `  ${c.id}: ${c.customFlows!.note} ${c.customFlows!.docsUrl}`),
      ].join("\n")
    : undefined;
  let written: InstanceConfig | undefined;
  const changed = yield* applyConfigPatch({
    target,
    payload,
    verb: `Applying ${applied.length === 1 ? "1 security fix" : `${applied.length} security fixes`}`,
    successMessage: `Applied: ${applied.join(", ")}`,
    failureContext: "Failed to apply security fixes",
    yes: options.yes,
    dryRun,
    warning,
    currentConfig: input.config,
    onWritten: (body) => {
      written = body;
    },
  }).pipe(
    Effect.mapError((error) =>
      translatePlanError(error, resolved, summary.decisions, input, report.instance),
    ),
  );

  if (changed) {
    const after = evaluate(
      { ...input, config: afterDocument(written, input.config, projected) },
      report.instance,
    );
    summary.changed = true;
    summary.applied = applied;
    summary.score.after = computeScore(after);
    summary.remaining = openIds(after);
    yield* log.info(formatScoreTransition(summary.score.before, summary.score.after, dryRun));
  }

  if (json) {
    yield* log.data(JSON.stringify(summary, null, 2));
    return false;
  }
  return changed && !dryRun && summary.remaining.length > 0;
});

/**
 * `clerk security fix` as an Effect program: validates the arguments, then
 * applies the selected recommendations inside the "Applying security fixes"
 * frame.
 */
export const securityFixProgram = Effect.fn("security.fix")(function* (
  ids: string[] = [],
  options: FixOptions = {},
) {
  const selected = [...new Set(ids)];
  yield* validateArguments(selected, options);
  // Framed with --json too: the frame is on stderr, the summary alone on stdout.
  yield* (yield* Output).withGutter("Applying security fixes", applyFixes(selected, options), {
    nextSteps: (remaining) => (remaining ? NEXT_STEPS.SECURITY_FIX_REMAINING : undefined),
  });
});

/**
 * Commander action for `clerk security fix`.
 */
export async function securityFix(ids: string[] = [], options: FixOptions = {}): Promise<void> {
  await runCliEffect(securityFixProgram(ids, options), MainLayer);
}
