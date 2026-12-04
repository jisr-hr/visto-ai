import test from 'node:test';
import assert from 'node:assert/strict';
import type { PullRequestFacts, PullRequestRef } from '../forge/types.ts';
import { markDismissed, markStoodAtMerge } from './approvals.ts';
import {
  changesRequested, decisionsOf, exportRows, exportSize, newestShadowRule, pullFacts, pullStates, revertedBy, runModels,
} from './decisions.ts';
import { recordActivity } from './human-activity.ts';
import type { Activity } from './human-activity.ts';
import type { RepoKey } from './memory-records.ts';
import { savePullRequest } from './pull-requests.ts';
import { markPublished, recordRun } from './review-runs.ts';
import type { RunRecord } from './review-runs.ts';
import { testDb } from './testing.ts';
import type { Db } from './types.ts';

const at = (seconds: number): string => new Date(Date.parse('2026-03-01T10:00:00.000Z') + seconds * 1000).toISOString();
const DAY = 86400;
const SHOP: RepoKey = { service: 'github', owner: 'acme', repo: 'shop' };
const HEAD_A = '3f9c2e1a7b04' + 'a'.repeat(28);
const refOf = (number: number, repo = 'shop'): PullRequestRef => ({ service: 'github', owner: 'acme', repo, number });

const facts = (number: number, state: PullRequestFacts['state'], over: Partial<PullRequestFacts> = {}): PullRequestFacts => ({
  ref: refOf(number), author: 'octo-dev', authorIsBot: false, baseBranch: 'main', headBranch: 'feature/cart', headSha: HEAD_A, draft: false, state,
  mergedAt: state === 'merged' ? at(-DAY) : null, closedAt: state === 'open' ? null : at(-DAY + 5),
  mergeCommit: null, installation: null, updatedAt: at(0), ...over,
});
const run = (number: number, over: Partial<RunRecord> = {}): RunRecord => ({
  ref: refOf(number), job: null, trigger: 'automatic', mode: 'full', dryRun: false, headSha: HEAD_A, baseSha: 'base-1', baseBranch: 'main',
  outcome: 'ok', failureStage: null, failureCode: null, needsHuman: false, highestScore: 30,
  body: 'BODY-TEXT', comments: [], result: { scores: [] },
  usage: { calls: 1, inputTokens: 10, outputTokens: 10, cachedTokens: 0, cost: 0.01 },
  startedAt: at(-2 * DAY), finishedAt: at(-2 * DAY + 60), ...over,
});
const DECIDED = { threshold: 40, threads: 'strict', read: null };
async function published(db: Db, number: number, seconds: number, p: {
  approved?: boolean; approvalCode?: string | null; shadowCode?: string | null; shadowRule?: string | null;
}, over: Partial<RunRecord> = {}): Promise<number> {
  const id = await recordRun(db, run(number, over));
  assert.ok(await markPublished(db, id, { reviewId: `r-${id}`, publishedAt: at(seconds), body: 'BODY-TEXT', inlineDropped: false, decided: DECIDED, ...p }));
  return id;
}
const review = (number: number, sourceId: string, seconds: number, over: Partial<Activity> = {}): Activity => ({
  ref: refOf(number), kind: 'review', sourceId, author: 'octo-lead', association: 'member', state: 'changes_requested', body: 'REVIEW-TEXT',
  path: null, side: null, line: null, startLine: null, fileLevel: null, commit: HEAD_A, replyTo: null, thread: null,
  at: at(seconds), delivery: null, ...over,
});

test('decisionsOf reads the published runs with a decision, the highest number first then by id, and shadow alone for shadow', async () => {
  const db = await testDb();
  const a = await published(db, 8, -3600, { shadowCode: 'approved', shadowRule: 'off' }, { highestScore: 31 });
  const b = await published(db, 8, -1800, { shadowCode: 'needs_human', shadowRule: 'off' });
  const real = await published(db, 9, -1700, { approved: true, approvalCode: 'approved' });
  const adopted = await published(db, 9, -1600, { approved: true });
  const coded = await published(db, 9, -1500, { approvalCode: 'needs_human' });
  await published(db, 9, -1400, {});
  await published(db, 10, -1300, { shadowCode: 'approved' }, { dryRun: true });
  await recordRun(db, run(8));
  await published(db, 8, -1200, { shadowCode: 'approved' }, { ref: refOf(8, 'other') });
  await published(db, 11, -1100, { shadowCode: 'approved' });
  assert.ok(await markDismissed(db, real, at(-60), 'app'));

  const all = await decisionsOf(db, { ...SHOP, owner: 'ACME' }, [8, 9, 10], 'all', 100);
  assert.deepEqual(all.map((r) => r.id), [real, adopted, coded, a, b]);
  assert.deepEqual(all[3], {
    id: a, number: 8, published_at: new Date(at(-3600)), highest_score: 31, approved: false, approval_code: null, shadow_code: 'approved', dismissed_at: null,
  });
  assert.deepEqual(all[0]?.dismissed_at, new Date(at(-60)));
  assert.deepEqual(all[1], {
    id: adopted, number: 9, published_at: new Date(at(-1600)), highest_score: 30, approved: true, approval_code: null, shadow_code: null, dismissed_at: null,
  });
  assert.deepEqual((await decisionsOf(db, SHOP, [8, 9, 10], 'shadow', 100)).map((r) => r.id), [a, b]);
  assert.deepEqual((await decisionsOf(db, SHOP, [8, 9, 10], 'all', 2)).map((r) => r.id), [real, adopted]);
  assert.deepEqual(await decisionsOf(db, SHOP, [], 'all', 100), []);
  await db.close();
});

test('changesRequested reads the reviews asking for changes by others than the author, the highest number first and each oldest first', async () => {
  const db = await testDb();
  await savePullRequest(db, facts(8, 'merged'));
  await savePullRequest(db, facts(9, 'closed'));
  assert.ok(await recordActivity(db, review(8, 'r-1', -500)));
  assert.ok(await recordActivity(db, review(8, 'r-2', -900)));
  assert.ok(await recordActivity(db, review(9, 'r-3', -100)));
  assert.ok(await recordActivity(db, review(9, 'r-4', -50, { author: 'Octo-Dev' })));
  assert.ok(await recordActivity(db, review(9, 'r-5', -40, { state: 'commented' })));
  assert.ok(await recordActivity(db, review(9, 'r-6', -30, { state: 'approved' })));
  assert.ok(await recordActivity(db, review(8, 'r-7', -20, { ref: refOf(8, 'other') })));

  assert.deepEqual(await changesRequested(db, SHOP, [8, 9], 100), [
    { number: 9, at: new Date(at(-100)) }, { number: 8, at: new Date(at(-900)) }, { number: 8, at: new Date(at(-500)) },
  ]);
  assert.deepEqual(await changesRequested(db, SHOP, [8, 9], 2), [
    { number: 9, at: new Date(at(-100)) }, { number: 8, at: new Date(at(-900)) },
  ]);
  assert.deepEqual(await changesRequested(db, SHOP, [7], 100), []);
  await db.close();
});

test('pullFacts gives each stored pull request its title and whether it merged', async () => {
  const db = await testDb();
  await savePullRequest(db, facts(8, 'merged', { title: 'Cart discounts' }));
  await savePullRequest(db, facts(9, 'closed'));
  await savePullRequest(db, facts(10, 'merged', { ref: refOf(10, 'other') }));
  const rows = await pullFacts(db, SHOP, [8, 9, 10]);
  assert.deepEqual([...rows].sort((x, y) => x.number - y.number), [
    { number: 8, title: 'Cart discounts', merged: true }, { number: 9, title: null, merged: false },
  ]);
  await db.close();
});

test('newestShadowRule is the rule state of the newest shadow decision that read it, with its base branch, and null with none', async () => {
  const db = await testDb();
  assert.equal(await newestShadowRule(db, SHOP), null);
  await published(db, 8, -3600, { approvalCode: 'needs_human' });
  assert.equal(await newestShadowRule(db, SHOP), null);
  await published(db, 8, -1800, { shadowCode: 'approved', shadowRule: 'off' }, { baseBranch: 'main' });
  await published(db, 9, -1700, { shadowCode: 'needs_human', shadowRule: 'rule_unreadable' }, { baseBranch: 'release' });
  await published(db, 9, -1600, { shadowCode: 'draft', shadowRule: null });
  await published(db, 9, -1500, { shadowCode: 'approved', shadowRule: 'on' }, { ref: refOf(9, 'other') });
  assert.deepEqual(await newestShadowRule(db, SHOP), { rule: 'rule_unreadable', branch: 'release' });
  await db.close();
});

test('exportSize and exportRows read the published runs with a decision in the range, from included and until not, by id', async () => {
  const db = await testDb();
  const a = await published(db, 8, -3600, { shadowCode: 'approved', shadowRule: 'off' }, { highestScore: 31, serviceVersion: '0.10.0' });
  const b = await published(db, 9, 0, { approved: true, approvalCode: 'approved' });
  const c = await published(db, 9, 60, { approvalCode: 'needs_human' });
  const adopted = await published(db, 10, 120, { approved: true });
  await published(db, 9, 30, {});
  await published(db, 11, 30, { shadowCode: 'approved' }, { dryRun: true });
  await recordRun(db, run(8));
  await published(db, 8, 30, { shadowCode: 'approved' }, { ref: refOf(8, 'other') });
  assert.ok(await markDismissed(db, b, at(10), 'app'));
  assert.ok(await markStoodAtMerge(db, adopted, at(200)));

  assert.deepEqual(await exportSize(db, { ...SHOP, owner: 'ACME' }, null, null), { pulls: 3, rows: 4 });
  assert.deepEqual(await exportSize(db, SHOP, at(0), at(60)), { pulls: 1, rows: 1 });
  assert.deepEqual(await exportSize(db, SHOP, at(1000), null), { pulls: 0, rows: 0 });
  const rows = await exportRows(db, { ...SHOP, owner: 'ACME' }, null, null, 0, 100);
  assert.deepEqual(rows.map((r) => r.id), [a, b, c, adopted]);
  const [size] = await db.query<{ size: number }>('select pg_column_size(result) as size from visto_ai.review_runs where id = $1', [a]);
  assert.deepEqual(rows[0], {
    id: a, number: 8, head_sha: HEAD_A, published_at: new Date(at(-3600)), highest_score: 31, size: size!.size,
    approved: false, approval_code: null, shadow_code: 'approved', shadow_rule: 'off', decided_threshold: 40, service_version: '0.10.0',
    dismissed_at: null, dismissed_by: null, stood_at_merge: null,
  });
  assert.deepEqual([rows[1]?.dismissed_at, rows[1]?.dismissed_by], [new Date(at(10)), 'app']);
  assert.deepEqual(rows[3]?.stood_at_merge, new Date(at(200)));
  assert.deepEqual((await exportRows(db, SHOP, null, null, a, 2)).map((r) => r.id), [b, c]);
  assert.deepEqual((await exportRows(db, SHOP, at(0), at(60), 0, 100)).map((r) => r.id), [b]);
  assert.deepEqual((await exportRows(db, SHOP, null, at(0), 0, 100)).map((r) => r.id), [a]);
  await db.close();
});

test('runModels reads each run\'s stored models, and null for a result over the bound as stored', async () => {
  const db = await testDb();
  const small = await recordRun(db, run(8, { result: { scores: [], models: ['vendor/model-a'] } }));
  const large = await recordRun(db, run(8, { result: { scores: [], models: ['vendor/model-b'], overview: 'x'.repeat(5000) } }));
  const none = await recordRun(db, run(8, { result: { scores: [] } }));
  const sizes = await db.query<{ id: number; size: number }>('select id, pg_column_size(result) as size from visto_ai.review_runs order by id');
  const bound = sizes.find((r) => r.id === small)!.size;
  assert.ok(sizes.find((r) => r.id === large)!.size > bound);
  const got = await runModels(db, [small, large, none], bound);
  assert.deepEqual([...got].sort((x, y) => x.id - y.id), [
    { id: small, models: ['vendor/model-a'] }, { id: large, models: null }, { id: none, models: null },
  ]);
  assert.deepEqual(await runModels(db, [], bound), []);
  await db.close();
});

test('pullStates reads each stored pull request\'s author, state and times', async () => {
  const db = await testDb();
  await savePullRequest(db, facts(8, 'merged'));
  await savePullRequest(db, facts(9, 'open'));
  await savePullRequest(db, facts(10, 'closed', { ref: refOf(10, 'other') }));
  const rows = await pullStates(db, { ...SHOP, owner: 'ACME' }, [8, 9, 10]);
  assert.deepEqual([...rows].sort((x, y) => x.number - y.number), [
    { number: 8, author: 'octo-dev', state: 'merged', merged_at: new Date(at(-DAY)), closed_at: new Date(at(-DAY + 5)) },
    { number: 9, author: 'octo-dev', state: 'open', merged_at: null, closed_at: null },
  ]);
  await db.close();
});

test('revertedBy names, for each merged pull request a merged one reverts, the earliest merged that does', async () => {
  const db = await testDb();
  for (const number of [8, 9, 10]) await savePullRequest(db, facts(number, 'merged', { mergedAt: at(-3 * DAY) }));
  await savePullRequest(db, facts(20, 'merged', { reverts: 8, mergedAt: at(-DAY) }));
  await savePullRequest(db, facts(21, 'merged', { reverts: 8, mergedAt: at(-2 * DAY) }));
  await savePullRequest(db, facts(22, 'closed', { reverts: 9 }));
  await savePullRequest(db, facts(23, 'merged', { reverts: 7 }));
  await savePullRequest(db, facts(24, 'merged', { reverts: 10, ref: refOf(24, 'other') }));
  assert.deepEqual(await revertedBy(db, { ...SHOP, owner: 'ACME' }, [8, 9, 10]), [{ number: 8, by: 21 }]);
  assert.deepEqual(await revertedBy(db, SHOP, []), []);
  // A target that was closed unmerged, or is not stored, is not answered, though a merged pull request names it.
  await savePullRequest(db, facts(11, 'closed'));
  await savePullRequest(db, facts(25, 'merged', { reverts: 11 }));
  await savePullRequest(db, facts(26, 'merged', { reverts: 12 }));
  assert.deepEqual(await revertedBy(db, SHOP, [8, 11, 12]), [{ number: 8, by: 21 }]);
  await db.close();
});
