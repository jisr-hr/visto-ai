# Approval Authors Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An optional list of accounts and teams, `score.autoApproveAuthors`. When the list is written, automatic approval approves only pull requests opened by a listed account or by an active member of a listed team.

**Architecture:** One new condition in the decision at publish (`decide` in `src/shell/publish.ts`). It runs right after the draft and fork check and before the threads are read. Accounts are compared without regard to case. Teams are read with the gate's existing `isTeamMember` (GitHub's team membership endpoint, organization `members: read`). The list is a deployment setting: it can be written in `config.yml` and edited in the UI, never in `.visto-ai.yml`. An author that cannot be checked is never approved.

**Tech Stack:** TypeScript on Node 26 (`node --test`), zod, React and vitest for the UI.

**Spec:** this plan's Design section. The owner asked on 2026-12-01: "add an optional configuration that auto approves the PR only in case it was opened by someone in the auto approval teams config, or auto approval account. It can be an array of teams or accounts."

## Design

- **Key.** `autoApproveAuthors` in the `score` block, next to `autoApprove`, under `repositories.defaults.score` or `repositories.overrides.<owner/name>.score`. As with the other approval keys, an override that writes it replaces the default's list whole.
- **Entries.** A team is written `org/team-slug`; anything else is an account login.
  - A team entry matches the regex `^[A-Za-z0-9-]{1,39}/[A-Za-z0-9._-]{1,100}$`, the same as `gate.skipTeam`.
  - An account entry matches `^[A-Za-z0-9_-]{1,39}(\[bot\])?$`. The underscore admits Enterprise Managed User logins (`handle_shortcode`), and the suffix lets `renovate[bot]` be listed.
  - At most 50 entries, of which at most 10 are teams, and none may repeat (the comparison ignores case).
  - One `refine` checks the entries, with the message `must be a login or <org>/<team-slug>`.
- **Empty means no limit.** An absent or empty list leaves approval as it is today: any author may be approved. The list does nothing while `autoApprove` is off.
- **Where it sits.** Under the current numbering it is condition 8, after "It is a normal pull request" (draft, fork). The threads, the base branch rule and the audit draw come after it. A pull request drawn for the audit therefore always has a listed author.
- **How it matches.**
  - Misread input: a list that is no array, an entry that is no string, or an author that is no non-empty string gives `author_unreadable` with `internal_error`, never an admission.
  - The author `ghost`, which `authorOf` reports for a deleted or unreadable user, is never admitted, even when listed, and is never looked up. The result is `author_not_listed`.
  - Accounts first: an account entry equal to the author's login, ignoring case, admits.
  - Then teams, in list order, but only when the author's login is a plain login (`^[A-Za-z0-9_-]{1,39}$`). A bot is never a team member, so no lookup is made for one.
  - A team whose org is not the repository's owner (ignoring case) never matches and is not read. The repository's installation cannot read another organization's teams; the gate's `skipTeam` follows the same rule.
  - The first team that answers `true` admits. A lookup that throws is remembered and the next team is tried.
  - When nothing admits, the result is `author_unreadable` (with the first failed lookup's short code) if any lookup threw; otherwise it is `author_not_listed`.
  - `isTeamMember` answers false on a 404, so a team that does not exist reads as not listed. Only an active membership counts, so a pending one does not. Members of child teams count. The guide says all three.
  - `isTeamMember` in `src/forge/github/checks.ts` accepts a login with an underscore (`^[A-Za-z0-9_-]{1,39}$`). This also lets an Enterprise Managed User use the gate's skip.
- **New codes.** `author_not_listed` and `author_unreadable`, stored in `review_runs.approval_code` like the others (a text column, no migration).
- **Paragraphs.** Each code gets one line of ASCII. Neither names the author.
  - `author_not_listed`: `the account that opened it is not one of the accounts or teams whose pull requests this reviewer may approve.`
  - `author_unreadable`: `the reviewer could not read whether the account that opened it is in a team whose pull requests this reviewer may approve (\`<code>\`).`
- **Permission.** Organization `members: read`. The manifest already asks for it, for the gate's skip team. At start, out of dry run, when some repository has approval on and its merged list names a team, the startup check needs `members:read` for the feature `approval`. Without it, the service logs `feature_off` and keeps running, as it does for the approval's other needs.
- **What is checked.** Only who opened the pull request, as GitHub reports `user.login`. Who pushed each commit is not checked. Changing the list withdraws nothing on its own; the change applies from each pull request's next publication, as a change of `auditShare` does.
- **UI.** In Settings, under Repositories, an approval row: a list field, `Approved authors`, shown with the other approval rows while `autoApprove` is on. The "How it works" text and the closing note mention it. In a repository scope, the help text also says that an empty list there means any author, whatever the defaults list.
- **Comments in code.** Code comments use the design's condition numbers, which differ from the guide's (`rule.ts` says "Conditions 5 (draft) and 7 (fork)"). New comments name the condition ("the author check") and do not renumber existing ones.
- **Cost.** An author who is not listed costs one GitHub request per listed team of the repository's organization at each publication, at most 10.

## Global Constraints

- Node 26; no new dependency.
- Copy is plain English, one idea per sentence. Paragraph text is one line of ASCII. The doc pages follow the voice of `docs/guide/automatic-approval.md`.
- Commits follow conventional commits (`type(scope): subject`). Each commit ends with the co-author line of the model that wrote it.
- Example names in tests and docs are invented (`acme/core`, `octo-lead`), never real accounts from a private run.
- Anything that cannot be read or told is never an approval.

## Review Focus

1. **A login that differs only in case** (`Octo-Lead` listed, `octo-lead` opens): it must be approved. Pinned in Task 2.
2. **A team listed for another organization** (defaults name `acme/core`, the repository is `other/app`): no lookup is made, and the result is `author_not_listed`, not `author_unreadable`. Pinned in Task 2.
3. **The first team lookup fails and the second admits**: approved. If none admits, the code is `author_unreadable` with the first failure's code. Pinned in Task 2.
4. **An override writes an empty list while the defaults name teams**: the override's empty list wins, so there is no limit for that repository. Pinned in Task 1.
5. **A bot author with only teams listed** (`renovate[bot]`): no lookup, `author_not_listed`. Pinned in Task 2.
6. **A misread list or author** (`undefined` list, `''` author, `ghost`): never an admission. Pinned in Task 2.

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
  - `autoApproveAuthors rejects bad entries`: each of these fails to load, with the message `must be a login or <org>/<team-slug>` for the first three: `['acme/']`, `['a b']`, `['/core']`, `['octo-lead', 'OCTO-LEAD']` (a repeat ignoring case), 51 distinct logins, and 11 distinct teams. `['renovate[bot]', 'octo_acme', 'acme/core.team_x']` loads.
  - `approvalTeamsOf`: true for approval on with `['acme/core']`; false for approval on with `['octo-lead']`; false for approval off with `['acme/core']`; true when only an override has approval on and names a team.
- [ ] **Step 2: Run them to see them fail.** Run `node --import ./test/setup.ts --test src/config/load.test.ts`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.**
  - In `schema.ts`, add `autoApproveAuthors` to `approvalFields` as `z.array(z.string()).max(50)`.
    - One `.refine` on each entry tests the Design's two regexes, with the message `must be a login or <org>/<team-slug>`.
    - One `.refine` on the array rejects a repeat ignoring case (`must not repeat an entry`) and more than 10 teams (`must name at most 10 teams`).
    - It is `.optional()`, like its neighbours.
  - In `load.ts`, add `authors` to `ApprovalSettings` with a doc comment and to `APPROVAL_OFF`. Map `autoApproveAuthors` to `authors` in `approvalWritten`. Add `approvalTeamsOf` next to `approvalUseOf`, with the same merge.
  - Add `authors: []` to every typed literal of approval settings that now fails typecheck. Known sites: `src/shell/review-job.test.ts` lines 1862, 2663, 2745, 2996 and 3038, and `src/config/load.test.ts:817`.
- [ ] **Step 4: Write the failing editable test** in `src/config/editable.test.ts`: `isSetting(DEFAULTS, 'score.autoApproveAuthors')` is true, and `shownValues` of a config whose defaults write the list shows it under `settingKey(DEFAULTS, 'score.autoApproveAuthors')`. Follow the existing tests for `score.auditShare`, including the file-path round trip if they have one.
- [ ] **Step 5: Implement.** Add `'score.autoApproveAuthors'` after `'score.auditShare'` in `REPOSITORY_PATHS`, and `['score.autoApproveAuthors', approval.authors]` in `repositoryValues`.
- [ ] **Step 6: Run** `node --import ./test/setup.ts --test src/config/*.test.ts src/shell/settings.test.ts` and `npm run typecheck`. Expected: PASS.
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
  - `a misread list or author is never admitted`: each gives `{ code: 'author_unreadable', detail: 'internal_error' }` with no call. The cases are a list of `undefined`, a list of `'x'`, a list of `[42]`, and an author of `''` or `undefined` with list `['octo-lead']`.
  - `ghost is never admitted`: `['ghost']` with author `ghost` gives `{ code: 'author_not_listed' }`. `['acme/core']` with author `ghost` gives the same, with no call.
- [ ] **Step 2: Run** `node --import ./test/setup.ts --test src/approval/authors.test.ts`. Expected: FAIL (module missing).
- [ ] **Step 3: Implement `authorRefusal`** in `src/approval/authors.ts`, following the Design's "How it matches". Only a resolved `true` admits. Then widen the login regex of `isTeamMember` in `src/forge/github/checks.ts` to `^[A-Za-z0-9_-]{1,39}$`, and add a test to `checks.test.ts`: a login with an underscore is requested, not refused.
- [ ] **Step 4: Run** the same command, and `node --import ./test/setup.ts --test src/forge/github/checks.test.ts`. Expected: PASS.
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

- [ ] **Step 1: Write the failing publish tests** in `src/shell/publish.test.ts`. Use the file's existing harness for a decision that would approve. First add `authors: []` and an `isTeamMember` stub that rejects (`not_used`) to the `ctx()` factory (about line 374), so existing tests keep their meaning.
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
  - In `service.test.ts`, the harness's `lacks` is a fake. Make it also record its fifth argument in an `approvalTeamsCalls` list, as it does `approvalCalls`. Then extend the table test `the app is asked what it lacks for approval when a repository has it on` (about line 2210). The test asserts `approvalTeamsCalls` is `[true]` for approval on with `autoApproveAuthors: [acme/core]`. It is `[false]` for approval on with `[octo-lead]`, and `[false]` for approval off with `[acme/core]`.
- [ ] **Step 8: Implement.** Add the `approvalTeams` parameter. In the `!dryRun && approval === true` branch, add `if (approvalTeams === true) need('approval', 'members', 'read');`. Pass `approvalTeamsOf(config)` from `service.ts`.
- [ ] **Step 9: Run** `npm test`, `npm run typecheck` and `npm run lint`. Expected: all pass.
- [ ] **Step 10: Commit.** `feat(approval): approve only listed authors when the list is written`

### Task 4: The UI row

**Files:**
- Modify: `ui/src/pages/settings-parts.tsx` (`LABELS`), `ui/src/pages/settings-repositories.tsx`
- Test: `ui/src/pages/settings-repositories.test.tsx`

**Interfaces:**
- Consumes: the editable path `score.autoApproveAuthors` (Task 1).

- [ ] **Step 1: Write the failing test** following the file's tests for `score.auditShare`.
  - First add `'score.autoApproveAuthors': byDefault([])` to the `DEFAULTS` map at the top of the file (about lines 17 to 35).
  - With `score.autoApprove` true, a list field labelled `Approved authors` is shown. Adding `acme/core` to it sends `score.autoApproveAuthors: ['acme/core']` on save.
  - With `autoApprove` false, the field is not shown.
- [ ] **Step 2: Run** `cd ui && npx vitest run src/pages/settings-repositories.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - Add `'score.autoApproveAuthors': 'Approved authors'` to `LABELS`.
  - In the approval block, after the audit row, add a `Row` with `path="score.autoApproveAuthors"` and `id="r-authors"` that holds a `List`, like the `ignoredAuthors` row. Its help text: `Only pull requests opened by these accounts, or by members of these teams (org/team), are approved. Leave it empty to approve any author.` In a repository scope, it adds: ` Empty here means any author, whatever the defaults list.`
  - In the "How it works" text, after "from a fork", add: `, its author is listed when a list of approved authors is written,`. Add the same to the closing note.
- [ ] **Step 4: Run** `cd ui && npx vitest run && npm run typecheck && npm run lint`. Expected: PASS.
- [ ] **Step 5: Commit.** `feat(ui): edit the authors automatic approval may approve`

### Task 5: Documents

**Files:**
- Modify: `docs/guide/automatic-approval.md`, `docs/guide/configuration.md`, `config.example.yml`

- [ ] **Step 1: `automatic-approval.md`.**
  - Insert the new condition 8, **Its author is listed**, after "It is a normal pull request", and renumber the conditions after it. Fix every sentence that cites condition numbers: "conditions 1 to 7", "condition 8", "condition 9".
  - Add both codes to the reasons table, and both sentences to the list of paragraphs (about lines 172 to 188).
  - Update the promise on the order of GitHub reads (about line 29): the team reads come before the threads.
  - Add the team requests to the "GitHub reads" bullet (about line 430): up to one per listed team of the repository's organization.
  - Add the `members` permission to "You need four things" (about line 55), as needed only when a team is listed, and add `members:read` to the `feature_off` row (about line 389).
  - Add `autoApproveAuthors` to the key table, with an example in the YAML block.
  - Add a short section, **Limit approval to some authors**. It covers the entry forms, the limits (50 entries, 10 teams), and that empty means no limit, including that an override's empty list lifts the defaults' limit. It also covers the other-organization rule, the bot rule, `ghost`, a team that does not exist, pending and child-team memberships, the `members` read permission and its startup check, and that only who opened the pull request is checked, not who pushed.
  - Say in the opening that on a public repository a stranger's pull request comes from a fork and is never approved; the list narrows approval among people who can push.
- [ ] **Step 2: Other guide pages.** In `configuration.md`, add the key wherever the other approval keys are listed. In `docs/guide/leave-dry-run.md` (about line 245), add `members` read where approval's permissions are listed, as needed when a team is listed.
- [ ] **Step 3: `config.example.yml`.** Tests uncomment the `# score:` block (about line 196) and expect default values. Inside it, write `#   autoApproveAuthors: []`. In the comment lines above the block, say what it does, with the example `[octo-lead, acme/core]`. Then run `node --import ./test/setup.ts --test src/config/load.test.ts`; expected: PASS.
- [ ] **Step 4: Check.** Run `grep -n "condition [0-9]\|conditions [0-9]" docs/guide/*.md`; every citation must name the right condition after renumbering.
- [ ] **Step 5: Commit.** `docs: approving only listed authors`

### Finish

- [ ] Run `npm test`, `npm run typecheck`, `npm run lint`, and `cd ui && npx vitest run && npm run typecheck && npm run lint && npm run build`. All must pass. Record the test count.
- [ ] Have the whole branch reviewed by a fresh reviewer.
- [ ] Merge `origin/dev` in if it moved. Open the pull request to `dev` with the title `feat(approval): approve only listed authors`.
