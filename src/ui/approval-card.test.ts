import test from 'node:test';
import assert from 'node:assert/strict';
import type { DecisionRow } from '../db/decisions.ts';
import type { Label, Labels } from '../eval/backtest/labels.ts';
import type { LiveCases } from '../eval/live/labels.ts';
import { NEEDED_SHOWN, approvalCard, commented, labelledRuns, steppedIn } from './approval-card.ts';
import type { CardInput, LabelledRun } from './approval-card.ts';

const T0 = Date.parse('2026-03-01T10:00:00.000Z');
const time = (seconds: number): Date => new Date(T0 + seconds * 1000);
const row = (id: number, number: number, seconds: number, over: Partial<DecisionRow> = {}): DecisionRow => ({
  id, number, published_at: time(seconds), highest_score: 30, approved: false, approval_code: null, shadow_code: null, dismissed_at: null, ...over,
});
const shadow = (id: number, number: number, seconds: number, code: string, score = 30): DecisionRow =>
  row(id, number, seconds, { shadow_code: code, highest_score: score });
const real = (id: number, number: number, seconds: number, code: string | null, approved: boolean, over: Partial<DecisionRow> = {}): DecisionRow =>
  row(id, number, seconds, { approved, approval_code: code, ...over });
const strict = (run: number): LabelledRun => ({ run, loose: true, strict: true });
const loose = (run: number): LabelledRun => ({ run, loose: true, strict: false });
const input = (over: Partial<CardInput>): CardInput => ({
  shown: 'shadow', pulls: [], decisions: [], labelled: new Map(), changes: new Map(), facts: new Map(), reverts: [], audits: { drawn: 0, needed: 0 },
  ...over,
});

test('labelledRuns gives each labelled case its run and whether any label is loose or strict', () => {
  const labels = (blocks: Label[], files: Label[]): Labels => ({
    blocks: new Map(blocks.map((l, i) => [`src/cart.ts\nb${i}`, l])), files: new Map(files.map((l, i) => [`src/f${i}.ts`, l])),
    comments: { counted: 0, off_head: 0, outside_diff: 0, in_bot_thread: 0 }, final_missing: 0,
  });
  const none: Label = { loose: false, strict: false };
  const cases: LiveCases = {
    pulls: [],
    labelled: [
      { key: '7:11', threshold: 40, status: 'ok', scores: [], labels: labels([none, { loose: true, strict: false }], [none]) },
      { key: '7:12', threshold: 40, status: 'ok', scores: [], labels: labels([none], [{ loose: true, strict: true }]) },
      { key: '7:13', threshold: 40, status: 'ok', scores: [], labels: labels([none], [none]) },
    ],
    strict: new Set([7]),
  };
  assert.deepEqual(labelledRuns(cases), [
    { run: 11, loose: true, strict: false }, { run: 12, loose: true, strict: true }, { run: 13, loose: false, strict: false },
  ]);
});

test('a pull request counts by its first would-be approval', () => {
  const decisions = [shadow(10, 7, -300, 'needs_human'), shadow(11, 7, -200, 'approved', 38), shadow(12, 7, -100, 'approved', 20)];
  const facts = new Map([[7, { title: 'Cart discounts', merged: false }]]);
  const before = approvalCard(input({ pulls: [7], decisions, facts, labelled: new Map([[7, [strict(10)]]]) }));
  assert.equal(before.decided, 1);
  assert.equal(before.approved, 1);
  assert.equal(before.steppedIn, 0);
  assert.equal(before.neither, 1);
  assert.deepEqual(before.needed, []);
  const on = approvalCard(input({ pulls: [7], decisions, facts, labelled: new Map([[7, [strict(11)]]]) }));
  assert.equal(on.steppedIn, 1);
  assert.equal(on.neither, 0);
  assert.deepEqual(on.needed[0], { number: 7, run: 11, title: 'Cart discounts', what: 'stepped_in', by: null, score: 38 });

  // Approved at its first review, not at its second (O-S-7).
  const eight = [shadow(20, 8, -300, 'approved', 31), shadow(21, 8, -100, 'needs_human')];
  const quiet = approvalCard(input({ pulls: [8], decisions: eight }));
  assert.equal(quiet.approved, 1);
  assert.deepEqual(quiet.reasons, []);
  assert.deepEqual(quiet.needed, []);
  const labelled = approvalCard(input({ pulls: [8], decisions: eight, labelled: new Map([[8, [strict(20)]]]) }));
  assert.deepEqual(labelled.needed, [{ number: 8, run: 20, title: null, what: 'stepped_in', by: null, score: 31 }]);
  const asked = approvalCard(input({ pulls: [8], decisions: eight, changes: new Map([[8, [time(-200)]]]) }));
  assert.deepEqual(asked.needed, [{ number: 8, run: 20, title: null, what: 'stepped_in', by: null, score: 31 }]);
});

test('a review asking for changes counts from the counted review\'s publication on', () => {
  const decisions = [shadow(20, 8, -300, 'approved', 31)];
  assert.equal(approvalCard(input({ pulls: [8], decisions, changes: new Map([[8, [time(-301)]]]) })).steppedIn, 0);
  assert.equal(approvalCard(input({ pulls: [8], decisions, changes: new Map([[8, [time(-301), time(-300)]]]) })).steppedIn, 1);
  assert.equal(steppedIn([], [time(-301)], 20, time(-300)), false);
  assert.equal(steppedIn([], [time(-300)], 20, time(-300)), true);
  assert.equal(steppedIn([strict(19), loose(21)], [], 20, time(-300)), false);
  assert.equal(steppedIn([strict(20)], [], 20, time(-300)), true);
});

test('a comment that changed nothing is counted beside, never as stepping in', () => {
  const decisions = [shadow(10, 7, -300, 'needs_human'), shadow(11, 7, -200, 'approved', 38), shadow(12, 7, -100, 'approved', 20)];
  const card = approvalCard(input({ pulls: [7], decisions, labelled: new Map([[7, [loose(12)]]]) }));
  assert.equal(card.commented, 1);
  assert.equal(card.steppedIn, 0);
  assert.equal(card.neither, 1);
  assert.deepEqual(card.needed, []);
  assert.equal(approvalCard(input({ pulls: [7], decisions, labelled: new Map([[7, [loose(10)]]]) })).commented, 0);
  const both = approvalCard(input({ pulls: [7], decisions, labelled: new Map([[7, [loose(11), strict(12)]]]) }));
  assert.equal(both.steppedIn, 1);
  assert.equal(both.commented, 0);
  assert.equal(commented([loose(12)], 11), true);
  assert.equal(commented([loose(10)], 11), false);
});

test('reverted counts among the merged, the earliest revert named, and wins in the list', () => {
  const decisions = [shadow(10, 7, -300, 'approved', 38), shadow(30, 5, -300, 'approved')];
  const facts = new Map([[7, { title: 'Cart discounts', merged: true }], [5, { title: null, merged: false }]]);
  const reverts = [
    { number: 12, reverts: 7, merged_at: time(200) }, { number: 9, reverts: 7, merged_at: time(100) }, { number: 13, reverts: 5, merged_at: time(50) },
  ];
  const card = approvalCard(input({ pulls: [7, 5], decisions, facts, reverts }));
  assert.equal(card.approved, 2);
  assert.equal(card.merged, 1);
  assert.equal(card.reverted, 1);
  assert.equal(card.neither, 1);
  assert.deepEqual(card.needed, [{ number: 7, run: 10, title: 'Cart discounts', what: 'reverted', by: 9, score: 38 }]);
  const stepped = approvalCard(input({ pulls: [7, 5], decisions, facts, reverts, labelled: new Map([[7, [strict(10)]]]) }));
  assert.equal(stepped.steppedIn, 1);
  assert.equal(stepped.reverted, 1);
  assert.deepEqual(stepped.needed, [{ number: 7, run: 10, title: 'Cart discounts', what: 'reverted', by: 9, score: 38 }]);
});

test('the others are grouped by the code of their newest decision, the most frequent first', () => {
  const decisions = [
    shadow(10, 1, -300, 'needs_human'),
    shadow(20, 2, -300, 'draft'), shadow(21, 2, -200, 'needs_human'),
    shadow(30, 3, -300, 'needs_human'), shadow(31, 3, -200, 'draft'),
    shadow(40, 4, -300, 'draft'), shadow(41, 4, -200, 'approved'),
  ];
  const card = approvalCard(input({ pulls: [1, 2, 3, 4], decisions }));
  assert.equal(card.decided, 4);
  assert.equal(card.approved, 1);
  assert.deepEqual(card.reasons, [{ code: 'needs_human', count: 2 }, { code: 'draft', count: 1 }]);
  const tie = approvalCard(input({ pulls: [1, 3, 5], decisions: [...decisions, shadow(50, 5, -100, 'base_branch')] }));
  assert.deepEqual(tie.reasons, [{ code: 'base_branch', count: 1 }, { code: 'draft', count: 1 }, { code: 'needs_human', count: 1 }]);
  // A stored code that is not of a short code's shape is told as unknown, and grouped as such.
  const odd = approvalCard(input({ pulls: [6, 7], decisions: [shadow(60, 6, -100, 'Not A Code'), real(70, 7, -100, 'x'.repeat(41), false)] }));
  assert.deepEqual(odd.reasons, [{ code: 'unknown', count: 1 }]);
  const both = approvalCard(input({ pulls: [6, 8], decisions: [shadow(60, 6, -100, 'Not A Code'), shadow(80, 8, -100, 'drafty\nline')] }));
  assert.deepEqual(both.reasons, [{ code: 'unknown', count: 2 }]);
});

test('with approval on the same rules count real decisions', () => {
  const eight = [real(20, 8, -300, 'approved', true, { highest_score: 31 }), real(21, 8, -100, 'needs_human', false)];
  const quiet = approvalCard(input({ shown: 'on', pulls: [8], decisions: eight }));
  assert.equal(quiet.shown, 'on');
  assert.equal(quiet.decided, 1);
  assert.equal(quiet.approved, 1);
  assert.deepEqual(quiet.reasons, []);
  const want = [{ number: 8, run: 20, title: null, what: 'stepped_in', by: null, score: 31 }];
  assert.deepEqual(approvalCard(input({ shown: 'on', pulls: [8], decisions: eight, labelled: new Map([[8, [strict(20)]]]) })).needed, want);
  assert.deepEqual(approvalCard(input({ shown: 'on', pulls: [8], decisions: eight, changes: new Map([[8, [time(-200)]]]) })).needed, want);

  // An adopted approval has no code and is approved.
  assert.equal(approvalCard(input({ shown: 'on', pulls: [9], decisions: [real(30, 9, -300, null, true)] })).approved, 1);

  // A revert counts only when one of the approving reviews was never withdrawn.
  const reverts = [{ number: 11, reverts: 10, merged_at: time(100) }];
  const facts = new Map([[10, { title: null, merged: true }]]);
  const dismissed = [real(40, 10, -300, 'approved', true, { dismissed_at: time(-50) }), real(41, 10, -200, 'approved', true, { dismissed_at: time(-40) })];
  const withdrawn = approvalCard(input({ shown: 'on', pulls: [10], decisions: dismissed, facts, reverts }));
  assert.equal(withdrawn.merged, 1);
  assert.equal(withdrawn.reverted, 0);
  assert.equal(withdrawn.neither, 1);
  const standing = [dismissed[0]!, real(41, 10, -200, 'approved', true)];
  assert.equal(approvalCard(input({ shown: 'on', pulls: [10], decisions: standing, facts, reverts })).reverted, 1);

  // The audit's pull requests: approved or drawn, each once.
  const audited = approvalCard(input({
    shown: 'on', pulls: [9, 13, 14, 15],
    decisions: [
      real(30, 9, -300, null, true), real(50, 13, -300, 'audit_sample', false),
      real(60, 14, -300, 'audit_sample', false), real(61, 14, -200, 'approved', true), real(70, 15, -300, 'needs_human', false),
    ],
    audits: { drawn: 2, needed: 1 },
  }));
  assert.deepEqual(audited.audit, { drawn: 2, needed: 1, of: 3 });
  assert.equal(audited.approved, 2);
  assert.deepEqual(audited.reasons, [{ code: 'audit_sample', count: 1 }, { code: 'needs_human', count: 1 }]);
  assert.equal(approvalCard(input({ pulls: [9], decisions: [shadow(30, 9, -300, 'approved')], audits: { drawn: 2, needed: 1 } })).audit, null);
});

test('a pull request decided only in the other mode is counted in otherMode and nowhere else', () => {
  const decisions = [
    shadow(10, 1, -300, 'approved'),
    real(20, 2, -300, 'approved', true),
    real(30, 3, -300, 'needs_human', false), shadow(31, 3, -200, 'approved'),
  ];
  const inShadow = approvalCard(input({ pulls: [1, 2, 3], decisions }));
  assert.deepEqual(
    [inShadow.decided, inShadow.approved, inShadow.neither, inShadow.otherMode, inShadow.reasons],
    [2, 2, 2, 1, []]);
  const inOn = approvalCard(input({ shown: 'on', pulls: [1, 2, 3], decisions }));
  assert.deepEqual(
    [inOn.decided, inOn.approved, inOn.neither, inOn.otherMode, inOn.reasons],
    [2, 1, 1, 1, [{ code: 'needs_human', count: 1 }]]);
  const none = approvalCard(input({ pulls: [4], decisions: [] }));
  assert.deepEqual([none.decided, none.otherMode], [0, 0]);
});

test('the list holds twenty at most, the newest close first', () => {
  const pulls = Array.from({ length: 25 }, (_, i) => (i * 7) % 25 + 100);
  const decisions = pulls.map((n) => shadow(n * 10, n, -300, 'approved'));
  const labelled = new Map(pulls.map((n) => [n, [strict(n * 10)]]));
  const card = approvalCard(input({ pulls, decisions, labelled }));
  assert.equal(card.steppedIn, 25);
  assert.equal(card.needed.length, NEEDED_SHOWN);
  assert.equal(NEEDED_SHOWN, 20);
  assert.deepEqual(card.needed.map((n) => n.number), pulls.slice(0, 20));
});
