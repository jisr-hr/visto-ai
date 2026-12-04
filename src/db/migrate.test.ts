import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isApplied, loadMigrations, MIGRATIONS_DIR, migrate } from './migrate.ts';
import { pgliteDb } from './pglite.ts';
import { spentSince } from './review-runs.ts';
import { testDb } from './testing.ts';
import type { Db } from './types.ts';

const one = { name: '0001_a', sql: 'create table visto_ai.a (n integer);' };
const two = { name: '0002_b', sql: 'create table visto_ai.b (n integer); insert into visto_ai.b values (1);' };

/** A run row written by statement, as the schema before the later migrations took it (recordRun writes the newest columns). */
const insertOldRun = async (db: Db, dryRun: boolean): Promise<number> => {
  const rows = await db.query<{ id: number }>(
    `insert into visto_ai.review_runs
       (service, owner, repo, number, trigger, mode, dry_run, head_sha, base_sha, base_branch, outcome, needs_human, highest_score, body, comments, result,
        calls, input_tokens, output_tokens, cached_tokens, cost, started_at, finished_at)
     values ('github', 'acme', 'shop', 7, 'automatic', 'full', $1, 'h1', $2, 'main', 'ok', false, 35, 'text', '[]'::jsonb, '{"findings":[]}'::jsonb,
             1, 1000, 200, 0, 0.5, '2026-03-01T10:00:00.000Z', '2026-03-01T10:01:00.000Z')
     returning id`,
    [dryRun, dryRun ? 'b1' : 'merge000']);
  return rows[0]!.id;
};

test('migrations apply in name order, once each', async () => {
  const db = await pgliteDb();
  assert.deepEqual(await migrate(db, [two, one]), ['0001_a', '0002_b']);
  assert.deepEqual(await migrate(db, [two, one]), []);
  assert.deepEqual(await db.query('select name from visto_ai.schema_migrations order by name'), [{ name: '0001_a' }, { name: '0002_b' }]);
  await db.close();
});
test('a migration that fails leaves nothing behind', async () => {
  const db = await pgliteDb();
  await migrate(db, []);
  const bad = { name: '0003_c', sql: 'create table visto_ai.c (n integer); select nope();' };
  await assert.rejects(migrate(db, [bad]));
  assert.deepEqual(await db.query("select to_regclass('visto_ai.c')::text as c"), [{ c: null }]);
  assert.deepEqual(await db.query("select name from visto_ai.schema_migrations where name = '0003_c'"), []);
  await db.close();
});
test('a database ahead of the code is refused', async () => {
  const db = await pgliteDb();
  await migrate(db, [one]);
  await assert.rejects(migrate(db, [two]), /unknown_migration_applied/);
  await db.close();
});
test('migrating nothing creates the schema and its ledger', async () => {
  const db = await pgliteDb();
  await migrate(db, []);
  assert.deepEqual(await db.query('select count(*)::int as n from visto_ai.schema_migrations'), [{ n: 0 }]);
  assert.deepEqual(
    await db.query("select column_name, data_type, is_nullable from information_schema.columns where table_schema = 'visto_ai' and table_name = 'schema_migrations' order by column_name"),
    [
      { column_name: 'applied_at', data_type: 'timestamp with time zone', is_nullable: 'NO' },
      { column_name: 'name', data_type: 'text', is_nullable: 'NO' },
    ]);
  assert.deepEqual(await db.query("select count(*)::int as n from pg_constraint where conrelid = 'visto_ai.schema_migrations'::regclass and contype = 'p'"), [{ n: 1 }]);
  await db.close();
});
test('loadMigrations reads the .sql files in name order', () => {
  const dir = mkdtempSync(join(tmpdir(), 'visto-migrations-'));
  try {
    writeFileSync(join(dir, '0002_b.sql'), 'select 2;');
    writeFileSync(join(dir, '0001_a.sql'), 'select 1;');
    writeFileSync(join(dir, 'notes.txt'), 'x');
    writeFileSync(join(dir, '.gitkeep'), '');
    assert.deepEqual(loadMigrations(dir), [{ name: '0001_a', sql: 'select 1;' }, { name: '0002_b', sql: 'select 2;' }]);
  } finally {
    rmSync(dir, { recursive: true });
  }
});
test('testDb resolves with the ledger in place', async () => {
  const db = await testDb();
  const names = (await db.query<{ name: string }>('select name from visto_ai.schema_migrations')).map((r) => r.name);
  assert.ok(names.includes('0001_receiving'));
  assert.ok(names.includes('0002_jobs'));
  assert.ok(names.includes('0003_publishing'));
  assert.ok(names.includes('0004_scores'));
  assert.ok(names.includes('0005_notes'));
  assert.equal(names.indexOf('0005_notes'), names.indexOf('0004_scores') + 1);
  assert.equal(names.indexOf('0006_publish_tried'), names.indexOf('0005_notes') + 1);
  assert.equal(names.indexOf('0007_score_surroundings'), names.indexOf('0006_publish_tried') + 1);
  assert.equal(names.indexOf('0008_gate'), names.indexOf('0007_score_surroundings') + 1);
  assert.equal(names.indexOf('0009_feedback'), names.indexOf('0008_gate') + 1);
  assert.equal(names.indexOf('0010_memory'), names.indexOf('0009_feedback') + 1);
  await db.close();
});
test('a migration switches the statement timeout off for itself', async () => {
  const db = await pgliteDb();
  const seen: string[] = [];
  const spy: Db = { ...db, transaction: (work) => db.transaction((tx) => work({
    ...tx,
    query: (text, params) => { seen.push(text); return tx.query(text, params); },
    script: (sql) => { seen.push(sql); return tx.script(sql); },
  })) };
  await migrate(spy, [{ name: '0001_x', sql: 'create table visto_ai.x (n integer);' }]);
  assert.equal(seen[0], 'set local statement_timeout = 0');
});
test('a migration that is applied says so, and a database with no ledger says no', async () => {
  const db = await pgliteDb();
  assert.equal(await isApplied(db, '0001_a'), false);
  await migrate(db, [one]);
  assert.equal(await isApplied(db, '0001_a'), true);
  assert.equal(await isApplied(db, '0002_b'), false);
  await db.close();
  const full = await testDb();
  assert.equal(await isApplied(full, '0010_memory'), true);
  await full.close();
});
test('the memory migration applies over rows of the release before it, and leaves them unlearned', async () => {
  const db = await pgliteDb();
  const all = loadMigrations(MIGRATIONS_DIR);
  await migrate(db, all.filter((m) => m.name < '0010_memory'));
  await db.query(
    `insert into visto_ai.pull_requests (service, owner, repo, number, author, author_is_bot, base_branch, head_branch, head_sha, draft, state, updated_at)
     values ('github', 'acme', 'shop', 7, 'octo-dev', false, 'main', 'feature', 'aaa111', false, 'closed', '2026-03-01T10:00:00Z')`);
  await db.query(
    `insert into visto_ai.human_activity (service, owner, repo, number, kind, source_id, author, body, at)
     values ('github', 'acme', 'shop', 7, 'inline_comment', 'c-1', 'octo-lead', 'check this', '2026-03-01T10:00:00Z')`);
  assert.deepEqual(await migrate(db, all.filter((m) => m.name <= '0010_memory')), ['0010_memory']);
  assert.deepEqual(await db.query('select learned_at, learn_attempts from visto_ai.pull_requests'), [{ learned_at: null, learn_attempts: 0 }]);
  assert.deepEqual(await db.query('select learned_at, body from visto_ai.human_activity'), [{ learned_at: null, body: 'check this' }]);
  assert.deepEqual(await db.query('select count(*)::int as n from visto_ai.memory_records'), [{ n: 0 }]);
  assert.deepEqual(await db.query('select count(*)::int as n from visto_ai.learning'), [{ n: 0 }]);
  await db.close();
});
test('0011_lessons comes right after 0010_memory, and applies over the rows of the release before it', async () => {
  const ledger = await testDb();
  const names = (await ledger.query<{ name: string }>('select name from visto_ai.schema_migrations order by name')).map((r) => r.name);
  assert.equal(names.indexOf('0011_lessons'), names.indexOf('0010_memory') + 1);
  await ledger.close();
  const db = await pgliteDb();
  const all = loadMigrations(MIGRATIONS_DIR);
  await migrate(db, all.filter((m) => m.name < '0011_lessons'));
  await db.query(
    `insert into visto_ai.memory_records (service, owner, repo, kind, source_ref, created_at, expires_at, number, path, directory, excerpt)
     values ('github', 'acme', 'shop', 'human_signal', '7:h1:src/billing/tax.ts', '2026-03-01T10:00:00Z', '2026-08-28T10:00:00Z', 7,
             'src/billing/tax.ts', 'src/billing', 'check this')`);
  await insertOldRun(db, true);
  assert.deepEqual(await migrate(db, all.filter((m) => m.name <= '0011_lessons')), ['0011_lessons']);
  assert.deepEqual(await db.query('select source_ref, lesson from visto_ai.memory_records'), [{ source_ref: '7:h1:src/billing/tax.ts', lesson: null }]);
  assert.equal(await spentSince(db, '2026-03-01T00:00:00.000Z'), 0.5);
  assert.deepEqual(await db.query('select count(*)::int as n from visto_ai.reply_verdicts'), [{ n: 0 }]);
  assert.deepEqual(await db.query('select count(*)::int as n from visto_ai.judge_calls'), [{ n: 0 }]);
  await db.close();
});
test('a verdict\'s classification is one of five, in lower case, a reply has one row, and its attempts start at 0', async () => {
  const db = await testDb();
  const insert = (reply: string, classification: string | null, owner = 'acme'): Promise<unknown> => db.query(
    `insert into visto_ai.reply_verdicts (service, owner, repo, number, reply, finding, classification, outcome, judged_at)
     values ('github', $1, 'shop', 7, $2, 'c-1', $3, 'none', '2026-03-02T10:00:00Z')`, [owner, reply, classification]);
  await assert.rejects(insert('r-1', 'praise'));
  await assert.rejects(insert('r-1', 'Noise'));
  for (const c of ['confirmed_fix', 'valid_pushback', 'invalid_pushback', 'question', 'noise']) await insert(`r-${c}`, c);
  await insert('r-null', null);
  await assert.rejects(insert('r-null', 'noise', 'octo'));
  assert.deepEqual(await db.query("select attempts from visto_ai.reply_verdicts where reply = 'r-null'"), [{ attempts: 0 }]);
  assert.deepEqual(await db.query('select count(*)::int as n from visto_ai.reply_verdicts'), [{ n: 6 }]);
  await db.close();
});
test('0012_reverts comes right after 0011_lessons, and applies over the rows of the release before it', async () => {
  const ledger = await testDb();
  const names = (await ledger.query<{ name: string }>('select name from visto_ai.schema_migrations order by name')).map((r) => r.name);
  assert.equal(names.indexOf('0012_reverts'), names.indexOf('0011_lessons') + 1);
  await ledger.close();
  const db = await pgliteDb();
  const all = loadMigrations(MIGRATIONS_DIR);
  await migrate(db, all.filter((m) => m.name <= '0011_lessons'));
  await db.query(
    `insert into visto_ai.pull_requests (service, owner, repo, number, author, author_is_bot, base_branch, head_branch, head_sha, draft, state,
                                         merged_at, closed_at, merge_commit, updated_at)
     values ('github', 'acme', 'shop', 7, 'octo-dev', false, 'main', 'feature', 'aaa111', false, 'merged',
             '2026-03-05T09:00:00Z', '2026-03-05T09:00:00Z', 'fff999', '2026-03-05T09:00:00Z')`);
  await db.query(
    `insert into visto_ai.memory_records (service, owner, repo, kind, source_ref, created_at, expires_at, number, path, directory, excerpt)
     values ('github', 'acme', 'shop', 'human_signal', '7:h1:src/billing/tax.ts', '2026-03-01T10:00:00Z', '2026-08-28T10:00:00Z', 7,
             'src/billing/tax.ts', 'src/billing', 'check this')`);
  const prs = 'select number, state, merged_at, merge_commit from visto_ai.pull_requests';
  const records = 'select source_ref, kind, number, path, directory, excerpt, lesson from visto_ai.memory_records';
  const before = [await db.query(prs), await db.query(records)];
  assert.deepEqual(await migrate(db, all.filter((m) => m.name <= '0012_reverts')), ['0012_reverts']);
  assert.deepEqual([await db.query(prs), await db.query(records)], before);
  assert.deepEqual(await db.query('select reverts from visto_ai.pull_requests'), [{ reverts: null }]);
  assert.deepEqual(await db.query('select reverted from visto_ai.memory_records'), [{ reverted: null }]);
  assert.deepEqual(
    await db.query("select data_type, is_nullable from information_schema.columns where table_schema = 'visto_ai' and table_name = 'pull_requests' and column_name = 'reverts'"),
    [{ data_type: 'integer', is_nullable: 'YES' }]);
  await db.close();
});
test('0013_approval comes right after 0012_reverts, and applies over the rows of the release before it', async () => {
  const ledger = await testDb();
  const names = (await ledger.query<{ name: string }>('select name from visto_ai.schema_migrations order by name')).map((r) => r.name);
  assert.equal(names.indexOf('0013_approval'), names.indexOf('0012_reverts') + 1);
  await ledger.close();
  const db = await pgliteDb();
  const all = loadMigrations(MIGRATIONS_DIR);
  await migrate(db, all.filter((m) => m.name <= '0012_reverts'));
  const id = await insertOldRun(db, false);
  await db.query(
    `update visto_ai.review_runs set published = true, review_id = '501', published_at = '2026-03-01T10:01:30Z', inline_dropped = false
     where id = $1`, [id]);
  const before = await db.query('select * from visto_ai.review_runs');
  assert.deepEqual(await migrate(db, all.filter((m) => m.name <= '0013_approval')), ['0013_approval']);
  const added = ['approved', 'approval_code', 'dismissed_at', 'dismissed_by', 'dismiss_failure', 'stood_at_merge'];
  const after = await db.query('select * from visto_ai.review_runs');
  assert.deepEqual(after.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !added.includes(k)))), before);
  assert.deepEqual(
    await db.query(`select ${added.join(', ')} from visto_ai.review_runs`),
    [{ approved: false, approval_code: null, dismissed_at: null, dismissed_by: null, dismiss_failure: null, stood_at_merge: null }]);
  assert.deepEqual(
    await db.query(
      `select column_name, data_type, is_nullable from information_schema.columns
       where table_schema = 'visto_ai' and table_name = 'review_runs' and column_name = any($1::text[]) order by column_name`, [added]),
    [
      { column_name: 'approval_code', data_type: 'text', is_nullable: 'YES' },
      { column_name: 'approved', data_type: 'boolean', is_nullable: 'NO' },
      { column_name: 'dismiss_failure', data_type: 'text', is_nullable: 'YES' },
      { column_name: 'dismissed_at', data_type: 'timestamp with time zone', is_nullable: 'YES' },
      { column_name: 'dismissed_by', data_type: 'text', is_nullable: 'YES' },
      { column_name: 'stood_at_merge', data_type: 'timestamp with time zone', is_nullable: 'YES' },
    ]);
  assert.deepEqual(
    await db.query("select indexname from pg_indexes where schemaname = 'visto_ai' and indexname = 'review_runs_standing'"),
    [{ indexname: 'review_runs_standing' }]);
  await db.close();
});
test('0014_ui adds the title, the stage, the retry code and the two tables of sign-in, and every row stored before reads as none', async () => {
  const ledger = await testDb();
  const names = (await ledger.query<{ name: string }>('select name from visto_ai.schema_migrations order by name')).map((r) => r.name);
  assert.equal(names.indexOf('0014_ui'), names.indexOf('0013_approval') + 1);
  await ledger.close();
  const db = await pgliteDb();
  const all = loadMigrations(MIGRATIONS_DIR);
  await migrate(db, all.filter((m) => m.name < '0014_ui'));
  await db.query(
    `insert into visto_ai.pull_requests (service, owner, repo, number, author, author_is_bot, base_branch, head_branch, head_sha, draft, state, updated_at)
     values ('github', 'acme', 'shop', 7, 'octo-dev', false, 'main', 'feature', 'aaa111', false, 'open', '2026-03-01T10:00:00Z')`);
  await db.query(
    `insert into visto_ai.jobs (service, owner, repo, number, reason, head_sha, status, run_at, starts, created_at, started_at, trigger)
     values ('github', 'acme', 'shop', 7, 'opened', 'aaa111', 'running', '2026-03-01T10:00:00Z', 1, '2026-03-01T10:00:00Z', '2026-03-01T10:00:05Z',
             'automatic')`);
  const prsBefore = await db.query('select * from visto_ai.pull_requests');
  const jobsBefore = await db.query('select * from visto_ai.jobs');
  assert.deepEqual(await migrate(db, all.filter((m) => m.name <= '0014_ui')), ['0014_ui']);
  const jobColumns = ['stage', 'stage_at', 'batch', 'batches', 'threads_due', 'retry_code'];
  const without = (rows: Array<Record<string, unknown>>, added: string[]) =>
    rows.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !added.includes(k))));
  assert.deepEqual(without(await db.query('select * from visto_ai.pull_requests'), ['title']), prsBefore);
  assert.deepEqual(without(await db.query('select * from visto_ai.jobs'), jobColumns), jobsBefore);
  assert.deepEqual(await db.query('select title from visto_ai.pull_requests'), [{ title: null }]);
  assert.deepEqual(
    await db.query(`select ${jobColumns.join(', ')} from visto_ai.jobs`),
    [{ stage: null, stage_at: null, batch: null, batches: null, threads_due: null, retry_code: null }]);
  const columns = (table: string) => db.query<{ column_name: string; data_type: string; is_nullable: string }>(
    `select column_name, data_type, is_nullable from information_schema.columns
     where table_schema = 'visto_ai' and table_name = $1 order by column_name`, [table]);
  assert.deepEqual(
    (await columns('pull_requests')).filter((c) => c.column_name === 'title'),
    [{ column_name: 'title', data_type: 'text', is_nullable: 'YES' }]);
  assert.deepEqual(
    (await columns('jobs')).filter((c) => jobColumns.includes(c.column_name)),
    [
      { column_name: 'batch', data_type: 'integer', is_nullable: 'YES' },
      { column_name: 'batches', data_type: 'integer', is_nullable: 'YES' },
      { column_name: 'retry_code', data_type: 'text', is_nullable: 'YES' },
      { column_name: 'stage', data_type: 'text', is_nullable: 'YES' },
      { column_name: 'stage_at', data_type: 'timestamp with time zone', is_nullable: 'YES' },
      { column_name: 'threads_due', data_type: 'integer', is_nullable: 'YES' },
    ]);
  assert.deepEqual(await columns('ui_sessions'), [
    { column_name: 'created_at', data_type: 'timestamp with time zone', is_nullable: 'NO' },
    { column_name: 'expires_at', data_type: 'timestamp with time zone', is_nullable: 'NO' },
    { column_name: 'id_hash', data_type: 'text', is_nullable: 'NO' },
    { column_name: 'last_used_at', data_type: 'timestamp with time zone', is_nullable: 'NO' },
    { column_name: 'login', data_type: 'text', is_nullable: 'NO' },
    { column_name: 'via', data_type: 'text', is_nullable: 'NO' },
  ]);
  assert.deepEqual(await columns('ui_states'), [
    { column_name: 'expires_at', data_type: 'timestamp with time zone', is_nullable: 'NO' },
    { column_name: 'state_hash', data_type: 'text', is_nullable: 'NO' },
    { column_name: 'verifier_hash', data_type: 'text', is_nullable: 'NO' },
  ]);
  for (const table of ['ui_sessions', 'ui_states']) {
    assert.deepEqual(await db.query(`select count(*)::int as n from visto_ai.${table}`), [{ n: 0 }], table);
    assert.deepEqual(
      await db.query(`select count(*)::int as n from pg_constraint where conrelid = 'visto_ai.${table}'::regclass and contype = 'p'`), [{ n: 1 }], table);
  }
  assert.deepEqual(
    await db.query("select indexname from pg_indexes where schemaname = 'visto_ai' and indexname = 'ui_states_expires'"),
    [{ indexname: 'ui_states_expires' }]);
  await db.close();
});
test('0015_accounts deletes the sessions of before, and adds the accounts, the record of changes and the account of each session', async () => {
  const ledger = await testDb();
  const names = (await ledger.query<{ name: string }>('select name from visto_ai.schema_migrations order by name')).map((r) => r.name);
  assert.equal(names.indexOf('0015_accounts'), names.indexOf('0014_ui') + 1);
  await ledger.close();
  const db = await pgliteDb();
  const all = loadMigrations(MIGRATIONS_DIR);
  await migrate(db, all.filter((m) => m.name < '0015_accounts'));
  await db.query(
    `insert into visto_ai.ui_sessions (id_hash, login, via, created_at, last_used_at, expires_at)
     values ('h-a', 'octo-lead', 'account', '2026-03-01T10:00:00Z', '2026-03-01T10:00:00Z', '2026-03-01T22:00:00Z')`);
  assert.deepEqual(await migrate(db, all.filter((m) => m.name <= '0015_accounts')), ['0015_accounts']);
  assert.deepEqual(await db.query('select count(*)::int as n from visto_ai.ui_sessions'), [{ n: 0 }]);
  const columns = (table: string) => db.query<{ column_name: string; data_type: string; is_nullable: string }>(
    `select column_name, data_type, is_nullable from information_schema.columns
     where table_schema = 'visto_ai' and table_name = $1 order by column_name`, [table]);
  const time = 'timestamp with time zone';
  assert.deepEqual(await columns('ui_accounts'), [
    { column_name: 'failed_tries', data_type: 'integer', is_nullable: 'NO' },
    { column_name: 'id', data_type: 'integer', is_nullable: 'NO' },
    { column_name: 'kind', data_type: 'text', is_nullable: 'NO' },
    { column_name: 'last_sign_in_at', data_type: time, is_nullable: 'YES' },
    { column_name: 'made_at', data_type: time, is_nullable: 'NO' },
    { column_name: 'made_by_kind', data_type: 'text', is_nullable: 'NO' },
    { column_name: 'made_by_name', data_type: 'text', is_nullable: 'YES' },
    { column_name: 'name', data_type: 'text', is_nullable: 'NO' },
    { column_name: 'one_time_until', data_type: time, is_nullable: 'YES' },
    { column_name: 'password_hash', data_type: 'text', is_nullable: 'YES' },
    { column_name: 'role', data_type: 'text', is_nullable: 'NO' },
    { column_name: 'wait_until', data_type: time, is_nullable: 'YES' },
  ]);
  assert.deepEqual(await columns('ui_account_changes'), [
    { column_name: 'account_kind', data_type: 'text', is_nullable: 'NO' },
    { column_name: 'account_name', data_type: 'text', is_nullable: 'NO' },
    { column_name: 'at', data_type: time, is_nullable: 'NO' },
    { column_name: 'by_kind', data_type: 'text', is_nullable: 'NO' },
    { column_name: 'by_name', data_type: 'text', is_nullable: 'YES' },
    { column_name: 'change', data_type: 'text', is_nullable: 'NO' },
    { column_name: 'id', data_type: 'integer', is_nullable: 'NO' },
    { column_name: 'role', data_type: 'text', is_nullable: 'YES' },
  ]);
  assert.deepEqual(
    (await columns('ui_sessions')).filter((c) => c.column_name === 'account_id'),
    [{ column_name: 'account_id', data_type: 'integer', is_nullable: 'NO' }]);
  assert.deepEqual(
    await db.query(
      `select indexname from pg_indexes where schemaname = 'visto_ai'
       and indexname in ('ui_accounts_name', 'ui_account_changes_at', 'ui_sessions_account') order by indexname`),
    [{ indexname: 'ui_account_changes_at' }, { indexname: 'ui_accounts_name' }, { indexname: 'ui_sessions_account' }]);
  await assert.rejects(db.query(
    `insert into visto_ai.ui_sessions (id_hash, login, via, created_at, last_used_at, expires_at)
     values ('h-b', 'octo-lead', 'account', '2026-03-01T10:00:00Z', '2026-03-01T10:00:00Z', '2026-03-01T22:00:00Z')`));
  assert.deepEqual(await db.query('select count(*)::int as n from visto_ai.ui_sessions'), [{ n: 0 }]);
  await db.close();
});
test('0016_settings follows 0015_accounts and makes the three tables of settings, empty', async () => {
  const db = await testDb();
  const names = (await db.query<{ name: string }>('select name from visto_ai.schema_migrations order by name')).map((r) => r.name);
  assert.equal(names.indexOf('0016_settings'), names.indexOf('0015_accounts') + 1);
  for (const table of ['settings', 'settings_file', 'setting_changes']) {
    assert.deepEqual(await db.query(`select count(*)::int as n from visto_ai.${table}`), [{ n: 0 }], table);
  }
  await db.close();
});
test('0017_overview adds the alerts, dependency health and who switched a record, and every record stored before reads as never switched', async () => {
  const ledger = await testDb();
  const names = (await ledger.query<{ name: string }>('select name from visto_ai.schema_migrations order by name')).map((r) => r.name);
  assert.equal(names.indexOf('0017_overview'), names.indexOf('0016_settings') + 1);
  await ledger.close();
  const db = await pgliteDb();
  const all = loadMigrations(MIGRATIONS_DIR);
  await migrate(db, all.filter((m) => m.name < '0017_overview'));
  await db.query(
    `insert into visto_ai.memory_records (service, owner, repo, kind, source_ref, created_at, expires_at, number, path, directory, excerpt)
     values ('github', 'acme', 'shop', 'human_signal', '7:h1:src/a.ts', '2026-03-01T10:00:00Z', '2026-06-01T10:00:00Z', 7, 'src/a.ts', 'src', 'x')`);
  assert.deepEqual(await migrate(db, all.filter((m) => m.name <= '0017_overview')), ['0017_overview']);
  assert.deepEqual(await db.query('select count(*)::int as n from visto_ai.alerts'), [{ n: 0 }]);
  assert.deepEqual(await db.query('select count(*)::int as n from visto_ai.dependency_health'), [{ n: 0 }]);
  assert.deepEqual(
    await db.query("select indexname from pg_indexes where schemaname = 'visto_ai' and tablename = 'alerts' order by indexname"),
    [{ indexname: 'alerts_open' }, { indexname: 'alerts_pkey' }, { indexname: 'alerts_raised' }, { indexname: 'alerts_withdrawal' }]);
  assert.deepEqual(
    await db.query('select source_ref, status, switched_at, switched_by from visto_ai.memory_records'),
    [{ source_ref: '7:h1:src/a.ts', status: 'active', switched_at: null, switched_by: null }]);
  await db.close();
});
test('0018_audit_key follows 0017_overview and makes the table of generated secrets, empty, that holds only the audit key', async () => {
  const db = await testDb();
  const names = (await db.query<{ name: string }>('select name from visto_ai.schema_migrations order by name')).map((r) => r.name);
  assert.equal(names.indexOf('0018_audit_key'), names.indexOf('0017_overview') + 1);
  assert.deepEqual(await db.query('select count(*)::int as n from visto_ai.generated_secrets'), [{ n: 0 }]);
  const insert = (name: string, value: string) => db.query(
    "insert into visto_ai.generated_secrets (name, value, created_at) values ($1, $2, '2026-03-01T10:00:00Z')", [name, value]);
  await assert.rejects(insert('other', 'k'.repeat(32)));
  await assert.rejects(insert('audit_key', 'k'.repeat(31)));
  assert.deepEqual(await db.query('select count(*)::int as n from visto_ai.generated_secrets'), [{ n: 0 }]);
  await db.close();
});
test('0019_approval_shadow follows 0018_audit_key, leaves every stored run with six null columns, and refuses a shadow decision beside a real one', async () => {
  const ledger = await testDb();
  const names = (await ledger.query<{ name: string }>('select name from visto_ai.schema_migrations order by name')).map((r) => r.name);
  assert.equal(names.indexOf('0019_approval_shadow'), names.indexOf('0018_audit_key') + 1);
  await ledger.close();
  const db = await pgliteDb();
  const all = loadMigrations(MIGRATIONS_DIR);
  await migrate(db, all.filter((m) => m.name < '0019_approval_shadow'));
  const insert = (head: string, extra: string): Promise<Array<{ id: number }>> => db.query(
    `insert into visto_ai.review_runs
       (service, owner, repo, number, trigger, mode, dry_run, head_sha, outcome, needs_human, highest_score, body, comments, result,
        calls, input_tokens, output_tokens, cached_tokens, cost, started_at, finished_at, published${extra ? ', approved, approval_code' : ''})
     values ('github', 'acme', 'shop', 7, 'automatic', 'full', false, '${head}', 'ok', false, 10, '', '[]'::jsonb, '{}'::jsonb,
             0, 0, 0, 0, 0, '2026-03-01T10:00:00Z', '2026-03-01T10:01:00Z', true${extra})
     returning id`);
  const [plain] = await insert('h1', '');
  assert.deepEqual(await migrate(db, all.filter((m) => m.name <= '0019_approval_shadow')), ['0019_approval_shadow']);
  assert.deepEqual(
    await db.query('select shadow_code, shadow_rule, service_version, decided_threshold, decided_threads, decided_read from visto_ai.review_runs where id = $1', [plain!.id]),
    [{ shadow_code: null, shadow_rule: null, service_version: null, decided_threshold: null, decided_threads: null, decided_read: null }]);
  const [approved] = await insert('h2', ", true, 'approved'");
  const [coded] = await insert('h3', ", false, 'rule_off'");
  await assert.rejects(db.query("update visto_ai.review_runs set shadow_code = 'approved' where id = $1", [approved!.id]));
  await assert.rejects(db.query("update visto_ai.review_runs set shadow_code = 'approved' where id = $1", [coded!.id]));
  await assert.rejects(db.query("update visto_ai.review_runs set shadow_rule = 'off' where id = $1", [plain!.id]));
  assert.deepEqual(
    await db.query("update visto_ai.review_runs set shadow_code = 'approved', shadow_rule = 'off' where id = $1 returning id", [plain!.id]),
    [{ id: plain!.id }]);
  assert.deepEqual(
    await db.query("select indexname from pg_indexes where schemaname = 'visto_ai' and indexname = 'review_runs_decided'"),
    [{ indexname: 'review_runs_decided' }]);
  await db.close();
});
