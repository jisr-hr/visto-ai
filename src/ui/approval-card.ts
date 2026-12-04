// What automatic approval did, or would have done in shadow, on a repository's closed pull requests, and what people then did
// (spec "Approval shadow" 4.4): the numbers of the Repositories page's card. Pure: no database, no clock.
// A pull request counts by its first approving review (the owner's O-S-7): what people did is counted from that review on.
import type { DecisionRow } from '../db/decisions.ts';
import type { LiveCases } from '../eval/live/labels.ts';
import { isShortCode } from '../shell/codes.ts';
import type { ApprovalCard, ApprovalNeeded } from './api-types.ts';

export const NEEDED_SHOWN = 20;

export interface LabelledRun { run: number; loose: boolean; strict: boolean }

/** One entry for each labelled case of one pull request: its run (the part of the case's key after the colon) and whether any block or file label is loose, or strict. */
export function labelledRuns(cases: LiveCases): LabelledRun[] {
  return cases.labelled.map((c) => {
    const labels = [...c.labels.blocks.values(), ...c.labels.files.values()];
    return { run: Number(c.key.slice(c.key.indexOf(':') + 1)), loose: labels.some((l) => l.loose), strict: labels.some((l) => l.strict) };
  });
}

/** 4.4: a strict label on run `run` or a later one, or a review asking for changes at or after `at`. */
export function steppedIn(labelled: readonly LabelledRun[], changes: readonly Date[], run: number, at: Date): boolean {
  return labelled.some((l) => l.strict && l.run >= run) || changes.some((d) => d.getTime() >= at.getTime());
}

/** 4.4: a loose label on run `run` or a later one. */
export function commented(labelled: readonly LabelledRun[], run: number): boolean {
  return labelled.some((l) => l.loose && l.run >= run);
}

export interface CardInput {
  shown: 'shadow' | 'on';
  pulls: readonly number[];                                   // the window's closed pull requests, the newest close first
  decisions: readonly DecisionRow[];
  labelled: ReadonlyMap<number, readonly LabelledRun[]>;      // absent: no label built
  changes: ReadonlyMap<number, readonly Date[]>;
  facts: ReadonlyMap<number, { title: string | null; merged: boolean }>;
  reverts: ReadonlyArray<{ number: number; reverts: number; merged_at: Date }>;
  audits: { drawn: number; needed: number };
}

/** Whether a decision approves, or would have in shadow: what the card counts as an approval for the mode it shows. */
export function approves(shown: 'shadow' | 'on', r: DecisionRow): boolean {
  return shown === 'shadow' ? r.shadow_code === 'approved' : r.approved;
}

const isShadow = (r: DecisionRow): boolean => r.shadow_code !== null;
const isReal = (r: DecisionRow): boolean => r.approved || r.approval_code !== null;

export function approvalCard(input: CardInput): Omit<ApprovalCard, 'rule'> {
  const shadow = input.shown === 'shadow';
  const ofKind = shadow ? isShadow : isReal;
  const ofOther = shadow ? isReal : isShadow;
  // A stored code reaches the page only when it is of a short code's shape; any other is told as unknown, and grouped as such.
  const codeOf = (r: DecisionRow): string => {
    const code = shadow ? r.shadow_code : r.approval_code;
    return code !== null && isShortCode(code) ? code : 'unknown';
  };

  const byNumber = new Map<number, DecisionRow[]>();
  for (const r of input.decisions) {
    const rows = byNumber.get(r.number);
    if (rows === undefined) byNumber.set(r.number, [r]); else rows.push(r);
  }
  const revertOf = new Map<number, { number: number; merged_at: Date }>();
  for (const r of input.reverts) {
    const first = revertOf.get(r.reverts);
    if (first === undefined || r.merged_at.getTime() < first.merged_at.getTime()) revertOf.set(r.reverts, r);
  }

  const card: Omit<ApprovalCard, 'rule'> = {
    shown: input.shown, decided: 0, approved: 0, steppedIn: 0, commented: 0, merged: 0, reverted: 0, neither: 0,
    audit: null, reasons: [], needed: [], otherMode: 0,
  };
  const reasons = new Map<string, number>();
  let audited = 0;
  for (const number of new Set(input.pulls)) {
    const rows = [...(byNumber.get(number) ?? [])].sort((a, b) => a.id - b.id);
    const kind = rows.filter(ofKind);
    if (kind.length === 0) {
      if (rows.some(ofOther)) card.otherMode += 1;
      continue;
    }
    card.decided += 1;
    const approving = kind.filter((r) => approves(input.shown, r));
    if (approving.length > 0 || kind.some((r) => r.approval_code === 'audit_sample')) audited += 1;
    const counted = approving[0];
    if (counted === undefined) {
      const code = codeOf(kind[kind.length - 1]!);
      reasons.set(code, (reasons.get(code) ?? 0) + 1);
      continue;
    }
    card.approved += 1;
    const labelled = input.labelled.get(number) ?? [];
    const stepped = steppedIn(labelled, input.changes.get(number) ?? [], counted.id, counted.published_at);
    if (stepped) card.steppedIn += 1;
    else if (commented(labelled, counted.id)) card.commented += 1;
    const facts = input.facts.get(number);
    const merged = facts?.merged === true;
    if (merged) card.merged += 1;
    const revert = revertOf.get(number);
    const reverted = merged && revert !== undefined && (shadow || approving.some((r) => r.dismissed_at === null));
    if (reverted) card.reverted += 1;
    if (!stepped && !reverted) { card.neither += 1; continue; }
    if (card.needed.length < NEEDED_SHOWN) {
      const needed: ApprovalNeeded = {
        number, run: counted.id, title: facts?.title ?? null, what: reverted ? 'reverted' : 'stepped_in', by: reverted ? revert!.number : null,
        score: counted.highest_score,
      };
      card.needed.push(needed);
    }
  }
  card.reasons = [...reasons].map(([code, count]) => ({ code, count }))
    .sort((a, b) => b.count - a.count || (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
  if (!shadow) card.audit = { ...input.audits, of: audited };
  return card;
}
