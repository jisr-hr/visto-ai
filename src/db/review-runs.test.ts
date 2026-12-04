import test from 'node:test';
import assert from 'node:assert/strict';
import { testDb } from './testing.ts';
import { adoptableRun, hasOkRun, hasRun, lastFiles, lastPublishedRun, listRuns, claimNotice, markPublished, markPublishTried, recordJudgeCall, recordRun, scoredAt, spentSince, unpublishedRun } from './review-runs.ts';
import type { RunRecord } from './review-runs.ts';
import { enqueueJob, finishJob } from './jobs.ts';
import { revertedFiles } from '../memory/reverts.ts';

const REF = { service: 'github', owner: 'acme', repo: 'shop', number: 7 } as const;
const at = (seconds: number): string => new Date(Date.parse('2026-03-01T10:00:00.000Z') + seconds * 1000).toISOString();

const run = (over: Partial<RunRecord> = {}): RunRecord => ({
  ref: REF, job: null, trigger: 'automatic', mode: 'full', dryRun: true, headSha: 'h1', baseSha: 'b1', baseBranch: null,
  outcome: 'ok', failureStage: null, failureCode: null, needsHuman: false, highestScore: 35,
  body: 'text', comments: [{ path: 'a.ts', side: 'RIGHT', line: 3, body: 'note' }], result: { findings: [] },
  usage: { calls: 2, inputTokens: 1000, outputTokens: 200, cachedTokens: 50, cost: 0.0375 },
  startedAt: at(0), finishedAt: at(90), ...over,
});
const UNPUBLISHED = { published: false, reviewId: null, publishedAt: null, inlineDropped: false, publishTriedAt: null };
test('a run is read back as it was recorded', async () => {
  const db = await testDb();
  const id = await recordRun(db, run());
  assert.deepEqual(await listRuns(db, REF), [{ id, ...run(), ...UNPUBLISHED }]);
  await db.close();
});
test('a failed run keeps its stage and code, and may have no base', async () => {
  const db = await testDb();
  const failed = run({ outcome: 'failed', failureStage: 'prepare', failureCode: 'github_network', baseSha: null, needsHuman: true, highestScore: 100, body: '', comments: [], result: {} });
  const id = await recordRun(db, failed);
  assert.deepEqual(await listRuns(db, REF), [{ id, ...failed, ...UNPUBLISHED }]);
  await db.close();
});
test('a run whose text Postgres would refuse is still recorded', async () => {
  const db = await testDb();
  const NUL = String.fromCharCode(0);
  const HALF = String.fromCharCode(0xd83d);
  await recordRun(db, run({ body: `a${NUL}b`, comments: [{ body: HALF }], result: { findings: [{ body: `x${NUL}y${HALF}` }] } }));
  const [stored] = await listRuns(db, REF);
  assert.equal(stored!.body, 'ab');
  assert.equal(JSON.stringify(stored!.result).includes('\\u0000'), false);
  await db.close();
});
test('hasOkRun finds a finished review of the same head, base and kind, and nothing else', async () => {
  const db = await testDb();
  await recordRun(db, run());
  await recordRun(db, run({ headSha: 'h9', outcome: 'failed', failureStage: 'model', failureCode: 'timeout' }));
  assert.deepEqual(await Promise.all([
    hasOkRun(db, REF, 'h1', 'b1', true), hasOkRun(db, REF, 'h1', 'b2', true), hasOkRun(db, REF, 'h1', 'b1', false),
    hasOkRun(db, REF, 'h9', 'b1', true), hasOkRun(db, { ...REF, number: 8 }, 'h1', 'b1', true),
  ]), [true, false, false, false, false]);
  await db.close();
});
test('hasRun finds a run of that head and kind, whatever its outcome, and nothing else', async () => {
  const db = await testDb();
  await recordRun(db, run({ dryRun: false, outcome: 'failed', failureStage: 'model', failureCode: 'timeout', baseSha: null }));
  assert.deepEqual(await Promise.all([
    hasRun(db, REF, 'h1', false), hasRun(db, REF, 'h2', false), hasRun(db, REF, 'h1', true), hasRun(db, { ...REF, number: 8 }, 'h1', false),
  ]), [true, false, false, false]);
  await recordRun(db, run({ dryRun: true }));
  assert.equal(await hasRun(db, REF, 'h1', true), true);
  await db.close();
});
test('hasRun does not count a run whose job ended dropped as superseded; any other end, or a job that is gone, counts', async () => {
  const db = await testDb();
  const jobFor = async (number: number, status: 'done' | 'dropped' | null, outcome: string): Promise<number> => {
    const id = (await enqueueJob(db, { ref: { ...REF, number }, reason: 'opened', headSha: 'h1', runAt: at(0), now: at(0), delivery: null, replace: false,
      trigger: 'automatic', requestedBy: null, commentId: null, association: null, installation: null }))!;
    if (status !== null) await finishJob(db, id, status, outcome, at(1));
    return id;
  };
  await recordRun(db, run({ ref: { ...REF, number: 7 }, dryRun: false, job: await jobFor(7, 'dropped', 'superseded') }));
  await recordRun(db, run({ ref: { ...REF, number: 8 }, dryRun: false, job: await jobFor(8, 'done', 'failed') }));
  await recordRun(db, run({ ref: { ...REF, number: 9 }, dryRun: false, job: await jobFor(9, 'dropped', 'stale_head') }));
  const gone = await jobFor(10, 'done', 'superseded');
  await db.query('delete from visto_ai.jobs where id = $1', [gone]);
  await recordRun(db, run({ ref: { ...REF, number: 10 }, dryRun: false, job: gone }));
  assert.deepEqual(await Promise.all([7, 8, 9, 10].map((number) => hasRun(db, { ...REF, number }, 'h1', false))), [false, true, true, true]);
  await db.close();
});
test('spentSince adds the cost of runs started at or after the time given', async () => {
  const db = await testDb();
  assert.equal(await spentSince(db, at(0)), 0);
  await recordRun(db, run({ startedAt: at(-10), usage: { ...run().usage, cost: 4 } }));
  await recordRun(db, run({ startedAt: at(0), usage: { ...run().usage, cost: 0.5 } }));
  await recordRun(db, run({ startedAt: at(100), usage: { ...run().usage, cost: 0.25 } }));
  assert.equal(await spentSince(db, at(0)), 0.75);
  await db.close();
});
test('token counts are stored as whole numbers, and a count or a cost that is not a number at or above 0 as 0', async () => {
  const db = await testDb();
  await recordRun(db, run({ usage: { calls: 2, inputTokens: 12.5, outputTokens: Number.NaN, cachedTokens: 50, cost: Number.NaN } }));
  await recordRun(db, run({ usage: { ...run().usage, cost: -1 } }));
  const [odd, negative] = await listRuns(db, REF);
  assert.deepEqual([odd!.usage.inputTokens, odd!.usage.outputTokens, odd!.usage.cost, negative!.usage.cost], [13, 0, 0, 0]);
  assert.equal(await spentSince(db, at(0)), 0);
  await db.close();
});
test('the time a later start set out to post a run is kept, the newest one, and only while the run is unpublished', async () => {
  const db = await testDb();
  const id = await recordRun(db, run({ dryRun: false }));
  await markPublishTried(db, id, at(900));
  assert.equal((await listRuns(db, REF))[0]!.publishTriedAt, at(900));
  await markPublishTried(db, id, at(1800));
  assert.equal((await unpublishedRun(db, REF, 'h1', run().baseSha!, at(0)))!.publishTriedAt, at(1800));
  await markPublished(db, id, { reviewId: '501', publishedAt: at(1801), body: 'posted text', inlineDropped: false });
  await markPublishTried(db, id, at(2700));
  assert.equal((await listRuns(db, REF))[0]!.publishTriedAt, at(1800));
  await db.close();
});
test('a run is recorded unpublished and marked published once', async () => {
  const db = await testDb();
  const id = await recordRun(db, run({ dryRun: false }));
  assert.equal(await markPublished(db, id, { reviewId: '501', publishedAt: at(95), body: 'posted text', inlineDropped: true }), true);
  assert.equal(await markPublished(db, id, { reviewId: '502', publishedAt: at(99), body: 'other', inlineDropped: false }), false);
  const [stored] = await listRuns(db, REF);
  assert.deepEqual([stored!.published, stored!.reviewId, stored!.publishedAt, stored!.body, stored!.inlineDropped], [true, '501', at(95), 'posted text', true]);
  await db.close();
});
test('an approval is recorded with its publication, and a run published without one reads as no approval', async () => {
  const db = await testDb();
  const approval = await recordRun(db, run({ dryRun: false }));
  const comment = await recordRun(db, run({ dryRun: false, headSha: 'h2' }));
  const refused = await recordRun(db, run({ dryRun: false, headSha: 'h3' }));
  assert.equal(await markPublished(db, approval, { reviewId: '501', publishedAt: at(95), body: 'approved text', inlineDropped: false, approved: true, approvalCode: 'approved' }), true);
  assert.equal(await markPublished(db, comment, { reviewId: '502', publishedAt: at(96), body: 'posted text', inlineDropped: true }), true);
  assert.equal(await markPublished(db, refused, { reviewId: '503', publishedAt: at(97), body: 'other text', inlineDropped: false, approvalCode: 'rule_off' }), true);
  assert.deepEqual(await db.query('select id, approved, approval_code from visto_ai.review_runs order by id'), [
    { id: approval, approved: true, approval_code: 'approved' },
    { id: comment, approved: false, approval_code: null },
    { id: refused, approved: false, approval_code: 'rule_off' },
  ]);
  const posted = (headSha: string, reviewId: string, publishedAt: string, body: string, inlineDropped: boolean) =>
    ({ ...run({ dryRun: false, headSha }), published: true, reviewId, publishedAt, body, inlineDropped, publishTriedAt: null });
  assert.deepEqual(await listRuns(db, REF), [
    { id: approval, ...posted('h1', '501', at(95), 'approved text', false) },
    { id: comment, ...posted('h2', '502', at(96), 'posted text', true) },
    { id: refused, ...posted('h3', '503', at(97), 'other text', false) },
  ]);
  await db.close();
});
test('unpublishedRun finds the newest finished live review of that head and base that is not published yet', async () => {
  const db = await testDb();
  assert.equal(await unpublishedRun(db, REF, 'h1', 'b1', at(-100)), null);
  await recordRun(db, run({ dryRun: true }));
  await recordRun(db, run({ dryRun: false, outcome: 'failed', failureStage: 'model', failureCode: 'timeout' }));
  await recordRun(db, run({ dryRun: false, headSha: 'h2' }));
  await recordRun(db, run({ dryRun: false, body: '' }));
  await recordRun(db, run({ dryRun: false, startedAt: at(-200) }));
  assert.equal(await unpublishedRun(db, REF, 'h1', 'b1', at(-100)), null);
  const wanted = await recordRun(db, run({ dryRun: false }));
  assert.equal((await unpublishedRun(db, REF, 'h1', 'b1', at(-100)))?.id, wanted);
  await markPublished(db, wanted, { reviewId: '501', publishedAt: at(95), body: 'x', inlineDropped: false });
  assert.equal(await unpublishedRun(db, REF, 'h1', 'b1', at(-100)), null);
  await db.close();
});
test('unpublishedRun does not find a run on another base, and finds one that started exactly at the time given', async () => {
  const db = await testDb();
  await recordRun(db, run({ dryRun: false, baseSha: 'b2' }));
  assert.equal(await unpublishedRun(db, REF, 'h1', 'b1', at(-100)), null);
  const edge = await recordRun(db, run({ dryRun: false, startedAt: at(-100) }));
  assert.equal((await unpublishedRun(db, REF, 'h1', 'b1', at(-100)))?.id, edge);
  await db.close();
});
test('lastPublishedRun is the newest published run of the pull request', async () => {
  const db = await testDb();
  assert.equal(await lastPublishedRun(db, REF), null);
  const a = await recordRun(db, run({ dryRun: false }));
  await recordRun(db, run({ dryRun: false, headSha: 'h2' }));
  await markPublished(db, a, { reviewId: '501', publishedAt: at(95), body: 'x', inlineDropped: false });
  assert.deepEqual([(await lastPublishedRun(db, REF))?.id, (await lastPublishedRun(db, { ...REF, number: 8 }))], [a, null]);
  await db.close();
});
test('adoptableRun is the newest unpublished ok run of that head with a body, whatever its base; never a dry run, a failed run, a published one, an empty body or another head', async () => {
  const db = await testDb();
  assert.equal(await adoptableRun(db, REF, 'h1'), null);
  await recordRun(db, run({ dryRun: true }));
  await recordRun(db, run({ dryRun: false, outcome: 'failed', failureStage: 'model', failureCode: 'timeout' }));
  await recordRun(db, run({ dryRun: false, body: '' }));
  await recordRun(db, run({ dryRun: false, headSha: 'h2' }));
  const posted = await recordRun(db, run({ dryRun: false }));
  await markPublished(db, posted, { reviewId: '501', publishedAt: at(95), body: 'x', inlineDropped: false });
  assert.equal(await adoptableRun(db, REF, 'h1'), null);
  await recordRun(db, run({ dryRun: false, baseSha: 'b2' }));
  const newest = await recordRun(db, run({ dryRun: false, baseSha: 'b3', startedAt: at(-90_000) }));
  assert.deepEqual([(await adoptableRun(db, REF, 'h1'))?.id, await adoptableRun(db, { ...REF, number: 8 }, 'h1')], [newest, null]);
  await db.close();
});
test('a run keeps its base branch and its mode, and a row stored before has no base branch', async () => {
  const db = await testDb();
  const id = await recordRun(db, run({ baseBranch: 'main', mode: 'incremental' }));
  await db.query(
    `insert into visto_ai.review_runs
       (service, owner, repo, number, trigger, mode, dry_run, head_sha, outcome, needs_human, highest_score, body, comments, result,
        calls, input_tokens, output_tokens, cached_tokens, cost, started_at, finished_at)
     values ('github', 'acme', 'shop', 7, 'automatic', 'full', true, 'h2', 'ok', false, 0, '', '[]'::jsonb, '{}'::jsonb, 0, 0, 0, 0, 0, $1::timestamptz, $1::timestamptz)`,
    [at(5)]);
  const stored = await listRuns(db, REF);
  assert.equal(stored.length, 2);
  assert.equal(stored[0]!.id, id);
  assert.equal(stored[0]!.baseBranch, 'main');
  assert.equal(stored[0]!.mode, 'incremental');
  assert.equal(stored[1]!.baseBranch, null);
  await db.close();
});
test('the notice of a published run is claimed once, and never that of a run that is not published', async () => {
  const db = await testDb();
  const id = await recordRun(db, run({ dryRun: false }));
  const stamp = async (): Promise<unknown> => (await db.query('select notified_at from visto_ai.review_runs where id = $1', [id]))[0]!['notified_at'];
  assert.equal(await claimNotice(db, id, at(5)), false);
  assert.equal(await stamp(), null);
  assert.equal(await markPublished(db, id, { reviewId: 'r1', publishedAt: at(1), body: 'text', inlineDropped: false }), true);
  assert.equal(await claimNotice(db, id, at(6)), true);
  assert.equal(await claimNotice(db, id, at(7)), false);
  assert.equal(new Date(String(await stamp())).toISOString(), at(6));
  assert.equal(await claimNotice(db, id + 1000, at(8)), false);
  await db.close();
});
test('of two claims made at the same time only one wins', async () => {
  const db = await testDb();
  const id = await recordRun(db, run({ dryRun: false }));
  await markPublished(db, id, { reviewId: 'r1', publishedAt: at(1), body: 'text', inlineDropped: false });
  const results = await Promise.all([claimNotice(db, id, at(2)), claimNotice(db, id, at(3)), claimNotice(db, id, at(4))]);
  assert.equal(results.filter((x) => x).length, 1);
  await db.close();
});
test('the notice of a dry run cannot be claimed, even when it was stamped as published', async () => {
  const db = await testDb();
  const id = await recordRun(db, run({ dryRun: true }));
  await markPublished(db, id, { reviewId: 'r1', publishedAt: at(1), body: 'text', inlineDropped: false });
  assert.equal(await claimNotice(db, id, at(2)), false);
  await db.close();
});
test('the scores at a commit are those of its newest run that ended ok, a dry run included', async () => {
  const db = await testDb();
  const scored = (tag: string, threshold: number): unknown => ({
    findings: [{ body: 'not read' }], scores: [{ path: 'src/billing/tax.ts', blocks: [], tag }], verdict: { threshold, needsHuman: false, highest: 10 },
  });
  await recordRun(db, run({ headSha: 'h1', dryRun: false, result: scored('first', 40) }));
  await recordRun(db, run({ headSha: 'h1', dryRun: false, outcome: 'failed', failureStage: 'model', failureCode: 'timeout', result: scored('failed', 40) }));
  await recordRun(db, run({ headSha: 'h1', dryRun: true, result: scored('third', 50) }));
  await recordRun(db, run({ headSha: 'h2', outcome: 'failed', failureStage: 'model', failureCode: 'timeout', result: scored('h2', 40) }));
  await recordRun(db, run({ ref: { ...REF, number: 8 }, headSha: 'h3', result: scored('other', 40) }));
  assert.deepEqual(await scoredAt(db, { ...REF, owner: 'Acme', repo: 'Shop' }, ['h1', 'h2', 'h3', 'h4']), [
    { commit: 'h1', scores: [{ path: 'src/billing/tax.ts', blocks: [], tag: 'third' }], threshold: 50 },
  ]);
  assert.deepEqual(await scoredAt(db, REF, []), []);
  await db.close();
});
test('the scores at a commit are read only from a result that holds a list of scores, and a damaged result throws nothing', async () => {
  const db = await testDb();
  const heads: Array<[string, unknown]> = [
    ['null', null], ['text', 'a result'], ['number', 5], ['list', [1, 2]], ['old', { findings: [] }],
    ['scores-text', { scores: 'x', verdict: { threshold: 40 } }], ['verdict-text', { scores: [], verdict: 'x' }],
    ['no-verdict', { scores: [{ path: 'a.ts' }] }],
  ];
  for (const [headSha, result] of heads) await recordRun(db, run({ headSha, result }));
  assert.deepEqual(await scoredAt(db, REF, heads.map(([h]) => h)), [
    { commit: 'no-verdict', scores: [{ path: 'a.ts' }], threshold: null },
    { commit: 'verdict-text', scores: [], threshold: null },
  ]);
  await db.close();
});
test('a commit whose newest ok run holds no list of scores is absent, and an older run at it is not read instead', async () => {
  const db = await testDb();
  await recordRun(db, run({ headSha: 'h1', result: { scores: [{ path: 'a.ts' }], verdict: { threshold: 40 } } }));
  await recordRun(db, run({ headSha: 'h1', result: { findings: [] } }));
  assert.deepEqual(await scoredAt(db, REF, ['h1']), []);
  await db.close();
});

const judgeUsage = (cost: number) => ({ calls: 1, inputTokens: 2400, outputTokens: 80, cachedTokens: 0, cost });

test('with no judge call the day\'s spend is what it was', async () => {
  const db = await testDb();
  await recordRun(db, run({ startedAt: at(-10), usage: { ...run().usage, cost: 4 } }));
  await recordRun(db, run({ startedAt: at(0), usage: { ...run().usage, cost: 0.5 } }));
  await recordRun(db, run({ startedAt: at(100), usage: { ...run().usage, cost: 0.25 } }));
  assert.deepEqual(await db.query('select count(*)::int as n from visto_ai.judge_calls'), [{ n: 0 }]);
  assert.equal(await spentSince(db, at(0)), 0.75);
  await db.close();
});
test('the day\'s spend is the cost of the runs and of the judge\'s calls since its start', async () => {
  const db = await testDb();
  await recordRun(db, run({ startedAt: at(0), usage: { ...run().usage, cost: 1.5 } }));
  await recordRun(db, run({ startedAt: at(50), usage: { ...run().usage, cost: 2 } }));
  await recordJudgeCall(db, REF, 'r-1', at(0), judgeUsage(0.25));
  await recordJudgeCall(db, REF, 'r-2', new Date(Date.parse(at(0)) - 1).toISOString(), judgeUsage(0.5));
  assert.equal(await spentSince(db, at(0)), 3.75);
  await db.close();
  const only = await testDb();
  await recordJudgeCall(only, REF, 'r-1', at(10), judgeUsage(0.125));
  assert.equal(await spentSince(only, at(0)), 0.125);
  await only.close();
});
test('a judge call is stored with its pull request and its reply, its counts rounded, and a cost that is no number at or above 0 stored as 0', async () => {
  const db = await testDb();
  const upper = { service: 'github', owner: 'Acme', repo: 'Shop', number: 7 } as const;
  await recordJudgeCall(db, upper, 'r-1', at(0), { calls: 1.6, inputTokens: 12.5, outputTokens: Number.NaN, cachedTokens: -1, cost: Number.NaN });
  await recordJudgeCall(db, upper, 'r-2', at(1), { ...judgeUsage(-1) });
  await recordJudgeCall(db, upper, 'r-3', at(2), { ...judgeUsage(Number.POSITIVE_INFINITY) });
  await recordJudgeCall(db, upper, 'r-4', at(3), { ...judgeUsage(0.25) });
  await recordJudgeCall(db, { service: 'github', owner: 'acme', repo: 'web', number: 3 }, 'r-5', at(4), judgeUsage(0.5));
  assert.deepEqual(await db.query(
    `select service, owner, repo, number, reply, at, calls, input_tokens, output_tokens, cached_tokens, cost
     from visto_ai.judge_calls where reply = 'r-1'`), [{
    service: 'github', owner: 'acme', repo: 'shop', number: 7, reply: 'r-1', at: new Date(at(0)),
    calls: 2, input_tokens: 13, output_tokens: 0, cached_tokens: 0, cost: 0,
  }]);
  assert.deepEqual(await db.query('select reply, cost from visto_ai.judge_calls order by id'), [
    { reply: 'r-1', cost: 0 }, { reply: 'r-2', cost: 0 }, { reply: 'r-3', cost: 0 }, { reply: 'r-4', cost: 0.25 }, { reply: 'r-5', cost: 0.5 },
  ]);
  assert.deepEqual(await db.query(
    'select owner, repo, sum(cost)::float8 as cost from visto_ai.judge_calls group by owner, repo order by owner, repo'), [
    { owner: 'acme', repo: 'shop', cost: 0.25 }, { owner: 'acme', repo: 'web', cost: 0.5 },
  ]);
  await db.close();
});
test('a judge call with ordinary counts is stored as given', async () => {
  const db = await testDb();
  await recordJudgeCall(db, REF, 'r-1', at(0), { calls: 2, inputTokens: 2400, outputTokens: 80, cachedTokens: 30, cost: 0.25 });
  assert.deepEqual(await db.query('select calls, input_tokens, output_tokens, cached_tokens, cost from visto_ai.judge_calls'), [
    { calls: 2, input_tokens: 2400, output_tokens: 80, cached_tokens: 30, cost: 0.25 },
  ]);
  await db.close();
});

const scored = (files: Array<{ path: string; previousPath: string | null }>): { scores: unknown[] } => ({
  scores: files.map((f) => ({ ...f, blocks: [{ score: 40, category: 'money' }], summary: 'changes the totals', finalScore: 40 })),
});
const TAX = { path: 'src/billing/tax.ts', previousPath: null };
const ADD = { path: 'src/cart/add.ts', previousPath: 'src/cart/old.ts' };

test('the files of a pull request\'s last review are the paths and old paths of its newest run that ended ok and lists a file, a dry run included', async () => {
  const db = await testDb();
  await recordRun(db, run({ dryRun: false, result: scored([TAX]) }));
  await recordRun(db, run({ dryRun: true, result: scored([TAX, ADD]) }));
  await recordRun(db, run({ outcome: 'failed', failureStage: 'model', failureCode: 'timeout', result: scored([{ path: 'src/cart/z.ts', previousPath: null }]) }));
  await recordRun(db, run({ ref: { ...REF, number: 8 }, result: scored([{ path: 'src/cart/other.ts', previousPath: null }]) }));
  assert.deepEqual(await lastFiles(db, REF), [TAX, ADD]);
  assert.deepEqual(await lastFiles(db, { ...REF, owner: 'Acme' }), [TAX, ADD]);
  await db.close();
});
test('a run that lists no file is passed over for an older one that does, and a pull request with no such run has none', async () => {
  const db = await testDb();
  await recordRun(db, run({ dryRun: true, result: scored([TAX, ADD]) }));
  for (const result of [{ scores: [] }, {}, { scores: 'x' }, { scores: { path: 'a.ts' } }, null, 'x']) await recordRun(db, run({ result }));
  assert.deepEqual(await lastFiles(db, REF), [TAX, ADD]);
  await recordRun(db, run({ ref: { ...REF, number: 8 }, outcome: 'failed', failureStage: 'model', failureCode: 'timeout', result: scored([TAX]) }));
  await recordRun(db, run({ ref: { ...REF, number: 9 }, result: { scores: [] } }));
  assert.equal(await lastFiles(db, { ...REF, number: 8 }), null);
  assert.equal(await lastFiles(db, { ...REF, number: 9 }), null);
  assert.equal(await lastFiles(db, { ...REF, number: 10 }), null);
  await db.close();
});
test('only the path and the old path of each entry are read, and an entry that is no object throws nothing', async () => {
  const db = await testDb();
  await recordRun(db, run({ result: { ...scored([TAX, ADD]), summary: 'the whole review', verdict: { threshold: 60 } } }));
  const files = await lastFiles(db, REF) as Array<Record<string, unknown>>;
  assert.deepEqual(files.map((f) => Object.keys(f).sort()), [['path', 'previousPath'], ['path', 'previousPath']]);
  await recordRun(db, run({ result: { scores: [null, 5, [1], { path: 3 }, { path: 'a.ts' }] } }));
  const odd = await lastFiles(db, REF);
  assert.equal(Array.isArray(odd) && odd.length, 5);
  assert.deepEqual(revertedFiles(odd), [{ path: 'a.ts', previousPath: null }]);
  await db.close();
});
const publication = { reviewId: '501', publishedAt: at(95), body: 'posted', inlineDropped: false };
const decisionOf = (db: Awaited<ReturnType<typeof testDb>>, id: number): Promise<unknown[]> => db.query(
  'select approved, approval_code, shadow_code, shadow_rule, decided_threshold, decided_threads, decided_read from visto_ai.review_runs where id = $1', [id]);
test('a shadow decision is recorded with its publication, beside no approval', async () => {
  const db = await testDb();
  const id = await recordRun(db, run());
  assert.equal(await markPublished(db, id, { ...publication, shadowCode: 'approved', shadowRule: 'off', decided: { threshold: 70, threads: 'strict', read: null } }), true);
  assert.deepEqual(await decisionOf(db, id), [{
    approved: false, approval_code: null, shadow_code: 'approved', shadow_rule: 'off', decided_threshold: 70, decided_threads: 'strict', decided_read: null,
  }]);
  // A rule's state given without a shadow code is not stored.
  const ruleAlone = await recordRun(db, run({ headSha: 'h2' }));
  assert.equal(await markPublished(db, ruleAlone, { ...publication, shadowRule: 'on' }), true);
  assert.deepEqual(await decisionOf(db, ruleAlone), [{
    approved: false, approval_code: null, shadow_code: null, shadow_rule: null, decided_threshold: null, decided_threads: null, decided_read: null,
  }]);
  await db.close();
});
test('a real decision keeps its detail and never a shadow code', async () => {
  const db = await testDb();
  const id = await recordRun(db, run());
  assert.equal(await markPublished(db, id, {
    ...publication, approved: true, approvalCode: 'approved', shadowCode: 'approved', shadowRule: 'off', decided: { threshold: 70, threads: 'strict', read: 'ok' },
  }), true);
  assert.deepEqual(await decisionOf(db, id), [{
    approved: true, approval_code: 'approved', shadow_code: null, shadow_rule: null, decided_threshold: 70, decided_threads: 'strict', decided_read: 'ok',
  }]);
  const coded = await recordRun(db, run({ headSha: 'h2' }));
  await markPublished(db, coded, { ...publication, approvalCode: 'rule_off', shadowCode: 'approved', shadowRule: 'on' });
  assert.deepEqual(await decisionOf(db, coded), [{
    approved: false, approval_code: 'rule_off', shadow_code: null, shadow_rule: null, decided_threshold: null, decided_threads: null, decided_read: null,
  }]);
  const odd = await recordRun(db, run({ headSha: 'h3' }));
  await markPublished(db, odd, { ...publication, decided: { threshold: Number.NaN, threads: 'strict', read: null } });
  assert.deepEqual(await decisionOf(db, odd), [{
    approved: false, approval_code: null, shadow_code: null, shadow_rule: null, decided_threshold: null, decided_threads: 'strict', decided_read: null,
  }]);
  await db.close();
});
test('the release that made a run is stored with it', async () => {
  const db = await testDb();
  const withVersion = await recordRun(db, run({ serviceVersion: '0.10.0' }));
  const without = await recordRun(db, run({ headSha: 'h2' }));
  assert.deepEqual(
    await db.query('select id, service_version from visto_ai.review_runs order by id'),
    [{ id: withVersion, service_version: '0.10.0' }, { id: without, service_version: null }]);
  await db.close();
});
