import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { generateKeyPairSync } from 'node:crypto';
import { parse } from 'yaml';
import { parseConfig, serviceConfig } from '../config/load.ts';
import type { CreatedApp } from '../forge/github/create-app.ts';
import { IMAGE, nextSteps, setupFiles } from './setup-files.ts';
import type { SetupAnswers } from './setup-files.ts';

const PEM = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
const app: CreatedApp = { id: 4242, slug: 'visto-ai-acme', name: 'Visto AI Acme', owner: 'acme', htmlUrl: 'https://github.com/apps/visto-ai-acme', pem: PEM, webhookSecret: 'whsec-invented-123' };
const answers: SetupAnswers = {
  publicUrl: 'https://reviews.example.test',
  appName: 'Visto AI Acme',
  org: null,
  model: 'acme/model-1',
  baseUrl: 'https://openrouter.ai/api/v1',
  modelKey: 'sk-invented-key-987',
  database: { own: false },
};
const own: SetupAnswers = { ...answers, database: { own: true, url: 'postgres://reviews:pw-invented@db.example.test:5432/visto' } };
const PASSWORD = 'dbpass-invented-555';

function file(files: ReturnType<typeof setupFiles>, name: string): string {
  const found = files.find((f) => f.name === name);
  assert.ok(found, `${name} is written`);
  return found.text;
}

function envOf(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const at = line.indexOf('=');
    if (at > 0) env[line.slice(0, at)] = line.slice(at + 1);
  }
  return env;
}

test('the written config starts the service: it passes serviceConfig with the written .env', () => {
  const files = setupFiles(answers, app, PASSWORD);
  const env = envOf(file(files, '.env'));
  const config = serviceConfig(parseConfig(file(files, 'config.local.yml'), env));
  assert.equal(config.dryRun, true);
  assert.equal(config.ui?.publicUrl, answers.publicUrl);
  assert.equal(config.app.id, String(app.id));
  assert.equal(env.DATABASE_URL, `postgres://postgres:${PASSWORD}@db:5432/visto`);
  assert.equal(env.POSTGRES_PASSWORD, PASSWORD);
  assert.equal(env.MODEL_API_KEY, answers.modelKey);
});

test('compose.yaml is the repository one, with the latest image and no build', () => {
  const written = parse(file(setupFiles(answers, app, PASSWORD), 'compose.yaml')) as { services: { app: Record<string, unknown> } };
  const repo = parse(readFileSync(new URL('../../compose.yaml', import.meta.url), 'utf8')) as { services: { app: Record<string, unknown> } };
  delete repo.services.app.build;
  repo.services.app.image = IMAGE;
  assert.deepEqual(written, repo);
  assert.equal(IMAGE, 'vistoaichecker/visto-ai:latest');
});

test('own Postgres: no compose.yaml, no POSTGRES_PASSWORD, the given DATABASE_URL, and a docker run step', () => {
  const files = setupFiles(own, app, PASSWORD);
  assert.deepEqual(files.map((f) => f.name).sort(), ['.env', 'config.local.yml']);
  const env = file(files, '.env');
  assert.ok(!env.includes('POSTGRES_PASSWORD'));
  assert.ok(!env.includes(PASSWORD));
  assert.equal(envOf(env).DATABASE_URL, 'postgres://reviews:pw-invented@db.example.test:5432/visto');
  const steps = nextSteps(own, app, 'visto-ai').join('\n');
  assert.ok(steps.includes('docker run -d --name visto-ai'));
  assert.ok(steps.includes('docker exec visto-ai npm run accounts'));
  assert.ok(!steps.includes('docker compose'));
});

test('only .env is secret, and no value spans a line', () => {
  const files = setupFiles(answers, app, PASSWORD);
  assert.deepEqual(files.filter((f) => f.secret).map((f) => f.name), ['.env']);
  const env = file(files, '.env');
  for (const line of env.trimEnd().split('\n')) assert.match(line, /^[A-Z_]+=[^\r]+$/);
  assert.ok(env.includes('APP_PRIVATE_KEY=-----BEGIN PRIVATE KEY-----\\n'));
  assert.equal(env.trimEnd().split('\n').length, 5);
});

test('no webhook secret: no WEBHOOK_SECRET line, and a step to set one comes first', () => {
  const bare = { ...app, webhookSecret: null };
  const env = file(setupFiles(answers, bare, PASSWORD), '.env');
  assert.ok(!env.includes('WEBHOOK_SECRET'));
  const steps = nextSteps(answers, bare, 'visto-ai');
  assert.match(steps[0]!, /webhook secret/i);
  assert.match(steps[0]!, /WEBHOOK_SECRET=/);
  assert.match(steps[1]!, /scp -r visto-ai/);
  assert.match(nextSteps(answers, app, 'visto-ai')[0]!, /scp -r visto-ai/);
});

test('the next steps never hold a secret', () => {
  for (const a of [answers, own]) {
    const text = nextSteps(a, app, 'visto-ai').join('\n');
    for (const secret of [a.modelKey, PASSWORD, PEM, PEM.split('\n')[1]!, app.webhookSecret!]) assert.ok(!text.includes(secret));
    assert.ok(text.includes(`${app.htmlUrl}/installations/new`));
    assert.ok(text.includes(`${a.publicUrl}/ui/`));
    assert.match(text, /dryRun: false/);
  }
});
