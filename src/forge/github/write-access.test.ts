import test from 'node:test';
import assert from 'node:assert/strict';
import type { AppAuth } from './app-auth.ts';
import { createGithubWriteAccess, WRITE_ACCESS_CALL_MS, WRITE_ACCESS_KEEP_MS, WRITE_ACCESS_KEPT } from './write-access.ts';

const REPO = { owner: 'acme', repo: 'shop' };
const auth: AppAuth = { appToken: () => 'jwt', installationToken: async (id) => `tok-${id}` };
const json = (value: unknown, status = 200): Response => new Response(JSON.stringify(value), { status });
const pathOf = (login: string): string => `/repos/acme/shop/collaborators/${login}/permission`;

/** Answers by path; an unknown one is 404. Records each request's path and Authorization header. */
function github(routes: Record<string, () => Response>, start = Date.parse('2026-03-01T10:00:00Z')) {
  const seen: Array<{ path: string; authorization: string | null }> = [];
  let now = start;
  const stub = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const path = String(url).replace('https://api.github.com', '');
    seen.push({ path, authorization: new Headers(init?.headers).get('authorization') });
    return (routes[path] ?? (() => json({ message: 'Not Found' }, 404)))();
  };
  const writeAccess = createGithubWriteAccess({ auth, fetch: stub as typeof fetch, clock: () => new Date(now) });
  return { seen, writeAccess, later: (ms: number) => { now += ms; } };
}

test('write and admin are access, with the installation token; maintain reads as write on GitHub', async () => {
  for (const permission of ['write', 'admin']) {
    const { writeAccess, seen } = github({ [pathOf('octo-lead')]: () => json({ permission, role_name: 'maintain' }) });
    assert.equal(await writeAccess(REPO, 'octo-lead', '99'), true, permission);
    assert.deepEqual(seen, [{ path: pathOf('octo-lead'), authorization: 'Bearer tok-99' }]);
  }
});

test('read and none are not access: everyone reads a public repository, and every member of the enterprise an internal one', async () => {
  for (const permission of ['read', 'none']) {
    const { writeAccess } = github({ [pathOf('passer-by')]: () => json({ permission, role_name: 'triage' }) });
    assert.equal(await writeAccess(REPO, 'passer-by', '99'), false, permission);
  }
});

test('a login GitHub does not know is not access', async () => {
  assert.equal(await github({}).writeAccess(REPO, 'ghost', '99'), false);
});

test('a login GitHub could not answer for is not access, and nothing is asked', async () => {
  for (const login of ['', 'tool[bot]', 'a/b', '../x', 'a b', 'x'.repeat(101)]) {
    const { writeAccess, seen } = github({});
    assert.equal(await writeAccess(REPO, login, '99'), false, login);
    assert.equal(seen.length, 0, login);
  }
  // A login of an Enterprise Managed User is asked.
  const { writeAccess, seen } = github({ [pathOf('jdoe_acme')]: () => json({ permission: 'write' }) });
  assert.equal(await writeAccess(REPO, 'jdoe_acme', '99'), true);
  assert.equal(seen.length, 1);
});

test('a refusal rejects with the status as its code, and an answer of another shape is refused', async () => {
  await assert.rejects(github({ [pathOf('octo-lead')]: () => json({ message: 'Forbidden' }, 403) }).writeAccess(REPO, 'octo-lead', '99'), /^Error: github_403$/);
  for (const broken of [{}, { permission: 3 }, []]) {
    await assert.rejects(github({ [pathOf('octo-lead')]: () => json(broken) }).writeAccess(REPO, 'octo-lead', '99'), /^Error: github_bad_response$/);
  }
});

test('an answer is kept for its time, by installation, repository and login in any letter case', async () => {
  const { writeAccess, seen, later } = github({
    [pathOf('octo-lead')]: () => json({ permission: 'write' }),
    [pathOf('Octo-Lead')]: () => json({ permission: 'write' }),
    [pathOf('passer-by')]: () => json({ permission: 'read' }),
  });
  assert.equal(await writeAccess(REPO, 'octo-lead', '99'), true);
  assert.equal(await writeAccess({ owner: 'ACME', repo: 'Shop' }, 'Octo-Lead', '99'), true);
  assert.equal(await writeAccess(REPO, 'passer-by', '99'), false);
  assert.equal(await writeAccess(REPO, 'passer-by', '99'), false);
  assert.equal(seen.length, 2);
  // Another installation is asked again.
  assert.equal(await writeAccess(REPO, 'octo-lead', '100'), true);
  assert.equal(seen.length, 3);
  // Past its time it is asked again.
  later(WRITE_ACCESS_KEEP_MS);
  assert.equal(await writeAccess(REPO, 'octo-lead', '99'), true);
  assert.equal(seen.length, 4);
});

test('a failure is not kept: the next call asks again', async () => {
  let status = 502;
  const { writeAccess, seen } = github({ [pathOf('octo-lead')]: () => (status === 200 ? json({ permission: 'write' }) : json({}, status)) });
  await assert.rejects(writeAccess(REPO, 'octo-lead', '99'), /^Error: github_502$/);
  status = 200;
  assert.equal(await writeAccess(REPO, 'octo-lead', '99'), true);
  // A 5xx is tried twice by the HTTP helper, then once more on the second call.
  assert.equal(seen.length, 3);
});

test('past the most answers kept, the oldest goes first', async () => {
  const routes: Record<string, () => Response> = {};
  for (let i = 0; i <= WRITE_ACCESS_KEPT; i += 1) routes[pathOf(`user-${i}`)] = () => json({ permission: 'write' });
  const { writeAccess, seen } = github(routes);
  for (let i = 0; i <= WRITE_ACCESS_KEPT; i += 1) await writeAccess(REPO, `user-${i}`, '99');
  assert.equal(seen.length, WRITE_ACCESS_KEPT + 1);
  await writeAccess(REPO, `user-${WRITE_ACCESS_KEPT}`, '99');
  assert.equal(seen.length, WRITE_ACCESS_KEPT + 1);
  await writeAccess(REPO, 'user-0', '99');
  assert.equal(seen.length, WRITE_ACCESS_KEPT + 2);
});

test('a request GitHub does not answer is cut at its own limit, tried once more, rejects as a network failure, and is not kept', async () => {
  const signals: Array<AbortSignal | null | undefined> = [];
  // Answers only by giving up when its signal aborts, as a hanging connection would.
  const hang = async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    signals.push(init?.signal);
    return new Promise<Response>((_resolve, reject) => { init?.signal?.addEventListener('abort', () => { reject(init.signal!.reason); }); });
  };
  const writeAccess = createGithubWriteAccess({ auth, fetch: hang as typeof fetch, clock: () => new Date(), callMs: 20 });
  const started = Date.now();
  await assert.rejects(writeAccess(REPO, 'octo-lead', '99'), /^Error: github_network$/);
  assert.ok(Date.now() - started < 2_000);
  assert.equal(signals.length, 2);
  assert.ok(signals.every((s) => s instanceof AbortSignal && s.aborted));
  // Nothing was kept: the next call asks again.
  await assert.rejects(writeAccess(REPO, 'octo-lead', '99'), /^Error: github_network$/);
  assert.equal(signals.length, 4);
});

test("the limit joins the caller's own signal rather than replacing it, and is WRITE_ACCESS_CALL_MS when not given", async () => {
  assert.equal(WRITE_ACCESS_CALL_MS, 5_000);
  const outer = new AbortController();
  let seen: AbortSignal | null | undefined;
  // A fetch that already carries a signal of its own, as the service's bounded fetch does around every GitHub call.
  const bounded = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    seen = init?.signal;
    return new Promise<Response>((resolve, reject) => {
      init?.signal?.addEventListener('abort', () => { reject(init.signal!.reason); });
      if (String(url).endsWith('/permission')) setTimeout(() => { resolve(json({ permission: 'write' })); }, 1);
    });
  };
  const writeAccess = createGithubWriteAccess({ auth, fetch: ((u: string | URL | Request, i?: RequestInit) => bounded(u, { ...i, signal: i?.signal ? AbortSignal.any([i.signal, outer.signal]) : outer.signal })) as typeof fetch, clock: () => new Date() });
  assert.equal(await writeAccess(REPO, 'octo-lead', '99'), true);
  assert.ok(seen instanceof AbortSignal && !seen.aborted);
});
