import test from 'node:test';
import assert from 'node:assert/strict';
import { parseConfig } from '../config/load.ts';
import type { DeploymentConfig } from '../config/load.ts';
import { markDismissed } from '../db/approvals.ts';
import { recordFeedback } from '../db/feedback.ts';
import { recordActivity } from '../db/human-activity.ts';
import type { Activity } from '../db/human-activity.ts';
import { savePullRequest } from '../db/pull-requests.ts';
import { recordComments } from '../db/review-comments.ts';
import { markPublished, recordRun } from '../db/review-runs.ts';
import type { RunRecord } from '../db/review-runs.ts';
import { testDb } from '../db/testing.ts';
import type { RepoKey } from '../db/memory-records.ts';
import type { Db } from '../db/types.ts';
import { THRESHOLDS, countAt, share } from '../eval/backtest/metrics.ts';
import { liveCases, storedScores } from '../eval/live/labels.ts';
import type { LiveComment, LivePull, LiveRun } from '../eval/live/labels.ts';
import type { PullRequestFacts, PullRequestRef, Side } from '../forge/types.ts';
import type { ApprovalCard, Measure, Quality, QualityAnswer, QualityRow, Repositories, SteppedBlock } from './api-types.ts';
import { windowStart } from './insight.ts';
import type { InsightDeps, StartedWith } from './insight.ts';
import {
  QUALITY_CACHE_MS, QUALITY_COMMENTS, QUALITY_DEADLINE_MS, QUALITY_FAILED_MS, QUALITY_GROUP, QUALITY_GROUP_BYTES, QUALITY_KEPT, QUALITY_PULLS,
  QUALITY_RESULT_BYTES, QUALITY_RUN_ROWS, QUALITY_RUNS, QUALITY_WAIT_MS, REASONS_SHOWN, STEPPED_SHOWN, approvalShort, computeQuality,
  createQualityCache, measurePulls, planOf, quality, qualityKey, qualityOf, repositories,
} from './quality.ts';
import type { PlanRun, Planned, QualityBounds } from './quality.ts';

const at = (seconds: number): string => new Date(Date.parse('2026-03-01T10:00:00.000Z') + seconds * 1000).toISOString();
const DAY = 86400;
const P = 'src/cart/discount.ts';
const HEAD_A = '3f9c2e1a7b04' + 'a'.repeat(28);
const HEAD_B = '9a1e5c07b3d2' + 'b'.repeat(28);
const HEAD_C = '5d7e0b2c9f13' + 'c'.repeat(28);
const headOf = (i: number): string => '3f9c2e1a7b04' + i.toString(16).padStart(28, '0');
const refOf = (number: number, repo = 'shop'): PullRequestRef => ({ service: 'github', owner: 'acme', repo, number });

const BASE = 'model:\n  apiKey: { env: K }\n  model: vendor/model-a\n';
const configOf = (yaml = ''): DeploymentConfig => parseConfig(BASE + yaml, { K: 'model-key-for-tests-only', AUDIT: 'audit-key-for-tests-only-'.padEnd(40, 'x') });
const AT_65 = 'repositories:\n  overrides:\n    acme/shop: { score: { threshold: 65 } }\n';
const SHADOW = 'repositories:\n  overrides:\n    acme/shop: { score: { autoApprove: shadow } }\nauditKey: { env: AUDIT }\n';
const ON = 'repositories:\n  overrides:\n    acme/shop: { score: { autoApprove: true } }\nauditKey: { env: AUDIT }\n';
const STARTED: StartedWith = { dryRun: false, learning: true, scorer: false, extensions: [], mcpServers: [] };

// -- the fixtures: scores in the engine's shape, with text that must never leave ----------------------------------------------
type Range = [number, number];
const block = (id: string, hunkHash: string, score: number | null, right: Range[], changed = 10): Record<string, unknown> => ({
  id, hunk: id, hunkHash, hash: `${hunkHash}-part`, around: `${hunkHash}-around`, changedLines: changed,
  span: { side: 'RIGHT', first: right[0]![0], last: right[0]![1] }, lines: { RIGHT: right, LEFT: [] },
  entry: score === null ? null : { score, category: 'calculation', reason: 'REASON-TEXT' },
});
const file = (path: string, diffHash: string, blocks: Array<Record<string, unknown>>, fileLevel: number | null = null): Record<string, unknown> => {
  const scores = blocks.map((b) => (b.entry as { score: number } | null)?.score ?? 0);
  return {
    path, previousPath: null, diffHash, changeSummary: 'SUMMARY-TEXT', changedLines: blocks.reduce((n, b) => n + (b.changedLines as number), 0), blocks,
    wholeFile: null, fileLevel: fileLevel === null ? null : { score: fileLevel, source: 'builtin_floor' },
    finalScore: Math.max(fileLevel ?? 0, ...scores), covered: true,
  };
};
const one = (diffHash: string, hunkHash: string, score: number, right: Range[] = [[38, 51]]): Array<Record<string, unknown>> =>
  [file(P, diffHash, [block('B1', hunkHash, score, right)])];

const facts = (number: number, closed: number | null, over: Partial<PullRequestFacts> = {}): PullRequestFacts => ({
  ref: refOf(number), author: 'octo-dev', authorIsBot: false, baseBranch: 'main', headBranch: 'feature/cart', headSha: HEAD_A, draft: false,
  state: closed === null ? 'open' : 'merged', mergedAt: closed === null ? null : at(closed), closedAt: closed === null ? null : at(closed + 5),
  mergeCommit: null, installation: null, updatedAt: at(0), ...over,
});
const runOf = (number: number, head: string, started: number, scores: unknown, over: Partial<RunRecord> = {}): RunRecord => ({
  ref: refOf(number), job: null, trigger: 'automatic', mode: 'full', dryRun: false, headSha: head, baseSha: 'base-1', baseBranch: 'main',
  outcome: 'ok', failureStage: null, failureCode: null, needsHuman: false, highestScore: 30, body: 'BODY-TEXT', comments: [],
  result: { scores, verdict: { threshold: 70 }, overview: 'OVERVIEW-TEXT' },
  usage: { calls: 1, inputTokens: 10, outputTokens: 10, cachedTokens: 0, cost: 0.01 },
  startedAt: at(started), finishedAt: at(started + 60), ...over,
});
const scored = (db: Db, number: number, head: string, started: number, scores: unknown, over: Partial<RunRecord> = {}): Promise<number> =>
  recordRun(db, runOf(number, head, started, scores, over));
const inline = (number: number, sourceId: string, commit: string | null, seconds: number, over: Partial<Activity> = {}): Activity => ({
  ref: refOf(number), kind: 'inline_comment', sourceId, author: 'octo-guest', association: null, state: null, body: 'COMMENT-TEXT',
  path: P, side: 'RIGHT', line: 40, startLine: null, fileLevel: false, commit, replyTo: null, thread: null, at: at(seconds), delivery: null, ...over,
});
const comment = (db: Db, number: number, sourceId: string, commit: string | null, seconds: number, over: Partial<Activity> = {}): Promise<boolean> =>
  recordActivity(db, inline(number, sourceId, commit, seconds, over));

// -- the harness: a spy on the statements, a clock the test moves, the settings in force the test changes --------------------
type Hook = (text: string, params: unknown[]) => Promise<void> | void;
interface Harness {
  deps: InsightDeps; sent: Array<{ text: string; params: unknown[] }>; logs: Array<Record<string, unknown>>;
  move(seconds: number): void; use(config: DeploymentConfig): void; hook: { before: Hook | null };
}
function harness(inner: Db, config = configOf()): Harness {
  let now = Date.parse(at(0));
  let inForce = config;
  const sent: Harness['sent'] = [];
  const logs: Harness['logs'] = [];
  const hook: Harness['hook'] = { before: null };
  const db: Db = {
    query: async <Row,>(text: string, params?: unknown[]): Promise<Row[]> => {
      sent.push({ text, params: params ?? [] });
      if (hook.before !== null) await hook.before(text, params ?? []);
      return inner.query<Row>(text, params);
    },
    script: (sql) => inner.script(sql), close: () => inner.close(), transaction: (work) => inner.transaction(work),
  };
  const clock = (): Date => new Date(now);
  return {
    deps: { db, clock, inForce: () => inForce, started: STARTED, quality: createQualityCache({ clock, log: (entry) => { logs.push(entry); } }) },
    sent, logs, move: (seconds) => { now += seconds * 1000; }, use: (c) => { inForce = c; }, hook,
  };
}
const KINDS: Array<[string, string]> = [
  ['repositoryKnown', 'select exists (select 1 from visto_ai.pull_requests'],
  ['closedPulls', "state in ('merged', 'closed')"], ['okRuns', 'select id, number, head_sha, started_at'], ['runScores', "result -> 'scores'"],
  ['inlineCommentsOf', "kind = 'inline_comment'"], ['findingThreads', 'from visto_ai.review_comments'], ['mergedReverts', 'p.reverts is not null'],
  ['auditedPulls', "approval_code = 'audit_sample'"], ['feedbackCounts', "filter (where vote = 'up')"], ['feedbackReasons', 'array_agg'],
  // newestShadowRule's statement names shadow_code too: it is told first.
  ['newestShadowRule', 'shadow_rule is not null'],
  ['decisionsOf', 'shadow_code'], ['changesRequested', "state = 'changes_requested'"], ['pullFacts', "state = 'merged' as merged"],
];
const kindOf = (text: string): string => KINDS.find(([, part]) => text.includes(part))?.[0] ?? 'other';
const kinds = (h: Harness, from = 0): string[] => h.sent.slice(from).map((s) => kindOf(s.text));
const groupsRead = (h: Harness): number[][] => h.sent.filter((s) => kindOf(s.text) === 'runScores').map((s) => JSON.parse(s.params[0] as string) as number[]);
const days = (value?: string): URLSearchParams => new URLSearchParams(value === undefined ? '' : `days=${value}`);
const m = (part: number, of: number): Measure => ({ share: share(part, of), part, of });
const ready = async (answer: Promise<QualityAnswer | 'bad_request'>): Promise<Quality> => {
  const got = await answer;
  assert.notEqual(got, 'bad_request');
  assert.equal((got as QualityAnswer).state, 'ready');
  return (got as QualityAnswer).quality!;
};
const rowAt = (q: Quality, threshold: number): QualityRow => {
  const row = q.rows.find((r) => r.threshold === threshold);
  assert.ok(row !== undefined, `no row at ${threshold}`);
  return row;
};
const NOTHING = { reverts: { merged: 0, approved: 0 }, audits: { drawn: 0, needed: 0 }, feedback: { helpful: 0, notHelpful: 0, reasons: [] } };
const settle = async (h: Harness, key: string): Promise<void> => {
  for (let i = 0; i < 10_000 && h.deps.quality.kept(key) === null; i++) await new Promise((resolve) => setImmediate(resolve));
};

test("a repository's quality is measured on the pull requests closed in the window, from their stored runs and people's comments", async () => {
  const db = await testDb();
  await savePullRequest(db, facts(119, -DAY));
  await scored(db, 119, HEAD_A, -3 * DAY, one('dA', 'h1', 55));
  await scored(db, 119, HEAD_B, -2 * DAY, one('dB', 'h9', 80, [[38, 53]]));
  // A run after the merge is not its last run: were it, B1 would not have changed.
  await scored(db, 119, HEAD_B, -DAY + 60, one('dA', 'h1', 20));
  await comment(db, 119, '7001', HEAD_A, -3 * DAY + 100);
  await savePullRequest(db, facts(120, -2 * DAY));
  await scored(db, 120, HEAD_A, -2 * DAY - 600, [file('src/cart/total.ts', 'dT', [block('B1', 'h3', 30, [[1, 10]])])]);
  // Merged before the window, and open: not measured.
  await savePullRequest(db, facts(118, -40 * DAY));
  await scored(db, 118, HEAD_A, -41 * DAY, one('dA', 'h1', 10));
  await comment(db, 118, '7002', HEAD_A, -41 * DAY + 100, { author: 'octo-lead' });
  await savePullRequest(db, facts(121, null));
  await scored(db, 121, HEAD_A, -DAY, one('dA', 'h1', 10));

  const h = harness(db);
  const want: Quality = {
    repository: 'acme/shop', window: 30, threshold: 70, closed: 2, pullRequests: 2, unreadable: 0, cut: { pulls: false, comments: false, runs: false },
    rows: [
      { threshold: 20, current: false, safetyBlocks: m(0, 1), safetyFiles: m(0, 1), benefit: m(0, 2), focus: m(20, 20) },
      { threshold: 40, current: false, safetyBlocks: m(0, 1), safetyFiles: m(0, 1), benefit: m(1, 2), focus: m(10, 10) },
      { threshold: 70, current: true, safetyBlocks: m(1, 1), safetyFiles: m(1, 1), benefit: m(1, 2), focus: m(10, 10) },
      { threshold: 90, current: false, safetyBlocks: m(1, 1), safetyFiles: m(1, 1), benefit: m(2, 2), focus: m(0, 0) },
    ],
    stepped: [{ path: P, number: 119, score: 55 }],
    ...NOTHING,
  };
  assert.deepEqual(await computeQuality(h.deps, 'acme/shop', 30, 70, 'off'), want);
  assert.deepEqual(rowAt(want, 70).safetyBlocks, { share: 1, part: 1, of: 1 });
  assert.deepEqual(rowAt(want, 70).benefit, { share: 0.5, part: 1, of: 2 });
  assert.deepEqual(await quality(h.deps, 'acme/shop', days()), { now: at(0), state: 'ready', quality: want });
  await db.close();
});

test('a comment on a head whose only run found nothing new is placed on that run, and the last run is the newest that did not fail', async () => {
  const db = await testDb();
  // #121: the run at head B found nothing new and holds the scores of its head; a run after it failed. It is the last run.
  await savePullRequest(db, facts(121, -DAY));
  const r1 = await scored(db, 121, HEAD_A, -3 * DAY, one('dA', 'h1', 80));
  const r2 = await scored(db, 121, HEAD_B, -2 * DAY, one('dB', 'h9', 30), { result: { nothingToDo: true, scores: one('dB', 'h9', 30) } });
  await scored(db, 121, HEAD_C, -DAY - 600, null, { outcome: 'failed', failureStage: 'model', failureCode: 'model_timeout', result: {} });
  await comment(db, 121, '7001', HEAD_B, -2 * DAY + 100);
  // #122: the run at head B found nothing new, and a later run changed B1: the comment at head B is a strict label on that run.
  await savePullRequest(db, facts(122, -DAY));
  const r4 = await scored(db, 122, HEAD_A, -3 * DAY, one('dA', 'h1', 55));
  const r5 = await scored(db, 122, HEAD_B, -2.5 * DAY, one('dB', 'h5', 45), { result: { nothingToDo: true, scores: one('dB', 'h5', 45) } });
  const r6 = await scored(db, 122, HEAD_C, -2 * DAY, one('dC', 'h6', 30));
  await comment(db, 122, '7002', HEAD_B, -2.5 * DAY + 100);

  const h = harness(db);
  const q = await computeQuality(h.deps, 'acme/shop', 30, 70, 'off');
  assert.deepEqual(groupsRead(h), [[r6, r5, r2]]);
  assert.ok(!groupsRead(h).flat().includes(r1) && !groupsRead(h).flat().includes(r4));
  assert.equal(q.pullRequests, 2);
  assert.deepEqual(rowAt(q, 70).benefit, m(2, 2));
  assert.deepEqual(rowAt(q, 70).safetyBlocks, m(1, 1));
  assert.deepEqual(q.stepped, [{ path: P, number: 122, score: 45 }]);
  await db.close();
});

test("the repository's threshold in force is a row of its own, marked, and one of the four is marked when it is that", async () => {
  const db = await testDb();
  await savePullRequest(db, facts(119, -DAY));
  await scored(db, 119, HEAD_A, -2 * DAY, one('dA', 'h1', 67));
  const h = harness(db, configOf(AT_65));
  const at65 = await ready(quality(h.deps, 'acme/shop', days('30')));
  assert.equal(at65.threshold, 65);
  assert.deepEqual(at65.rows.map((r) => [r.threshold, r.current]), [[20, false], [40, false], [65, true], [70, false], [90, false]]);
  assert.deepEqual(rowAt(at65, 65).benefit, m(0, 1));
  assert.deepEqual(rowAt(at65, 70).benefit, m(1, 1));
  h.use(configOf());
  const at70 = await ready(quality(h.deps, 'acme/shop', days('30')));
  assert.equal(at70.threshold, 70);
  assert.deepEqual(at70.rows.map((r) => [r.threshold, r.current]), [[20, false], [40, false], [70, true], [90, false]]);
  assert.deepEqual(THRESHOLDS, [20, 40, 70, 90]);
  await db.close();
});

test('scores are read ten runs to a statement, pull request by pull request, and the counts add up across groups', async () => {
  const db = await testDb();
  const expected: LivePull[] = [];
  for (let i = 0; i < 25; i++) {
    const number = 201 + i;
    const scores = [file(P, `d${i}`, [block('B1', `h${i}`, (i * 7) % 100, [[38, 51]], 5 + i), block('B2', `g${i}`, (i * 13) % 100, [[60, 70]], 3)])];
    await savePullRequest(db, facts(number, -DAY + i * 60));
    const id = await scored(db, number, headOf(i), -2 * DAY, scores);
    await comment(db, number, `70${i}`, headOf(i), -2 * DAY + 100, { line: 65 });
    const last: LiveRun = { id, head: headOf(i), scores: storedScores(scores)! };
    const c: LiveComment = {
      id: `70${i}`, author: 'octo-guest', path: P, side: 'RIGHT', line: 65, startLine: null, fileLevel: false, commit: headOf(i), replyTo: null,
    };
    expected.push({ number, author: 'octo-dev', threshold: 70, last, atHead: new Map([[headOf(i), last]]), comments: [c], findingThreads: new Set() });
  }
  const h = harness(db);
  const q = await computeQuality(h.deps, 'acme/shop', 30, 70, 'off');
  assert.deepEqual(groupsRead(h).map((ids) => ids.length), [10, 10, 5]);
  const all = liveCases(expected);
  const rows: QualityRow[] = THRESHOLDS.map((x) => {
    const pulls = countAt(all.pulls, x);
    const labelled = countAt(all.labelled, x);
    return {
      threshold: x, current: x === 70,
      safetyBlocks: m(labelled.blocksLeft, labelled.blocks), safetyFiles: m(labelled.filesLeft, labelled.files),
      benefit: m(pulls.prsClear, pulls.prs), focus: m(pulls.flaggedLines, pulls.totalLines),
    };
  });
  assert.deepEqual(q.rows, rows);
  assert.equal(q.pullRequests, 25);
  assert.ok(rows.some((r) => r.benefit.part > 0 && r.benefit.part < 25) && rows.some((r) => r.focus.part > 0 && r.focus.part < r.focus.of));
  await db.close();
});

test("a pull request's runs are read with it in one statement, its last run and at most nine commented heads, never split across two", async () => {
  const db = await testDb();
  await savePullRequest(db, facts(302, -DAY));
  const first = await scored(db, 302, HEAD_A, -2 * DAY, one('dA', 'h1', 10));
  await savePullRequest(db, facts(301, -DAY - 60));
  const ids: number[] = [];
  for (let k = 1; k <= 12; k++) ids.push(await scored(db, 301, headOf(k), -10 * DAY + k * 3600, one(`d${k}`, `h${k}`, 50)));
  for (let k = 1; k <= 11; k++) await comment(db, 301, `71${k}`, headOf(k), -10 * DAY + k * 3600 + 100);
  await savePullRequest(db, facts(300, -DAY - 120));
  const last = await scored(db, 300, HEAD_A, -2 * DAY, one('dA', 'h1', 10));

  const h = harness(db);
  const q = await computeQuality(h.deps, 'acme/shop', 30, 70, 'off');
  const newest = ids.slice(2).reverse();
  assert.deepEqual(groupsRead(h), [[first], newest, [last]]);
  assert.equal(newest.length, QUALITY_GROUP);
  // Each of the nine heads read labels its block strictly; the two older heads fall back to the last run, never strictly.
  assert.deepEqual(rowAt(q, 70).safetyBlocks, m(9, 9));
  assert.deepEqual(rowAt(q, 70).safetyFiles, m(9, 9));
  assert.deepEqual(q.stepped, Array.from({ length: 9 }, () => ({ path: P, number: 301, score: 50 })));
  assert.equal(q.pullRequests, 3);
  // The two heads left out are said: their labels are approximate.
  assert.deepEqual(q.cut, { pulls: false, comments: false, runs: true });
  await db.close();
});

test("a comment is read field by field: a side of no known name as none, a file level not written as false, a reply in the app's finding thread not counted", async () => {
  const db = await testDb();
  await savePullRequest(db, facts(150, -DAY));
  const blocks = (suffix: string): Array<Record<string, unknown>> => [file(P, `d${suffix}`, [
    block('B1', `h1${suffix}`, 50, [[38, 51]]), block('B2', `h2${suffix}`, 50, [[60, 70]]),
    block('B3', `h3${suffix}`, 50, [[80, 90]]), block('B4', `h4${suffix}`, 50, [[100, 110]]),
  ])];
  await scored(db, 150, HEAD_A, -3 * DAY, blocks('a'));
  const lastRun = await scored(db, 150, HEAD_B, -2 * DAY, blocks('b'));
  await recordComments(db, lastRun, refOf(150), [
    { commentId: '9001', path: P, side: 'RIGHT', line: 85, severity: 'major', quote: 'QUOTE-TEXT' },
    { commentId: '9002', path: P, side: 'RIGHT', line: 105, severity: 'note', quote: '', blockHash: 'h4b' },
  ]);
  await comment(db, 150, '7001', HEAD_A, -3 * DAY + 100, { side: 'MIDDLE' as Side, line: 40 });
  await comment(db, 150, '7002', HEAD_A, -3 * DAY + 110, { fileLevel: null, line: 65 });
  await comment(db, 150, '7003', HEAD_A, -3 * DAY + 120, { replyTo: '9001', line: 85 });
  await comment(db, 150, '7004', HEAD_A, -3 * DAY + 130, { replyTo: '9002', line: 105 });

  const h = harness(db);
  const q = await computeQuality(h.deps, 'acme/shop', 30, 70, 'off');
  // B1 (the side read as none, so the new side), B2 (a block, not the file only) and B4 (under a note); not B3.
  assert.deepEqual(rowAt(q, 70).safetyBlocks, m(3, 3));
  assert.deepEqual(q.stepped.length, 3);
  await db.close();
});

test("only the heads a counted comment names are read: the author's own comments take no place", async () => {
  const db = await testDb();
  // #401: a guest stepped in at head 1 on a block that changed later; the author answered at heads 2 to 11.
  await savePullRequest(db, facts(401, -DAY - 60));
  const ids: number[] = [];
  for (let k = 1; k <= 12; k++) ids.push(await scored(db, 401, headOf(k), -10 * DAY + k * 3600, one(`d${k}`, `h${k}`, 50)));
  await comment(db, 401, '7100', headOf(1), -10 * DAY + 3600 + 100);
  for (let k = 2; k <= 11; k++) await comment(db, 401, `71${k}`, headOf(k), -10 * DAY + k * 3600 + 100, { author: 'octo-dev', replyTo: '7100' });
  // #402: only the author commented, at heads 1 and 2: its last run alone is read.
  await savePullRequest(db, facts(402, -DAY));
  await scored(db, 402, headOf(1), -5 * DAY, one('d1', 'h1', 50));
  await scored(db, 402, headOf(2), -4 * DAY, one('d2', 'h2', 50));
  const last402 = await scored(db, 402, headOf(3), -3 * DAY, one('d3', 'h3', 50));
  await comment(db, 402, '7201', headOf(1), -5 * DAY + 100, { author: 'octo-dev' });
  await comment(db, 402, '7202', headOf(2), -4 * DAY + 100, { author: 'Octo-Dev' });

  const h = harness(db);
  const q = await computeQuality(h.deps, 'acme/shop', 30, 70, 'off');
  assert.deepEqual(groupsRead(h), [[last402, ids[11]!, ids[0]!]]);
  // As the backtest's rule measures it: the guest's block at head 1, strict and left to the bot at 70.
  assert.deepEqual(rowAt(q, 70).safetyBlocks, m(1, 1));
  assert.deepEqual(q.stepped, [{ path: P, number: 401, score: 50 }]);
  assert.equal(q.pullRequests, 2);
  await db.close();
});

test("a statement of scores reads about four megabytes stored at most, and a pull request's own reads are held to it", async () => {
  const db = await testDb();
  const ids = new Map<number, number[]>();
  // #503 reads two runs: its last, and the earlier one at the head a guest commented on.
  const earlier = await scored(db, 503, HEAD_A, -3 * DAY, one('dA', 'h1', 10));
  await comment(db, 503, '7001', HEAD_A, -3 * DAY + 100);
  for (const [i, number] of [501, 502, 503, 504].entries()) {
    await savePullRequest(db, facts(number, -DAY - i * 60));
    ids.set(number, [await scored(db, number, HEAD_B, -2 * DAY, one('dA', 'h1', 10))]);
  }
  ids.get(503)!.push(earlier);
  const sizes = await db.query<{ size: number }>('select distinct pg_column_size(result) as size from visto_ai.review_runs');
  assert.equal(sizes.length, 1);
  const size = sizes[0]!.size;
  const of = (...numbers: number[]): number[] => numbers.flatMap((n) => ids.get(n)!);
  const read = async (groupBytes: number): Promise<{ groups: number[][]; cut: boolean }> => {
    const h = harness(db);
    const q = await computeQuality(h.deps, 'acme/shop', 30, 70, 'off', { groupBytes });
    assert.equal(q.pullRequests, 4);
    return { groups: groupsRead(h), cut: q.cut.runs };
  };
  assert.deepEqual(await read(QUALITY_GROUP_BYTES), { groups: [of(501, 502, 503, 504)], cut: false });
  assert.deepEqual(await read(2 * size), { groups: [of(501, 502), of(503), of(504)], cut: false });
  // At one run's size #503 reads its last run alone: the head left out is said cut.
  assert.deepEqual(await read(size), { groups: [of(501), of(502), [ids.get(503)![0]!], of(504)], cut: true });
  assert.equal(QUALITY_GROUP_BYTES, 4 * 1024 * 1024);
  await db.close();
});

test('a pull request whose last run is over two megabytes stored has no other run read, and is counted unreadable', async () => {
  const db = await testDb();
  await savePullRequest(db, facts(601, -DAY));
  const earlier = await scored(db, 601, HEAD_A, -3 * DAY, one('dA', 'h1', 50));
  await comment(db, 601, '7001', HEAD_A, -3 * DAY + 100);
  const wide = Array.from({ length: 40 }, (_, i) => file(`src/part-${i}.ts`, `d${i}`, [block('B1', `h${i}`, 50, [[38, 51]])]));
  const last = await scored(db, 601, HEAD_B, -2 * DAY, wide);
  const size = async (id: number): Promise<number> =>
    (await db.query<{ size: number }>('select pg_column_size(result) as size from visto_ai.review_runs where id = $1', [id]))[0]!.size;
  const [small, large] = [await size(earlier), await size(last)];
  assert.ok(small < large);
  const h = harness(db);
  const whole = await computeQuality(h.deps, 'acme/shop', 30, 70, 'off');
  assert.deepEqual(groupsRead(h), [[last, earlier]]);
  assert.deepEqual([whole.pullRequests, whole.unreadable], [1, 0]);
  const k = harness(db);
  const cut = await computeQuality(k.deps, 'acme/shop', 30, 70, 'off', { resultBytes: large - 1 });
  assert.deepEqual(groupsRead(k), [[last]]);
  assert.deepEqual([cut.pullRequests, cut.unreadable, cut.cut.runs], [0, 1, false]);
  await db.close();
});

test('a repository with no pull request stored is answered at once with none, neither queued nor kept', async () => {
  const db = await testDb();
  await savePullRequest(db, facts(119, -DAY));
  await scored(db, 119, HEAD_A, -2 * DAY, one('dA', 'h1', 50));
  await savePullRequest(db, { ...facts(120, -DAY), ref: refOf(120, 'web') });
  const h = harness(db);
  const shop = await ready(quality(h.deps, 'acme/shop', days()));
  const zero = m(0, 0);
  const none: Quality = {
    repository: 'acme/made-up', window: 30, threshold: 70, closed: 0, pullRequests: 0, unreadable: 0, cut: { pulls: false, comments: false, runs: false },
    rows: [20, 40, 70, 90].map((x) => ({ threshold: x, current: x === 70, safetyBlocks: zero, safetyFiles: zero, benefit: zero, focus: zero })),
    stepped: [], ...NOTHING,
  };
  let from = h.sent.length;
  assert.deepEqual(await quality(h.deps, 'Acme/Made-Up', days()), { now: at(0), state: 'ready', quality: none });
  assert.deepEqual(kinds(h, from), ['repositoryKnown']);
  assert.equal(h.deps.quality.kept(qualityKey('acme/made-up', 30, 70, 'off')), null);

  // While a known repository is measured, a made-up name does not wait behind it; and made-up names push out nothing kept.
  let release = (): void => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  h.hook.before = async (text, params) => { if (kindOf(text) === 'closedPulls' && params[2] === 'web') await held; };
  const web = quality(h.deps, 'acme/web', days());
  from = h.sent.length;
  for (let i = 0; i <= QUALITY_KEPT; i++) assert.equal((await ready(quality(h.deps, `acme/made-up-${i}`, days()))).pullRequests, 0);
  assert.ok(kinds(h, from).every((k) => k === 'repositoryKnown' || k === 'closedPulls'));
  assert.deepEqual(kinds(h, from).filter((k) => k === 'repositoryKnown').length, QUALITY_KEPT + 1);
  assert.deepEqual(h.deps.quality.kept(qualityKey('acme/shop', 30, 70, 'off')), { state: 'ready', quality: shop });
  release();
  assert.equal((await web as QualityAnswer).state, 'ready');
  await db.close();
});

test('the plan of a pull request reads its last run, then the runs at the heads its counted comments name, newest first, ten at most', () => {
  const closed = new Date(at(0));
  const H = (i: number): string => headOf(i);
  const runs: PlanRun[] = [
    { id: 1, head: H(1), started: new Date(at(-600)), size: 100 },
    { id: 2, head: H(2), started: new Date(at(-500)), size: 200 },
    { id: 3, head: H(2), started: new Date(at(-400)), size: 300 },
    { id: 4, head: H(3), started: new Date(at(-300)), size: QUALITY_RESULT_BYTES + 1 },
    { id: 5, head: H(6), started: new Date(at(-200)), size: 400 },
    { id: 6, head: H(5), started: new Date(at(-100)), size: 50 },
    { id: 7, head: H(7), started: new Date(at(100)), size: 60 },
  ];
  const c = (id: string, commit: string | null, over: Partial<LiveComment> = {}): LiveComment => ({
    id, author: 'octo-guest', path: P, side: 'RIGHT', line: 40, startLine: null, fileLevel: false, commit, replyTo: null, ...over,
  });
  const comments = [
    c('k1', H(1)), c('k2', H(2)), c('k3', H(3)), c('k5', H(5)), c('k4', H(4)), c('k0', null), c('k7', H(7)),
    c('a6', H(6), { author: 'Octo-Dev' }), c('f6', H(6), { replyTo: '9001' }), c('n6', H(6), { path: null }),
  ];
  const plan = planOf({ number: 401, author: 'octo-dev', closed_at: closed }, runs, comments, new Set(['9001']));
  assert.deepEqual(plan.last, { id: 6, head: H(5) });
  // Run 4, at head 3, is over 2 MB as stored: it is not read, and its head is said cut.
  assert.deepEqual(plan.read, [6, 3, 1]);
  assert.deepEqual([...plan.heads].sort(), [[H(1), 1], [H(2), 3], [H(5), 6]].sort());
  assert.equal(plan.bytes, 50 + 300 + 100);
  assert.equal(plan.cut, true);
  assert.deepEqual(plan.comments.map((x) => x.id), comments.map((x) => x.id));
  assert.deepEqual([plan.number, plan.author, [...plan.findings]], [401, 'octo-dev', ['9001']]);

  const many: PlanRun[] = Array.from({ length: 14 }, (_, i) => ({ id: i + 1, head: H(i + 1), started: new Date(at(-1000 + i)), size: 10 }));
  const wide = planOf({ number: 9, author: null, closed_at: closed }, many, many.map((r) => c(`w${r.id}`, r.head)), new Set());
  assert.deepEqual(wide.read, [14, 13, 12, 11, 10, 9, 8, 7, 6, 5]);
  assert.equal(wide.read.length, QUALITY_GROUP);
  assert.equal(wide.bytes, 100);
  assert.equal(wide.cut, true);
  const nine = planOf({ number: 9, author: null, closed_at: closed }, many.slice(0, 10), many.slice(0, 10).map((r) => c(`w${r.id}`, r.head)), new Set());
  assert.deepEqual([nine.read.length, nine.cut], [QUALITY_GROUP, false]);

  const empty = planOf({ number: 8, author: 'octo-dev', closed_at: closed }, [runs[6]!], [c('k7', H(7))], new Set());
  assert.deepEqual([empty.last, empty.read, empty.heads.size, empty.bytes, empty.cut], [null, [], 0, 0, false]);
});

test("a pull request's reads are held to about four megabytes stored: its last run, then the newest commented heads while they fit", () => {
  const closed = new Date(at(0));
  const MB = 1024 * 1024;
  const H = (i: number): string => headOf(i);
  const c = (id: string, commit: string): LiveComment => ({
    id, author: 'octo-guest', path: P, side: 'RIGHT', line: 40, startLine: null, fileLevel: false, commit, replyTo: null,
  });
  const runs: PlanRun[] = [
    { id: 1, head: H(1), started: new Date(at(-600)), size: 0.5 * MB },
    { id: 2, head: H(2), started: new Date(at(-500)), size: 1 * MB },
    { id: 3, head: H(3), started: new Date(at(-400)), size: 1.5 * MB },
    { id: 4, head: H(4), started: new Date(at(-300)), size: 1 * MB },
    { id: 5, head: H(5), started: new Date(at(-200)), size: 1.5 * MB },
  ];
  const comments = [c('k1', H(1)), c('k2', H(2)), c('k3', H(3)), c('k4', H(4))];
  const pull = { number: 401, author: 'octo-dev', closed_at: closed };
  // The last run (1.5), head 4 (2.5), head 3 (4.0, the bound itself); head 2 would pass it, and it and every older head are cut.
  const plan = planOf(pull, runs, comments, new Set());
  assert.deepEqual([plan.last, plan.read, plan.bytes, plan.cut], [{ id: 5, head: H(5) }, [5, 4, 3], 4 * MB, true]);
  assert.deepEqual([...plan.heads].sort(), [[H(3), 3], [H(4), 4]].sort());
  assert.equal(QUALITY_GROUP_BYTES, 4 * MB);
  // Under a bound of its own, as a test lowers it.
  const low = planOf(pull, runs, comments, new Set(), QUALITY_RESULT_BYTES, 2 * MB);
  assert.deepEqual([low.read, low.bytes, low.cut], [[5], 1.5 * MB, true]);
  // A last run over 2 MB as stored is not read, so no other run of its pull request is read either: it is unreadable, not cut.
  const big = planOf(pull, [...runs.slice(0, 4), { ...runs[4]!, size: QUALITY_RESULT_BYTES + 1 }], comments, new Set());
  assert.deepEqual([big.last, big.read, big.heads.size, big.bytes, big.cut], [{ id: 5, head: H(5) }, [5], 0, 0, false]);
  // Every head fits: nothing is cut.
  const fits = planOf(pull, runs.map((r) => ({ ...r, size: 100 })), comments, new Set());
  assert.deepEqual([fits.read, fits.bytes, fits.cut], [[5, 4, 3, 2, 1], 500, false]);
});

test('one computation runs at a time in the service, the same key is not queued twice, and a result is kept fifteen minutes', async () => {
  const db = await testDb();
  await savePullRequest(db, facts(119, -DAY));
  await scored(db, 119, HEAD_A, -2 * DAY, one('dA', 'h1', 50));
  await savePullRequest(db, { ...facts(120, -DAY), ref: refOf(120, 'web') });
  await recordRun(db, { ...runOf(120, HEAD_A, -2 * DAY, one('dA', 'h1', 50)), ref: refOf(120, 'web') });
  const h = harness(db);

  const [shop, web] = await Promise.all([quality(h.deps, 'acme/shop', days()), quality(h.deps, 'acme/web', days())]);
  assert.equal((shop as QualityAnswer).state, 'ready');
  assert.equal((web as QualityAnswer).quality!.repository, 'acme/web');
  // The computation's statements: whether the repository is known is asked by the request, before it waits.
  const ofRepo = (repo: string): number[] => h.sent.flatMap((s, i) => (s.params[2] === repo && kindOf(s.text) !== 'repositoryKnown' ? [i] : []));
  const lastShop = Math.max(...ofRepo('shop'));
  const firstWeb = Math.min(...ofRepo('web'));
  assert.equal(kindOf(h.sent[lastShop]!.text), 'feedbackReasons');
  assert.equal(kindOf(h.sent[firstWeb]!.text), 'closedPulls');
  assert.ok(firstWeb > lastShop, 'the second began before the first ended');

  let from = h.sent.length;
  const twice = await Promise.all([quality(h.deps, 'acme/shop', days('7')), quality(h.deps, 'Acme/Shop', days('7'))]);
  assert.deepEqual(twice[0], twice[1]);
  assert.deepEqual(kinds(h, from).filter((k) => k === 'closedPulls'), ['closedPulls']);
  h.move(QUALITY_CACHE_MS / 1000 - 1);
  from = h.sent.length;
  assert.deepEqual(await quality(h.deps, 'acme/shop', days('7')), { ...(twice[0] as QualityAnswer), now: at(899) });
  assert.equal(h.sent.length, from);
  h.move(1);
  await ready(quality(h.deps, 'acme/shop', days('7')));
  assert.deepEqual(kinds(h, from).filter((k) => k === 'closedPulls'), ['closedPulls']);

  from = h.sent.length;
  h.use(configOf(AT_65));
  const changed = await ready(quality(h.deps, 'acme/shop', days('7')));
  assert.equal(changed.threshold, 65);
  assert.deepEqual(kinds(h, from).filter((k) => k === 'closedPulls'), ['closedPulls']);
  assert.equal(h.deps.quality.kept(qualityKey('Acme/Shop', 7, 65, 'off'))?.state, 'ready');
  assert.equal(qualityKey('Acme/Shop', 'all', 65, 'off'), 'acme/shop\nall\n65\noff');
  await db.close();
});

test('a request waits ten seconds at most, then is answered computing, and the computation is kept when it ends', async (t) => {
  const db = await testDb();
  await savePullRequest(db, facts(119, -DAY));
  await scored(db, 119, HEAD_A, -2 * DAY, one('dA', 'h1', 50));
  const h = harness(db);
  let release = (): void => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  h.hook.before = async (text) => { if (kindOf(text) === 'closedPulls') await held; };

  t.mock.timers.enable({ apis: ['setTimeout'] });
  let answered = false;
  const asked = quality(h.deps, 'acme/shop', days()).then((answer) => { answered = true; return answer; });
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(QUALITY_WAIT_MS - 1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(answered, false);
  h.move(QUALITY_WAIT_MS / 1000);
  t.mock.timers.tick(1);
  assert.deepEqual(await asked, { now: at(10), state: 'computing', quality: null });
  t.mock.timers.reset();

  const key = qualityKey('acme/shop', 30, 70, 'off');
  assert.equal(h.deps.quality.kept(key), null);
  release();
  await settle(h, key);
  assert.equal(h.deps.quality.kept(key)?.state, 'ready');
  const from = h.sent.length;
  const next = await ready(quality(h.deps, 'acme/shop', days()));
  assert.equal(next.pullRequests, 1);
  assert.equal(h.sent.length, from);
  await db.close();
});

test('a failure is kept for a minute, answered failed, and logged with its code', async () => {
  const db = await testDb();
  await savePullRequest(db, facts(119, -DAY));
  const h = harness(db);
  let failing = true;
  h.hook.before = (text) => { if (failing && kindOf(text) === 'closedPulls') throw new Error('db_down'); };
  assert.deepEqual(await quality(h.deps, 'acme/shop', days()), { now: at(0), state: 'failed', quality: null });
  assert.deepEqual(h.logs, [{ event: 'quality_failed', reason: 'db_down' }]);
  h.move(QUALITY_FAILED_MS / 1000 - 1);
  const from = h.sent.length;
  assert.deepEqual(await quality(h.deps, 'acme/shop', days()), { now: at(59), state: 'failed', quality: null });
  assert.equal(h.sent.length, from);
  h.move(1);
  failing = false;
  await ready(quality(h.deps, 'acme/shop', days()));
  assert.deepEqual(kinds(h, from).slice(0, 2), ['repositoryKnown', 'closedPulls']);
  assert.equal(h.logs.length, 1);
  await db.close();
});

test('a computation past sixty seconds stops as too slow', async () => {
  const db = await testDb();
  await savePullRequest(db, facts(119, -DAY));
  await scored(db, 119, HEAD_A, -2 * DAY, one('dA', 'h1', 50));
  const h = harness(db);
  h.hook.before = (text) => { if (kindOf(text) === 'okRuns') h.move(QUALITY_DEADLINE_MS / 1000 + 1); };
  assert.deepEqual(await quality(h.deps, 'acme/shop', days()), { now: at(61), state: 'failed', quality: null });
  assert.deepEqual(h.logs, [{ event: 'quality_failed', reason: 'too_slow' }]);
  assert.deepEqual(kinds(h), ['repositoryKnown', 'closedPulls', 'inlineCommentsOf', 'okRuns']);
  const again = harness(db);
  again.hook.before = (text) => { if (kindOf(text) === 'okRuns') again.move(61); };
  await assert.rejects(computeQuality(again.deps, 'acme/shop', 30, 70, 'off'), (error: Error) => error.message === 'too_slow');
  await db.close();
});

test('a stop of the cache starts no computation, ends the one under way before its next statement, and answers whoever waits', async () => {
  const db = await testDb();
  await savePullRequest(db, facts(119, -DAY));
  await scored(db, 119, HEAD_A, -2 * DAY, one('dA', 'h1', 50));
  await savePullRequest(db, { ...facts(120, -DAY), ref: refOf(120, 'web') });
  const h = harness(db);
  const kept = await ready(quality(h.deps, 'acme/shop', days('7')));
  let release = (): void => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  let holding = false;
  h.hook.before = async (text, params) => { if (kindOf(text) === 'closedPulls' && params[2] === 'shop') { holding = true; await held; } };
  const asked = quality(h.deps, 'acme/shop', days());
  const queued = quality(h.deps, 'acme/web', days());
  for (let i = 0; i < 1000 && !holding; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(holding, true);
  assert.equal(h.deps.quality.stopped(), false);
  let ended = false;
  const stopping = h.deps.quality.stop().then(() => { ended = true; });
  assert.equal(h.deps.quality.stopped(), true);
  // Both requests are answered at once, while the statement under way still holds.
  const computing = { now: at(0), state: 'computing', quality: null };
  assert.deepEqual([await asked, await queued], [computing, computing]);
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ended, false);
  const from = h.sent.length;
  release();
  await stopping;
  // No statement after the one under way, none of the one queued, nothing kept, nothing logged.
  assert.deepEqual(kinds(h, from), []);
  assert.equal(h.deps.quality.kept(qualityKey('acme/shop', 30, 70, 'off')), null);
  assert.equal(h.deps.quality.kept(qualityKey('acme/web', 30, 70, 'off')), null);
  assert.deepEqual(h.logs, []);
  // After it: what is kept is answered, and nothing else is measured.
  assert.deepEqual(await ready(quality(h.deps, 'acme/shop', days('7'))), kept);
  const after = h.sent.length;
  assert.deepEqual(await quality(h.deps, 'acme/web', days('90')), computing);
  assert.deepEqual(kinds(h, after), ['repositoryKnown']);
  await h.deps.quality.stop();
  await db.close();
});

test('a repository whose lookup fails is answered failed, neither measured nor kept', async () => {
  const db = await testDb();
  await savePullRequest(db, facts(119, -DAY));
  const h = harness(db);
  h.hook.before = (text) => { if (kindOf(text) === 'repositoryKnown') throw new Error('db_down'); };
  assert.deepEqual(await quality(h.deps, 'acme/shop', days()), { now: at(0), state: 'failed', quality: null });
  assert.deepEqual(kinds(h), ['repositoryKnown']);
  assert.equal(h.deps.quality.kept(qualityKey('acme/shop', 30, 70, 'off')), null);
  h.hook.before = null;
  assert.equal((await ready(quality(h.deps, 'acme/shop', days()))).closed, 1);
  await db.close();
});

test('reverts and audits are counted, an audit needing a person when it was labelled strictly or reverted', async () => {
  const db = await testDb();
  const publish = (id: number, approved: boolean, approvalCode: string): Promise<boolean> =>
    markPublished(db, id, { reviewId: `r-${id}`, publishedAt: at(-DAY), body: 'BODY-TEXT', inlineDropped: false, approved, approvalCode });
  // #128: approved, the approval never withdrawn, later drawn for the audit; reverted by #130.
  await savePullRequest(db, facts(128, -5 * DAY));
  await publish(await scored(db, 128, HEAD_A, -6 * DAY, one('dA', 'h1', 10)), true, 'approved');
  await publish(await scored(db, 128, HEAD_B, -5.5 * DAY, one('dB', 'h1', 10)), false, 'audit_sample');
  await savePullRequest(db, facts(130, -DAY, { reverts: 128 }));
  // #129: drawn, and nothing came of it. #127: drawn, and a person stepped in on a block that changed after.
  await savePullRequest(db, facts(129, -4 * DAY));
  await publish(await scored(db, 129, HEAD_A, -4.5 * DAY, one('dA', 'h1', 10)), false, 'audit_sample');
  await savePullRequest(db, facts(127, -6 * DAY));
  await scored(db, 127, HEAD_A, -8 * DAY, one('dA', 'h1', 10));
  await publish(await scored(db, 127, HEAD_B, -7 * DAY, one('dB', 'h9', 10)), false, 'audit_sample');
  await comment(db, 127, '7001', HEAD_A, -8 * DAY + 100);
  // A revert merged before the window is not counted.
  await savePullRequest(db, facts(126, -40 * DAY, { reverts: 125 }));

  const h = harness(db);
  const q = await computeQuality(h.deps, 'acme/shop', 30, 70, 'off');
  assert.deepEqual(q.reverts, { merged: 1, approved: 1 });
  assert.deepEqual(q.audits, { drawn: 3, needed: 2 });
  const week = await computeQuality(h.deps, 'acme/shop', 7, 70, 'off');
  assert.deepEqual(week.reverts, { merged: 1, approved: 1 });
  await db.close();
});

test('a run whose scores cannot be read, or whose stored result is too large, leaves its pull request out, counted', async () => {
  const db = await testDb();
  await savePullRequest(db, facts(140, -DAY));
  await scored(db, 140, HEAD_A, -2 * DAY, 'x');
  await savePullRequest(db, facts(142, -DAY));
  await scored(db, 142, HEAD_A, -2 * DAY, [file(P, 'dA', [{ ...block('B1', 'h1', 50, [[38, 51]]), lines: undefined }])]);
  await savePullRequest(db, facts(143, -DAY));
  await scored(db, 143, HEAD_A, -2 * DAY, null, { result: { findings: [] } });
  // #141: the newest run at the commented head cannot be read; the comment then labels the last run's file, never an older run at that head.
  await savePullRequest(db, facts(141, -DAY));
  await scored(db, 141, HEAD_B, -4 * DAY, one('dB', 'h1', 50));
  await scored(db, 141, HEAD_B, -3 * DAY, null, { result: { findings: [] } });
  await scored(db, 141, HEAD_C, -2 * DAY, one('dC', 'h9', 30));
  await comment(db, 141, '7001', HEAD_B, -3 * DAY + 100);
  // #144 closed with no run: neither measured nor unreadable, but closed in the window.
  await savePullRequest(db, facts(144, -DAY));

  const h = harness(db);
  const q = await computeQuality(h.deps, 'acme/shop', 30, 70, 'off');
  assert.equal(q.unreadable, 3);
  assert.equal(q.pullRequests, 1);
  assert.equal(q.closed, 5);
  assert.deepEqual(rowAt(q, 70).safetyBlocks, m(0, 0));
  assert.deepEqual(rowAt(q, 70).safetyFiles, m(0, 0));
  assert.deepEqual(rowAt(q, 70).benefit, m(1, 1));
  const small = await computeQuality(h.deps, 'acme/shop', 30, 70, 'off', { resultBytes: 10 });
  assert.equal(small.unreadable, 4);
  assert.equal(small.pullRequests, 0);
  assert.equal(small.closed, 5);
  assert.ok(QUALITY_RESULT_BYTES === 2 * 1024 * 1024);
  await db.close();
});

test('pull requests, comments and runs past their bounds are cut, and said so', async () => {
  const db = await testDb();
  for (let n = 1; n <= QUALITY_PULLS + 1; n++) await savePullRequest(db, facts(n, -2 * DAY + n * 60));
  await scored(db, QUALITY_PULLS + 1, HEAD_A, -3 * DAY, one('dA', 'h1', 10));
  await scored(db, 1, HEAD_A, -3 * DAY, one('dA', 'h1', 10));
  const h = harness(db);
  const q = await computeQuality(h.deps, 'acme/shop', 30, 70, 'off');
  assert.deepEqual(q.cut, { pulls: true, comments: false, runs: false });
  assert.equal(q.pullRequests, 1);
  assert.equal(q.closed, QUALITY_PULLS);
  const closed = h.sent.find((s) => kindOf(s.text) === 'closedPulls')!;
  assert.equal(closed.params[4], QUALITY_PULLS + 1);
  assert.equal((JSON.parse(h.sent.find((s) => kindOf(s.text) === 'okRuns')!.params[3] as string) as number[]).length, QUALITY_PULLS);
  await db.close();

  const few = await testDb();
  for (const n of [10, 11]) {
    await savePullRequest(few, facts(n, -DAY));
    await scored(few, n, HEAD_A, -2 * DAY, one('dA', 'h1', 10));
  }
  await comment(few, 10, '7001', HEAD_A, -2 * DAY + 100);
  await comment(few, 11, '7002', HEAD_A, -2 * DAY + 100);
  await comment(few, 11, '7003', HEAD_A, -2 * DAY + 200);
  const f = harness(few);
  const whole = await computeQuality(f.deps, 'acme/shop', 30, 70, 'off');
  assert.deepEqual([whole.cut, whole.pullRequests], [{ pulls: false, comments: false, runs: false }, 2]);
  assert.deepEqual((await computeQuality(f.deps, 'acme/shop', 30, 70, 'off', { comments: 2 })).cut, { pulls: false, comments: true, runs: false });
  const runs = await computeQuality(f.deps, 'acme/shop', 30, 70, 'off', { runs: 1 });
  assert.deepEqual([runs.cut, runs.pullRequests], [{ pulls: false, comments: false, runs: true }, 1]);
  const rows = await computeQuality(f.deps, 'acme/shop', 30, 70, 'off', { runRows: 1 });
  assert.deepEqual([rows.cut, rows.pullRequests], [{ pulls: false, comments: false, runs: true }, 1]);
  assert.ok(QUALITY_COMMENTS === 20_000 && QUALITY_RUN_ROWS === 10_000 && QUALITY_RUNS === 1000 && QUALITY_GROUP === 10);
  await few.close();
});

test('the window and the repository must be of their shape', async () => {
  const db = await testDb();
  await savePullRequest(db, facts(119, -DAY));
  const h = harness(db);
  for (const [value, window] of [[undefined, 30], ['', 30], ['30', 30], ['7', 7], ['90', 90], ['all', 'all']] as const) {
    const q = await ready(quality(h.deps, 'acme/shop', days(value)));
    assert.equal(q.window, window, String(value));
  }
  const from = h.sent.length;
  for (const value of ['0', '365', 'ALL', 'abc', ' 7', '7.0', '-7']) assert.equal(await quality(h.deps, 'acme/shop', days(value)), 'bad_request', value);
  for (const name of ['acme', 'acme/shop/x', '', 'acme/', '/shop', 'ac me/shop', `acme/${'s'.repeat(101)}`]) {
    assert.equal(await quality(h.deps, name, days()), 'bad_request', name);
  }
  assert.equal(h.sent.length, from);
  assert.equal((await ready(quality(h.deps, 'Acme/Shop', days()))).repository, 'acme/shop');
  const now = new Date(at(0));
  assert.equal(windowStart(now, 7), '2026-02-23T00:00:00.000Z');
  assert.equal(windowStart(now, 30), '2026-01-31T00:00:00.000Z');
  assert.equal(windowStart(now, 90), '2025-12-02T00:00:00.000Z');
  assert.equal(windowStart(now, 'all'), '1970-01-01T00:00:00.000Z');
  await db.close();
});

test('the repositories are those seen, by name', async () => {
  const db = await testDb();
  await savePullRequest(db, { ...facts(120, null), ref: refOf(120, 'web') });
  await savePullRequest(db, facts(119, null));
  await savePullRequest(db, facts(121, null));
  const h = harness(db);
  assert.deepEqual(await repositories(h.deps), { now: at(0), repositories: ['acme/shop', 'acme/web'] });
  await db.close();
});

test('the automatic approval in short is read from the settings in force', async () => {
  const db = await testDb();
  const h = harness(db);
  assert.deepEqual(approvalShort(h.deps, 'acme/shop'), { mode: 'off', threads: 'strict', auditShare: 5 });
  h.use(configOf('repositories:\n  overrides:\n    acme/web: { score: { autoApprove: true, approvalThreads: gate, auditShare: 10 } }\nauditKey: { env: AUDIT }\n'));
  assert.deepEqual(approvalShort(h.deps, 'Acme/Web'), { mode: 'on', threads: 'gate', auditShare: 10 });
  h.use(configOf('repositories:\n  overrides:\n    acme/web: { score: { autoApprove: shadow } }\nauditKey: { env: AUDIT }\n'));
  assert.equal(approvalShort(h.deps, 'acme/web').mode, 'shadow');
  await db.close();
});

test('at most a hundred are kept, the oldest put dropped first', async () => {
  const cache = createQualityCache({ clock: () => new Date(at(0)), log: () => {} });
  const made = (repository: string): Quality => ({
    repository, window: 30, threshold: 70, closed: 0, pullRequests: 0, unreadable: 0, cut: { pulls: false, comments: false, runs: false }, rows: [], stepped: [], ...NOTHING,
  });
  let computed = 0;
  const measure = (key: string): Promise<unknown> => cache.measure(key, async () => { computed += 1; return made(key); }, 1000);
  for (let i = 0; i <= QUALITY_KEPT; i++) assert.deepEqual(await measure(`k${i}`), { state: 'ready', quality: made(`k${i}`) });
  assert.equal(computed, QUALITY_KEPT + 1);
  assert.equal(cache.kept('k0'), null);
  assert.deepEqual(cache.kept('k1'), { state: 'ready', quality: made('k1') });
  assert.equal(cache.kept(`k${QUALITY_KEPT}`)?.state, 'ready');
  await measure('k-new');
  assert.equal(cache.kept('k1'), null);
  assert.equal(cache.kept('k2')?.state, 'ready');
  assert.equal(computed, QUALITY_KEPT + 2);
});

test('the quality of a repository is measured through the cache at its threshold in force', async () => {
  const db = await testDb();
  await savePullRequest(db, facts(119, -DAY));
  await scored(db, 119, HEAD_A, -2 * DAY, one('dA', 'h1', 50));
  const h = harness(db, configOf(AT_65));
  const got = await qualityOf(h.deps, 'Acme/Shop', 90, QUALITY_WAIT_MS);
  assert.equal(got.state, 'ready');
  assert.deepEqual(h.deps.quality.kept(qualityKey('acme/shop', 90, 65, 'off')), got);
  assert.equal(got.state === 'ready' ? got.quality.threshold : null, 65);
  await db.close();
});

// The keys of each answer, held to api-types.ts by the type check.
const KEYS = (shape: object): string[] => Object.keys(shape).sort();
const keysOf = (value: object): string[] => Object.keys(value).sort();
const ANSWER: Record<keyof QualityAnswer, true> = { now: true, state: true, quality: true, approval: true };
const QUALITY: Record<keyof Quality, true> = {
  repository: true, window: true, threshold: true, closed: true, pullRequests: true, unreadable: true, cut: true, rows: true, stepped: true, reverts: true,
  audits: true, feedback: true, approval: true,
};
/** The keys of an answer and of a quality with no card: those of today. */
const withoutCard = (shape: object): string[] => KEYS(shape).filter((k) => k !== 'approval');
const CUT: Record<keyof Quality['cut'], true> = { pulls: true, comments: true, runs: true };
const ROW: Record<keyof QualityRow, true> = { threshold: true, current: true, safetyBlocks: true, safetyFiles: true, benefit: true, focus: true };
const MEASURE: Record<keyof Measure, true> = { share: true, part: true, of: true };
const STEPPED: Record<keyof SteppedBlock, true> = { path: true, number: true, score: true };
const REVERTS: Record<keyof Quality['reverts'], true> = { merged: true, approved: true };
const AUDITS: Record<keyof Quality['audits'], true> = { drawn: true, needed: true };
const FEEDBACK: Record<keyof Quality['feedback'], true> = { helpful: true, notHelpful: true, reasons: true };
const REASON: Record<keyof Quality['feedback']['reasons'][number], true> = { reason: true, count: true };
const REPOSITORIES: Record<keyof Repositories, true> = { now: true, repositories: true };

test('an answer holds no field the screens do not show', async () => {
  const db = await testDb();
  await savePullRequest(db, facts(119, -DAY));
  await scored(db, 119, HEAD_A, -3 * DAY, one('dA', 'h1', 55));
  const lastRun = await scored(db, 119, HEAD_B, -2 * DAY, one('dB', 'h9', 80));
  await markPublished(db, lastRun, { reviewId: 'r-77', publishedAt: at(-2 * DAY), body: 'BODY-TEXT', inlineDropped: false });
  await recordComments(db, lastRun, refOf(119), [{ commentId: '9001', path: P, side: 'RIGHT', line: 40, severity: 'major', quote: 'QUOTE-TEXT' }]);
  await comment(db, 119, '7001', HEAD_A, -3 * DAY + 100);
  await recordFeedback(db, { run: lastRun, login: 'octo-guest', vote: 'down', reason: 'Repeats a settled thread', extension: 'example', at: at(-DAY) });
  const h = harness(db);
  const answer = await quality(h.deps, 'acme/shop', days()) as QualityAnswer;
  const q = answer.quality!;
  assert.deepEqual(keysOf(answer), withoutCard(ANSWER));
  assert.deepEqual(keysOf(q), withoutCard(QUALITY));
  assert.deepEqual(keysOf(q), [
    'audits', 'closed', 'cut', 'feedback', 'pullRequests', 'repository', 'reverts', 'rows', 'stepped', 'threshold', 'unreadable', 'window',
  ]);
  assert.deepEqual(keysOf(q.cut), KEYS(CUT));
  assert.equal(q.rows.length, 4);
  for (const r of q.rows) {
    assert.deepEqual(keysOf(r), KEYS(ROW));
    for (const part of [r.safetyBlocks, r.safetyFiles, r.benefit, r.focus]) assert.deepEqual(keysOf(part), KEYS(MEASURE));
  }
  assert.equal(q.stepped.length, 1);
  for (const s of q.stepped) assert.deepEqual(keysOf(s), KEYS(STEPPED));
  assert.deepEqual(keysOf(q.reverts), KEYS(REVERTS));
  assert.deepEqual(keysOf(q.audits), KEYS(AUDITS));
  assert.deepEqual(keysOf(q.feedback), KEYS(FEEDBACK));
  assert.deepEqual(q.feedback.reasons, [{ reason: 'Repeats a settled thread', count: 1 }]);
  for (const r of q.feedback.reasons) assert.deepEqual(keysOf(r), KEYS(REASON));
  const listed = await repositories(h.deps);
  assert.deepEqual(keysOf(listed), KEYS(REPOSITORIES));
  const text = JSON.stringify([answer, listed]);
  for (const secret of [
    'COMMENT-TEXT', 'REASON-TEXT', 'QUOTE-TEXT', 'octo-guest', 'octo-dev', 'BODY-TEXT', 'OVERVIEW-TEXT', 'SUMMARY-TEXT', '7001', '9001', 'r-77', 'h9', 'dB',
    HEAD_A, HEAD_B,
  ]) assert.ok(!text.includes(secret), `the answer holds ${secret}`);
  assert.ok(REASONS_SHOWN === 5 && STEPPED_SHOWN === 20 && QUALITY_KEPT === 100);
  // With a card: those keys, and `approval` beside them.
  h.use(configOf(SHADOW));
  const carded = await quality(h.deps, 'acme/shop', days()) as QualityAnswer;
  assert.deepEqual(keysOf(carded), KEYS(ANSWER));
  assert.deepEqual(keysOf(carded.quality!), KEYS(QUALITY));
  await db.close();
});

test('the cache holds no waiter once a request is answered, by the computation or the wait running out', async () => {
  const db = await testDb();
  await savePullRequest(db, facts(119, -DAY));
  const h = harness(db);
  const done = await ready(quality(h.deps, 'acme/shop', days('7')));
  assert.equal(h.deps.quality.waiting(), 0);
  // Answered by its computation.
  const answered = h.deps.quality.measure('quick', () => Promise.resolve(done), 1000);
  assert.equal(h.deps.quality.waiting(), 1);
  assert.equal((await answered).state, 'ready');
  assert.equal(h.deps.quality.waiting(), 0);
  // Answered `computing` because its wait ran out while the computation is held.
  let release = (): void => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const slow = h.deps.quality.measure('slow', async () => { await held; return done; }, 5);
  assert.equal(h.deps.quality.waiting(), 1);
  assert.deepEqual(await slow, { state: 'computing' });
  assert.equal(h.deps.quality.waiting(), 0);
  release();
  await h.deps.quality.stop();
  await db.close();
});

// -- the automatic approval card (spec "Approval shadow" 4.4) -----------------------------------------------------------------
const DECIDED = { threshold: 70, threads: 'strict', read: null };
type Decision = { approved?: boolean; approvalCode?: string | null; shadowCode?: string | null; shadowRule?: string | null };
/** A run at `head` started at `started`, published `published` seconds after it with that decision. */
async function decided(db: Db, number: number, head: string, started: number, d: Decision, scores: unknown = one('dA', 'h1', 10)): Promise<number> {
  const id = await scored(db, number, head, started, scores);
  assert.ok(await markPublished(db, id, { reviewId: `r-${id}`, publishedAt: at(started + 120), body: 'BODY-TEXT', inlineDropped: false, decided: DECIDED, ...d }));
  return id;
}
const wouldApprove = (rule = 'off'): Decision => ({ shadowCode: 'approved', shadowRule: rule });
/** A review asking for changes, by octo-guest. */
const changes = (db: Db, number: number, sourceId: string, seconds: number): Promise<boolean> =>
  recordActivity(db, { ...inline(number, sourceId, HEAD_A, seconds), kind: 'review', state: 'changes_requested', path: null, side: null, line: null, fileLevel: null });
const ZERO_CARD: ApprovalCard = {
  shown: 'shadow', decided: 0, approved: 0, steppedIn: 0, commented: 0, merged: 0, reverted: 0, neither: 0, audit: null, reasons: [], needed: [], otherMode: 0,
  rule: null,
};

test('in shadow the card counts would-be approvals on the pull requests closed in the window, each by its first, and what people then did', async () => {
  const db = await testDb();
  // 1: approved at head A, reviewed again at head B as needs_human; a guest's comment at A on lines B changed.
  await savePullRequest(db, facts(1, -5 * DAY, { title: 'Discount rounding' }));
  const r1 = await decided(db, 1, HEAD_A, -7 * DAY, wouldApprove());
  await decided(db, 1, HEAD_B, -6 * DAY, { shadowCode: 'needs_human', shadowRule: 'off' }, one('dB', 'h9', 10, [[38, 53]]));
  await comment(db, 1, '7001', HEAD_A, -7 * DAY + 300);
  // 2: approved, a guest's comment at its last head.
  await savePullRequest(db, facts(2, -4.5 * DAY));
  await decided(db, 2, HEAD_A, -6 * DAY, wouldApprove());
  await comment(db, 2, '7002', HEAD_A, -6 * DAY + 300);
  // 3: approved, reverted by merged pull request 9.
  await savePullRequest(db, facts(3, -4 * DAY));
  const r3 = await decided(db, 3, HEAD_A, -5 * DAY, wouldApprove());
  await savePullRequest(db, facts(9, -0.5 * DAY, { reverts: 3 }));
  // 4: approved, then a review asking for changes by octo-guest.
  await savePullRequest(db, facts(4, -3 * DAY, { title: 'Cart totals' }));
  const r4 = await decided(db, 4, HEAD_A, -4 * DAY, wouldApprove());
  await changes(db, 4, '7004', -3.5 * DAY);
  // 5: needs_human. 6: approved, closed before the window. 7: a real decision alone.
  await savePullRequest(db, facts(5, -2 * DAY));
  await decided(db, 5, HEAD_A, -2.5 * DAY, { shadowCode: 'needs_human', shadowRule: 'off' });
  await savePullRequest(db, facts(6, -40 * DAY));
  await decided(db, 6, HEAD_A, -41 * DAY, wouldApprove());
  await savePullRequest(db, facts(7, -DAY));
  await decided(db, 7, HEAD_A, -1.5 * DAY, { approved: true, approvalCode: 'approved' });

  const h = harness(db, configOf(SHADOW));
  const q = await ready(quality(h.deps, 'acme/shop', days()));
  assert.deepEqual(q.approval, {
    shown: 'shadow', decided: 5, approved: 4, steppedIn: 2, commented: 1, merged: 4, reverted: 1, neither: 1, audit: null,
    reasons: [{ code: 'needs_human', count: 1 }], otherMode: 1, rule: { state: 'off', code: null, branch: 'main' },
    needed: [
      { number: 4, run: r4, title: 'Cart totals', what: 'stepped_in', by: null, score: 30 },
      { number: 3, run: r3, title: null, what: 'reverted', by: 9, score: 30 },
      { number: 1, run: r1, title: 'Discount rounding', what: 'stepped_in', by: null, score: 30 },
    ],
  });
  // The card's reads, after the audits' and before the feedback's; decisions of either kind are read in shadow.
  const read = kinds(h).filter((k) => k !== 'runScores');
  assert.deepEqual(read.slice(read.indexOf('mergedReverts')), [
    'mergedReverts', 'auditedPulls', 'decisionsOf', 'changesRequested', 'pullFacts', 'newestShadowRule', 'feedbackCounts', 'feedbackReasons',
  ]);
  const decisions = h.sent.find((s) => kindOf(s.text) === 'decisionsOf')!;
  assert.deepEqual([decisions.params[4], decisions.params[5]], ['all', QUALITY_RUN_ROWS + 1]);
  assert.deepEqual(JSON.parse(h.sent.find((s) => kindOf(s.text) === 'pullFacts')!.params[3] as string), [4, 3, 2, 1]);
  await db.close();
});

test('a rule that could not be read is said with its code', async () => {
  const db = await testDb();
  await savePullRequest(db, facts(1, -DAY));
  await decided(db, 1, HEAD_A, -2 * DAY, wouldApprove('github_403'));
  const h = harness(db, configOf(SHADOW));
  const card = (await computeQuality(h.deps, 'acme/shop', 30, 70, 'shadow')).approval!;
  assert.deepEqual(card.rule, { state: 'unreadable', code: 'github_403', branch: 'main' });
  assert.equal(card.approved, 1);
  // A rule stored as on is not said; one stored as no short code is said unknown.
  await decided(db, 1, HEAD_A, -1.9 * DAY, wouldApprove('on'));
  assert.equal((await computeQuality(h.deps, 'acme/shop', 30, 70, 'shadow')).approval!.rule, null);
  await decided(db, 1, HEAD_A, -1.8 * DAY, wouldApprove('Not A Code'));
  assert.deepEqual((await computeQuality(h.deps, 'acme/shop', 30, 70, 'shadow')).approval!.rule, { state: 'unreadable', code: 'unknown', branch: 'main' });
  await db.close();
});

test('with approval on the card counts real approvals, and a revert only of an approval never withdrawn', async () => {
  const db = await testDb();
  // 1: approved, never withdrawn, reverted by 9. 2: approved, withdrawn, reverted by 8. 3: shadow rows alone.
  await savePullRequest(db, facts(1, -5 * DAY));
  await decided(db, 1, HEAD_A, -6 * DAY, { approved: true, approvalCode: 'approved' });
  await savePullRequest(db, facts(9, -DAY, { reverts: 1 }));
  await savePullRequest(db, facts(2, -4 * DAY));
  const r2 = await decided(db, 2, HEAD_A, -5 * DAY, { approved: true, approvalCode: 'approved' });
  assert.ok(await markDismissed(db, r2, at(-4.5 * DAY), 'app'));
  await savePullRequest(db, facts(8, -DAY - 60, { reverts: 2 }));
  await savePullRequest(db, facts(3, -3 * DAY));
  await decided(db, 3, HEAD_A, -3.5 * DAY, wouldApprove());

  const h = harness(db, configOf(ON));
  const q = await ready(quality(h.deps, 'acme/shop', days()));
  const card = q.approval!;
  assert.deepEqual([card.shown, card.decided, card.approved, card.merged, card.reverted, card.neither, card.otherMode], ['on', 2, 2, 2, 1, 1, 1]);
  assert.deepEqual(card.audit, { drawn: 0, needed: 0, of: 2 });
  assert.equal(card.rule, null);
  assert.ok(!kinds(h).includes('newestShadowRule'));
  await db.close();
});

test('with approval off the card shows only while the window holds a shadow decision', async () => {
  const db = await testDb();
  await savePullRequest(db, facts(1, -DAY));
  await decided(db, 1, HEAD_A, -2 * DAY, { approved: true, approvalCode: 'approved' });
  const h = harness(db);
  const q = await computeQuality(h.deps, 'acme/shop', 30, 70, 'off');
  assert.equal('approval' in q, false);
  assert.deepEqual(q, nothingCard(q));
  const from = kinds(h).indexOf('auditedPulls');
  assert.deepEqual(kinds(h).slice(from), ['auditedPulls', 'decisionsOf', 'feedbackCounts', 'feedbackReasons']);
  assert.equal(h.sent.find((s) => kindOf(s.text) === 'decisionsOf')!.params[4], 'shadow');

  await decided(db, 1, HEAD_A, -1.5 * DAY, wouldApprove());
  const shadowed = await computeQuality(h.deps, 'acme/shop', 30, 70, 'off');
  assert.equal(shadowed.approval?.shown, 'shadow');
  assert.equal(shadowed.approval?.approved, 1);
  await db.close();
});
/** What a quality with no card holds: every key of today's, compared field by field. */
const nothingCard = (q: Quality): Quality => ({
  repository: q.repository, window: q.window, threshold: q.threshold, closed: q.closed, pullRequests: q.pullRequests, unreadable: q.unreadable, cut: q.cut,
  rows: q.rows, stepped: q.stepped, reverts: q.reverts, audits: q.audits, feedback: q.feedback,
});

test('the mode is part of what is kept', async () => {
  const db = await testDb();
  await savePullRequest(db, facts(1, -DAY));
  await decided(db, 1, HEAD_A, -2 * DAY, { approved: true, approvalCode: 'approved' });
  assert.equal(qualityKey('Acme/Shop', 'all', 65, 'shadow'), 'acme/shop\nall\n65\nshadow');
  const h = harness(db, configOf(SHADOW));
  assert.equal((await ready(quality(h.deps, 'acme/shop', days()))).approval?.shown, 'shadow');
  assert.equal(h.deps.quality.kept(qualityKey('acme/shop', 30, 70, 'shadow'))?.state, 'ready');
  h.use(configOf(ON));
  const from = h.sent.length;
  const on = await ready(quality(h.deps, 'acme/shop', days()));
  assert.deepEqual(kinds(h, from).filter((k) => k === 'closedPulls'), ['closedPulls']);
  assert.equal(on.approval?.shown, 'on');
  assert.equal(on.approval?.approved, 1);
  const got = await qualityOf(h.deps, 'acme/shop', 30, QUALITY_WAIT_MS);
  assert.equal(got.state === 'ready' ? got.quality.approval?.shown : null, 'on');
  await db.close();
});

test('the answer says the mode in force beside a card, and nothing beside none', async () => {
  const db = await testDb();
  await savePullRequest(db, facts(1, -DAY));
  await scored(db, 1, HEAD_A, -2 * DAY, one('dA', 'h1', 10));
  const h = harness(db, configOf(SHADOW));
  const answer = await quality(h.deps, 'acme/shop', days()) as QualityAnswer;
  assert.ok(answer.quality?.approval !== undefined);
  assert.deepEqual(answer.approval, approvalShort(h.deps, 'acme/shop'));
  assert.equal(answer.approval?.mode, 'shadow');
  h.use(configOf());
  const none = await quality(h.deps, 'acme/shop', days()) as QualityAnswer;
  assert.equal('approval' in none, false);
  assert.equal('approval' in none.quality!, false);
  // A repository with no pull request stored has no card, whatever the mode.
  h.use(configOf(SHADOW));
  const made = await quality(h.deps, 'acme/made-up', days()) as QualityAnswer;
  assert.equal('approval' in made, false);
  assert.equal('approval' in made.quality!, false);
  await db.close();
});

test('a window with no closed pull request sends no read of decisions', async () => {
  const db = await testDb();
  await savePullRequest(db, facts(1, null));
  const off = harness(db);
  const q = await computeQuality(off.deps, 'acme/shop', 30, 70, 'off');
  assert.equal('approval' in q, false);
  assert.deepEqual(kinds(off), ['closedPulls', 'mergedReverts', 'feedbackCounts', 'feedbackReasons']);
  const shadow = harness(db, configOf(SHADOW));
  const s = await computeQuality(shadow.deps, 'acme/shop', 30, 70, 'shadow');
  assert.deepEqual(s.approval, ZERO_CARD);
  assert.deepEqual(kinds(shadow), ['closedPulls', 'mergedReverts', 'newestShadowRule', 'feedbackCounts', 'feedbackReasons']);
  await db.close();
});

test('reviews asking for changes past the bound are cut, and said so', async () => {
  const db = await testDb();
  for (const n of [10, 11]) {
    await savePullRequest(db, facts(n, -DAY - n));
    await decided(db, n, HEAD_A, -3 * DAY, wouldApprove());
    await changes(db, n, `70${n}`, -2 * DAY);
  }
  const h = harness(db, configOf(SHADOW));
  const whole = await computeQuality(h.deps, 'acme/shop', 30, 70, 'shadow');
  assert.deepEqual([whole.cut.comments, whole.approval!.steppedIn], [false, 2]);
  const cut = await computeQuality(h.deps, 'acme/shop', 30, 70, 'shadow', { comments: 1 });
  assert.equal(cut.cut.comments, true);
  // The first row read is 11's, the highest number: it alone counts.
  assert.deepEqual([cut.approval!.steppedIn, cut.approval!.needed.map((n) => n.number)], [1, [11]]);
  const sent = h.sent.filter((x) => kindOf(x.text) === 'changesRequested').at(-1)!;
  assert.equal(sent.params[4], 2);
  await db.close();
});

const BOUNDS: QualityBounds = {
  resultBytes: QUALITY_RESULT_BYTES, comments: QUALITY_COMMENTS, runRows: QUALITY_RUN_ROWS, runs: QUALITY_RUNS, groupBytes: QUALITY_GROUP_BYTES,
};
const SHOP: RepoKey = { service: 'github', owner: 'acme', repo: 'shop' };
const closedOf = async (db: Db): Promise<Array<{ number: number; author: string | null; closed_at: Date }>> =>
  db.query('select number, author, coalesce(merged_at, closed_at) as closed_at from visto_ai.pull_requests order by coalesce(merged_at, closed_at) desc, number desc');

test('a pull request at or past a cut is given as partial', async () => {
  const db = await testDb();
  for (const n of [8, 9]) {
    await savePullRequest(db, facts(n, -DAY - (10 - n)));
    await scored(db, n, HEAD_A, -2 * DAY, one('dA', 'h1', 10));
    await comment(db, n, `70${n}`, HEAD_A, -2 * DAY + 100);
  }
  const pulls = await closedOf(db);
  const given = async (comments: number): Promise<{ cut: boolean; each: Array<[number, boolean]> }> => {
    const each: Array<[number, boolean]> = [];
    const got = await measurePulls(db, SHOP, pulls, 70, { ...BOUNDS, comments }, (read) => read(), (p: Planned, cases, partial) => {
      assert.equal(cases.pulls.length, 1);
      each.push([p.number, partial]);
    });
    assert.equal(got.unreadable, 0);
    return { cut: got.cut.comments, each };
  };
  assert.deepEqual(await given(1), { cut: true, each: [[9, false], [8, true]] });
  assert.deepEqual(await given(2), { cut: false, each: [[9, false], [8, false]] });
  await db.close();
});

test('what each was given stands when a step rejects', async () => {
  const db = await testDb();
  for (let n = 1; n <= 11; n++) {
    await savePullRequest(db, facts(n, -DAY + n));
    await scored(db, n, headOf(n), -2 * DAY, one(`d${n}`, `h${n}`, 10));
  }
  const pulls = await closedOf(db);
  const h = harness(db);
  let calls = 0;
  const step = <T,>(read: () => Promise<T>): Promise<T> => (++calls === 5 ? Promise.reject(new Error('too_slow')) : read());
  const each: number[] = [];
  await assert.rejects(measurePulls(h.deps.db, SHOP, pulls, 70, BOUNDS, step, (p) => { each.push(p.number); }), (error: Error) => error.message === 'too_slow');
  // The fifth statement was the second of scores: the first read ten runs.
  assert.deepEqual(kinds(h), ['inlineCommentsOf', 'okRuns', 'findingThreads', 'runScores']);
  assert.deepEqual(each, [11, 10, 9, 8, 7, 6, 5, 4, 3, 2]);
  await db.close();
});

test('a pull request at or past a cut of the run rows is given as partial', async () => {
  const db = await testDb();
  for (const n of [8, 9]) {
    await savePullRequest(db, facts(n, -DAY - (10 - n)));
    await scored(db, n, HEAD_A, -2 * DAY, one('dA', 'h1', 10));
  }
  const pulls = await closedOf(db);
  const given = async (runRows: number): Promise<{ cut: boolean; each: Array<[number, boolean]> }> => {
    const each: Array<[number, boolean]> = [];
    const got = await measurePulls(db, SHOP, pulls, 70, { ...BOUNDS, runRows }, (read) => read(), (p: Planned, _cases, partial) => { each.push([p.number, partial]); });
    return { cut: got.cut.runs, each };
  };
  // The runs come the highest number first: 9's alone is kept, 8 is not read at all.
  assert.deepEqual(await given(1), { cut: true, each: [[9, false]] });
  await scored(db, 8, HEAD_B, -2 * DAY + 60, one('dB', 'h1', 10));
  // With 8's two runs and a bound of two, 8 is at the first row dropped: read, and partial.
  assert.deepEqual(await given(2), { cut: true, each: [[9, false], [8, true]] });
  assert.deepEqual(await given(3), { cut: false, each: [[9, false], [8, false]] });
  await db.close();
});

test("a turn takes the measure's single place", async () => {
  const cache = createQualityCache({ clock: () => new Date(at(0)), log: () => {} });
  const ticks = async (): Promise<void> => { for (let i = 0; i < 50; i++) await new Promise((resolve) => setImmediate(resolve)); };
  const order: string[] = [];
  let release = (): void => {};
  let held = new Promise<void>((resolve) => { release = resolve; });
  const quality = {} as Quality;
  // A turn asked while a computation runs starts only when it has settled.
  const computing = cache.measure('k1', async () => { order.push('compute'); await held; order.push('computed'); return quality; }, 60_000);
  const turned = cache.turn(async () => { order.push('turn'); return 5; });
  await ticks();
  assert.deepEqual(order, ['compute']);
  release();
  assert.equal(await turned, 5);
  assert.deepEqual(await computing, { state: 'ready', quality });
  assert.deepEqual(order, ['compute', 'computed', 'turn']);
  // A computation asked while a turn runs waits for it; nothing of the turn is kept.
  order.length = 0;
  held = new Promise<void>((resolve) => { release = resolve; });
  const turning = cache.turn(async () => { order.push('turn'); await held; order.push('turned'); return 'done'; });
  const next = cache.measure('k2', async () => { order.push('compute'); return quality; }, 60_000);
  await ticks();
  assert.deepEqual(order, ['turn']);
  release();
  assert.equal(await turning, 'done');
  assert.deepEqual(await next, { state: 'ready', quality });
  assert.deepEqual(order, ['turn', 'turned', 'compute']);
  // A turn that rejects leaves the queue working.
  await assert.rejects(cache.turn(async () => { throw new Error('boom'); }), (error: Error) => error.message === 'boom');
  assert.equal(await cache.turn(async () => 7), 7);
  // A turn whose place comes after the stop rejects stopped, its work not begun; so does one asked after it.
  held = new Promise<void>((resolve) => { release = resolve; });
  const under = cache.turn(async () => { await held; return 1; });
  let begun = false;
  const queued = cache.turn(async () => { begun = true; return 2; });
  await ticks();
  const stopping = cache.stop();
  release();
  assert.equal(await under, 1);
  await assert.rejects(queued, (error: Error) => error.message === 'stopped');
  await stopping;
  assert.equal(begun, false);
  await assert.rejects(cache.turn(async () => 3), (error: Error) => error.message === 'stopped');
});
