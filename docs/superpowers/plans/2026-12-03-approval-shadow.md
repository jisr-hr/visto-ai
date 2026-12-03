# Approval in Shadow Mode Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `score.autoApprove` takes a third value, `shadow`: reviews post as with approval off, the approval decision is made and recorded, the Repositories page counts what it would have approved and what people then did, a review's page says the would-be decision, and an admin downloads every decision of a repository as CSV.

**Architecture:** The loaded setting becomes a mode (`off`, `shadow`, `on`). At publication the existing `decide` runs for a shadow repository too, without the base branch's rule deciding and without the audit draw; its result leaves `publishRun` in a new `shadow` field, never in `approval`, and is stored in new columns of `review_runs`, so every existing reader of `approved` and `approval_code` sees a review with no decision. The card's numbers are computed inside the existing quality measure from one read of decisions and the labels it already builds; the export reuses the same label code, one group of pull requests at a time in the measure's single place.

**Tech Stack:** TypeScript on Node 26 (`node --test`, the in-process test database of `src/db/testing.ts`), zod, Postgres; React 19, Tailwind 4 and vitest under `ui/`.

**Spec:** `docs/superpowers/specs/2026-12-03-approval-shadow-design.md`, with its mockups in `docs/superpowers/specs/2026-12-03-approval-shadow-mockups.html`. Section numbers below (4.2, 4.4, ...) are the spec's.

## Global Constraints

- **No network in tests.** GitHub and the model are the harnesses' fakes; a database is `testDb()` (in-process), never a server.
- **The repository is public.** Paths are relative to the repository root. Example values are invented (`acme/shop`, `octo-dev`, `octo-lead`, `octo-guest`); nothing comes from a private run.
- **No new dependency**, at the root or under `ui/`. No provider-specific or demo-only setting in code.
- **Commits** in conventional commit form with a scope (`feat(approval): ...`), each ending with the `Co-Authored-By` line of the model that wrote it. The pull request targets `dev`, never `main`.
- **Documents** state what the software does. No line says a feature is untried or in early development.
- **Anti-goals are hard constraints, each with its own test** (named in its task):
  - In shadow nothing on GitHub differs from approval off: no approval, no paragraph, no check, no label, no withdrawal.
  - No existing reader of `approved` or `approval_code` takes a shadow decision for a real one. A shadow review stores `approved = false` and `approval_code = null`.
  - No repository file and no pull request can set the mode.
  - The export holds no login, title, branch, path or message, and no other free text.
- **Unchanged for a deployment that never uses shadow or approval:** the quality answer has the keys it has today (no `approval` key), and the `review` log line has the keys it has today.
- **No log line** holds a login, a branch, a path or a message.
- **The spec's numbers:** 20 would-be approvals before the card's numbers are said to mean much; at most 20 pull requests in the "needed a person" list; a measure reads at most 300 pull requests; an export is refused past 2,000 pull requests with a decision; CSV is UTF-8 with a header row, RFC 4180 quoting and `\r\n` after every line; a cell that starts with `=`, `+`, `-`, `@`, a tab or a carriage return gets a leading apostrophe.
- **Names this plan fixes** (single tasks cannot coordinate them):

| What | Name |
|---|---|
| The mode's type and values | `ApprovalMode = 'off' \| 'shadow' \| 'on'`, as `ApprovalSettings.mode` (in place of `enabled`) |
| Migration | `src/db/migrations/0019_approval_shadow.sql` |
| New columns of `visto_ai.review_runs` | `shadow_code`, `shadow_rule`, `service_version`, `decided_threshold`, `decided_threads`, `decided_read` |
| The rule's stored state (`shadow_rule`) | `on`, `off`, or the short code of the read that failed |
| What a shadow decision can be | `ShadowCode` (`src/approval/rule.ts`) |
| The two new decisions of a review's answer | `would_approve`, `would_not_approve` |
| The card's data | `Quality.approval?: ApprovalCard`, `QualityAnswer.approval?: ApprovalShort` |
| The export route | `GET /api/repositories/<owner>/<name>/decisions.csv?from=&to=` |
| The command | `npm run --silent decisions -- --config <path> --repo <owner/name> [--from <YYYY-MM-DD> --to <YYYY-MM-DD>]` (`--silent`: without it npm writes its own lines to standard output before the file) |
| Refusal of a range too large | `range_too_large` (422 on the route) |
| New log line | `decisions_export` |

## Review Focus

1. **A repository whose mode changes while a pull request is open** (on to shadow with an approval standing; shadow to on mid-window). The standing approval is still withdrawn by the existing rules, the new review stores no real decision, and the card counts each pull request once, by the mode in force, with the rest in its "other mode" line. Pinned in Task 4 (step 1, fifth test) and Task 8 (the `otherMode` test).
2. **Shadow before the app has `Administration` read or the branch rule** (the rule read answers 403, or the rule is off). The review still counts as a would-be approval, the failed read's code is stored and shown as setup to do, and nothing is raised at start. Pinned in Task 1 (start-up tests), Task 3 (second test) and Task 9 (the rule's notice).
3. **A model name the provider answered that starts with `=`, or holds a comma or a quote.** The cell is guarded and quoted, and the file still parses. Pinned in Task 10.
4. **An export whose range reaches today**: open pull requests, and pull requests whose labels a measure's bounds or its time cut. Their person columns read `not_computed`, never `no`, and the export still answers. Pinned in Task 10.
5. **Rows from before the migration** (real approvals with no stored threshold, release or detail). The review's page still reads their paragraph from the posted body, and the export writes empty `threshold` and `service_version` cells for them. Pinned in Task 5 and Task 10.

---

### Task 1: The third value

**Files:**
- Modify: `src/config/schema.ts` (`approvalFields.autoApprove`), `src/config/load.ts` (`ApprovalSettings`, `APPROVAL_OFF`, `ApprovalKeys`, `approvalWritten`, `approvalUseOf`, `approvalTeamsOf`), `src/config/editable.ts` (`repositoryValues`)
- Modify, to keep the type check green with today's behaviour: `src/shell/review-job.ts` (its three reads of `.enabled` become `.mode === 'on'`), `src/ui/quality.ts` (`approvalShort` answers `enabled: approval.mode === 'on'`)
- Modify: `config.example.yml` (the comment above the `# score:` block), `docs/guide/configuration.md` (the `score.autoApprove` row)
- Test: `src/config/load.test.ts`, `src/config/editable.test.ts`, `src/engine/score/floors.test.ts`, `src/service.test.ts`; every approval settings literal `{ enabled: ..., threads: ..., auditShare: ... }` in `src/shell/review-job.test.ts` and `src/config/load.test.ts` becomes `mode: 'on'` or `mode: 'off'` (the UI's short form keeps `enabled` until Task 7)

**Interfaces:**
- Produces, in `src/config/load.ts`:
  ```ts
  export type ApprovalMode = 'off' | 'shadow' | 'on';
  export interface ApprovalSettings { mode: ApprovalMode; threads: ApprovalThreads; auditShare: number; authors?: string[] }
  export const APPROVAL_OFF: ApprovalSettings = { mode: 'off', threads: 'strict', auditShare: 5 };
  /** The key's value for a mode: false, 'shadow' or true. */
  export function autoApproveOf(mode: ApprovalMode): boolean | 'shadow';
  ```
  `approvalUseOf` and `approvalTeamsOf` are true only for mode `on`. After this task a repository written `shadow` loads and behaves exactly as one with approval off; Task 4 makes it decide.

- [ ] **Step 1: Write the failing tests** in `src/config/load.test.ts`:
  - `autoApprove takes true, false and shadow, and loads as a mode`: defaults `score: { autoApprove: shadow }` give `approvalOf(repoSettingsFor(c, 'acme/shop')).mode === 'shadow'`; `true` gives `'on'`, `false` gives `'off'`. An override `acme/shop: { score: { autoApprove: true } }` over defaults `shadow` gives `'on'` for `acme/shop` and `'shadow'` for `acme/web`. An override that writes only `auditShare: 0` keeps the defaults' `shadow`.
  - `any other value of autoApprove is refused, naming the three it takes and quoting none`: each of `Shadow`, `yes`, `on`, `1` and `"true"` gives exactly `['repositories.defaults.score.autoApprove: must be true, false or shadow']`.
  - `shadow asks the app for nothing at start`: for defaults `{ autoApprove: shadow, autoApproveAuthors: [acme/core] }`, `approvalUseOf(c)` and `approvalTeamsOf(c)` are both `false`; both are `true` once an override writes `autoApprove: true`.
- [ ] **Step 2: Write the guard and editable tests.**
  - `src/engine/score/floors.test.ts`, `a repository file cannot set approval`: `parseRepoFile('score:\n  autoApprove: shadow\n')` deep-equals `{ patterns: [], invalid: 'unknown_key' }`. It passes before any code; it guards the anti-goal.
  - `src/config/editable.test.ts`: `shownValues` shows `'shadow'` under `settingKey(DEFAULTS, 'score.autoApprove')` for a file written `shadow`, `true` for `true`, `false` for none; the round trip the file's tests make for `score.auditShare` (edited, written as file text, parsed again) keeps `shadow`.
  - `src/service.test.ts`: the table of `the app is asked what it lacks for approval when a repository has it on` gains `['repositories:\n  defaults: { score: { autoApprove: shadow, autoApproveAuthors: [acme/core] } }\n', false]`, and the members test below it gains the same YAML with `false`.
- [ ] **Step 3: Run** `node --import ./test/setup.ts --test src/config/load.test.ts src/config/editable.test.ts`. Expected: the new tests FAIL.
- [ ] **Step 4: Implement.** Schema: `autoApprove: z.union([z.boolean(), z.literal('shadow')], { error: 'must be true, false or shadow' }).optional()`. Load: `approvalWritten` maps `true` to `'on'`, `false` to `'off'`, `'shadow'` to itself. Editable: `['score.autoApprove', autoApproveOf(approval.mode)]`. Then the keep-green edits and the test literals listed under Files.
- [ ] **Step 5: Documents of the key.** `config.example.yml`: in the comment on `autoApprove`, add `Written shadow, it decides and records what it would do, and posts no approval.`; the block's line `#   autoApprove: false` stays (tests read it). `docs/guide/configuration.md`: the row becomes `` `score.autoApprove` | `false` | `true` posts the review as an approval when nothing needs a person. `shadow` decides and records the same, and posts no approval. See [Automatic approval](automatic-approval.md). ``
- [ ] **Step 6: Run** `npm test` and `npm run typecheck`. Expected: PASS.
- [ ] **Step 7: Commit** `feat(config): a third value, shadow, for score.autoApprove`.

### Task 2: What is stored

**Files:**
- Create: `src/db/migrations/0019_approval_shadow.sql`, `src/version.ts`, `src/version.test.ts`
- Modify: `src/db/review-runs.ts` (`RunRecord`, `recordRun`, `markPublished`)
- Test: `src/db/migrate.test.ts`, `src/db/review-runs.test.ts`, `src/db/approvals.test.ts`

**Interfaces:**
- Produces:
  - The migration, exactly:
    ```sql
    alter table visto_ai.review_runs add column shadow_code text;
    alter table visto_ai.review_runs add column shadow_rule text;
    alter table visto_ai.review_runs add column service_version text;
    alter table visto_ai.review_runs add column decided_threshold double precision;
    alter table visto_ai.review_runs add column decided_threads text;
    alter table visto_ai.review_runs add column decided_read text;
    alter table visto_ai.review_runs add constraint review_runs_shadow_alone check (shadow_code is null or (not approved and approval_code is null));
    alter table visto_ai.review_runs add constraint review_runs_shadow_rule check (shadow_rule is null or shadow_code is not null);
    create index review_runs_decided on visto_ai.review_runs (service, owner, repo, published_at, id)
      where published and (approved or approval_code is not null or shadow_code is not null);
    ```
  - `RunRecord.serviceVersion?: string | null` (absent stores null), written by `recordRun` to `service_version`. `StoredRun` and its reads do not change.
  - `markPublished`'s argument gains `shadowCode?: string | null; shadowRule?: string | null; decided?: { threshold: number; threads: string; read: string | null } | null`. The two shadow columns are stored only when `approved !== true` and `approvalCode` is null or absent; with a real decision they are stored null whatever was passed. `decided_threshold` is stored only for a finite number.
  - `src/version.ts`: `export function serviceVersion(): string | null`, the `version` of the root `package.json`, read once with `readFileSync(new URL('../package.json', import.meta.url))`; null when it cannot be read or is not 1 to 50 characters of `[0-9A-Za-z.+-]`.

- [ ] **Step 1: Write the failing tests.**
  - `src/db/migrate.test.ts`, `0019_approval_shadow follows 0018_audit_key, leaves every stored run with six null columns, and refuses a shadow decision beside a real one`: the ledger's order; a run inserted with the migrations before it reads null in all six after it; `update ... set shadow_code = 'approved'` on a row with `approved` true, and on one with an `approval_code`, both reject; `shadow_rule` without `shadow_code` rejects; `pg_indexes` lists `review_runs_decided`.
  - `src/db/review-runs.test.ts`:
    - `a shadow decision is recorded with its publication, beside no approval`: `markPublished` with `shadowCode: 'approved', shadowRule: 'off', decided: { threshold: 70, threads: 'strict', read: null }` gives the row `approved false, approval_code null, shadow_code 'approved', shadow_rule 'off', decided_threshold 70, decided_threads 'strict', decided_read null`.
    - `a real decision keeps its detail and never a shadow code`: `approved: true, approvalCode: 'approved'` with the same shadow fields passed stores `shadow_code null, shadow_rule null` and the three `decided_` values; `markPublished` resolves `true`.
    - `the release that made a run is stored with it`: `recordRun` with `serviceVersion: '0.10.0'` stores it; without, null.
  - `src/db/approvals.test.ts`, `a shadow would-be approval is no approval to any reader` (the anti-goal): for a published run with `shadowCode: 'approved'`, `standingApprovals` is `[]`; `hasStandingApproval`, `staleApprovalStands`, `newestApprovalStands`, `newestWasApproval`, `markDismissed` and `markStoodAtMerge` are `false`; `auditedPulls` (`src/db/quality.ts`) is `[]`; `approvalCounts` (`src/db/overview.ts`) is `{ approved: 0, audited: 0 }`; `mergedReverts` of a merged pull request that reverts it has `approved: false`.
  - `src/version.test.ts`: `serviceVersion()` equals the `version` the test reads from `package.json` itself.
- [ ] **Step 2: Run** `node --import ./test/setup.ts --test src/db/migrate.test.ts src/db/review-runs.test.ts src/db/approvals.test.ts src/version.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the migration, the two writes and `serviceVersion`.
- [ ] **Step 4: Run** the same command, then `npm test` and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(db): columns for a shadow decision, what decided it and the release`.

### Task 3: The shadow decision at publication

**Files:**
- Modify: `src/approval/rule.ts` (`ShadowCode`), `src/shell/publish.ts` (`ApprovalContext`, `PublishOutcome`, `decide`, `publishRun`), `src/shell/review-job.ts` (the context literal gains `mode: 'on'`)
- Test: `src/shell/publish.test.ts` (its `ctx()` factory gains `mode: 'on'`)

**Interfaces:**
- Produces:
  ```ts
  // src/approval/rule.ts
  /** What a shadow decision can be: `approved`, or the first of conditions 1 to 9 that failed. */
  export type ShadowCode = Exclude<ApprovalCode, 'rule_off' | 'rule_unreadable' | 'audit_sample' | 'refused'>;
  // src/shell/publish.ts
  /** What a decision's sentence needs beyond its code, as it was at the decision. */
  export interface DecisionDetail { threshold: number; threads: ApprovalThreads; read: string | null }
  // ApprovalContext gains:
  mode: 'on' | 'shadow';
  // The `published` outcome:
  approval?: { approved: boolean; code: ApprovalCode | null; dismissed: boolean; detail?: DecisionDetail };   // detail: absent for an adopted approval
  shadow?: { code: ShadowCode; rule: string | null; detail: DecisionDetail };   // rule: 'on', 'off', the code of the read that failed; null when not read
  ```
- Behaviour with `mode: 'shadow'`:
  - `decide` checks the stored runs, the live pull request, the author and the threads exactly as today: the same reads, in the same order, each only when the ones before it held.
  - When they all hold, the rule is read with the same call and arguments as today and does not decide. `dismissed` and `gated` are stored as `on`, `kept` as `off`, a throw as its `codeOf`, any other answer and no approvals at hand as `internal_error`. `ctx.drawn` is never called. The code is `approved`.
  - The review is posted as with no context at all: the recorded body, no paragraph, no `event`, and the same fallbacks (step 5 and 6 of `publishRun`).
  - Every `published` outcome of a post this call made carries `shadow` and never `approval`. An adopted review carries no `shadow`, and `approval` as today when GitHub holds it as one.
- With `mode: 'on'` nothing changes but `approval.detail`: `{ threshold: ctx.threshold, threads: ctx.rule, read: <the decision's detail, else null> }`; for `refused`, `read` is `review_rejected`.

- [ ] **Step 1: Write the failing tests** in `src/shell/publish.test.ts`. `off` below is the same harness with no `approval`; `shadowed = ctx({ mode: 'shadow' })`.
  - `in shadow an approvable review is posted exactly as with approval off, and the outcome says it would approve`: with `harness({ run: RUN_OK, live: LIVE_OK, approval: shadowed, readsLive: true })` the outcome deep-equals `{ kind: 'published', reviewId: '501', body: RUN_OK.body, inlineDropped: false, notesDropped: false, adopted: false, shadow: { code: 'approved', rule: 'on', detail: { threshold: 70, threads: 'strict', read: null } } }`; `h.drafts` deep-equals `off`'s drafts (no `event`, and the body holds no `automatically`); the calls are `readPullRequest`, `listOwnReviews`, `listThreads`, `staleApprovals`, `publishReview`, in that order.
  - `in shadow the base branch's rule does not decide, and its state is kept`: a rule answering `kept` gives code `approved` with `rule: 'off'`; one rejecting `github_403` gives `rule: 'github_403'`; one answering `'maybe'`, and deps with no `approvals`, give `rule: 'internal_error'`. The drafts equal `off`'s each time.
  - `in shadow the audit is never drawn`: with `drawn` a function that counts its calls and throws, the code is `approved` and the count is 0.
  - `in shadow a listed team is read as with approval on`: `authors: ['acme/core']` with an `isTeamMember` that answers true gives `approved`, after exactly one call `('acme/core', 'octo-dev')`, made before `listThreads`.
  - `in shadow the first condition that fails is the would-be code, and the rule is not read`: a result scored 80 gives `needs_human`; a draft gives `draft`; `authors: ['octo-lead']` with author `octo-dev` gives `author_not_listed`; `listThreads` rejecting `github_502` gives `threads_unreadable` with `detail.read === 'github_502'`; an open major thread of the app gives `open_thread`; `runs: null` gives `record_unreadable`. Each has `rule: null`, no `staleApprovals` call, and drafts equal to `off`'s.
  - `in shadow every way a post can end posts what approval off posts` (the anti-goal): for a run with notes refused once (`posts: [REJECTED(), { id: '502' }]`), for the body-only fallback (`[REJECTED(), REJECTED(), { id: '503' }]`), for `resumed: true` and for `ownRun: false`, the drafts deep-equal `off`'s and the outcome carries `shadow`.
  - `an adopted review is not decided in shadow`: with an unknown review of the app on the run's commit, the outcome has no `shadow` key and no `listThreads` call; when GitHub holds it as `approved`, `approval` is `{ approved: true, code: null, dismissed: false }` as today.
  - `with approval on the outcome carries what its sentence needs`: an approval has `approval.detail` `{ threshold: 70, threads: 'strict', read: null }`; unreadable threads have `read: 'github_502'`; a refused approval has `read: 'review_rejected'`. Existing assertions that deep-equal an `approval` object gain its `detail`.
- [ ] **Step 2: Run** `node --import ./test/setup.ts --test src/shell/publish.test.ts`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.** Keep one `decide`. In `publishRun`, hold the shadow result apart from `decision`, which stays null in shadow, so that `paragraph`, `bodyFor` and the `'approve'` branch are the approval-off path untouched; `told()` returns the `shadow` field in that case.
- [ ] **Step 4: Run** the same command and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(approval): decide in shadow at publication and post no approval`.

### Task 4: The review job in shadow

**Files:**
- Modify: `src/shell/review-job.ts` (`ReviewJobDeps`, `approvalContext`, the two `RunRecord` literals, the `markPublished` call, the `review` log line), `src/service.ts` (`reviewBase`)
- Test: `src/shell/review-job.test.ts`, `src/service.test.ts`

**Interfaces:**
- Consumes: `ApprovalSettings.mode` (Task 1); `markPublished`'s new fields, `RunRecord.serviceVersion`, `serviceVersion()` (Task 2); `ApprovalContext.mode`, the outcome's `shadow` and `approval.detail` (Task 3).
- Produces: `ReviewJobDeps.version?: string` (absent: null is stored). The `review` log line gains `shadow: <ShadowCode>` only when a shadow decision was made; it then has no `approved` and no `approval` key.
- Behaviour:
  - `approvalContext` returns `undefined` for mode `off`, else a context with `mode: approval.mode`.
  - The two places where approval being on changes a review stay on mode `on` alone (as Task 1 left them): settling the earlier threads under the thread rule, and posting a push that tells nothing new after an approval.
  - The `markPublished` call passes `shadowCode: out.shadow?.code ?? null`, `shadowRule: out.shadow?.rule ?? null` and `decided: (out.shadow ?? out.approval)?.detail ?? null`.
  - Both `RunRecord` literals carry `serviceVersion: deps.version ?? null`; `src/service.ts` gives the job `version` from `serviceVersion()` when it is not null.

- [ ] **Step 1: Write the failing tests** in `src/shell/review-job.test.ts`, with `const SHADOW: RepoSettings = { ...SETTINGS, approval: { mode: 'shadow', threads: 'strict', auditShare: 5 } }`:
  - `in shadow the job posts and writes what it does with approval off, and records the would-be decision` (the anti-goal): next to the three runs of `with approval off the job records, posts and logs what it did`, one under `SHADOW` with the approvals fake. Its drafts deep-equal the bare run's. Its writes hold exactly one `['listThreads']`, before `publishReview` (the harness records the decision's thread read among the writes; the bare run's hold none), and with that entry left out they deep-equal the bare run's. The job ends `published`; no withdraw job is stored and `woken()` is 0; the fake's calls are `[['staleApprovals', 'main']]`. Its row reads `approved false, approval_code null, shadow_code 'approved', shadow_rule 'on', decided_threshold 70, decided_threads 'strict', decided_read null`. Its `review` line has no `approved` and no `approval` key and `shadow: 'approved'`, and with `shadow` removed it deep-equals the bare run's line (job, run, number and duration aside).
  - `in shadow a review that would not approve records its code and the read that failed`: a result scored 80 stores `shadow_code 'needs_human'`, `shadow_rule null`, and logs `shadow: 'needs_human'`; `authors: ['acme/core']` with no `deps.isTeamMember` stores `shadow_code 'author_unreadable'` and `decided_read 'internal_error'`.
  - `in shadow a push that tells nothing new ends nothing_new, also after an approval`: with `standing()` and `SHADOW`, a nothing-new result ends `nothing_new` with no draft, and the statement `select approved from` is never sent (`statementsOf`).
  - `in shadow the earlier threads are settled as with approval off`: in `with approval on the earlier state is judged under the thread rule in force, the live author and clearing by reply`, a case under mode `shadow` gives the engine the `earlier` that mode `off` gives.
  - `a switch from on to shadow leaves a standing approval to the withdrawal rules`: with `standing('h0')` and `SHADOW`, the review of a new head is posted as a comment, its row has `approved false`, and one withdraw job is stored, as with approval off after an approval.
  - `in dry run nothing is decided in shadow`: the dry-run test's assertions hold under `SHADOW`: no statement of `approvalStatements`, no `shadow` key in the line, `shadow_code` null.
  - `a recorded review a later start posts is decided in shadow at its post`: a resumed run under `SHADOW` stores `shadow_code 'approved'`.
  - `each run stores the release that made it`: with `deps.version = '0.10.0'`, a published run, a failed run and a nothing-new run each store `service_version '0.10.0'`; without it, null.
- [ ] **Step 2: Write the failing service test** in `src/service.test.ts`: in a test that already takes one review through the service to a stored run, assert the run's `service_version` equals the `version` read from `package.json`.
- [ ] **Step 3: Run** `node --import ./test/setup.ts --test src/shell/review-job.test.ts`. Expected: the new tests FAIL.
- [ ] **Step 4: Implement** the behaviour above.
- [ ] **Step 5: Run** `npm test`, `npm run typecheck` and `npm run lint`. Expected: PASS.
- [ ] **Step 6: Commit** `feat(approval): record the shadow decision of each published review`.

### Task 5: One review's answer

**Files:**
- Modify: `src/approval/text.ts`, `src/db/review-page.ts` (`RunRow`, `runOf`), `src/ui/review.ts` (`decisionOf`, `review`), `src/ui/api-types.ts` (`ApprovalDecision`)
- Test: `src/approval/text.test.ts`, `src/ui/review.test.ts`

**Interfaces:**
- Produces:
  ```ts
  // src/approval/text.ts
  /** Whether `code` is a decision that is not an approval and that this release has a sentence for. */
  export function isReasonCode(code: string): code is Exclude<ApprovalCode, 'approved'>;
  /** The reason a decision that is not an approval gives, as its paragraph says it after the lead. One line of ASCII. */
  export function approvalReason(decided: Exclude<ApprovalCode, 'approved'>, meta: { threshold: number; rule: ApprovalThreads; code?: string }): string;
  // src/ui/api-types.ts
  export type ApprovalDecision = 'approved' | 'not_approved' | 'would_approve' | 'would_not_approve' | 'not_decided' | 'dry_run' | 'not_posted' | 'nothing_new' | 'failed';
  ```
  `approvalParagraph` builds its sentence with `approvalReason`, so the two cannot differ. `RunRow` gains `shadow_code`, `decided_threshold`, `decided_threads` and `decided_read`. `OneReview.approval` keeps its shape `{ decision, code, text }`.
- Rules in `src/ui/review.ts`, for a published run, in this order: `approved` is `approved`; an `approval_code` is `not_approved`; `shadow_code === 'approved'` is `would_approve`; any other `shadow_code` is `would_not_approve`; else `not_decided`. For the two shadow decisions `code` is the shadow code (`unknown` when it is no short code). `text` is null for `would_approve`. For `would_not_approve` it is `approvalReason(...)` built from the three `decided_` columns when `isReasonCode(shadow_code)`, `decided_threshold` is a finite number and `decided_threads` is `strict` or `gate`; else null. A real decision reads its paragraph from the posted body, as today.

- [ ] **Step 1: Write the failing tests.**
  - `src/approval/text.test.ts`: `approvalReason('needs_human', { threshold: 70, rule: 'strict' })` equals `a part of this change is at or above 70%, so a person should review it.`; for every code but `approved`, `approvalParagraph(code, { head: 'h1', ...m })` equals `**Not approved automatically:** ` followed by `approvalReason(code, m)`; `isReasonCode` is false for `approved` and `nope`, true for `needs_human`.
  - `src/ui/review.test.ts`, `a shadow decision reads as would approve or would not, its sentence built from what was stored`: a run published with `shadowCode: 'approved'` answers `approval` `{ decision: 'would_approve', code: 'approved', text: null }` and `approvals: []`; one with `shadowCode: 'needs_human'` and `decided: { threshold: 70, threads: 'strict', read: null }` answers `{ decision: 'would_not_approve', code: 'needs_human', text: 'a part of this change is at or above 70%, so a person should review it.' }`; one with `threads_unreadable` and `read: 'github_502'` has a `text` ending `` (`github_502`). ``; one whose `decided_threshold` a statement sets to null has `text: null`.
  - The existing test `the paragraph is read only for a run that was decided, and only with the lead of its decision` passes unchanged: a real decision stored before the migration still reads its paragraph (Review Focus 5).
- [ ] **Step 2: Run** `node --import ./test/setup.ts --test src/approval/text.test.ts src/ui/review.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test` and `npm run typecheck`. Expected: PASS. Until Task 6 the page draws the two new decisions with its default banner, so Task 6 comes next, before any other.
- [ ] **Step 5: Commit** `feat(ui): the shadow decision in one review's answer`.

### Task 6: One review's page

**Files:**
- Modify: `ui/src/pages/review.tsx` (`TONES`, `bannerOf`, `decisionBadge`)
- Test: `ui/src/pages/review.test.tsx`

**Interfaces:**
- Consumes: `ApprovalDecision`'s two new values and `approval.code` / `approval.text` (Task 5).
- Copy, exactly:
  - `would_approve`: tone `info`, title **Would have approved**, body `Automatic approval is in shadow mode on <repository>, so this review was posted as a comment. Every condition for an approval held.`
  - `would_not_approve`: tone `muted`, title **Would not have approved**, body `Decided as <code>` (the code in the code face), then `: <text>` when `text` is not null and `.` when it is, then ` Automatic approval is in shadow mode on <repository>, so the review was posted as a comment either way.` The reason text is drawn through `Spans`, as the banner draws a posted paragraph: `approvalReason` writes a failed read's code between backticks (`threads_unreadable`, `author_unreadable`), and it shows in the code face, with no backtick on the page. The text is not passed through `sentence`: it follows a colon.
  - Approval record, "This review": `<Badge tone="info">Shadow: would approve</Badge>` and `<Badge tone="muted">Shadow: would not approve (<code>)</Badge>`.
- `TONES` gains `info: { border: 'border-info bg-info-bg', icon: 'text-info' }`. Both new cases sit before `not_decided` in `bannerOf` and before the default in `decisionBadge`.

- [ ] **Step 1: Write the failing test** `a review decided in shadow says what it would have done, in the banner and in the Approval record`: for each of the two answers of Task 5's test, the banner's title and body are the copy above with `acme/shop`; the banner section has the classes `border-info` and `bg-info-bg` for the first and `border-border` and `bg-card` for the second; the Approval record shows the badge; the page holds neither `Approved automatically` nor `No approval decided`. A third answer, `{ decision: 'would_not_approve', code: 'threads_unreadable', text: 'the review threads of this pull request could not be read (`github_502`).' }`, shows `github_502` in an element of the code face (as `mono` draws one) inside the banner, and the banner's text holds no backtick.
- [ ] **Step 2: Run** `cd ui && npx vitest run src/pages/review.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `cd ui && npm test && npm run typecheck && npm run lint`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(ui): the shadow decision on a review's page`.

### Task 7: Off, Shadow, On in Settings, and the Overview's short form

**Files:**
- Modify: `src/ui/api-types.ts` (`ApprovalMode`, `ApprovalShort`), `src/ui/quality.ts` (`approvalShort`), `ui/src/api-types.ts` (re-export `ApprovalMode`), `ui/src/words.ts` (`approvalWords`), `ui/src/pages/settings-repositories.tsx`, `ui/src/settings-draft.ts` (`valueText`)
- Test: `src/ui/quality.test.ts`, `src/ui/overview.test.ts`, `ui/src/words.test.ts`, `ui/src/pages/overview.test.tsx`, `ui/src/pages/settings-repositories.test.tsx`, `ui/src/settings-draft.test.ts`

**Interfaces:**
- Produces, in `src/ui/api-types.ts` (which imports nothing, so the union is written again there):
  ```ts
  export type ApprovalMode = 'off' | 'shadow' | 'on';
  export interface ApprovalShort { mode: ApprovalMode; threads: 'strict' | 'gate'; auditShare: number }
  ```
  `approvalWords(approval): { tone: Tone | 'info'; text: string }`: `Off` (muted); `Shadow, strict` or `Shadow, gate rule` (info); on, as today.
- The Settings box "Automatic approval":
  - The `Switch` becomes `<Segmented label="Automatic approval" options={[{ value: 'off', label: 'Off' }, { value: 'shadow', label: 'Shadow' }, { value: 'on', label: 'On' }]} />`. The shown value `true` presses On, `'shadow'` presses Shadow, anything else Off. A press sets `score.autoApprove` to `false`, `'shadow'` or `true`.
  - The three rows (thread rule, audit sample, approved authors) show in Shadow and in On.
  - In Shadow, "How it works" reads: `In shadow, Visto AI decides at each review whether it would approve, records the decision and posts no approval: the pull request on GitHub reads as it does with approval off. The base branch's rule and the audit sample are left out of the decision. The Repositories page shows what it would have approved and what people then did.` The audit row's help ends with ` Nothing is drawn in shadow.` The closing note under the rows shows only in On.
- `valueText('score.autoApprove', 'shadow')` is `Shadow`.

- [ ] **Step 1: Write the failing tests.**
  - `ui/src/pages/settings-repositories.test.tsx`, `automatic approval is a choice of Off, Shadow and On`: with the value `false`, the group `Automatic approval` has three buttons, `Off` pressed, and no thread rule row; pressing `Shadow` and saving sends `{ scope, path: 'score.autoApprove', value: 'shadow' }`; with the value `'shadow'`, `Shadow` is pressed, the three rows show, the Shadow text shows and the audit help ends ` Nothing is drawn in shadow.`; pressing `On` sends `true` and `Off` sends `false`. Existing tests that flip the switch press `On` instead.
  - `ui/src/words.test.ts`: the three modes' words and tones, with `gate` giving `Shadow, gate rule`. `ui/src/settings-draft.test.ts`: `valueText`. `ui/src/pages/overview.test.tsx`: a row with `{ mode: 'shadow', threads: 'strict', auditShare: 5 }` shows the badge `Shadow, strict`.
  - `src/ui/quality.test.ts`, `the automatic approval in short is read from the settings in force`: `{ mode: 'off', threads: 'strict', auditShare: 5 }`, `{ mode: 'on', threads: 'gate', auditShare: 10 }`, and `mode: 'shadow'` for an override written `shadow`. `src/ui/overview.test.ts`: `approvalKeys` is `{ mode: true, threads: true, auditShare: true }`.
- [ ] **Step 2: Run** `node --import ./test/setup.ts --test src/ui/quality.test.ts src/ui/overview.test.ts` and `cd ui && npx vitest run src/words.test.ts src/settings-draft.test.ts src/pages/overview.test.tsx src/pages/settings-repositories.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test && npm run typecheck && npm run lint`, then `cd ui && npm test && npm run typecheck && npm run lint`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(ui): choose Off, Shadow or On in Settings, and say Shadow on the Overview`.

### Task 8: The rules of the numbers

**Files:**
- Create: `src/db/decisions.ts`, `src/db/decisions.test.ts`, `src/ui/approval-card.ts`, `src/ui/approval-card.test.ts`
- Modify: `src/ui/api-types.ts` (`ApprovalNeeded`, `ApprovalCard`), `ui/src/api-types.ts` (re-export both)

**Interfaces:**
- Produces, in `src/ui/api-types.ts`:
  ```ts
  /** `run`: the counted review. `by`: the pull request that reverted it, for 'reverted'. `score`: the counted review's highest score. */
  export interface ApprovalNeeded { number: number; run: number; title: string | null; what: 'stepped_in' | 'reverted'; by: number | null; score: number }
  export interface ApprovalCard {
    shown: 'shadow' | 'on';                      // which decisions the numbers count
    decided: number; approved: number;           // pull requests with a decision of that kind; those with an approving one
    steppedIn: number; commented: number;        // among approved; commented: not stepped in, a counted comment that changed nothing
    merged: number; reverted: number; neither: number;
    audit: { drawn: number; needed: number; of: number } | null;   // on only; of: approved or drawn
    reasons: Array<{ code: string; count: number }>;
    needed: ApprovalNeeded[];
    otherMode: number;
    rule: { state: 'off' | 'unreadable'; code: string | null; branch: string | null } | null;
  }
  ```
- Produces, in `src/db/decisions.ts` (read only; owner and repo lower-cased and numbers passed as one JSON text, as `src/db/quality.ts` does):
  ```ts
  export interface DecisionRow { id: number; number: number; published_at: Date; highest_score: number; approved: boolean; approval_code: string | null; shadow_code: string | null; dismissed_at: Date | null }
  /** The published runs of those pull requests that carry a decision, never a dry run, the highest number first then by id; `kind` 'shadow' reads shadow decisions alone; at most `limit`. */
  export function decisionsOf(db: Db, repo: RepoKey, numbers: readonly number[], kind: 'all' | 'shadow', limit: number): Promise<DecisionRow[]>;
  /**
   * The reviews that ask for changes on those pull requests, by an account other than the pull request's author (letter case aside),
   * the highest number first and each pull request's oldest first, as `inlineCommentsOf` orders; at most `limit`. No body is read.
   */
  export function changesRequested(db: Db, repo: RepoKey, numbers: readonly number[], limit: number): Promise<Array<{ number: number; at: Date }>>;
  export function pullFacts(db: Db, repo: RepoKey, numbers: readonly number[]): Promise<Array<{ number: number; title: string | null; merged: boolean }>>;
  /** The rule's state of the repository's newest shadow decision that read it, with that run's base branch; null when none did. */
  export function newestShadowRule(db: Db, repo: RepoKey): Promise<{ rule: string; branch: string | null } | null>;
  ```
  Both callers of `changesRequested` (Tasks 9 and 10) give it the measure's comment bound and one more, `QUALITY_COMMENTS + 1` (the measure's `b.comments + 1`), keep the first `QUALITY_COMMENTS` rows, and read a row past them as a cut: the pull requests at or below the number of the first row dropped may lack rows.
- Produces, in `src/ui/approval-card.ts` (pure):
  ```ts
  export const NEEDED_SHOWN = 20;
  export interface LabelledRun { run: number; loose: boolean; strict: boolean }
  /** One entry for each labelled case of one pull request: its run (the part of the case's key after the colon) and whether any block or file label is loose, or strict. */
  export function labelledRuns(cases: LiveCases): LabelledRun[];
  /** 4.4: a strict label on run `run` or a later one, or a review asking for changes at or after `at`. */
  export function steppedIn(labelled: readonly LabelledRun[], changes: readonly Date[], run: number, at: Date): boolean;
  /** 4.4: a loose label on run `run` or a later one. */
  export function commented(labelled: readonly LabelledRun[], run: number): boolean;
  export interface CardInput {
    shown: 'shadow' | 'on';
    pulls: readonly number[];                                   // the window's closed pull requests, the newest close first
    decisions: readonly DecisionRow[];
    labelled: ReadonlyMap<number, readonly LabelledRun[]>;      // absent: no label built
    changes: ReadonlyMap<number, readonly Date[]>;
    facts: ReadonlyMap<number, { title: string | null; merged: boolean }>;
    reverts: ReadonlyArray<{ number: number; reverts: number; merged_at: Date }>;
    audits: { drawn: number; needed: number };
  }
  export function approvalCard(input: CardInput): Omit<ApprovalCard, 'rule'>;
  ```
- The rules `approvalCard` applies (4.4):
  - A row is **of the kind shown** when `shadow_code` is not null (shadow), or `approved` or `approval_code` is not null (on). A row **approves** when `shadow_code === 'approved'` (shadow) or `approved` (on, an adopted approval included).
  - A pull request is **decided** with at least one row of the kind, **approved** with one that approves; its **counted review** is its approving row with the lowest id.
  - **Stepped in** and **commented** are counted from the counted review's id and publication time; commented only when not stepped in.
  - **Merged**: approved and `facts` says merged. **Reverted**: merged, and a merged revert names it; with several, the earliest merged. On only: also one of its approving rows has `dismissed_at` null (the approval was never withdrawn).
  - **Neither**: approved, neither stepped in nor reverted.
  - **Reasons**: the decided and not approved, by the code of their row of the kind with the highest id; the most frequent first, then by code.
  - **Needed**: the approved that were stepped in or reverted, in the order of `pulls`, at most `NEEDED_SHOWN`; `reverted` wins when both hold.
  - **Other mode**: pull requests with a row of the other kind and none of the kind shown.
  - **Audit**: null in shadow; on, `input.audits` with `of` the pull requests approved or holding a row coded `audit_sample`.

- [ ] **Step 1: Write the failing tests** in `src/ui/approval-card.test.ts`, each on rows written in the test:
  - `a pull request counts by its first would-be approval`: pull request 7 has run 10 `needs_human`, run 11 `approved` (score 38) and run 12 `approved` (score 20). With a strict label on run 10 alone it is approved and not stepped in; with one on run 11 it is stepped in, and `needed[0]` is `{ number: 7, run: 11, what: 'stepped_in', by: null, score: 38, title: ... }`. Pull request 8 has run 20 `approved` (score 31) and run 21 `needs_human` (the owner's O-S-7: approved at its first review, not at its second): `approved` is 1, `reasons` is `[]`, the counted run is 20 with score 31; a strict label on run 20, and likewise a review asking for changes between the two publications, steps in with `needed[0]` `{ number: 8, run: 20, score: 31, ... }`.
  - `a review asking for changes counts from the counted review's publication on`: one a second before does not step in; one at that instant does.
  - `a comment that changed nothing is counted beside, never as stepping in`: a loose label on run 12 gives `commented: 1, steppedIn: 0, neither: 1`.
  - `reverted counts among the merged, the earliest revert named, and wins in the list`: an approved, merged pull request named by merged reverts 9 and 12 is `reverted` with `by: 9`, also when stepped in; one closed without a merge is never reverted.
  - `the others are grouped by the code of their newest decision, the most frequent first`: `[{ code: 'needs_human', count: 2 }, { code: 'draft', count: 1 }]`, and a pull request whose newest row is `approved` after a `draft` row is in no group.
  - `with approval on the same rules count real decisions`: pull request 8 again with real rows (run 20 `approved` at score 31, run 21 with the code `needs_human`) is approved by run 20, in no reason group, and stepped in by a strict label on run 20 or a review asking for changes between the two publications; an adopted approval (`approved`, no code) is approved; a reverted pull request whose approving rows are all dismissed is not reverted; `audit` is `{ drawn, needed, of }` with `of` counting approved and audited pull requests once each.
  - `a pull request decided only in the other mode is counted in otherMode and nowhere else` (Review Focus 1): in shadow, a pull request with a real row alone gives `otherMode: 1` and leaves `decided` as it was; one with both kinds is counted by the kind shown and not in `otherMode`.
  - `the list holds twenty at most, the newest close first`.
- [ ] **Step 2: Write the failing tests** in `src/db/decisions.test.ts` (`testDb()`): `decisionsOf` reads published rows with a decision in its order, never a dry run or an unpublished run, and `'shadow'` leaves real decisions out; `changesRequested` leaves out the author's own review (`Octo-Dev` against `octo-dev`), a `commented` and an `approved` review, answers pull request 9's rows before pull request 8's and each one's oldest first, and with `limit` 2 over three rows answers the first two of that order; `pullFacts` gives the title and `merged`; `newestShadowRule` is the newest by id with its base branch, and null with none.
- [ ] **Step 3: Run** `node --import ./test/setup.ts --test src/ui/approval-card.test.ts src/db/decisions.test.ts`. Expected: FAIL (modules missing).
- [ ] **Step 4: Implement** the reads and the pure functions.
- [ ] **Step 5: Run** the same command, `npm run typecheck` and `npm run lint`. Expected: PASS.
- [ ] **Step 6: Commit** `feat(ui): count what automatic approval did, or would have done, on closed pull requests`.

### Task 9: The card in the quality answer

**Files:**
- Modify: `src/ui/quality.ts` (`qualityKey`, `computeQuality`, `qualityOf`, `quality`; new `measurePulls`), `src/ui/overview.ts` (the key), `src/ui/api-types.ts` (`Quality`, `QualityAnswer`)
- Test: `src/ui/quality.test.ts`, `src/ui/overview.test.ts`

**Interfaces:**
- Consumes: Task 8's reads and `approvalCard`; `ApprovalShort` and `approvalShort` (Task 7).
- Produces:
  ```ts
  // src/ui/api-types.ts
  export interface Quality { /* as today */ approval?: ApprovalCard }
  export interface QualityAnswer { /* as today */ approval?: ApprovalShort }   // the mode in force; present exactly when quality.approval is
  // src/ui/quality.ts
  /** The repository lower-cased, the window, the threshold and the approval mode, joined by line feeds. */
  export function qualityKey(repository: string, window: QualityWindow, threshold: number, mode: ApprovalMode): string;
  export function computeQuality(deps: InsightDeps, repository: string, window: QualityWindow, threshold: number, mode: ApprovalMode, bounds?: Partial<QualityBounds>): Promise<Quality>;
  export interface ClosedPull { number: number; author: string | null; closed_at: Date }
  export interface PullsMeasured { cut: { comments: boolean; runs: boolean }; unreadable: number }
  /**
   * The labels of those closed pull requests, read and measured group by group under the bounds, each statement through `step`.
   * `each` is called once for every pull request whose last run's scores were read, with its plan, its cases, and `partial`:
   * whether its labels may be incomplete. A rejection of `step` rejects it; what `each` was given before stands.
   */
  export function measurePulls(db: Db, key: RepoKey, pulls: readonly ClosedPull[], threshold: number, b: QualityBounds,
    step: <T>(read: () => Promise<T>) => Promise<T>, each: (pull: Planned, cases: LiveCases, partial: boolean) => void): Promise<PullsMeasured>;
  ```
- `measurePulls` is the block of `computeQuality` that reads comments, runs and finding threads and measures the groups, moved out unchanged; `computeQuality` calls it, counts in `each` what it counts today, and ignores `partial`, which only the export (Task 10) reads.
- `partial` is true for a pull request exactly when one of these holds, each known before its group is measured:
  - the comment rows were cut (more than `b.comments` read) and its number is at or below the number of the first row dropped, the row at index `b.comments` of the `b.comments + 1` read. Pull requests above that number have every comment among the rows kept;
  - the run rows were cut, by the same rule on the row at index `b.runRows`;
  - its plan left a head out (`Planned.cut`).
  A pull request with no run to read, one not read past `b.runs`, one whose last run's scores cannot be read and one a rejected `step` did not reach are never given to `each`.
- The card's reads sit in `computeQuality` after `auditedPulls` and before `feedbackCounts`, each through `step`, in this order:
  1. `shown` is `on` for mode `on`, else `shadow`. With a closed pull request in the window: `decisionsOf(numbers, mode === 'off' ? 'shadow' : 'all', b.runRows + 1)`; more than `b.runRows` rows sets `cut.runs` and the first `b.runRows` are counted. With none (`numbers` is empty), `decisionsOf` is not sent, as `auditedPulls` is not, and there is no row.
  2. Mode `off` with no row: no card, and no further read. Modes `shadow` and `on` always have a card, of zeros when there is no row.
  3. With at least one approved pull request: `changesRequested(approved numbers, b.comments + 1)`, where a row past `b.comments` sets `cut.comments` and the first `b.comments` are counted; then `pullFacts(approved numbers)`. With none, neither is sent.
  4. When `shown` is `shadow`, with or without a closed pull request: `newestShadowRule`. `rule` is null for `on` or no read; `{ state: 'off', code: null, branch }` for `off`; else `{ state: 'unreadable', code, branch }`, the code as stored when it is a short code, else `unknown`.
  5. `approvalCard(...)` with the labels `each` collected (`labelledRuns`), the reverts and the audits the measure already read.
- `quality()` and `qualityOf` read the mode in force, pass it to the key and to `computeQuality`, and the answer carries `approval: approvalShort(deps, name)` exactly when its quality has a card. `nothingStored` has no card. `src/ui/overview.ts` builds its key with the mode.

- [ ] **Step 1: Write the failing tests** in `src/ui/quality.test.ts`. Existing calls of `computeQuality` and `qualityKey`, in this file and in `src/ui/overview.test.ts`, gain `'off'`; `KINDS` gains `['decisionsOf', 'shadow_code']`, and the tests that list the statements of a measure whose window holds a closed pull request gain that one read after `auditedPulls`; a measure of a window with none lists what it lists today.
  - `in shadow the card counts would-be approvals on the pull requests closed in the window, each by its first, and what people then did`: `acme/shop` written `shadow`, every pull request merged in the window unless said:
    - 1: approved at head A, reviewed again at head B as `needs_human`, a guest's comment at A on lines B changed (approved by its first review, and stepped in).
    - 2: approved, a guest's comment at its last head (commented).
    - 3: approved, reverted by merged pull request 9.
    - 4: approved, then a `changes_requested` review by `octo-guest` (stepped in).
    - 5: `needs_human`. 6: approved, closed before the window. 7: a real decision alone.
    - A newest shadow rule `off` on base branch `main`.
    - Expected `approval`: `shown 'shadow', decided 5, approved 4, steppedIn 2, commented 1, merged 4, reverted 1, neither 1, audit null, reasons [{ code: 'needs_human', count: 1 }], otherMode 1, rule { state: 'off', code: null, branch: 'main' }`, and `needed` holds 4, 3 and 1 in the order they closed, 3 as `reverted` with `by: 9`.
  - `a rule that could not be read is said with its code` (Review Focus 2): a newest shadow rule `github_403` gives `rule: { state: 'unreadable', code: 'github_403', branch: 'main' }`, and the pull request still counts as approved.
  - `with approval on the card counts real approvals, and a revert only of an approval never withdrawn`: written `autoApprove: true`; `shown 'on'`, `audit` not null, `rule` null, and a pull request with shadow rows alone counts in `otherMode`.
  - `with approval off the card shows only while the window holds a shadow decision`: with none, the quality has no `approval` key, deep-equals what it is today, and `decisionsOf` is the one statement sent for the card; with one shadow row, the card is there with `shown: 'shadow'`.
  - `the mode is part of what is kept`: `qualityKey('Acme/Shop', 'all', 65, 'shadow')` is `'acme/shop\nall\n65\nshadow'`; after `h.use(...)` switches `acme/shop` from `shadow` to `true`, the next request measures again and answers `shown: 'on'`.
  - `the answer says the mode in force beside a card, and nothing beside none`: `answer.approval` deep-equals `approvalShort(h.deps, 'acme/shop')` with a card, and `'approval' in answer` is false without one. `an answer holds no field the screens do not show` keeps today's keys for approval off, and has those and `approval` with a card.
  - `a window with no closed pull request sends no read of decisions`: under approval off the statements are today's and there is no card; under `shadow` the card is all zeros with `reasons` and `needed` empty, `decisionsOf` is not sent, and `newestShadowRule` is.
  - `reviews asking for changes past the bound are cut, and said so`: with `comments: 1` and two such reviews on approved pull requests, `cut.comments` is true and only the first row counts.
  - `a pull request at or past a cut is given as partial`: `measurePulls` with `comments: 1` on pull requests 8 and 9, each with one run and one guest comment, reads the rows of 9 then 8, keeps 9's and drops 8's; it returns `cut.comments` true, and `each` is called for 9 with `partial` false and for 8 with `partial` true. With `comments: 2` both are false.
  - `what each was given stands when a step rejects`: on eleven pull requests of one run each (two statements of scores, of ten runs and of one), with a `step` that rejects `too_slow` at the second `runScores`, `measurePulls` rejects `too_slow` after `each` was called for the ten of the first statement and not for the eleventh.
- [ ] **Step 2: Run** `node --import ./test/setup.ts --test src/ui/quality.test.ts src/ui/overview.test.ts`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.** Move the block first and run the file: every existing test passes before the card is added.
- [ ] **Step 4: Run** `npm test`, `npm run typecheck` and `npm run lint`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(ui): the automatic approval card's numbers in a repository's quality`.

### Task 10: The export's rows and file

**Files:**
- Create: `src/ui/decisions-export.ts`, `src/ui/decisions-export.test.ts`
- Modify: `src/db/decisions.ts` (four reads), `src/ui/quality.ts` (`QualityCache.turn`)
- Test: `src/db/decisions.test.ts`, `src/ui/quality.test.ts`

**Interfaces:**
- Consumes: `measurePulls`, `Planned`, the quality bounds (Task 9); `labelledRuns`, `steppedIn`, `commented` (Task 8); `changesRequested` (Task 8); `modelsOf` (`src/ui/review-result.ts`).
- Produces, in `src/db/decisions.ts`:
  ```ts
  export interface ExportRow {
    id: number; number: number; head_sha: string; published_at: Date; highest_score: number; size: number;   // size: pg_column_size(result)
    approved: boolean; approval_code: string | null; shadow_code: string | null; shadow_rule: string | null;
    decided_threshold: number | null; service_version: string | null;
    dismissed_at: Date | null; dismissed_by: string | null; stood_at_merge: Date | null;
  }
  /** How many pull requests and rows the range holds. `from` is included, `until` is not; null: no bound. */
  export function exportSize(db: Db, repo: RepoKey, from: string | null, until: string | null): Promise<{ pulls: number; rows: number }>;
  /** The range's published runs with a decision, never a dry run, with an id above `after`, by id; at most `limit`. No stored result is read. */
  export function exportRows(db: Db, repo: RepoKey, from: string | null, until: string | null, after: number, limit: number): Promise<ExportRow[]>;
  /** Each run's stored `result.models`; null for a run whose stored result is over `maxBytes`. */
  export function runModels(db: Db, ids: readonly number[], maxBytes: number): Promise<Array<{ id: number; models: unknown }>>;
  export function pullStates(db: Db, repo: RepoKey, numbers: readonly number[]): Promise<Array<{ number: number; author: string | null; state: string; merged_at: Date | null; closed_at: Date | null }>>;
  /** For each of those pull requests that a merged pull request reverts, the earliest merged one that does. */
  export function revertedBy(db: Db, repo: RepoKey, numbers: readonly number[]): Promise<Array<{ number: number; by: number }>>;
  ```
- Produces, in `src/ui/quality.ts`, on `QualityCache`:
  ```ts
  /** Runs `work` in the single place the computations take, behind those queued; nothing of it is kept. Rejects `stopped` when the cache is stopped before its turn comes. */
  turn<T>(work: () => Promise<T>): Promise<T>;
  ```
- Produces, in `src/ui/decisions-export.ts`:
  ```ts
  export const EXPORT_PULLS = 2000;
  export const EXPORT_ROWS = 50_000;
  export const EXPORT_HEADER = ['repository', 'pull_request', 'review', 'head', 'published_at', 'mode', 'decision', 'code', 'rule', 'highest_score', 'threshold',
    'models', 'service_version', 'dismissed_at', 'dismissed_by', 'stood_at_merge', 'pull_request_state', 'merged_at', 'person_stepped_in', 'person_commented', 'reverted_by'] as const;
  /** UTC dates, both included; null: every decision. */
  export type ExportRange = { from: string; to: string } | null;
  /** Both absent is null; both `YYYY-MM-DD` of real dates with `from` not after `to` is the range; anything else is 'bad_request'. An empty text reads as absent. */
  export function rangeOf(from: string | null, to: string | null): ExportRange | 'bad_request';
  /** `visto-ai-decisions-acme-shop-2026-11-01-2026-11-30.csv`, or `...-all.csv` with no range. */
  export function exportFileName(repository: string, range: ExportRange): string;
  /** One cell: the formula guard first, then RFC 4180 quoting. */
  export function csvCell(value: string): string;
  export interface ExportDeps { db: Db; clock: () => Date; threshold: number; turn: <T>(work: () => Promise<T>) => Promise<T>; stopped: () => boolean }
  /** `limits` is for tests: `pulls` and `rows` stand for the two bounds, `group` for `QUALITY_PULLS`, `comments` for `QUALITY_COMMENTS` (the measure's comment rows and the reviews asking for changes). */
  export function decisionsCsv(deps: ExportDeps, repository: string, range: ExportRange,
    limits?: Partial<{ pulls: number; rows: number; group: number; comments: number }>): Promise<{ csv: string; rows: number } | 'range_too_large'>;
  ```
- How `decisionsCsv` steps through the database (one statement at a time, no connection held between them):
  - **The service's stop ends it at its next statement.** Every statement of the export is sent through one helper that first asks `deps.stopped()` and rejects `stopped`: `exportSize`, each page of `exportRows`, `pullStates`, `changesRequested`, `revertedBy`, each `runModels` statement, and, through its `step`, each statement of `measurePulls`. A rejection `stopped` rejects the export; nothing is written.
  1. `exportSize`; more than `EXPORT_PULLS` pull requests or `EXPORT_ROWS` rows is `range_too_large`.
  2. `exportRows` in pages of 1,000 by id. The rows are sorted by publication time, then id, once all are read.
  3. The pull requests in groups of at most `QUALITY_PULLS` (300), each group inside one `deps.turn(...)`:
     - `pullStates` and `revertedBy` for the group.
     - `changesRequested(the group's numbers, QUALITY_COMMENTS + 1)`. A row past `QUALITY_COMMENTS` is a cut: the first `QUALITY_COMMENTS` rows are kept, and the pull requests at or below the number of the first row dropped are **cut for changes**.
     - `measurePulls` on its closed pull requests (`closed_at` is the merge time, else the close time), with a `step` that rejects `too_slow` once `QUALITY_DEADLINE_MS` has passed since the group began. `too_slow` ends the group's measuring and the export goes on: the labels and the `partial` that `each` was given before it stand, and the pull requests it did not reach have none.
     - `runModels` for the group's rows, in statements closed at `QUALITY_GROUP` runs or `QUALITY_GROUP_BYTES` stored, with `QUALITY_RESULT_BYTES` as `maxBytes`.
  4. One line per row, then the header first, every line ended `\r\n`.
- The cells of a row:
  - `repository` as stored. `pull_request` the number, `review` the run's id. `head` when it is 7 to 64 hex digits, else empty.
  - Times as `toISOString()`, empty when null.
  - `mode` and `decision`: a shadow code gives `shadow` with `would_approve` (`approved`) or `would_not_approve`; else `on` with `approved` (the row is approved), `audit_sample` (that code), or `not_approved`.
  - `code`: the shadow code or the approval code, empty for an adopted approval. `rule`: `shadow_rule`. Each of the two is written only when it is a short code (`isShortCode`), else `unknown`. `dismissed_by`: `app` or `git_service` as stored, any other value `unknown` (a login is a short code too, so the shape alone does not keep one out).
  - `highest_score` as stored. `threshold`: `decided_threshold`, empty when null.
  - `models`: `modelsOf({ models })` joined by one space. `service_version` when it is 1 to 50 characters of `[0-9A-Za-z.+-]`, else empty.
  - `pull_request_state`: `open`, `merged` or `closed`; anything else `unknown`.
  - The labels of a pull request were **built in full** when it is closed, `each` was called for it, and `each` gave it `partial` false.
  - `person_stepped_in`, the first that holds:
    1. `yes` when a kept review asking for changes is at or after this review's publication;
    2. `not_computed` when the labels were not built in full, or the pull request is cut for changes;
    3. `yes` or `no` by `steppedIn` from this run.
  - `person_commented`: `not_computed` when the labels were not built in full, and also when `person_stepped_in` is `not_computed` and `commented` holds from this run (whether it is `yes` or `no` then depends on what was not computed). Else `yes` when `person_stepped_in` is `no` and `commented` holds, else `no`. So it is `yes` only for a pull request that was not stepped in, as on the card, and never `no` where the answer is not known.
  - `reverted_by`: the number, or empty.

- [ ] **Step 1: Write the failing tests** in `src/ui/decisions-export.test.ts`, with `deps = { db, clock, threshold: 70, turn: (work) => work(), stopped: () => false }`:
  - `one row for each published review with a decision in the range, oldest first`: a real approval, a real `needs_human`, an `audit_sample`, an adopted approval, a shadow `approved` with rule `off` and a shadow `needs_human` each give a row; a published run with no decision, a dry run and an unpublished run give none. A row published at `23:59:59.999Z` of `to` is in and one at `00:00:00.000Z` of the next day is out. The first line is `EXPORT_HEADER` joined by commas, the text ends `\r\n`, and the shadow approval's line is exactly `acme/shop,7,<run id>,<head>,2026-03-01T10:01:00.000Z,shadow,would_approve,approved,off,35,70,vendor/model-a,0.10.0,,,,merged,2026-03-02T10:00:00.000Z,no,no,`. The adopted approval's `code` cell is empty and its `decision` is `approved`.
  - `the person columns say not_computed, never no, where the labels were not built` (Review Focus 4): an open pull request gives `not_computed,not_computed`; an open one with a later review asking for changes gives `yes,not_computed`; a closed one whose last run's scores cannot be read gives `not_computed` twice; a closed one with a strict label after the review gives `yes,no`, and with a loose one alone `no,yes`. With a clock a database hook moves past `QUALITY_DEADLINE_MS` at the group's second statement of scores (eleven closed pull requests of one run each), the ten measured before it read `yes` or `no`, the eleventh reads `not_computed`, and the export still answers every row.
  - `a pull request at or past a cut reads not_computed, unless a kept row already says yes`: with pull requests 8 and 9 closed and labelled and a bound lowered through `limits` (`comments: 1`): for a cut of the comment rows, 9 reads `yes` or `no` and 8 reads `not_computed` twice; for a cut of the reviews asking for changes (two on 9 after its review, one on 8, and one inline comment at most in the scenario, so that the labels are built in full), 9's row reads `yes` from its kept row, and 8's `person_stepped_in` reads `not_computed` while its `person_commented` is still `yes` or `no`.
  - `a stop of the service ends the export before its next statement`: with `stopped` turning true after the first page of `exportRows`, and again after the first `runModels` statement, the export rejects `stopped` and the database is sent no statement after that one.
  - `a cell that could start a formula is guarded, and quoting follows RFC 4180` (Review Focus 3): `csvCell('=1+1')` is `'=1+1`; `+a`, `-a`, `@a` and a cell starting with a tab each gain the apostrophe; one starting with a carriage return gains it and is quoted; `csvCell('a,b')` is `"a,b"`, `csvCell('a"b')` is `"a""b"`, `csvCell('plain')` is `plain`. A run whose stored models are `['=cmd|x', 'vendor/model,b']` exports the cell `"'=cmd|x vendor/model,b"`.
  - `nothing personal and no free text leaves` (the anti-goal): with the title `TITLE-TEXT`, the author `octo-dev`, the head branch `feature/cart`, a comment body `COMMENT-TEXT` on `src/cart/discount.ts` and a reviewer `octo-guest`, the file holds none of `TITLE-TEXT`, `octo-`, `feature/`, `COMMENT-TEXT` and `src/cart`. A stored `approval_code` of `not a code!` is written `unknown`.
  - `rows from before the migration export with what they hold` (Review Focus 5): a real approval whose `decided_threshold` and `service_version` are null has empty `threshold` and `service_version` cells and every other cell.
  - `a range of more than 2,000 pull requests with a decision is refused`: with `limits: { pulls: 2 }` and three pull requests, `'range_too_large'`; with `{ rows: 2 }` and three rows, the same.
  - `the labels are measured a group at a time, each in one turn`: with `limits: { group: 2 }` and five pull requests, `turn` is called three times, and a `turn` that rejects `stopped` rejects the export.
  - `reverted_by names the earliest merged revert`.
  - `rangeOf` and `exportFileName`: `rangeOf('2026-11-01', '2026-11-30')` is the range; `rangeOf(null, null)` and `rangeOf('', '')` are null; one of the two alone, `2026-13-01`, `2026-02-30`, `20261101` and a `from` after `to` are `'bad_request'`. The two file names are the ones in the doc comment above.
- [ ] **Step 2: Write the failing tests of the reads and the turn.** `src/db/decisions.test.ts`: the four reads on rows written in the test; `runModels` answers null for a result over `maxBytes`. `src/ui/quality.test.ts`, `a turn takes the measure's single place`: a turn asked while a computation runs starts only when it has settled; a computation asked while a turn runs waits for it; a turn that rejects leaves the queue working; after `stop()` a turn rejects `stopped`.
- [ ] **Step 3: Run** `node --import ./test/setup.ts --test src/ui/decisions-export.test.ts src/db/decisions.test.ts src/ui/quality.test.ts`. Expected: FAIL.
- [ ] **Step 4: Implement.**
- [ ] **Step 5: Run** `npm test`, `npm run typecheck` and `npm run lint`. Expected: PASS.
- [ ] **Step 6: Commit** `feat(ui): the decisions of a repository as CSV rows`.

### Task 11: The route and the command

**Files:**
- Create: `src/ui/decisions-cli.ts`, `src/ui/decisions-cli.test.ts`
- Modify: `src/ui/route.ts`, `src/ui/headers.ts`, `package.json` (`"decisions": "node src/ui/decisions-cli.ts"`, after `accounts`)
- Test: `src/ui/route.test.ts`

**Interfaces:**
- Consumes: `decisionsCsv`, `rangeOf`, `exportFileName`, `ExportDeps` (Task 10); `QualityCache.turn` and `stopped` (Task 10).
- Produces:
  - `src/ui/headers.ts`: `export function csv(name: string, body: string): UiAnswer`, status 200 with `content-type: text/csv; charset=utf-8`, `content-disposition: attachment; filename="<name>"`, `cache-control: no-store` and the security headers.
  - `src/ui/route.ts`: `export const REPOSITORY_DECISIONS = /^\/api\/repositories\/([^/]+)\/([^/]+)\/decisions\.csv$/`; the handler name `'decisions'`; `createUiRoute`'s deps gain `exportDecisions?: typeof decisionsCsv` (for tests; absent: `decisionsCsv`).
  - The route, its checks in this order:
    1. An owner or name that is not `NAME` once lower-cased, or no insight given: 404 `not_found`. Another method: 405 with `allow: GET`.
    2. `behindSession(request, 'decisions', ADMIN_READ, ...)`: no session, and a guest, 401 `signed_out`; a viewer 403 `forbidden`.
    3. `rangeOf(from, to)` of the query: 400 `bad_request`.
    4. An export already under way in this service: 503 `busy`.
    5. The export, with the repository's threshold in force, `insight.quality.turn` and `insight.quality.stopped`. `range_too_large` is 422 `range_too_large`; a rejection `stopped` is 503 `busy`; else `csv(exportFileName(...), text)` and one log line `{ event: 'decisions_export', way: 'ui', repo, rows }`.
  - `src/ui/decisions-cli.ts`, on the pattern of `src/ui/accounts-cli.ts`:
    ```ts
    export interface Command { config: string; repo: string; range: ExportRange }
    export function parseArgs(argv: string[]): Command;   // throws UsageError
    /** The file on `out`, written as it is; a refusal's or a failure's short code on `err`. The exit code. */
    export function runCommand(command: Command, deps: { db: Db; clock: () => Date; threshold: number; out: (text: string) => void; err: (line: string) => void }): Promise<number>;
    export function main(argv: string[], env: Record<string, string | undefined>, out: (text: string) => void, err?: (line: string) => void): Promise<number>;
    ```
    - Usage, on `err` with exit 2: `usage: decisions --config <path> --repo <owner/name> [--from <YYYY-MM-DD> --to <YYYY-MM-DD>]`. Each option once; `--repo` lower-cased and of the shape `owner/name`; the dates through `rangeOf`.
    - It reads the config with `loadConfig`, uses `database.url` and the repository's threshold, never migrates, and writes no log line. A database without `0019_approval_shadow` prints `not_migrated`, exit 1. `range_too_large` and any failure's short code go to `err`, exit 1.
    - It runs each group at once: `turn: (work) => work()`, `stopped: () => false`. On success `out` gets the CSV text and nothing else, exit 0.

- [ ] **Step 1: Write the failing tests** in `src/ui/route.test.ts`, on a harness with insight:
  - `an admin downloads a repository's decisions as CSV`: `GET /api/repositories/acme/shop/decisions.csv?from=2026-03-01&to=2026-03-31` with an admin's session is 200 with the four headers above, `filename="visto-ai-decisions-acme-shop-2026-03-01-2026-03-31.csv"`, a body whose first line is the header, and the log line `{ event: 'decisions_export', way: 'ui', repo: 'acme/shop', rows: <n> }`; with no query the file name ends `-all.csv`; `Acme/Shop` in the path reads `acme/shop`.
  - `a viewer and a guest are refused, and nothing is read for them` (the design's "refused as on every admin route"): a viewer is 403 `forbidden`; with `guestHarness()` the guest's cookie is 401 `signed_out`; no cookie is 401. In each case `exportDecisions` (a recording stub) is never called. The table of `a guest reads every reading route and is refused every other as signed out` gains the path.
  - `a malformed range, another method, a malformed name, and no insight`: `?from=2026-03-01` alone and `?from=2026-03-31&to=2026-03-01` are 400 `bad_request`; `POST` is 405 with `allow: GET`; `/api/repositories/acme/shop/decisions.csv/` and an owner of 101 characters are 404; without insight the path is 404 and reads nothing.
  - `a range too large, and a second export while one runs`: a stub answering `'range_too_large'` gives 422 `range_too_large`; with a stub held open, a second request is 503 `busy`, and once the first is answered a third is 200; a stub rejecting `stopped` gives 503 `busy`.
- [ ] **Step 2: Write the failing tests** in `src/ui/decisions-cli.test.ts` (`testDb()`): `parseArgs` accepts the usage's forms and throws on a missing `--repo`, an option given twice, `--from` without `--to`, `--repo shop` and an unknown option; `runCommand` writes to `out` exactly the `csv` that `decisionsCsv` gives for the same database and range, exit 0; on a database migrated only below `0019_approval_shadow` it prints `not_migrated`, exit 1; `main` with a config path that cannot be read prints `usage: cannot read --config`, exit 2; `package.json`'s `scripts.decisions` is `node src/ui/decisions-cli.ts`.
- [ ] **Step 3: Run** `node --import ./test/setup.ts --test src/ui/route.test.ts src/ui/decisions-cli.test.ts`. Expected: FAIL.
- [ ] **Step 4: Implement.**
- [ ] **Step 5: Run** `npm test`, `npm run typecheck` and `npm run lint`. Expected: PASS.
- [ ] **Step 6: Commit** `feat(ui): export a repository's decisions from an admin route and a command`.

### Task 12: The card on the Repositories page

**Files:**
- Create: `ui/src/download.ts`
- Modify: `ui/src/api.ts` (`Api.decisions`), `ui/src/app.tsx` (`watchedApi.decisions`), `ui/src/words.ts` (`approvalCodeWords`), `ui/src/pages/repositories.tsx`
- Test: `ui/src/pages/repositories.test.tsx`, `ui/src/api.test.ts`, `ui/src/app.test.tsx`, `ui/src/words.test.ts`; every test file whose fake is a full `Api` gains a `decisions` (find them with `grep -l "const api: Api" -r ui/src`)

**Interfaces:**
- Consumes: `Quality.approval`, `QualityAnswer.approval` and `QualityAnswer.now` (Task 9); the route (Task 11); `approvalWords` (Task 7).
- Produces:
  ```ts
  // ui/src/api.ts
  /** An admin's download; `range` null: every decision. Rejects RequestFailed (422 'range_too_large', 503 'busy'). */
  decisions(repository: string, range: { from: string; to: string } | null): Promise<{ name: string; file: Blob }>;
  // ui/src/download.ts
  /** Saves `file` under `name`: an object URL on a temporary <a download>, clicked, then revoked. */
  export function saveFile(name: string, file: Blob): void;
  // ui/src/words.ts
  export function approvalCodeWords(code: string): string;
  ```
  `decisions` sends `GET /api/repositories/<owner>/<name>/decisions.csv`, with `?from=&to=` for a range, and no CSRF header; `name` is the `filename` of `content-disposition` when it is of `[A-Za-z0-9._-]`, else `decisions.csv`.
- `approvalCodeWords`: `not_covered` Not every file reviewed; `needs_human` Something needs a person; `blocking_finding` A major or blocker finding; `finding_without_thread` A finding no review can clear; `draft` A draft; `from_fork` From a fork; `origin_unknown` Origin not known; `author_not_listed` Author not listed; `author_unreadable` Author could not be checked; `threads_unreadable` Threads could not be read; `open_thread` A blocking thread is open; `record_unreadable` Stored reviews could not be read; `rule_off` Branch rule is off; `rule_unreadable` Branch rule could not be read; `audit_sample` Drawn for the audit; `refused` GitHub refused the approval; any other code, the code itself.
- The card, a `data-slot="card"` section titled **Automatic approval** (an `h2`), drawn by `Numbers` after `Headline` and `Notes` and before `Thresholds`, only when the quality has `approval`. `m` is the answer's `ApprovalShort`, `c` the card. Copy, exactly:
  - **Badge.** Mode `shadow`: `Shadow`, tone info. Mode `on`: `approvalWords(m)`. Mode `off`: `Off`, tone muted.
  - **Beside the title.** Mode `shadow`: `Decided on every review, posted on none.` Mode `off`: `Off now. These are the shadow decisions of this window.`
  - **Export decisions (CSV)**, a button for admins only. Pressed, it calls `api.decisions(repository, range)` and `saveFile`, and is disabled until answered. `range` is null for **Since install**; else `to` is the UTC day of the answer's `now` and `from` is `days - 1` UTC days before it. A refusal shows beside it: 422 `This window holds too many decisions to export at once. Choose a shorter window, or use the command with dates.` (true for the bound on pull requests and for the one on rows); 503 `Another export is running. Try again when it has ended.`; any other `The export failed.`
  - **The three numbers, shown `shadow`:**
    - `Would have approved`, `c.approved`, `of <decided> pull requests reviewed and closed, <percent>`.
    - `A person stepped in`, `c.steppedIn`, `of the <approved>, <percent>. They commented and the lines changed afterwards, or asked for changes. On <commented> more a person commented and nothing changed.`
    - `Reverted`, `c.reverted`, `of the <merged> merged, <percent>`.
    - Under them: `<neither> of the <approved>` in bold, then ` went through with neither.`
  - **The three numbers, shown `on`:**
    - `Approved`, `c.approved`, `of <decided> pull requests reviewed and closed, <percent>`.
    - `Audit sample`, `c.audit.drawn`, `drawn for a person out of <audit.of> it would approve. None needed one.` (or `<needed> needed one.`).
    - `Reverted`, `c.reverted`, `of the <merged> merged under an approval, <percent>. Counted only while the approval was never withdrawn.`
  - **Too few.** When `c.approved < 20`: `Fewer than 20 would-be approvals in this window: too few for these numbers to mean much.` (shown `on`: `approvals`).
  - **Notice**, when `c.rule` is not null, in the warn colours, starting with the bold `Setup still to do before real approval.` For `off`: `The branch <branch> does not dismiss stale approvals when new commits are pushed, nor require the merge gate's check. Shadow decisions leave this condition out, so the numbers above already show what you would get once it is set.` For `unreadable`: `The rule of the branch <branch> could not be read (<code>). Shadow decisions leave this condition out, so the numbers above already show what you would get once it can be read.` A null branch reads `The base branch`.
  - **Two lists, side by side.**
    - Left, titled `Why the other <decided - approved> would not be approved` (shown `on`: `were not approved`): for each reason its words, its code in the code face, a bar as wide as its share of the largest count, and its count.
    - Right, titled `Would-be approvals that needed a person` (shown `on`: `Approved pull requests that needed a person`): for each entry a link `#<number>` to `/ui/reviews/<run>`, the title, a badge `Stepped in` (warn) or `Reverted by #<by>` (bad), and `<score>%` muted.
    - An empty list reads `None in this window.`
  - **Other mode**, when `c.otherMode > 0`: `<n> more pull requests of this window were decided with approval on, and are not counted here.` (shown `on`: `were decided in shadow`).
  - **Foot**: `Counted on pull requests closed in this window, each by its first would-be approval. A comment outside the diff that asks for no changes is not counted, and changes after the last review are not seen.` (shown `on`: `first approval`).

- [ ] **Step 1: Write the failing tests** in `ui/src/pages/repositories.test.tsx`, with `saveFile` mocked by `vi.mock('../download.ts')`:
  - `in shadow the card says what approval would have done`: with the mockup's numbers (`decided 96, approved 41, steppedIn 3, commented 3, merged 39, reverted 1, neither 37`, reasons `needs_human 34, blocking_finding 11, open_thread 5, draft 3, from_fork 2`, needed `#482` stepped in at 38 and `#431` reverted by 436 at 44, `rule { state: 'off', code: null, branch: 'main' }`) and the answer's `approval` `{ mode: 'shadow', threads: 'strict', auditShare: 5 }`, the card shows the badge `Shadow`, `41`, `of 96 pull requests reviewed and closed, 43%`, `37 of the 41`, the notice naming `main`, `Why the other 55 would not be approved`, `Something needs a person` with `needs_human` and `34`, a link `#482` to `/ui/reviews/<run>`, and `Reverted by #436`. In the page it comes after the headline section and before the card `At each threshold`.
  - `with approval on the card says Approved, Audit sample and Reverted`, with the badge `On, strict, 5% audit` and `None needed one.`
  - `with no card nothing of it shows`: a quality without `approval` has no heading `Automatic approval`.
  - `below twenty the card says the numbers are too few, and still shows them`.
  - `a rule that could not be read is said with its code` (Review Focus 2): `rule { state: 'unreadable', code: 'github_403', branch: 'main' }` shows `github_403`.
  - `only an admin sees Export decisions, and it saves the window shown`: with `NOW` and the 30-day window, pressing it calls `api.decisions('acme/shop', { from: '2026-01-31', to: '2026-03-01' })`, then `saveFile` with the answered name and file; with **Since install** it passes `null`; a viewer and a guest have no such button.
  - `a refused export says why`: 422, 503 and 500 each show their sentence, and the button is enabled again.
- [ ] **Step 2: Write the other failing tests.** `ui/src/api.test.ts`: `decisions` sends the path and query above with no CSRF header, answers the file name of the header, and rejects `RequestFailed(422, 'range_too_large')`. `ui/src/app.test.tsx`: the table that must equal `Object.keys(createApi())` gains `['decisions', (api) => api.decisions('acme/shop', null), ['decisions', 'acme/shop', null]]`. `ui/src/words.test.ts`: `approvalCodeWords('needs_human')` is `Something needs a person`, and `approvalCodeWords('some_new_code')` is `some_new_code`.
- [ ] **Step 3: Run** `cd ui && npx vitest run src/pages/repositories.test.tsx src/api.test.ts src/app.test.tsx src/words.test.ts`. Expected: FAIL.
- [ ] **Step 4: Implement.** Reuse the page's `Card`, `Badge`, `LABEL`, `BIG`, `LINE`, `CARD` and `CARD_TITLE`; the card must hold its shape at phone width (the three numbers and the two lists wrap).
- [ ] **Step 5: Run** `cd ui && npm test && npm run typecheck && npm run lint && npm run build`. Expected: PASS.
- [ ] **Step 6: Commit** `feat(ui): the automatic approval card on the Repositories page, with its export`.

### Task 13: The documents

**Files:**
- Modify: `docs/guide/automatic-approval.md`, `docs/guide/the-ui.md`, `docs/guide/configuration.md`, `README.md`

- [ ] **Step 1: `docs/guide/automatic-approval.md`.**
  - The opening: after "Automatic approval is off unless you switch it on for a repository.", one sentence that it can run in shadow first, linking `#shadow`.
  - "Switch it on": the key's three values; the `autoApprove` row says `true` posts, `shadow` decides and records and posts no approval.
  - A new section `## Shadow`, after "Turn it on", with:
    - a YAML example that starts `repositories:` and writes `autoApprove: shadow` (`src/config/load.test.ts` parses every such block of this page);
    - what it decides (conditions 1 to 9) and what it leaves out (the base branch's rule is read and stored as `on`, `off` or the failed read's code, and does not decide; no audit draw);
    - that nothing on GitHub differs from approval off: no approval, no paragraph, no check, no label, no withdrawal;
    - that a push that tells nothing new and the settling of threads behave as with approval off, so shadow can count slightly fewer would-be approvals than real approval would post;
    - what it reads and costs, and that no `feature_off` is raised at start for a repository that is only in shadow;
    - where to see it (the Repositories card, a review's page), and the limits of the numbers: 4.4's last paragraph, and one more, that labels attach a comment to a run and not to a time, so a comment made at a head no run scored lands on the pull request's last run, and "commented, nothing changed" can include a comment made before the counted review;
    - how to go from shadow to on: the branch rule, the required review, `Administration` read, the card's notice gone, then `autoApprove: true`;
    - that a switch from on to shadow or off leaves standing approvals to the withdrawal rules.
  - A new section `## Export the decisions`: the columns table of 4.7 with this plan's cell rules, `not_computed`, the bounds (2,000 pull requests, groups of 300 in the measure's place, one export at a time), the admin's download, and the command with its example `docker compose exec -T app npm run --silent decisions -- --config /config/config.yml --repo acme/shop --from 2026-11-01 --to 2026-11-30 > decisions.csv`, with one sentence saying why `--silent` is there: without it npm writes its own lines to standard output before the file. The table says of `person_commented` that it is `yes` only when the pull request was not stepped in, and of `person_stepped_in` that a review asking for changes can make it `yes` where the labels were not built.
  - "Dry run": nothing is decided, shadow or not.
  - "Alerts and log lines": the `review` line's `shadow` key, the line `decisions_export` (`way`, `repo`, `rows`), and that `feature_off` is not raised for shadow.
  - "What is recorded": the six columns, and a query that lists a pull request's shadow decisions.
  - "What it costs": a shadow decision's reads.
- [ ] **Step 2: `docs/guide/the-ui.md`.**
  - Overview: the row's `Shadow, strict`.
  - One review, "Why it approved or not": the two decisions, their place before `No approval decided`, and that their sentence is built from what was stored. "Side cards": the Approval record's line.
  - Repositories, "What it shows": the card (its numbers in each mode, the two lists, the notice, the too-few line, the other-mode line, the admin's export), and why its Reverted can differ from Outside signals (a share of the card's own approved pull requests, against reverts merged in the window wherever their target closed). "Bounds and caching": the approval mode is part of what is cached, and an export takes the measure's place a group at a time.
  - Settings: Off, Shadow, On. "Who sees what": only admins export, and the file holds no login, title, branch, path or message.
  - Migrations: the row `0019_approval_shadow` with its six columns and the index. The log: `decisions_export`, and `decisions` among `ui_failed`'s routes.
  - API reference: the row `GET /api/repositories/<owner>/<name>/decisions.csv?from=&to=` (Admin; `text/csv`; 422 `range_too_large`; 503 `busy` while another export runs). Error codes: `range_too_large` under 422.
- [ ] **Step 3: `docs/guide/configuration.md` and `README.md`.** In `configuration.md`, the sentence on what is checked at the next start says it is for approval switched **on**. In `README.md`, after the Automatic approval bullet's first sentence: `It can run in shadow first: it decides and records what it would do, and posts no approval.`
- [ ] **Step 4: Check.** `grep -n -i "not tried\|untried\|early development" docs/guide/*.md README.md` prints nothing new; every new anchor resolves (`grep -n "#shadow\|#export-the-decisions" docs/guide/*.md`).
- [ ] **Step 5: Run** `npm test` (the guide check and the guide's YAML examples). Expected: PASS.
- [ ] **Step 6: Commit** `docs(guide): approval in shadow, its card and the decisions export`.

### Task 14: The run under Docker, and the three screens in a browser

Made by the controller after the last fix, on the final code, as the plans before: in a network with no way out, with secrets made for the run and thrown away, the stub of GitHub with its CA, the model stub, Playwright's Chromium in the app's network namespace, and `psql`. Nothing of it is committed but the screenshots the pull request shows.

- [ ] **Step 1: All checks.** `npm test`, `npm run typecheck`, `npm run lint`, and `cd ui && npm test && npm run typecheck && npm run lint && npm run build`. All pass; record the two test counts.
- [ ] **Step 2: The previous release first.** `dev` before this branch starts on an empty database and is given, by statements, a pull request with a real approval and one with a comment, then stops. This branch starts on it: the ledger gains `0019_approval_shadow`, both stored runs read null in the six columns, and the review page of the old approval still shows its paragraph. The previous release, started again, refuses (`unknown_migration_applied`).
- [ ] **Step 3: Shadow against the stubs, out of dry run.** `acme/shop` written `autoApprove: shadow`, `acme/web` with approval off, the same approvable pull request on each.
  - The two reviews the stub received are equal byte for byte but for the repository's name; neither is an approval nor ends with an approval paragraph.
  - The stub got no dismissal, no check run and no label for either.
  - For `acme/shop` alone it got the thread read and the rule read.
  - The stored run of `acme/shop` has `shadow_code = 'approved'`, `shadow_rule = 'off'` (the stub's branch has no dismissal rule), `approved = false`, `approval_code` null, and `service_version` equal to `package.json`'s. Its `review` line has `shadow` and neither `approved` nor `approval`.
  - With the stub's app lacking `Administration` read and the rule read answering 403: the start raises no `feature_off` for approval, and the next shadow review stores `shadow_rule = 'github_403'`.
- [ ] **Step 4: On, then back.** In Settings an admin sets `acme/shop` to **On**, the stub's branch given the dismissal rule: the next review reaches the stub as an approval, its row has `approved` and the three `decided_` values. Set back to **Shadow**: a push is reviewed as a comment, the standing approval is dismissed by the withdraw job, and the new row has a shadow code and no real one.
- [ ] **Step 5: History by statements.** About 60 closed pull requests of `acme/shop` in the window with shadow decisions, written by a script made for the run with every name and text invented: would-be approvals, people's inline comments at earlier heads and at the last head, a review asking for changes, a merged revert, the other codes, and a few real decisions. The card's numbers equal a hand count from the rows written.
- [ ] **Step 6: A browser, each screen in light and in dark**, with a screenshot of each for the pull request:
  - **Repositories**, in shadow: the card with its numbers, the notice, both lists, the foot. Then with `acme/shop` set to On: the badge and the three numbers of that mode. The card holds its shape at 390 pixels wide.
  - **One review**: a would-be approval (the info banner, `Shadow: would approve` in the Approval record) and a would-not (the muted banner with its code and sentence).
  - **Settings**: the choice of Off, Shadow and On, its rows and its Shadow text; and the Overview's row reading `Shadow, strict`.
  - An admin presses **Export decisions (CSV)**: a file arrives under its name, and its text equals, byte for byte from its first one, what `docker compose exec -T app npm run --silent decisions -- --config /config/config.yml --repo acme/shop --from <from> --to <to>` writes to standard output for the same range. It holds a `not_computed` for an open pull request and no login, title, branch or path.
  - A viewer sees no export button, and the route answers the viewer's session 403 `forbidden`.
  - The console shows no violation of the content security policy, the download included.
- [ ] **Step 7: The export's size.** With 2,001 pull requests with a decision written by statements, the route answers 422 `range_too_large`; with 2,000, the file arrives. Record its time, the longest statement from Postgres's log (`log_min_duration_statement = 0`; each under the pool's 15 seconds), the time of one review through the stubs made meanwhile, and how long a Repositories measure asked for during the export waited behind it (the time from its first `computing` answer to `ready`). Stop the service during a second export: it ends at its next statement, the request is answered 503 `busy`, and the stop does not wait for the file.
- [ ] **Step 8: Throughout.** Every log line is one JSON object; no new line holds a login, a branch, a path or a message; everything the run made (containers, volumes, the run's images, its files) is removed.

### After the tasks

- [ ] A whole-branch review by a fresh reviewer; fix what it finds, and run Task 14's step 1 again.
- [ ] Merge `origin/dev` in if it moved. Push `feat/approval-shadow` and open the pull request to `dev`, titled `feat(approval): shadow mode, its numbers and the decisions export`, with the screenshots, and leave it open.
