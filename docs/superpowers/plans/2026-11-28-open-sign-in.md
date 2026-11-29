# Open Sign-In Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A deployment can let anyone with a GitHub account sign in to the UI as a viewer, for a public demo, without ever showing a private repository.

**Architecture:** One file-only key, `ui.openSignIn`. The sign-in's way-in check gains a last way, `anyone`, after the logins and teams. A session let in that way is always a viewer, whatever its account's role. At the account cap, such a sign-in frees the row of the open-sign-in viewer idle longest (30 days at least). With the key on, the webhook reader ignores every event of a repository GitHub does not mark public, so a private repository's data never enters the database.

**Tech Stack:** TypeScript on Node, `node:test`, Postgres.

**Spec:** agreed in conversation on 2026-11-28 ("anyone could login through the github login"; "Proceed with all items, everything is approved"). For a demo instance that reviews `visto-ai/visto-ai` itself on a free model.

## Design

1. **The key.** `ui.openSignIn: boolean`, default `false`, file only (like the rest of `ui`). `true` turns GitHub sign-in on, as `ui.accounts` or `ui.team` do: `ui.publicUrl`, `app.clientId` and `app.clientSecret` must then be written (the message becomes `must be written when ui names accounts or a team, or opens sign-in`). `UiConfig.openSignIn: boolean`. `githubSignInOn` is true when it is set.
2. **Who is let in.** In `wayIn`, after the login list and the teams: when `openSignIn` is on and neither let the person in, they are let in with `via: 'anyone'`. A team that could not be read does not keep them out (they come in as `anyone`). Bots stay refused. `anyone` cannot be a team name (a team has a slash) nor `account` or `password`.
3. **Always a viewer.** A session with `via = 'anyone'` reads as role `viewer` in the session read (`readSession`) and in `actorOf`, both in their SQL, whatever the account row says. To be an admin through GitHub, a login must be in `ui.accounts` or a team. So an admin row whose login was taken off the file stays without admin rights, as today, though it can now sign in.
4. **Still holds.** A session with `via = 'anyone'` holds while `ui.openSignIn` is on in the running config; turning it off ends those sessions at their next request.
5. **The cap.** With `openSignIn` on and 1,000 accounts, a new login's sign-in deletes, under the accounts lock, the one GitHub row with role `viewer`, made by `sign_in`, of a login not in `ui.accounts`, whose last sign-in is the oldest and at least 30 days old (its sessions go with it, by the existing cascade). It records `removed` by `sign_in`, logs `ui_account` `removed`, then makes the new row. With no such row it is refused as `full`, as today. Without `openSignIn`, nothing changes.
6. **Public repositories only.** `createGithubWebhookReader(secret, { publicOnly })`, with `publicOnly` = `ui.openSignIn`. With it on, any event read as something to handle (not `ping`, not already `ignored`) whose payload's `repository.private` is not exactly `false` reads as `{ kind: 'ignored', reason: 'private_repository' }`. `eval:seed-memory` refuses a config with the key on. The delivery is recorded as ignored with that reason, and nothing else is stored. This fails closed: an event with no `repository` is ignored too. What the database already held before the key was turned on stays visible; the guide says to turn it on only on a deployment that never served a private repository.
7. **A second app for sign-in** (from the plan review): GitHub lets only members of the owning organisation authorise a private app, and the reviewing app must stay private. The guide has the operator create a public sign-in-only app (no permissions, no webhook) whose client id and secret are `app.clientId` and `app.clientSecret`. No code change: they serve only the code exchange.
8. **Admins.** `accounts github --role admin` refuses a login not in `ui.accounts` while sign-in is open and no team is written (such a row would count as the last admin yet sign in as a viewer). Settings' Access shows an "Open sign-in" row.
9. **Unchanged.** What a viewer sees (Activity, reviews, Overview, Repositories, quality, Memory, Overview's health), every admin route, password sign-in, the sign-in page.

## Global Constraints

- `npm test`, `npm run typecheck` and `npm run lint` pass before each commit; a single file runs with `node --import ./test/setup.ts --test <file>`.
- Every literal in a test is invented.
- Commits follow conventional commits and end with the co-author line your own session's attribution gives.

## Review Focus

- A login in `ui.accounts` or a team member still gets their row's role; only `anyone` is capped.
- A row promoted to admin through the UI, whose login is in neither list, signs in as a viewer.
- Turning `openSignIn` off ends `anyone` sessions; turning it on lets nobody in as admin.
- The cap frees only an open-sign-in viewer idle 30 days or more, never an admin, a password account, or a row made by an admin.
- A private repository's `pull_request`, comment, review, thread and `check_run` events store nothing; a public one's are handled as before; `ping` still answers.

---

### Task 1: the key

**Files:** `src/config/schema.ts`, `src/config/load.ts`, `src/config/load.test.ts`.

- [ ] Failing tests: `ui: { openSignIn: true, publicUrl }` with `app.clientId` and `app.clientSecret` loads with `openSignIn: true` and `githubSignInOn` true; without `app.clientId` it is refused with the new message; absent it is `false`; a non-boolean is refused.
- [ ] Implement; run the tests. Commit.

### Task 2: sign-in, role and the cap

**Files:** `src/ui/auth.ts`, `src/db/ui-accounts.ts`, `src/db/ui-sessions.ts` (comment), `src/ui/auth.test.ts`, the accounts DB tests.

- [ ] Failing tests: with `openSignIn` a login in no list is let in, the session's `via` is `anyone`, `sessionOf` gives `viewer` even when its row is `admin`; `actorOf` gives `viewer` for such a session; a listed login still gets `admin`; with `openSignIn` off the session no longer holds; a team that cannot be read lets the person in as `anyone`; a bot is refused; at the cap, the idle open-sign-in viewer is removed and the new row made, with a `removed` change by `sign_in`; a viewer idle 29 days, an admin, a password account or a row made by an admin is never removed (refused `full`).
- [ ] Implement; run the tests. Commit.

### Task 3: public repositories only

**Files:** `src/forge/github/webhook.ts`, `src/forge/github/webhook.test.ts`, `src/main.ts`.

- [ ] Failing tests: with `publicOnly`, a `pull_request` of a private repository, one with no `private` field and one with no `repository` read as ignored `private_repository`; `ping` reads as ping; a public one reads as before; without `publicOnly` nothing changes.
- [ ] Implement, pass `publicOnly: uiConfig?.openSignIn === true` in `main.ts`. Run all checks. Commit.

### Task 4: docs

- [ ] `docs/guide/the-ui.md` (Turn it on, Who is let in, Sessions, the limits table), `docs/guide/configuration.md` if it lists `ui` keys, `config.example.yml`. Commit.
