// The reads of what automatic approval decided, or would have decided in shadow, on a repository's pull requests, and of what
// people then did (spec "Approval shadow" 4.4). Read only, one statement at a time, as the quality measure's reads are. Owner and
// repo are stored lower-cased; a list of numbers is passed as one JSON text. No statement reads a body, a message or a result.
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
     where service = $1 and owner = $2 and repo = $3 and published and not dry_run and shadow_rule is not null
     order by id desc
     limit 1`,
    keyOf(repo));
  return rows[0] ?? null;
}
