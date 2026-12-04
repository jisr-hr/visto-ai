import test from 'node:test';
import assert from 'node:assert/strict';
import { recordActivity } from '../db/human-activity.ts';
import type { Activity } from '../db/human-activity.ts';
import { savePullRequest } from '../db/pull-requests.ts';
import { markPublished, recordRun } from '../db/review-runs.ts';
import type { RunRecord } from '../db/review-runs.ts';
import { testDb } from '../db/testing.ts';
import type { Db } from '../db/types.ts';
import type { PullRequestFacts, PullRequestRef } from '../forge/types.ts';
import { EXPORT_HEADER, csvCell, decisionsCsv, exportFileName, rangeOf } from './decisions-export.ts';
import type { ExportDeps } from './decisions-export.ts';
import { QUALITY_DEADLINE_MS } from './quality.ts';

const at = (seconds: number): string => new Date(Date.parse('2026-03-01T10:00:00.000Z') + seconds * 1000).toISOString();
const DAY = 86400;
const P = 'src/cart/discount.ts';
const HEAD_A = '3f9c2e1a7b04' + 'a'.repeat(28);
const HEAD_B = '9a1e5c07b3d2' + 'b'.repeat(28);
const headOf = (i: number): string => '3f9c2e1a7b04' + i.toString(16).padStart(28, '0');
const refOf = (number: number, repo = 'shop'): PullRequestRef => ({ service: 'github', owner: 'acme', repo, number });

// -- the fixtures, in the engine's shape, with text that must never leave -----------------------------------------------------
type Range = [number, number];
const block = (id: string, hunkHash: string, score: number, right: Range[]): Record<string, unknown> => ({
  id, hunk: id, hunkHash, hash: `${hunkHash}-part`, around: `${hunkHash}-around`, changedLines: 10,
  span: { side: 'RIGHT', first: right[0]![0], last: right[0]![1] }, lines: { RIGHT: right, LEFT: [] },
  entry: { score, category: 'calculation', reason: 'REASON-TEXT' },
});
const one = (diffHash: string, hunkHash: string, score: number, right: Range[] = [[38, 51]]): Array<Record<string, unknown>> => [{
  path: P, previousPath: null, diffHash, changeSummary: 'SUMMARY-TEXT', changedLines: 10, blocks: [block('B1', hunkHash, score, right)],
  wholeFile: null, fileLevel: null, finalScore: score, covered: true,
}];
/** A pull request merged at `closed` seconds, or open with null. */
const facts = (number: number, closed: number | null, over: Partial<PullRequestFacts> = {}): PullRequestFacts => ({
  ref: refOf(number), author: 'octo-dev', authorIsBot: false, baseBranch: 'main', headBranch: 'feature/cart', headSha: HEAD_A, draft: false,
  state: closed === null ? 'open' : 'merged', mergedAt: closed === null ? null : at(closed), closedAt: closed === null ? null : at(closed + 5),
  mergeCommit: null, installation: null, updatedAt: at(0), title: 'TITLE-TEXT', ...over,
});
const runOf = (number: number, head: string, started: number, scores: unknown, over: Partial<RunRecord> = {}): RunRecord => ({
  ref: refOf(number), job: null, trigger: 'automatic', mode: 'full', dryRun: false, headSha: head, baseSha: 'base-1', baseBranch: 'main',
  outcome: 'ok', failureStage: null, failureCode: null, needsHuman: false, highestScore: 30, body: 'BODY-TEXT', comments: [],
  result: { scores, models: ['vendor/model-a'], overview: 'OVERVIEW-TEXT' },
  usage: { calls: 1, inputTokens: 10, outputTokens: 10, cachedTokens: 0, cost: 0.01 },
  startedAt: at(started), finishedAt: at(started + 60), serviceVersion: '0.10.0', ...over,
});
const scored = (db: Db, number: number, head: string, started: number, scores: unknown = one('dA', 'h1', 10), over: Partial<RunRecord> = {}): Promise<number> =>
  recordRun(db, runOf(number, head, started, scores, over));
type Decision = { approved?: boolean; approvalCode?: string | null; shadowCode?: string | null; shadowRule?: string | null };
const DECIDED = { threshold: 70, threads: 'strict', read: null };
/** A run published at `publishedAt` (an ISO time) with that decision, made with `decidedWith`. */
async function decided(db: Db, number: number, publishedAt: string, d: Decision, over: Partial<RunRecord> = {}, decidedWith: typeof DECIDED | null = DECIDED): Promise<number> {
  // Started two minutes before; a `result` in `over` takes the place of the scores.
  const started = (Date.parse(publishedAt) - Date.parse(at(0))) / 1000 - 120;
  const id = await scored(db, number, over.headSha ?? HEAD_A, started, one('dA', 'h1', 10), over);
  assert.ok(await markPublished(db, id, { reviewId: `r-${id}`, publishedAt, body: 'BODY-TEXT', inlineDropped: false, decided: decidedWith, ...d }));
  return id;
}
const WOULD = { shadowCode: 'approved', shadowRule: 'off' };
const inline = (number: number, sourceId: string, commit: string, seconds: number, over: Partial<Activity> = {}): Activity => ({
  ref: refOf(number), kind: 'inline_comment', sourceId, author: 'octo-guest', association: null, state: null, body: 'COMMENT-TEXT',
  path: P, side: 'RIGHT', line: 40, startLine: null, fileLevel: false, commit, replyTo: null, thread: null, at: at(seconds), delivery: null, ...over,
});
const comment = (db: Db, number: number, sourceId: string, commit: string, seconds: number): Promise<boolean> =>
  recordActivity(db, inline(number, sourceId, commit, seconds));
/** A review asking for changes, by octo-guest. */
const changes = (db: Db, number: number, sourceId: string, seconds: number): Promise<boolean> =>
  recordActivity(db, { ...inline(number, sourceId, HEAD_A, seconds), kind: 'review', state: 'changes_requested', path: null, side: null, line: null, fileLevel: null });

// -- the harness: a spy on the statements, a clock a hook may move -----------------------------------------------------------
type Hook = (text: string) => Promise<void> | void;
interface Harness { deps: ExportDeps; sent: string[]; hook: { before: Hook | null }; move(ms: number): void; stop: { now: boolean } }
function harness(inner: Db): Harness {
  let now = Date.parse('2026-03-10T00:00:00.000Z');
  const sent: string[] = [];
  const hook: Harness['hook'] = { before: null };
  const stop = { now: false };
  const db: Db = {
    query: async <Row,>(text: string, params?: unknown[]): Promise<Row[]> => {
      sent.push(text);
      await hook.before?.(text);
      return inner.query<Row>(text, params);
    },
    script: (sql) => inner.script(sql), close: () => inner.close(), transaction: (work) => inner.transaction(work),
  };
  return {
    deps: { db, clock: () => new Date(now), threshold: 70, turn: (work) => work(), stopped: () => stop.now },
    sent, hook, move: (ms) => { now += ms; }, stop,
  };
}
const KINDS: Array<[string, string]> = [
  ['exportSize', 'count(distinct number)'], ['exportRows', 'decided_threshold'], ['runModels', "result -> 'models'"],
  ['pullStates', 'select number, author, state'], ['revertedBy', 'distinct on (r.reverts)'], ['changesRequested', "state = 'changes_requested'"],
  ['inlineCommentsOf', "kind = 'inline_comment'"], ['okRuns', 'select id, number, head_sha, started_at'], ['findingThreads', 'from visto_ai.review_comments'],
  ['runScores', "result -> 'scores'"],
];
const kindOf = (text: string): string => KINDS.find(([, part]) => text.includes(part))?.[0] ?? 'other';
const kinds = (h: Harness): string[] => h.sent.map(kindOf);
const RANGE = { from: '2026-02-01', to: '2026-03-31' };
async function csvOf(h: Harness, range: Parameters<typeof decisionsCsv>[2] = null, limits: Parameters<typeof decisionsCsv>[3] = {}): Promise<{ csv: string; rows: number }> {
  const got = await decisionsCsv(h.deps, 'acme/shop', range, limits);
  assert.notEqual(got, 'range_too_large');
  return got as { csv: string; rows: number };
}
const lines = (csv: string): string[] => csv.split('\r\n').slice(1, -1);
/** The cells of the row of review `id` (no cell of these tests is quoted). */
const rowOf = (csv: string, id: number): Record<string, string> => {
  const line = lines(csv).find((l) => l.split(',')[2] === String(id));
  assert.ok(line !== undefined, `no row for ${id}`);
  const cells = line.split(',');
  return Object.fromEntries(EXPORT_HEADER.map((name, i) => [name, cells[i]!]));
};
const persons = (csv: string, id: number): string => { const r = rowOf(csv, id); return `${r.person_stepped_in},${r.person_commented}`; };

test('one row for each published review with a decision in the range, oldest first', async () => {
  const db = await testDb();
  await savePullRequest(db, facts(7, DAY));
  await savePullRequest(db, facts(8, null));
  const shadow = await decided(db, 7, at(60), WOULD, { highestScore: 35 });
  const shadowNeeds = await decided(db, 7, at(120), { shadowCode: 'needs_human', shadowRule: 'off' });
  const real = await decided(db, 8, at(-600), { approved: true, approvalCode: 'approved' });
  const needs = await decided(db, 8, at(-500), { approvalCode: 'needs_human' });
  const audit = await decided(db, 8, at(-400), { approvalCode: 'audit_sample' });
  const adopted = await decided(db, 8, at(-300), { approved: true });
  // No decision, a dry run, an unpublished run: no row.
  await decided(db, 8, at(-200), {});
  await decided(db, 8, at(-100), WOULD, { dryRun: true });
  await scored(db, 8, HEAD_A, -50);
  // The last instant of `to` is in, the first of the next day and the last before `from` are out.
  const last = await decided(db, 8, '2026-03-31T23:59:59.999Z', { approvalCode: 'needs_human' });
  await decided(db, 8, '2026-04-01T00:00:00.000Z', { approvalCode: 'needs_human' });
  await decided(db, 8, '2026-01-31T23:59:59.999Z', { approvalCode: 'needs_human' });

  const h = harness(db);
  const { csv, rows } = await csvOf(h, RANGE);
  assert.equal(rows, 7);
  assert.ok(csv.startsWith(EXPORT_HEADER.join(',') + '\r\n'));
  assert.ok(csv.endsWith('\r\n'));
  assert.deepEqual(lines(csv).map((l) => Number(l.split(',')[2])), [real, needs, audit, adopted, shadow, shadowNeeds, last]);
  assert.equal(lines(csv)[4], `acme/shop,7,${shadow},${HEAD_A},2026-03-01T10:01:00.000Z,shadow,would_approve,approved,off,35,70,vendor/model-a,0.10.0,,,,merged,2026-03-02T10:00:00.000Z,no,no,`);
  const cells = (id: number): string[] => { const r = rowOf(csv, id); return [r.mode!, r.decision!, r.code!, r.rule!]; };
  assert.deepEqual(cells(shadowNeeds), ['shadow', 'would_not_approve', 'needs_human', 'off']);
  assert.deepEqual(cells(real), ['on', 'approved', 'approved', '']);
  assert.deepEqual(cells(needs), ['on', 'not_approved', 'needs_human', '']);
  assert.deepEqual(cells(audit), ['on', 'audit_sample', 'audit_sample', '']);
  assert.deepEqual(cells(adopted), ['on', 'approved', '', '']);
  assert.deepEqual([rowOf(csv, real).pull_request_state, rowOf(csv, real).merged_at], ['open', '']);
  // With no range, every decision.
  assert.equal((await csvOf(harness(db))).rows, 9);
  await db.close();
});

test('the person columns say not_computed, never no, where the labels were not built', async () => {
  const db = await testDb();
  // 1: open. 2: open, a later review asking for changes. 3: closed, its last run's scores cannot be read.
  await savePullRequest(db, facts(1, null));
  const open = await decided(db, 1, at(-3 * DAY), WOULD);
  await savePullRequest(db, facts(2, null));
  const asked = await decided(db, 2, at(-3 * DAY), WOULD);
  await changes(db, 2, '7002', -2 * DAY);
  await savePullRequest(db, facts(3, -DAY));
  const unread = await decided(db, 3, at(-3 * DAY), WOULD, { result: { models: ['vendor/model-a'] } });
  // 4: a guest's comment at head A on lines the run at head B changed: a strict label on the decided run. 5: a comment at its last head: a loose one.
  await savePullRequest(db, facts(4, -DAY));
  const strict = await decided(db, 4, at(-3 * DAY), WOULD);
  await scored(db, 4, HEAD_B, -2 * DAY, one('dB', 'h9', 10, [[38, 53]]));
  await comment(db, 4, '7004', HEAD_A, -3 * DAY + 300);
  await savePullRequest(db, facts(5, -DAY));
  const loose = await decided(db, 5, at(-3 * DAY), WOULD);
  await comment(db, 5, '7005', HEAD_A, -3 * DAY + 300);
  // 6: a guest's comment at each of twelve heads: its plan leaves heads out, so its labels may be incomplete.
  await savePullRequest(db, facts(6, -DAY));
  const left = await decided(db, 6, at(-3 * DAY), WOULD, { headSha: headOf(0) });
  for (let k = 1; k <= 12; k++) {
    await scored(db, 6, headOf(k), -3 * DAY + k * 600, one(`d${k}`, `h${k}`, 10));
    await comment(db, 6, `76${k}`, headOf(k), -3 * DAY + k * 600 + 60);
  }
  const csv = (await csvOf(harness(db))).csv;
  assert.equal(persons(csv, open), 'not_computed,not_computed');
  assert.equal(persons(csv, asked), 'yes,not_computed');
  assert.equal(persons(csv, unread), 'not_computed,not_computed');
  assert.equal(persons(csv, strict), 'yes,no');
  assert.equal(persons(csv, loose), 'no,yes');
  assert.equal(persons(csv, left), 'not_computed,not_computed');
  await db.close();
});

test('a group that runs out of its time writes not_computed for the pull requests it did not reach, and the export goes on', async () => {
  const db = await testDb();
  const ids: number[] = [];
  for (let n = 1; n <= 11; n++) {
    await savePullRequest(db, facts(n, -DAY + n));
    ids.push(await decided(db, n, at(-3 * DAY + n), WOULD, { headSha: headOf(n) }));
  }
  const h = harness(db);
  // The clock passes the deadline while the first statement of scores runs: the second is refused.
  h.hook.before = (text) => { if (kindOf(text) === 'runScores') h.move(QUALITY_DEADLINE_MS + 1); };
  const { csv, rows } = await csvOf(h);
  assert.equal(rows, 11);
  assert.equal(kinds(h).filter((k) => k === 'runScores').length, 1);
  // The models of the eleven rows are read ten runs to a statement.
  assert.deepEqual(h.sent.filter((t) => kindOf(t) === 'runModels').length, 2);
  // The pull requests are measured the highest number first: 1 is the one not reached.
  assert.equal(persons(csv, ids[0]!), 'not_computed,not_computed');
  for (const id of ids.slice(1)) assert.equal(persons(csv, id), 'no,no');
  assert.equal(rowOf(csv, ids[0]!).models, 'vendor/model-a');
  await db.close();
});

test('a pull request at or past a cut reads not_computed, unless a kept row already says yes', async () => {
  const db = await testDb();
  // A cut of the comment rows: 9's comment is kept, 8's is the first dropped.
  await savePullRequest(db, facts(8, -DAY - 2));
  const eight = await decided(db, 8, at(-3 * DAY), WOULD);
  await comment(db, 8, '7008', HEAD_A, -3 * DAY + 300);
  await savePullRequest(db, facts(9, -DAY - 1));
  const nine = await decided(db, 9, at(-3 * DAY), WOULD);
  await comment(db, 9, '7009', HEAD_A, -3 * DAY + 300);
  const cut = (await csvOf(harness(db), null, { comments: 1 })).csv;
  assert.equal(persons(cut, nine), 'no,yes');
  assert.equal(persons(cut, eight), 'not_computed,not_computed');
  assert.equal(persons((await csvOf(harness(db))).csv, eight), 'no,yes');
  await db.close();

  // A cut of the reviews asking for changes: two on 9 after its review, one on 8; 9's first is kept, its second is the first dropped.
  const other = await testDb();
  await savePullRequest(other, facts(8, -DAY - 2));
  const e = await decided(other, 8, at(-3 * DAY), WOULD);
  await comment(other, 8, '7008', HEAD_A, -3 * DAY + 300);
  await changes(other, 8, '7108', -2 * DAY);
  await savePullRequest(other, facts(9, -DAY - 1));
  const n = await decided(other, 9, at(-3 * DAY), WOULD);
  await changes(other, 9, '7109', -2 * DAY);
  await changes(other, 9, '7209', -2 * DAY + 60);
  const asked = (await csvOf(harness(other), null, { comments: 1 })).csv;
  assert.equal(persons(asked, n), 'yes,no');
  // 8 is cut for changes: its comment beside a stepping in not known is not known either.
  assert.equal(persons(asked, e), 'not_computed,not_computed');
  assert.equal(persons((await csvOf(harness(other))).csv, e), 'yes,no');
  await other.close();

  // The same cut with no comment on 8: no comment is no comment, whoever stepped in.
  const bare = await testDb();
  await savePullRequest(bare, facts(8, -DAY - 2));
  const b8 = await decided(bare, 8, at(-3 * DAY), WOULD);
  await changes(bare, 8, '7108', -2 * DAY);
  await savePullRequest(bare, facts(9, -DAY - 1));
  const b9 = await decided(bare, 9, at(-3 * DAY), WOULD);
  await changes(bare, 9, '7109', -2 * DAY);
  await changes(bare, 9, '7209', -2 * DAY + 60);
  const none = (await csvOf(harness(bare), null, { comments: 1 })).csv;
  assert.equal(persons(none, b9), 'yes,no');
  assert.equal(persons(none, b8), 'not_computed,no');
  await bare.close();
});

test('a stop of the service ends the export before its next statement', async () => {
  const db = await testDb();
  for (const n of [1, 2]) {
    await savePullRequest(db, facts(n, -DAY));
    await decided(db, n, at(-3 * DAY), WOULD);
  }
  for (const after of ['exportRows', 'runModels']) {
    const h = harness(db);
    h.hook.before = (text) => { if (kindOf(text) === after) h.stop.now = true; };
    await assert.rejects(decisionsCsv(h.deps, 'acme/shop', null, { group: 1 }), (error: Error) => error.message === 'stopped');
    assert.equal(kinds(h).at(-1), after);
    assert.equal(kinds(h).filter((k) => k === after).length, 1);
  }
  await db.close();
});

test('a cell that could start a formula is guarded, and quoting follows RFC 4180', async () => {
  assert.equal(csvCell('=1+1'), "'=1+1");
  for (const cell of ['+a', '-a', '@a', '\ta']) assert.equal(csvCell(cell), `'${cell}`);
  assert.equal(csvCell('\ra'), `"'\ra"`);
  assert.equal(csvCell('a,b'), '"a,b"');
  assert.equal(csvCell('a"b'), '"a""b"');
  assert.equal(csvCell('a\nb'), '"a\nb"');
  assert.equal(csvCell('plain'), 'plain');
  assert.equal(csvCell(''), '');

  const db = await testDb();
  await savePullRequest(db, facts(1, -DAY));
  const id = await decided(db, 1, at(-3 * DAY), WOULD, { result: { scores: one('dA', 'h1', 10), models: ['=cmd|x', 'vendor/model,b'] } });
  const { csv } = await csvOf(harness(db));
  assert.ok(lines(csv)[0]!.includes(`,${id},`));
  assert.ok(lines(csv)[0]!.includes(`,"'=cmd|x vendor/model,b",`));
  await db.close();
});

test('nothing personal and no free text leaves', async () => {
  const db = await testDb();
  await savePullRequest(db, facts(1, -DAY));
  const id = await decided(db, 1, at(-3 * DAY), { approvalCode: 'not a code!' });
  await decided(db, 1, at(-2.5 * DAY), WOULD);
  await comment(db, 1, '7001', HEAD_A, -3 * DAY + 300);
  await changes(db, 1, '7002', -2 * DAY);
  const { csv } = await csvOf(harness(db));
  for (const text of ['TITLE-TEXT', 'octo-', 'feature/', 'COMMENT-TEXT', 'src/cart', 'BODY-TEXT', 'REASON-TEXT', 'OVERVIEW-TEXT', 'SUMMARY-TEXT', 'main']) {
    assert.ok(!csv.includes(text), text);
  }
  assert.equal(rowOf(csv, id).code, 'unknown');
  await db.close();
});

test('dismissed_by is written only as app or git_service, as stored', async () => {
  const db = await testDb();
  await savePullRequest(db, facts(1, -DAY));
  const ids: number[] = [];
  for (const [i, by] of [['1', 'app'], ['2', 'git_service'], ['3', 'alice']] as const) {
    const id = await decided(db, 1, at(-3 * DAY + Number(i)), { approved: true, approvalCode: 'approved' });
    await db.query(`update visto_ai.review_runs set dismissed_at = $2::timestamptz, dismissed_by = $3 where id = $1`, [id, at(-2 * DAY), by]);
    ids.push(id);
  }
  const kept = await decided(db, 1, at(-2.9 * DAY), { approved: true, approvalCode: 'approved' });
  const { csv } = await csvOf(harness(db));
  assert.deepEqual(ids.map((id) => rowOf(csv, id).dismissed_by), ['app', 'git_service', 'unknown']);
  assert.equal(rowOf(csv, kept).dismissed_by, '');
  assert.ok(!csv.includes('alice'));
  await db.close();
});

test('rows from before the migration export with what they hold', async () => {
  const db = await testDb();
  await savePullRequest(db, facts(1, -DAY));
  const id = await decided(db, 1, at(-3 * DAY), { approved: true, approvalCode: 'approved' }, { serviceVersion: null, highestScore: 12 }, null);
  const { csv } = await csvOf(harness(db));
  assert.equal(lines(csv)[0], `acme/shop,1,${id},${HEAD_A},${at(-3 * DAY)},on,approved,approved,,12,,vendor/model-a,,,,,merged,${at(-DAY)},no,no,`);
  await db.close();
});

test('a range of more than 2,000 pull requests with a decision is refused', async () => {
  const db = await testDb();
  for (const n of [1, 2, 3]) {
    await savePullRequest(db, facts(n, -DAY));
    await decided(db, n, at(-3 * DAY), WOULD);
  }
  assert.equal(await decisionsCsv(harness(db).deps, 'acme/shop', null, { pulls: 2 }), 'range_too_large');
  assert.equal((await csvOf(harness(db), null, { pulls: 3 })).rows, 3);
  const h = harness(db);
  assert.equal(await decisionsCsv(h.deps, 'acme/shop', null, { rows: 2 }), 'range_too_large');
  assert.deepEqual(kinds(h), ['exportSize']);
  // Pull requests published after the count are held to the same bound.
  const late = harness(db);
  let counted = false;
  late.hook.before = async (text) => {
    // A fourth pull request is published between the count and the first page.
    if (kindOf(text) === 'exportSize' || counted) return;
    counted = true;
    await savePullRequest(db, facts(4, -DAY));
    await decided(db, 4, at(-3 * DAY), WOULD);
  };
  assert.equal(await decisionsCsv(late.deps, 'acme/shop', null, { pulls: 3 }), 'range_too_large');
  assert.deepEqual(kinds(late), ['exportSize', 'exportRows']);
  await db.close();
});

test('the labels are measured a group at a time, each in one turn', async () => {
  const db = await testDb();
  for (let n = 1; n <= 5; n++) {
    await savePullRequest(db, facts(n, -DAY + n));
    await decided(db, n, at(-3 * DAY + n), WOULD, { headSha: headOf(n) });
  }
  const h = harness(db);
  let turns = 0;
  const states: number[] = [];
  h.hook.before = (text) => { if (kindOf(text) === 'pullStates') states.push(turns); };
  h.deps.turn = (work) => { turns += 1; return work(); };
  const { rows } = await csvOf(h, null, { group: 2 });
  assert.equal(rows, 5);
  assert.equal(turns, 3);
  assert.deepEqual(states, [1, 2, 3]);
  // Each group's statements, in its turn.
  assert.deepEqual(kinds(h).slice(0, 2), ['exportSize', 'exportRows']);
  assert.deepEqual(kinds(h).slice(2, 11), [
    'pullStates', 'revertedBy', 'changesRequested', 'inlineCommentsOf', 'okRuns', 'findingThreads', 'runScores', 'runModels', 'pullStates',
  ]);
  const refused = harness(db);
  refused.deps.turn = () => Promise.reject(new Error('stopped'));
  await assert.rejects(decisionsCsv(refused.deps, 'acme/shop', null, { group: 2 }), (error: Error) => error.message === 'stopped');
  await db.close();
});

test('reverted_by names the earliest merged revert', async () => {
  const db = await testDb();
  await savePullRequest(db, facts(7, -3 * DAY));
  const id = await decided(db, 7, at(-4 * DAY), WOULD);
  await savePullRequest(db, facts(20, -DAY, { reverts: 7 }));
  await savePullRequest(db, facts(21, -2 * DAY, { reverts: 7 }));
  await savePullRequest(db, facts(22, null, { reverts: 7 }));
  const { csv } = await csvOf(harness(db));
  assert.equal(rowOf(csv, id).reverted_by, '21');
  await db.close();
});

test('rangeOf and exportFileName', () => {
  assert.deepEqual(rangeOf('2026-11-01', '2026-11-30'), { from: '2026-11-01', to: '2026-11-30' });
  assert.deepEqual(rangeOf('2026-11-01', '2026-11-01'), { from: '2026-11-01', to: '2026-11-01' });
  assert.equal(rangeOf(null, null), null);
  assert.equal(rangeOf('', ''), null);
  assert.equal(rangeOf('', null), null);
  for (const [from, to] of [
    ['2026-11-01', null], [null, '2026-11-30'], ['2026-11-01', ''], ['2026-13-01', '2026-12-01'], ['2026-02-01', '2026-02-30'],
    ['20261101', '20261130'], ['2026-11-30', '2026-11-01'], ['2026-11-01 ', '2026-11-30'],
  ] as Array<[string | null, string | null]>) {
    assert.equal(rangeOf(from, to), 'bad_request', `${from} ${to}`);
  }
  assert.equal(exportFileName('acme/shop', { from: '2026-11-01', to: '2026-11-30' }), 'visto-ai-decisions-acme-shop-2026-11-01-2026-11-30.csv');
  assert.equal(exportFileName('acme/shop', null), 'visto-ai-decisions-acme-shop-all.csv');
});
