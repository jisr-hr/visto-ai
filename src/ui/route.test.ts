import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { parseConfig, parseDocument, readYaml, serviceConfig } from '../config/load.ts';
import { settingsVersion } from '../db/settings.ts';
import { startSettings } from '../shell/settings.ts';
import { enqueueJob } from '../db/jobs.ts';
import { addRecords } from '../db/memory-records.ts';
import { savePullRequest } from '../db/pull-requests.ts';
import { recordRun } from '../db/review-runs.ts';
import { testDb } from '../db/testing.ts';
import type { Db } from '../db/types.ts';
import { insertAccount } from '../db/ui-accounts.ts';
import type { AccountRow, Role } from '../db/ui-accounts.ts';
import type { ForgeChecks, ForgeSignIn, PullRequestRef } from '../forge/types.ts';
import type { UiAnswer } from '../shell/http.ts';
import { createAccountChanges } from './accounts.ts';
import type { AccountChanges, Refusal } from './accounts.ts';
import { activity, reviews } from './api.ts';
import type { ApiDeps } from './api.ts';
import { createAuth } from './auth.ts';
import type { UiFile, UiFiles } from './files.ts';
import { createPasswordAuth } from './password-auth.ts';
import { hashPassword } from './passwords.ts';
import { createQualityCache } from './quality.ts';
import { createUiRoute, METHODS } from './route.ts';
import type { decisionsCsv } from './decisions-export.ts';
import { EXPORT_HEADER } from './decisions-export.ts';

const at = (seconds: number): string => new Date(Date.parse('2026-03-01T10:00:00.000Z') + seconds * 1000).toISOString();
const REF: PullRequestRef = { service: 'github', owner: 'acme', repo: 'shop', number: 7 };
const HEAD = 'a41c09e2b7d3f00dbabe0123456789abcdef0123';
const tokenOf = (id: string): string => createHash('sha256').update('csrf:' + id).digest('base64url');
const COST = { log2N: 4, r: 1, p: 1 };
const ORIGIN = 'https://visto.example.test';
const JSON_TYPE = 'application/json';
const PASSWORD = 'a long password of mine';
const OTHER = 'another long password';

// Call 17, written out here apart from the code.
const SECURITY = {
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; "
    + "manifest-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff', 'referrer-policy': 'same-origin', 'x-frame-options': 'DENY',
};
const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...SECURITY };
const PLAIN_HEADERS = { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...SECURITY };
const SESSION_CLEARED = '__Host-visto_session=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict';
const error = (status: number, code: string, extra: Record<string, string> = {}): UiAnswer =>
  ({ status, headers: { ...extra, ...JSON_HEADERS }, body: JSON.stringify({ error: code }) });

const INDEX: UiFile = { body: Buffer.from('<!doctype html><title>Visto AI</title>'), type: 'text/html; charset=utf-8' };
const FILES: UiFiles = new Map([['/ui/index.html', INDEX]]);

const PEM = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
const SETTINGS_ENV = {
  OPENROUTER_API_KEY: 'model-key-for-tests-only', WEBHOOK_SECRET: 'webhook-secret-for-tests-only', APP_PRIVATE_KEY: PEM,
  DATABASE_URL: 'postgres://visto:db-password-for-tests@db.example.test/visto',
};
const SETTINGS_YAML = `model:
  apiKey: { env: OPENROUTER_API_KEY }
  model: vendor/model-a
app:
  id: 12345
  privateKey: { env: APP_PRIVATE_KEY }
  webhookSecret: { env: WEBHOOK_SECRET }
database:
  url: { env: DATABASE_URL }
ui:
  publicUrl: https://visto.example.test
limits:
  spendPerDay: 50
repositories:
  defaults:
    score: { threshold: 70 }
`;

interface Sent { query?: string; cookie?: string; csrf?: string; body?: string; origin?: string; type?: string }
interface Harness {
  db: Db; api: ApiDeps; logs: Array<Record<string, unknown>>;
  /** Every statement the route's parts ran. */
  statements: string[];
  /** A statement holding `text` rejects with `error`. */
  failing: { text: string | null; error: Error };
  send(method: string, path: string, sent?: Sent): Promise<UiAnswer>;
  /** A start and the way back with code-1, the browser sending back what each step set; the session's cookie as a browser sends it. */
  signIn(): Promise<{ started: UiAnswer; back: UiAnswer; cookie: string }>;
}

/**
 * `github` false: a route with GitHub sign-in off, and auth given no sign-in. `changesOf`: the account changes the route is given, from the real ones.
 * `guests`: `ui.guests` on, for auth, the password sign-in and the route.
 */
async function harness(github = true, changesOf: (real: AccountChanges) => AccountChanges = (real) => real, withSettings = false, withInsight = false, open = false, guests = false, exportDecisions?: typeof decisionsCsv): Promise<Harness> {
  const real = await testDb();
  const logs: Array<Record<string, unknown>> = [];
  const statements: string[] = [];
  const failing: Harness['failing'] = { text: null, error: new Error('db_down') };
  const spy = (inner: Db): Db => ({
    query: (text, params) => {
      statements.push(text);
      if (failing.text !== null && text.includes(failing.text)) return Promise.reject(failing.error);
      return inner.query(text, params);
    },
    script: (sql) => inner.script(sql),
    close: () => inner.close(),
    transaction: (work) => inner.transaction((tx) => work(spy(tx))),
  });
  const db = spy(real);
  const signIn: ForgeSignIn = {
    authorizeUrl: (state, challenge) => `https://github.example.test/login/oauth/authorize?state=${state}&code_challenge=${challenge}`,
    signedIn: async (code) => {
      if (code === 'code-1') return { login: 'octo-lead', isBot: false };
      throw new Error('oauth_refused');
    },
    orgInstallation: async () => null,
  };
  const checks: Pick<ForgeChecks, 'isTeamMember'> = { isTeamMember: async () => false };
  const clock = (): Date => new Date(at(0));
  const log = (entry: Record<string, unknown>): void => { logs.push(entry); };
  const auth = createAuth({
    db, ui: { accounts: ['octo-lead'], teams: [], publicUrl: 'https://visto.example.test', ...(guests ? { guests: true as const } : {}) }, signIn: github ? signIn : null, checks, clock, log,
  });
  const api: ApiDeps = {
    db, clock, dryRun: true, reviewPlaces: 2, withdrawPlaces: 2, holds: () => true, paused: async () => null,
    pullRequestUrl: (ref) => `https://github.example.test/${ref.owner}/${ref.repo}/pull/${ref.number}`,
  };
  const settings = !withSettings ? undefined : await startSettings({
    db, file: readYaml(SETTINGS_YAML), check: (d) => serviceConfig(parseDocument(d, SETTINGS_ENV)), clock, log, uiOn: true,
  });
  logs.length = 0;
  const route = createUiRoute({
    auth, passwords: createPasswordAuth({ db, clock, log, cost: COST, ...(guests ? { guests: true as const } : {}) }), accounts: changesOf(createAccountChanges({ db, clock, log, cost: COST })), api, files: FILES,
    ui: { publicUrl: 'https://visto.example.test', github, ...(open ? { open: true as const } : {}), ...(guests ? { guests: true as const } : {}) }, log,
    ...(exportDecisions === undefined ? {} : { exportDecisions }),
    ...(!withInsight ? {} : {
      insight: {
        db, clock, inForce: () => parseConfig('model:\n  apiKey: { env: K }\n  model: vendor/model-a\n', { K: 'model-key-for-tests-only' }),
        started: { dryRun: true, learning: true, scorer: false, extensions: [], mcpServers: ['docs'] }, quality: createQualityCache({ clock, log }),
      },
    }),
    ...(settings === undefined ? {} : {
      settings: { db, clock, settings, log, access: { publicUrl: 'https://visto.example.test', github, accounts: ['octo-lead'], teams: [] } },
    }),
  });
  const send: Harness['send'] = (method, path, sent = {}) => route({
    method, path, query: sent.query ?? '', body: sent.body === undefined ? Buffer.alloc(0) : Buffer.from(sent.body),
    headers: {
      host: 'visto.example.test', ...(sent.cookie === undefined ? {} : { cookie: sent.cookie }), ...(sent.csrf === undefined ? {} : { 'x-visto-csrf': sent.csrf }),
      ...(sent.origin === undefined ? {} : { origin: sent.origin }), ...(sent.type === undefined ? {} : { 'content-type': sent.type }),
    },
  });
  return {
    db: real, api, logs, statements, failing, send,
    async signIn() {
      const started = await send('GET', '/api/auth/start');
      const state = new URL(String(started.headers.location)).searchParams.get('state') ?? '';
      const back = await send('GET', '/api/auth/callback', { query: `code=code-1&state=${state}`, cookie: String(started.headers['set-cookie']).split(';')[0] });
      const set = back.headers['set-cookie'];
      return { started, back, cookie: (Array.isArray(set) ? set[0] ?? '' : '').split(';')[0] ?? '' };
    },
  };
}

test('a person signs in, reads who they are, the activity and the reviews, and signs out', async () => {
  const h = await harness();
  await savePullRequest(h.db, {
    ref: REF, author: 'octo-dev', authorIsBot: false, baseBranch: 'main', headBranch: 'feature-branch', headSha: HEAD, draft: false,
    state: 'open', mergedAt: null, closedAt: null, mergeCommit: null, installation: '99', updatedAt: at(0), title: 'Cache the tax table per region',
  });
  await enqueueJob(h.db, {
    ref: REF, reason: 'opened', headSha: HEAD, runAt: at(0), now: at(0), delivery: null, replace: false,
    trigger: 'automatic', requestedBy: null, commentId: null, association: null, installation: '99',
  });
  await recordRun(h.db, {
    ref: REF, job: null, trigger: 'automatic', mode: 'full', dryRun: true, headSha: HEAD, baseSha: HEAD, baseBranch: 'main',
    outcome: 'ok', failureStage: null, failureCode: null, needsHuman: false, highestScore: 30, body: '', comments: [],
    result: { findings: [{ severity: 'major' }], verdict: { threshold: 70 } },
    usage: { calls: 1, inputTokens: 10, outputTokens: 5, cachedTokens: 0, cost: 0.084 }, startedAt: at(-700), finishedAt: at(-659),
  });

  const { started, back, cookie } = await h.signIn();
  assert.equal(started.status, 302);
  assert.match(String(started.headers.location), /^https:\/\/github\.example\.test\/login\/oauth\/authorize\?state=[A-Za-z0-9_-]{43}&/);
  assert.deepEqual([back.status, back.headers.location], [302, '/ui/']);
  const id = /^__Host-visto_session=([A-Za-z0-9_-]{43})$/.exec(cookie)?.[1] ?? '';
  assert.notEqual(id, '');

  const who = await h.send('GET', '/api/me', { cookie });
  assert.deepEqual({ ...who, body: JSON.parse(String(who.body)) }, {
    status: 200, headers: JSON_HEADERS,
    body: { name: 'octo-lead', kind: 'github', role: 'viewer', csrf: tokenOf(id), mode: 'dry_run', repositories: ['acme/shop'] },
  });

  const now = await h.send('GET', '/api/activity', { cookie });
  assert.deepEqual([now.status, now.headers], [200, JSON_HEADERS]);
  const expected = await activity(h.api);
  assert.equal(expected.jobs.length, 1);
  assert.deepEqual(JSON.parse(String(now.body)), expected);

  const recent = await h.send('GET', '/api/reviews', { cookie });
  assert.deepEqual([recent.status, recent.headers], [200, JSON_HEADERS]);
  const listed = await reviews(h.api, new URLSearchParams(''));
  assert.equal(listed === 'bad_request' ? 0 : listed.reviews.length, 1);
  assert.deepEqual(JSON.parse(String(recent.body)), listed);
  const filtered = await h.send('GET', '/api/reviews', { cookie, query: 'repo=Acme%2FShop&outcome=&q=%237' });
  assert.deepEqual(JSON.parse(String(filtered.body)), listed);
  assert.deepEqual(await h.send('GET', '/api/reviews', { cookie, query: 'outcome=nope' }), error(400, 'bad_request'));

  assert.deepEqual(await h.send('POST', '/api/auth/signout', { cookie }), error(403, 'csrf'));
  assert.deepEqual(await h.send('POST', '/api/auth/signout', { cookie, csrf: tokenOf('Z'.repeat(43)) }), error(403, 'csrf'));
  assert.equal((await h.send('GET', '/api/me', { cookie })).status, 200);
  assert.deepEqual(await h.send('POST', '/api/auth/signout', { cookie, csrf: tokenOf(id) }), {
    status: 204, headers: { 'set-cookie': SESSION_CLEARED, 'cache-control': 'no-store', ...SECURITY }, body: '',
  });
  assert.deepEqual(await h.send('GET', '/api/me', { cookie }), error(401, 'signed_out'));
  await h.db.close();
});

test('without a session every read is signed_out, and the sign-in routes are open', async () => {
  const h = await harness();
  const cookies = [undefined, `__Host-visto_session=${'Z'.repeat(43)}`, '__Host-visto_session=short', 'other=1'];
  for (const path of ['/api/me', '/api/activity', '/api/reviews']) {
    for (const cookie of cookies) {
      assert.deepEqual(await h.send('GET', path, cookie === undefined ? {} : { cookie }), error(401, 'signed_out'), `${path} ${String(cookie)}`);
    }
  }
  // Signing out needs a session first, whatever token is sent.
  assert.deepEqual(await h.send('POST', '/api/auth/signout', { csrf: tokenOf('Z'.repeat(43)) }), error(401, 'signed_out'));
  assert.deepEqual(await h.send('GET', '/api/reviews', { query: 'outcome=nope' }), error(401, 'signed_out'));

  const started = await h.send('GET', '/api/auth/start');
  assert.equal(started.status, 302);
  assert.match(String(started.headers.location), /^https:\/\/github\.example\.test\/login\/oauth\/authorize\?/);
  const back = await h.send('GET', '/api/auth/callback', { query: 'code=code-1&state=x' });
  assert.deepEqual([back.status, back.headers.location], [302, '/ui/signin?error=state']);

  // A path the API does not know, or a known one with another method, reads nothing.
  h.statements.length = 0;
  for (const path of ['/api/nope', '/api', '/api/', '/api/me/', '/api/auth', '/api/ME', '/api/reviews/x9']) {
    assert.deepEqual(await h.send('GET', path), error(404, 'not_found'), path);
  }
  for (const [method, path, allow] of [
    ['POST', '/api/me', 'GET'], ['PUT', '/api/activity', 'GET'], ['DELETE', '/api/reviews', 'GET'], ['HEAD', '/api/me', 'GET'],
    ['POST', '/api/auth/start', 'GET'], ['POST', '/api/auth/callback', 'GET'], ['GET', '/api/auth/signout', 'POST'], ['get', '/api/me', 'GET'],
  ] as const) {
    assert.deepEqual(await h.send(method, path, { cookie: `__Host-visto_session=${'Z'.repeat(43)}` }), error(405, 'method_not_allowed', { allow }), `${method} ${path}`);
  }
  assert.deepEqual(h.statements, []);

  // The files are open too: '/' goes to /ui/, and /ui/... is answered from them.
  assert.deepEqual(await h.send('GET', '/'), { status: 302, headers: { location: '/ui/', 'cache-control': 'no-store', ...SECURITY }, body: '' });
  assert.deepEqual(await h.send('POST', '/'), { status: 405, headers: { ...PLAIN_HEADERS, allow: 'GET' }, body: 'method_not_allowed' });
  assert.deepEqual(await h.send('GET', '/ui'), { status: 302, headers: { location: '/ui/', 'cache-control': 'no-store', ...SECURITY }, body: '' });
  for (const path of ['/ui/', '/ui/activity']) {
    assert.deepEqual(await h.send('GET', path), { status: 200, headers: { 'content-type': INDEX.type, 'cache-control': 'no-store', ...SECURITY }, body: INDEX.body }, path);
  }
  assert.deepEqual(h.statements, []);
  await h.db.close();
});

test('a handler that fails is internal_error, logged with its route and short code only', async () => {
  const h = await harness();
  const { cookie } = await h.signIn();
  const id = /^__Host-visto_session=(.*)$/.exec(cookie)?.[1] ?? '';
  const before = h.logs.length;
  for (const [method, path, text] of [
    ['GET', '/api/me', "select distinct owner || '/' || repo"],
    ['GET', '/api/activity', 'from visto_ai.jobs j'],
    ['GET', '/api/reviews', 'from visto_ai.review_runs r'],
    ['POST', '/api/auth/signout', 'delete from visto_ai.ui_sessions where id_hash'],
  ] as const) {
    h.failing.text = text;
    assert.deepEqual(await h.send(method, path, { cookie, csrf: tokenOf(id) }), error(500, 'internal_error'), path);
  }
  // A failure whose text is no short code is logged as internal_error, and its text is nowhere.
  h.failing.error = new Error('connect failed for postgres://u:p@db.example.test/d');
  h.failing.text = 'from visto_ai.jobs j';
  assert.deepEqual(await h.send('GET', '/api/activity', { cookie }), error(500, 'internal_error'));
  assert.deepEqual(h.logs.slice(before), [
    { event: 'ui_failed', route: 'me', reason: 'db_down' },
    { event: 'ui_failed', route: 'activity', reason: 'db_down' },
    { event: 'ui_failed', route: 'reviews', reason: 'db_down' },
    { event: 'ui_failed', route: 'signout', reason: 'db_down' },
    { event: 'ui_failed', route: 'activity', reason: 'internal_error' },
  ]);
  // The session the failed sign-out left still reads.
  h.failing.text = null;
  assert.equal((await h.send('GET', '/api/me', { cookie })).status, 200);
  await h.db.close();
});

test('a session read that rejects is internal_error, not a sign-out, logged once with its route and no text of the error', async () => {
  const h = await harness();
  const { cookie } = await h.signIn();
  const before = h.logs.length;
  h.failing.error = new Error('connect failed for postgres://u:p@db.example.test/d');
  h.failing.text = 'select s.via, s.last_used_at';
  assert.deepEqual(await h.send('GET', '/api/me', { cookie }), error(500, 'internal_error'));
  assert.deepEqual(h.logs.slice(before), [{ event: 'ui_failed', route: 'me', reason: 'internal_error' }]);
  assert.ok(!JSON.stringify(h.logs).includes('postgres'));
  h.failing.text = null;
  assert.equal((await h.send('GET', '/api/me', { cookie })).status, 200);
  await h.db.close();
});

test('a path the table of methods knows but no case answers is not found, and reads nothing, even signed in', async () => {
  const h = await harness();
  const { cookie } = await h.signIn();
  const id = /^__Host-visto_session=(.*)$/.exec(cookie)?.[1] ?? '';
  // The table as a later change might leave it: a path written there, its case forgotten.
  const methods = METHODS as Map<string, string>;
  methods.set('/api/later', 'GET');
  try {
    h.statements.length = 0;
    assert.deepEqual(await h.send('GET', '/api/later', { cookie, csrf: tokenOf(id) }), error(404, 'not_found'));
    assert.deepEqual(h.statements, []);
  } finally {
    methods.delete('/api/later');
  }
  assert.deepEqual([...METHODS.keys()].includes('/api/later'), false);
  await h.db.close();
});

// -- password sign-in, the accounts and the roles (the password design 4.3 and 4.5) ------------------------------------

const NO_CONTENT: UiAnswer = { status: 204, headers: { 'cache-control': 'no-store', ...SECURITY }, body: '' };
const ONE_TIME = 'k7m2q9xh4wz8r3bt6pn5';
const ONE_TIME_SHAPE = /^[23456789abcdefghjkmnpqrstuvwxyz]{20}$/;
const SESSION_ID_OF = /^__Host-visto_session=([A-Za-z0-9_-]{43})$/;

/** A password account made by statements, an hour before the clock: its password chosen (PASSWORD), or a one-time password until `until`. */
async function account(h: Harness, name: string, role: Role, oneTime?: { password: string; until: string }): Promise<AccountRow> {
  const made = await insertAccount(h.db, {
    kind: 'password', name, role, passwordHash: await hashPassword(oneTime?.password ?? PASSWORD, COST), oneTimeUntil: oneTime?.until ?? null,
    at: at(-3600), by: 'command', byName: null, signedInAt: null,
  });
  assert.notEqual(made, null);
  return made!;
}

/** A GitHub account made by statements, as its first sign-in half an hour before the clock makes it. */
async function githubRow(h: Harness, login: string): Promise<AccountRow> {
  const made = await insertAccount(h.db, {
    kind: 'github', name: login, role: 'viewer', passwordHash: null, oneTimeUntil: null, at: at(-1800), by: 'sign_in', byName: null, signedInAt: at(-1800),
  });
  assert.notEqual(made, null);
  return made!;
}

/** The cookie an answer sets, as a browser sends it back, and the session id in it ('' for none). */
function cookieOf(answer: UiAnswer): { cookie: string; id: string } {
  const set = answer.headers['set-cookie'];
  const cookie = String((Array.isArray(set) ? set[0] : set) ?? '').split(';')[0] ?? '';
  return { cookie, id: SESSION_ID_OF.exec(cookie)?.[1] ?? '' };
}

/** A password sign-in from the UI's own page: its answer, and the cookie it set. */
async function passwordSignIn(h: Harness, name: string, password = PASSWORD): Promise<{ answer: UiAnswer; cookie: string; id: string }> {
  const answer = await h.send('POST', '/api/auth/password', { origin: ORIGIN, type: JSON_TYPE, body: JSON.stringify({ name, password }) });
  return { answer, ...cookieOf(answer) };
}

test('a password account signs in, reads who it is with its role, and an admin reads the accounts', async () => {
  const h = await harness();
  const admin = await account(h, 'octo-admin', 'admin');
  const lead = await githubRow(h, 'octo-lead');
  const { answer, cookie, id } = await passwordSignIn(h, 'octo-admin');
  assert.notEqual(id, '');
  assert.deepEqual(answer, {
    status: 200, headers: { 'set-cookie': `__Host-visto_session=${id}; Path=/; Max-Age=43200; HttpOnly; Secure; SameSite=Strict`, ...JSON_HEADERS },
    body: JSON.stringify({ next: 'signed_in' }),
  });

  const who = await h.send('GET', '/api/me', { cookie });
  assert.deepEqual({ ...who, body: JSON.parse(String(who.body)) }, {
    status: 200, headers: JSON_HEADERS,
    body: { name: 'octo-admin', kind: 'password', role: 'admin', csrf: tokenOf(id), mode: 'dry_run', repositories: [] },
  });

  const listed = await h.send('GET', '/api/accounts', { cookie });
  assert.deepEqual([listed.status, listed.headers], [200, JSON_HEADERS]);
  assert.deepEqual(JSON.parse(String(listed.body)), {
    now: at(0), accounts: [
      { id: admin.id, kind: 'password', name: 'octo-admin', role: 'admin', password: 'set', waitsUntil: null, madeAt: at(-3600),
        madeBy: { kind: 'command', name: null }, lastSignInAt: at(0), you: true },
      { id: lead.id, kind: 'github', name: 'octo-lead', role: 'viewer', password: null, waitsUntil: null, madeAt: at(-1800),
        madeBy: { kind: 'sign_in', name: null }, lastSignInAt: at(-1800), you: false },
    ],
  });
  assert.ok(!String(listed.body).includes('scrypt$'));

  // A right one-time password asks for a password and sets no cookie; the first password then signs in.
  await account(h, 'octo-new', 'viewer', { password: ONE_TIME, until: at(3600) });
  const asked = await passwordSignIn(h, 'octo-new', ONE_TIME);
  assert.deepEqual(asked.answer, { status: 200, headers: JSON_HEADERS, body: JSON.stringify({ next: 'choose_password' }) });
  const chosen = await h.send('POST', '/api/auth/first-password', {
    origin: ORIGIN, type: JSON_TYPE, body: JSON.stringify({ name: 'octo-new', oneTimePassword: ONE_TIME, password: OTHER }),
  });
  const after = cookieOf(chosen);
  assert.notEqual(after.id, '');
  assert.deepEqual([chosen.status, chosen.body], [200, JSON.stringify({ next: 'signed_in' })]);
  const now = JSON.parse(String((await h.send('GET', '/api/me', { cookie: after.cookie })).body)) as Record<string, unknown>;
  assert.deepEqual([now.name, now.kind, now.role], ['octo-new', 'password', 'viewer']);
  assert.equal((await passwordSignIn(h, 'octo-new', OTHER)).answer.status, 200);
  await h.db.close();
});

test('a viewer is refused every admin route as forbidden, whatever it sends, and a change without the token is csrf first', async () => {
  const h = await harness();
  const admin = await account(h, 'octo-admin', 'admin');
  const viewer = await account(h, 'octo-viewer', 'viewer');
  const { cookie, id } = await passwordSignIn(h, 'octo-viewer');
  const csrf = tokenOf(id);
  const changes: Array<[string, Record<string, unknown>]> = [
    ['/api/accounts/new', { name: 'octo-new', role: 'admin' }], ['/api/accounts/role', { id: viewer.id, role: 'admin' }],
    ['/api/accounts/reset', { id: admin.id }], ['/api/accounts/remove', { id: admin.id }],
  ];
  h.statements.length = 0;
  let requests = 0;
  const send = (method: string, path: string, sent: Sent): Promise<UiAnswer> => { requests += 1; return h.send(method, path, sent); };
  assert.deepEqual(await send('GET', '/api/accounts', { cookie }), error(403, 'forbidden'));
  for (const [path, body] of changes) {
    const good = JSON.stringify(body);
    assert.deepEqual(await send('POST', path, { cookie, csrf, type: JSON_TYPE, body: good }), error(403, 'forbidden'), path);
    assert.deepEqual(await send('POST', path, { cookie, type: JSON_TYPE, body: good }), error(403, 'csrf'), path);
    assert.deepEqual(await send('POST', path, { cookie, csrf: tokenOf('Z'.repeat(43)), type: JSON_TYPE, body: good }), error(403, 'csrf'), path);
    // The role before the body.
    assert.deepEqual(await send('POST', path, { cookie, csrf, type: 'text/plain', body: 'x' }), error(403, 'forbidden'), path);
    assert.deepEqual(await send('POST', path, { cookie, csrf, type: JSON_TYPE, body: '[]' }), error(403, 'forbidden'), path);
  }
  // No statement on the accounts but the session read, once a request.
  const read = h.statements.filter((text) => text.includes('ui_accounts'));
  assert.equal(read.length, requests);
  assert.ok(read.every((text) => text.includes('from visto_ai.ui_sessions s join visto_ai.ui_accounts a on a.id = s.account_id')));
  // Without a session, each is signed_out first.
  assert.deepEqual(await h.send('GET', '/api/accounts'), error(401, 'signed_out'));
  for (const [path, body] of changes) {
    assert.deepEqual(await h.send('POST', path, { csrf, type: JSON_TYPE, body: JSON.stringify(body) }), error(401, 'signed_out'), path);
  }
  assert.deepEqual(await h.db.query('select name, role from visto_ai.ui_accounts order by name'), [
    { name: 'octo-admin', role: 'admin' }, { name: 'octo-viewer', role: 'viewer' },
  ]);
  await h.db.close();
});

test('the password sign-in and the first password need the public origin and JSON, and say so before reading anything', async () => {
  const h = await harness();
  await account(h, 'octo-admin', 'admin');
  const bodies: Array<[string, string]> = [
    ['/api/auth/password', JSON.stringify({ name: 'octo-admin', password: PASSWORD })],
    ['/api/auth/first-password', JSON.stringify({ name: 'octo-admin', oneTimePassword: PASSWORD, password: OTHER })],
  ];
  h.statements.length = 0;
  const before = h.logs.length;
  for (const [path, good] of bodies) {
    for (const origin of [undefined, 'https://other.example.test', 'https://visto.example.test/', 'null', 'http://visto.example.test', 'HTTPS://VISTO.EXAMPLE.TEST']) {
      const sent: Sent = { type: JSON_TYPE, body: good, ...(origin === undefined ? {} : { origin }) };
      assert.deepEqual(await h.send('POST', path, sent), error(403, 'origin'), `${path} ${String(origin)}`);
    }
    // The origin before the type: a form posted from another site is refused as such.
    assert.deepEqual(await h.send('POST', path, { origin: 'https://other.example.test', type: 'application/x-www-form-urlencoded', body: 'a=1' }), error(403, 'origin'), path);
    for (const type of ['text/plain', 'application/x-www-form-urlencoded', undefined, 'text/json', 'application/jsonp', 'application/json-patch+json']) {
      const sent: Sent = { origin: ORIGIN, body: good, ...(type === undefined ? {} : { type }) };
      assert.deepEqual(await h.send('POST', path, sent), error(415, 'not_json'), `${path} ${String(type)}`);
    }
    for (const body of ['[]', 'null', '7', '{', '', '"text"', '[{"name":"octo-admin"}]']) {
      assert.deepEqual(await h.send('POST', path, { origin: ORIGIN, type: JSON_TYPE, body }), error(400, 'bad_request'), `${path} ${body}`);
    }
  }
  assert.deepEqual(h.statements, []);
  // (as built, the fix wave) Each refusal is logged as a password sign-in refused as bad_request, its code the reason.
  const line = (reason: string): Record<string, unknown> => ({ event: 'ui_signin', way: 'password', outcome: 'bad_request', reason });
  assert.deepEqual(h.logs.slice(before), bodies.flatMap(() => [
    ...Array.from({ length: 7 }, () => line('origin')), ...Array.from({ length: 6 }, () => line('not_json')), ...Array.from({ length: 7 }, () => line('bad_request')),
  ]));

  // With a charset, and in capitals, the body is read.
  const read = await h.send('POST', '/api/auth/password', { origin: ORIGIN, type: 'application/json; charset=utf-8', body: bodies[0]![1] });
  assert.deepEqual([read.status, read.body], [200, JSON.stringify({ next: 'signed_in' })]);
  const capitals = await h.send('POST', '/api/auth/first-password', { origin: ORIGIN, type: 'Application/JSON', body: bodies[1]![1] });
  assert.deepEqual(capitals, error(409, 'already_chosen'));
  assert.notDeepEqual(h.statements, []);
  await h.db.close();
});

test("the open routes log each refusal of their own as a sign-in refused as bad_request, its code the reason and no name, and no other route's does", async () => {
  const h = await harness();
  await account(h, 'octo-admin', 'admin');
  const named = JSON.stringify({ name: 'octo-admin', password: PASSWORD });
  const line = (reason: string): Record<string, unknown> => ({ event: 'ui_signin', way: 'password', outcome: 'bad_request', reason });
  for (const path of ['/api/auth/password', '/api/auth/first-password']) {
    for (const [sent, status, code] of [
      [{ origin: 'https://other.example.test', type: JSON_TYPE, body: named }, 403, 'origin'],
      [{ type: JSON_TYPE, body: named }, 403, 'origin'],
      [{ origin: ORIGIN, type: 'text/plain', body: named }, 415, 'not_json'],
      [{ origin: ORIGIN, type: JSON_TYPE, body: `[${named}]` }, 400, 'bad_request'],
    ] as Array<[Sent, number, string]>) {
      const mark = h.logs.length;
      assert.deepEqual(await h.send('POST', path, sent), error(status, code), `${path} ${code}`);
      assert.deepEqual(h.logs.slice(mark), [line(code)], `${path} ${code}`);
    }
  }
  // The same refusals of a route behind a session are no sign-in, and log nothing.
  const a = await passwordSignIn(h, 'octo-admin');
  const mark = h.logs.length;
  assert.deepEqual(await h.send('POST', '/api/me/password', { cookie: a.cookie, csrf: tokenOf(a.id), type: 'text/plain', body: '{}' }), error(415, 'not_json'));
  assert.deepEqual(await h.send('POST', '/api/accounts/new', { cookie: a.cookie, csrf: tokenOf(a.id), type: JSON_TYPE, body: '[]' }), error(400, 'bad_request'));
  assert.deepEqual(h.logs.slice(mark), []);
  assert.ok(!JSON.stringify(h.logs).includes('octo'));
  await h.db.close();
});

test("the work's own refusals reach each account route with their status and code", async () => {
  const given: { refusal: Refusal } = { refusal: 'full' };
  const h = await harness(true, (real) => ({
    ...real, make: async () => given.refusal, setRole: async () => given.refusal, reset: async () => given.refusal, remove: async () => given.refusal,
  }));
  await account(h, 'octo-admin', 'admin');
  const target = await account(h, 'octo-viewer', 'viewer');
  const a = await passwordSignIn(h, 'octo-admin');
  const routes: Array<[string, unknown]> = [
    ['/api/accounts/new', { name: 'octo-new', role: 'viewer' }], ['/api/accounts/role', { id: target.id, role: 'admin' }],
    ['/api/accounts/reset', { id: target.id }], ['/api/accounts/remove', { id: target.id }],
  ];
  for (const [refusal, status] of [['full', 409], ['signed_out', 401], ['forbidden', 403]] as const) {
    given.refusal = refusal;
    for (const [path, body] of routes) {
      assert.deepEqual(await h.send('POST', path, { cookie: a.cookie, csrf: tokenOf(a.id), type: JSON_TYPE, body: JSON.stringify(body) }),
        error(status, refusal), `${refusal} ${path}`);
    }
  }
  await h.db.close();
});

test("a change made through a route is recorded as made by the session's account, of either kind", async () => {
  const h = await harness();
  await account(h, 'octo-admin', 'admin');
  const viewer = await account(h, 'octo-viewer', 'viewer');
  const other = await account(h, 'octo-new', 'viewer');
  const post = (cookie: string, id: string, path: string, body: unknown): Promise<UiAnswer> =>
    h.send('POST', path, { cookie, csrf: tokenOf(id), type: JSON_TYPE, body: JSON.stringify(body) });
  const a = await passwordSignIn(h, 'octo-admin');
  assert.equal((await post(a.cookie, a.id, '/api/accounts/role', { id: viewer.id, role: 'admin' })).status, 200);
  assert.deepEqual(await post(a.cookie, a.id, '/api/accounts/remove', { id: other.id }), NO_CONTENT);
  // octo-lead's row is made at its first sign-in, then made an admin by a statement.
  const { cookie } = await h.signIn();
  const g = SESSION_ID_OF.exec(cookie)?.[1] ?? '';
  await h.db.query("update visto_ai.ui_accounts set role = 'admin' where kind = 'github' and name = 'octo-lead'");
  assert.equal((await post(cookie, g, '/api/accounts/role', { id: viewer.id, role: 'viewer' })).status, 200);
  assert.deepEqual(await h.db.query('select by_kind, by_name, change, account_kind, account_name, role from visto_ai.ui_account_changes order by id'), [
    { by_kind: 'password', by_name: 'octo-admin', change: 'role', account_kind: 'password', account_name: 'octo-viewer', role: 'admin' },
    { by_kind: 'password', by_name: 'octo-admin', change: 'removed', account_kind: 'password', account_name: 'octo-new', role: null },
    { by_kind: 'sign_in', by_name: null, change: 'made', account_kind: 'github', account_name: 'octo-lead', role: 'viewer' },
    { by_kind: 'github', by_name: 'octo-lead', change: 'role', account_kind: 'password', account_name: 'octo-viewer', role: 'viewer' },
  ]);
  await h.db.close();
});

test('a role changed takes effect at the next request of the session it was changed for', async () => {
  const h = await harness();
  await account(h, 'octo-admin', 'admin');
  const viewer = await account(h, 'octo-viewer', 'viewer');
  const a = await passwordSignIn(h, 'octo-admin');
  const v = await passwordSignIn(h, 'octo-viewer');
  const change = (path: string, body: Record<string, unknown>): Promise<UiAnswer> =>
    h.send('POST', path, { cookie: a.cookie, csrf: tokenOf(a.id), type: JSON_TYPE, body: JSON.stringify(body) });
  const roleOf = async (): Promise<unknown> => (JSON.parse(String((await h.send('GET', '/api/me', { cookie: v.cookie })).body)) as Record<string, unknown>).role;

  assert.deepEqual(await h.send('GET', '/api/accounts', { cookie: v.cookie }), error(403, 'forbidden'));
  const made = await change('/api/accounts/role', { id: viewer.id, role: 'admin' });
  assert.deepEqual({ ...made, body: JSON.parse(String(made.body)) }, {
    status: 200, headers: JSON_HEADERS,
    body: { account: {
      id: viewer.id, kind: 'password', name: 'octo-viewer', role: 'admin', password: 'set', waitsUntil: null, madeAt: at(-3600),
      madeBy: { kind: 'command', name: null }, lastSignInAt: at(0), you: false,
    } },
  });
  assert.equal(await roleOf(), 'admin');
  assert.equal((await h.send('GET', '/api/accounts', { cookie: v.cookie })).status, 200);

  assert.equal((await change('/api/accounts/role', { id: viewer.id, role: 'viewer' })).status, 200);
  assert.deepEqual(await h.send('GET', '/api/accounts', { cookie: v.cookie }), error(403, 'forbidden'));
  assert.equal(await roleOf(), 'viewer');

  assert.deepEqual(await change('/api/accounts/remove', { id: viewer.id }), NO_CONTENT);
  assert.deepEqual(await h.send('GET', '/api/accounts', { cookie: v.cookie }), error(401, 'signed_out'));
  assert.deepEqual(await h.send('GET', '/api/me', { cookie: v.cookie }), error(401, 'signed_out'));
  assert.equal((await h.send('GET', '/api/accounts', { cookie: a.cookie })).status, 200);
  await h.db.close();
});

test('with GitHub sign-in off the ways say so, and the start and the way back are not found', async () => {
  const off = await harness(false);
  await account(off, 'octo-admin', 'admin');
  off.statements.length = 0;
  assert.deepEqual(await off.send('GET', '/api/auth/ways'), { status: 200, headers: JSON_HEADERS, body: JSON.stringify({ github: false }) });
  assert.deepEqual(await off.send('GET', '/api/auth/start'), error(404, 'not_found'));
  assert.deepEqual(await off.send('GET', '/api/auth/callback', { query: 'code=code-1&state=x' }), error(404, 'not_found'));
  assert.deepEqual(await off.send('POST', '/api/auth/ways'), error(405, 'method_not_allowed', { allow: 'GET' }));
  assert.deepEqual(off.statements, []);
  assert.deepEqual(off.logs, []);
  // Password sign-in is there all the same.
  assert.equal((await passwordSignIn(off, 'octo-admin')).answer.status, 200);
  await off.db.close();

  const on = await harness();
  assert.deepEqual(await on.send('GET', '/api/auth/ways'), { status: 200, headers: JSON_HEADERS, body: JSON.stringify({ github: true }) });
  assert.equal((await on.send('GET', '/api/auth/start')).status, 302);
  await on.db.close();
});

test('the start keeps the person signed in only for remember=1, and a password sign-in only for remember: true', async () => {
  const h = await harness();
  const stateOf = async (query: string | undefined): Promise<string> => {
    const started = await h.send('GET', '/api/auth/start', query === undefined ? {} : { query });
    assert.equal(started.status, 302, String(query));
    return String(started.headers['set-cookie']).split(';')[0]!.replace(/^__Host-visto_oauth=/, '');
  };
  assert.match(await stateOf('remember=1'), /^[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}\.remember$/);
  for (const query of [undefined, 'remember=0', 'remember=true', 'remember=', 'keep=1']) {
    assert.match(await stateOf(query), /^[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/, String(query));
  }

  await account(h, 'octo-admin', 'admin');
  const maxAge = async (remember: unknown): Promise<string | undefined> => {
    const body = JSON.stringify(remember === undefined ? { name: 'octo-admin', password: PASSWORD } : { name: 'octo-admin', password: PASSWORD, remember });
    const answer = await h.send('POST', '/api/auth/password', { origin: ORIGIN, type: JSON_TYPE, body });
    return /Max-Age=(\d+)/.exec(String(answer.headers['set-cookie'] ?? ''))?.[1];
  };
  assert.deepEqual([await maxAge(true), await maxAge(false), await maxAge(undefined)], ['2592000', '43200', '43200']);
  await h.db.close();
});

test('with sign-in open to anyone the ways say so, for the page to put GitHub first', async () => {
  const open = await harness(true, undefined, false, false, true);
  assert.deepEqual(await open.send('GET', '/api/auth/ways'), { status: 200, headers: JSON_HEADERS, body: JSON.stringify({ github: true, open: true }) });
  assert.equal((await open.send('GET', '/api/auth/start')).status, 302);
  await open.db.close();
  // Open without GitHub sign-in is no way in: the ways do not say open.
  const closed = await harness(false, undefined, false, false, true);
  assert.deepEqual(await closed.send('GET', '/api/auth/ways'), { status: 200, headers: JSON_HEADERS, body: JSON.stringify({ github: false }) });
  await closed.db.close();
});

test('each account route answers each refusal with its status and code', async () => {
  const h = await harness();
  const admin = await account(h, 'octo-admin', 'admin');
  const lead = await githubRow(h, 'octo-lead');
  const a = await passwordSignIn(h, 'octo-admin');
  const csrf = tokenOf(a.id);
  const post = (path: string, body: unknown, cookie = a.cookie, token = csrf): Promise<UiAnswer> =>
    h.send('POST', path, { cookie, csrf: token, type: JSON_TYPE, body: JSON.stringify(body) });

  assert.deepEqual(await post('/api/accounts/new', { name: 'Octo', role: 'viewer' }), error(400, 'bad_name'));
  const made = await post('/api/accounts/new', { name: 'octo-new', role: 'viewer' });
  const madeBody = JSON.parse(String(made.body)) as { account: { id: number }; oneTimePassword: string; expiresAt: string };
  assert.match(madeBody.oneTimePassword, ONE_TIME_SHAPE);
  assert.deepEqual({ ...made, body: madeBody }, {
    status: 201, headers: JSON_HEADERS,
    body: {
      account: {
        id: madeBody.account.id, kind: 'password', name: 'octo-new', role: 'viewer', password: 'one_time', waitsUntil: null, madeAt: at(0),
        madeBy: { kind: 'password', name: 'octo-admin' }, lastSignInAt: null, you: false,
      },
      oneTimePassword: madeBody.oneTimePassword, expiresAt: at(72 * 3600),
    },
  });
  const made2 = madeBody.account.id;
  assert.deepEqual(await post('/api/accounts/new', { name: 'octo-new', role: 'admin' }), error(409, 'name_taken'));
  assert.deepEqual(await post('/api/accounts/role', { id: 9999, role: 'admin' }), error(404, 'not_found'));
  assert.deepEqual(await post('/api/accounts/role', { id: 2147483647, role: 'admin' }), error(404, 'not_found'));

  // Bodies that are not of the route's shape.
  for (const [path, body] of [
    ['/api/accounts/role', { id: 'x', role: 'admin' }], ['/api/accounts/role', { id: 0, role: 'admin' }], ['/api/accounts/role', { id: -1, role: 'admin' }],
    ['/api/accounts/role', { id: 2147483648, role: 'admin' }], ['/api/accounts/role', { id: 1.5, role: 'admin' }], ['/api/accounts/role', { id: made2, role: 'owner' }],
    ['/api/accounts/role', { id: made2 }], ['/api/accounts/role', { id: made2, role: 'admin', name: 'octo-new' }], ['/api/accounts/role', { id: made2, role: null }],
    ['/api/accounts/new', { name: 'x'.repeat(201), role: 'viewer' }], ['/api/accounts/new', { name: 7, role: 'viewer' }], ['/api/accounts/new', { name: 'octo-dev' }],
    ['/api/accounts/new', { name: 'octo-dev', role: 'viewer', id: 3 }], ['/api/accounts/new', { name: 'octo-dev', role: 'Admin' }], ['/api/accounts/new', {}],
    ['/api/accounts/reset', { id: String(made2) }], ['/api/accounts/reset', {}], ['/api/accounts/reset', { id: made2, role: 'viewer' }],
    ['/api/accounts/remove', { id: [made2] }], ['/api/accounts/remove', { id: made2, name: 'octo-new' }], ['/api/accounts/remove', { id: true }],
  ] as Array<[string, unknown]>) {
    assert.deepEqual(await post(path, body), error(400, 'bad_request'), `${path} ${JSON.stringify(body)}`);
  }
  // A name of 200 characters is of the shape, and refused by the rule of a name.
  assert.deepEqual(await post('/api/accounts/new', { name: 'x'.repeat(200), role: 'viewer' }), error(400, 'bad_name'));
  assert.deepEqual(await post('/api/accounts/new', { name: 'octo-dev', role: 'viewer' }, a.cookie, 'wrong'), error(403, 'csrf'));
  assert.deepEqual(await h.send('POST', '/api/accounts/new', { cookie: a.cookie, csrf, type: 'text/plain', body: '{"name":"octo-dev","role":"viewer"}' }), error(415, 'not_json'));

  assert.deepEqual(await post('/api/accounts/role', { id: admin.id, role: 'viewer' }), error(409, 'last_admin'));
  assert.deepEqual(await post('/api/accounts/remove', { id: admin.id }), error(409, 'last_admin'));
  assert.deepEqual(await post('/api/accounts/reset', { id: lead.id }), error(409, 'github_account'));
  assert.deepEqual(await post('/api/accounts/reset', { id: admin.id }), error(409, 'own_account'));
  assert.deepEqual(await post('/api/accounts/reset', { id: 9999 }), error(404, 'not_found'));
  const reset = await post('/api/accounts/reset', { id: made2 });
  const resetBody = JSON.parse(String(reset.body)) as { account: Record<string, unknown>; oneTimePassword: string; expiresAt: string };
  assert.deepEqual([reset.status, reset.headers, resetBody.account.id, resetBody.account.password, resetBody.expiresAt], [200, JSON_HEADERS, made2, 'one_time', at(72 * 3600)]);
  assert.match(resetBody.oneTimePassword, ONE_TIME_SHAPE);
  assert.notEqual(resetBody.oneTimePassword, madeBody.oneTimePassword);
  assert.deepEqual(await post('/api/accounts/remove', { id: made2 }), NO_CONTENT);
  assert.deepEqual(await post('/api/accounts/remove', { id: made2 }), error(404, 'not_found'));

  // Changing one's own password: a GitHub session has none to change; a password session changes its own.
  const { cookie } = await h.signIn();
  const github = SESSION_ID_OF.exec(cookie)?.[1] ?? '';
  assert.notEqual(github, '');
  assert.deepEqual(await post('/api/me/password', { current: PASSWORD, password: OTHER }, cookie, tokenOf(github)), error(409, 'github_account'));
  assert.deepEqual(await post('/api/me/password', { current: PASSWORD, password: OTHER }, a.cookie, 'wrong'), error(403, 'csrf'));
  assert.deepEqual(await h.send('POST', '/api/me/password', { cookie: a.cookie, csrf, type: 'text/plain', body: '{}' }), error(415, 'not_json'));
  assert.deepEqual(await h.send('POST', '/api/me/password', { cookie: a.cookie, csrf, type: JSON_TYPE, body: '[]' }), error(400, 'bad_request'));
  assert.deepEqual(await post('/api/me/password', { current: OTHER, password: OTHER }), error(400, 'wrong_password'));
  assert.deepEqual(await post('/api/me/password', { current: PASSWORD, password: OTHER }), NO_CONTENT);
  assert.deepEqual(await h.send('POST', '/api/me/password', { csrf, type: JSON_TYPE, body: '{}' }), error(401, 'signed_out'));
  assert.equal((await passwordSignIn(h, 'octo-admin', OTHER)).answer.status, 200);
  await h.db.close();
});

test('a handler of the new routes that fails is internal_error, logged with its route name only', async () => {
  const h = await harness();
  await account(h, 'octo-admin', 'admin');
  const target = await account(h, 'octo-viewer', 'viewer');
  const a = await passwordSignIn(h, 'octo-admin');
  const sent = (body: unknown): Sent => ({ cookie: a.cookie, csrf: tokenOf(a.id), type: JSON_TYPE, body: JSON.stringify(body) });
  const before = h.logs.length;
  for (const [method, path, body, text] of [
    ['POST', '/api/me/password', { current: PASSWORD, password: OTHER }, 'from visto_ai.ui_accounts where id = $1'],
    ['GET', '/api/accounts', null, 'order by lower(name), kind, id'],
    ['POST', '/api/accounts/new', { name: 'octo-new', role: 'viewer' }, 'insert into visto_ai.ui_accounts'],
    ['POST', '/api/accounts/role', { id: target.id, role: 'admin' }, 'update visto_ai.ui_accounts set role'],
    ['POST', '/api/accounts/reset', { id: target.id }, 'one_time_until = $3::timestamptz'],
    ['POST', '/api/accounts/remove', { id: target.id }, 'delete from visto_ai.ui_accounts'],
  ] as Array<[string, string, unknown, string]>) {
    h.failing.text = text;
    assert.deepEqual(await h.send(method, path, body === null ? { cookie: a.cookie } : sent(body)), error(500, 'internal_error'), path);
  }
  // A failure whose text is no short code is logged as internal_error, and its text is nowhere.
  h.failing.error = new Error('connect failed for postgres://u:p@db.example.test/d');
  h.failing.text = 'order by lower(name), kind, id';
  assert.deepEqual(await h.send('GET', '/api/accounts', { cookie: a.cookie }), error(500, 'internal_error'));
  assert.deepEqual(h.logs.slice(before), [
    { event: 'ui_failed', route: 'own_password', reason: 'db_down' },
    { event: 'ui_failed', route: 'accounts', reason: 'db_down' },
    { event: 'ui_failed', route: 'account_new', reason: 'db_down' },
    { event: 'ui_failed', route: 'account_role', reason: 'db_down' },
    { event: 'ui_failed', route: 'account_reset', reason: 'db_down' },
    { event: 'ui_failed', route: 'account_remove', reason: 'db_down' },
    { event: 'ui_failed', route: 'accounts', reason: 'internal_error' },
  ]);

  // The sign-in and the first password answer and log their own failures.
  h.failing.error = new Error('db_down');
  h.failing.text = "from visto_ai.ui_accounts where kind = 'password' and name = $1";
  const mark = h.logs.length;
  assert.deepEqual(await h.send('POST', '/api/auth/password', { origin: ORIGIN, type: JSON_TYPE, body: JSON.stringify({ name: 'octo-admin', password: PASSWORD }) }),
    error(500, 'internal_error'));
  assert.deepEqual(await h.send('POST', '/api/auth/first-password', {
    origin: ORIGIN, type: JSON_TYPE, body: JSON.stringify({ name: 'octo-admin', oneTimePassword: ONE_TIME, password: OTHER }),
  }), error(500, 'internal_error'));
  assert.deepEqual(h.logs.slice(mark), [
    { event: 'ui_signin', way: 'password', outcome: 'failed', reason: 'db_down' },
    { event: 'ui_signin', way: 'password', outcome: 'failed', reason: 'db_down' },
  ]);
  assert.ok(!JSON.stringify(h.logs).includes('postgres'));
  assert.ok(!JSON.stringify(h.logs).includes('octo-'));

  // Nothing was changed by the failures, and the session still reads.
  h.failing.text = null;
  assert.deepEqual(await h.db.query('select name, role, one_time_until from visto_ai.ui_accounts order by name'), [
    { name: 'octo-admin', role: 'admin', one_time_until: null }, { name: 'octo-viewer', role: 'viewer', one_time_until: null },
  ]);
  assert.equal((await h.send('GET', '/api/accounts', { cookie: a.cookie })).status, 200);
  await h.db.close();
});

/** One run of acme/shop #7 recorded, its pull request saved; the run's id. */
async function oneRun(h: Harness): Promise<number> {
  await savePullRequest(h.db, {
    ref: REF, author: 'octo-dev', authorIsBot: false, baseBranch: 'main', headBranch: 'feature-branch', headSha: HEAD, draft: false,
    state: 'open', mergedAt: null, closedAt: null, mergeCommit: null, installation: '99', updatedAt: at(0), title: 'Cache the tax table per region',
  });
  return recordRun(h.db, {
    ref: REF, job: null, trigger: 'automatic', mode: 'full', dryRun: true, headSha: HEAD, baseSha: HEAD, baseBranch: 'main',
    outcome: 'ok', failureStage: null, failureCode: null, needsHuman: false, highestScore: 30, body: '', comments: [],
    result: { findings: [], verdict: { threshold: 70 } },
    usage: { calls: 1, inputTokens: 10, outputTokens: 5, cachedTokens: 0, cost: 0.084 }, startedAt: at(-700), finishedAt: at(-659),
  });
}

test('one review and the reviews of its pull request are read behind a session, by a viewer too', async () => {
  const h = await harness();
  const run = await oneRun(h);
  for (const path of [`/api/reviews/${run}`, '/api/pulls/acme/shop/7/reviews']) {
    assert.deepEqual(await h.send('GET', path), error(401, 'signed_out'), path);
  }
  const { cookie } = await h.signIn();
  const one = await h.send('GET', `/api/reviews/${run}`, { cookie });
  assert.deepEqual([one.status, one.headers], [200, JSON_HEADERS]);
  const body = JSON.parse(String(one.body)) as { run: number; pullRequest: { repository: string } };
  assert.deepEqual([body.run, body.pullRequest.repository], [run, 'acme/shop']);
  const list = await h.send('GET', '/api/pulls/acme/shop/7/reviews', { cookie });
  assert.deepEqual([list.status, list.headers], [200, JSON_HEADERS]);
  assert.equal((JSON.parse(String(list.body)) as { total: number }).total, 1);
  assert.deepEqual(await h.send('GET', '/api/pulls/Acme/Shop/7/reviews', { cookie }), list);
  assert.deepEqual(await h.send('GET', '/api/reviews/999999', { cookie }), error(404, 'not_found'));
  await h.db.close();
});

test('a failed review is asked again behind a session and the token, by a viewer too, naming only a GitHub login', async () => {
  const h = await harness();
  const done = await oneRun(h);
  const failed = { id: await recordRun(h.db, {
    ref: REF, job: null, trigger: 'automatic', mode: 'full', dryRun: false, headSha: HEAD, baseSha: HEAD, baseBranch: 'main',
    outcome: 'failed', failureStage: 'model', failureCode: 'timeout', needsHuman: false, highestScore: 0, body: '', comments: [], result: null,
    usage: { calls: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, cost: 0 }, startedAt: at(-700), finishedAt: at(-659),
  }) };
  const pending = async () => (await h.db.query<{ reason: string; trigger: string; requested_by: string | null; comment_id: string | null }>(
    `select reason, trigger, requested_by, comment_id from visto_ai.jobs where status = 'pending' and kind = 'review'`));
  const path = `/api/reviews/${failed.id}/retry`;

  assert.deepEqual(await h.send('POST', path), error(401, 'signed_out'));
  const { cookie, back } = await h.signIn();
  const id = SESSION_ID_OF.exec(cookie)?.[1] ?? '';
  assert.equal(back.status, 302);
  assert.deepEqual(await h.send('POST', path, { cookie }), error(403, 'csrf'));
  assert.deepEqual(await h.send('POST', `/api/reviews/${done}/retry`, { cookie, csrf: tokenOf(id) }), error(409, 'not_failed'));
  assert.deepEqual(await h.send('POST', '/api/reviews/999999/retry', { cookie, csrf: tokenOf(id) }), error(404, 'not_found'));
  assert.deepEqual(await h.send('GET', path, { cookie }), error(405, 'method_not_allowed', { allow: 'POST' }));
  assert.deepEqual(await pending(), []);

  const asked = await h.send('POST', path, { cookie, csrf: tokenOf(id) });
  assert.deepEqual([asked.status, asked.headers, JSON.parse(String(asked.body))], [200, JSON_HEADERS, { queued: true }]);
  assert.deepEqual(await pending(), [{ reason: 'ui', trigger: 'manual', requested_by: 'octo-lead', comment_id: null }]);
  // A password account is no GitHub login: the job names nobody.
  const admin = await adminSession(h);
  assert.equal((await h.send('POST', path, { cookie: admin.cookie, csrf: admin.csrf })).status, 200);
  assert.deepEqual((await pending()).map((j) => j.requested_by), [null]);
  await h.db.close();
});

test('a review path a person types wrongly is not found and reads nothing, and another method is refused', async () => {
  const h = await harness();
  const { cookie } = await h.signIn();
  h.statements.length = 0;
  for (const path of [
    '/api/reviews/0', '/api/reviews/007', '/api/reviews/2147483648', '/api/reviews/7x', '/api/reviews/7/', '/api/reviews/',
    '/api/pulls/acme/shop/128/reviews/', '/api/pulls/acme/shop/0/reviews', '/api/pulls/acme/sh%6fp/128/reviews', '/api/pulls/acme/shop/128',
    '/api/pulls/a/b/c/1/reviews',
  ]) {
    assert.deepEqual(await h.send('GET', path, { cookie }), error(404, 'not_found'), path);
  }
  for (const [method, path] of [['POST', '/api/reviews/7'], ['DELETE', '/api/pulls/acme/shop/7/reviews']] as const) {
    assert.deepEqual(await h.send(method, path, { cookie }), error(405, 'method_not_allowed', { allow: 'GET' }), `${method} ${path}`);
  }
  assert.deepEqual(h.statements, []);
  await h.db.close();
});

test('a handler of the review routes that fails is internal_error, logged with its route name only', async () => {
  const h = await harness();
  const run = await oneRun(h);
  const { cookie } = await h.signIn();
  const before = h.logs.length;
  for (const [path, text] of [[`/api/reviews/${run}`, 'left join visto_ai.jobs j'], ['/api/pulls/acme/shop/7/reviews', 'row_number() over']] as const) {
    h.failing.text = text;
    assert.deepEqual(await h.send('GET', path, { cookie }), error(500, 'internal_error'), path);
  }
  assert.deepEqual(h.logs.slice(before), [
    { event: 'ui_failed', route: 'review', reason: 'db_down' },
    { event: 'ui_failed', route: 'pull_reviews', reason: 'db_down' },
  ]);
  h.failing.text = null;
  await h.db.close();
});

// -- the settings routes (the plan "The UI's Settings", task 6) --------------------------------------------------------

/** An admin's session on a harness with settings: its cookie and token. */
async function adminSession(h: Harness): Promise<{ cookie: string; csrf: string }> {
  await account(h, 'octo-admin', 'admin');
  const { cookie, id } = await passwordSignIn(h, 'octo-admin');
  return { cookie, csrf: tokenOf(id) };
}
const putOf = (version: number, changes: unknown[]): string => JSON.stringify({ version, changes });
const recordLength = async (h: Harness): Promise<number> => (await h.db.query('select 1 from visto_ai.setting_changes')).length;

test('an admin reads the settings, saves a change, reads the record and the export', async () => {
  const h = await harness(true, (real) => real, true);
  const { cookie, csrf } = await adminSession(h);
  const read = await h.send('GET', '/api/settings', { cookie });
  assert.deepEqual([read.status, read.headers], [200, JSON_HEADERS]);
  const view = JSON.parse(String(read.body)) as { version: number; defaults: Record<string, { value: unknown }> };
  assert.equal(view.defaults['score.threshold']!.value, 70);
  const saved = await h.send('PUT', '/api/settings', { cookie, csrf, type: JSON_TYPE, body: putOf(view.version, [{ scope: 'defaults', path: 'score.threshold', value: 65 }]) });
  assert.deepEqual([saved.status, saved.headers], [200, JSON_HEADERS]);
  const after = JSON.parse(String(saved.body)) as { version: number; defaults: Record<string, { value: unknown; source: { name: string } }> };
  assert.deepEqual([after.version, after.defaults['score.threshold']!.value, after.defaults['score.threshold']!.source.name], [view.version + 1, 65, 'octo-admin']);
  const changes = await h.send('GET', '/api/settings/changes', { cookie });
  assert.equal(changes.status, 200);
  const record = JSON.parse(String(changes.body)) as { changes: Array<{ path: string; before: string; after: string; by: string; name: string }>; next: null };
  assert.deepEqual([record.changes[0]!.path, record.changes[0]!.before, record.changes[0]!.after, record.changes[0]!.by, record.changes[0]!.name], ['score.threshold', '70', '65', 'ui', 'octo-admin']);
  assert.equal((await h.send('GET', '/api/settings/changes', { cookie, query: 'before=x' })).status, 400);
  const exported = await h.send('GET', '/api/settings/export', { cookie });
  assert.equal(exported.status, 200);
  assert.match((JSON.parse(String(exported.body)) as { text: string }).text, /threshold: 65/);
  await h.db.close();
});

test('a viewer is refused every settings route as forbidden, and a save without the token is csrf first', async () => {
  const h = await harness(true, (real) => real, true);
  const { cookie } = await h.signIn();
  const id = SESSION_ID_OF.exec(cookie)?.[1] ?? '';
  for (const [method, path] of [['GET', '/api/settings'], ['GET', '/api/settings/changes'], ['GET', '/api/settings/export']] as const) {
    assert.deepEqual(await h.send(method, path, { cookie }), error(403, 'forbidden'), path);
  }
  const body = putOf(0, [{ scope: 'defaults', path: 'newHead' }]);
  assert.deepEqual(await h.send('PUT', '/api/settings', { cookie, csrf: tokenOf(id), type: JSON_TYPE, body }), error(403, 'forbidden'));
  assert.deepEqual(await h.send('PUT', '/api/settings', { cookie, type: JSON_TYPE, body }), error(403, 'csrf'));
  assert.deepEqual(await h.send('PUT', '/api/settings', { type: JSON_TYPE, body }), error(401, 'signed_out'));
  assert.deepEqual(await h.send('GET', '/api/settings'), error(401, 'signed_out'));
  await h.db.close();
});

test('a save is refused with each issue at its setting, as changed when another came first, and as bad_request when its body is not of its shape; nothing is stored then', async () => {
  const h = await harness(true, (real) => real, true);
  const { cookie, csrf } = await adminSession(h);
  const version = await settingsVersion(h.db);
  const length = await recordLength(h);
  const put = (body: string, type = JSON_TYPE) => h.send('PUT', '/api/settings', { cookie, csrf, type, body });
  const before = h.logs.length;

  const invalid = await put(putOf(version, [{ scope: 'defaults', path: 'gate.enabled', value: true }]));
  assert.deepEqual([invalid.status, invalid.headers], [422, JSON_HEADERS]);
  const body = JSON.parse(String(invalid.body)) as { error: string; issues: Array<{ scope: unknown; path: unknown; message: string }> };
  assert.equal(body.error, 'invalid');
  assert.ok(body.issues.some((issue) => issue.scope === 'defaults' && issue.path === 'gate.branches'), JSON.stringify(body.issues));
  assert.equal(await recordLength(h), length);

  assert.deepEqual(await put(putOf(version - 1, [{ scope: 'defaults', path: 'score.threshold', value: 66 }])), { status: 409, headers: JSON_HEADERS, body: '{"error":"changed"}' });
  assert.equal(await recordLength(h), length);

  assert.deepEqual(await put(putOf(version, [{ scope: 'defaults', path: 'nope', value: 1 }])), error(400, 'bad_request'));
  assert.deepEqual(await put('[]'), error(400, 'bad_request'));
  assert.deepEqual(await put('{', JSON_TYPE), error(400, 'bad_request'));
  assert.deepEqual(await put(putOf(version, [{ scope: 'defaults', path: 'newHead' }]), 'text/plain'), error(415, 'not_json'));
  assert.equal(await recordLength(h), length);

  const lines = h.logs.slice(before).filter((e) => e.event === 'settings_save');
  assert.deepEqual(lines, [{ event: 'settings_save', outcome: 'invalid', changes: 1 }, { event: 'settings_save', outcome: 'changed', changes: 1 }]);
  assert.equal(h.logs.slice(before).length, 2);
  assert.ok(!JSON.stringify(h.logs).includes('octo-admin'));
  await h.db.close();
});

test('a save that fails after the version check is internal_error, logged as settings_save with its short code only', async () => {
  const h = await harness(true, (real) => real, true);
  const { cookie, csrf } = await adminSession(h);
  const version = await settingsVersion(h.db);
  h.failing.text = 'insert into visto_ai.settings ';
  const before = h.logs.length;
  assert.deepEqual(await h.send('PUT', '/api/settings', { cookie, csrf, type: JSON_TYPE, body: putOf(version, [{ scope: 'defaults', path: 'score.threshold', value: 66 }]) }), error(500, 'internal_error'));
  assert.deepEqual(h.logs.slice(before), [{ event: 'ui_failed', route: 'settings_save', reason: 'db_down' }]);
  for (const [path, text, route] of [['/api/settings', 'from visto_ai.settings order by scope', 'settings'], ['/api/settings/changes', 'from visto_ai.setting_changes where', 'settings_changes']] as const) {
    h.failing.text = text;
    const mark = h.logs.length;
    assert.deepEqual(await h.send('GET', path, { cookie }), error(500, 'internal_error'), path);
    assert.deepEqual(h.logs.slice(mark), [{ event: 'ui_failed', route, reason: 'db_down' }]);
  }
  h.failing.text = null;
  await h.db.close();
});

test('the settings route takes GET and PUT, and refuses another with both in allow', async () => {
  const h = await harness(true, (real) => real, true);
  const { cookie, csrf } = await adminSession(h);
  h.statements.length = 0;
  for (const [method, path, allow] of [
    ['DELETE', '/api/settings', 'GET, PUT'], ['POST', '/api/settings', 'GET, PUT'], ['PATCH', '/api/settings', 'GET, PUT'],
    ['POST', '/api/settings/export', 'GET'], ['PUT', '/api/settings/changes', 'GET'],
  ] as const) {
    assert.deepEqual(await h.send(method, path, { cookie, csrf }), error(405, 'method_not_allowed', { allow }), `${method} ${path}`);
  }
  assert.deepEqual(h.statements, []);
  assert.equal(METHODS.get('/api/settings'), 'GET, PUT');
  await h.db.close();
});

test('without settings given, the four routes are not found and read nothing', async () => {
  const h = await harness();
  const { cookie } = await h.signIn();
  const id = SESSION_ID_OF.exec(cookie)?.[1] ?? '';
  h.statements.length = 0;
  for (const [method, path] of [['GET', '/api/settings'], ['PUT', '/api/settings'], ['GET', '/api/settings/changes'], ['GET', '/api/settings/export'], ['DELETE', '/api/settings']] as const) {
    assert.deepEqual(await h.send(method, path, { cookie, csrf: tokenOf(id), type: JSON_TYPE, body: '{}' }), error(404, 'not_found'), `${method} ${path}`);
  }
  assert.deepEqual(h.statements, []);
  await h.db.close();
});

// -- the overview, health, repositories, quality and memory routes (the plan "The UI's Overview, Repositories and Memory", task 8) --

const INSIGHT_READS: ReadonlyArray<readonly [string, string[]]> = [
  ['/api/overview', ['now', 'days', 'reviews', 'spend']], ['/api/health', ['now', 'dependencies', 'open', 'recent']], ['/api/repositories', ['now', 'repositories']],
  ['/api/repositories/acme/shop/quality', ['now', 'state', 'quality']], ['/api/memory', ['now', 'learning', 'counts', 'total', 'records', 'next']],
];

test('the overview, health, repositories, quality and memory are read behind a session, by a viewer too', async () => {
  const h = await harness(true, (real) => real, false, true);
  for (const [path] of INSIGHT_READS) assert.deepEqual(await h.send('GET', path), error(401, 'signed_out'), path);
  const { cookie } = await h.signIn();
  for (const [path, keys] of INSIGHT_READS) {
    const answer = await h.send('GET', path, { cookie });
    assert.deepEqual([answer.status, answer.headers], [200, JSON_HEADERS], path);
    for (const key of keys) assert.ok(Object.hasOwn(JSON.parse(String(answer.body)) as object, key), `${path} ${key}`);
  }
  assert.deepEqual(await h.send('GET', '/api/overview', { cookie, query: 'days=0' }), error(400, 'bad_request'));
  assert.deepEqual(await h.send('GET', '/api/repositories/Acme/Shop/quality', { cookie, query: 'days=0' }), error(400, 'bad_request'));
  assert.deepEqual(await h.send('GET', '/api/memory', { cookie, query: 'kind=nope' }), error(400, 'bad_request'));
  await h.db.close();
});

test('a record is switched by an admin with the token, and refused to a viewer, without the token, or with a body of another shape', async () => {
  const h = await harness(true, (real) => real, false, true);
  await addRecords(h.db, { service: 'github', owner: 'acme', repo: 'shop' }, [{
    kind: 'human_signal', sourceRef: 'ref-1', number: 7, path: 'src/cart.ts', directory: 'src', category: 'money', reason: 'r', missed: true,
    excerpt: 'the cart rounds', comment: null, createdAt: at(-60), expiresAt: at(86400 * 30),
  }]);
  const [{ id }] = (await h.db.query<{ id: number }>('select id from visto_ai.memory_records')) as [{ id: number }];
  const { cookie: viewer, id: viewerId } = await (async () => { await account(h, 'octo-viewer', 'viewer'); return passwordSignIn(h, 'octo-viewer'); })();
  const admin = await adminSession(h);
  const put = (c: string, extra: Sent) => h.send('PUT', `/api/memory/${id}`, { cookie: c, type: JSON_TYPE, ...extra });
  const body = JSON.stringify({ on: false });
  const before = h.statements.length;
  assert.deepEqual(await put(viewer, { csrf: tokenOf(viewerId), body }), error(403, 'forbidden'));
  assert.deepEqual(await put(admin.cookie, { body }), error(403, 'csrf'));
  assert.deepEqual(await h.send('PUT', `/api/memory/${id}`, { type: JSON_TYPE, body }), error(401, 'signed_out'));
  assert.equal(h.statements.slice(before).some((t) => t.includes('update visto_ai.memory_records')), false);
  assert.deepEqual(await put(admin.cookie, { csrf: admin.csrf, body: JSON.stringify({ on: 'no' }) }), error(400, 'bad_request'));
  assert.deepEqual(await put(admin.cookie, { csrf: admin.csrf, body: '[]' }), error(400, 'bad_request'));
  assert.deepEqual(await put(admin.cookie, { csrf: admin.csrf, body: 'x' }), error(400, 'bad_request'));
  assert.deepEqual(await put(admin.cookie, { csrf: admin.csrf, body, type: 'text/plain' }), error(415, 'not_json'));
  const done = await put(admin.cookie, { csrf: admin.csrf, body });
  assert.deepEqual([done.status, done.headers], [200, JSON_HEADERS]);
  assert.equal((JSON.parse(String(done.body)) as { record: { id: number; on: boolean } }).record.on, false);
  assert.deepEqual(await h.db.query('select status, switched_by from visto_ai.memory_records'), [{ status: 'disabled', switched_by: 'octo-admin' }]);
  assert.deepEqual(await h.send('PUT', `/api/memory/${id + 1000}`, { cookie: admin.cookie, csrf: admin.csrf, type: JSON_TYPE, body }), error(404, 'not_found'));
  await h.db.close();
});

test('a path of these routes typed wrongly is not found and reads nothing, and another method is refused', async () => {
  const h = await harness(true, (real) => real, false, true);
  const { cookie } = await h.signIn();
  h.statements.length = 0;
  for (const path of [
    '/api/repositories/acme/shop/quality/', '/api/repositories/acme/quality', '/api/repositories/acme/sh%6fp/quality', '/api/repositories/', '/api/repositories/a/b/c/quality',
    '/api/memory/007', '/api/memory/0', '/api/memory/2147483648', '/api/memory/x', '/api/memory/',
  ]) {
    assert.deepEqual(await h.send('GET', path, { cookie }), error(404, 'not_found'), path);
  }
  for (const [method, path, allow] of [
    ['POST', '/api/overview', 'GET'], ['PUT', '/api/health', 'GET'], ['DELETE', '/api/repositories', 'GET'], ['POST', '/api/memory', 'GET'],
    ['POST', '/api/repositories/acme/shop/quality', 'GET'], ['DELETE', '/api/memory/7', 'PUT'], ['GET', '/api/memory/7', 'PUT'],
  ] as const) {
    assert.deepEqual(await h.send(method, path, { cookie }), error(405, 'method_not_allowed', { allow }), `${method} ${path}`);
  }
  assert.deepEqual(h.statements, []);
  await h.db.close();
});

test('without insight the six routes are not found and read nothing', async () => {
  const h = await harness();
  const { cookie } = await h.signIn();
  const id = SESSION_ID_OF.exec(cookie)?.[1] ?? '';
  h.statements.length = 0;
  for (const [method, path] of [
    ['GET', '/api/overview'], ['GET', '/api/health'], ['GET', '/api/repositories'], ['GET', '/api/repositories/acme/shop/quality'], ['GET', '/api/memory'], ['PUT', '/api/memory/7'],
  ] as const) {
    assert.deepEqual(await h.send(method, path, { cookie, csrf: tokenOf(id), type: JSON_TYPE, body: '{"on":false}' }), error(404, 'not_found'), `${method} ${path}`);
  }
  assert.deepEqual(h.statements, []);
  await h.db.close();
});

test('a handler of these routes that fails is internal_error, logged with its route name only', async () => {
  const h = await harness(true, (real) => real, false, true);
  const { cookie } = await h.signIn();
  const before = h.logs.length;
  for (const [path, text] of [['/api/health', 'from visto_ai.dependency_health'], ['/api/memory', 'from visto_ai.memory_records r']] as const) {
    h.failing.text = text;
    assert.deepEqual(await h.send('GET', path, { cookie }), error(500, 'internal_error'), path);
  }
  assert.deepEqual(h.logs.slice(before), [
    { event: 'ui_failed', route: 'health', reason: 'db_down' },
    { event: 'ui_failed', route: 'memory', reason: 'db_down' },
  ]);
  h.failing.text = null;
  await h.db.close();
});

// -- the decisions export (the plan "Approval shadow", task 11) ------------------------------------------------------------

const DECISIONS = '/api/repositories/acme/shop/decisions.csv';
const CSV_HEADERS = {
  'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="visto-ai-decisions-acme-shop-2026-03-01-2026-03-31.csv"',
  'cache-control': 'no-store', ...SECURITY,
};
type Export = typeof decisionsCsv;
/** A stub that records what it was asked and answers `answer`. */
function recording(answer: Awaited<ReturnType<Export>> | Error = { csv: 'head\r\n', rows: 0 }): { stub: Export; calls: unknown[][] } {
  const calls: unknown[][] = [];
  const stub: Export = async (deps, repository, range) => {
    calls.push([deps.threshold, repository, range]);
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { stub, calls };
}

test("an admin downloads a repository's decisions as CSV", async () => {
  const h = await harness(true, (real) => real, false, true);
  const { cookie } = await adminSession(h);
  h.logs.length = 0;
  const answer = await h.send('GET', DECISIONS, { cookie, query: 'from=2026-03-01&to=2026-03-31' });
  assert.deepEqual([answer.status, answer.headers], [200, CSV_HEADERS]);
  assert.equal(String(answer.body), `${EXPORT_HEADER.join(',')}\r\n`);
  assert.deepEqual(h.logs, [{ event: 'decisions_export', way: 'ui', repo: 'acme/shop', rows: 0 }]);
  const all = await h.send('GET', '/api/repositories/Acme/Shop/decisions.csv', { cookie });
  assert.equal(all.status, 200);
  assert.equal(all.headers['content-disposition'], 'attachment; filename="visto-ai-decisions-acme-shop-all.csv"');
  assert.deepEqual(h.logs[1], { event: 'decisions_export', way: 'ui', repo: 'acme/shop', rows: 0 });
  await h.db.close();
});

test('the export is asked the lower-cased repository, its threshold in force and the range', async () => {
  const { stub, calls } = recording({ csv: 'a,b\r\n', rows: 3 });
  const h = await harness(true, (real) => real, false, true, false, false, stub);
  const { cookie } = await adminSession(h);
  const answer = await h.send('GET', '/api/repositories/Acme/Shop/decisions.csv', { cookie, query: 'from=2026-03-01&to=2026-03-31' });
  assert.deepEqual([answer.status, answer.body], [200, 'a,b\r\n']);
  assert.deepEqual(calls, [[70, 'acme/shop', { from: '2026-03-01', to: '2026-03-31' }]]);
  await h.send('GET', DECISIONS, { cookie, query: 'from=&to=' });
  assert.deepEqual(calls[1], [70, 'acme/shop', null]);
  await h.db.close();
});

test('a viewer and a guest are refused, and nothing is read for them', async () => {
  const { stub, calls } = recording();
  const h = await guestHarness(false, stub);
  await account(h, 'octo-viewer', 'viewer');
  const viewer = await passwordSignIn(h, 'octo-viewer');
  h.statements.length = 0;
  assert.deepEqual(await h.send('GET', DECISIONS, { cookie: viewer.cookie }), error(403, 'forbidden'));
  assert.deepEqual(await h.send('GET', DECISIONS, { cookie: GUEST }), error(401, 'signed_out'));
  assert.deepEqual(await h.send('GET', DECISIONS), error(401, 'signed_out'));
  assert.deepEqual(calls, []);
  assert.equal(h.statements.some((text) => text.includes('review_runs')), false);
  await h.db.close();
});

test('a malformed range, another method, a malformed name, and no insight', async () => {
  const { stub, calls } = recording();
  const h = await harness(true, (real) => real, false, true, false, false, stub);
  const { cookie } = await adminSession(h);
  for (const query of ['from=2026-03-01', 'from=2026-03-31&to=2026-03-01', 'from=2026-02-30&to=2026-03-01']) {
    assert.deepEqual(await h.send('GET', DECISIONS, { cookie, query }), error(400, 'bad_request'), query);
  }
  assert.deepEqual(await h.send('POST', DECISIONS, { cookie }), error(405, 'method_not_allowed', { allow: 'GET' }));
  for (const path of [`${DECISIONS}/`, `/api/repositories/${'a'.repeat(101)}/shop/decisions.csv`, '/api/repositories/acme/sh%6fp/decisions.csv', '/api/repositories/acme/decisions.csv']) {
    assert.deepEqual(await h.send('GET', path, { cookie }), error(404, 'not_found'), path);
  }
  assert.deepEqual(calls, []);
  await h.db.close();
  const bare = await harness(true, (real) => real, false, false, false, false, stub);
  const session = await bare.signIn();
  bare.statements.length = 0;
  assert.deepEqual(await bare.send('GET', DECISIONS, { cookie: session.cookie }), error(404, 'not_found'));
  assert.deepEqual([bare.statements, calls], [[], []]);
  await bare.db.close();
});

test('a range too large, and a second export while one runs', async () => {
  let tooLarge = true;
  const large: Export = async () => {
    if (tooLarge) { tooLarge = false; return 'range_too_large'; }
    return { csv: 'x\r\n', rows: 1 };
  };
  const a = await harness(true, (real) => real, false, true, false, false, large);
  const first = await adminSession(a);
  assert.deepEqual(await a.send('GET', DECISIONS, { cookie: first.cookie }), error(422, 'range_too_large'));
  // A refused range lets the next one in.
  assert.equal((await a.send('GET', DECISIONS, { cookie: first.cookie })).status, 200);
  await a.db.close();

  let throws = true;
  const boom: Export = async () => {
    if (throws) { throws = false; throw new Error('boom'); }
    return { csv: 'x\r\n', rows: 1 };
  };
  const b = await harness(true, (real) => real, false, true, false, false, boom);
  const second = await adminSession(b);
  assert.equal((await b.send('GET', DECISIONS, { cookie: second.cookie })).status, 500);
  // An export that threw lets the next one in.
  assert.equal((await b.send('GET', DECISIONS, { cookie: second.cookie })).status, 200);
  await b.db.close();

  let release: () => void = () => {};
  let started: () => void = () => {};
  const begun = new Promise<void>((resolve) => { started = resolve; });
  let held = true;
  const stub: Export = async () => {
    if (held) {
      started();
      await new Promise<void>((resolve) => { release = resolve; });
    }
    return { csv: 'x\r\n', rows: 1 };
  };
  const h = await harness(true, (real) => real, false, true, false, false, stub);
  const { cookie } = await adminSession(h);
  const running = h.send('GET', DECISIONS, { cookie });
  await begun;
  assert.deepEqual(await h.send('GET', DECISIONS, { cookie }), error(503, 'busy'));
  held = false;
  release();
  assert.equal((await running).status, 200);
  assert.equal((await h.send('GET', DECISIONS, { cookie })).status, 200);
  await h.db.close();

  let stops = true;
  const once: Export = async () => {
    if (stops) { stops = false; throw new Error('stopped'); }
    return { csv: 'x\r\n', rows: 1 };
  };
  const stopped = await harness(true, (real) => real, false, true, false, false, once);
  const admin = await adminSession(stopped);
  assert.deepEqual(await stopped.send('GET', DECISIONS, { cookie: admin.cookie }), error(503, 'busy'));
  // A stopped export lets the next one in.
  assert.equal((await stopped.send('GET', DECISIONS, { cookie: admin.cookie })).status, 200);
  await stopped.db.close();
});

// -- a guest (the design "Look without signing in", 4.2) ---------------------------------------------------------------

const GUEST = '__Host-visto_guest=1';
const GUEST_SET = '__Host-visto_guest=1; Path=/; Max-Age=43200; HttpOnly; Secure; SameSite=Strict';
const GUEST_CLEARED = '__Host-visto_guest=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict';
/** Open sign-in with guests, the insight routes given; the settings routes too with `withSettings`. */
const guestHarness = (withSettings = false, exportDecisions?: typeof decisionsCsv): Promise<Harness> => harness(true, (real) => real, withSettings, true, true, true, exportDecisions);
const setCookies = (answer: UiAnswer): string[] => [answer.headers['set-cookie'] ?? []].flat();

test("with guests on, the ways say so, and a guest comes in from the page's origin only", async () => {
  const h = await guestHarness();
  assert.deepEqual(await h.send('GET', '/api/auth/ways'), { status: 200, headers: JSON_HEADERS, body: JSON.stringify({ github: true, open: true, guests: true }) });
  h.logs.length = 0;
  assert.deepEqual(await h.send('POST', '/api/auth/guest', { origin: ORIGIN }), {
    status: 204, headers: { 'set-cookie': GUEST_SET, 'cache-control': 'no-store', ...SECURITY }, body: '',
  });
  assert.deepEqual(h.logs, [{ event: 'ui_signin', way: 'guest', outcome: 'ok', reason: null }]);
  for (const origin of ['https://evil.example.test', undefined]) {
    h.logs.length = 0;
    assert.deepEqual(await h.send('POST', '/api/auth/guest', origin === undefined ? {} : { origin }), error(403, 'origin'), String(origin));
    assert.deepEqual(h.logs, [{ event: 'ui_signin', way: 'guest', outcome: 'bad_request', reason: 'origin' }]);
  }
  assert.deepEqual(await h.send('GET', '/api/auth/guest'), error(405, 'method_not_allowed', { allow: 'POST' }));
  assert.deepEqual(await h.db.query('select count(*)::int as n from visto_ai.ui_sessions'), [{ n: 0 }]);
  assert.deepEqual(await h.db.query('select count(*)::int as n from visto_ai.ui_accounts'), [{ n: 0 }]);
  await h.db.close();
  // Without GitHub sign-in the ways offer no guest either.
  const closed = await harness(false, undefined, false, false, true, true);
  assert.deepEqual(await closed.send('GET', '/api/auth/ways'), { status: 200, headers: JSON_HEADERS, body: JSON.stringify({ github: false }) });
  await closed.db.close();
});

test('a guest reads every reading route and is refused every other as signed out', async () => {
  const h = await guestHarness();
  const run = await oneRun(h);
  const failed = await recordRun(h.db, {
    ref: REF, job: null, trigger: 'automatic', mode: 'full', dryRun: false, headSha: HEAD, baseSha: HEAD, baseBranch: 'main',
    outcome: 'failed', failureStage: 'model', failureCode: 'timeout', needsHuman: false, highestScore: 0, body: '', comments: [], result: null,
    usage: { calls: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, cost: 0 }, startedAt: at(-700), finishedAt: at(-659),
  });
  const me = await h.send('GET', '/api/me', { cookie: GUEST });
  assert.deepEqual({ ...me, body: JSON.parse(String(me.body)) }, {
    status: 200, headers: JSON_HEADERS, body: { name: 'Guest', kind: 'guest', role: 'viewer', csrf: '', mode: 'dry_run', repositories: ['acme/shop'] },
  });
  for (const path of ['/api/activity', '/api/reviews', `/api/reviews/${run}`, '/api/pulls/acme/shop/7/reviews', ...INSIGHT_READS.map(([path]) => path)]) {
    const answer = await h.send('GET', path, { cookie: GUEST });
    assert.deepEqual([answer.status, answer.headers], [200, JSON_HEADERS], path);
  }
  const changes: Array<[string, string]> = [
    ['POST', `/api/reviews/${failed}/retry`], ['POST', '/api/me/password'], ['GET', '/api/accounts'], ['POST', '/api/accounts/new'],
    ['POST', '/api/accounts/role'], ['POST', '/api/accounts/reset'], ['POST', '/api/accounts/remove'], ['PUT', '/api/memory/1'],
    ['GET', '/api/repositories/acme/shop/decisions.csv'],
  ];
  for (const [method, path] of changes) {
    assert.deepEqual(await h.send(method, path, { cookie: GUEST, csrf: '', origin: ORIGIN, type: JSON_TYPE, body: '{}' }), error(401, 'signed_out'), path);
  }
  assert.deepEqual(await h.db.query(`select count(*)::int as n from visto_ai.jobs where kind = 'review'`), [{ n: 0 }]);
  await h.db.close();
  const s = await guestHarness(true);
  for (const [method, path] of [['GET', '/api/settings'], ['PUT', '/api/settings'], ['GET', '/api/settings/changes'], ['GET', '/api/settings/export']] as const) {
    assert.deepEqual(await s.send(method, path, { cookie: GUEST, csrf: '', origin: ORIGIN, type: JSON_TYPE, body: '{}' }), error(401, 'signed_out'), path);
  }
  await s.db.close();
});

test('the guest cookie counts only as exactly 1, and a session that reads comes first', async () => {
  const h = await guestHarness();
  for (const cookie of ['__Host-visto_guest=0', '__Host-visto_guest=11', '__Host-visto_guest=', 'visto_guest=1']) {
    assert.deepEqual(await h.send('GET', '/api/me', { cookie }), error(401, 'signed_out'), cookie);
  }
  const { cookie } = await h.signIn();
  const id = SESSION_ID_OF.exec(cookie)?.[1] ?? '';
  const both = `${cookie}; ${GUEST}`;
  const nameOf = async (sent: string): Promise<unknown> => (JSON.parse(String((await h.send('GET', '/api/me', { cookie: sent })).body)) as { name: unknown }).name;
  assert.equal(await nameOf(both), 'octo-lead');
  assert.equal((await h.send('POST', '/api/auth/signout', { cookie, csrf: tokenOf(id) })).status, 204);
  // The session cookie reads no session now: the guest cookie applies.
  assert.equal(await nameOf(both), 'Guest');
  // A session read that rejects is an error, never a guest.
  h.failing.text = 'from visto_ai.ui_sessions s join';
  assert.deepEqual(await h.send('GET', '/api/me', { cookie: both }), error(500, 'internal_error'));
  h.failing.text = null;
  await h.db.close();
});

test('a guest leaves through sign-out, and a sign-in or a sign-out clears the guest cookie while guests are on', async () => {
  const h = await guestHarness();
  const cleared = { status: 204, headers: { 'set-cookie': GUEST_CLEARED, 'cache-control': 'no-store', ...SECURITY }, body: '' };
  assert.deepEqual(await h.send('POST', '/api/auth/signout', { cookie: GUEST, csrf: '', origin: ORIGIN }), cleared);
  assert.deepEqual(await h.send('POST', '/api/auth/signout', { cookie: GUEST, csrf: '', origin: 'https://evil.example.test' }), error(403, 'origin'));
  assert.deepEqual(await h.send('POST', '/api/auth/signout', { cookie: GUEST, csrf: '' }), error(403, 'origin'));
  assert.deepEqual(await h.send('POST', '/api/auth/signout', { csrf: '', origin: ORIGIN }), error(401, 'signed_out'));

  const { back, cookie } = await h.signIn();
  assert.ok(setCookies(back).includes(GUEST_CLEARED));
  await account(h, 'octo-admin', 'admin');
  const password = await passwordSignIn(h, 'octo-admin');
  assert.deepEqual(setCookies(password.answer), [`__Host-visto_session=${password.id}; Path=/; Max-Age=43200; HttpOnly; Secure; SameSite=Strict`, GUEST_CLEARED]);
  await account(h, 'octo-new', 'viewer', { password: ONE_TIME, until: at(3600) });
  const chosen = await h.send('POST', '/api/auth/first-password', {
    origin: ORIGIN, type: JSON_TYPE, body: JSON.stringify({ name: 'octo-new', oneTimePassword: ONE_TIME, password: OTHER }),
  });
  assert.deepEqual([chosen.status, setCookies(chosen)[1]], [200, GUEST_CLEARED]);

  const id = SESSION_ID_OF.exec(cookie)?.[1] ?? '';
  assert.deepEqual(await h.send('POST', '/api/auth/signout', { cookie: `${cookie}; ${GUEST}`, csrf: '' }), error(403, 'csrf'));
  assert.deepEqual(await h.send('POST', '/api/auth/signout', { cookie: `${cookie}; ${GUEST}`, csrf: tokenOf(id) }), {
    status: 204, headers: { 'set-cookie': [SESSION_CLEARED, GUEST_CLEARED], 'cache-control': 'no-store', ...SECURITY }, body: '',
  });
  await h.db.close();
});

test('with guests off nothing changes', async () => {
  const h = await harness(true, (real) => real, false, true, true);
  for (const method of ['GET', 'POST', 'PUT', 'DELETE']) {
    assert.deepEqual(await h.send(method, '/api/auth/guest', { origin: ORIGIN }), error(404, 'not_found'), method);
  }
  assert.deepEqual(await h.send('GET', '/api/auth/ways'), { status: 200, headers: JSON_HEADERS, body: JSON.stringify({ github: true, open: true }) });
  for (const path of ['/api/me', '/api/activity', '/api/overview']) assert.deepEqual(await h.send('GET', path, { cookie: GUEST }), error(401, 'signed_out'), path);
  assert.deepEqual(await h.send('POST', '/api/auth/signout', { cookie: GUEST, csrf: '', origin: ORIGIN }), error(401, 'signed_out'));
  const { back, cookie } = await h.signIn();
  assert.equal(setCookies(back).includes(GUEST_CLEARED), false);
  await account(h, 'octo-admin', 'admin');
  const password = await passwordSignIn(h, 'octo-admin');
  assert.deepEqual(password.answer.headers['set-cookie'], `__Host-visto_session=${password.id}; Path=/; Max-Age=43200; HttpOnly; Secure; SameSite=Strict`);
  const id = SESSION_ID_OF.exec(cookie)?.[1] ?? '';
  assert.deepEqual(await h.send('POST', '/api/auth/signout', { cookie, csrf: tokenOf(id) }), {
    status: 204, headers: { 'set-cookie': SESSION_CLEARED, 'cache-control': 'no-store', ...SECURITY }, body: '',
  });
  await h.db.close();
});
