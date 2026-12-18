import type { Finding, SecurityGrade, SecurityScore, Severity } from "./types.ts";

const SEVERITY_WEIGHT: Record<Severity, number> = {
  critical: 3,
  recommended: 2,
  "good-to-have": 1,
};

function gradeForRatio(ratio: number): SecurityGrade {
  if (ratio >= 0.95) return "A";
  if (ratio >= 0.8) return "B";
  if (ratio >= 0.6) return "C";
  if (ratio >= 0.4) return "D";
  return "F";
}

export const isGap = (f: Finding): boolean => f.status === "unmet" || f.status === "blocked";

// Unverified is left out like not-applicable, which never reaches this list.
export function computeScore(all: Finding[]): SecurityScore {
  const findings = all.filter((f) => f.status !== "unverified");
  const totalWeight = findings.reduce((sum, f) => sum + SEVERITY_WEIGHT[f.severity], 0);
  const metWeight = findings.reduce(
    (sum, f) => sum + (f.status === "met" ? SEVERITY_WEIGHT[f.severity] : 0),
    0,
  );
  const ratio = totalWeight === 0 ? 1 : metWeight / totalWeight;
  const hasCriticalGap = findings.some((f) => f.severity === "critical" && isGap(f));

  let grade = gradeForRatio(ratio);
  // A green grade must mean no critical gaps, whatever the weighted ratio says.
  if (hasCriticalGap && (grade === "A" || grade === "B")) grade = "C";

  return {
    grade,
    percent: Math.round(ratio * 100),
    met: findings.filter((f) => f.status === "met").length,
    total: findings.length,
    hasCriticalGap,
  };
}
