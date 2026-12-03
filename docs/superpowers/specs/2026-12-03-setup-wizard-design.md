# The setup wizard

## Why

The quick start is confusing. It is built around not cloning the repository (three `curl` downloads of `compose.yaml`,
`config.example.yml` and `env.example`), but its next step, `npm run app:create`, only works from a clone. Then the reader
hand-edits two files: `.env` (database password, webhook secret, the app's private key on one line, the database URL, the
model key) and `config.local.yml` (the app's id, the model, the UI address), copying values between them.

We already publish two things that can carry the whole setup: the `visto-ai` npm package and the
`vistoaichecker/visto-ai` Docker image. The goal is a quick start that uses them so a team gets the service running on its
server without cloning, without Node on the server, and without editing config files by hand.

## Who it is for

A team installing Visto AI on its own server. The person running setup has a laptop with a browser, and the server has
Docker. The server is reachable from GitHub over HTTPS through the team's own reverse proxy or tunnel; setting up HTTPS is
theirs, not ours.

## What gets built

### `visto-ai setup`

A new command of the published `visto-ai` CLI, run on the laptop:

```bash
npx visto-ai@latest setup
```

It asks, in order:

1. **The public URL** of the service (`https://…`). The webhook URL is this plus `/webhooks/github`; the UI's `publicUrl` is
   this.
2. **The app's name**, and **the organisation** that will own it (empty for the signed-in account).
3. **The model**: the model id, and the model key (typed without echo). The endpoint defaults to OpenRouter; the person can
   choose another OpenAI-compatible endpoint by giving its base URL.
4. **Whether they already run Postgres.** If yes, the database URL.

Then it:

1. **Creates the GitHub App** with the existing manifest flow: a page on `127.0.0.1` with a random token, the person
   confirms on GitHub, GitHub sends the browser back, the code is exchanged for the app's id, key and webhook secret. This
   reuses `src/forge/github/create-app.ts` (manifest, form page, the request handler, `convert`). It prints the install
   link as `app:create` does today.
2. **Generates** the database password (only when it runs Postgres for them).
3. **Writes a folder**, `visto-ai/` in the current directory:
   - **No Postgres of their own:** `compose.yaml`, `.env`, `config.local.yml`.
   - **Their own Postgres:** `.env` and `config.local.yml`, and it prints one `docker run` line that starts the service
     with them (env file, config mounted at `/config/config.yml`, port 8080, a restart policy).
   - `config.local.yml` has the app's id, the model block, `dryRun: true`, and `ui.publicUrl`. `.env` has every secret the
     config names.
4. **Prints the next steps**, exact and ready to paste:
   - copy the folder to the server (for example `scp -r visto-ai <user>@<server>:`),
   - start it (`docker compose up -d --wait` in the folder, or the `docker run` line),
   - install the app on the repositories (the install link),
   - create the first admin (`docker compose exec app npm run accounts -- make --config /config/config.yml --name admin --role admin`,
     or the `docker exec` equivalent), and sign in at `<publicUrl>/ui/`.

### The same wizard from the Docker image

For a laptop with Docker but not Node 26, the quick start also shows a `docker run -it` form of the same command, writing
into a mounted folder. The manifest flow's listener runs inside the container, so this form needs a fixed port published
on the laptop's `127.0.0.1` only, and the listener must answer through that mapping. The browser still opens a
`127.0.0.1` address on the laptop.

### Docs

- **README quick start** becomes: run the wizard, copy the folder, start, install the app, create the admin. Both wizard
  forms (npx, Docker) are shown.
- **`docs/guide/quick-start.md`** leads with the wizard. The current manual path (downloads, `app:create` or the app by
  hand, editing files) moves below it as the manual way, and it says plainly that `npm run app:create` needs a clone.
- **`docs/guide/create-the-github-app.md`** mentions that the wizard does this step.

## Goals

- No clone, no Node on the server, no hand-edited config for the common path.
- The folder the wizard writes starts the service in dry run with one command on the server.
- Every printed next step is a command that works as printed, apart from the server's address.

## Non-goals

- Setting up HTTPS, a reverse proxy or a tunnel.
- Running setup on the server, or reaching the setup page through the public URL.
- A `curl … | bash` script.
- Copying the folder to the server for them, or starting the service remotely.
- Creating the first admin from the laptop (the database is on the server).
- Setting up GitHub sign-in for the UI, the scorer, extensions, MCP servers, alerts, or any setting beyond the ones listed.
  The written config points to the full example for the rest.
- Non-interactive use (flags or environment for every answer).

## Anti-goals

- **Printing a secret.** The private key, webhook secret, model key and database password never appear on the terminal.
- **Overwriting anything.** If `visto-ai/` exists, the wizard stops before asking anything.
- **Leaving half a setup.** If the app is created but the folder cannot be written, or the wizard is stopped, it says so
  and tells the person where the app's settings are (as `app:create` does today), and it removes what it wrote.
- **Breaking `npm run app:create`.** It keeps working as it does today.

## Constraints

- The wizard ships in the npm package (`files` is `dist/`, `contract/*.md`, `NOTICE`), so anything it writes
  (`compose.yaml`, the config) must come from code or files inside the package, not from the repository at run time.
- The npm package and the Docker image are released together with the same version. Node 26 is required by the package.
- Secret files are written readable by the owner only, as `app:create` does with `--out`.
- `.env` values follow today's rules: the private key on one line with `\n` for line breaks.
- The written config must load with the service's own config loader and pass its checks; tests prove it.
- The command's tests never reach the network (the test setup blocks sockets and `fetch`).

## Decided by you

- **The image tag** in `compose.yaml` and the `docker run` line is `latest`, not the CLI's own version: the release
  workflow publishes the npm package and the image side by side, so a pinned version may not exist yet. The release flow
  stays as it is.

## My calls (not discussed with you)

- **Command name:** `visto-ai setup`.
- **Folder name:** `visto-ai/` in the current directory, refusing if it exists.
- **The config written is short:** only the settings above, plus a comment pointing to `config.example.yml` on GitHub for
  everything else.
- **OpenRouter is the default endpoint**, matching today's example config.
- **The copy step's command** uses a placeholder for the server (`<user>@<server>`), since the wizard does not ask for it.
- **A database URL on `localhost` or `127.0.0.1` is refused**, with a line explaining that inside the container that address
  is the container itself, and to give an address the container can reach (for example the server's own address).
- **The Docker form's printed command runs as the person's own user** (`--user "$(id -u):$(id -g)"`), so the files it
  writes on a Linux laptop are theirs and readable.

## Left to the builder

- How the prompts are drawn (plain `readline` is enough; no new dependency unless there is a strong reason).
- How `create-app.ts` is split so the wizard and `app:create` share the manifest flow.
- The fixed port for the Docker form, and how the listener's host check allows it.
- Wording of the prompts and printed steps.
