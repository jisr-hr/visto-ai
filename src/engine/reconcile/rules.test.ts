import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { RepoRule } from '../score/floors.ts';
import type { Severity } from '../types.ts';
import { floorRuleSeverity } from './rules.ts';

const shown: RepoRule[] = [
  { id: 'R1', text: 'Keep the first rule.', paths: null, severity: 'minor' },
  { id: 'R2', text: 'Migrations are reversible.', paths: ['db/migrate'], severity: 'major' },
  { id: 'R3', text: 'No secrets in the source.', paths: null, severity: 'blocker' },
];
const finding = (severity: Severity, body: string): { severity: Severity; body: string; path: string } => ({ severity, body, path: 'src/a.ts' });

test('a finding naming a shown rule is raised to its severity, never lowered', () => {
  const raised = floorRuleSeverity([finding('minor', 'Rule R2: x'), finding('major', 'Rule R3: x')], shown);
  assert.deepEqual(raised.findings.map((f) => f.severity), ['major', 'blocker']);
  assert.deepEqual(raised.findings.map((f) => f.path), ['src/a.ts', 'src/a.ts']);
  assert.deepEqual(raised.audit, [
    { stage: 'context', action: 'rule_severity_raised', subject: 'R2', reason: 'major' },
    { stage: 'context', action: 'rule_severity_raised', subject: 'R3', reason: 'blocker' },
  ]);
  const kept = floorRuleSeverity([finding('blocker', 'Rule R2: x'), finding('minor', 'Rule R1: x')], shown);
  assert.deepEqual(kept.findings.map((f) => f.severity), ['blocker', 'minor']);
  assert.deepEqual(kept.audit, []);
});

test('only a body that starts with the id and a colon names a rule', () => {
  const bodies = ['rule R2: x', 'See Rule R2: x', 'Rule R2 x', 'Rule R02: x', 'Rule R2x: y'];
  const out = floorRuleSeverity(bodies.map((b) => finding('minor', b)), shown);
  assert.deepEqual(out.findings.map((f) => f.severity), bodies.map(() => 'minor'));
  assert.deepEqual(out.audit, []);
});

test('an id this review did not show is left as it is and named in the audit', () => {
  const out = floorRuleSeverity([finding('minor', 'Rule R7: x'), finding('minor', 'Rule R100: x')], shown);
  assert.deepEqual(out.findings.map((f) => f.severity), ['minor', 'minor']);
  assert.deepEqual(out.audit, [
    { stage: 'context', action: 'rule_unknown', subject: 'R7', reason: 'not_shown' },
    { stage: 'context', action: 'rule_unknown', subject: 'R100', reason: 'not_shown' },
  ]);
});

test('a finding naming a shown rule is raised wherever it stands', () => {
  const out = floorRuleSeverity([finding('minor', 'Rule R2: x')], shown);
  assert.equal(out.findings[0]?.path, 'src/a.ts');
  assert.equal(out.findings[0]?.severity, 'major');
});
