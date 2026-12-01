# Approval Authors Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An optional list of accounts and teams, `score.autoApproveAuthors`. When the list is written, automatic approval approves only pull requests opened by a listed account or by an active member of a listed team.

**Architecture:** One new condition in the decision at publish (`decide` in `src/shell/publish.ts`). It runs right after the draft and fork check and before the threads are read. Accounts are compared without regard to case. Teams are read with the gate's existing `isTeamMember` (GitHub's team membership endpoint, organization `members: read`). The list is a deployment setting: it can be written in `config.yml` and edited in the UI, never in `.visto-ai.yml`. An author that cannot be checked is never approved.

**Tech Stack:** TypeScript on Node 26 (`node --test`), zod, React and vitest for the UI.

**Spec:** this plan's Design section. The owner asked on 2026-12-01: "add an optional configuration that auto approves the PR only in case it was opened by someone in the auto approval teams config, or auto approval account. It can be an array of teams or accounts."

## Design

- **Key.** `autoApproveAuthors` in the `score` block, next to `autoApprove`, under `repositories.defaults.score` or `repositories.overrides.<owner/name>.score`. As with the other approval keys, an override that writes it replaces the default's list whole.
- **Entries.** A team is written `org/team-slug`; anything else is an account login. A team entry matches the regex `^[A-Za-z0-9-]{1,39}/[A-Za-z0-9._-]{1,100}$`, the same as `gate.skipTeam`. An account entry matches `^[A-Za-z0-9-]{1,39}(\[bot\])?$`, so `renovate[bot]` can be listed. At most 50 entries, and none may repeat (the comparison ignores case).
- **Empty means no limit.** An absent or empty list leaves approval as it is today: any author may be approved. The list does nothing while `autoApprove` is off.
- **Where it sits.** Under the current numbering it is condition 8, after "It is a normal pull request" (draft, fork). The threads, the base branch rule and the audit draw come after it. A pull request drawn for the audit therefore always has a listed author.
- **How it matches.**
  - Accounts first: an account entry equal to the author's login, ignoring case, admits.
  - Then teams, in list order, but only when the author's login is a plain login (`^[A-Za-z0-9-]{1,39}$`); a bot is never a team member, so no lookup is made for one.
  - A team whose org is not the repository's owner (ignoring case) never matches and is not read. The repository's installation cannot read another organization's teams; the gate's `skipTeam` follows the same rule.
  - The first team that answers `true` admits. A lookup that throws is remembered and the next team is tried.
  - When nothing admits, the result is `author_unreadable` (with the first failed lookup's short code) if any lookup threw; otherwise it is `author_not_listed`.
- **New codes.** `author_not_listed` and `author_unreadable`, stored in `review_runs.approval_code` like the others (a text column, no migration).
- **Paragraphs.** Each code gets one line of ASCII. Neither names the author.
  - `author_not_listed`: `the account that opened it is not one of the accounts or teams whose pull requests this reviewer may approve.`
  - `author_unreadable`: `the reviewer could not read whether the account that opened it is in a team whose pull requests this reviewer may approve (\`<code>\`).`
- **Permission.** Organization `members: read`. The manifest already asks for it, for the gate's skip team. At start, out of dry run, when some repository has approval on and its merged list names a team, the startup check needs `members:read` for the feature `approval`. Without it, the service logs `feature_off` and keeps running, as it does for the approval's other needs.
- **What is checked.** Only who opened the pull request, as GitHub reports `user.login`. Who pushed each commit is not checked. Changing the list withdraws nothing on its own; the change applies from each pull request's next publication, as a change of `auditShare` does.
- **UI.** In Settings, under Repositories, an approval row: a list field, `Approved authors`, shown with the other approval rows while `autoApprove` is on. The "How it works" text and the closing note mention it.

## Global Constraints

- Node 26; no new dependency.
- Copy is plain English, one idea per sentence. Paragraph text is one line of ASCII. The doc pages follow the voice of `docs/guide/automatic-approval.md`.
- Commits follow conventional commits (`type(scope): subject`); every commit ends with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Example names in tests and docs are invented (`acme/core`, `octo-lead`), never real accounts from a private run.
- Anything that cannot be read or told is never an approval.

## Review Focus

1. **A login that differs only in case** (`Octo-Lead` listed, `octo-lead` opens): it must be approved. Pinned in Task 2.
2. **A team listed for another organization** (defaults name `acme/core`, the repository is `other/app`): no lookup is made, and the result is `author_not_listed`, not `author_unreadable`. Pinned in Task 2.
3. **The first team lookup fails and the second admits**: approved. If none admits, the code is `author_unreadable` with the first failure's code. Pinned in Task 2.
4. **An override writes an empty list while the defaults name teams**: the override's empty list wins, so there is no limit for that repository. Pinned in Task 1.
5. **A bot author with only teams listed** (`renovate[bot]`): no lookup, `author_not_listed`. Pinned in Task 2.

---

### Task 1: The setting

**Files:**
- Modify: `src/config/schema.ts` (`approvalFields`)
- Modify: `src/config/load.ts` (`ApprovalSettings`, `APPROVAL_OFF`, `ApprovalKeys`, `approvalWritten`; new `approvalTeamsOf`)
- Modify: `src/config/editable.ts` (`REPOSITORY_PATHS`, `repositoryValues`)
- Test: `src/config/load.test.ts`, `src/config/editable.test.ts`

**Interfaces:**
- Produces: `ApprovalSettings.authors: string[]` (as written, case kept); `APPROVAL_OFF.authors = []`; `approvalTeamsOf(config: DeploymentConfig): boolean`, true when some merged settings (defaults, or an override once merged) have approval enabled and at least one `authors` entry with a `/`; the editable path `score.autoApproveAuthors`.

- [ ] **Step 1: Write the failing tests** in `src/config/load.test.ts`:
  - `autoApproveAuthors is read into approval.authors`: defaults `score: { autoApprove: true, autoApproveAuthors: ['octo-lead', 'acme/core'] }` gives `repoSettingsFor(c, 'acme/shop').approval.authors` deep-equal to `['octo-lead', 'acme/core']`.
  - `an override's empty list replaces the default's`: defaults list `['acme/core']`, override `acme/shop` writes `[]`, so `authors` is `[]` for `acme/shop` and `['acme/core']` for `acme/web`.
  - `approval off has no authors`: `APPROVAL_OFF.authors` deep-equals `[]`.
  - `autoApproveAuthors rejects bad entries`: each of `['acme/']`, `['a b']`, `['/core']`, `['octo-lead', 'OCTO-LEAD']` (repeat ignoring case), and 51 distinct logins fails to load. `['renovate[bot]', 'acme/core.team_x']` loads.
  - `approvalTeamsOf`: true for approval on with `['acme/core']`; false for approval on with `['octo-lead']`; false for approval off with `['acme/core']`; true when only an override has approval on and names a team.
- [ ] **Step 2: Run them to see them fail.** Run `node --import ./test/setup.ts --test src/config/load.test.ts`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.**
  - In `schema.ts`, add `autoApproveAuthors` to `approvalFields`: `z.array(z.union([teamEntry, loginEntry])).max(50)`, using the Design's two regexes, plus a `.refine` that rejects a repeat ignoring case (message `must not repeat an entry`). It is `.optional()`, like its neighbours.
  - In `load.ts`, add `authors` to `ApprovalSettings` with a doc comment and to `APPROVAL_OFF`. Map `autoApproveAuthors` to `authors` in `approvalWritten`. Add `approvalTeamsOf` next to `approvalUseOf`, with the same merge.
  - Fix any existing deep-equal on `APPROVAL_OFF`-shaped objects that now lacks `authors`.
- [ ] **Step 4: Write the failing editable test** in `src/config/editable.test.ts`: `isSetting(DEFAULTS, 'score.autoApproveAuthors')` is true, and `shownValues` of a config whose defaults write the list shows it under `settingKey(DEFAULTS, 'score.autoApproveAuthors')`. Follow the existing tests for `score.auditShare`, including the file-path round trip if they have one.
- [ ] **Step 5: Implement.** Add `'score.autoApproveAuthors'` after `'score.auditShare'` in `REPOSITORY_PATHS`, and `['score.autoApproveAuthors', approval.authors]` in `repositoryValues`.
- [ ] **Step 6: Run** `node --import ./test/setup.ts --test src/config/*.test.ts src/shell/settings.test.ts`. Expected: PASS.
- [ ] **Step 7: Commit.** `feat(config): optional list of authors automatic approval may approve`

### Task 2: The author check

**Files:**
- Create: `src/approval/authors.ts`, `src/approval/authors.test.ts`
- Modify: `src/approval/rule.ts` (`ApprovalCode`), `src/approval/text.ts` (`REASONS`)
- Test: `src/approval/text.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export type AuthorRefusal = { code: 'author_not_listed' } | { code: 'author_unreadable'; detail: string };
  /** null when the list is empty or admits the author. Never rejects. */
  export function authorRefusal(
    list: readonly string[], author: string, owner: string,
    isTeamMember: (team: string, login: string) => Promise<boolean>,
  ): Promise<AuthorRefusal | null>;
  ```
  `ApprovalCode` gains `'author_not_listed' | 'author_unreadable'`.
- Consumes: `codeOf` from `src/shell/codes.ts` for `detail`.

- [ ] **Step 1: Write the failing tests** in `src/approval/authors.test.ts`. A stub `isTeamMember` records its calls and answers from a map; a value `Error('github_403')` makes it reject.
  - `an empty list admits anyone`: `[]` gives `null` with no call.
  - `a listed account admits, ignoring case`: `['Octo-Lead']`, author `octo-lead`, gives `null` with no call.
  - `an account not listed`: `['octo-lead']`, author `octo-dev`, gives `{ code: 'author_not_listed' }`.
  - `a team member is admitted`: `['acme/core']`, owner `acme`, the stub says true, gives `null`. The one call is `('acme/core', 'octo-dev')`.
  - `accounts are checked before teams`: `['acme/core', 'octo-dev']`, author `octo-dev`, gives `null` with no call.
  - `a team of another organization is not read`: `['acme/core']`, owner `other`, gives `{ code: 'author_not_listed' }` with no call. Owner `ACME` with team `acme/core` is read.
  - `a failed lookup, then a team that admits`: `['acme/a', 'acme/b']`, `a` rejects and `b` is true, gives `null`.
  - `a failed lookup and no admission`: `['acme/a', 'acme/b']`, `a` rejects with `github_403` and `b` is false, gives `{ code: 'author_unreadable', detail: 'github_403' }`.
  - `a bot is never looked up`: `['acme/core']`, author `renovate[bot]`, gives `{ code: 'author_not_listed' }` with no call. With `['renovate[bot]']` it gives `null`.
  - `a lookup that returns a non-boolean is not membership`: the stub resolves `'yes'`, giving `{ code: 'author_not_listed' }`.
- [ ] **Step 2: Run** `node --import ./test/setup.ts --test src/approval/authors.test.ts`. Expected: FAIL (module missing).
- [ ] **Step 3: Implement `authorRefusal`** in `src/approval/authors.ts`, following the Design's "How it matches". Only a resolved `true` admits.
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Write the failing text tests** in `src/approval/text.test.ts`:
  - `approvalParagraph('author_not_listed', meta)` equals `**Not approved automatically:** the account that opened it is not one of the accounts or teams whose pull requests this reviewer may approve.`
  - `approvalParagraph('author_unreadable', { ...meta, code: 'github_403' })` ends with `` (`github_403`). ``
  - Both are one line of ASCII; reuse the file's existing check if it has one.
- [ ] **Step 6: Implement.** Add both codes to `ApprovalCode` and both entries to `REASONS`, with the Design's wording. `author_unreadable` uses `shown(m.code)`, as `threads_unreadable` does.
- [ ] **Step 7: Run** `node --import ./test/setup.ts --test src/approval/*.test.ts`. Expected: PASS.
- [ ] **Step 8: Commit.** `feat(approval): check who opened the pull request against the authors list`

### Task 3: Into the decision, and the startup check

**Files:**
- Modify: `src/shell/publish.ts` (`ApprovalContext`, `decide`)
- Modify: `src/shell/review-job.ts` (`ReviewJobDeps`, `approvalContext`)
- Modify: `src/service.ts` (the review job's deps; the `lacks` call)
- Modify: `src/forge/types.ts` (`AppIdentity.lacks`), `src/forge/github/app-info.ts` (`missingFor`, `createAppInfo`)
- Test: `src/shell/publish.test.ts`, `src/shell/review-job.test.ts`, `src/forge/github/app-info.test.ts`, `src/service.test.ts`

**Interfaces:**
- Consumes: `authorRefusal` (Task 2); `ApprovalSettings.authors` and `approvalTeamsOf` (Task 1).
- Produces:
  - `ApprovalContext` gains `authors: readonly string[]` and `isTeamMember: (team: string, login: string) => Promise<boolean>`, with the installation already bound.
  - `ReviewJobDeps` gains `isTeamMember?: (installation: string, team: string, login: string) => Promise<boolean>`. When it is absent, every lookup rejects with `internal_error`.
  - `missingFor(info, dryRun, gate?, approval?, uiTeam?, approvalTeams?)` and `lacks(dryRun, gate?, approval?, uiTeam?, approvalTeams?)`.

- [ ] **Step 1: Write the failing publish tests** in `src/shell/publish.test.ts`. Use the file's existing harness for a decision that would approve.
  - `an author not on the list is not approved`: authors `['octo-lead']`, author `octo-dev`. The review is posted as a comment ending with the `author_not_listed` paragraph, and `outcome.approval.code` is `'author_not_listed'`. Threads are never listed, and neither `staleApprovals` nor `drawn` is called.
  - `a listed author goes on to the next conditions`: authors `['octo-dev']` gives `approved`.
  - `a draft is refused before the author is checked`: a draft with authors `['acme/core']` gives `draft`, and `isTeamMember` is never called.
  - `a failed team read is never an approval`: `isTeamMember` rejects `github_403` and gives `author_unreadable`, with `github_403` in the paragraph.
- [ ] **Step 2: Run** `node --import ./test/setup.ts --test src/shell/publish.test.ts`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.** In `decide`, right after `liveRefusal`: call `authorRefusal(ctx.authors, info.author, ref.owner, ctx.isTeamMember)`. A refusal returns `{ code, detail }`. Update the doc comment's list of reads.
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Write the failing review-job test** in `src/shell/review-job.test.ts`. With approval on, authors `['acme/core']`, and a `deps.isTeamMember` stub that records its arguments and answers true, the publication is approved and the stub got `(installation, 'acme/core', author)`. Without `deps.isTeamMember`, the run's stored `approval_code` is `author_unreadable`.
- [ ] **Step 6: Implement.** In `approvalContext`, add `authors: approval.authors` and `isTeamMember: (team, login) => deps.isTeamMember === undefined ? Promise.reject(new Error('internal_error')) : deps.isTeamMember(installation, team, login)`. In `service.ts`, give the review job `isTeamMember` from `gateForge(config.dryRun, deps.checks, deps.writer).checks.isTeamMember`, bound to its checks object.
- [ ] **Step 7: Write the failing startup tests.**
  - In `app-info.test.ts`, for `missingFor`: with `dryRun` false, approval true, `approvalTeams` true and no `members` permission, the result includes `{ feature: 'approval', missing: 'members:read' }`. It is absent when `approvalTeams` is false, when approval is false, and when `dryRun` is true.
  - In `service.test.ts`, following the existing `feature_off` test for approval: a config with approval on and `autoApproveAuthors: ['acme/core']`, and an app without `members`, logs `feature_off` with feature `approval` and missing `members:read`.
- [ ] **Step 8: Implement.** Add the `approvalTeams` parameter. In the `!dryRun && approval === true` branch, add `if (approvalTeams === true) need('approval', 'members', 'read');`. Pass `approvalTeamsOf(config)` from `service.ts`.
- [ ] **Step 9: Run** `npm test`, `npm run typecheck` and `npm run lint`. Expected: all pass.
- [ ] **Step 10: Commit.** `feat(approval): approve only listed authors when the list is written`

### Task 4: The UI row

**Files:**
- Modify: `ui/src/pages/settings-parts.tsx` (`LABELS`), `ui/src/pages/settings-repositories.tsx`
- Test: `ui/src/pages/settings-repositories.test.tsx`

**Interfaces:**
- Consumes: the editable path `score.autoApproveAuthors` (Task 1).

- [ ] **Step 1: Write the failing test** following the file's tests for `score.auditShare`. With `score.autoApprove` true, a list field labelled `Approved authors` is shown. Adding `acme/core` to it sends `score.autoApproveAuthors: ['acme/core']` on save. With `autoApprove` false, the field is not shown.
- [ ] **Step 2: Run** `cd ui && npx vitest run src/pages/settings-repositories.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - Add `'score.autoApproveAuthors': 'Approved authors'` to `LABELS`.
  - In the approval block, after the audit row, add a `Row` with `path="score.autoApproveAuthors"` and `id="r-authors"` that holds a `List`, like the `ignoredAuthors` row. Its help text: `Only pull requests opened by these accounts, or by members of these teams (org/team), are approved. Leave it empty to approve any author.`
  - In the "How it works" text, after "from a fork", add: `, its author is listed when a list of approved authors is written,`. Add the same to the closing note.
- [ ] **Step 4: Run** `cd ui && npx vitest run && npm run typecheck && npm run lint`. Expected: PASS.
- [ ] **Step 5: Commit.** `feat(ui): edit the authors automatic approval may approve`

### Task 5: Documents

**Files:**
- Modify: `docs/guide/automatic-approval.md`, `docs/guide/configuration.md`, `config.example.yml`

- [ ] **Step 1: `automatic-approval.md`.**
  - Insert the new condition 8, **Its author is listed**, after "It is a normal pull request", and renumber the conditions after it. Fix every sentence that cites condition numbers: "conditions 1 to 7", "condition 8", "condition 9".
  - Add both codes to the reasons table.
  - Add `autoApproveAuthors` to the key table, with an example in the YAML block.
  - Add a short section, **Limit approval to some authors**, covering the entry forms, empty meaning no limit, the other-organization rule, the bot rule, the `members` read permission and its startup check, and that only who opened the pull request is checked, not who pushed.
  - Say in the opening that on a public repository a stranger's pull request comes from a fork and is never approved; the list narrows approval among people who can push.
- [ ] **Step 2: `configuration.md`.** Add the key wherever the other approval keys are listed.
- [ ] **Step 3: `config.example.yml`.** Add a commented `# autoApproveAuthors: [octo-lead, acme/core]` line next to the commented `autoApprove`, with one comment line saying what it does.
- [ ] **Step 4: Check.** Run `grep -n "condition [0-9]\|conditions [0-9]" docs/guide/*.md`; every citation must name the right condition after renumbering.
- [ ] **Step 5: Commit.** `docs: approving only listed authors`

### Finish

- [ ] Run `npm test`, `npm run typecheck`, `npm run lint`, and `cd ui && npx vitest run && npm run typecheck && npm run lint && npm run build`. All must pass. Record the test count.
- [ ] Have the whole branch reviewed by a fresh reviewer.
- [ ] Merge `origin/dev` in if it moved. Open the pull request to `dev` with the title `feat(approval): approve only listed authors`.
