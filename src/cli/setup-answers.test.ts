import test from 'node:test';
import assert from 'node:assert/strict';
import {
  checkAppName, checkBaseUrl, checkDatabaseUrl, checkModel, checkOrg, checkPublicUrl, checkSecretValue, webhookUrlOf,
} from './setup-answers.ts';

function problemOf(result: { value: string } | { problem: string }): string {
  assert.ok('problem' in result, 'expected a problem');
  return result.problem;
}

test('checkPublicUrl keeps only an https origin', () => {
  assert.deepEqual(checkPublicUrl('  https://reviews.example.test/ \n'), { value: 'https://reviews.example.test' });
  assert.deepEqual(checkPublicUrl('https://reviews.example.test:8443'), { value: 'https://reviews.example.test:8443' });
  for (const bad of [
    '', 'not a url', 'http://reviews.example.test', 'https://reviews.example.test/visto',
    'https://reviews.example.test/?a=1', 'https://reviews.example.test/#x', 'https://u:p@reviews.example.test',
  ]) assert.ok(problemOf(checkPublicUrl(bad)).length > 0, bad);
});

test('checkAppName follows the GitHub App name pattern', () => {
  assert.deepEqual(checkAppName(' Visto AI Acme '), { value: 'Visto AI Acme' });
  for (const bad of ['', '   ', 'a'.repeat(35), 'bad/name']) assert.ok('problem' in checkAppName(bad), bad);
});

test('checkOrg allows none or a login', () => {
  assert.deepEqual(checkOrg(''), { value: '' });
  assert.deepEqual(checkOrg(' acme-inc '), { value: 'acme-inc' });
  for (const bad of ['acme inc', 'acme/inc', 'a'.repeat(40)]) assert.ok('problem' in checkOrg(bad), bad);
});

test('checkModel needs one word', () => {
  assert.deepEqual(checkModel(' vendor/model-a\n'), { value: 'vendor/model-a' });
  for (const bad of ['', 'two words']) assert.ok('problem' in checkModel(bad), bad);
});

test('checkBaseUrl defaults to OpenRouter and drops a trailing slash', () => {
  assert.deepEqual(checkBaseUrl(''), { value: 'https://openrouter.ai/api/v1' });
  assert.deepEqual(checkBaseUrl('http://llm.internal:8000/v1/'), { value: 'http://llm.internal:8000/v1' });
  assert.deepEqual(checkBaseUrl('https://api.example.test'), { value: 'https://api.example.test' });
  for (const bad of ['ftp://x.example.test', 'nonsense', 'http:foo', 'https:/api.example.test', 'http://']) assert.ok('problem' in checkBaseUrl(bad), bad);
});

test('checkBaseUrl refuses a username or password, which fetch would refuse on every call', () => {
  for (const bad of ['https://user:pass@api.example.test/v1', 'https://user@api.example.test/v1', 'http://:pass@llm.internal:8000']) {
    assert.match(problemOf(checkBaseUrl(bad)), /username and password/, bad);
  }
});

test('checkSecretValue refuses characters a compose file would change', () => {
  assert.deepEqual(checkSecretValue('sk-or-v1-abc\n'), { value: 'sk-or-v1-abc' });
  for (const bad of ['', 'ab$c', 'a b', "a'b", 'a"b', 'a`b', 'a\\b']) assert.ok('problem' in checkSecretValue(bad), bad);
});

test('checkDatabaseUrl refuses addresses that point at the container itself', () => {
  assert.deepEqual(checkDatabaseUrl('postgres://u:p@db.internal:5432/visto'), { value: 'postgres://u:p@db.internal:5432/visto' });
  assert.deepEqual(checkDatabaseUrl('postgresql://u:p@db.internal/visto'), { value: 'postgresql://u:p@db.internal/visto' });
  for (const bad of [
    'postgres://u:p@localhost:5432/visto', 'postgres://u:p@127.0.0.1/visto', 'postgres://u:p@[::1]:5432/visto',
    'postgres://u:p@0.0.0.0/visto',
  ]) assert.match(problemOf(checkDatabaseUrl(bad)), /container/, bad);
  for (const bad of ['', 'mysql://u:p@db.internal/visto', 'postgres://', 'postgres://u:p@db.internal/vi sto']) {
    assert.ok('problem' in checkDatabaseUrl(bad), bad);
  }
  assert.ok('problem' in checkDatabaseUrl('postgres://u:p$@db.internal/visto'));
});

test('webhookUrlOf appends the webhook path', () => {
  assert.equal(webhookUrlOf('https://r.example.test'), 'https://r.example.test/webhooks/github');
});
