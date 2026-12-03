// The decisions of a repository as CSV (spec "Approval shadow" 4.7): one row for each published review with a decision, real or
// shadow, in a range of dates, with what people then did by the rules of 4.4. One statement at a time, no connection held between
// them; the labels are built for one group of pull requests at a time, each group in the quality measure's single place and under
// that measure's bounds. Every cell is built field by field: no login, title, branch, path or message, and no other free text.
import { changesRequested, exportRows, exportSize, pullStates, revertedBy, runModels } from '../db/decisions.ts';
import type { ExportRow } from '../db/decisions.ts';
import type { RepoKey } from '../db/memory-records.ts';
import type { Db } from '../db/types.ts';
import { isShortCode } from '../shell/codes.ts';
import { commented, labelledRuns, steppedIn } from './approval-card.ts';
import type { LabelledRun } from './approval-card.ts';
import {
  QUALITY_COMMENTS, QUALITY_DEADLINE_MS, QUALITY_GROUP, QUALITY_GROUP_BYTES, QUALITY_PULLS, QUALITY_RESULT_BYTES, QUALITY_RUN_ROWS, QUALITY_RUNS,
  measurePulls,
} from './quality.ts';
import type { ClosedPull, QualityBounds } from './quality.ts';
import { modelsOf } from './review-result.ts';

export const EXPORT_PULLS = 2000;
export const EXPORT_ROWS = 50_000;
export const EXPORT_HEADER = ['repository', 'pull_request', 'review', 'head', 'published_at', 'mode', 'decision', 'code', 'rule', 'highest_score', 'threshold',
  'models', 'service_version', 'dismissed_at', 'dismissed_by', 'stood_at_merge', 'pull_request_state', 'merged_at', 'person_stepped_in', 'person_commented', 'reverted_by'] as const;
/** The rows of the range read in one statement. */
const EXPORT_PAGE = 1000;
const DAY_MS = 86_400_000;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const HEAD = /^[0-9a-fA-F]{7,64}$/;
const VERSION = /^[0-9A-Za-z.+-]{1,50}$/;
const STATES: ReadonlySet<string> = new Set(['open', 'merged', 'closed']);
const DISMISSED_BY: ReadonlySet<string> = new Set(['app', 'git_service']);
/** What a statement asked for after the service's stop rejects with. */
const STOPPED = 'stopped';

/** UTC dates, both included; null: every decision. */
export type ExportRange = { from: string; to: string } | null;

const isDate = (text: string): boolean => {
  const at = Date.parse(`${text}T00:00:00.000Z`);
  return DATE.test(text) && Number.isFinite(at) && new Date(at).toISOString().slice(0, 10) === text;
};

/** Both absent is null; both `YYYY-MM-DD` of real dates with `from` not after `to` is the range; anything else is 'bad_request'. An empty text reads as absent. */
export function rangeOf(from: string | null, to: string | null): ExportRange | 'bad_request' {
  const f = from === '' ? null : from;
  const t = to === '' ? null : to;
  if (f === null && t === null) return null;
  if (f === null || t === null || !isDate(f) || !isDate(t) || f > t) return 'bad_request';
  return { from: f, to: t };
}

/** `visto-ai-decisions-acme-shop-2026-11-01-2026-11-30.csv`, or `...-all.csv` with no range. */
export function exportFileName(repository: string, range: ExportRange): string {
  const name = repository.toLowerCase().replaceAll('/', '-');
  return `visto-ai-decisions-${name}-${range === null ? 'all' : `${range.from}-${range.to}`}.csv`;
}

/** One cell: the formula guard first, then RFC 4180 quoting. */
export function csvCell(value: string): string {
  const guarded = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(guarded) ? `"${guarded.replaceAll('"', '""')}"` : guarded;
}

export interface ExportDeps { db: Db; clock: () => Date; threshold: number; turn: <T>(work: () => Promise<T>) => Promise<T>; stopped: () => boolean }

/** What one pull request's columns are built from. */
interface PullFacts {
  state: string | null; mergedAt: Date | null; revertedBy: number | null;
  changes: Date[]; cutForChanges: boolean;
  labels: { runs: LabelledRun[]; full: boolean } | null;   // null: `each` was not called for it
}

const time = (value: Date | null): string => (value === null ? '' : value.toISOString());
const code = (value: string | null): string => (value === null ? '' : isShortCode(value) ? value : 'unknown');

/** The cells of one row, in the header's order. */
function cellsOf(repository: string, row: ExportRow, models: unknown, pull: PullFacts): string[] {
  const shadow = row.shadow_code !== null;
  const decision = shadow ? (row.shadow_code === 'approved' ? 'would_approve' : 'would_not_approve')
    : row.approved ? 'approved' : row.approval_code === 'audit_sample' ? 'audit_sample' : 'not_approved';
  const full = pull.labels !== null && pull.labels.full;
  const runs = pull.labels?.runs ?? [];
  const stepped = pull.changes.some((d) => d.getTime() >= row.published_at.getTime()) ? 'yes'
    : !full || pull.cutForChanges ? 'not_computed'
    : steppedIn(runs, pull.changes, row.id, row.published_at) ? 'yes' : 'no';
  // A comment beside a stepping in not known is not known either: never a `no` where it may be `yes`.
  const said = full && commented(runs, row.id);
  const person = !full || (stepped === 'not_computed' && said) ? 'not_computed' : stepped === 'no' && said ? 'yes' : 'no';
  return [
    repository, String(row.number), String(row.id), HEAD.test(row.head_sha) ? row.head_sha : '', time(row.published_at),
    shadow ? 'shadow' : 'on', decision, code(shadow ? row.shadow_code : row.approval_code), code(row.shadow_rule),
    String(row.highest_score), row.decided_threshold === null ? '' : String(row.decided_threshold),
    modelsOf({ models }).join(' '), row.service_version !== null && VERSION.test(row.service_version) ? row.service_version : '',
    time(row.dismissed_at), row.dismissed_by === null ? '' : DISMISSED_BY.has(row.dismissed_by) ? row.dismissed_by : 'unknown', time(row.stood_at_merge),
    pull.state === null ? 'unknown' : STATES.has(pull.state) ? pull.state : 'unknown', time(pull.mergedAt),
    stepped, person, pull.revertedBy === null ? '' : String(pull.revertedBy),
  ];
}

/** `limits` is for tests: `pulls` and `rows` stand for the two bounds, `group` for `QUALITY_PULLS`, `comments` for `QUALITY_COMMENTS` (the measure's comment rows and the reviews asking for changes). */
export async function decisionsCsv(
  deps: ExportDeps, repository: string, range: ExportRange, limits: Partial<{ pulls: number; rows: number; group: number; comments: number }> = {},
): Promise<{ csv: string; rows: number } | 'range_too_large'> {
  const pullsBound = limits.pulls ?? EXPORT_PULLS;
  const rowsBound = limits.rows ?? EXPORT_ROWS;
  const groupSize = limits.group ?? QUALITY_PULLS;
  const comments = limits.comments ?? QUALITY_COMMENTS;
  const bounds: QualityBounds = {
    resultBytes: QUALITY_RESULT_BYTES, comments, runRows: QUALITY_RUN_ROWS, runs: QUALITY_RUNS, groupBytes: QUALITY_GROUP_BYTES,
  };
  // Every statement asks first: the service's stop ends the export at its next one.
  const send = <T>(read: () => Promise<T>): Promise<T> => (deps.stopped() ? Promise.reject(new Error(STOPPED)) : read());
  const name = repository.toLowerCase();
  const slash = name.indexOf('/');
  const key: RepoKey = { service: 'github', owner: slash < 0 ? name : name.slice(0, slash), repo: slash < 0 ? '' : name.slice(slash + 1) };
  const from = range === null ? null : `${range.from}T00:00:00.000Z`;
  const until = range === null ? null : new Date(Date.parse(`${range.to}T00:00:00.000Z`) + DAY_MS).toISOString();

  const size = await send(() => exportSize(deps.db, key, from, until));
  if (size.pulls > pullsBound || size.rows > rowsBound) return 'range_too_large';
  const rows: ExportRow[] = [];
  const byPull = new Map<number, ExportRow[]>();
  for (let after = 0; ;) {
    const page = await send(() => exportRows(deps.db, key, from, until, after, EXPORT_PAGE));
    for (const r of page) {
      rows.push(r);
      const list = byPull.get(r.number);
      if (list === undefined) byPull.set(r.number, [r]); else list.push(r);
    }
    // Rows published since the count are held to the same bounds.
    if (rows.length > rowsBound || byPull.size > pullsBound) return 'range_too_large';
    if (page.length < EXPORT_PAGE) break;
    after = page[page.length - 1]!.id;
  }
  rows.sort((a, b) => a.published_at.getTime() - b.published_at.getTime() || a.id - b.id);

  const numbers = [...byPull.keys()].sort((a, b) => b - a);
  const pulls = new Map<number, PullFacts>();
  const models = new Map<number, unknown>();

  for (let i = 0; i < numbers.length; i += groupSize) {
    const group = numbers.slice(i, i + groupSize);
    await deps.turn(async () => {
      const began = deps.clock().getTime();
      for (const n of group) pulls.set(n, { state: null, mergedAt: null, revertedBy: null, changes: [], cutForChanges: false, labels: null });
      const closed: ClosedPull[] = [];
      for (const s of await send(() => pullStates(deps.db, key, group))) {
        const pull = pulls.get(s.number)!;
        pull.state = s.state;
        pull.mergedAt = s.merged_at;
        const at = s.merged_at ?? s.closed_at;
        if ((s.state === 'merged' || s.state === 'closed') && at !== null) closed.push({ number: s.number, author: s.author, closed_at: at });
      }
      for (const r of await send(() => revertedBy(deps.db, key, group))) pulls.get(r.number)!.revertedBy = r.by;
      // The rows come the highest number first: a pull request above the first row dropped has all of its rows among those kept.
      const asked = await send(() => changesRequested(deps.db, key, group, comments + 1));
      const dropped = asked[comments]?.number ?? null;
      for (const c of asked.slice(0, comments)) pulls.get(c.number)!.changes.push(c.at);
      if (dropped !== null) for (const n of group) if (n <= dropped) pulls.get(n)!.cutForChanges = true;

      // A group that runs out of its time ends its measuring; what `each` was given before stands.
      const step = <T>(read: () => Promise<T>): Promise<T> =>
        (deps.clock().getTime() - began >= QUALITY_DEADLINE_MS ? Promise.reject(new Error('too_slow')) : send(read));
      closed.sort((a, b) => b.number - a.number);
      try {
        await measurePulls(deps.db, key, closed, deps.threshold, bounds, step, (p, cases, partial) => {
          pulls.get(p.number)!.labels = { runs: labelledRuns(cases), full: !partial };
        });
      } catch (error) {
        if (!(error instanceof Error && error.message === 'too_slow')) throw error;
      }

      // The models, in statements closed at QUALITY_GROUP runs or QUALITY_GROUP_BYTES stored; a result over the bound is not read.
      let ids: number[] = [];
      let bytes = 0;
      const read = async (): Promise<void> => {
        const list = ids;
        for (const m of await send(() => runModels(deps.db, list, QUALITY_RESULT_BYTES))) models.set(m.id, m.models);
        ids = [];
        bytes = 0;
      };
      for (const n of group) {
        for (const r of byPull.get(n)!) {
          const stored = r.size <= QUALITY_RESULT_BYTES ? r.size : 0;
          if (ids.length > 0 && (ids.length >= QUALITY_GROUP || bytes + stored > QUALITY_GROUP_BYTES)) await read();
          ids.push(r.id);
          bytes += stored;
        }
      }
      if (ids.length > 0) await read();
    });
  }

  const lines = [EXPORT_HEADER.join(',')];
  for (const r of rows) lines.push(cellsOf(name, r, models.get(r.id) ?? null, pulls.get(r.number)!).map(csvCell).join(','));
  return { csv: lines.map((line) => `${line}\r\n`).join(''), rows: rows.length };
}
