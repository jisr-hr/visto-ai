# Look Without Signing In Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A file-only `ui.guests: true` adds **Continue without signing in** to the sign-in page, letting a person read the UI as a guest with no account, and the sign-in page sits centred on a phone without scrolling.

**Architecture:** A guest is a cookie (`__Host-visto_guest=1`), never a `Session` and never a row. The route's read handlers move to a new `forReaders` helper that falls back to the guest cookie only when no session reads; every change and admin route stays on `behindSession`, untouched, so a guest can never pass a token check. The frontend learns `guests` from `/api/auth/ways`, gets a `Me` with `kind: 'guest'` from `/api/me`, and hides what a guest cannot do.

**Tech Stack:** Node 26 TypeScript service (node:test, Postgres test database), zod config; React 19 + Tailwind 4.1 frontend (vitest, Testing Library).

**Spec:** `docs/superpowers/specs/2026-12-02-guest-access-design.md`

Reviewed by Fable 5.2 on 2026-12-02 (no blocker, no security hole); its findings are written into the tasks.

## Global Constraints

- `ui.guests` is file only, absent unless written `true`; `true` without `ui.openSignIn: true` is refused at `ui.guests` with `needs ui.openSignIn`; `guests: false` is accepted alone.
- A deployment that does not write `ui.guests: true` sees the same answers and headers as today: no new `set-cookie`, `/api/auth/guest` 404 `not_found` for every method, `ways` without `guests`.
- No `Session` object, account row or session row for a guest. A guest reaches exactly the `READ` routes; every `CHANGE`, `ADMIN_READ`, `ADMIN_CHANGE` route answers a guest 401 `signed_out`.
- Guest cookie: `__Host-visto_guest=1; Path=/; Max-Age=43200; HttpOnly; Secure; SameSite=Strict`; cleared: `__Host-visto_guest=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict`. It counts only when its value is exactly `1`.
- Copy, exactly: **Continue without signing in**; account area **Guest** and **Not signed in**; the guest's button **Sign in**.
- Nothing names a hosting or analytics provider. No change to the policy header, `fieldClasses`, the signed-in layout's height, or the "Could not reach the service" page.
- Commits and the pull request title in conventional commit form (`type(scope): subject`); each commit ends with the co-author line of the model that wrote it. Pull request to `dev`, left open.

## Review Focus

- A guest sends a change (`POST /api/reviews/1/retry`, `/api/me/password`, `/api/accounts/new`) with the guest cookie and `x-visto-csrf:` empty: 401 `signed_out`, nothing queued. Test in Task 2.
- A browser holds a session cookie that no longer reads (signed out elsewhere, expired) and the guest cookie: it reads as a guest, it is not sent back to the sign-in page. Test in Task 2.
- `ui.guests` is turned off while a guest has a page open: the next read answers 401 and the page shows the sign-in page. Test in Task 3 (frontend) and Task 2 (route).
- A guest presses **Sign in**, signs in with a password, then signs out: the sign-in page shows, not guest mode. Tests in Task 2 (cookie cleared at sign-in and at sign-out with the key on).
- The guest's way in from another origin, or `GET /api/auth/guest`: 403 `origin` / 405 with the key on, 404 with it off. Test in Task 2.

---

### Task 1: The key

**Files:**
- Modify: `src/config/schema.ts` (the `ui` object), `src/config/load.ts` (`UiConfig`, the written issues near `uiIssues`, the `ui` built near line 438)
- Modify: `config.example.yml` (beside `openSignIn`), `docs/guide/configuration.md` (the `ui` table, after `openSignIn`)
- Test: `src/config/load.test.ts` (beside the `ui.openSignIn` test)

**Interfaces:**
- Produces: `UiConfig.guests?: true` (present exactly when written `true`).

- [ ] **Step 1: Write the failing test** `ui.guests needs ui.openSignIn, is absent unless written true, and false is accepted alone`:
  - `${UI_APP}ui: { openSignIn: true, guests: true, publicUrl: 'https://visto.example.test' }` loads with `guests: true` in `ui` (deepEqual against the open sign-in test's object plus `guests: true`).
  - `ui: { openSignIn: true, guests: false, ... }` loads with no `guests` key (`'guests' in ui === false`).
  - `ui: { accounts: [octo-lead], guests: true, publicUrl: ... }` is refused with exactly `['ui.guests: needs ui.openSignIn']`.
  - `${SERVICE_YAML}ui: { guests: false }` has no issues; `ui: { guests: 'yes', openSignIn: true, ... }` is refused `ui.guests: Invalid input: expected boolean, received string`.
- [ ] **Step 2: Run it to see it fail:** `node --import ./test/setup.ts --test --test-name-pattern="ui.guests" src/config/load.test.ts` → FAIL.
- [ ] **Step 3: Implement.** Schema: `guests: z.boolean().default(false)` after `openSignIn`, with a one-line comment. Load: the issue `at(['ui', 'guests'], 'needs ui.openSignIn')` joins the written issues when `raw.ui?.guests && !raw.ui.openSignIn`; `ui` gains `...(raw.ui.guests ? { guests: true as const } : {})`; `UiConfig` gains `guests?: true` with a doc comment as `openSignIn`'s.
- [ ] **Step 4: Docs.** `config.example.yml`: one sentence on `guests` added to the prose comment about `openSignIn` above the commented `# ui:` block; no key line in the block (`load.test.ts` and `editable.test.ts` uncomment and parse it). `configuration.md`: a row `` `guests` | `false` | With `openSignIn`, the sign-in page also offers **Continue without signing in**: anyone may read what a viewer reads, with no account and without asking a review again. See [Look without signing in](the-ui.md#look-without-signing-in). ``
- [ ] **Step 5: Run** `npm test` and `npm run typecheck` → PASS.
- [ ] **Step 6: Commit** `feat(config): ui.guests, refused without openSignIn`.

### Task 2: A guest on the service

**Files:**
- Modify: `src/ui/auth.ts`, `src/ui/password-auth.ts`, `src/ui/route.ts`, `src/ui/api.ts`, `src/ui/api-types.ts`, `src/service.ts` (the three places `openSignIn` is passed to `createAuth`, `createPasswordAuth`, `createUiRoute`)
- Test: `src/ui/route.test.ts` (the harness gains a sixth parameter `guests = false`, passed to `createAuth`'s `ui`, `createPasswordAuth` and the route's `ui`; its `open` is then true too), `src/service.test.ts` (beside "with open sign-in a login the file names nowhere signs in through the service")

**Interfaces:**
- Consumes: `UiConfig.guests` (Task 1).
- Produces:
  - `auth.ts`: `export const GUEST_COOKIE = '__Host-visto_guest'`, `export const GUEST_SET: string`, `export const GUEST_CLEARED: string` (the Global Constraints' values), `export function isGuest(cookies: Record<string, string>): boolean` (own key, value exactly `'1'`). `AuthDeps.ui` picks `'guests'` too.
  - `PasswordAuthDeps.guests?: true`.
  - `api-types.ts`: `Me.kind: AccountKind | 'guest'` (on `Me` only); `Ways` gains `guests?: true`.
  - `api.ts`: `export async function guestMe(deps: ApiDeps): Promise<Me>` → `{ name: 'Guest', kind: 'guest', role: 'viewer', csrf: '', mode, repositories }`, read as `me` reads them.
  - `route.ts`: `deps.ui.guests?: true`; `METHODS` gains `['/api/auth/guest', 'POST']`.

- [ ] **Step 1: Write the failing tests** in `route.test.ts`, each with `harness(true, undefined, false, true, true, true)` unless it says the key is off:
  - `with guests on, the ways say so, and a guest comes in from the page's origin only`: ways is `{ github: true, open: true, guests: true }`; `POST /api/auth/guest` with `origin: ORIGIN` is 204 with `set-cookie` exactly `GUEST_SET` and logs `{ event: 'ui_signin', way: 'guest', outcome: 'ok', reason: null }`; with `origin: 'https://evil.example.test'` or none it is 403 `origin` with no `set-cookie` and logs `outcome: 'bad_request', reason: 'origin'`; `GET /api/auth/guest` is 405 with `allow: POST`.
  - `a guest reads every reading route and is refused every other as signed out`: with `cookie: '__Host-visto_guest=1'`, `/api/me` is 200 with `{ name: 'Guest', kind: 'guest', role: 'viewer', csrf: '', mode: 'dry_run', repositories: [...] }`, and each of `/api/activity`, `/api/reviews`, `/api/overview`, `/api/health`, `/api/repositories`, `/api/repositories/acme/shop/quality`, `/api/memory`, a review and a pull request's reviews is 200; each `CHANGE`, `ADMIN_READ`, `ADMIN_CHANGE` path (the retry of a failed run built as the test "a failed review is asked again" builds one, `/api/me/password`, every `/api/accounts*`, a memory switch, and, in a second harness with `withSettings = true`, `GET`/`PUT /api/settings`, `/api/settings/changes`, `/api/settings/export`) sent with the cookie and `csrf: ''` is 401 `signed_out`, and the retry enqueues no job.
  - `the guest cookie counts only as exactly 1, and a session that reads comes first`: `__Host-visto_guest=0` and `__Host-visto_guest=11` are 401 on `/api/me`; a signed-in session cookie plus the guest cookie reads the person, not the guest; a session cookie whose session was deleted (sign out first) plus the guest cookie reads the guest; a session read that rejects (`failing.text` on the sessions' select) with the guest cookie is 500 `internal_error`, not a guest.
  - `a guest leaves through sign-out, and a sign-in or a sign-out clears the guest cookie while guests are on`: `POST /api/auth/signout` with the guest cookie, no session and `origin: ORIGIN` is 204 with `set-cookie` exactly `GUEST_CLEARED`; another origin is 403 `origin`; the GitHub way back's `set-cookie` list, a password sign-in's and a first password's include `GUEST_CLEARED`; a real sign-out's `set-cookie` is `[SESSION_CLEARED, GUEST_CLEARED]`.
  - `with guests off nothing changes` (it passes before any code; it guards the change): with the default harness, `/api/auth/guest` is 404 `not_found` for GET, POST, PUT and DELETE; the guest cookie on `/api/me` is 401; ways has no `guests`; the way back's, a password sign-in's and a sign-out's `set-cookie` are as the existing tests already expect (no `GUEST_CLEARED`); sign-out with only the guest cookie is 401 `signed_out`.
- [ ] **Step 2: Run** `node --import ./test/setup.ts --test --test-name-pattern="guest" src/ui/route.test.ts` → FAIL.
- [ ] **Step 3: Implement `auth.ts`.** The constants and `isGuest`. With `deps.ui.guests === true`: `finish`'s ok answer sets `[sessionCookie(...), STATE_CLEARED, GUEST_CLEARED]`; `signOut` sets `[SESSION_CLEARED, GUEST_CLEARED]`. With it off both are as today.
- [ ] **Step 4: Implement `password-auth.ts`.** `signedIn` (a module-level const today: give it a third parameter `guests: boolean`, passed `deps.guests === true` by both the sign-in and the first password) sets `[sessionCookie(id, remember), GUEST_CLEARED]` when it is true, else as today.
- [ ] **Step 5: Implement `route.ts`.**
  - `forReaders(request, handler, work: (session: Session | null) => Promise<UiAnswer>)`: inside `guarded`, read the session; one read → `work(session)`; none, `deps.ui.guests === true` and `isGuest(cookies)` → `work(null)`; else 401 `signed_out`. Every route that uses `READ` today uses it; delete the `READ` constant, which nothing uses then (lint). `behindSession` stays for every other route. `/api/me` answers `me(api, session)` or `guestMe(api)`.
  - Before the 405 line: `path === '/api/auth/guest' && deps.ui.guests !== true` → 404 `not_found`.
  - `case '/api/auth/guest'`: origin exactly `deps.ui.publicUrl`, else log and 403 `origin`; then log ok and answer 204 with `set-cookie: GUEST_SET`, `cache-control: no-store` and the security headers.
  - `case '/api/auth/signout'`: with `deps.ui.guests !== true`, as today (`behindSession`, `CHANGE`). With it on, one `guarded('signout', ...)` block that reads the session once: a session → the token check (403 `csrf`) → `auth.signOut`; none and `isGuest(cookies)` → origin check as above (403 `origin`, no log), then 204 with `set-cookie: GUEST_CLEARED`; neither → 401 `signed_out`.
  - `ways`: `guests: true` only when `github`, `open` and `guests` are all on.
- [ ] **Step 6: Wire `service.ts`.** `access` gains `...(config.ui.guests ? { guests: true as const } : {})`; `createPasswordAuth` gets `guests` the same way; the route's `ui` gets `guests` only when `ui.signIn !== null` too (the design's "only beside `github` and `open`"). The settings' `access` does not change. Test in `service.test.ts`, `with guests on a person looks without signing in through the service`: yaml with `openSignIn: true` and `guests: true`; ways is `{"github":true,"open":true,"guests":true}`; `POST /api/auth/guest` with the origin is 204; `/api/me` with the guest cookie is `Guest`; the GitHub way back's and a password sign-in's `set-cookie` hold `GUEST_CLEARED`.
- [ ] **Step 7: Run** `npm test`, `npm run typecheck`, `npm run lint` → PASS (the existing tests, `METHODS` and the not-found sweep included; update an existing expectation only where it lists `METHODS`).
- [ ] **Step 8: Commit** `feat(ui): read as a guest, with no account, behind ui.guests`.

### Task 3: A guest in the pages

**Files:**
- Modify: `ui/src/api.ts` (`Api.guest(): Promise<void>`, sent with `send('POST', '/api/auth/guest')`), `ui/src/app.tsx` (`watchedApi.guest`), `ui/src/pages/sign-in.tsx`, `ui/src/components/layout.tsx`, `ui/src/pages/review.tsx`
- Test: `ui/src/pages/sign-in.test.tsx`, `ui/src/components/layout.test.tsx`, `ui/src/pages/review.test.tsx`, `ui/src/app.test.tsx`, `ui/src/api.test.ts`; and every other test file whose fake is a full `Api` gains a `guest` (typecheck): `settings.test.tsx`, `password.test.tsx`, `accounts.test.tsx`, `activity.test.tsx`, `overview.test.tsx`, `settings-repositories.test.tsx` (check with `grep -l "const api: Api" -r src`)

**Interfaces:**
- Consumes: `Ways.guests`, `Me.kind === 'guest'` (Task 2).
- Produces: `Api.guest(): Promise<void>`.

- [ ] **Step 1: Write the failing tests.**
  - sign-in: with ways `{ github: true, open: true, guests: true }` the page shows a button **Continue without signing in**, after **Sign in with GitHub** and before "Or with your name and password:", with the plain `button` classes; pressing it calls `api.guest()` once, then `onSignedIn` once; a `RequestFailed(503, 'busy')` shows `BUSY`, a status 0 `UNREACHABLE`, a 403 `FAILED`, and the button is enabled again; with ways `{ github: true, open: true }` there is no such button.
  - api: `guest()` sends `POST /api/auth/guest` with no CSRF header and no body, and resolves on 204.
  - layout: with `me.kind === 'guest'` and `name: 'Guest'`, the account area shows **Guest** and **Not signed in**, not "Signed in with GitHub", no **Change password**, and a button named **Sign in** instead of **Sign out**; pressing it calls `api.signOut('')`, then navigates to `/ui/signin` and calls `onSignedOut`.
  - review: for a failed review, a `me` with `kind: 'guest'` shows no **Review again**; a viewer still does.
  - app: a guest whose read of Activity answers 401 shows the sign-in page (passes from the start, as `still()` compares `''` with `''`; it guards it). The table of "a 401 from any method of the API the pages are given shows the sign-in page", which must equal `Object.keys(createApi())`, gains `['guest', (api) => api.guest(), ['guest']]`, and that file's `fakeApi` a recording `guest`.
  - layout: a guest whose **Sign in** is refused (the browser signed in in another tab: 403 `csrf`) reads who is signed in again (`readMe`), so the page follows the session.
- [ ] **Step 2: Run** `cd ui && npx vitest run src/pages/sign-in.test.tsx src/components/layout.test.tsx src/pages/review.test.tsx src/app.test.tsx src/api.test.ts` → FAIL.
- [ ] **Step 3: Implement.** `Api.guest` and `watchedApi.guest`. Sign-in: `guests` state set from `ways` with `open`; the button `variant="default"`, `className="self-start"`, disabled while sending, its failure said with `refusalOf`. Layout: the guest branch first in the account area; the guest's button is a text `Button` "Sign in" calling the same `signOut()`, whose failure for a guest calls `readMe`. Review: the retry box is not rendered for a guest.
- [ ] **Step 4: Run** `cd ui && npm test && npm run typecheck && npm run lint` → PASS.
- [ ] **Step 5: Commit** `feat(ui): continue without signing in, and the guest's pages`.

### Task 4: The sign-in page on a phone

**Files:**
- Modify: `ui/src/pages/sign-in.tsx`
- Test: `ui/src/pages/sign-in.test.tsx`

- [ ] **Step 1: Write the failing test** `the page fills the height that shows, with room above and below, and its fields do not make a phone zoom`: the page's outer element has `min-h-dvh` and `py-4` and not `min-h-screen`; the card has `p-6` and `sm:p-8` and not `p-8`; each field of both steps (name, password, new password, new password again) has the field classes with `text-sm` replaced by `text-base sm:text-sm`. Update the existing tests that assert `field` or the card's classes to the new ones.
- [ ] **Step 2: Run** `cd ui && npx vitest run src/pages/sign-in.test.tsx` → FAIL.
- [ ] **Step 3: Implement** the three class changes in `sign-in.tsx` only (`fieldClasses` and other pages unchanged).
- [ ] **Step 4: Run** `cd ui && npm test && npm run typecheck && npm run lint` → PASS.
- [ ] **Step 5: Commit** `fix(ui): centre the sign-in page on a phone and stop its fields zooming`.

### Task 5: The guide

**Files:**
- Modify: `docs/guide/the-ui.md`

- [ ] **Step 1: Write.** A section `### Look without signing in` after the open sign-in section: `ui.guests: true` with `openSignIn`, the button, what a guest reads (what a viewer reads), what a guest cannot do (ask a review again, change anything), no account made, the cookie of twelve hours, when it is cleared (leaving, a sign-in, a sign-out), and that the service logs a guest's way in as `ui_signin` with way `guest`. In the sign-in page's paragraph, name the button. In Sessions, one line on the guest cookie. Where the open sign-in section says a viewer can ask a failed review again, add that a guest cannot. In the API reference: the route table gains `POST /api/auth/guest`; the line "Every route but `/api/auth/ways` and the four sign-in routes needs a session" names the guest's way in and that a guest reaches the reading routes; the log lines that describe `ui_signin` as GitHub and password name the way `guest`.
- [ ] **Step 2: Check** every new link and anchor resolves (`grep -n "look-without-signing-in" docs/guide/*.md` names the heading).
- [ ] **Step 3: Commit** `docs(guide): look without signing in`.

### After the tasks

- [ ] Browser run with the built UI and a stub (scratchpad `stub/serve.mjs`, launch entry `ui-guest-stub`): ways with and without `guests`; the button; a guest's Overview and a failed review without **Review again**; **Sign in** back to the sign-in page; the sign-in page at 390 by 664 (fits, no scroll, centred) and 375 by 548 (scrolls from the top, nothing cut), with and without the button. Screenshots for the pull request.
- [ ] Whole-branch review by Fable 5.2; fix what it finds.
- [ ] Push `feat/ui-guest`, open the pull request to `dev` titled `feat(ui): look without signing in, and the sign-in page on a phone`, and leave it open.
