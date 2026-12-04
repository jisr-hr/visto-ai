# The Setup Wizard Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `visto-ai setup`, an interactive command of the published CLI that creates the GitHub App in the browser and writes a ready-to-start `visto-ai/` folder, and a quick start rewritten around it.

**Architecture:** The manifest flow in `src/forge/github/create-app.ts` is split so `app:create` and the wizard share it (the flow hands the created app to a callback instead of writing an env file itself, and listens on a given port and address). The wizard lives in `src/cli/`: pure answer checks, pure file rendering, and an orchestrator behind an injected io, wired into `src/cli/main.ts`.

**Tech Stack:** Node 26 with TypeScript type stripping, `node:test`, `node:readline`, `node:http`, the `yaml` package (already a dependency).

**Spec:** `docs/superpowers/specs/2026-12-03-setup-wizard-design.md`

## Global Constraints

- No new dependency. Node's own modules and `yaml` only.
- Tests never reach the network (the test setup blocks sockets and `fetch`); every outside effect goes through an injected io.
- The wizard must be reachable from `src/cli/main.ts` imports: `tsconfig.build.json` compiles only what that file imports. Do not change `tsconfig.build.json` or `package.json` `files` (`test/package.test.ts` pins both).
- No secret is printed: the private key, webhook secret, model key and database password never reach `out`.
- Secret files (`.env`) are created readable and writable by the owner only (`0o600`), as `reserveFile` does.
- `.env` values are written as `KEY=value` with no quotes (the own-Postgres path feeds the same file to `docker run --env-file`, which keeps quotes literally); the private key is on one line with `\n` for each line break, as `envLines` writes it.
- The image in everything written or printed is `vistoaichecker/visto-ai:latest` (decided by him; the release flow is not changed).
- `npm run app:create` keeps its options, output and exit codes; `src/forge/github/create-app.test.ts` keeps passing, changed only where an Io signature changes.
- Text printed from GitHub goes through the existing `shown()`; text the wizard prints goes through `cleanText` in `main.ts`.
- Commits are conventional (`feat(cli): …`, `refactor(github): …`, `docs: …`) and end with the co-author line of the model that wrote them.

## Review Focus

1. **Stopping midway** (Ctrl-C, or the input closing, at a prompt or while waiting for the browser): the `visto-ai/` folder is removed; if GitHub had already created the app but nothing was written, the two "an app may now exist…" lines are printed. Pinned in Task 4.
2. **A pasted answer with spaces or a trailing newline**, or a URL with a trailing slash: trimmed and normalised, not refused. Pinned in Task 2.
3. **A public URL that is `http://`, has a path, a query or a fragment**: refused with a reason and asked again (the service answers webhooks at `/webhooks/github` and the UI at `/ui/` from the root). Pinned in Task 2.
4. **A model key or database URL holding a space, `$`, a quote, a backtick or a backslash**: refused with a reason (Compose would interpolate `$`; `--env-file` keeps quotes). Pinned in Task 2.
5. **GitHub gives no webhook secret**: the folder is still written, `.env` has no `WEBHOOK_SECRET` line, and the next steps say to set one on the app's settings page and add `WEBHOOK_SECRET=` to `.env`. Pinned in Task 3.

---

### Task 1: Share the manifest flow

**Files:**
- Modify: `src/forge/github/create-app.ts`
- Test: `src/forge/github/create-app.test.ts`

**Interfaces:**
- Produces:
  - `export const APP_NAME: RegExp` and `export const ORG_LOGIN: RegExp`: today's `NAME` and `ORG`, exported.
  - `export interface FlowIo { out(line: string): void; fetch: typeof fetch; sleep(ms: number): Promise<void>; random(): string; listen(handler: (request: Request) => Promise<Answer>, at: { port: number; host: string }): Promise<{ port: number; close(): Promise<void> }>; onStop(handler: () => void): void }`. `Io` becomes `FlowIo & { reserve; fill; release }`.
  - `export interface FlowParams { webhookUrl: string; name: string; org: string | null; port: number; host: string; deliver(app: CreatedApp): void; cleanUp(): void }`. `port` 0 lets the system pick. `deliver` throws to report a write failure. `cleanUp` runs exactly once when the flow ends without a successful `deliver` (a failure, or a stop).
  - `export async function runFlow(params: FlowParams, io: FlowIo): Promise<number>`: today's body of `run` after the reservation: listen, print the address, wait for `/created`, exchange the code, call `deliver`, print the app lines, return 0; or 1 with `failed: <code>` and the no-key lines. It never writes a file itself.
  - `Session.fill(text)` becomes `Session.deliver(app: CreatedApp)`; a throw from it is still reported as `write_failed`.
  - `handle`'s host check is unchanged (`127.0.0.1:<port>` or `localhost:<port>`, with `session.port` the port listened on). This is why the Docker form publishes the same port on both sides.

- [ ] **Step 1: Write the failing tests**

In `create-app.test.ts`, add:
- `test('the flow listens where it is told, and hands the app to deliver')`: a fake `FlowIo` whose `listen` records `at`; `runFlow({ …, port: 47123, host: '0.0.0.0', deliver })`. Assert `at` deep-equals `{ port: 47123, host: '0.0.0.0' }`, `deliver` got `{ id: 123, slug: 'visto-ai-acme', … pem: PEM, webhookSecret: SECRET }`, and the exit is 0.
- `test('a deliver that throws is write_failed, and cleanUp runs once')`: `deliver` throws; assert the output has `failed: write_failed` and both no-key lines, `cleanUp` was called once, and the exit is 1.
- `test('a stop before the way back runs cleanUp once and prints no no-key lines')`.

Update the existing `run` tests' fake `listen` to take the second argument and assert it is `{ port: 0, host: '127.0.0.1' }`.

- [ ] **Step 2: Run them to see them fail**

Run: `node --import ./test/setup.ts --test src/forge/github/create-app.test.ts`
Expected: FAIL, `runFlow` is not exported.

- [ ] **Step 3: Implement `runFlow` and rewrite `run` on top of it**

`run` parses its options as today, reserves `--out`, then calls `runFlow` with `port: 0`, `host: '127.0.0.1'`, `deliver: (app) => fill(envLines(app))` and `cleanUp: release`. It still prints `The app's secrets are in <out>.` on success. The real `listen` at the bottom of the file passes `at.port` and `at.host` to `server.listen`. Keep the stop logic (`decided`, `taken`) inside `runFlow`.

- [ ] **Step 4: Run the file's tests and the full suite**

Run: `node --import ./test/setup.ts --test src/forge/github/create-app.test.ts && npm run typecheck && npm run lint`
Expected: all pass.

- [ ] **Step 5: Commit**

```bash
git add src/forge/github/create-app.ts src/forge/github/create-app.test.ts
git commit -m "refactor(github): share the app manifest flow with a deliver callback"
```

---

### Task 2: Check the wizard's answers

**Files:**
- Create: `src/cli/setup-answers.ts`
- Test: `src/cli/setup-answers.test.ts`

**Interfaces:**
- Consumes: `APP_NAME` and `ORG_LOGIN` from Task 1.
- Produces: `export type Checked = { value: string } | { problem: string }`, and one function per answer. Each takes the raw typed text, trims it first, and returns `Checked`. `problem` is one sentence shown to the person before asking again.
  - `checkPublicUrl(text)`: `https:` only; no username or password, no path other than `/`, no query, no fragment. Value: the origin, with no trailing slash.
  - `checkAppName(text)`: `APP_NAME`.
  - `checkOrg(text)`: empty means none (value `''`); else `ORG_LOGIN`.
  - `checkModel(text)`: not empty, no whitespace.
  - `checkBaseUrl(text)`: empty means OpenRouter (value `https://openrouter.ai/api/v1`); else an `http:` or `https:` URL with no trailing slash.
  - `checkSecretValue(text)`: not empty, and matches `/^[^\s$'"`\\]+$/`.
  - `checkDatabaseUrl(text)`: passes `checkSecretValue`; `postgres://` or `postgresql://`; `URL.canParse`; host not `localhost`, `127.0.0.1`, `::1`, `[::1]` or `0.0.0.0`. For those, the problem explains that inside the container that address is the container itself, and asks for an address the container can reach, such as the server's own address.
  - `export function webhookUrlOf(publicUrl: string): string` returns `${publicUrl}/webhooks/github`.

- [ ] **Step 1: Write the failing tests**

Table tests, one `test()` per function. They must include:
- `checkPublicUrl('  https://reviews.example.test/ \n')` → `{ value: 'https://reviews.example.test' }`
- `checkPublicUrl('http://reviews.example.test')`, `('https://reviews.example.test/visto')`, `('https://reviews.example.test/?a=1')` and `('https://reviews.example.test/#x')` each give a `problem`.
- `checkOrg('')` → `{ value: '' }`.
- `checkBaseUrl('')` → `{ value: 'https://openrouter.ai/api/v1' }`.
- `checkSecretValue('sk-or-v1-abc\n')` → `{ value: 'sk-or-v1-abc' }`.
- `checkSecretValue('ab$c')`, `('a b')`, `("a'b")` and `('a\\b')` each give a `problem`.
- `checkDatabaseUrl('postgres://u:p@localhost:5432/visto')` and `('postgres://u:p@127.0.0.1/visto')` give a `problem` that contains `container`.
- `checkDatabaseUrl('postgres://u:p@db.internal:5432/visto')` → `{ value: … }`.
- `webhookUrlOf('https://r.example.test')` → `'https://r.example.test/webhooks/github'`.

- [ ] **Step 2: Run them to see them fail**

Run: `node --import ./test/setup.ts --test src/cli/setup-answers.test.ts`
Expected: FAIL, the module is not found.

- [ ] **Step 3: Implement `src/cli/setup-answers.ts`**

- [ ] **Step 4: Run the tests, the typecheck and the lint**

Run: `node --import ./test/setup.ts --test src/cli/setup-answers.test.ts && npm run typecheck && npm run lint`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/cli/setup-answers.ts src/cli/setup-answers.test.ts
git commit -m "feat(cli): check the setup wizard's answers"
```

---

### Task 3: Render the folder and the next steps

**Files:**
- Create: `src/cli/setup-files.ts`
- Test: `src/cli/setup-files.test.ts`

**Interfaces:**
- Consumes: `CreatedApp` (type) from `create-app.ts`; `webhookUrlOf` from Task 2.
- Produces:
  - `export interface SetupAnswers { publicUrl: string; appName: string; org: string | null; model: string; baseUrl: string; modelKey: string; database: { own: false } | { own: true; url: string } }`
  - `export interface SetupFile { name: string; text: string; secret: boolean }`
  - `export function setupFiles(answers: SetupAnswers, app: CreatedApp, dbPassword: string): SetupFile[]`. Without own Postgres it returns `compose.yaml`, `.env` (secret) and `config.local.yml`. With own Postgres it returns `.env` and `config.local.yml`, and `dbPassword` is unused.
  - `export function nextSteps(answers: SetupAnswers, app: CreatedApp, folder: string): string[]`: the printed lines after the folder is written.
  - `export const IMAGE = 'vistoaichecker/visto-ai:latest'`

**What the files hold:**
- `.env`:
  - `POSTGRES_PASSWORD=<dbPassword>`, only without own Postgres.
  - `DATABASE_URL=postgres://postgres:<dbPassword>@db:5432/visto`, or the URL they gave.
  - `MODEL_API_KEY=<modelKey>`
  - `envLines(app)` (`APP_PRIVATE_KEY`, plus `WEBHOOK_SECRET` when GitHub gave one).
- `config.local.yml`:
  - A first comment line naming the full example: `https://github.com/visto-ai/visto-ai/blob/main/config.example.yml`.
  - `app: { id: <app.id>, privateKey: { env: APP_PRIVATE_KEY }, webhookSecret: { env: WEBHOOK_SECRET } }`
  - `database: { url: { env: DATABASE_URL } }`
  - `model: { baseUrl, apiKey: { env: MODEL_API_KEY }, model }`
  - `dryRun: true`
  - `ui: { publicUrl }`
- `compose.yaml`: the repository's `compose.yaml` with `image: vistoaichecker/visto-ai:latest` and without `build: .` and the two comment lines about building. It is written from a string in code, since the package does not ship the repository's file.

**The next steps, in order:**
1. Copy the folder to the server: `scp -r <folder> <user>@<server>:`
2. On the server, in the folder, start the service:
   - without own Postgres: `docker compose up -d --wait`
   - with own Postgres: `docker run -d --name visto-ai --restart unless-stopped --env-file .env -v "$PWD/config.local.yml:/config/config.yml:ro" -p 8080:8080 vistoaichecker/visto-ai:latest`
3. Install the app: `<app.htmlUrl>/installations/new`
4. Create the first admin:
   - `docker compose exec app npm run accounts -- make --config /config/config.yml --name admin --role admin`
   - or, with own Postgres: `docker exec visto-ai npm run accounts -- make --config /config/config.yml --name admin --role admin`
5. Sign in at `<publicUrl>/ui/` with the one-time password it prints.
6. A line that it runs in dry run: nothing is posted until `dryRun: false`.
7. When `app.webhookSecret` is null, an extra step comes first: set a webhook secret on the app's settings page, and add the same value to `.env` as `WEBHOOK_SECRET=`.

- [ ] **Step 1: Write the failing tests**

- `test('the written config starts the service: it passes serviceConfig with the written .env')`: parse `.env` as `KEY=value` lines into an env object; `serviceConfig(parseConfig(configText, env))` does not throw; `dryRun` is `true`; `ui.publicUrl` and `app.id` equal the inputs.
- `test('compose.yaml is the repository one, with the latest image and no build')`: parse both with `yaml`. The written one equals the repository's `compose.yaml` with `services.app.build` deleted and `services.app.image` set to `IMAGE`.
- `test('own Postgres: no compose.yaml, no POSTGRES_PASSWORD, the given DATABASE_URL, and a docker run step')`
- `test('only .env is secret, and no value spans a line')`
- `test('no webhook secret: no WEBHOOK_SECRET line, and a step to set one comes first')`
- `test('the next steps never hold a secret')`: none of the model key, the password, the PEM or the webhook secret appears in `nextSteps(…).join('\n')`.

- [ ] **Step 2: Run them to see them fail**

Run: `node --import ./test/setup.ts --test src/cli/setup-files.test.ts`
Expected: FAIL, the module is not found.

- [ ] **Step 3: Implement `src/cli/setup-files.ts`**

Render the config with `yaml`'s `stringify`, never by string concatenation of answers.

- [ ] **Step 4: Run the tests, the typecheck and the lint**

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/cli/setup-files.ts src/cli/setup-files.test.ts
git commit -m "feat(cli): render the setup wizard's folder and next steps"
```

---

### Task 4: The wizard

**Files:**
- Create: `src/cli/setup.ts`
- Test: `src/cli/setup.test.ts`

**Interfaces:**
- Consumes: `runFlow`, `FlowIo` (Task 1); the checks (Task 2); `setupFiles`, `nextSteps`, `SetupAnswers` (Task 3).
- Produces:
  - `export interface SetupIo extends FlowIo { cwd: string; interactive: boolean; ask(question: string, opts: { secret: boolean }): Promise<string | null>; makeFolder(path: string): boolean; writeFile(path: string, text: string, secret: boolean): void; removeFolder(path: string): void }`
    - `ask` returns null when the input closed.
    - `makeFolder` creates the folder, not recursively; false when it exists or cannot be made.
    - `removeFolder` removes it recursively.
  - `export async function runSetup(opts: { port: number; host: string }, io: SetupIo): Promise<number>`. Exit codes: 0 when the folder is written; 2 when the folder exists or input is not interactive (nothing asked, nothing made); 1 for a failure; 130 for a stop or closed input.

**Order:**
1. Refuse when `!io.interactive`.
2. `makeFolder(<cwd>/visto-ai)`, and refuse when false. Both refusals print one line and change nothing.
3. Ask, re-asking with the `problem` line until an answer passes:
   - public URL
   - app name
   - organisation (empty for your own account)
   - model id
   - endpoint base URL (empty for OpenRouter)
   - model key (`secret: true`)
   - "Do you already run Postgres? (y/N)"; on yes, its URL (`secret: true`, since it holds a password)
4. Generate the database password as 32 hex characters from `io.random()`.
5. `runFlow` with `deliver` writing each `SetupFile` into the folder and `cleanUp` removing the folder.
6. On exit 0, print `nextSteps`.

A null from `ask`, or a stop before `deliver`, removes the folder.

- [ ] **Step 1: Write the failing tests**

Use a fake `SetupIo` with scripted answers and a fake flow: its `listen` handler is driven with `GET /<token>`, then `GET /created?state=…&code=abc`, with `fetch` answering the app body as in `create-app.test.ts`.
- `test('a full run writes the three files and prints the next steps')`
- `test('an existing folder stops before any question')`
- `test('input that is not a terminal stops before anything')`
- `test('a refused answer is asked again with its reason')`: first `http://x`, then a good URL.
- `test('input closing at a prompt removes the folder and exits 130')`
- `test('a stop while waiting for the browser removes the folder')`
- `test('a write that fails removes the folder and prints the no-key lines')`
- `test('the flow is told the given port and host')`: `{ port: 47123, host: '0.0.0.0' }`.
- `test('no secret answer is echoed into out')`

- [ ] **Step 2: Run them to see them fail**

Run: `node --import ./test/setup.ts --test src/cli/setup.test.ts`
Expected: FAIL, the module is not found.

- [ ] **Step 3: Implement `src/cli/setup.ts`**

- [ ] **Step 4: Run the tests, the typecheck and the lint**

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/cli/setup.ts src/cli/setup.test.ts
git commit -m "feat(cli): the setup wizard"
```

---

### Task 5: `visto-ai setup` in the command

**Files:**
- Modify: `src/cli/main.ts` (`USAGE`, `Command`, `parseCommand`, `main`, the `import.meta.main` block)
- Test: `src/cli/main.test.ts`

**Interfaces:**
- Consumes: `runSetup`, `SetupIo` (Task 4).
- Produces:
  - `Command` gains `{ kind: 'setup'; port: number; host: string }`.
  - `parseCommand(['setup'])` → `{ kind: 'setup', port: 0, host: '127.0.0.1' }`.
  - `parseCommand(['setup', '--port', '47123', '--host', '0.0.0.0'])` → those values.
  - `--port` takes a whole number from 1 to 65535. `--host` takes `127.0.0.1` or `0.0.0.0` only.
  - `--config`, `--base` and `--head` with `setup` are usage errors.
  - `USAGE` gains `visto-ai setup` with a one-line description: "Create the GitHub App and write a folder that runs the service."

- [ ] **Step 1: Write the failing tests**

In `main.test.ts`, test `parseCommand` for the forms above and the refusals: `--port 0`, `--port x`, `--host example.test`, and `setup --config a`. Also test that `USAGE` contains `visto-ai setup`.

- [ ] **Step 2: Run them to see them fail**

- [ ] **Step 3: Implement**

`main` hands a `setup` command to `runSetup` before any config is read. The real `SetupIo` in the `import.meta.main` block:
- `ask`: `node:readline/promises` on stdin and stderr. A secret answer is read with echo off: mute the output while the line is typed, then print a newline.
- `interactive`: `process.stdin.isTTY === true`.
- `listen`, `onStop`, `random`, `out`: the same as `create-app.ts`'s real io. Move that io into an exported `realFlowIo(): FlowIo` in `create-app.ts`, so both use one.
- `makeFolder`: `fs.mkdirSync(path, { mode: 0o755 })` in a try.
- `writeFile`: a secret file goes through `reserveFile`/`fillFile`; any other file is written with `wx`.

- [ ] **Step 4: Build and run the built command**

Run:
```bash
npm test && npm run typecheck && npm run lint && npm run build
node dist/cli/main.js --help
ls dist/forge/github/app-manifest.json
npm pack --dry-run 2>&1 | grep -E 'setup|app-manifest'
```
Expected: the tests pass; `--help` lists `visto-ai setup`; the manifest JSON is in `dist`; the pack lists `dist/cli/setup*.js` and `dist/forge/github/app-manifest.json`.

- [ ] **Step 5: Commit**

```bash
git add src/cli/main.ts src/cli/main.test.ts src/forge/github/create-app.ts
git commit -m "feat(cli): visto-ai setup"
```

---

### Task 6: The quick start

**Files:**
- Modify: `README.md` (the "Quick start" section)
- Modify: `docs/guide/quick-start.md`
- Modify: `docs/guide/create-the-github-app.md`

**What to write:**
- **README quick start:**
  - What you need: a server with Docker and HTTPS in front, and a laptop with Node 26 or Docker.
  - The wizard in two forms:
    - `npx visto-ai@latest setup`
    - `docker run --rm -it --user "$(id -u):$(id -g)" -p 127.0.0.1:47123:47123 -v "$PWD:/work" -w /work vistoaichecker/visto-ai:latest node /app/src/cli/main.ts setup --port 47123 --host 0.0.0.0`
  - "Then follow the steps it prints: copy the folder to the server, start it, install the app, create the first admin."
  - Dry run stays the first thing a reader learns.
  - The current four-step manual path is replaced by a link to the guide's manual section.
- **`quick-start.md`:**
  - A new first section, "Set it up with the wizard", with the questions it asks, what the folder holds, and the printed steps.
  - The current content moves under "Set it up by hand", and its `app:create` step says plainly that it runs from a clone.
  - The "What you need" list loses the "Node 26 only if app:create" line in favour of "Node 26 or Docker on your laptop".
- **`create-the-github-app.md`:** one paragraph near the top saying `visto-ai setup` does this step for you, linking to the quick start's wizard section.
- Example values stay invented (`reviews.example.com`, `Visto AI Acme`).

- [ ] **Step 1: Edit the three files**

- [ ] **Step 2: Run the docs checks**

Run: `node --import ./test/setup.ts --test test/guide/*.test.ts && npm test`
Expected: PASS (links, anchors and the sidebar are checked).

- [ ] **Step 3: Commit**

```bash
git add README.md docs/guide/quick-start.md docs/guide/create-the-github-app.md
git commit -m "docs: lead the quick start with visto-ai setup"
```

---

### Task 7: Run it for real (no GitHub)

No commit unless a fix is needed. This proves what unit tests cannot: the written folder starts the service, and the Docker form serves its page through the published port.

- [ ] **Step 1: The written folder starts the service**

1. In a scratch folder, write a folder with `setupFiles`, using a throwaway RSA key (`openssl genrsa 2048`), app id `1`, a fake model key and `https://reviews.example.test`.
2. Run `docker compose up -d --wait` there.

Expected: both services healthy, and `curl -fsS http://127.0.0.1:8080/healthz` succeeds. Then run `docker compose down -v` and remove the folder.

- [ ] **Step 2: The Docker form serves the form page**

1. Build the image from this branch: `docker build -t visto-ai:setup-check .`
2. In a scratch folder, run the README's Docker command against that tag, answer the questions, and let it print the address.
3. Run `curl -fsS http://127.0.0.1:47123/<token>`.

Expected: the page with the form that posts to `https://github.com/settings/apps/new?state=…`. Stop it with Ctrl-C, and confirm the `visto-ai/` folder is gone and the output names no secret.

Afterwards, remove the image (`docker rmi visto-ai:setup-check`) and the scratch folders.

- [ ] **Step 3: The npx form from the packed tarball**

`npm pack`, then in a scratch folder `npx ./visto-ai-<version>.tgz setup`, up to the printed address. Expected: the same page at the printed address. Stop it with Ctrl-C.

A full run that creates a real app on GitHub needs a person signed in to GitHub in the browser. It is left for him to try, and the hand-off says so.
