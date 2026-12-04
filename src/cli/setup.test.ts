import test from 'node:test';
import assert from 'node:assert/strict';
import type { CreatedApp } from '../forge/github/create-app.ts';
import { checkPublicUrl, checkSecretValue } from './setup-answers.ts';
import { nextSteps } from './setup-files.ts';
import type { SetupAnswers } from './setup-files.ts';
import { runSetup } from './setup.ts';
import type { SetupIo } from './setup.ts';

const PEM = '-----BEGIN RSA PRIVATE KEY-----\nAAAA\nBBBB\n-----END RSA PRIVATE KEY-----\n';
const HOOK_SECRET = 'hook-secret-value';
const MODEL_KEY = 'sk-invented-key-987';
const DB_URL = 'postgres://reviews:pw-invented@db.example.test:5432/visto';
const URL_ANSWER = 'https://reviews.example.test';
const RANDOMS = ['0123456789abcdef0123456789abcdef', 'fedcba9876543210fedcba9876543210', 'aaaabbbbccccddddeeeeffff00001111'];
const FOLDER = '/work/visto-ai';
const AT = { port: 0, host: '127.0.0.1' };
/** The answers of a run that lets the wizard run Postgres. */
const ANSWERS = [URL_ANSWER, 'Visto AI Acme', '', 'acme/model-1', '', MODEL_KEY, 'n'];
/** The answers of a run on the team's own Postgres. */
const OWN_DB = [URL_ANSWER, 'Visto AI Acme', 'acme', 'acme/model-1', 'https://models.example.test/v1/', MODEL_KEY, 'y', DB_URL];

const appBody = {
  id: 123, slug: 'visto-ai-acme', name: 'Visto AI Acme', owner: { login: 'acme' }, html_url: 'https://github.com/apps/visto-ai-acme',
  pem: PEM, webhook_secret: HOOK_SECRET,
};
const APP: CreatedApp = { id: 123, slug: 'visto-ai-acme', name: 'Visto AI Acme', owner: 'acme', htmlUrl: 'https://github.com/apps/visto-ai-acme', pem: PEM, webhookSecret: HOOK_SECRET };

type Answer = { status: number; headers: Record<string, string>; body: string; exit: number | null };
type Handler = (request: { method: string; url: string; host: string }) => Promise<Answer>;

/** A fake machine: scripted answers (a prompt past the script waits for ever), a folder in memory, and a fake browser flow. */
function world(opts: { answers?: Array<string | null>; interactive?: boolean; exists?: boolean; failOn?: string } = {}) {
  const lines: string[] = [];
  const script = [...(opts.answers ?? ANSWERS)];
  const asked: Array<{ question: string; secret: boolean }> = [];
  const files = new Map<string, { text: string; secret: boolean }>();
  const calls = { made: [] as string[], removed: [] as string[], at: [] as Array<{ port: number; host: string }>, stops: 0 };
  let handler: Handler | undefined;
  let stop: (() => void) | undefined;
  let r = 0;
  const io: SetupIo = {
    cwd: '/work',
    interactive: opts.interactive ?? true,
    out: (line) => { lines.push(line); },
    fetch: (async () => new Response(JSON.stringify(appBody), { status: 201 })) as typeof fetch,
    sleep: async () => {},
    random: () => RANDOMS[r++ % RANDOMS.length] ?? '',
    listen: async (h, at) => { calls.at.push(at); handler = h; return { port: 4010, close: async () => {} }; },
    onStop: (h) => { calls.stops += 1; stop = h; },
    ask: (question, o) => {
      asked.push({ question, secret: o.secret });
      if (script.length === 0) return new Promise(() => {});
      return Promise.resolve(script.shift() ?? null);
    },
    makeFolder: (p) => { calls.made.push(p); return opts.exists !== true; },
    writeFile: (p, text, secret) => {
      if (opts.failOn !== undefined && p.endsWith(`/${opts.failOn}`)) throw new Error('disk full');
      files.set(p, { text, secret });
    },
    removeFolder: (p) => { calls.removed.push(p); },
  };
  return {
    io, lines, asked, files, calls, script,
    handler: () => handler,
    stop: () => { if (stop === undefined) throw new Error('no stop handler'); stop(); },
  };
}

const ADDRESS = /http:\/\/127\.0\.0\.1:4010\/([0-9a-f]{32})/;
const settle = async (): Promise<void> => { for (let i = 0; i < 50; i += 1) await new Promise(setImmediate); };

/** Starts the wizard and waits until it prints the flow's address, or ends. */
async function start(w: ReturnType<typeof world>, at = AT) {
  let ended: number | undefined;
  const running = runSetup(at, w.io).then((code) => { ended = code; return code; });
  for (let i = 0; i < 200 && ended === undefined && !w.lines.some((l) => ADDRESS.test(l)); i += 1) await new Promise(setImmediate);
  const token = w.lines.map((l) => ADDRESS.exec(l)?.[1]).find((t) => t !== undefined) ?? '';
  /** The browser: the page, then GitHub's way back with the code. */
  const back = async (): Promise<Answer> => {
    const h = w.handler();
    if (h === undefined) throw new Error('not listening');
    const page = (await h({ method: 'GET', url: `/${token}`, host: '127.0.0.1:4010' })).body;
    const action = (/action="([^"]*)"/.exec(page)?.[1] ?? '').replaceAll('&amp;', '&');
    const state = new URL(action).searchParams.get('state') ?? '';
    return h({ method: 'GET', url: `/created?state=${state}&code=abc`, host: '127.0.0.1:4010' });
  };
  return { running, token, back, ended: () => ended };
}

const answersOf = (over: Partial<SetupAnswers> = {}): SetupAnswers => ({
  publicUrl: URL_ANSWER, appName: 'Visto AI Acme', org: null, model: 'acme/model-1', baseUrl: 'https://openrouter.ai/api/v1',
  modelKey: MODEL_KEY, database: { own: false }, ...over,
});

test('a full run writes the three files and prints the next steps', async () => {
  const w = world();
  const s = await start(w);
  await s.back();
  assert.equal(await s.running, 0);
  assert.deepEqual(w.calls.made, [FOLDER]);
  assert.deepEqual([...w.files.keys()].sort(), [`${FOLDER}/.env`, `${FOLDER}/compose.yaml`, `${FOLDER}/config.local.yml`]);
  assert.equal(w.files.get(`${FOLDER}/.env`)?.secret, true);
  assert.equal(w.files.get(`${FOLDER}/compose.yaml`)?.secret, false);
  assert.equal(w.files.get(`${FOLDER}/config.local.yml`)?.secret, false);
  const env = w.files.get(`${FOLDER}/.env`)?.text ?? '';
  // The database password is the first randomness drawn, before the flow's own.
  assert.match(env, new RegExp(`^POSTGRES_PASSWORD=${RANDOMS[0]}$`, 'm'));
  assert.match(env, new RegExp(`^MODEL_API_KEY=${MODEL_KEY}$`, 'm'));
  assert.match(env, /^APP_PRIVATE_KEY=-----BEGIN/m);
  assert.match(w.files.get(`${FOLDER}/config.local.yml`)?.text ?? '', /publicUrl: https:\/\/reviews\.example\.test/);
  const steps = nextSteps(answersOf(), APP, 'visto-ai');
  assert.deepEqual(w.lines.slice(-steps.length), steps);
  assert.deepEqual(w.calls.removed, []);
  assert.deepEqual(w.asked.map((a) => a.secret), [false, false, false, false, false, true, false]);
  assert.equal(w.asked.at(-1)?.question, 'Do you already run Postgres? (y/N)');
});

test('the team\'s own Postgres is asked for, kept secret, and gets no compose file', async () => {
  const w = world({ answers: OWN_DB });
  const s = await start(w);
  await s.back();
  assert.equal(await s.running, 0);
  assert.deepEqual([...w.files.keys()].sort(), [`${FOLDER}/.env`, `${FOLDER}/config.local.yml`]);
  assert.match(w.files.get(`${FOLDER}/.env`)?.text ?? '', new RegExp(`^DATABASE_URL=${DB_URL}$`, 'm'));
  assert.match(w.files.get(`${FOLDER}/config.local.yml`)?.text ?? '', /baseUrl: https:\/\/models\.example\.test\/v1\n/);
  assert.equal(w.asked.at(-1)?.secret, true);
  const steps = nextSteps(answersOf({ org: 'acme', baseUrl: 'https://models.example.test/v1', database: { own: true, url: DB_URL } }), APP, 'visto-ai');
  assert.deepEqual(w.lines.slice(-steps.length), steps);
});

test('an existing folder stops before any question', async () => {
  const w = world({ exists: true });
  assert.equal(await runSetup(AT, w.io), 2);
  assert.deepEqual(w.calls.made, [FOLDER]);
  assert.deepEqual(w.asked, []);
  assert.equal(w.lines.length, 1);
  assert.match(w.lines[0] ?? '', /visto-ai/);
  assert.deepEqual(w.calls.removed, []);
  assert.deepEqual(w.calls.at, []);
  assert.equal(w.calls.stops, 0);
});

test('input that is not a terminal stops before anything', async () => {
  const w = world({ interactive: false });
  assert.equal(await runSetup(AT, w.io), 2);
  assert.deepEqual(w.calls.made, []);
  assert.deepEqual(w.asked, []);
  assert.equal(w.lines.length, 1);
  assert.deepEqual(w.calls.removed, []);
  assert.equal(w.calls.stops, 0);
});

test('a refused answer is asked again with its reason', async () => {
  const w = world({ answers: ['http://x', ...ANSWERS] });
  const s = await start(w);
  await s.back();
  assert.equal(await s.running, 0);
  assert.equal(w.asked[0]?.question, w.asked[1]?.question);
  assert.equal(w.asked[2]?.question === w.asked[1]?.question, false);
  const refused = checkPublicUrl('http://x');
  assert.ok('problem' in refused);
  assert.equal(w.lines[0], refused.problem);
});

test('input closing at a prompt removes the folder and exits 130', async () => {
  const w = world({ answers: [URL_ANSWER, null] });
  assert.equal(await runSetup(AT, w.io), 130);
  assert.deepEqual(w.calls.removed, [FOLDER]);
  assert.equal(w.asked.length, 2);
  assert.deepEqual(w.calls.at, []);
  assert.equal(w.files.size, 0);
});

test('a stop during the questions removes the folder', async () => {
  const w = world({ answers: [URL_ANSWER] });
  void runSetup(AT, w.io);
  await settle();
  assert.equal(w.asked.length, 2);
  w.stop();
  assert.deepEqual(w.calls.removed, [FOLDER]);
  assert.equal(w.calls.stops, 1);
});

test('a stop while waiting for the browser removes the folder', async () => {
  const w = world();
  const s = await start(w);
  assert.notEqual(s.token, '');
  const before = [...w.lines];
  w.stop();
  assert.deepEqual(w.calls.removed, [FOLDER]);
  assert.equal(w.files.size, 0);
  assert.deepEqual(w.lines, before);
  // One handler only: the flow's is kept by the wizard, not registered.
  assert.equal(w.calls.stops, 1);
});

test('a stop after the folder is written removes nothing', async () => {
  const w = world();
  const s = await start(w);
  await s.back();
  assert.equal(await s.running, 0);
  w.stop();
  assert.deepEqual(w.calls.removed, []);
});

test('a write that fails removes the folder and prints the no-key lines', async () => {
  const w = world({ failOn: '.env' });
  const s = await start(w);
  await s.back();
  assert.equal(await s.running, 1);
  const text = w.lines.join('\n');
  assert.match(text, /failed: write_failed/);
  assert.match(text, /may now exist on GitHub with no private key/);
  assert.deepEqual(w.calls.removed, [FOLDER]);
  assert.ok(!text.includes('Copy the folder'));
});

test('the flow is told the given port and host', async () => {
  const w = world();
  const s = await start(w, { port: 47123, host: '0.0.0.0' });
  assert.deepEqual(w.calls.at, [{ port: 47123, host: '0.0.0.0' }]);
  await s.back();
  assert.equal(await s.running, 0);
});

test('no secret answer is echoed into out', async () => {
  const badKey = 'bad key with spaces';
  const w = world({ answers: [URL_ANSWER, 'Visto AI Acme', 'acme', 'acme/model-1', '', badKey, MODEL_KEY, 'y', DB_URL] });
  const s = await start(w);
  await s.back();
  assert.equal(await s.running, 0);
  const text = w.lines.join('\n');
  const refused = checkSecretValue(badKey);
  assert.ok('problem' in refused);
  assert.ok(w.lines.includes(refused.problem));
  for (const secret of [badKey, MODEL_KEY, DB_URL, 'pw-invented', HOOK_SECRET, 'AAAA', RANDOMS[0] ?? '']) {
    assert.ok(!text.includes(secret), `${secret} is not printed`);
  }
});
