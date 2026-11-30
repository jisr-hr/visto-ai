import test from 'node:test';
import assert from 'node:assert/strict';
import { receive } from './receive.ts';
import { GATE_OFF } from '../config/load.ts';
import { testDb } from '../db/testing.ts';
import { listActivity } from '../db/human-activity.ts';
import type { Db } from '../db/types.ts';
import type {
  ForgeEvent, GeneralComment, HumanInlineComment, HumanReview, RepoRef, RepoVisibility, WebhookReading, WriteAccess,
} from '../forge/types.ts';

const ref = { service: 'github' as const, owner: 'acme', repo: 'shop', number: 7 };
const clock = () => new Date('2026-03-01T12:30:00.000Z');
const NO_JOBS = {
  settingsFor: () => ({ primaryBranches: ['main'], scoreThreshold: 70, ignoredAuthors: [], baseBranches: [], newHead: null, inlineNotes: false, gate: GATE_OFF }),
  onQueued: () => {},
  dryRun: false,
  appId: '12345',
};

const inlineEvent = (over: Partial<HumanInlineComment> = {}, installation: string | null = '555'): ForgeEvent => ({
  kind: 'inline_comment', ref, installation, comment: {
    id: 'ic-1', author: 'quiet-member', authorIsBot: false, association: 'none', at: '2026-03-01T10:20:00.000Z',
    commit: 'aaa111', path: 'src/billing/tax.ts', side: 'RIGHT', line: 12, startLine: null, fileLevel: false, replyTo: null,
    body: 'the rounding is wrong here', ...over,
  },
});
const reviewEvent = (over: Partial<HumanReview> = {}): ForgeEvent => ({
  kind: 'review', ref, installation: '555', review: {
    id: 'r-1', author: 'quiet-member', authorIsBot: false, association: 'none', state: 'changes_requested',
    commit: 'aaa111', at: '2026-03-01T10:00:00.000Z', body: 'Not yet.', ...over,
  },
});
const commentEvent = (over: Partial<GeneralComment> = {}): ForgeEvent => ({
  kind: 'general_comment', ref, installation: '555', comment: {
    id: 'c-1', author: 'quiet-member', authorIsBot: false, association: 'none', at: '2026-03-01T10:30:00.000Z', body: '/review', ...over,
  },
});
function reading(event: ForgeEvent, visibility: RepoVisibility | undefined, delivery = 'd-1'): WebhookReading {
  const name = event.kind === 'review' ? 'pull_request_review' : event.kind === 'general_comment' ? 'issue_comment' : 'pull_request_review_comment';
  return { ok: true, delivery, name, action: 'created', event, ...(visibility === undefined ? {} : { visibility }) };
}

/** A WriteAccess that answers `answer` (or what it returns) and records each question. */
function asked(answer: boolean | (() => Promise<boolean>)) {
  const calls: Array<{ repo: RepoRef; login: string; installation: string }> = [];
  const writeAccess: WriteAccess = (repo, login, installation) => {
    calls.push({ repo: { owner: repo.owner, repo: repo.repo }, login, installation });
    return typeof answer === 'boolean' ? Promise.resolve(answer) : answer();
  };
  return { calls, writeAccess };
}

async function run(db: Db, r: WebhookReading, extra: { writeAccess?: WriteAccess; writeAccessWaitMs?: number } = {}, logs: Record<string, unknown>[] = []) {
  return receive({ db, reader: { read: () => r }, clock, log: (e) => logs.push(e), ...NO_JOBS, ...extra }, {}, Buffer.from(''));
}
async function associations(db: Db): Promise<Array<string | null>> {
  return (await listActivity(db, ref)).map((a) => a.association);
}

test('on a public repository, a person reported with no association who may write is stored as a collaborator, asked with the installation', async () => {
  const db = await testDb();
  try {
    const { calls, writeAccess } = asked(true);
    assert.deepEqual(await run(db, reading(inlineEvent(), 'public'), { writeAccess }), { status: 202, body: 'accepted' });
    assert.deepEqual(calls, [{ repo: { owner: 'acme', repo: 'shop' }, login: 'quiet-member', installation: '555' }]);
    assert.deepEqual(await associations(db), ['collaborator']);
  } finally { await db.close(); }
});

test('a review on an internal repository is asked about too', async () => {
  const db = await testDb();
  try {
    const { calls, writeAccess } = asked(true);
    await run(db, reading(reviewEvent(), 'internal'), { writeAccess });
    assert.equal(calls.length, 1);
    assert.deepEqual(await associations(db), ['collaborator']);
  } finally { await db.close(); }
});

test('a person who may not write keeps none', async () => {
  const db = await testDb();
  try {
    const { calls, writeAccess } = asked(false);
    await run(db, reading(inlineEvent(), 'public'), { writeAccess });
    assert.equal(calls.length, 1);
    assert.deepEqual(await associations(db), ['none']);
  } finally { await db.close(); }
});

test('nothing is asked of a private repository, a reading with no visibility, a bot, a person with an association, or an event with no installation', async () => {
  const cases: Array<[string, WebhookReading]> = [
    ['private', reading(inlineEvent(), 'private')],
    ['no visibility', reading(inlineEvent(), undefined)],
    ['bot', reading(inlineEvent({ author: 'tool[bot]', authorIsBot: true }), 'public')],
    ['member', reading(inlineEvent({ association: 'member' }), 'public')],
    ['no installation', reading(inlineEvent({}, null), 'public')],
  ];
  for (const [name, r] of cases) {
    const db = await testDb();
    try {
      const { calls, writeAccess } = asked(true);
      assert.deepEqual(await run(db, r, { writeAccess }), { status: 202, body: name === 'bot' ? 'ignored' : 'accepted' }, name);
      assert.equal(calls.length, 0, name);
    } finally { await db.close(); }
  }
});

test('without writeAccess nothing is asked, and the association is stored as reported', async () => {
  const db = await testDb();
  try {
    await run(db, reading(inlineEvent(), 'public'));
    assert.deepEqual(await associations(db), ['none']);
  } finally { await db.close(); }
});

test('a failure leaves none, is logged with its code only, and the delivery is still stored', async () => {
  const db = await testDb();
  try {
    const logs: Record<string, unknown>[] = [];
    const { writeAccess } = asked(() => Promise.reject(Object.assign(new Error('secret detail'), { code: 'github_403' })));
    assert.deepEqual(await run(db, reading(inlineEvent(), 'public'), { writeAccess }, logs), { status: 202, body: 'accepted' });
    assert.deepEqual(await associations(db), ['none']);
    assert.deepEqual(logs[0], { event: 'write_access', delivery: 'd-1', outcome: 'failed', error: 'Error', code: 'github_403' });
    assert.ok(!JSON.stringify(logs).includes('secret detail'));
  } finally { await db.close(); }
});

test('an answer past the wait leaves none, is logged as late, and the delivery is still stored', async () => {
  const db = await testDb();
  try {
    const logs: Record<string, unknown>[] = [];
    const { writeAccess } = asked(() => new Promise<boolean>(() => {}));
    assert.deepEqual(await run(db, reading(inlineEvent(), 'public'), { writeAccess, writeAccessWaitMs: 10 }, logs), { status: 202, body: 'accepted' });
    assert.deepEqual(await associations(db), ['none']);
    assert.deepEqual(logs[0], { event: 'write_access', delivery: 'd-1', outcome: 'late' });
  } finally { await db.close(); }
});

test('a command by a person who may write is stored with the association that lets it command', async () => {
  const db = await testDb();
  try {
    const { writeAccess } = asked(true);
    await run(db, reading(commentEvent(), 'public'), { writeAccess });
    assert.deepEqual(await db.query('select reason, association from visto_ai.jobs'), [{ reason: 'command', association: 'collaborator' }]);
  } finally { await db.close(); }
});
