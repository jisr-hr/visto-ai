# Look without signing in: design

Status: direction approved by the owner in conversation on 2026-12-02. It builds on `dev` as of `5236465`. The calls marked "the builder's" were not put to him one by one. A builder's read of this design (2026-12-02) found nothing left to ask; its two calls are written in section 4.2. Fable 5.2 reviewed it the same day (no blocker); its findings are written in where they apply. Open pull request 89 (the narrow-screen menu) rewrites the same account block of `ui/src/components/layout.tsx`: whichever lands second resolves it, and if 89 lands first the browser run checks the menu too.

## 1. What it is for

A deployment with `ui.openSignIn` lets anyone look, but only after signing in with GitHub. That step loses people who only want a quick look, and it makes a public demo harder to show. This change adds a way to skip sign-in and look as a guest, for a deployment that turns it on.

## 2. What the owner decided

From the conversation of 2026-12-02:

- **O-G-1.** An option to skip sign-in, so a demo can be shown with nobody signing in.
- **O-G-2.** The way in is a **Continue without signing in** button on the sign-in page, under **Sign in with GitHub**; the UI does not open straight into its pages.
- **O-G-3.** A guest only reads; the skip is a file-only key, off unless written, refused without `ui.openSignIn`; a guest makes no account.
- **O-G-4.** The code stays generic: nothing in it is about a hosting or analytics provider. Counting visitors is done outside Visto AI, by whoever runs the deployment.
- **O-G-5.** "Make sure the login form is responsive. In my phone it looks not centralized, and I have to scroll down the page."
- **O-G-6.** The design and the plan are each reviewed by Fable 5.2, then built in full, and the pull request is left open for him.

## 3. Goals, non-goals, anti-goals

- **Goals.** On a deployment that turns it on, a visitor presses one button and sees what a viewer sees. On any deployment, the sign-in page sits in the middle of a phone's screen and does not scroll when the card fits it.
- **Non-goals.** Counting visitors, in the UI or anywhere in the code. Guest access on a deployment without `ui.openSignIn`. A rate limit for guests' reads.
- **Anti-goals.** A guest seeing anything from a repository that is not public. A guest changing anything or spending a model call (no **Review again**). A database row per guest (an account or a session). Any change to a deployment that does not write the new key: same answers, same headers, same pages. Any setting, header or script named for one provider.

## 4. The design

### 4.1 The key

**`ui.guests: true`**, in the `ui` block, file only (like the rest of `ui`), absent unless written `true` (`guests: false` is accepted with or without `openSignIn`, as `openSignIn: false` is), documented in `docs/guide/configuration.md`, `docs/guide/the-ui.md` and `config.example.yml` (beside `openSignIn`). It lets a person into the UI as a guest from the sign-in page. It is refused unless `ui.openSignIn: true` is written too, with `ui.guests: needs ui.openSignIn` (the builder's wording). The reason is safety: `openSignIn` is what makes the service ignore events of repositories that are not public, so the database a guest reads holds public data only (see `docs/superpowers/plans/2026-11-28-open-sign-in.md`, rule 6). `UiConfig.guests?: true`, written as `openSignIn` is.

### 4.2 A guest

- **The way in.** `GET /api/auth/ways` answers `guests: true` only beside `github: true` and `open: true`, while `ui.guests` is on (the `Ways` type gains `guests?: true`). A new `POST /api/auth/guest`, while the key is on, sets a cookie and answers 204. With the key off the path is 404 `not_found` for every method, reading nothing: it is guarded before the 405 of a known path, as the settings' and insight's paths are, so no answer changes for a deployment without the key. Its one check is the origin, exactly `ui.publicUrl`, as `/api/auth/password`'s first check is; it reads no body. It does not reuse `fromThePage`, which logs its refusals as `way: 'password'` and needs a JSON body: a refused origin answers 403 `origin` and logs `{ event: 'ui_signin', way: 'guest', outcome: 'bad_request', reason: 'origin' }`; the way in logs `{ event: 'ui_signin', way: 'guest', outcome: 'ok', reason: null }`. The frontend calls it with the `send` helper that `signOut` uses (no JSON answer to read), as a new `Api.guest()` in `ui/src/api.ts`, passed through `watchedApi` in `ui/src/app.tsx` like every other call.
- **The cookie.** `__Host-visto_guest=1; Path=/; Max-Age=43200; HttpOnly; Secure; SameSite=Strict`: twelve hours, the length of a session not kept. It counts only when its value is exactly `1`. It holds no secret: anyone may set it, and that is fine, because with the key on anyone may be a guest, a real session wins over it, and a guest cannot write. It is never written to the database.
- **What a guest may do.** A request with no session that carries the guest cookie, while `ui.guests` is on, is answered as a guest by every route that reads (`READ` in `src/ui/route.ts`): `/api/me`, Activity, the reviews, one review, a pull request's reviews, Overview, health, Repositories, quality, Memory. Every route that changes something or is an admin's answers a guest as it answers nobody: 401 `signed_out`. A real session always comes first: with both cookies, a session cookie that still reads a session decides; one that reads no session (expired, signed out, or removed when open sign-in kept one session an account) counts as absent, so the guest cookie applies, and a guest is never sent round from **Continue** back to the sign-in page (the builder's call, from the design's review). With the key turned off, the cookie lets nobody in at the next request.
- **How a guest reaches the handlers.** No `Session` object ever exists for a guest. `behindSession` (`src/ui/route.ts`) takes a guest branch only when `sessionOf` read no session, the request carries the guest cookie, `ui.guests` is on, and the route's needs are neither a change nor an admin's; every other case is as today. The reason: `csrfOk` passes an empty token against an empty one (`sameSecret('', '')`), so a made-up session with `csrf: ''` would pass the token check of every change, **Review again** included. The handlers a guest reaches take no session (every `READ` handler but `/api/me` ignores it).
- **`/api/me` for a guest.** Its own answer, not `me()` with a made-up session: `{ name: 'Guest', kind: 'guest', role: 'viewer', csrf: '', mode, repositories }`. `Me.kind` becomes `AccountKind | 'guest'`, written on `Me` alone (`Account.kind` shares `AccountKind` and must not widen); the server's `Session.kind` does not change. `csrf` is the empty string, never absent or null: the frontend compares it to know a read still belongs to whoever asked (`still()` in `ui/src/app.tsx`), so a guest's read answered 401 after the key is turned off shows the sign-in page, as for a session.
- **Leaving.** In the layout, a guest's account area reads **Guest** and **Not signed in** (this branch comes before the password and GitHub ones, since anything not `password` reads "Signed in with GitHub" today), and the **Sign out** button becomes **Sign in**. Pressing it clears the guest cookie and shows the sign-in page. It goes through `/api/auth/signout`: for a request with no session, the guest cookie and `ui.guests` on, it checks the origin (exactly `ui.publicUrl`, as the way in does; there is no token to check) and answers 204 with the cookie cleared; every other case is as today. While `ui.guests` is on, a successful sign-in, by GitHub or a password, and a real sign-out also clear the guest cookie, so a later sign-out or reload goes to the sign-in page and not to guest mode. With the key off, no answer has a new header (the anti-goal; the builder's call, from the design's review). The password answers need the key passed into `createPasswordAuth`; the GitHub callback adds the cleared cookie to its existing `set-cookie` list.
- **The pages.** The sign-in page shows **Continue without signing in** under **Sign in with GitHub** while `ways.guests` is true (and so are `github` and `open`, which the service always sends with it) (a quieter button than GitHub's; the builder's exact style, in the page's existing tokens). Pressing it calls `POST /api/auth/guest`, then reads `/api/me` as a sign-in does. The "Keep me signed in" box does not apply to it. A guest sees the pages a viewer sees, without **Review again** on a review's page. Settings and Change password stay hidden, as they already are for a viewer without a password account.

### 4.3 The sign-in page on a phone

Found 2026-12-02: in a browser's phone view (390 by 664, open sign-in) the card fits (528 pixels tall, from 68 to 596) and nothing scrolls, so the fault is in what that view does not have, a real phone's browser bars and its zoom on a focused field. Two causes in the code fit what the owner saw, and both are fixed (the builder's whether a test can show more than the classes, since jsdom lays nothing out):

- **The height.** The page is `min-h-screen`, which is `100vh`: on a phone's browser that is the height with its bars hidden, taller than what shows while they are shown. The card is centred in that taller box, so it sits low and the page scrolls by the bars' height. It becomes `min-h-dvh` (`100dvh`, the height that shows), with some room above and below (`py-4`) so a card taller than the screen starts below the top edge and scrolls as a page does. On a small phone with its bars shown (375 by 548) the open sign-in card with the guest's button is taller than the screen (about 548 pixels by Fable's estimate, not measured), so it scrolls there; that is expected, and the check is that it starts at the top and nothing is cut.
- **The zoom.** A field's text is `text-sm` (14 pixels). Safari on an iPhone zooms in on a focused field under 16 pixels and stays zoomed, which leaves the page off-centre and scrolling. It only happens once a field is tapped, so it may not be the owner's fault, but it is one on the same page. The sign-in page's fields (both steps: name, password, and the two new passwords) get `text-base sm:text-sm`: 16 pixels under 640 pixels wide, as today from there, as the shadcn input does. The shared `fieldClasses` does not change: the Settings textarea passes `text-[12.5px]` through `cn`, and tailwind-merge would keep `sm:text-sm` over it, enlarging it on a desktop.
- **The card.** Its padding is `p-6` under 640 pixels and `p-8` from there, so the guest's button does not push the card past a small phone's screen more than it must.

Only the sign-in page's container changes height. The same `min-h-screen` is on the "Could not reach the service" page (`ui/src/app.tsx`) and the signed-in layout; both are left as they are (the layout is open pull request 89's), to keep to the login form the owner named. Whether this was the owner's fault can only be checked on his phone.

### 4.4 What the guide says

`docs/guide/configuration.md` gains a row for `ui.guests`. `docs/guide/the-ui.md`: the open sign-in section says what a guest is and that a guest cannot ask a review again (it says today that a viewer can); the sign-in page's paragraph names the button; the Sessions section names the guest cookie and when it is cleared. Settings' Access card, which shows open sign-in, does not show guests (smallest change).

### 4.5 Counting visitors

Not in the code (O-G-4). The UI's security policy is unchanged, and the guide says nothing about any provider. A deployment that wants a count sets it up where it serves the UI; its guest entries are also in the service's log as `ui_signin` lines with way `guest`.

## 5. Testing

- Unit tests for the config (the key, the refusal, `guests: false` alone), the route (ways, the guest's way in and its origin check, `/api/auth/guest` 404 for every method with the key off, every `CHANGE`, `ADMIN_READ` and `ADMIN_CHANGE` route sent with the guest cookie and an empty `x-visto-csrf` answering 401 `signed_out`, a cookie value other than `1` counting as none, a real sign-out clearing the guest cookie with the key on, every route a guest may and may not reach, a session winning over the cookie, a stale session cookie not blocking a guest, the key turned off, sign-out for a guest, sign-in clearing the cookie only with the key on, no new header with the key off), and the frontend (the button only when `guests`, the guest's layout, no **Review again** for a guest, the sign-in page's and the field's classes).
- One run of the built image in a browser with a stub, as earlier UI plans did: sign-in page, guest, pages, leaving; the sign-in page at a phone's width and at a short height (375 by 548, a small phone with its bars shown), with and without the guest's button.

## 6. Risks

- Guests remove the need for a GitHub account, so anyone (or a bot) can read the deployment's API without one. Reads are what a viewer already gets with a free GitHub account; no rate limit is added.
- Turning `ui.guests` on is safe only where `ui.openSignIn` was on from the start; the guide says so, as it already does for `openSignIn`.
