import type { RepoRule } from '../score/floors.ts';
import type { AuditEntry, Severity } from '../types.ts';

const ORDER: Record<Severity, number> = { minor: 0, major: 1, blocker: 2 };
const NAMES_A_RULE = /^Rule R([1-9][0-9]{0,2}):/;

/** 4.4: a finding whose body starts with `Rule R<n>:` naming a shown rule is raised to its severity when lower, never lowered. */
export function floorRuleSeverity<F extends { severity: Severity; body: string }>(findings: readonly F[], shown: readonly RepoRule[]):
  { findings: F[]; audit: AuditEntry[] } {
  const bySeverity = new Map(shown.map((r) => [r.id, r.severity]));
  const audit: AuditEntry[] = [];
  const out = findings.map((finding) => {
    const named = NAMES_A_RULE.exec(finding.body);
    if (named === null) return finding;
    const id = `R${named[1]}`;
    const floor = bySeverity.get(id);
    if (floor === undefined) {
      audit.push({ stage: 'context', action: 'rule_unknown', subject: id, reason: 'not_shown' });
      return finding;
    }
    if (ORDER[finding.severity] >= ORDER[floor]) return finding;
    audit.push({ stage: 'context', action: 'rule_severity_raised', subject: id, reason: floor });
    return { ...finding, severity: floor };
  });
  return { findings: out, audit };
}
