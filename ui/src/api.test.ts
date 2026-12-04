import { expect, test } from 'vitest';
import { createApi, RequestFailed } from './api.ts';
import type { SettingChanges, SettingsExport, SettingsSave, SettingsView } from './api-types.ts';

const VIEW: SettingsView = {
  now: '2026-03-01T10:00:00.000Z', started: '2026-03-01T09:00:00.000Z', version: 14, global: {}, defaults: {}, repositories: [],
  scorer: { on: false, waits: false }, endpoints: { model: 'https://llm.example.test/v1', scorer: null }, secrets: [], access: { publicUrl: 'https://visto.example.test', github: true, accounts: [], teams: [] },
};
const SAVE: SettingsSave = { version: 14, changes: [{ scope: 'global', path: 'learning', value: true }] };

test('the settings calls send what the service reads and read what it answers', async () => {
  const seen: [string, RequestInit | undefined][] = [];
  const answers: (() => Response)[] = [];
  const fetchFn = ((input: RequestInfo | URL, init?: RequestInit) => {
    seen.push([String(input), init]);
    const next = answers.shift();
    return next ? Promise.resolve(next()) : Promise.reject(new TypeError('Failed to fetch'));
  }) as typeof fetch;
  const api = createApi(fetchFn);
  const jsonOf = (status: number, value: unknown) => () =>
    new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
  const get = { method: 'GET', credentials: 'same-origin', headers: { accept: 'application/json' } };
  const issues = [{ scope: 'global', path: 'learning', message: 'must be on or off' }];
  const changes: SettingChanges = { changes: [], next: null };
  const exported: SettingsExport = { text: 'learning: true\n' };

  answers.push(
    jsonOf(200, VIEW), jsonOf(200, VIEW), jsonOf(200, { ...VIEW, restarting: true }), jsonOf(422, { error: 'invalid', issues }), jsonOf(409, { error: 'changed' }), jsonOf(422, { error: 'too_long' }),
    jsonOf(200, changes), jsonOf(200, changes), jsonOf(200, exported),
  );
  expect(await api.settings()).toEqual(VIEW);
  expect(await api.saveSettings('tok', SAVE)).toEqual({ kind: 'saved', view: VIEW, restarting: false });
  // The view keeps none of the answer's own field.
  expect(await api.saveSettings('tok', SAVE)).toEqual({ kind: 'saved', view: VIEW, restarting: true });
  expect(await api.saveSettings('tok', SAVE)).toEqual({ kind: 'invalid', issues });
  await expect(api.saveSettings('tok', SAVE)).rejects.toEqual(new RequestFailed(409, 'changed'));
  await expect(api.saveSettings('tok', SAVE)).rejects.toEqual(new RequestFailed(422, 'too_long'));
  expect(await api.settingChanges(8977)).toEqual(changes);
  expect(await api.settingChanges()).toEqual(changes);
  expect(await api.settingsExport()).toEqual(exported);

  const put = {
    method: 'PUT', credentials: 'same-origin',
    headers: { accept: 'application/json', 'content-type': 'application/json', 'x-visto-csrf': 'tok' }, body: JSON.stringify(SAVE),
  };
  expect(seen).toEqual([
    ['/api/settings', get],
    ['/api/settings', put], ['/api/settings', put], ['/api/settings', put], ['/api/settings', put], ['/api/settings', put],
    ['/api/settings/changes?before=8977', get],
    ['/api/settings/changes', get],
    ['/api/settings/export', get],
  ]);
});

test('the reads of the overview, repositories and memory ask their own paths, and a switch sends the token and the body', async () => {
  const seen: [string, RequestInit | undefined][] = [];
  const answers: (() => Response)[] = [];
  const fetchFn = ((input: RequestInfo | URL, init?: RequestInit) => {
    seen.push([String(input), init]);
    const next = answers.shift();
    return next ? Promise.resolve(next()) : Promise.reject(new TypeError('Failed to fetch'));
  }) as typeof fetch;
  const api = createApi(fetchFn);
  const jsonOf = (status: number, value: unknown) => () =>
    new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
  const get = { method: 'GET', credentials: 'same-origin', headers: { accept: 'application/json' } };
  const ok = { now: '2026-03-01T10:00:00.000Z' };

  answers.push(
    jsonOf(200, ok), jsonOf(200, ok), jsonOf(200, ok), jsonOf(200, ok), jsonOf(200, ok), jsonOf(200, ok), jsonOf(200, ok),
    jsonOf(200, { record: { id: 7 } }), jsonOf(403, { error: 'forbidden' }),
  );
  await api.overview(7);
  await api.health();
  await api.repositories();
  await api.quality('acme/shop', 'all');
  await api.quality('acme/we b', 30);
  await api.memory({});
  await api.memory({ kind: 'lesson', q: 'a b' });
  expect(seen.slice(0, 7)).toEqual([
    ['/api/overview?days=7', get], ['/api/health', get], ['/api/repositories', get],
    ['/api/repositories/acme/shop/quality?days=all', get], ['/api/repositories/acme/we%20b/quality?days=30', get],
    ['/api/memory', get], [expect.stringMatching(/^\/api\/memory\?kind=lesson&q=a(%20|\+)b$/), get],
  ]);

  expect(await api.switchMemory('t', 7, false)).toEqual({ record: { id: 7 } });
  expect(seen[7]).toEqual([
    '/api/memory/7',
    {
      method: 'PUT', credentials: 'same-origin', headers: { accept: 'application/json', 'content-type': 'application/json', 'x-visto-csrf': 't' },
      body: '{"on":false}',
    },
  ]);
  await expect(api.switchMemory('t', 7, true)).rejects.toEqual(new RequestFailed(403, 'forbidden'));
});

test('a guest comes in with a POST of its own, with no token and no body, answered 204', async () => {
  const seen: [string, RequestInit | undefined][] = [];
  const fetchFn = ((input: RequestInfo | URL, init?: RequestInit) => {
    seen.push([String(input), init]);
    return Promise.resolve(new Response(null, { status: 204 }));
  }) as typeof fetch;
  await expect(createApi(fetchFn).guest()).resolves.toBeUndefined();
  expect(seen).toEqual([['/api/auth/guest', { method: 'POST', credentials: 'same-origin', headers: { accept: 'application/json' } }]]);
});

test('decisions asks for the CSV of a repository with no token, with its range, and answers the file under the name the header gives', async () => {
  const seen: [string, RequestInit | undefined][] = [];
  const answers: Array<() => Response> = [
    () => new Response('a,b\r\n', { status: 200, headers: { 'content-type': 'text/csv', 'content-disposition': 'attachment; filename="decisions-acme-shop.csv"' } }),
    () => new Response('a,b\r\n', { status: 200, headers: { 'content-type': 'text/csv', 'content-disposition': 'attachment; filename="../x y.csv"' } }),
    () => new Response(JSON.stringify({ error: 'range_too_large' }), { status: 422, headers: { 'content-type': 'application/json' } }),
    () => new Response(JSON.stringify({ error: 'busy' }), { status: 503, headers: { 'content-type': 'application/json' } }),
  ];
  const api = createApi(((input: RequestInfo | URL, init?: RequestInit) => {
    seen.push([String(input), init]);
    return Promise.resolve(answers.shift()!());
  }) as typeof fetch);

  const first = await api.decisions('acme/shop', null);
  expect(first.name).toBe('decisions-acme-shop.csv');
  expect(first.file.size).toBe(5);
  expect(first.file.type).toBe('text/csv');
  const second = await api.decisions('acme/we b', { from: '2026-01-31', to: '2026-03-01' });
  expect(second.name).toBe('decisions.csv');
  expect(seen.map(([path]) => path)).toEqual([
    '/api/repositories/acme/shop/decisions.csv', '/api/repositories/acme/we%20b/decisions.csv?from=2026-01-31&to=2026-03-01',
  ]);
  for (const [, init] of seen) {
    expect(init?.method).toBe('GET');
    expect(init?.credentials).toBe('same-origin');
    expect(Object.keys(init?.headers ?? {})).not.toContain('x-visto-csrf');
  }
  await expect(api.decisions('acme/shop', null)).rejects.toEqual(new RequestFailed(422, 'range_too_large'));
  await expect(api.decisions('acme/shop', null)).rejects.toEqual(new RequestFailed(503, 'busy'));
});
