import assert from 'node:assert/strict';
import test from 'node:test';
import type { RepoRule } from '../score/floors.ts';
import type { ScorePlan } from '../score/rules.ts';
import type { FileContext } from './build.ts';
import { REPOSITORY_RULES_TEXT, rulesFor, rulesPart } from './rules.ts';

const PLANS: Record<'model' | 'model_whole' | 'rule' | 'none', ScorePlan> = {
  model: { kind: 'model' },
  model_whole: { kind: 'model_whole' },
  rule: { kind: 'rule', score: 10, source: 'rule_asset' },
  none: { kind: 'none', reason: 'too_large' },
};

function ctx(path: string, opts: { plan?: keyof typeof PLANS; findings?: boolean; from?: string } = {}): FileContext {
  return {
    file: { path, previousPath: opts.from ?? null, status: opts.from === undefined ? 'modified' : 'renamed', additions: 1, deletions: 1, patch: '' },
    hunks: [], ranges: null, diffText: null, full: null, test: null, skip: null, blocks: [], plan: PLANS[opts.plan ?? 'model'], hidden: false,
    findings: opts.findings ?? true,
  };
}

const rule = (n: number, paths: string[] | null, severity: RepoRule['severity'] = 'minor'): RepoRule =>
  ({ id: `R${n}`, text: `Rule sentence number ${n}.`, paths, severity });
const R2: RepoRule = { id: 'R2', text: 'A migration that drops a column ships after a release that stops reading it.', paths: ['db/migrate'], severity: 'major' };

test('a rule is for a file sent with a diff that takes findings, by its path or its old path', () => {
  const rules = [rule(1, null), rule(2, ['db/migrate']), rule(3, ['docs']), rule(4, ['assets']), rule(5, ['moved']), rule(6, ['big'])];
  const files = [
    ctx('db/migrate/1.rb'), ctx('docs/a.md', { findings: false }), ctx('assets/logo.png', { plan: 'rule' }), ctx('moved/x.ts', { plan: 'model_whole' }),
    ctx('big/x.ts', { plan: 'none' }), ctx('lib/y.rb', { from: 'db/migrate/2.rb' }),
  ];
  assert.deepEqual(rulesFor(rules, files).map((r) => r.id), ['R1', 'R2']);
  assert.deepEqual(rulesFor(rules, [ctx('lib/y.rb', { from: 'db/migrate/2.rb' })]).map((r) => r.id), ['R1', 'R2']);
  assert.deepEqual(rulesFor(rules, [ctx('lib/y.rb')]).map((r) => r.id), ['R1']);
  assert.deepEqual(rulesFor(rules, []), []);
});

test('a rule reads as its line, then its sentence between the markers', () => {
  const t = 'abcdef0123456789';
  assert.equal(rulesPart([R2], t), [
    REPOSITORY_RULES_TEXT, '',
    'Rule R2, severity major, for files matching `db/migrate`:',
    `<<<data ${t} rule R2>>>`, R2.text, `<<<end ${t}>>>`,
  ].join('\n'));
  assert.match(rulesPart([rule(1, ['**/*.sql', 'Dockerfile'])], t), /for files matching `\*\*\/\*\.sql`, `Dockerfile`:\n/);
  assert.match(rulesPart([rule(1, null)], t), /\nRule R1, severity minor, for every file:\n/);
  const two = rulesPart([rule(1, null), R2], t);
  assert.ok(two.includes(`<<<end ${t}>>>\n\nRule R2, severity major`));
  assert.equal(rulesPart([], t), '');
});
