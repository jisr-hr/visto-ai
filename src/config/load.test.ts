import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { generateKeyPairSync } from 'node:crypto';
import {
  APPROVAL_OFF, ConfigError, GATE_OFF, approvalOf, approvalTeamsOf, approvalUseOf, contractFile, gateUseOf, githubSignInOn, parseConfig, parseDocument, readYaml, repoConfigFor, repoSettingsFor, serviceConfig,
} from './load.ts';
import type { DeploymentConfig, RepoSettings } from './load.ts';
import { DEFAULT_INSTRUCTION_FILES } from './schema.ts';

const minimal = 'model:\n  apiKey: { env: MODEL_KEY }\n  model: vendor/model-a\n';

test('defaults', () => {
  const c = parseConfig(minimal, { MODEL_KEY: 'k' });
  assert.equal(c.model.baseUrl, 'https://openrouter.ai/api/v1');
  assert.equal(c.model.apiKey, 'k');
  assert.deepEqual(c.limits, { inputTokensPerCall: 200000, batchesPerReview: 6, spendPerDay: 50, queueConcurrency: 2 });
  assert.equal(c.model.timeoutSeconds, 240);
});

test('an unknown key is an error that names it', () => {
  assert.throws(
    () => parseConfig(minimal + 'modle: {}\n', { MODEL_KEY: 'k' }),
    (e: ConfigError) => e.issues.some((i) => i.includes('modle')),
  );
});

test('a missing secret names its variable and never prints a value', () => {
  assert.throws(
    () => parseConfig(minimal, { OTHER_KEY: 'sk-other-value-77' }),
    (e: ConfigError) =>
      e.issues.join().includes('MODEL_KEY') && !e.message.includes('sk-other-value-77') && !e.issues.join().includes('sk-other-value-77'),
  );
});

test('a secret written inline is rejected and never printed', () => {
  assert.throws(
    () => parseConfig('model:\n  apiKey: sk-inline\n  model: m\n', {}),
    (e: ConfigError) => e instanceof ConfigError && !e.message.includes('sk-inline') && !e.issues.join().includes('sk-inline'),
  );
});

test('effort fragments pass through untouched', () => {
  const c = parseConfig(minimal + '  effort:\n    elevated: { reasoning: { effort: high } }\n', { MODEL_KEY: 'k' });
  assert.deepEqual(c.model.effort.elevated, { reasoning: { effort: 'high' } });
});

test('repository overrides fall back to defaults', () => {
  const c = parseConfig(minimal + 'repositories:\n  overrides:\n    acme/shop: { primaryBranches: [trunk] }\n', { MODEL_KEY: 'k' });
  assert.deepEqual(repoConfigFor(c, 'acme/shop').primaryBranches, ['trunk']);
  assert.deepEqual(repoConfigFor(c, 'acme/other').primaryBranches, ['main', 'master']);
});

test('the example file parses', () => {
  const text = readFileSync(new URL('../../config.example.yml', import.meta.url), 'utf8');
  const c = parseConfig(text, { OPENROUTER_API_KEY: 'k' });
  assert.equal(c.model.apiKey, 'k');
});

// Removes the "# " after the indent of `first` from that line and from the commented lines that follow it at that indent.
function uncomment(text: string, first: string): string {
  const lines = text.split('\n');
  const start = lines.indexOf(first);
  assert.notEqual(start, -1, first);
  const indent = first.slice(0, first.indexOf('#'));
  for (let i = start; i < lines.length && lines[i]!.startsWith(`${indent}#`); i += 1) {
    lines[i] = indent + lines[i]!.slice(indent.length).replace(/^# ?/, '');
  }
  return lines.join('\n');
}
const example = (): string => readFileSync(new URL('../../config.example.yml', import.meta.url), 'utf8');
const exampleEnv = { OPENROUTER_API_KEY: 'k', SCORER_API_KEY: 'scorer-key' };

test('the example file as shipped names no scorer and has a threshold of 70', () => {
  const c = parseConfig(example(), exampleEnv);
  assert.equal(c.scorer, null);
  assert.equal(c.repositories.defaults.scoreThreshold, 70);
});

test('the example with its scorer block switched on is refused until its threshold is written', () => {
  const withScorer = uncomment(example(), '# scorer:');
  assert.throws(
    () => parseConfig(withScorer, exampleEnv),
    (e: ConfigError) => e.issues.includes('repositories.defaults.score.threshold: must be written when scorer is set'),
  );
  const c = parseConfig(uncomment(withScorer, '    # score:'), exampleEnv);
  assert.notEqual(c.scorer, null);
  assert.equal(c.repositories.defaults.scoreThreshold, 70);
});

test('a YAML syntax error never echoes file text', () => {
  const text = 'model:\n  apiKey: sk-SECRET123\n  model: [m\n';
  assert.throws(
    () => parseConfig(text, {}),
    (e: ConfigError) => e instanceof ConfigError && !e.message.includes('SECRET123') && !e.issues.join().includes('SECRET123') && !e.issues.join().includes('[m'),
  );
});

test('model.timeoutSeconds is at most 300', () => {
  assert.equal(parseConfig(minimal + '  timeoutSeconds: 300\n', { MODEL_KEY: 'k' }).model.timeoutSeconds, 300);
  assert.throws(
    () => parseConfig(minimal + '  timeoutSeconds: 301\n', { MODEL_KEY: 'k' }),
    (e: ConfigError) => e.issues.some((i) => i.startsWith('model.timeoutSeconds')),
  );
});

test('limits.inputTokensPerCall is at least 10,000', () => {
  const at = (n: number): string => `${minimal}limits:\n  inputTokensPerCall: ${n}\n`;
  assert.equal(parseConfig(at(10_000), { MODEL_KEY: 'k' }).limits.inputTokensPerCall, 10_000);
  assert.throws(() => parseConfig(at(9_999), { MODEL_KEY: 'k' }), (e: ConfigError) => e.issues.some((i) => i.startsWith('limits.inputTokensPerCall')));
});

test('model.baseUrl must be an http or https URL', () => {
  const at = (url: string): string => `${minimal}  baseUrl: '${url}'\n`;
  assert.equal(parseConfig(at('http://localhost:8080/v1'), { MODEL_KEY: 'k' }).model.baseUrl, 'http://localhost:8080/v1');
  assert.equal(parseConfig(at('https://models.example.test/api'), { MODEL_KEY: 'k' }).model.baseUrl, 'https://models.example.test/api');
  for (const bad of ['not a url', 'ftp://models.example.test', 'file:///etc/models', 'javascript:alert(1)', '//models.example.test']) {
    assert.throws(() => parseConfig(at(bad), { MODEL_KEY: 'k' }), (e: ConfigError) => e.issues.some((i) => i.startsWith('model.baseUrl')) && !e.message.includes(bad), bad);
  }
});

const score = (body: string) => minimal + `repositories:\n  defaults: { score: ${body} }\n`;
const threshold = (name: string) => repoConfigFor(parseConfig(minimal, { MODEL_KEY: 'k' }), name).scoreThreshold;

test('the threshold defaults to 70', () => assert.equal(threshold('acme/shop'), 70));

test('a repository can lower it', () => {
  const c = parseConfig(
    minimal + 'repositories:\n  defaults: { score: { threshold: 80 } }\n  overrides:\n    acme/shop: { score: { threshold: 40 } }\n',
    { MODEL_KEY: 'k' },
  );
  assert.equal(repoConfigFor(c, 'acme/shop').scoreThreshold, 40);
  assert.equal(repoConfigFor(c, 'acme/other').scoreThreshold, 80);
});

test('an override that sets only primaryBranches keeps the default threshold', () => {
  const c = parseConfig(minimal + 'repositories:\n  overrides:\n    acme/shop: { primaryBranches: [trunk] }\n', { MODEL_KEY: 'k' });
  assert.deepEqual(repoConfigFor(c, 'acme/shop'), { primaryBranches: ['trunk'], scoreThreshold: 70, instructionFiles: [...DEFAULT_INSTRUCTION_FILES] });
});

test('0, 101, 69.5 and an unknown key in score are errors', () => {
  for (const body of ['{ threshold: 0 }', '{ threshold: 101 }', '{ threshold: 69.5 }', '{ threshold: 70, auto: true }']) {
    assert.throws(
      () => parseConfig(score(body), { MODEL_KEY: 'k' }),
      (e: ConfigError) => e instanceof ConfigError && e.issues.some((i) => i.startsWith('repositories.defaults.score')),
      body,
    );
  }
  assert.throws(
    () => parseConfig(minimal + 'repositories:\n  overrides:\n    acme/shop: { score: { threshold: 101 } }\n', { MODEL_KEY: 'k' }),
    (e: ConfigError) => e.issues.some((i) => i.startsWith('repositories.overrides.acme/shop.score')),
  );
});

test('a repository override applies whatever the letter case of the name', () => {
  const c = parseConfig(minimal + 'repositories:\n  overrides:\n    Acme/Shop: { score: { threshold: 40 } }\n', { MODEL_KEY: 'k' });
  assert.equal(repoConfigFor(c, 'acme/shop').scoreThreshold, 40);
  assert.equal(repoConfigFor(c, 'ACME/SHOP').scoreThreshold, 40);
  assert.equal(repoConfigFor(c, 'acme/other').scoreThreshold, 70);
});

test('two override keys that differ only by letter case are refused', () => {
  assert.throws(
    () => parseConfig(minimal + 'repositories:\n  overrides:\n    acme/shop: { score: { threshold: 40 } }\n    Acme/Shop: { score: { threshold: 90 } }\n', { MODEL_KEY: 'k' }),
    (e: ConfigError) => e instanceof ConfigError && e.issues.some((i) => i.startsWith('repositories.overrides')),
  );
});

const withScorer = minimal + 'scorer:\n  apiKey: { env: SCORER_KEY }\n  model: vendor/decider\n';
const writtenThreshold = 'repositories:\n  defaults:\n    score:\n      threshold: 80\n';
const scorerEnv = { MODEL_KEY: 'k', SCORER_KEY: 'scorer-secret-value' };

test('without a scorer block the scorer is null', () => {
  assert.equal(parseConfig(minimal, { MODEL_KEY: 'k' }).scorer, null);
});

test('a scorer block with the threshold written gets its defaults and its resolved key', () => {
  const c = parseConfig(withScorer + writtenThreshold, scorerEnv);
  assert.deepEqual(c.scorer, {
    baseUrl: 'https://openrouter.ai/api/alpha',
    apiKey: 'scorer-secret-value',
    model: 'vendor/decider',
    timeoutSeconds: 60,
  });
});

test('the review model gets the contract without block scores when a scorer is named, and both files exist', () => {
  const plain = contractFile(parseConfig(minimal, { MODEL_KEY: 'k' }));
  const scored = contractFile(parseConfig(withScorer + writtenThreshold, scorerEnv));
  assert.equal(plain, 'review-contract.md');
  assert.equal(scored, 'review-contract-scorer.md');
  for (const name of [plain, scored]) assert.ok(existsSync(new URL(`../../contract/${name}`, import.meta.url)), name);
});

test('a scorer key that is not set names its variable and prints no value', () => {
  for (const env of [{ MODEL_KEY: 'k' }, { MODEL_KEY: 'k', SCORER_KEY: '' }]) {
    assert.throws(
      () => parseConfig(withScorer + writtenThreshold, env),
      (e: ConfigError) => e.issues.includes('scorer.apiKey: environment variable SCORER_KEY is not set'),
    );
  }
});

test('an unknown key inside scorer is an error that names it', () => {
  assert.throws(
    () => parseConfig(withScorer + '  temperature: 0\n' + writtenThreshold, scorerEnv),
    (e: ConfigError) => e.issues.some((i) => i.startsWith('scorer') && i.includes('temperature')),
  );
});

test('scorer.baseUrl must be an http or https URL', () => {
  assert.throws(
    () => parseConfig(withScorer + '  baseUrl: ftp://x\n' + writtenThreshold, scorerEnv),
    (e: ConfigError) => e.issues.some((i) => i.startsWith('scorer.baseUrl') && !i.includes('ftp')),
  );
});

test('a scorer without a written threshold is refused and the message echoes no value', () => {
  assert.throws(
    () => parseConfig(withScorer, scorerEnv),
    (e: ConfigError) =>
      e.issues.includes('repositories.defaults.score.threshold: must be written when scorer is set') &&
      !e.message.includes('scorer-secret-value'),
  );
});

test('a threshold written only in an override does not satisfy the scorer rule', () => {
  const override = 'repositories:\n  overrides:\n    acme/shop:\n      score:\n        threshold: 80\n';
  assert.throws(
    () => parseConfig(withScorer + override, scorerEnv),
    (e: ConfigError) => e.issues.includes('repositories.defaults.score.threshold: must be written when scorer is set'),
  );
});

test('the threshold is not required while no scorer is named', () => {
  assert.equal(parseConfig(minimal, { MODEL_KEY: 'k' }).repositories.defaults.scoreThreshold, 70);
});

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
const service = minimal + 'app:\n  id: 12345\n  privateKey: { env: APP_KEY }\n  webhookSecret: { env: HOOK }\ndatabase:\n  url: { env: DB_URL }\ndryRun: true\n';
const serviceEnv = { MODEL_KEY: 'k', APP_KEY: PEM, HOOK: 'hook-secret-value', DB_URL: 'postgres://u:db-password-value@db:5432/visto' };

test('without the service blocks app and database are null and the port is 8080', () => {
  const c = parseConfig(minimal, { MODEL_KEY: 'k' });
  assert.equal(c.app, null);
  assert.equal(c.database, null);
  assert.deepEqual(c.server, { port: 8080 });
});

test('the service blocks resolve their secrets', () => {
  const c = parseConfig(service, serviceEnv);
  assert.deepEqual(c.app, { id: '12345', privateKey: PEM, webhookSecret: 'hook-secret-value' });
  assert.equal(c.database?.url, serviceEnv.DB_URL);
});

test('server.port is read and must be a port number', () => {
  assert.equal(parseConfig(minimal + 'server:\n  port: 9000\n', { MODEL_KEY: 'k' }).server.port, 9000);
  for (const body of ['port: 0', 'port: 65536', 'port: 80.5', 'port: 80\n  host: x']) {
    assert.throws(
      () => parseConfig(minimal + `server:\n  ${body}\n`, { MODEL_KEY: 'k' }),
      (e: ConfigError) => e instanceof ConfigError && e.issues.some((i) => i.startsWith('server')),
      body,
    );
  }
});

test('an unset service variable names itself', () => {
  assert.throws(
    () => parseConfig(service, { MODEL_KEY: 'k', APP_KEY: PEM, DB_URL: serviceEnv.DB_URL }),
    (e: ConfigError) => e.issues.includes('app.webhookSecret: environment variable HOOK is not set'),
  );
  assert.throws(
    () => parseConfig(service, { MODEL_KEY: 'k', APP_KEY: PEM, HOOK: 'hook-secret-value' }),
    (e: ConfigError) => e.issues.includes('database.url: environment variable DB_URL is not set'),
  );
});

test('the database URL must be a postgres URL and is never printed', () => {
  assert.throws(
    () => parseConfig(service, { ...serviceEnv, DB_URL: 'mysql://u:db-password-value@db/x' }),
    (e: ConfigError) => e.issues.includes('database.url: must be a postgres URL') && !e.message.includes('db-password-value'),
  );
  for (const url of ['postgres://u:p@db/x', 'postgresql://u:p@db/x']) {
    assert.equal(parseConfig(service, { ...serviceEnv, DB_URL: url }).database?.url, url);
  }
});

test('a webhook secret written inline is rejected and never printed', () => {
  assert.throws(
    () => parseConfig(minimal + 'app:\n  webhookSecret: hook-secret-value\n', serviceEnv),
    (e: ConfigError) => e instanceof ConfigError && !e.message.includes('hook-secret-value'),
  );
});

test('an unknown key inside app or database names the key', () => {
  assert.throws(
    () => parseConfig(service + 'app2: {}\n', serviceEnv),
    (e: ConfigError) => e.issues.some((i) => i.includes('app2')),
  );
  assert.throws(
    () => parseConfig(minimal + 'app:\n  id: 12345\n  privateKey: { env: APP_KEY }\n  webhookSecret: { env: HOOK }\n  appId: 1\n', serviceEnv),
    (e: ConfigError) => e.issues.some((i) => i.startsWith('app') && i.includes('appId')),
  );
  assert.throws(
    () => parseConfig(minimal + 'database:\n  url: { env: DB_URL }\n  pool: 5\n', serviceEnv),
    (e: ConfigError) => e.issues.some((i) => i.startsWith('database') && i.includes('pool')),
  );
});

test('serviceConfig names each missing block and returns a complete config', () => {
  assert.throws(
    () => serviceConfig(parseConfig(`${minimal}dryRun: true\n`, { MODEL_KEY: 'k' })),
    (e: ConfigError) =>
      e instanceof ConfigError &&
      JSON.stringify(e.issues) === JSON.stringify(['app: required to run the service', 'database: required to run the service']),
  );
  const c = parseConfig(service, serviceEnv);
  assert.equal(serviceConfig(c), c);
});

test('the example file has no service blocks as shipped, and loads with them switched on', () => {
  const shipped = parseConfig(example(), exampleEnv);
  assert.equal(shipped.dryRun, true);
  assert.equal(shipped.app, null);
  assert.equal(shipped.database, null);
  assert.deepEqual(shipped.server, { port: 8080 });
  const text = uncomment(example(), '# app:');
  const env = { ...exampleEnv, APP_PRIVATE_KEY: PEM, ALERT_WEBHOOK_URL: 'https://alerts.example.test/in/abc', WEBHOOK_SECRET: 'hook-secret-value', DATABASE_URL: 'postgres://u:p@db:5432/visto' };
  const c = parseConfig(text, env);
  assert.equal(c.app?.webhookSecret, 'hook-secret-value');
  assert.equal(c.alerts?.webhook, env.ALERT_WEBHOOK_URL);
  assert.equal(c.database?.url, env.DATABASE_URL);
  assert.equal(c.server.port, 8080);
});

const SERVICE_YAML = `
model: { apiKey: { env: MODEL_KEY }, model: m }
app: { id: 12345, privateKey: { env: APP_KEY }, webhookSecret: { env: HOOK } }
database: { url: { env: DB } }
dryRun: true
`;
const ENV = { MODEL_KEY: 'k', APP_KEY: PEM, HOOK: 's', DB: 'postgres://u:p@db:5432/visto', AUDIT: 'audit-key-for-tests-only-0123456789' };

test('the app block carries the id as text, the key and the secret', () => {
  assert.deepEqual(parseConfig(SERVICE_YAML, ENV).app, { id: '12345', privateKey: PEM, webhookSecret: 's' });
});
test('a private key written on one line with backslash-n is read as its lines', () => {
  assert.equal(parseConfig(SERVICE_YAML, { ...ENV, APP_KEY: PEM.replaceAll('\n', '\\n') }).app?.privateKey, PEM);
});
test('a private key that is not an RSA key is refused and never printed', () => {
  const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
  for (const value of ['not-a-key-value', ec]) {
    assert.throws(() => parseConfig(SERVICE_YAML, { ...ENV, APP_KEY: value }), (e: unknown) =>
      e instanceof ConfigError && e.issues.length === 1 && e.issues[0] === 'app.privateKey: must be an RSA private key in PEM form'
      && !e.message.includes('not-a-key-value'));
  }
});
test('an app block without an id or a key is refused', () => {
  const yaml = SERVICE_YAML.replace('id: 12345, privateKey: { env: APP_KEY }, ', '');
  assert.throws(() => parseConfig(yaml, ENV), ConfigError);
});
test('what this plan adds has these defaults', () => {
  const c = parseConfig('model: { apiKey: { env: MODEL_KEY }, model: m }', ENV);
  assert.equal(c.dryRun, true);
  assert.equal(c.alerts, null);
  assert.deepEqual(c.limits, { inputTokensPerCall: 200000, batchesPerReview: 6, spendPerDay: 50, queueConcurrency: 2 });
  assert.deepEqual(c.repositories.defaults.ignoredAuthors, ['dependabot[bot]']);
  assert.deepEqual(c.repositories.defaults.baseBranches, []);
});
test('the alert webhook is read by reference, must be an http or https URL, and is never printed', () => {
  const yaml = `${SERVICE_YAML}alerts: { webhook: { env: HOOK_URL } }\n`;
  assert.deepEqual(parseConfig(yaml, { ...ENV, HOOK_URL: 'https://alerts.example.test/in/abc' }).alerts, { webhook: 'https://alerts.example.test/in/abc' });
  assert.throws(() => parseConfig(yaml, { ...ENV, HOOK_URL: 'ftp://alerts.example.test/abc' }), (e: unknown) =>
    e instanceof ConfigError && e.issues[0] === 'alerts.webhook: must be an http or https URL' && !e.message.includes('alerts.example.test'));
});
test('the queue concurrency is a whole number from 1 to 20, and the daily limit is positive', () => {
  for (const limits of ['{ queueConcurrency: 0 }', '{ queueConcurrency: 21 }', '{ queueConcurrency: 1.5 }', '{ spendPerDay: 0 }']) {
    assert.throws(() => parseConfig(`${SERVICE_YAML}limits: ${limits}\n`, ENV), ConfigError);
  }
});
test('a config with no dryRun key is in dry run, and only dryRun: false leaves it', () => {
  const none = SERVICE_YAML.replace('dryRun: true\n', '');
  assert.equal(serviceConfig(parseConfig(none, ENV)).dryRun, true);
  assert.equal(serviceConfig(parseConfig(none + 'dryRun: false\n', ENV)).dryRun, false);
  assert.throws(() => parseConfig(none + 'dryRun: no\n', ENV), ConfigError);
});
test('serviceConfig accepts a config in dry run and one out of it, and still names a missing block', () => {
  assert.equal(serviceConfig(parseConfig(SERVICE_YAML, ENV)).dryRun, true);
  assert.equal(serviceConfig(parseConfig(SERVICE_YAML.replace('dryRun: true', 'dryRun: false'), ENV)).dryRun, false);
  assert.throws(
    () => serviceConfig(parseConfig('model: { apiKey: { env: MODEL_KEY }, model: m }\ndryRun: false\n', ENV)),
    (e: unknown) => e instanceof ConfigError && JSON.stringify(e.issues) === JSON.stringify(['app: required to run the service', 'database: required to run the service']),
  );
});
test('repoSettingsFor applies an override key by key, and repoConfigFor still returns the keys the engine reads', () => {
  const c = parseConfig(`${SERVICE_YAML}repositories:\n  overrides:\n    Acme/Shop: { baseBranches: [main], ignoredAuthors: [] }\n`, ENV);
  assert.deepEqual(repoSettingsFor(c, 'acme/shop'), { primaryBranches: ['main', 'master'], scoreThreshold: 70, ignoredAuthors: [], baseBranches: ['main'], newHead: null, inlineNotes: false, instructionFiles: [...DEFAULT_INSTRUCTION_FILES], gate: GATE_OFF });
  assert.deepEqual(repoSettingsFor(c, 'acme/other').ignoredAuthors, ['dependabot[bot]']);
  assert.deepEqual(repoConfigFor(c, 'acme/shop'), { primaryBranches: ['main', 'master'], scoreThreshold: 70, instructionFiles: [...DEFAULT_INSTRUCTION_FILES] });
});
test('how a new head is reviewed can be set for all repositories or for one, and is not set otherwise', () => {
  const unset = parseConfig(SERVICE_YAML, ENV);
  assert.equal(repoSettingsFor(unset, 'acme/shop').newHead, null);
  const all = parseConfig(`${SERVICE_YAML}repositories:\n  defaults: { newHead: full }\n`, ENV);
  assert.deepEqual([repoSettingsFor(all, 'acme/shop').newHead, repoSettingsFor(all, 'acme/other').newHead], ['full', 'full']);
  const one = parseConfig(`${SERVICE_YAML}repositories:\n  defaults: { newHead: full }\n  overrides:\n    acme/shop: { newHead: incremental }\n`, ENV);
  assert.deepEqual([repoSettingsFor(one, 'acme/shop').newHead, repoSettingsFor(one, 'acme/other').newHead], ['incremental', 'full']);
  const onlyOne = parseConfig(`${SERVICE_YAML}repositories:\n  overrides:\n    acme/shop: { newHead: full }\n`, ENV);
  assert.deepEqual([repoSettingsFor(onlyOne, 'acme/shop').newHead, repoSettingsFor(onlyOne, 'acme/other').newHead], ['full', null]);
});
test('another word for newHead is refused', () => {
  for (const yaml of [`${SERVICE_YAML}repositories:\n  defaults: { newHead: recheck }\n`, `${SERVICE_YAML}repositories:\n  overrides:\n    acme/shop: { newHead: partial }\n`]) {
    assert.throws(() => parseConfig(yaml, ENV), (e: unknown) => e instanceof ConfigError && e.issues.some((i) => i.includes('newHead')));
  }
});
test('inline notes are off unless the config switches them on, for all repositories or for one', () => {
  const unset = parseConfig(SERVICE_YAML, ENV);
  assert.equal(repoSettingsFor(unset, 'acme/shop').inlineNotes, false);
  const all = parseConfig(`${SERVICE_YAML}repositories:\n  defaults: { score: { inlineNotes: true } }\n`, ENV);
  assert.deepEqual([repoSettingsFor(all, 'acme/shop').inlineNotes, repoSettingsFor(all, 'acme/other').inlineNotes], [true, true]);
  assert.equal(repoSettingsFor(all, 'acme/shop').scoreThreshold, 70);
  const one = parseConfig(`${SERVICE_YAML}repositories:\n  defaults: { score: { inlineNotes: true } }\n  overrides:\n    acme/shop: { score: { inlineNotes: false } }\n`, ENV);
  assert.deepEqual([repoSettingsFor(one, 'acme/shop').inlineNotes, repoSettingsFor(one, 'acme/other').inlineNotes], [false, true]);
  const onlyOne = parseConfig(`${SERVICE_YAML}repositories:\n  overrides:\n    acme/shop: { score: { inlineNotes: true } }\n`, ENV);
  assert.deepEqual([repoSettingsFor(onlyOne, 'acme/shop').inlineNotes, repoSettingsFor(onlyOne, 'acme/other').inlineNotes], [true, false]);
});
test('a value for inlineNotes that is not true or false is refused', () => {
  assert.throws(
    () => parseConfig(`${SERVICE_YAML}repositories:\n  defaults: { score: { inlineNotes: 'yes' } }\n`, ENV),
    (e: unknown) => e instanceof ConfigError && e.issues.some((i) => i.includes('repositories.defaults.score.inlineNotes')),
  );
  assert.throws(
    () => parseConfig(`${SERVICE_YAML}repositories:\n  overrides:\n    acme/shop: { score: { inlineNotes: 1 } }\n`, ENV),
    (e: unknown) => e instanceof ConfigError && e.issues.some((i) => i.includes('inlineNotes')),
  );
  for (const yaml of [`${SERVICE_YAML}repositories:\n  defaults: { score: { inlineNotes: null } }\n`, `${SERVICE_YAML}repositories:\n  overrides:\n    acme/shop: { score: { inlineNotes: null } }\n`]) {
    assert.throws(() => parseConfig(yaml, ENV), (e: unknown) => e instanceof ConfigError && e.issues.some((i) => i.includes('inlineNotes')), yaml);
  }
});
test('an unknown key beside inlineNotes is refused', () => {
  for (const yaml of [`${SERVICE_YAML}repositories:\n  defaults: { score: { inlineNotes: true, inlineNote: true } }\n`, `${SERVICE_YAML}repositories:\n  overrides:\n    acme/shop: { score: { inlineNotes: true, notes: 1 } }\n`]) {
    assert.throws(() => parseConfig(yaml, ENV), (e: unknown) => e instanceof ConfigError && e.issues.some((i) => i.includes('score')), yaml);
  }
});
test('an override that writes only a threshold keeps the notes of the defaults', () => {
  const c = parseConfig(`${SERVICE_YAML}repositories:\n  defaults: { score: { inlineNotes: true } }\n  overrides:\n    acme/shop: { score: { threshold: 50 } }\n`, ENV);
  assert.deepEqual([repoSettingsFor(c, 'acme/shop').inlineNotes, repoSettingsFor(c, 'acme/shop').scoreThreshold], [true, 50]);
});
test('the example with its score block switched on turns inline notes off, as written', () => {
  const c = parseConfig(uncomment(example(), '    # score:'), exampleEnv);
  assert.equal(c.repositories.defaults.inlineNotes, false);
  assert.match(example(), /^ {4}# {3}inlineNotes: false$/m);
});

const GATE_ISSUE = 'must name at least one branch when the gate is enabled';
const issuesOf = (yaml: string): string[] => {
  try {
    parseConfig(yaml, ENV);
  } catch (e) {
    if (e instanceof ConfigError) return e.issues;
    throw e;
  }
  return [];
};
test('the gate is off unless a repository switches it on, and an override replaces only the keys it sets', () => {
  assert.deepEqual(parseConfig(SERVICE_YAML, ENV).repositories.defaults.gate, GATE_OFF);
  const c = parseConfig(
    `${SERVICE_YAML}repositories:\n  defaults: { gate: { enabled: true, branches: [main], mode: bypass } }\n  overrides:\n    acme/shop: { gate: { branches: [main, release] } }\n`,
    ENV,
  );
  const shop = repoSettingsFor(c, 'Acme/Shop').gate;
  assert.deepEqual([shop.enabled, shop.branches, shop.mode], [true, ['main', 'release'], 'bypass']);
  assert.deepEqual(repoSettingsFor(c, 'acme/other').gate.branches, ['main']);
});
test('an enabled gate with no branch is refused, for the defaults and for one repository', () => {
  assert.deepEqual(issuesOf(`${SERVICE_YAML}repositories:\n  defaults: { gate: { enabled: true } }\n`), [`repositories.defaults.gate.branches: ${GATE_ISSUE}`]);
  assert.ok(
    issuesOf(`${SERVICE_YAML}repositories:\n  overrides:\n    acme/shop: { gate: { enabled: true } }\n`).includes(`repositories.overrides.acme/shop.gate.branches: ${GATE_ISSUE}`),
  );
  const ok = parseConfig(`${SERVICE_YAML}repositories:\n  defaults: { gate: { branches: [main] } }\n  overrides:\n    acme/shop: { gate: { enabled: true } }\n`, ENV);
  assert.equal(repoSettingsFor(ok, 'acme/shop').gate.enabled, true);
});
test('a gate key of the wrong kind, an unknown gate key and a malformed team are refused by name', () => {
  const bad = [
    'mode: audit', "checkName: ''", 'checkName: "a\\nb"', 'skipTeam: release-managers', "skipTeam: 'acme/release managers'",
    `requiredChecks: [${Array.from({ length: 21 }, (_, i) => `c${i}`).join(', ')}]`, 'commandBots: [octo-dev]', 'commandBots: ["bot[bot] x"]', 'colour: red',
  ];
  for (const key of bad) {
    const issues = issuesOf(`${SERVICE_YAML}repositories:\n  defaults: { gate: { ${key} } }\n`);
    assert.ok(issues.length > 0, key);
    for (const issue of issues) {
      assert.ok(issue.startsWith('repositories.defaults.gate'), issue);
      for (const value of ['audit', 'release-managers', 'release managers']) assert.ok(!issue.includes(value), issue);
      if (key.startsWith('colour')) assert.ok(!/\bred\b/.test(issue), issue);
    }
  }
});
test('what of the gate is in use is read from every repository', () => {
  const none = gateUseOf(parseConfig(SERVICE_YAML, ENV));
  assert.deepEqual(none, { check: false, statuses: false, members: false, bypass: false });
  const one = parseConfig(`${SERVICE_YAML}repositories:\n  overrides:\n    acme/shop: { gate: { enabled: true, branches: [main], requiredChecks: [build] } }\n`, ENV);
  assert.deepEqual(gateUseOf(one), { check: true, statuses: true, members: false, bypass: false });
  const all = parseConfig(`${SERVICE_YAML}repositories:\n  defaults: { gate: { enabled: true, branches: [main], mode: bypass, skipTeam: acme/release-managers } }\n`, ENV);
  assert.deepEqual(gateUseOf(all), { check: true, statuses: false, members: true, bypass: true });
  const off = parseConfig(`${SERVICE_YAML}repositories:\n  defaults: { gate: { skipTeam: acme/release-managers } }\n`, ENV);
  assert.equal(gateUseOf(off).members, false);
  const idle = parseConfig(`${SERVICE_YAML}repositories:\n  defaults: { gate: { enabled: false, branches: [main], mode: bypass, skipTeam: acme/release-managers, requiredChecks: [build] } }\n`, ENV);
  assert.deepEqual(gateUseOf(idle), { check: false, statuses: false, members: false, bypass: false });
});
test('bad gate defaults are reported once, even when an override sets only the mode', () => {
  assert.throws(
    () => parseConfig(`${SERVICE_YAML}repositories:\n  defaults: { gate: { enabled: true } }\n  overrides:\n    acme/shop: { gate: { mode: shadow } }\n`, ENV),
    (e: ConfigError) => e.issues.length === 1 && e.issues[0]!.includes('defaults'),
  );
});
test('the example with its gate block switched on parses to a gate on main', () => {
  const c = parseConfig(uncomment(example(), '    # gate:'), exampleEnv);
  assert.deepEqual(c.repositories.defaults.gate, {
    enabled: true, branches: ['main'], checkName: 'AI Review', mode: 'enforce', clearByReply: true, skipTeam: 'acme/release-managers', requiredChecks: ['build'],
    commandBots: ['release-bot[bot]'],
  });
  assert.deepEqual(parseConfig(uncomment(example(), '    # score:'), exampleEnv).repositories.defaults.gate, GATE_OFF);
});

const ext = (body: string): string => `${minimal}extensions:\n${body}`;
const KEY = { MODEL_KEY: 'k' };

test('a config with no extensions block has none', () => {
  assert.deepEqual(parseConfig(minimal, KEY).extensions, []);
  assert.deepEqual(parseConfig(example(), exampleEnv).extensions, []);
});

test('an extension has a name, a module and options, and options not written are empty', () => {
  const c = parseConfig(
    ext('  - name: tickets\n    module: ./extensions/tickets.ts\n    options: { project: SHOP }\n  - name: chat\n    module: acme-visto-chat\n'),
    KEY,
  );
  assert.deepEqual(c.extensions, [
    { name: 'tickets', module: './extensions/tickets.ts', options: { project: 'SHOP' } },
    { name: 'chat', module: 'acme-visto-chat', options: {} },
  ]);
});

test('a name that is no short code, a name used twice, an unknown key and a module that is neither a path nor a package are refused by key', () => {
  const issuesOf = (text: string): string[] => {
    try {
      parseConfig(text, KEY);
    } catch (e) {
      return (e as ConfigError).issues;
    }
    return [];
  };
  const one = (name: string, module = './m.ts'): string => ext(`  - name: '${name}'\n    module: '${module}'\n`);
  for (const bad of ['Tickets', '9a', 'a-b', '', 'a'.repeat(41)]) {
    const issues = issuesOf(one(bad));
    assert.ok(issues.length > 0, `name ${bad}`);
    assert.ok(issues.every((i) => i.startsWith('extensions.0.name: must be a short code')), issues.join());
    assert.ok(issues.every((i) => !i.includes(bad) || bad === ''), bad);
  }
  assert.equal(issuesOf(one('a'.repeat(40))).length, 0);
  const twice = issuesOf(ext('  - { name: chat, module: ./a.ts }\n  - { name: chat, module: ./b.ts }\n'));
  assert.deepEqual(twice, ['extensions.1.name: is already used by another extension']);
  const unknown = issuesOf(ext('  - { name: chat, module: ./a.ts, path: ./x.ts }\n'));
  assert.ok(unknown.some((i) => i.startsWith('extensions.0') && i.includes('path')), unknown.join());
  for (const bad of ['', 'file:///x.ts', 'node:fs', '.hidden', 'C:\\x.ts', 'extensions/tickets.ts', 'fs', 'child_process']) {
    const issues = issuesOf(one('chat', bad));
    assert.deepEqual(issues, ['extensions.0.module: must be a path that starts with ./, ../ or /, or the name of a package'], bad);
  }
  for (const good of ['@acme/visto-chat', 'acme-visto-chat/tickets', './a.ts', '../a.ts', '/opt/a.ts']) {
    assert.equal(issuesOf(one('chat', good)).length, 0, good);
  }
  const many = Array.from({ length: 21 }, (_, i) => `  - { name: m${i}, module: ./m.ts }\n`).join('');
  const over = issuesOf(ext(many));
  assert.ok(over.length > 0 && over.every((i) => i.startsWith('extensions')), over.join());
  assert.equal(issuesOf(ext(many.split('\n').slice(0, 20).join('\n') + '\n')).length, 0);
});

test('a reference inside options is replaced by the variable, at any depth and in a list', () => {
  const text = ext(
    '  - name: chat\n    module: ./c.ts\n    options:\n      token: { env: CHAT_TOKEN }\n      nested: { key: { env: K2 } }\n      hooks: [{ env: H1 }, plain]\n',
  );
  const c = parseConfig(text, { ...KEY, CHAT_TOKEN: 'v1', K2: 'v2', H1: 'v3' });
  assert.deepEqual(c.extensions[0]!.options, { token: 'v1', nested: { key: 'v2' }, hooks: ['v3', 'plain'] });
});

test('a reference to a variable that is not set, or that names none, stops the config, and the issue names the key and never a value', () => {
  const at = (opt: string): string => ext(`  - name: chat\n    module: ./c.ts\n    options:\n      secret: sk-inline-77\n      ${opt}\n`);
  const issuesOf = (text: string, env: Record<string, string | undefined>): string[] => {
    try {
      parseConfig(text, env);
    } catch (e) {
      return (e as ConfigError).issues;
    }
    return [];
  };
  for (const env of [KEY, { ...KEY, CHAT_TOKEN: '' }]) {
    assert.deepEqual(issuesOf(at('token: { env: CHAT_TOKEN }'), env), ['extensions.0.options.token: environment variable CHAT_TOKEN is not set']);
  }
  for (const bad of ['{ env: 5 }', "{ env: '' }"]) {
    assert.deepEqual(issuesOf(at(`token: ${bad}`), KEY), ['extensions.0.options.token: env must name an environment variable']);
  }
  assert.deepEqual(issuesOf(at('hooks: [plain, { env: NOPE }]'), KEY), ['extensions.0.options.hooks.1: environment variable NOPE is not set']);
  const kept = parseConfig(at('token: { env: A, other: 1 }'), KEY);
  assert.deepEqual(kept.extensions[0]!.options.token, { env: 'A', other: 1 });
  for (const issue of issuesOf(at('token: { env: CHAT_TOKEN }'), KEY)) assert.ok(!issue.includes('sk-inline-77'));
});

test('the example with its extensions block switched on names the example module', () => {
  const c = parseConfig(uncomment(example(), '# extensions:'), { ...exampleEnv, EXAMPLE_FEEDBACK_SECRET: 'fb-secret' });
  assert.deepEqual(c.extensions, [{ name: 'example', module: './examples/extension-example.ts', options: { secret: 'fb-secret' } }]);
  const appEnv = { ...exampleEnv, APP_PRIVATE_KEY: PEM, ALERT_WEBHOOK_URL: 'https://alerts.example.test/in/abc', WEBHOOK_SECRET: 'w', DATABASE_URL: 'postgres://u:p@db:5432/visto' };
  assert.deepEqual(parseConfig(uncomment(example(), '# app:'), appEnv).extensions, []);
});

test('options stay a mapping: a mapping with the one key env at the top of options is an option named env', () => {
  const c = parseConfig(ext('  - name: chat\n    module: ./c.ts\n    options: { env: SOME_VAR }\n'), KEY);
  assert.deepEqual(c.extensions[0]!.options, { env: 'SOME_VAR' });
  const down = parseConfig(ext('  - name: chat\n    module: ./c.ts\n    options: { token: { env: SOME_VAR } }\n'), { ...KEY, SOME_VAR: 'v' });
  assert.deepEqual(down.extensions[0]!.options, { token: 'v' });
});

test('a module name holds no control character, no space and no DEL', () => {
  for (const bad of ['./a\\tb.ts', './a b.ts', './a\\0b.ts', './a\\x7fb.ts']) {
    assert.throws(
      () => parseConfig(ext(`  - name: chat\n    module: "${bad}"\n`), KEY),
      (e: ConfigError) => e.issues.length === 1 && e.issues[0] === 'extensions.0.module: must be a path that starts with ./, ../ or /, or the name of a package',
      bad,
    );
  }
});

const mcp = (body: string): string => `${minimal}mcpServers:\n${body}`;
const mcpIssues = (text: string, env: Record<string, string | undefined> = KEY): string[] => {
  try {
    parseConfig(text, env);
  } catch (e) {
    return (e as ConfigError).issues;
  }
  return [];
};

test('a config with no mcpServers block has none, and the tool choice is forced', () => {
  const c = parseConfig(minimal, KEY);
  assert.deepEqual(c.mcpServers, []);
  assert.equal(c.model.toolChoice, 'forced');
  const shipped = parseConfig(example(), exampleEnv);
  assert.deepEqual(shipped.mcpServers, []);
  assert.equal(shipped.model.toolChoice, 'forced');
  assert.deepEqual(parseConfig(mcp('  []\n'), KEY).mcpServers, []);
});

test('toolChoice takes forced or auto and nothing else', () => {
  assert.equal(parseConfig(minimal + '  toolChoice: auto\n', KEY).model.toolChoice, 'auto');
  assert.equal(parseConfig(minimal + '  toolChoice: forced\n', KEY).model.toolChoice, 'forced');
  for (const bad of ['required', "''", 'true']) {
    const issues = mcpIssues(minimal + `  toolChoice: ${bad}\n`);
    assert.equal(issues.length, 1, bad);
    assert.ok(issues[0]!.startsWith('model.toolChoice: '), issues.join());
    assert.ok(!issues[0]!.includes('required') && !issues[0]!.includes('true'), issues.join());
  }
});

test('a server has a name, an address, headers and tools, and headers not written are empty', () => {
  const c = parseConfig(
    mcp(
      '  - name: docs\n    url: https://docs.example.test/mcp\n    headers: { X-Team: shop }\n    tools: [search, get_page]\n' +
        '  - name: wiki\n    url: http://wiki.example.test:8080/mcp?x=1\n    tools: [find]\n',
    ),
    KEY,
  );
  assert.deepEqual(c.mcpServers, [
    { name: 'docs', url: 'https://docs.example.test/mcp', headers: { 'X-Team': 'shop' }, tools: ['search', 'get_page'] },
    { name: 'wiki', url: 'http://wiki.example.test:8080/mcp?x=1', headers: {}, tools: ['find'] },
  ]);
});

test('a header value is plain text or a reference, and a reference is replaced by its variable', () => {
  const c = parseConfig(
    mcp('  - name: docs\n    url: https://docs.example.test/mcp\n    headers:\n      Authorization: { env: DOCS_MCP_AUTHORIZATION }\n      X-Team: shop\n    tools: [search]\n'),
    { ...KEY, DOCS_MCP_AUTHORIZATION: 'Bearer t0k' },
  );
  assert.deepEqual(c.mcpServers[0]!.headers, { Authorization: 'Bearer t0k', 'X-Team': 'shop' });
});

test('a server that is badly written is refused by key, and no issue holds a value', () => {
  const ok = 'url: https://docs.example.test/mcp\n    tools: [search]\n';
  const entry = (extra: string): string => `  - ${extra}\n`;
  const withName = (name: string): string => entry(`name: '${name}'\n    ${ok}`);
  const NAME = 'mcpServers.0.name: must be a short code of at most 20 characters (a lower-case letter, then lower-case letters, digits or underscores)';
  for (const bad of ['Docs', '9a', 'a-b', '', 'a'.repeat(21)]) assert.deepEqual(mcpIssues(mcp(withName(bad))), [NAME], bad);
  assert.deepEqual(mcpIssues(mcp(withName('a'.repeat(20)))), []);
  assert.deepEqual(
    mcpIssues(mcp(`  - { name: docs, url: https://a.example.test/m, tools: [x] }\n  - { name: docs, url: https://b.example.test/m, tools: [x] }\n`)),
    ['mcpServers.1.name: is already used by another server'],
  );
  const unknown = mcpIssues(mcp(entry(`name: docs\n    token: sk-secret-1\n    ${ok}`)));
  assert.ok(unknown.some((i) => i.startsWith('mcpServers.0') && i.includes('token')), unknown.join());
  const URL_ISSUE = 'mcpServers.0.url: must be an http or https URL with no user name and no password';
  for (const bad of ['', 'ftp://docs.example.test', 'docs.example.test/mcp', 'https://user:pw@docs.example.test/mcp', 'https://user@docs.example.test/mcp']) {
    const issues = mcpIssues(mcp(entry(`name: docs\n    url: '${bad}'\n    tools: [search]\n`)));
    assert.deepEqual(issues, [URL_ISSUE], bad);
  }
  for (const bad of ["' https://docs.example.test/mcp'", "'https://docs.example.test/mcp '", '"https://docs.example.test/\\nmcp"', '"https://docs.example.test/\\tmcp"', '"https://docs.example.test/m\\x01cp"']) {
    assert.deepEqual(mcpIssues(mcp(entry(`name: docs\n    url: ${bad}\n    tools: [search]\n`))), [URL_ISSUE], bad);
  }
  const TOOLS_MESSAGE = 'must name 1 to 20 tools';
  const TOOLS = 'mcpServers.0.tools: must name 1 to 20 tools';
  assert.deepEqual(mcpIssues(mcp(entry('name: docs\n    url: https://docs.example.test/mcp\n'))), ['mcpServers.0.tools: ' + TOOLS_MESSAGE]);
  assert.deepEqual(mcpIssues(mcp(entry('name: docs\n    url: https://docs.example.test/mcp\n    tools: []\n'))), [TOOLS]);
  const tools = (list: string): string[] => mcpIssues(mcp(entry(`name: docs\n    url: https://docs.example.test/mcp\n    tools: ${list}\n`)));
  assert.deepEqual(tools(JSON.stringify(Array.from({ length: 21 }, (_, i) => `t${i}`))), [TOOLS]);
  assert.deepEqual(tools(JSON.stringify(Array.from({ length: 20 }, (_, i) => `t${i}`))), []);
  const TOOL = 'must be 1 to 128 characters with no control character';
  assert.deepEqual(tools("['']"), [`mcpServers.0.tools.0: ${TOOL}`]);
  assert.deepEqual(tools(JSON.stringify(['x'.repeat(129)])), [`mcpServers.0.tools.0: ${TOOL}`]);
  assert.deepEqual(tools(JSON.stringify(['x'.repeat(128)])), []);
  assert.deepEqual(tools(JSON.stringify(['a', 'b\nc'])), [`mcpServers.0.tools.1: ${TOOL}`]);
  assert.deepEqual(tools(JSON.stringify(['a\u007fb'])), [`mcpServers.0.tools.0: ${TOOL}`]);
  assert.deepEqual(tools('[a, b, a]'), ['mcpServers.0.tools.2: is named twice']);
  const six = Array.from({ length: 6 }, (_, i) => `  - { name: s${i}, url: 'https://s${i}.example.test/m', tools: [x] }\n`).join('');
  const sixIssues = mcpIssues(mcp(six));
  assert.ok(sixIssues.length > 0 && sixIssues.every((i) => i.startsWith('mcpServers')), sixIssues.join());
  assert.deepEqual(mcpIssues(mcp(six.split('\n').slice(0, 5).join('\n') + '\n')), []);
  const headers = (h: string): string[] => mcpIssues(mcp(entry(`name: docs\n    url: https://docs.example.test/mcp\n    tools: [search]\n    headers: ${h}\n`)));
  const NAMEH = 'must be a header name of letters, digits and hyphens, at most 100';
  assert.deepEqual(headers("{ 'X Team': a }"), [`mcpServers.0.headers.X Team: ${NAMEH}`]);
  const control = headers('{ "X\\r\\nA": v }');
  assert.equal(control.length, 1);
  assert.ok(!/[\x00-\x1f\x7f]/.test(control[0]!), 'one line, no raw control character');
  assert.equal(control[0], `mcpServers.0.headers."X\\r\\nA": ${NAMEH}`);
  assert.deepEqual(headers(JSON.stringify({ ['x'.repeat(101)]: 'a' })), [`mcpServers.0.headers.${'x'.repeat(101)}: ${NAMEH}`]);
  for (const reserved of ['Content-Type', 'ACCEPT', 'Host', 'content-length', 'Connection', 'Transfer-Encoding', 'Mcp-Session-Id', 'mcp-protocol-version']) {
    assert.deepEqual(headers(`{ ${reserved}: a }`), [`mcpServers.0.headers.${reserved}: is set by the service`], reserved);
  }
  assert.deepEqual(headers('{ Authorization: a, authorization: b }'), ['mcpServers.0.headers.authorization: is written twice']);
  const many = (n: number): string => `{ ${Array.from({ length: n }, (_, i) => `H${i}: v`).join(', ')} }`;
  assert.ok(headers(many(21)).length > 0 && headers(many(21)).every((i) => i.startsWith('mcpServers.0.headers')));
  assert.deepEqual(headers(many(20)), []);
  assert.deepEqual(headers("{ A: '' }"), ['mcpServers.0.headers.A: must be 1 to 4,000 printable ASCII characters']);
  assert.deepEqual(headers('{ A: "a\\nb" }'), ['mcpServers.0.headers.A: must be 1 to 4,000 printable ASCII characters']);
  assert.deepEqual(headers(`{ A: '${'x'.repeat(4001)}' }`), ['mcpServers.0.headers.A: must be 1 to 4,000 printable ASCII characters']);
  assert.deepEqual(headers(`{ A: '${'x'.repeat(4000)}' }`), []);
  // No issue holds a value, an address or a secret.
  const all = [
    ...mcpIssues(mcp(entry(`name: docs\n    url: 'https://user:pw@docs.example.test/mcp'\n    tools: [search]\n    headers: { A: "sk-val-9\\n" }\n`))),
    ...unknown,
  ];
  for (const issue of all) assert.ok(!/pw|sk-val-9|docs\.example\.test|sk-secret-1/.test(issue), issue);
});

test('a reference to a variable that is not set stops the config, and a value read from a variable is checked like a written one', () => {
  const text = mcp('  - name: docs\n    url: https://docs.example.test/mcp\n    headers:\n      Authorization: { env: DOCS_MCP_AUTHORIZATION }\n    tools: [search]\n');
  const NOT_SET = ['mcpServers.0.headers.Authorization: environment variable DOCS_MCP_AUTHORIZATION is not set'];
  assert.deepEqual(mcpIssues(text, KEY), NOT_SET);
  assert.deepEqual(mcpIssues(text, { ...KEY, DOCS_MCP_AUTHORIZATION: '' }), NOT_SET);
  const bad = mcpIssues(text, { ...KEY, DOCS_MCP_AUTHORIZATION: 'Bearer sk-line-1\nsecond' });
  assert.deepEqual(bad, ['mcpServers.0.headers.Authorization: must be 1 to 4,000 printable ASCII characters']);
  assert.ok(!bad.join().includes('sk-line-1'));
  assert.deepEqual(mcpIssues(text, { ...KEY, DOCS_MCP_AUTHORIZATION: 'x'.repeat(4001) }).length, 1);
  assert.deepEqual(mcpIssues(text, { ...KEY, DOCS_MCP_AUTHORIZATION: 'x'.repeat(4000) }), []);
  const two = mcp('  - name: docs\n    url: https://docs.example.test/mcp\n    headers: { A: { env: ONE }, B: { env: TWO } }\n    tools: [search]\n');
  assert.deepEqual(mcpIssues(two, KEY), [
    'mcpServers.0.headers.A: environment variable ONE is not set',
    'mcpServers.0.headers.B: environment variable TWO is not set',
  ]);
});

test('a server may carry the name of an extension', () => {
  const text = `${minimal}extensions:\n  - { name: docs, module: ./a.ts }\nmcpServers:\n  - { name: docs, url: 'https://docs.example.test/mcp', tools: [search] }\n`;
  const c = parseConfig(text, KEY);
  assert.equal(c.extensions[0]!.name, 'docs');
  assert.equal(c.mcpServers[0]!.name, 'docs');
});

test('the example with its mcpServers block switched on names the docs server', () => {
  const c = parseConfig(uncomment(example(), '# mcpServers:'), { ...exampleEnv, DOCS_MCP_AUTHORIZATION: 'Bearer ex-1' });
  assert.deepEqual(c.mcpServers, [
    { name: 'docs', url: 'https://docs.example.test/mcp', headers: { Authorization: 'Bearer ex-1' }, tools: ['search'] },
  ]);
  assert.deepEqual(parseConfig(uncomment(example(), '# extensions:'), { ...exampleEnv, EXAMPLE_FEEDBACK_SECRET: 's' }).mcpServers, []);
});

test('a config with no learning key has learning off, and so has the example as shipped', () => {
  assert.equal(parseConfig(minimal, KEY).learning, false);
  assert.equal(parseConfig(example(), exampleEnv).learning, false);
  assert.equal(parseConfig(minimal + 'learning: false\n', KEY).learning, false);
});

test('learning takes true or false and nothing else', () => {
  assert.equal(parseConfig(minimal + 'learning: true\n', KEY).learning, true);
  for (const bad of ['on', '1', 'null']) {
    const issues = mcpIssues(minimal + `learning: ${bad}\n`);
    assert.equal(issues.length, 1, bad);
    assert.ok(issues[0]!.startsWith('learning: '), issues.join());
    assert.ok(!issues[0]!.includes(`'${bad}'`) && !issues[0]!.includes(`"${bad}"`), issues.join());
  }
});

test('the example with its learning key written true is read, and the other blocks still uncomment beside it', () => {
  const on = example().replace('\nlearning: false\n', '\nlearning: true\n');
  assert.notEqual(on, example());
  assert.equal(parseConfig(on, exampleEnv).learning, true);
  assert.equal(parseConfig(uncomment(example(), '# extensions:'), { ...exampleEnv, EXAMPLE_FEEDBACK_SECRET: 's' }).learning, false);
});

test('learning is not a key of a repository', () => {
  const defaults = mcpIssues(minimal + 'repositories:\n  defaults:\n    learning: true\n');
  assert.equal(defaults.length, 1, defaults.join());
  assert.ok(defaults[0]!.startsWith('repositories.defaults'), defaults.join());
  const override = mcpIssues(minimal + 'repositories:\n  overrides:\n    acme/shop:\n      learning: true\n');
  assert.equal(override.length, 1, override.join());
  assert.ok(override[0]!.startsWith('repositories.overrides.acme/shop'), override.join());
});

const repos = (body: string): string => `${SERVICE_YAML}repositories:\n${body}`;

test('approval is off unless the config writes it, and a config that writes none gives the settings it gave', () => {
  assert.deepEqual(APPROVAL_OFF, { mode: 'off', threads: 'strict', auditShare: 5 });
  const others = repos('  overrides:\n    acme/shop: { score: { threshold: 40, inlineNotes: true }, gate: { mode: shadow } }\n');
  const configs = [parseConfig(minimal, KEY), parseConfig(SERVICE_YAML, ENV), parseConfig(example(), exampleEnv), parseConfig(others, ENV)];
  for (const c of configs) {
    assert.equal('approval' in c.repositories.defaults, false);
    for (const o of Object.values(c.repositories.overrides)) assert.equal('approval' in o, false);
    for (const name of ['acme/shop', 'acme/other']) {
      const settings = repoSettingsFor(c, name);
      assert.equal('approval' in settings, false, name);
      assert.deepEqual(approvalOf(settings), APPROVAL_OFF, name);
    }
    assert.equal(approvalUseOf(c), false);
  }
  assert.deepEqual(repoSettingsFor(parseConfig(others, ENV), 'acme/shop'), {
    primaryBranches: ['main', 'master'], scoreThreshold: 40, ignoredAuthors: ['dependabot[bot]'], baseBranches: [], newHead: null, inlineNotes: true,
    instructionFiles: [...DEFAULT_INSTRUCTION_FILES], gate: { ...GATE_OFF, mode: 'shadow' },
  });
});

test('the three keys are read for all repositories and for one, and an override replaces only the keys it writes', () => {
  const c = parseConfig(
    repos('  defaults: { score: { autoApprove: true, auditShare: 0 } }\n  overrides:\n    acme/shop: { score: { approvalThreads: gate } }\n    acme/off: { score: { autoApprove: false } }\n'),
    ENV,
  );
  assert.deepEqual(c.repositories.defaults.approval, { mode: 'on', threads: 'strict', auditShare: 0 });
  assert.deepEqual(c.repositories.overrides['acme/shop']!.approval, { threads: 'gate' });
  assert.deepEqual(c.repositories.overrides['acme/off']!.approval, { mode: 'off' });
  assert.deepEqual(repoSettingsFor(c, 'Acme/Shop').approval, { mode: 'on', threads: 'gate', auditShare: 0 });
  assert.deepEqual(approvalOf(repoSettingsFor(c, 'acme/shop')), { mode: 'on', threads: 'gate', auditShare: 0 });
  assert.deepEqual(approvalOf(repoSettingsFor(c, 'acme/other')), { mode: 'on', threads: 'strict', auditShare: 0 });
  assert.deepEqual(approvalOf(repoSettingsFor(c, 'acme/off')), { mode: 'off', threads: 'strict', auditShare: 0 });
  assert.deepEqual([repoSettingsFor(c, 'acme/shop').scoreThreshold, repoSettingsFor(c, 'acme/shop').inlineNotes], [70, false]);
  assert.equal(approvalUseOf(c), true);
  const one = parseConfig(repos('  overrides:\n    acme/shop: { score: { autoApprove: true, auditShare: 0 } }\n'), ENV);
  assert.deepEqual(approvalOf(repoSettingsFor(one, 'acme/shop')), { mode: 'on', threads: 'strict', auditShare: 0 });
  assert.equal('approval' in one.repositories.defaults, false);
  assert.equal('approval' in repoSettingsFor(one, 'acme/other'), false);
  assert.equal(approvalUseOf(one), true);
  const idle = parseConfig(repos('  defaults: { score: { approvalThreads: gate, auditShare: 0 } }\n  overrides:\n    acme/shop: { score: { autoApprove: false } }\n'), ENV);
  assert.deepEqual(approvalOf(repoSettingsFor(idle, 'acme/other')), { mode: 'off', threads: 'gate', auditShare: 0 });
  assert.equal(approvalUseOf(idle), false);
});

test('autoApprove takes true, false and shadow, and loads as a mode', () => {
  const modeOf = (yaml: string, name = 'acme/shop'): string => approvalOf(repoSettingsFor(parseConfig(repos(yaml), ENV), name)).mode;
  assert.equal(modeOf('  defaults: { score: { autoApprove: shadow } }\n'), 'shadow');
  assert.equal(modeOf('  defaults: { score: { autoApprove: true } }\n'), 'on');
  assert.equal(modeOf('  defaults: { score: { autoApprove: false } }\n'), 'off');
  const over = '  defaults: { score: { autoApprove: shadow } }\n  overrides:\n    acme/shop: { score: { autoApprove: true } }\n';
  assert.equal(modeOf(over, 'acme/shop'), 'on');
  assert.equal(modeOf(over, 'acme/web'), 'shadow');
  const audit = '  defaults: { score: { autoApprove: shadow } }\n  overrides:\n    acme/shop: { score: { auditShare: 0 } }\n';
  assert.equal(modeOf(audit, 'acme/shop'), 'shadow');
});

test('any other value of autoApprove is refused, naming the three it takes and quoting none', () => {
  for (const value of ['Shadow', 'yes', 'on', '1', '"true"']) {
    assert.deepEqual(
      issuesOf(repos(`  defaults: { score: { autoApprove: ${value} } }\n`)),
      ['repositories.defaults.score.autoApprove: must be true, false or shadow'],
      value,
    );
  }
});

test('shadow asks the app for nothing at start', () => {
  const shadow = parseConfig(repos('  defaults: { score: { autoApprove: shadow, autoApproveAuthors: [acme/core] } }\n'), ENV);
  assert.equal(approvalUseOf(shadow), false);
  assert.equal(approvalTeamsOf(shadow), false);
  const on = parseConfig(
    repos('  defaults: { score: { autoApprove: shadow, autoApproveAuthors: [acme/core] } }\n  overrides:\n    acme/shop: { score: { autoApprove: true } }\n'),
    ENV,
  );
  assert.equal(approvalUseOf(on), true);
  assert.equal(approvalTeamsOf(on), true);
});

const AUDIT_KEY_YAML = 'auditKey: { env: AUDIT }\n';

test('automatic approval with an audit share above 0 passes without the audit key, which is then undefined, for the defaults and for one repository', () => {
  for (const dryRun of ['true', 'false']) {
    const at = (body: string, key = ''): string => `${SERVICE_YAML.replace('dryRun: true', `dryRun: ${dryRun}`)}${key}repositories:\n${body}`;
    const approving = [
      ...['{ autoApprove: true }', '{ autoApprove: true, auditShare: 5 }', '{ autoApprove: true, auditShare: 37.5, approvalThreads: gate }'].map((s) => `  defaults: { score: ${s} }\n`),
      '  overrides:\n    acme/shop: { score: { autoApprove: true } }\n',
      '  defaults: { score: { autoApprove: true, auditShare: 0 } }\n  overrides:\n    acme/shop: { score: { auditShare: 5 } }\n',
      '  defaults: { score: { autoApprove: true } }\n  overrides:\n    acme/shop: { score: { autoApprove: true } }\n    acme/off: { score: { auditShare: 7 } }\n',
    ];
    for (const body of approving) {
      assert.deepEqual(issuesOf(at(body)), [], `${dryRun} ${body}`);
      // The service then generates the key and keeps it in its database; the config holds none.
      assert.equal(parseConfig(at(body), ENV).auditKey, undefined, `${dryRun} ${body}`);
      // With the key written it is read.
      assert.equal(parseConfig(at(body, AUDIT_KEY_YAML), ENV).auditKey, ENV.AUDIT, `${dryRun} ${body}`);
    }
    // The gate's issues alone.
    assert.deepEqual(
      issuesOf(at('  defaults: { gate: { enabled: true }, score: { autoApprove: true } }\n')),
      [`repositories.defaults.gate.branches: ${GATE_ISSUE}`],
      dryRun,
    );
  }
});

test('the audit key is read from its variable, and refused when unset, empty or shorter than 32 characters, by name and with no value', () => {
  const NOT_SET = ['auditKey: environment variable AUDIT is not set'];
  const SHORT = ['auditKey: environment variable AUDIT must hold at least 32 characters'];
  const issuesWith = (yaml: string, env: Record<string, string | undefined>): string[] => {
    try {
      parseConfig(yaml, env);
    } catch (e) {
      if (e instanceof ConfigError) return e.issues;
      throw e;
    }
    return [];
  };
  for (const dryRun of ['true', 'false']) {
    const base = SERVICE_YAML.replace('dryRun: true', `dryRun: ${dryRun}`);
    // With approval on, with approval off, and with no repositories block.
    const configs = [
      `${base}${AUDIT_KEY_YAML}repositories:\n  defaults: { score: { autoApprove: true } }\n`,
      `${base}${AUDIT_KEY_YAML}repositories:\n  defaults: { score: { autoApprove: false, auditShare: 5 } }\n`,
      `${base}${AUDIT_KEY_YAML}`,
    ];
    for (const yaml of configs) {
      const label = `${dryRun} ${yaml.slice(base.length)}`;
      assert.equal(parseConfig(yaml, ENV).auditKey, ENV.AUDIT, label);
      assert.deepEqual(issuesWith(yaml, { ...ENV, AUDIT: undefined }), NOT_SET, label);
      assert.deepEqual(issuesWith(yaml, { ...ENV, AUDIT: '' }), NOT_SET, label);
      const short = issuesWith(yaml, { ...ENV, AUDIT: 'k'.repeat(31) });
      assert.deepEqual(short, SHORT, label);
      assert.ok(!/kk/.test(short.join('\n')), label);
      assert.equal(parseConfig(yaml, { ...ENV, AUDIT: 'k'.repeat(32) }).auditKey, 'k'.repeat(32), label);
      assert.equal(parseConfig(yaml, { ...ENV, AUDIT: ` ${'k'.repeat(32)} ` }).auditKey, ` ${'k'.repeat(32)} `, label);
    }
    // Written inline, naming no variable, or beside another key: refused by name, and no issue holds what was written.
    for (const key of ['auditKey: inline-audit-key-written-in-the-file-0123\n', 'auditKey: { env: "" }\n', 'auditKey: { env: AUDIT, x: 1 }\n']) {
      for (const yaml of [`${base}${key}`, `${base}${key}repositories:\n  defaults: { score: { autoApprove: true } }\n`]) {
        const issues = issuesWith(yaml, ENV);
        assert.ok(issues.length > 0, `${dryRun} ${key}`);
        for (const issue of issues) {
          assert.ok(issue.startsWith('auditKey'), issue);
          for (const written of ['inline-audit-key', 'written-in-the-file', '0123']) assert.ok(!issue.includes(written), issue);
        }
      }
    }
  }
});

test('a config that writes no audit key has none, and gives the settings it gave', () => {
  const plain: RepoSettings = {
    primaryBranches: ['main', 'master'], scoreThreshold: 70, ignoredAuthors: ['dependabot[bot]'], baseBranches: [], newHead: null, inlineNotes: false,
    instructionFiles: [...DEFAULT_INSTRUCTION_FILES], gate: GATE_OFF,
  };
  // The example's one override, for acme/shop.
  const exampleShop: RepoSettings = { ...plain, primaryBranches: ['trunk'], baseBranches: ['trunk'], scoreThreshold: 60 };
  const cases: Array<[DeploymentConfig, RepoSettings]> = [
    [parseConfig(minimal, KEY), plain], [parseConfig(SERVICE_YAML, ENV), plain], [parseConfig(example(), exampleEnv), exampleShop],
  ];
  for (const [c, shop] of cases) {
    assert.equal('auditKey' in c, false);
    assert.deepEqual([repoSettingsFor(c, 'acme/shop'), repoSettingsFor(c, 'acme/other')], [shop, plain]);
    assert.equal(approvalUseOf(c), false);
  }
});

test('autoApproveAuthors is read into approval.authors, as written', () => {
  const c = parseConfig(repos("  defaults: { score: { autoApprove: true, auditShare: 0, autoApproveAuthors: [Octo-Lead, 'acme/core'] } }\n"), ENV);
  assert.deepEqual(approvalOf(repoSettingsFor(c, 'acme/shop')).authors, ['Octo-Lead', 'acme/core']);
});

test("an override's empty list of authors replaces the default's", () => {
  const c = parseConfig(repos('  defaults: { score: { autoApprove: true, auditShare: 0, autoApproveAuthors: [acme/core] } }\n  overrides:\n    acme/shop: { score: { autoApproveAuthors: [] } }\n'), ENV);
  assert.deepEqual(approvalOf(repoSettingsFor(c, 'acme/shop')).authors, []);
  assert.deepEqual(approvalOf(repoSettingsFor(c, 'acme/web')).authors, ['acme/core']);
});

test('approval off, or a config that writes no list, has no authors', () => {
  assert.equal('authors' in APPROVAL_OFF, false);
  const c = parseConfig(repos('  defaults: { score: { autoApprove: true, auditShare: 0 } }\n'), ENV);
  assert.equal(approvalOf(repoSettingsFor(c, 'acme/shop')).authors, undefined);
});

test('autoApproveAuthors refuses an entry that is no login and no team, a repeat, more than 50 entries and more than 10 teams', () => {
  const entry = 'must be a login or <org>/<team-slug>';
  for (const list of ["['acme/']", "['a b']", "['/core']"]) {
    const issues = issuesOf(repos(`  defaults: { score: { autoApproveAuthors: ${list} } }\n`));
    assert.ok(issues.length > 0 && issues.every((i) => i.startsWith('repositories.defaults.score.autoApproveAuthors') && i.includes(entry)), `${list}: ${issues.join()}`);
  }
  const many = (n: number, make: (i: number) => string): string => `[${Array.from({ length: n }, (_, i) => make(i)).join(', ')}]`;
  for (const list of ['[octo-lead, OCTO-LEAD]', '[acme/core, Acme/Core]', many(51, (i) => `user-${i}`), many(11, (i) => `acme/team-${i}`)]) {
    const issues = issuesOf(repos(`  defaults: { score: { autoApproveAuthors: ${list} } }\n`));
    assert.ok(issues.length > 0 && issues.every((i) => i.startsWith('repositories.defaults.score.autoApproveAuthors')), `${list}: ${issues.join()}`);
  }
  const fine = parseConfig(repos(`  defaults: { score: { autoApproveAuthors: ['renovate[bot]', octo_acme, acme/core.team_x, ${many(9, (i) => `acme/t-${i}`).slice(1, -1)}] } }\n`), ENV);
  assert.equal(approvalOf(repoSettingsFor(fine, 'acme/shop')).authors?.length, 12);
});

test('every repositories example of the automatic approval guide loads', () => {
  const guide = readFileSync(new URL('../../docs/guide/automatic-approval.md', import.meta.url), 'utf8');
  // The repositories examples; the guide's other YAML shows a top-level key alone.
  const blocks = [...guide.matchAll(/```yaml\n([\s\S]*?)```/g)].map((m) => m[1]!).filter((b) => b.startsWith('repositories:\n'));
  assert.ok(blocks.length >= 2 && blocks.some((b) => b.includes('autoApproveAuthors')), 'the examples show the list');
  for (const block of blocks) {
    assert.doesNotThrow(() => parseConfig(`${SERVICE_YAML}${block}`, ENV), block);
  }
});

test('approvalTeamsOf is true only when a repository with approval on lists a team', () => {
  const of = (body: string): boolean => approvalTeamsOf(parseConfig(repos(body), ENV));
  assert.equal(of('  defaults: { score: { autoApprove: true, auditShare: 0, autoApproveAuthors: [acme/core] } }\n'), true);
  assert.equal(of('  defaults: { score: { autoApprove: true, auditShare: 0, autoApproveAuthors: [octo-lead] } }\n'), false);
  assert.equal(of('  defaults: { score: { autoApprove: false, autoApproveAuthors: [acme/core] } }\n'), false);
  assert.equal(of('  defaults: { score: { autoApproveAuthors: [acme/core] } }\n  overrides:\n    acme/shop: { score: { autoApprove: true, auditShare: 0 } }\n'), true);
  assert.equal(of('  defaults: { score: { autoApprove: true, auditShare: 0, autoApproveAuthors: [acme/core] } }\n  overrides:\n    acme/shop: { score: { autoApproveAuthors: [] } }\n'), true);
});

test('an approval key of the wrong kind is refused by name, and the issue quotes no value', () => {
  const bad: [string, string][] = [
    ['approvalThreads', 'relaxed'], ['autoApprove', 'yes'], ['auditShare', '-1'], ['auditShare', '101'], ['auditShare', 'five'], ['auditShare', 'null'],
  ];
  for (const [key, value] of bad) {
    const at: [string, string][] = [
      [`  defaults: { score: { ${key}: ${value} } }\n`, `repositories.defaults.score.${key}`],
      [`  overrides:\n    acme/shop: { score: { ${key}: ${value} } }\n`, `repositories.overrides.acme/shop.score.${key}`],
    ];
    for (const [body, where] of at) {
      const issues = issuesOf(repos(body));
      assert.ok(issues.length > 0, `${key}: ${value}`);
      for (const issue of issues) {
        assert.ok(issue.startsWith(where), issue);
        for (const quoted of ['relaxed', 'yes', 'five', '-1', '101']) assert.ok(!issue.includes(quoted), issue);
      }
    }
  }
  const unknown = issuesOf(repos('  defaults: { score: { autoApproval: true } }\n'));
  assert.ok(unknown.length === 1 && unknown[0]!.startsWith('repositories.defaults.score') && unknown[0]!.includes('autoApproval'), unknown.join());
});

test('the example with its score block switched on reads approval as written: off, strict, share 5, any author', () => {
  const c = parseConfig(uncomment(example(), '    # score:'), exampleEnv);
  assert.deepEqual(c.repositories.defaults.approval, { mode: 'off', threads: 'strict', auditShare: 5, authors: [] });
  for (const name of ['acme/shop', 'acme/other']) {
    assert.deepEqual(approvalOf(repoSettingsFor(c, name)), { mode: 'off', threads: 'strict', auditShare: 5, authors: [] }, name);
  }
  assert.equal(approvalUseOf(c), false);
  for (const line of ['autoApprove: false', 'approvalThreads: strict', 'auditShare: 5', 'autoApproveAuthors: \\[\\]']) {
    assert.match(example(), new RegExp(`^ {4}# {3}${line}$`, 'm'), line);
  }
});

test('the example with its audit key and its score block switched on, and autoApprove true, reads the key from its variable', () => {
  const approving = uncomment(example(), '    # score:').replace('      autoApprove: false', '      autoApprove: true');
  assert.notEqual(approving, uncomment(example(), '    # score:'));
  const text = uncomment(approving, '# auditKey: { env: AUDIT_KEY }');
  const c = parseConfig(text, { ...exampleEnv, AUDIT_KEY: 'k'.repeat(64) });
  assert.equal(c.auditKey, 'k'.repeat(64));
  assert.deepEqual(c.repositories.defaults.approval, { mode: 'on', threads: 'strict', auditShare: 5, authors: [] });
  for (const name of ['acme/shop', 'acme/other']) {
    assert.deepEqual(approvalOf(repoSettingsFor(c, name)), { mode: 'on', threads: 'strict', auditShare: 5, authors: [] }, name);
  }
  const issuesWith = (yaml: string, env: Record<string, string | undefined>): string[] => {
    try {
      parseConfig(yaml, env);
    } catch (e) {
      if (e instanceof ConfigError) return e.issues;
      throw e;
    }
    return [];
  };
  assert.deepEqual(issuesWith(text, exampleEnv), ['auditKey: environment variable AUDIT_KEY is not set']);
  // Without the key uncommented it passes, and holds no key: the service generates one.
  assert.deepEqual(issuesWith(approving, { ...exampleEnv, AUDIT_KEY: 'k'.repeat(64) }), []);
  assert.equal(parseConfig(approving, exampleEnv).auditKey, undefined);
  // The key's line stands alone: the empty line after it ends what uncomment switches on.
  assert.match(example(), /^# auditKey: \{ env: AUDIT_KEY \}\n\n/m);
});

test('the audit key env.example shows is refused as too short, so it cannot be used as it is', () => {
  const lines = readFileSync(new URL('../../env.example', import.meta.url), 'utf8').split('\n').filter((line) => line.startsWith('# AUDIT_KEY='));
  assert.equal(lines.length, 1, lines.join('\n'));
  const placeholder = lines[0]!.slice(lines[0]!.indexOf('=') + 1);
  assert.equal(placeholder, 'change-me-audit-key');
  assert.equal(placeholder.length, 19);
  const yaml = `${minimal}auditKey: { env: AUDIT_KEY }\nrepositories:\n  defaults: { score: { autoApprove: true } }\n`;
  let issues: string[] = [];
  assert.throws(() => parseConfig(yaml, { ...KEY, AUDIT_KEY: placeholder }), (e: unknown) => {
    if (!(e instanceof ConfigError)) return false;
    issues = e.issues;
    return true;
  });
  assert.deepEqual(issues, ['auditKey: environment variable AUDIT_KEY must hold at least 32 characters']);
  assert.equal(issues.join('\n').includes(placeholder), false);
});

const UI_NEEDS = 'must be written when ui names accounts or a team, or opens sign-in';
const UI_ISSUES = [`ui.publicUrl: ${UI_NEEDS}`, `app.clientId: ${UI_NEEDS}`, `app.clientSecret: ${UI_NEEDS}`];
const APP_THREE = { id: '12345', privateKey: PEM, webhookSecret: 's' };
const withAppKeys = (keys: string): string => SERVICE_YAML.replace('webhookSecret: { env: HOOK } }', `webhookSecret: { env: HOOK }, ${keys} }`);
const UI_APP = withAppKeys('clientId: Iv1.0123456789abcdef, clientSecret: { env: APP_CLIENT_SECRET }');
const UI_ENV = { ...ENV, APP_CLIENT_SECRET: 'client-secret-for-tests-only' };
const refusalOf = (yaml: string, env: Record<string, string | undefined>): ConfigError | null => {
  try {
    parseConfig(yaml, env);
  } catch (e) {
    if (e instanceof ConfigError) return e;
    throw e;
  }
  return null;
};
const uiIssuesOf = (yaml: string, env: Record<string, string | undefined>): string[] => refusalOf(yaml, env)?.issues ?? [];

test('the UI is off unless ui writes an address or names accounts or a team, and a config that writes no ui gives the config it gave', () => {
  const cases: Array<[DeploymentConfig, DeploymentConfig['app']]> = [
    [parseConfig(minimal, KEY), null], [parseConfig(SERVICE_YAML, ENV), APP_THREE], [parseConfig(example(), exampleEnv), null],
  ];
  for (const [c, app] of cases) {
    assert.equal('ui' in c, false);
    assert.deepEqual(c.app, app);
  }
  for (const yaml of [`${SERVICE_YAML}ui: { accounts: [] }\n`, `${SERVICE_YAML}ui: {}\n`]) {
    assert.deepEqual(uiIssuesOf(yaml, ENV), [], yaml);
    const c = parseConfig(yaml, ENV);
    assert.equal('ui' in c, false, yaml);
    assert.deepEqual(c.app, APP_THREE, yaml);
  }
});

test('ui with only an address is on with password sign-in alone, and needs no client id or secret', () => {
  const block = "ui: { publicUrl: 'https://visto.example.test/' }\n";
  const alone = { accounts: [], teams: [], publicUrl: 'https://visto.example.test', clientId: null, clientSecret: null };
  const c = parseConfig(`${SERVICE_YAML}${block}`, ENV);
  assert.deepEqual(c.ui, alone);
  assert.equal(githubSignInOn(c.ui!), false);
  assert.deepEqual(c.app, APP_THREE);
  assert.deepEqual(parseConfig(`${minimal}${block}`, KEY).ui, alone);
  assert.deepEqual(parseConfig(`${UI_APP}${block}`, UI_ENV).ui, alone);
});

test('with accounts or a team, GitHub sign-in is on and carries the client id and secret', () => {
  const on = parseConfig(`${UI_APP}ui: { accounts: [octo-lead], publicUrl: 'https://visto.example.test' }\n`, UI_ENV);
  assert.equal(githubSignInOn(on.ui!), true);
  assert.equal(on.ui!.clientId, 'Iv1.0123456789abcdef');
  assert.equal(githubSignInOn(parseConfig(`${UI_APP}ui: { team: acme/reviewers, publicUrl: 'https://visto.example.test' }\n`, UI_ENV).ui!), true);
  assert.equal(githubSignInOn(parseConfig(`${UI_APP}ui: { accounts: [], publicUrl: 'https://visto.example.test' }\n`, UI_ENV).ui!), false);
});

test('ui.openSignIn turns GitHub sign-in on, needs the address, the client id and the secret, and is absent unless written true', () => {
  const sign = { clientId: 'Iv1.0123456789abcdef', clientSecret: 'client-secret-for-tests-only' };
  const open = parseConfig(`${UI_APP}ui: { openSignIn: true, publicUrl: 'https://visto.example.test' }\n`, UI_ENV);
  assert.deepEqual(open.ui, { accounts: [], teams: [], publicUrl: 'https://visto.example.test', ...sign, openSignIn: true });
  assert.equal(githubSignInOn(open.ui!), true);
  const closed = parseConfig(`${UI_APP}ui: { openSignIn: false, accounts: [octo-lead], publicUrl: 'https://visto.example.test' }\n`, UI_ENV);
  assert.equal('openSignIn' in closed.ui!, false);
  assert.deepEqual(uiIssuesOf(`${SERVICE_YAML}ui: { openSignIn: true }\n`, ENV), UI_ISSUES);
  assert.deepEqual(uiIssuesOf(`${SERVICE_YAML}ui: { openSignIn: false }\n`, ENV), []);
  assert.deepEqual(
    uiIssuesOf(`${UI_APP}ui: { openSignIn: 'yes', publicUrl: 'https://visto.example.test' }\n`, UI_ENV),
    ['ui.openSignIn: Invalid input: expected boolean, received string'],
  );
});

test('ui.guests needs ui.openSignIn, is absent unless written true, and false is accepted alone', () => {
  const sign = { clientId: 'Iv1.0123456789abcdef', clientSecret: 'client-secret-for-tests-only' };
  const on = parseConfig(`${UI_APP}ui: { openSignIn: true, guests: true, publicUrl: 'https://visto.example.test' }\n`, UI_ENV);
  assert.deepEqual(on.ui, { accounts: [], teams: [], publicUrl: 'https://visto.example.test', ...sign, openSignIn: true, guests: true });
  const off = parseConfig(`${UI_APP}ui: { openSignIn: true, guests: false, publicUrl: 'https://visto.example.test' }\n`, UI_ENV);
  assert.equal('guests' in off.ui!, false);
  assert.deepEqual(
    uiIssuesOf(`${UI_APP}ui: { accounts: [octo-lead], guests: true, publicUrl: 'https://visto.example.test' }\n`, UI_ENV),
    ['ui.guests: needs ui.openSignIn'],
  );
  assert.deepEqual(uiIssuesOf(`${SERVICE_YAML}ui: { guests: false }\n`, ENV), []);
  assert.deepEqual(
    uiIssuesOf(`${UI_APP}ui: { openSignIn: true, guests: 'yes', publicUrl: 'https://visto.example.test' }\n`, UI_ENV),
    ['ui.guests: Invalid input: expected boolean, received string'],
  );
});

test('an address written alone that is not one is refused by name, and quotes nothing', () => {
  assert.deepEqual(
    uiIssuesOf(`${SERVICE_YAML}ui: { publicUrl: 'http://visto.example.test' }\n`, ENV),
    ['ui.publicUrl: must be an https URL with no path, query or user, or http://localhost or http://127.0.0.1'],
  );
});

test('ui with accounts or a team is read with the client id, the client secret from its variable and the public address as an origin', () => {
  const sign = { clientId: 'Iv1.0123456789abcdef', clientSecret: 'client-secret-for-tests-only' };
  const named = parseConfig(`${UI_APP}ui: { accounts: [octo-lead], publicUrl: 'https://visto.example.test/' }\n`, UI_ENV);
  assert.deepEqual(named.ui, { accounts: ['octo-lead'], teams: [], publicUrl: 'https://visto.example.test', ...sign });
  assert.deepEqual(named.app, APP_THREE);
  assert.equal(Object.keys(named.app!).length, 3);
  const team = parseConfig(`${UI_APP}ui: { team: acme/reviewers, publicUrl: http://localhost:8080 }\n`, UI_ENV);
  assert.deepEqual(team.ui, { accounts: [], teams: ['acme/reviewers'], publicUrl: 'http://localhost:8080', ...sign });
  assert.equal(Object.keys(team.app!).length, 3);
  // A list of teams is read in the order written.
  const teams = parseConfig(`${UI_APP}ui: { team: [acme/backend, acme/frontend], publicUrl: http://localhost:8080 }\n`, UI_ENV);
  assert.deepEqual(teams.ui, { accounts: [], teams: ['acme/backend', 'acme/frontend'], publicUrl: 'http://localhost:8080', ...sign });
  assert.equal(githubSignInOn(teams.ui!), true);
  for (const [written, origin] of [['http://127.0.0.1', 'http://127.0.0.1'], ['https://visto.example.test:8443', 'https://visto.example.test:8443']] as const) {
    const c = parseConfig(`${UI_APP}ui: { accounts: [octo-lead], team: acme/reviewers, publicUrl: '${written}' }\n`, UI_ENV);
    assert.deepEqual(c.ui, { accounts: ['octo-lead'], teams: ['acme/reviewers'], publicUrl: origin, ...sign }, written);
  }
});

test('ui that names who may open it but lacks the address, the client id or the client secret is refused with each issue, in dry run too, and quotes no value', () => {
  for (const dryRun of ['true', 'false']) {
    const mode = (yaml: string): string => yaml.replace('dryRun: true', `dryRun: ${dryRun}`);
    const refusals: ConfigError[] = [];
    const expect = (yaml: string, issues: string[]): void => {
      const e = refusalOf(mode(yaml), UI_ENV);
      assert.deepEqual(e?.issues, issues, `${dryRun} ${yaml}`);
      refusals.push(e!);
    };
    expect(`${SERVICE_YAML}ui: { accounts: [octo-lead] }\n`, UI_ISSUES);
    expect(`${SERVICE_YAML}ui: { team: acme/reviewers }\n`, UI_ISSUES);
    expect(`${minimal}ui: { accounts: [octo-lead] }\n`, UI_ISSUES);
    expect(`${UI_APP}ui: { accounts: [octo-lead] }\n`, [UI_ISSUES[0]!]);
    expect(`${withAppKeys('clientSecret: { env: APP_CLIENT_SECRET }')}ui: { accounts: [octo-lead], publicUrl: https://visto.example.test }\n`, [UI_ISSUES[1]!]);
    expect(`${withAppKeys('clientId: Iv1.0123456789abcdef')}ui: { accounts: [octo-lead], publicUrl: https://visto.example.test }\n`, [UI_ISSUES[2]!]);
    // In the error that holds the gate's issues, after them.
    expect(`${SERVICE_YAML}ui: { accounts: [octo-lead] }\nrepositories:\n  defaults: { gate: { enabled: true } }\n`, [`repositories.defaults.gate.branches: ${GATE_ISSUE}`, ...UI_ISSUES]);
    for (const e of refusals) {
      for (const value of ['octo-lead', 'acme/reviewers', 'client-secret-for-tests-only', 'Iv1.0123456789abcdef', 'visto.example.test']) {
        assert.ok(!e.message.includes(value), `${value} in ${e.message}`);
      }
    }
  }
});

test('a public address with a path, a query, a user, or plain http to another host is refused by name', () => {
  const ISSUE = 'ui.publicUrl: must be an https URL with no path, query or user, or http://localhost or http://127.0.0.1';
  const bad = [
    'https://visto.example.test/ui', 'https://visto.example.test/?a=1', 'https://u:p@visto.example.test', 'http://visto.example.test', 'ftp://x.test',
    'https://u@visto.example.test', 'https://visto.example.test/#top', ' https://visto.example.test', 'http://localhost.example.test', 'visto.example.test', '',
  ];
  for (const written of bad) {
    const issues = uiIssuesOf(`${UI_APP}ui: { accounts: [octo-lead], publicUrl: '${written}' }\n`, UI_ENV);
    assert.deepEqual(issues, [ISSUE], written);
    for (const issue of issues) {
      assert.ok(issue.startsWith('ui.publicUrl:'), issue);
      for (const part of ['example.test', 'x.test', 'u:p', 'u@']) assert.ok(!issue.includes(part), issue);
    }
  }
});

test('an account that is not a login, and a team that is not org/slug, are refused by name', () => {
  const logins = (n: number): string => Array.from({ length: n }, (_, i) => `octo-${i}`).join(', ');
  const bad: Array<[string, string]> = [
    ['accounts: [octo_lead]', 'ui.accounts'], ["accounts: ['']", 'ui.accounts'], [`accounts: [${logins(101)}]`, 'ui.accounts'],
    [`accounts: [${'a'.repeat(40)}]`, 'ui.accounts'], ['team: acme', 'ui.team'], ["team: 'acme/re viewers'", 'ui.team'],
    ['team: []', 'ui.team'], ['team: [acme/reviewers, acme]', 'ui.team'],
    [`team: [${Array.from({ length: 11 }, (_, i) => `acme/t${i}`).join(', ')}]`, 'ui.team'],
  ];
  for (const [body, where] of bad) {
    const issues = uiIssuesOf(`${UI_APP}ui: { ${body}, publicUrl: https://visto.example.test }\n`, UI_ENV);
    assert.ok(issues.length > 0, body);
    for (const issue of issues) {
      assert.ok(issue.startsWith(where), issue);
      for (const value of ['octo_lead', 'acme', 're viewers', 'aaaa']) assert.ok(!issue.includes(value), issue);
    }
  }
  assert.equal(uiIssuesOf(`${UI_APP}ui: { accounts: [${logins(100)}, ${'a'.repeat(39)}], publicUrl: https://visto.example.test }\n`, UI_ENV).length, 1);
  assert.equal(parseConfig(`${UI_APP}ui: { accounts: [${logins(99)}, ${'a'.repeat(39)}], publicUrl: https://visto.example.test }\n`, UI_ENV).ui?.accounts.length, 100);
});

test('a client id that is not one is refused with its own issue, which quotes no value', () => {
  const ISSUE = 'app.clientId: must be 1 to 100 letters, digits, dots, hyphens or underscores';
  for (const written of ['not a client id', '', 'x'.repeat(101), 'Iv1.0123/456']) {
    const yaml = `${withAppKeys(`clientId: '${written}', clientSecret: { env: APP_CLIENT_SECRET }`)}ui: { accounts: [octo-lead], publicUrl: https://visto.example.test }\n`;
    assert.deepEqual(uiIssuesOf(yaml, UI_ENV), [ISSUE], written);
  }
  assert.equal(parseConfig(`${UI_APP}ui: { accounts: [octo-lead], publicUrl: https://visto.example.test }\n`, UI_ENV).ui?.clientId, 'Iv1.0123456789abcdef');
});

test('a client secret written is resolved whatever ui says, and refused when its variable is not set', () => {
  const NOT_SET = ['app.clientSecret: environment variable APP_CLIENT_SECRET is not set'];
  const secretOnly = withAppKeys('clientSecret: { env: APP_CLIENT_SECRET }');
  for (const env of [ENV, { ...ENV, APP_CLIENT_SECRET: '' }]) {
    assert.deepEqual(uiIssuesOf(secretOnly, env), NOT_SET);
    assert.deepEqual(uiIssuesOf(`${secretOnly}ui: { accounts: [] }\n`, env), NOT_SET);
    assert.deepEqual(uiIssuesOf(`${UI_APP}ui: { accounts: [octo-lead], publicUrl: https://visto.example.test }\n`, env), NOT_SET);
  }
  for (const yaml of [secretOnly, `${secretOnly}ui: { accounts: [] }\n`]) {
    const c = parseConfig(yaml, UI_ENV);
    assert.equal('ui' in c, false);
    assert.deepEqual(c.app, APP_THREE);
  }
});

test("the example's ui block, uncommented with the app's client id and secret, reads who may open the UI and what sign-in needs", () => {
  const text = uncomment(uncomment(example(), '# app:'), '# ui:')
    .replace('  # clientId:', '  clientId:')
    .replace('  # clientSecret:', '  clientSecret:');
  const env = {
    ...exampleEnv, APP_PRIVATE_KEY: PEM, ALERT_WEBHOOK_URL: 'https://alerts.example.test/in/abc', WEBHOOK_SECRET: 'hook-secret-value',
    DATABASE_URL: 'postgres://u:p@db:5432/visto', APP_CLIENT_SECRET: 'client-secret-for-tests-only',
  };
  const c = parseConfig(text, env);
  assert.deepEqual(c.ui, {
    accounts: ['octo-lead'], teams: ['acme/reviewers'], publicUrl: 'https://visto.example.test',
    clientId: 'Iv1.0123456789abcdef', clientSecret: env.APP_CLIENT_SECRET,
  });
});

test('a document read is checked as its text is, and the check does not change it', () => {
  for (const [text, env] of [[example(), exampleEnv], [SERVICE_YAML, ENV]] as const) {
    const doc = readYaml(text);
    const before = structuredClone(doc);
    assert.deepEqual(parseDocument(doc, env), parseConfig(text, env));
    assert.deepEqual(doc, before);
  }
  assert.throws(() => readYaml('a: ['), (e: unknown) =>
    e instanceof ConfigError && e.issues.length === 1 && e.issues[0]!.startsWith('not valid YAML at line 1, column 5 (')
    && e.details.length === 1 && e.details[0]!.path.length === 0 && e.details[0]!.message === e.issues[0]);
});

test('each issue carries its place as keys and its text after the place, in the order of the issues', () => {
  const failure = (text: string, env: Record<string, string | undefined>): ConfigError => {
    try { parseConfig(text, env); } catch (e) { if (e instanceof ConfigError) return e; throw e; }
    throw new Error('expected a ConfigError');
  };
  const check = (e: ConfigError, path: Array<string | number>, message: string): void => {
    assert.equal(e.details.length, e.issues.length);
    assert.deepEqual(e.details[0], { path, message });
    assert.equal(e.issues[0], `${path.length === 0 ? '(root)' : path.join('.')}: ${message}`);
  };
  const limits = failure(minimal + 'limits: { queueConcurrency: 0 }\n', { MODEL_KEY: 'k' });
  assert.deepEqual(limits.details[0]!.path, ['limits', 'queueConcurrency']);
  assert.equal(limits.issues[0], `limits.queueConcurrency: ${limits.details[0]!.message}`);
  assert.equal(limits.details.length, limits.issues.length);
  check(
    failure(minimal + 'repositories:\n  overrides:\n    acme/shop.js: { gate: { enabled: true } }\n', { MODEL_KEY: 'k' }),
    ['repositories', 'overrides', 'acme/shop.js', 'gate', 'branches'], 'must name at least one branch when the gate is enabled',
  );
  check(
    failure(minimal + 'auditKey: { env: AUDIT }\nrepositories:\n  defaults: { score: { autoApprove: true, auditShare: 5 } }\n', { MODEL_KEY: 'k' }),
    ['auditKey'], 'environment variable AUDIT is not set',
  );
  check(
    failure(withScorer, scorerEnv),
    ['repositories', 'defaults', 'score', 'threshold'], 'must be written when scorer is set',
  );
  check(failure(minimal, {}), ['model', 'apiKey'], 'environment variable MODEL_KEY is not set');
  check(failure(minimal + 'x: 1\n', { MODEL_KEY: 'k' }), [], 'Unrecognized key: "x" (x)');
  assert.deepEqual(new ConfigError(['a: b']).details, [{ path: [], message: 'a: b' }]);
});

test("the gate's branches read * as they do today", () => {
  const c = parseConfig(minimal + "repositories:\n  defaults:\n    gate: { enabled: true, branches: [main, '*'] }\n", { MODEL_KEY: 'k' });
  assert.deepEqual(c.repositories.defaults.gate.branches, ['main', '*']);
});

test('instructionFiles defaults to five files and two directories, an override replaces the list whole, and [] reads none', () => {
  const unwritten = parseConfig(SERVICE_YAML, ENV);
  assert.deepEqual(repoConfigFor(unwritten, 'acme/shop').instructionFiles, [...DEFAULT_INSTRUCTION_FILES]);
  assert.deepEqual([...DEFAULT_INSTRUCTION_FILES], ['AGENTS.md', 'CLAUDE.md', '.cursorrules', '.github/copilot-instructions.md', 'REVIEW.md', '.cursor/rules', '.claude/rules']);
  const none = parseConfig(repos('  overrides:\n    acme/shop: { instructionFiles: [] }\n'), ENV);
  assert.deepEqual(repoConfigFor(none, 'acme/shop').instructionFiles, []);
  assert.deepEqual(repoConfigFor(none, 'acme/web').instructionFiles, [...DEFAULT_INSTRUCTION_FILES]);
  const one = parseConfig(repos('  overrides:\n    acme/shop: { instructionFiles: [docs/AGENTS.md] }\n'), ENV);
  assert.deepEqual(repoConfigFor(one, 'acme/shop').instructionFiles, ['docs/AGENTS.md']);
  assert.deepEqual(repoConfigFor(one, 'acme/web').instructionFiles, [...DEFAULT_INSTRUCTION_FILES]);
});

test('an instruction file is refused unless it is a plain path from the root', () => {
  const refused = [
    '/AGENTS.md', 'docs\\\\a.md', 'a//b.md', './a.md', 'a/../b.md', 'docs/', '*.md', 'a?.md', '[x].md', "''", 'a'.repeat(199) + '.md',
    '"a\\u0007b"', '"a\\u0085b"', '"a\\u007Fb"', '.env', 'config/.ssh/notes.md',
    '"a\\u200bb.md"', '"a\\u202eb.md"', '"a\\u034fb.md"', '"a\\u3164b.md"', "' AGENTS.md'", "'AGENTS.md '", 'a<b.md', 'a>b.md', 'a`b.md',
  ];
  for (const path of refused) {
    const entry = path.startsWith("'") || path.startsWith('"') ? path : `'${path}'`;
    assert.deepEqual(
      issuesOf(repos(`  defaults: { instructionFiles: [${entry}] }\n`)),
      ['repositories.defaults.instructionFiles.0: must be a path from the repository root, such as AGENTS.md or .cursor/rules'],
      path,
    );
  }
  for (const path of ['.github/copilot-instructions.md', '.cursorrules', '.cursor/rules', 'a'.repeat(200)]) {
    const c = parseConfig(repos(`  defaults: { instructionFiles: ['${path}'] }\n`), ENV);
    assert.deepEqual(repoConfigFor(c, 'acme/shop').instructionFiles, [path]);
  }
});

test('instructionFiles holds at most 10 paths and repeats none, letter case aside', () => {
  assert.deepEqual(issuesOf(repos('  defaults: { instructionFiles: [AGENTS.md, agents.md] }\n')), ['repositories.defaults.instructionFiles: must not repeat an entry']);
  const list = (n: number): string => `[${Array.from({ length: n }, (_, i) => `docs/f${i}.md`).join(', ')}]`;
  const issues = issuesOf(repos(`  defaults: { instructionFiles: ${list(11)} }\n`));
  assert.equal(issues.length, 1);
  assert.ok(issues[0]!.startsWith('repositories.defaults.instructionFiles:'), issues[0]!);
  assert.equal(repoConfigFor(parseConfig(repos(`  defaults: { instructionFiles: ${list(10)} }\n`), ENV), 'acme/shop').instructionFiles?.length, 10);
});
