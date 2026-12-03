import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadMigrations, MIGRATIONS_DIR, migrate } from '../db/migrate.ts';
import { pgliteDb } from '../db/pglite.ts';
import { savePullRequest } from '../db/pull-requests.ts';
import { markPublished, recordRun } from '../db/review-runs.ts';
import { testDb } from '../db/testing.ts';
import type { Db } from '../db/types.ts';
import { decisionsCsv, rangeOf } from './decisions-export.ts';
import { main, parseArgs, runCommand } from './decisions-cli.ts';

const USAGE = 'usage: decisions --config <path> --repo <owner/name> [--from <YYYY-MM-DD> --to <YYYY-MM-DD>]';
const at = (seconds: number): string => new Date(Date.parse('2026-03-01T10:00:00.000Z') + seconds * 1000).toISOString();
const REF = { service: 'github', owner: 'acme', repo: 'shop', number: 7 } as const;
const HEAD = '3f9c2e1a7b04' + 'a'.repeat(28);
const base = ['--config', 'config.yml', '--repo', 'acme/shop'];

/** Parses `argv` and returns the message of the usage error it throws. */
function usageOf(argv: string[]): string {
  try {
    parseArgs(argv);
  } catch (error) {
    assert.ok(error instanceof Error && error.name === 'UsageError', String(error));
    return error.message;
  }
  return 'no error';
}

test('parseArgs reads the usage line forms', () => {
  assert.deepEqual(parseArgs(base), { config: 'config.yml', repo: 'acme/shop', range: null });
  assert.deepEqual(parseArgs(['--repo', 'Acme/Shop', '--config', 'c.yml', '--to', '2026-03-31', '--from', '2026-03-01']),
    { config: 'c.yml', repo: 'acme/shop', range: { from: '2026-03-01', to: '2026-03-31' } });
});

test('parseArgs refuses a missing repo, an option twice, a half range, a bad name, a bad date and an unknown option', () => {
  for (const argv of [
    ['--config', 'c.yml'], ['--repo', 'acme/shop'], [...base, '--repo', 'acme/shop'], [...base, '--from', '2026-03-01'], [...base, '--to', '2026-03-01'],
    ['--config', 'c.yml', '--repo', 'shop'], ['--config', 'c.yml', '--repo', 'acme/shop/x'], ['--config', 'c.yml', '--repo', `${'a'.repeat(101)}/shop`],
    [...base, '--from', '2026-03-31', '--to', '2026-03-01'], [...base, '--from', 'x', '--to', 'y'], [...base, '--format', 'json'], [...base, 'extra'], [...base, '--from'],
    ['--help'], [],
  ]) {
    assert.equal(usageOf(argv), USAGE, argv.join(' '));
  }
});

async function seeded(): Promise<Db> {
  const db = await testDb();
  await savePullRequest(db, {
    ref: REF, author: 'octo-dev', authorIsBot: false, baseBranch: 'main', headBranch: 'feature', headSha: HEAD, draft: false,
    state: 'merged', mergedAt: at(600), closedAt: at(605), mergeCommit: null, installation: null, updatedAt: at(0), title: 'TITLE',
  });
  const id = await recordRun(db, {
    ref: REF, job: null, trigger: 'automatic', mode: 'full', dryRun: false, headSha: HEAD, baseSha: 'base-1', baseBranch: 'main',
    outcome: 'ok', failureStage: null, failureCode: null, needsHuman: false, highestScore: 30, body: 'BODY', comments: [],
    result: { scores: [], models: ['vendor/model-a'] }, usage: { calls: 1, inputTokens: 1, outputTokens: 1, cachedTokens: 0, cost: 0 },
    startedAt: at(0), finishedAt: at(60), serviceVersion: '0.10.0',
  });
  await markPublished(db, id, {
    reviewId: 'r-1', publishedAt: at(120), body: 'BODY', inlineDropped: false, decided: { threshold: 70, threads: 'strict', read: null },
    shadowCode: 'approved', shadowRule: 'off',
  });
  return db;
}

test('runCommand writes the file exactly as decisionsCsv gives it, and nothing else', async () => {
  const db = await seeded();
  const clock = (): Date => new Date('2026-03-10T00:00:00.000Z');
  for (const range of [null, rangeOf('2026-03-01', '2026-03-31') as { from: string; to: string }]) {
    const wrote: string[] = [];
    const errs: string[] = [];
    const code = await runCommand({ config: 'c.yml', repo: 'acme/shop', range }, { db, clock, threshold: 70, out: (t) => wrote.push(t), err: (l) => errs.push(l) });
    const expected = await decisionsCsv({ db, clock, threshold: 70, turn: (work) => work(), stopped: () => false }, 'acme/shop', range);
    assert.ok(typeof expected !== 'string');
    assert.deepEqual([code, wrote, errs], [0, [expected.csv], []]);
    assert.equal(expected.rows, 1);
  }
  await db.close();
});

test('a failure is its short code alone on err, exit 1', async () => {
  const db = await seeded();
  const clock = (): Date => new Date('2026-03-10T00:00:00.000Z');
  const wrote: string[] = [];
  const errs: string[] = [];
  const failing: Db = { ...db, query: () => Promise.reject(new Error('secret detail')) };
  assert.equal(await runCommand({ config: 'c.yml', repo: 'acme/shop', range: null }, { db: failing, clock, threshold: 70, out: (t) => wrote.push(t), err: (l) => errs.push(l) }), 1);
  assert.deepEqual(wrote, []);
  assert.equal(errs.length, 1);
  assert.doesNotMatch(errs[0]!, /secret/);
  await db.close();
});

test('a database migrated only below 0019 is not_migrated, exit 1', async () => {
  const db = await pgliteDb();
  await migrate(db, loadMigrations(MIGRATIONS_DIR).filter((m) => m.name < '0019_approval_shadow'));
  const wrote: string[] = [];
  const errs: string[] = [];
  const code = await runCommand({ config: 'c.yml', repo: 'acme/shop', range: null }, { db, clock: () => new Date(), threshold: 70, out: (t) => wrote.push(t), err: (l) => errs.push(l) });
  assert.deepEqual([code, wrote, errs], [1, [], ['not_migrated']]);
  await db.close();
});

test('main with a config that cannot be read, or a wrong option, prints the usage on err, exit 2, nothing on out', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'visto-decisions-'));
  try {
    for (const [argv, line] of [
      [['--config', join(dir, 'missing.yml'), '--repo', 'acme/shop'], 'usage: cannot read --config'],
      [['--help'], USAGE],
      [['--config', 'c.yml', '--repo', 'acme/shop', '--wrong', 'x'], USAGE],
    ] as const) {
      const wrote: string[] = [];
      const errs: string[] = [];
      assert.equal(await main([...argv], {}, (t) => wrote.push(t), (l) => errs.push(l)), 2, argv.join(' '));
      assert.deepEqual([wrote, errs], [[], [line]], argv.join(' '));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("package.json's decisions script runs this file", () => {
  const scripts = (JSON.parse(readFileSync('package.json', 'utf8')) as { scripts: Record<string, string> }).scripts;
  assert.equal(scripts['decisions'], 'node src/ui/decisions-cli.ts');
});
