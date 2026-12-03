// The reads of what automatic approval decided, or would have decided in shadow, on a repository's pull requests, and of what
// people then did (spec "Approval shadow" 4.4). Read only, one statement at a time, as the quality measure's reads are. Owner and
// repo are stored lower-cased; a list of numbers is passed as one JSON text. No statement reads a body, a message or a result
// (but the models of a result, for the export).
import type { RepoKey } from './memory-records.ts';
import { storable } from './text.ts';
import type { Db } from './types.ts';

const keyOf = (repo: RepoKey): [string, string, string] => [repo.service, storable(repo.owner).toLowerCase(), storable(repo.repo).toLowerCase()];
const listOf = (values: readonly number[]): string => JSON.stringify(values);

export interface DecisionRow {
  id: number; number: number; published_at: Date; highest_score: number;
  approved: boolean; approval_code: string | null; shadow_code: string | null; dismissed_at: Date | null;
}

/** The published runs of those pull requests that carry a decision, never a dry run, the highest number first then by id; `kind` 'shadow' reads shadow decisions alone; at most `limit`. */
export async function decisionsOf(db: Db, repo: RepoKey, numbers: readonly number[], kind: 'all' | 'shadow', limit: number): Promise<DecisionRow[]> {
  return db.query(
    `select id, number, published_at, highest_score, approved, approval_code, shadow_code, dismissed_at from visto_ai.review_runs
     where service = $1 and owner = $2 and repo = $3 and number in (select (jsonb_array_elements_text($4::jsonb))::int)
       and published and not dry_run
       and (shadow_code is not null or ($5::text = 'all' and (approved or approval_code is not null)))
     order by number desc, id
     limit $6`,
    [...keyOf(repo), listOf(numbers), kind, limit]);
}

/**
 * The reviews that ask for changes on those pull requests, by an account other than the pull request's author (letter case aside),
 * the highest number first and each pull request's oldest first, as `inlineCommentsOf` orders; at most `limit`. No body is read.
 * A review whose pull request is not stored is kept, as its author cannot be compared.
 */
export async function changesRequested(db: Db, repo: RepoKey, numbers: readonly number[], limit: number): Promise<Array<{ number: number; at: Date }>> {
  return db.query(
    `select a.number, a.at from visto_ai.human_activity a
     left join visto_ai.pull_requests p on p.service = a.service and p.owner = a.owner and p.repo = a.repo and p.number = a.number
     where a.service = $1 and a.owner = $2 and a.repo = $3 and a.number in (select (jsonb_array_elements_text($4::jsonb))::int)
       and a.kind = 'review' and a.state = 'changes_requested' and (p.author is null or lower(a.author) <> lower(p.author))
     order by a.number desc, a.at, a.id
     limit $5`,
    [...keyOf(repo), listOf(numbers), limit]);
}

/** Those of the pull requests that are stored, each with its title as stored and whether it merged. */
export async function pullFacts(db: Db, repo: RepoKey, numbers: readonly number[]): Promise<Array<{ number: number; title: string | null; merged: boolean }>> {
  return db.query(
    `select number, title, state = 'merged' as merged from visto_ai.pull_requests
     where service = $1 and owner = $2 and repo = $3 and number in (select (jsonb_array_elements_text($4::jsonb))::int)
     order by number desc`,
    [...keyOf(repo), listOf(numbers)]);
}

/** The rule's state of the repository's newest shadow decision that read it, with that run's base branch; null when none did. */
export async function newestShadowRule(db: Db, repo: RepoKey): Promise<{ rule: string; branch: string | null } | null> {
  const rows = await db.query<{ rule: string; branch: string | null }>(
    `select shadow_rule as rule, base_branch as branch from visto_ai.review_runs
     where service = $1 and owner = $2 and repo = $3 and published and not dry_run and shadow_code is not null and shadow_rule is not null
     order by id desc
     limit 1`,
    keyOf(repo));
  return rows[0] ?? null;
}

// -- the export (spec "Approval shadow" 4.7) ------------------------------------------------------------------------------------
/** A published run with a decision, never a dry run, of the range: `from` is included, `until` is not; null: no bound. */
const DECIDED_IN_RANGE = `service = $1 and owner = $2 and repo = $3 and published and not dry_run
       and (approved or approval_code is not null or shadow_code is not null)
       and ($4::timestamptz is null or published_at >= $4::timestamptz) and ($5::timestamptz is null or published_at < $5::timestamptz)`;

export interface ExportRow {
  id: number; number: number; head_sha: string; published_at: Date; highest_score: number; size: number;   // size: pg_column_size(result)
  approved: boolean; approval_code: string | null; shadow_code: string | null; shadow_rule: string | null;
  decided_threshold: number | null; service_version: string | null;
  dismissed_at: Date | null; dismissed_by: string | null; stood_at_merge: Date | null;
}

/** How many pull requests and rows the range holds. `from` is included, `until` is not; null: no bound. */
export async function exportSize(db: Db, repo: RepoKey, from: string | null, until: string | null): Promise<{ pulls: number; rows: number }> {
  const rows = await db.query<{ pulls: number; rows: number }>(
    `select count(distinct number)::int as pulls, count(*)::int as rows from visto_ai.review_runs
     where ${DECIDED_IN_RANGE}`,
    [...keyOf(repo), from, until]);
  return { pulls: rows[0]?.pulls ?? 0, rows: rows[0]?.rows ?? 0 };
}

/** The range's published runs with a decision, never a dry run, with an id above `after`, by id; at most `limit`. No stored result is read. */
export async function exportRows(db: Db, repo: RepoKey, from: string | null, until: string | null, after: number, limit: number): Promise<ExportRow[]> {
  return db.query(
    `select id, number, head_sha, published_at, highest_score, pg_column_size(result) as size,
            approved, approval_code, shadow_code, shadow_rule, decided_threshold, service_version, dismissed_at, dismissed_by, stood_at_merge
     from visto_ai.review_runs
     where ${DECIDED_IN_RANGE} and id > $6
     order by id
     limit $7`,
    [...keyOf(repo), from, until, after, limit]);
}

/** Each run's stored `result.models`; null for a run whose stored result is over `maxBytes` as stored (which reads no value). */
export async function runModels(db: Db, ids: readonly number[], maxBytes: number): Promise<Array<{ id: number; models: unknown }>> {
  return db.query(
    `select id, case when pg_column_size(result) <= $2 then result -> 'models' end as models
     from visto_ai.review_runs where id in (select (jsonb_array_elements_text($1::jsonb))::int)`,
    [listOf(ids), maxBytes]);
}

/** Those of the pull requests that are stored, each with its author, state and times as stored. */
export async function pullStates(db: Db, repo: RepoKey, numbers: readonly number[]): Promise<Array<{
  number: number; author: string | null; state: string; merged_at: Date | null; closed_at: Date | null }>> {
  return db.query(
    `select number, author, state, merged_at, closed_at from visto_ai.pull_requests
     where service = $1 and owner = $2 and repo = $3 and number in (select (jsonb_array_elements_text($4::jsonb))::int)
     order by number desc`,
    [...keyOf(repo), listOf(numbers)]);
}

/**
 * For each of those pull requests that is stored as merged and that a merged pull request reverts, the earliest merged one that
 * does; as the card counts a revert, a target that is not stored as merged is not answered.
 */
export async function revertedBy(db: Db, repo: RepoKey, numbers: readonly number[]): Promise<Array<{ number: number; by: number }>> {
  return db.query(
    `select distinct on (r.reverts) r.reverts as number, r.number as by from visto_ai.pull_requests r
     join visto_ai.pull_requests t on t.service = r.service and t.owner = r.owner and t.repo = r.repo and t.number = r.reverts and t.state = 'merged'
     where r.service = $1 and r.owner = $2 and r.repo = $3 and r.state = 'merged' and r.reverts in (select (jsonb_array_elements_text($4::jsonb))::int)
     order by r.reverts desc, r.merged_at, r.number`,
    [...keyOf(repo), listOf(numbers)]);
}
