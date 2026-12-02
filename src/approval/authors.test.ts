import test from 'node:test';
import assert from 'node:assert/strict';
import { authorRefusal } from './authors.ts';

/** A team lookup that answers from `answers` (an Error rejects) and records each call. A team it does not hold answers false. */
function lookup(answers: Record<string, unknown> = {}) {
  const calls: Array<[string, string]> = [];
  const isTeamMember = async (team: string, login: string): Promise<boolean> => {
    calls.push([team, login]);
    const answer = answers[team];
    if (answer instanceof Error) throw answer;
    return (answer ?? false) as boolean;
  };
  return { calls, isTeamMember };
}

test('an empty list admits anyone', async () => {
  const l = lookup();
  assert.equal(await authorRefusal([], 'octo-dev', 'acme', l.isTeamMember), null);
  assert.deepEqual(l.calls, []);
});

test('a listed account admits, ignoring case', async () => {
  const l = lookup();
  assert.equal(await authorRefusal(['Octo-Lead'], 'octo-lead', 'acme', l.isTeamMember), null);
  assert.deepEqual(l.calls, []);
});

test('an account not listed is refused', async () => {
  assert.deepEqual(await authorRefusal(['octo-lead'], 'octo-dev', 'acme', lookup().isTeamMember), { code: 'author_not_listed' });
});

test('a member of a listed team is admitted', async () => {
  const l = lookup({ 'acme/core': true });
  assert.equal(await authorRefusal(['acme/core'], 'octo-dev', 'acme', l.isTeamMember), null);
  assert.deepEqual(l.calls, [['acme/core', 'octo-dev']]);
});

test('accounts are checked before teams', async () => {
  const l = lookup({ 'acme/core': true });
  assert.equal(await authorRefusal(['acme/core', 'octo-dev'], 'octo-dev', 'acme', l.isTeamMember), null);
  assert.deepEqual(l.calls, []);
});

test("a team of another organization is never read, and an owner's case does not matter", async () => {
  const other = lookup({ 'acme/core': true });
  assert.deepEqual(await authorRefusal(['acme/core'], 'octo-dev', 'other', other.isTeamMember), { code: 'author_not_listed' });
  assert.deepEqual(other.calls, []);
  const upper = lookup({ 'acme/core': true });
  assert.equal(await authorRefusal(['acme/core'], 'octo-dev', 'ACME', upper.isTeamMember), null);
  assert.deepEqual(upper.calls, [['acme/core', 'octo-dev']]);
});

test('a failed lookup, then a team that admits, is admitted', async () => {
  const l = lookup({ 'acme/a': new Error('github_403'), 'acme/b': true });
  assert.equal(await authorRefusal(['acme/a', 'acme/b'], 'octo-dev', 'acme', l.isTeamMember), null);
  assert.deepEqual(l.calls, [['acme/a', 'octo-dev'], ['acme/b', 'octo-dev']]);
});

test('a failed lookup and no admission cannot be read, with the first failure', async () => {
  const l = lookup({ 'acme/a': new Error('github_403'), 'acme/b': false, 'acme/c': new Error('github_500') });
  assert.deepEqual(await authorRefusal(['acme/a', 'acme/b', 'acme/c'], 'octo-dev', 'acme', l.isTeamMember), { code: 'author_unreadable', detail: 'github_403' });
  const odd = lookup({ 'acme/a': new Error('not a short code') });
  assert.deepEqual(await authorRefusal(['acme/a'], 'octo-dev', 'acme', odd.isTeamMember), { code: 'author_unreadable', detail: 'internal_error' });
});

test('a bot is never looked up, and is admitted only by its own login', async () => {
  const l = lookup({ 'acme/core': true });
  assert.deepEqual(await authorRefusal(['acme/core'], 'renovate[bot]', 'acme', l.isTeamMember), { code: 'author_not_listed' });
  assert.deepEqual(l.calls, []);
  assert.equal(await authorRefusal(['renovate[bot]'], 'renovate[bot]', 'acme', l.isTeamMember), null);
});

test('a login with an underscore is looked up', async () => {
  const l = lookup({ 'acme/core': true });
  assert.equal(await authorRefusal(['acme/core'], 'octo_acme', 'acme', l.isTeamMember), null);
  assert.deepEqual(l.calls, [['acme/core', 'octo_acme']]);
});

test('a lookup that answers anything but true is not membership', async () => {
  for (const answer of ['yes', 1, null, undefined, {}]) {
    const l = lookup({ 'acme/core': answer });
    assert.deepEqual(await authorRefusal(['acme/core'], 'octo-dev', 'acme', l.isTeamMember), { code: 'author_not_listed' }, String(answer));
  }
});

test('a misread list or author is never admitted', async () => {
  const unreadable = { code: 'author_unreadable', detail: 'internal_error' };
  const l = lookup({ 'acme/core': true });
  for (const list of [undefined, 'x', [42], null, {}] as unknown[]) {
    assert.deepEqual(await authorRefusal(list as string[], 'octo-dev', 'acme', l.isTeamMember), unreadable, JSON.stringify(list));
  }
  for (const author of ['', undefined, null, 42] as unknown[]) {
    assert.deepEqual(await authorRefusal(['octo-lead'], author as string, 'acme', l.isTeamMember), unreadable, String(author));
  }
  assert.deepEqual(l.calls, []);
});

test('ghost, the author of a deleted or unreadable account, is never admitted and never looked up', async () => {
  const l = lookup({ 'acme/core': true });
  assert.deepEqual(await authorRefusal(['ghost'], 'ghost', 'acme', l.isTeamMember), { code: 'author_not_listed' });
  assert.deepEqual(await authorRefusal(['Ghost', 'acme/core'], 'GHOST', 'acme', l.isTeamMember), { code: 'author_not_listed' });
  assert.deepEqual(l.calls, []);
});
