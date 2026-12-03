# Approval in shadow mode, its numbers and the decisions export: design

Status: direction approved by the owner in conversation on 2026-12-03, mockups included (`2026-12-03-approval-shadow-mockups.html`, beside this file). It builds on `dev` as of `138d38f`. The calls marked "the writer's" were not put to him one by one; section 5 lists them. A builder's read of this design (2026-12-03) checked its claims against the code and left six questions; five are settled in the text as the writer's calls (section 5, calls 11 to 15) and one, which review of a pull request counts, was put to the owner, who chose the first (O-S-7).

## 1. What it is for

Today a repository's automatic approval is off or on. Off, nothing is decided. On, real approvals are posted. The only other state is the whole service's dry run, where "nothing is decided, nothing is drawn" (`docs/guide/automatic-approval.md`, Dry run). So a team cannot watch what approval would do on its own pull requests before trusting it.

A survey of the field (2026-12-03) found that risk-gated approval is now common, that every product with it has a silent trial mode, and that none publishes how often its approval is wrong. Visto AI already stores what is needed to show that for one repository. This change adds the trial mode, the numbers, and a file of every decision that a person can take away.

## 2. What the owner decided

From the conversation of 2026-12-03:

- **O-S-1.** A shadow mode for approval: reviews post as they do today, the approval decision is made and recorded, and no approval is posted.
- **O-S-2.** The screen he needs before switching a repository to real approval: how many pull requests it would have approved, and how many of those a person then commented on, asked changes on, or reverted.
- **O-S-3.** In shadow the pull request on GitHub says nothing about approval. The would-be decision shows only in the UI.
- **O-S-4.** The export: one row per approval decision, real or shadow, as CSV, for one repository and a date range, downloaded by an admin in the UI and also available from a command. It is shaped for no particular standard.
- **O-S-5.** A formatted pack for auditors is a paid feature for a separate repository, built later. Nothing of it is designed here.
- **O-S-6.** The mockups as shown: the card on the Repositories page in shadow and with approval on, and the review page's banner and Approval record line.
- **O-S-7.** A pull request is counted by its **first** would-be approval ("Yes, the first"), and what a person did counts from that review on.

## 3. Goals, non-goals, anti-goals

- **Goals.** A repository can be set to shadow. In shadow every published review carries a would-be approval decision that the UI shows. The Repositories page shows, per repository and window, how many pull requests would have been approved and what people did on those. An admin can download the decisions of a repository and date range as CSV.
- **Non-goals.** A verdict that a repository is "ready" for real approval: the card shows numbers only. An alert or a notice about shadow results. A label or command that forces a person onto one pull request. Any formatted or standard-specific evidence pack (O-S-5). Publishing error rates for the project as a whole. Any change to the score, the findings or the review contract.
- **Anti-goals.** Anything on GitHub that differs between shadow and off: no approval, no paragraph, no check, no label, no withdrawal. A shadow decision that an existing reader takes for a real one (the gate, withdrawal, the "nothing new" rule, the audit numbers). A repository file or a pull request being able to set the mode. A login, a title, a path or any free text in the export.

## 4. The design

### 4.1 The setting

`score.autoApprove` takes three values: `false` (as today), `true` (as today) and `shadow`. It stays where it is: `repositories.defaults.score` and `repositories.overrides.<owner/name>.score` in the config, and editable by an admin in the UI's Settings. Nothing in a reviewed repository can set it, as today.

- The config schema (`src/config/schema.ts`) accepts `true`, `false` and the string `shadow`. The loaded value becomes a mode of three states in place of the boolean `approval.enabled` (`src/config/load.ts`, `src/config/editable.ts`); the writer's call on naming is `off`, `shadow`, `on`.
- In Settings the switch becomes a choice of three, **Off**, **Shadow**, **On**, drawn with the existing segmented control (`ui/src/components/segmented.tsx`).
- `approvalThreads` and `autoApproveAuthors` apply in shadow as they do with approval on. `auditShare` is read but draws nothing in shadow (4.2).
- A change of mode takes effect at each pull request's next publication, as a change of `autoApprove` does today. Switching from on to shadow or off leaves standing approvals to the existing withdrawal rules; nothing new is withdrawn because of the switch alone.
- In dry run nothing is decided, shadow or not, as today.

### 4.2 The shadow decision

At publication, where the approval decision is made today, a repository in shadow makes the same decision with three differences:

1. **Nothing is posted as an approval.** The review is posted as a comment with no approval paragraph, exactly as with approval off.
2. **The base branch's rule does not decide.** Conditions 1 to 9 of `docs/guide/automatic-approval.md` ("When it approves") decide. When they all hold, the rule (condition 10) is still read, and its outcome is stored beside the decision as setup state: on, off, or the code of a failed read. A team can so run shadow before it has set the branch rule or given the app `Administration` read, and the numbers show what it would get once it has.
3. **No audit draw.** Condition 11 is skipped: in shadow a person reviews every pull request anyway.

The would-be decision is one of the existing codes: `approved` when conditions 1 to 9 held, otherwise the first that failed (`not_covered`, `needs_human`, `blocking_finding`, `finding_without_thread`, `draft`, `from_fork`, `origin_unknown`, `author_not_listed`, `author_unreadable`, `threads_unreadable`, `open_thread`, `record_unreadable`). `rule_off`, `rule_unreadable`, `audit_sample` and `refused` are never a shadow decision.

A shadow decision makes the reads a real one makes up to its condition: teams for a listed author, the review threads, and the rule when 1 to 9 held (the costs are those written under "What it costs" in the approval guide). A failed read gives its usual code and never a would-be approval.

**Everything else behaves as with approval off.** No withdraw job, no approval paragraph, no effect on the merge gate. In particular the two places where approval being on changes a review do not apply in shadow: a push that tells nothing new still ends `nothing_new`, and threads are settled by the rules in force with approval off ("Which threads a later review judges again" in the approval guide). The writer's call, and its cost: with real approval on, later reviews judge some threads again and can close them, so shadow can count slightly fewer would-be approvals than real approval would post. The approval guide says so.

At start, a repository in shadow raises no `feature_off` alert for a missing `Administration` read or `Members` read; the read fails with its code at each decision and the card shows it (4.5). The alert stays for repositories with approval on.

The `review` log line gains `shadow`, the would-be code, when a shadow decision was made. No new line holds a login, a branch, a path or a message.

### 4.3 What is stored

A new migration (the next number after `0018_audit_key`) adds to `visto_ai.review_runs`:

- the would-be code of a shadow decision, null on every other row;
- the rule's state read in shadow, null when it was not read;
- the service's version that made the run (from `package.json`), null on rows from before the migration. The writer's call: the export needs to say which release decided, and nothing stores it today;
- what the decision's sentence needs beyond its code, for a shadow decision and, from this migration on, for a real one too: the threshold in force when it was decided (`settings.scoreThreshold` at publication, which can differ from the threshold the run was scored with), the thread rule in force, and the code of a read that failed. Null on rows from before the migration. Without these a shadow review could never say why, since it has no posted paragraph to quote, and they cannot be filled in later.

`approved` stays false and `approval_code` stays null on a shadow review. This is the anti-goal made concrete: every existing reader of those two columns (the standing-approval index, withdrawal, the gate, the "nothing new" rule, `auditedPulls`, the review page) sees a shadow review as one with no approval decided, with no change to its code. Column names are the builder's.

### 4.4 The numbers

Computed where the Repositories page's quality is computed today (`src/ui/quality.ts`, with its reads in `src/db/quality.ts`), over the same pull requests: those closed in the window, with the same bound of the newest 300 and the same cache. The page's existing labels are reused, not rebuilt.

For a repository in shadow, over the pull requests of the window that have at least one published review with a shadow decision:

- **Would have approved.** The pull request has a published review whose shadow decision is `approved`. Its **first** such review is the one that counts, because a real approval could have been merged on from that moment.
- **A person stepped in.** Counted among the would-have-approved, when after that first review either holds:
  - a person other than the author left an inline comment that the page's labels count as strict (the lines changed afterwards; "How labels are built" in `docs/guide/the-ui.md`), on that review's run or a later one; or
  - a person other than the author submitted a review asking for changes (`human_activity`, kind `review`, state changes requested), at or after that review was published.
- **Commented, nothing changed.** Among the would-have-approved and not stepped in on: a counted inline comment that is not strict, on that review's run or a later one.
- **Reverted.** Among the would-have-approved that were merged: a merged revert names it (`mergedReverts`, as the page's outside signals read them).
- **Neither.** Would-have-approved with no step-in and no revert.
- **Why the others would not be approved.** The pull requests with a shadow decision and no would-be approval, grouped by the code of their newest shadow decision, most frequent first.
- **Would-be approvals that needed a person.** The stepped-in and reverted pull requests, newest first, at most 20, each with its number, its title as stored, what happened (stepped in, or reverted and by which pull request) and the highest score of the counted review.

Below 20 would-have-approved pull requests in the window the card says the numbers are too few to mean much, and still shows them (the writer's threshold; the page uses 10 for labelled blocks).

For a repository with approval **on**, over the pull requests closed in the window:

- **Approved.** The pull request has a published review with `approved`, an adopted approval included.
- **Audit sample.** Drawn, and how many needed a person, as `audits` is computed today.
- **Reverted.** Among the approved pull requests of the window that were merged: a merged revert names it and its approval was never withdrawn. This is a share of the card's own pull requests, as in shadow. It is not the number in "Outside signals", which counts reverts merged in the window wherever their target closed; that card keeps its count, and the guide says why the two can differ.

The two lists are built the same way, from real decisions.

A window can hold pull requests decided in both modes. The card counts only those decided in the mode in force now and adds one line saying how many pull requests of the window were decided in the other mode (the writer's call).

With approval off and no shadow decision in the window, the card is not shown.

The limits of these numbers are written in the guide, not hidden: a reviewer in shadow does not see the would-be approval on GitHub, but may open the UI; a general comment that is not inline and not a changes-requested review is not counted; changes after the last review are not seen (as for the page's labels today).

### 4.5 The card on the Repositories page

As in the mockup, a card titled **Automatic approval**, placed under the four headline numbers and above "At each threshold":

- The mode as a badge: `Shadow`, or the short form the Overview already uses for on (`On, strict, 5% audit`).
- Three numbers. In shadow: **Would have approved** (`n` of `m` pull requests, with the share), **A person stepped in** (with the commented-nothing-changed count in its line), **Reverted**. On: **Approved**, **Audit sample**, **Reverted**.
- In shadow, the line "`n` of the `m` went through with neither."
- In shadow, a notice when the newest stored rule state of the repository is not on: the rule is off, or it could not be read (with the read's code). It says this is setup still to do before real approval and that shadow decisions leave the condition out.
- The two lists of 4.4, side by side.
- For admins, **Export decisions (CSV)** (4.7). Viewers and guests do not see it.
- A closing line saying what was counted.

The existing "Outside signals" headline card keeps its numbers. The page's answer type (`Quality` in `src/ui/api-types.ts`) gains the card's data; with no card it carries none, so a deployment that never uses shadow or approval gets the same page.

The Overview's per-repository row, which shows approval in short, reads `Shadow, strict` (or `Shadow, gate rule`) for a repository in shadow.

### 4.6 One review's page

- The banner (`bannerOf` in `ui/src/pages/review.tsx`) gains two decisions, placed before `not_decided`: **Would have approved** (info tone), saying approval is in shadow on this repository so the review was posted as a comment and every condition held; and **Would not have approved** (muted tone), naming the code and its reason in the words the approval paragraph uses for that code, and saying approval is in shadow. A shadow review has no posted paragraph to quote, so the page builds the sentence from the stored code and detail (4.3) with the functions of `src/approval/text.ts`.
- The Approval record card gains one line for this review: `Shadow: would approve` or `Shadow: would not approve (<code>)`.
- Activity is unchanged.

### 4.7 The export

One row for each published review of the repository, in the date range by its publication time, that carries a decision: a real one (`approval_code` not null, or `approved` true for an approval adopted from GitHub, which has no code) or a shadow one. Oldest first. UTF-8 CSV with a header row, RFC 4180 quoting, `\r\n` line ends.

Columns (the builder may add, never free text):

| Column | Meaning |
|---|---|
| `repository`, `pull_request`, `review`, `head` | owner/name, the number, the run's id, the head commit |
| `published_at` | when the review was posted, UTC, ISO 8601 |
| `mode` | `on` or `shadow` |
| `decision` | `approved`, `not_approved`, `audit_sample`, `would_approve` or `would_not_approve` |
| `code` | the approval code or the shadow code; empty for an adopted approval |
| `rule` | in shadow, the rule's state as stored; empty otherwise |
| `highest_score`, `threshold` | the highest score of the review, and the threshold in force when it was decided (4.3); `threshold` is empty for a decision made before the migration |
| `models`, `service_version` | the models the run used, joined by a space; the release that made the run |
| `dismissed_at`, `dismissed_by`, `stood_at_merge` | as stored, for a real approval |
| `pull_request_state`, `merged_at` | open, merged or closed as stored at export time |
| `person_stepped_in`, `person_commented` | `yes`, `no` or `not_computed`, by the rules of 4.4, counted at or after this review |
| `reverted_by` | the number of the merged pull request that reverted this one, or empty |

No column holds a login, a title, a branch, a path or a message, so nothing personal leaves in the file. A model's name is whatever the provider answered, so every cell that starts with `=`, `+`, `-`, `@`, a tab or a carriage return is written with a leading apostrophe, the usual guard against a spreadsheet reading it as a formula.

`not_computed` is written, never `no`, wherever the labels could not be built in full: the pull request is still open (the labels are defined against a close), its comments or runs were cut by the measure's bounds, or its scores could not be read. A file meant as evidence must not say `no` for "not looked at".

- **In the UI.** An admin's download from the card: a `GET` under the UI's API for one repository with `from` and `to` (dates, UTC, inclusive; the card passes the window shown, and "Since install" passes none). It answers `text/csv` with a file name holding the repository and the dates. Viewers and guests are refused as on every admin route. It is one more admin route in `src/ui/route.ts`.
- **From a command.** The same file on standard output, for scripts and for deployments with the UI off: a command run where the service runs, beside `npm run accounts` (a name such as `npm run --silent decisions -- --repo acme/shop --from 2026-11-01 --to 2026-11-30`). It reads the database only.
- **Bounds.** A range holding more than 2,000 pull requests with a decision is refused with a code that says to shorten it (the writer's number). The labels of the person columns are built for one group of pull requests at a time, each group no larger than one quality measure (300 pull requests) and under that measure's own bounds for each pull request. In the service each group takes the measure's single place, so an export and the Repositories page never measure at once, the reviews keep their connections, and no connection is held for the whole file. A group that runs out of its time writes `not_computed` for the pull requests it did not reach and the export goes on.
- **One implementation.** The route and the command build the rows with the same function, and the person and revert columns come from the functions of 4.4.

### 4.8 The documents

- `docs/guide/automatic-approval.md`: a "Shadow" section (what it decides, what it leaves out, what it reads, the thread difference of 4.2, how to go from shadow to on), the key's three values in "Switch it on", and the new columns in "What is recorded".
- `docs/guide/the-ui.md`: the card, the banner's two decisions, the Approval record line, the export route in the API reference, and the migration in its table.
- `docs/guide/configuration.md` and `config.example.yml`: the third value.
- `README.md`: one sentence where approval is described, that it can run in shadow first.
- No line in any of them says a feature is untried.

## 5. The writer's calls, for the owner to check

1. The key keeps its name and gains a third value, `shadow`, instead of a new key.
2. In shadow the base branch's rule is read and shown as setup state, and does not decide (4.2).
3. No audit draw in shadow.
4. A shadow review behaves as with approval off everywhere else, the thread rules included, so shadow can undercount slightly (4.2).
5. A shadow decision is stored in new columns and leaves `approved` and `approval_code` empty (4.3).
6. Settled by the owner as O-S-7: a pull request counts by its first would-be approval. What remains the writer's is the consequence that this is stricter about timing than the audit numbers of today, which look at the whole pull request. The mockup's closing line was changed from "each by its last review" to match.
7. "Stepped in" also counts a review that asks for changes, since he named it; a plain comment that changed nothing is shown beside it and does not count as stepping in.
8. 20 would-have-approved pull requests before the numbers are called meaningful.
9. The export carries no login or title, is refused past 2,000 pull requests, and records the service's version on each run from now on.
10. No start-up alert for missing permissions on a repository that is only in shadow.
11. Each decision stores the threshold in force, the thread rule and a failed read's code, so a shadow review can say why and the export's `threshold` is the deciding one (4.3). Older decisions leave `threshold` empty.
12. The export's person columns have a third value, `not_computed`, and are built in groups that take the quality measure's single place (4.7).
13. An approval adopted from GitHub gets an export row and counts as approved on the card, with an empty code.
14. With approval on, the card's "Reverted" is a share of the card's own approved pull requests, and can differ from the count in "Outside signals" (4.4).
15. Cells that could start a formula get a leading apostrophe (4.7).

## 6. Left to the builder

Column, type and route names; the exact words of the card, banner and notice within the mockup's sense; how the rule's state is encoded; how the export steps through the database; the command's name and options; test layout. Every test that could reach GitHub, the database server or a model is stubbed at the boundary, as everywhere in this repository. The plan ends with the repository's usual real run in Docker and a look at the three screens in a browser, in light and dark.
