import { agentDocsUrl } from "../../lib/errors.ts";
import { isAgent } from "../../mode.ts";
import { buildDashboardUrl } from "../open/index.ts";
import { CHECKS, findCheck } from "./catalog.ts";
import { computeScore } from "./score.ts";
import type {
  AuditReport,
  CheckDecision,
  CheckDef,
  CheckInput,
  Finding,
  FindingStatus,
  InstanceRef,
  Severity,
} from "./types.ts";

export const SEVERITY_ORDER: Severity[] = ["critical", "recommended", "good-to-have"];
const STATUS_RANK: Record<FindingStatus, number> = { unmet: 0, blocked: 1, unverified: 2, met: 3 };

export function targetFlags(ref: InstanceRef): string {
  return ` --app ${ref.appId} --instance ${ref.instanceId}`;
}

export function fixCommand(
  ids: string[],
  ref: InstanceRef,
  decisions: Record<string, string[]> = {},
): string {
  const flags = ids
    .map((id) => {
      const decision = findCheck(id)?.decision;
      const values = decisions[id];
      return decision && values ? ` --${decision.flag} ${values.join(",")}` : "";
    })
    .join("");
  return `clerk security fix ${ids.join(" ")}${flags}${targetFlags(ref)}${isAgent() ? " --yes" : ""}`;
}

function decisionFeatures(decision: CheckDecision): Record<string, string[]> | undefined {
  if (!decision.features) return undefined;
  const entries = decision.options
    .map((o) => [o.value, decision.features!([o.value])] as const)
    .filter(([, features]) => features.length > 0);
  return entries.length ? Object.fromEntries(entries) : undefined;
}

export function describeDecision(decision: CheckDecision) {
  const features = decisionFeatures(decision);
  return {
    flag: decision.flag,
    multiple: decision.multiple,
    options: decision.options.map((o) => o.value),
    ...(features && { features }),
  };
}

function remedyFor(
  check: CheckDef,
  status: FindingStatus,
  ref: InstanceRef,
  input: CheckInput,
): string {
  const manual = check.manualRemedy ?? "Configure this in the Clerk Dashboard.";
  if (status === "met") return "Nothing to do.";
  if (status === "unverified") return manual;
  if (status === "blocked") {
    const prerequisite = findCheck(check.blockedBy!)!;
    const decisions = prerequisite.decision
      ? { [prerequisite.id]: prerequisite.decision.defaults(input) }
      : {};
    return `Make "${prerequisite.title}" available first (\`${check.blockedBy}\`), or fix both together: \`${fixCommand([check.blockedBy!, check.id], ref, decisions)}\`.`;
  }
  if (check.patch) return `Run \`${fixCommand([check.id], ref)}\`.`;
  if (check.decision) {
    const values = check.decision.defaults(input);
    return `Run \`${fixCommand([check.id], ref, { [check.id]: values })}\` (or pick other ${check.decision.options.map((o) => o.value).join(", ")}).`;
  }
  return manual;
}

export function evaluate(input: CheckInput, ref: InstanceRef): Finding[] {
  const applicable = CHECKS.filter((check) => check.appliesTo?.(input) ?? true);
  const evaluations = new Map(applicable.map((check) => [check.id, check.evaluate(input)]));

  const findings = applicable.map((check): Finding => {
    const evaluation = evaluations.get(check.id)!;
    const prerequisite = check.blockedBy ? evaluations.get(check.blockedBy) : undefined;
    const status: FindingStatus = evaluation.met
      ? "met"
      : check.unverifiedWhenUnmet
        ? "unverified"
        : prerequisite && !prerequisite.met
          ? "blocked"
          : "unmet";
    const patch = status === "unmet" && check.patch ? check.patch(input) : null;
    const decision = status === "unmet" && !check.patch ? check.decision : undefined;
    return {
      id: check.id,
      title: check.title,
      description: check.description,
      severity: check.severity,
      status,
      path: check.path,
      ...evaluation,
      ...(check.features && { features: check.features }),
      ...(check.blockedBy && { blockedBy: check.blockedBy }),
      ...(check.customFlows && status !== "met" && { customFlows: check.customFlows }),
      patch,
      ...(decision && {
        decision: { ...describeDecision(decision), suggested: decision.defaults(input) },
      }),
      remedy: remedyFor(check, status, ref, input),
      docsUrl: agentDocsUrl(check.docsUrl),
      dashboardUrl: buildDashboardUrl(ref.appId, ref.instanceId, check.dashboardPath),
    };
  });

  return sortFindings(findings);
}

function sortFindings(findings: Finding[]): Finding[] {
  return [...findings].sort(
    (a, b) =>
      SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity) ||
      STATUS_RANK[a.status] - STATUS_RANK[b.status],
  );
}

// Good-to-have is opt-in everywhere a tier is applied.
export const inTier = (f: { severity: Severity }, goodToHave: boolean): boolean =>
  goodToHave || f.severity !== "good-to-have";

export function fixableIds(findings: Finding[], goodToHave: boolean): string[] {
  return findings
    .filter((f) => f.status === "unmet" && f.patch && inTier(f, goodToHave))
    .map((f) => f.id);
}

export function buildReport(input: CheckInput, ref: InstanceRef): AuditReport {
  const findings = evaluate(input, ref);
  const fixable = fixableIds(findings, false);
  return {
    instance: ref,
    score: computeScore(findings),
    fixCommand: fixable.length ? fixCommand(fixable, ref) : null,
    findings,
  };
}
