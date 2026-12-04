import type { RepoRule } from '../score/floors.ts';
import type { AuditEntry, Severity } from '../types.ts';

const ORDER: Record<Severity, number> = { minor: 0, major: 1, blocker: 2 };
// A body that starts with `Rule R<n>:` names a rule. Tolerated: leading spaces or tabs, emphasis
// marks and backticks around the prefix, spaces before the colon, and several ids separated by
// commas or "and" (`Rules R1 and R2:`). The id is never zero-padded and the R is a capital.
const NAMES_A_RULE =
  /^[ \t]*[*_`]*Rules? (R[1-9][0-9]{0,2}(?:[ \t]*,[ \t]*(?:and[ \t]+)?R[1-9][0-9]{0,2}|[ \t]+and[ \t]+R[1-9][0-9]{0,2})*)[*_`]*[ \t]*:/;
const RULE_ID = /R[1-9][0-9]{0,2}/g;

/**
 * 4.4: a finding whose body starts with `Rule R<n>:` (or several ids) naming a shown rule is
 * raised to the highest severity among the shown ids when that is above its own, never lowered.
 * Each id not shown is named in the audit.
 */
export function floorRuleSeverity<F extends { severity: Severity; body: string }>(findings: readonly F[], shown: readonly RepoRule[]):
  { findings: F[]; audit: AuditEntry[] } {
  const bySeverity = new Map(shown.map((r) => [r.id, r.severity]));
  const audit: AuditEntry[] = [];
  const out = findings.map((finding) => {
    const named = NAMES_A_RULE.exec(finding.body);
    if (named === null) return finding;
    const ids = [...new Set(named[1]!.match(RULE_ID))];
    let applied: { id: string; severity: Severity } | null = null;
    for (const id of ids) {
      const floor = bySeverity.get(id);
      if (floor === undefined) {
        audit.push({ stage: 'context', action: 'rule_unknown', subject: id, reason: 'not_shown' });
      } else if (applied === null || ORDER[floor] > ORDER[applied.severity]) {
        applied = { id, severity: floor };
      }
    }
    if (applied === null || ORDER[finding.severity] >= ORDER[applied.severity]) return finding;
    audit.push({ stage: 'context', action: 'rule_severity_raised', subject: applied.id, reason: applied.severity });
    return { ...finding, severity: applied.severity };
  });
  return { findings: out, audit };
}
